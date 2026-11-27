/**
 * SIMULATED RPC FAILURES (clearly distinguished from real blockchain behaviour): a JSON-RPC proxy
 * in front of the REAL solana-test-validator. Everything it forwards is executed by the real
 * cluster; the proxy only injects transport-level faults Fuse must survive:
 *
 * - `down`:            every request fails at the transport level (RPC outage).
 * - `loseSendResponse`: sendTransaction IS forwarded to the validator (it may land!) but the
 *                       response is never delivered (timeout after submission → UNKNOWN).
 * - `swallowSend`:     sendTransaction is NOT forwarded; the proxy replies with the transaction's
 *                       signature as if accepted (a broadcast that silently never reaches a leader).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { getBase58Decoder, getBase64Encoder, getTransactionDecoder } from "@solana/kit";

export interface ProxyFaults {
  down: boolean;
  loseSendResponse: boolean;
  swallowSend: boolean;
}

export class RpcFaultProxy {
  public url = "";
  public readonly faults: ProxyFaults = { down: false, loseSendResponse: false, swallowSend: false };
  public readonly forwardedSends: string[] = [];
  public readonly swallowedSends: string[] = [];
  private server: Server | null = null;
  private readonly hanging = new Set<ServerResponse>();

  public constructor(private readonly target: string) {}

  public async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
  }

  public async stop(): Promise<void> {
    for (const res of this.hanging) res.destroy();
    this.hanging.clear();
    await new Promise<void>((resolve) => {
      if (this.server === null) {
        resolve();
        return;
      }
      this.server.close(() => {
        resolve();
      });
    });
  }

  public reset(): void {
    this.faults.down = false;
    this.faults.loseSendResponse = false;
    this.faults.swallowSend = false;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    if (this.faults.down) {
      res.destroy(); // connection reset: transport failure, no JSON-RPC response
      return;
    }
    let parsed: { method?: string; id?: unknown; params?: unknown[] } = {};
    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch {
      // forward as-is
    }
    if (parsed.method === "sendTransaction") {
      const wire = typeof parsed.params?.[0] === "string" ? parsed.params[0] : "";
      const signature = signatureOf(wire);
      if (this.faults.swallowSend) {
        this.swallowedSends.push(signature);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: signature }));
        return;
      }
      this.forwardedSends.push(signature);
      if (this.faults.loseSendResponse) {
        await this.forward(body); // the cluster receives it…
        this.hanging.add(res); // …but the client never hears back
        return;
      }
    }
    const upstream = await this.forward(body);
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(upstream.text);
  }

  private async forward(body: string): Promise<{ status: number; text: string }> {
    const response = await fetch(this.target, { method: "POST", headers: { "content-type": "application/json" }, body });
    return { status: response.status, text: await response.text() };
  }
}

function signatureOf(wireBase64: string): string {
  try {
    const tx = getTransactionDecoder().decode(new Uint8Array(getBase64Encoder().encode(wireBase64)));
    const first = Object.values(tx.signatures)[0];
    return first === undefined || first === null ? "" : getBase58Decoder().decode(first);
  } catch {
    return "";
  }
}
