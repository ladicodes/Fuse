import { describe, expect, it } from "vitest";
import { generateApiKey, generateSessionToken } from "../../src/shared/credentials.js";
import { REDACTED, redactString, redactValue } from "../../src/shared/redact.js";

describe("secret redaction", () => {
  const apiKey = generateApiKey().token;
  const session = generateSessionToken();

  it("removes Fuse credentials embedded anywhere in a string", () => {
    const text = `GET /x?api_key=${apiKey}&s=${session} failed for ${apiKey}`;
    const redacted = redactString(text);
    expect(redacted).not.toContain(apiKey);
    expect(redacted).not.toContain(session);
    expect(redacted).toContain("fuse_ak_[REDACTED]");
    expect(redacted).toContain("fuse_sess_[REDACTED]");
  });

  it("removes generic bearer tokens", () => {
    expect(redactString("Authorization: Bearer abc.def.ghi")).toBe(`Authorization: Bearer ${REDACTED}`);
  });

  it("redacts sensitive keys and credential values in nested structures", () => {
    const input = {
      authorization: "anything",
      nested: { apiKey: "x", privateKey: [1, 2, 3], note: `leaked ${apiKey}`, ok: "visible" },
      list: [{ password: "p" }, session],
      seedPhrase: "abandon abandon …",
      count: 3,
    };
    const output = redactValue(input) as Record<string, any>;
    expect(output["authorization"]).toBe(REDACTED);
    expect(output["nested"].apiKey).toBe(REDACTED);
    expect(output["nested"].privateKey).toBe(REDACTED);
    expect(output["nested"].note).not.toContain(apiKey);
    expect(output["nested"].ok).toBe("visible");
    expect(output["list"][0].password).toBe(REDACTED);
    expect(output["list"][1]).not.toContain(session);
    expect(output["seedPhrase"]).toBe(REDACTED);
    expect(output["count"]).toBe(3);
    // input is not mutated
    expect(input.nested.apiKey).toBe("x");
  });

  it("redacts error messages and stacks, and survives cycles", () => {
    const error = new Error(`boom ${apiKey}`);
    const cyclic: Record<string, unknown> = { error };
    cyclic["self"] = cyclic;
    const output = redactValue(cyclic) as Record<string, any>;
    expect(JSON.stringify(output)).not.toContain(apiKey);
    expect(output["self"]).toBe("[Circular]");
  });

  it("leaves class instances intact for dedicated serializers", () => {
    class Request {
      public get url(): string {
        return "/path";
      }
    }
    const request = new Request();
    expect((redactValue({ req: request }) as { req: Request }).req.url).toBe("/path");
  });
});
