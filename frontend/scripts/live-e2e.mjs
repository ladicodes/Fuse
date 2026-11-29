// Drives the live console in headless Chromium over CDP with an injected test wallet (localnet).
// Usage (localnet stack running: validator with the Fuse program, API on :3000, Vite on :5173 with VITE_FUSE_CLUSTER=localnet):
//   node frontend/scripts/live-e2e.mjs <screenshot-dir>
import { spawn, execSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OUT = process.argv[2];
const RPC = "http://127.0.0.1:8899";
const BASE = "http://localhost:5173";
const sh = (c) => execSync(c, { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (label, ok, d = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${label}${d ? `  (${d})` : ""}`); };

const profile = mkdtempSync(join(tmpdir(), "fuse-chrome-"));
const chrome = spawn("chromium", ["--headless=new", "--disable-gpu", "--remote-debugging-port=9333", `--user-data-dir=${profile}`, "--window-size=1440,1000", "about:blank"], { stdio: "ignore" });
let wsUrl;
for (let i = 0; i < 40 && !wsUrl; i++) {
  await sleep(250);
  try { wsUrl = (await (await fetch("http://127.0.0.1:9333/json/list")).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
}
const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const pending = new Map();
const consoleErrors = [];
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") consoleErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") consoleErrors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
});
const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "eval error");
  return r.result?.result?.value;
};
const shot = async (name) => {
  const r = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(r.result.data, "base64"));
};
const text = async () => (await ev("document.body?.innerText ?? \"\"")) ?? "";
const waitText = async (s, ms = 60000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if ((await text()).includes(s)) return true; await sleep(500); }
  return false;
};
// Click the button whose visible text matches; optionally inside the section with a heading.
// Retries for up to 15 s so a button that is briefly disabled (request in flight) is not skipped.
const click = async (label, section) => {
  for (let i = 0; i < 30; i++) {
    if (await clickOnce(label, section)) return true;
    await sleep(500);
  }
  return false;
};
const clickOnce = (label, section) => ev(`(() => {
  const root = ${section ? `[...document.querySelectorAll("section")].find(s => s.querySelector("h2")?.textContent === ${JSON.stringify(section)})` : "document"};
  const b = [...root.querySelectorAll("button")].find(b => b.textContent.trim().includes(${JSON.stringify(label)}) && !b.disabled);
  if (!b) return false; b.click(); return true; })()`);
const fill = (labelText, value, section) => ev(`(() => {
  const root = ${section ? `[...document.querySelectorAll("section")].find(s => s.querySelector("h2")?.textContent === ${JSON.stringify(section)})` : "document"};
  const lab = [...root.querySelectorAll("label")].find(l => l.querySelector("span")?.textContent === ${JSON.stringify(labelText)});
  const el = lab?.querySelector("input,select"); if (!el) return false;
  const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  return true; })()`);

const go = async (path) => {
  await ev(`history.pushState({}, "", ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent("popstate"))`);
  await sleep(1200);
};

// Test wallet: an Ed25519 WebCrypto key exposed as window.phantom.solana (persisted for reloads).
const WALLET = `(() => {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const b58 = (b) => { let z=0; while(z<b.length&&b[z]===0)z++; const d=[]; for(let i=z;i<b.length;i++){let c=b[i]; for(let j=0;j<d.length;j++){c+=d[j]<<8; d[j]=c%58; c=(c/58)|0;} while(c){d.push(c%58); c=(c/58)|0;}} let o="1".repeat(z); for(let i=d.length-1;i>=0;i--)o+=A[d[i]]; return o; };
  const ready = (async () => {
    let jwk = localStorage.getItem("testwallet");
    let kp;
    if (jwk) { const j = JSON.parse(jwk); kp = { privateKey: await crypto.subtle.importKey("jwk", j.priv, {name:"Ed25519"}, true, ["sign"]), publicKey: await crypto.subtle.importKey("jwk", j.pub, {name:"Ed25519"}, true, ["verify"]) }; }
    else { kp = await crypto.subtle.generateKey({name:"Ed25519"}, true, ["sign","verify"]); localStorage.setItem("testwallet", JSON.stringify({ priv: await crypto.subtle.exportKey("jwk", kp.privateKey), pub: await crypto.subtle.exportKey("jwk", kp.publicKey) })); }
    const addr = b58(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
    window.__testAddress = addr;
    return { kp, addr };
  })();
  const pk = { _a: null, toString() { return this._a; } };
  window.phantom = { solana: {
    isPhantom: true, publicKey: null,
    async connect() { const { addr } = await ready; pk._a = addr; this.publicKey = pk; return { publicKey: pk }; },
    async disconnect() { this.publicKey = null; },
    async signMessage(msg) { const { kp } = await ready; window.__signed = (window.__signed||0)+1; return { signature: new Uint8Array(await crypto.subtle.sign({name:"Ed25519"}, kp.privateKey, msg)) }; },
  } };
  window.__walletReady = ready;
})();`;

try {
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: WALLET });
  await cdp("Page.navigate", { url: `${BASE}/console/setup` });
  check("live page renders sign-in", await waitText("Connect a wallet", 20000));
  check("demo popup does not cover live page", !(await text()).includes("Set up your Fuse vault"));
  check("API reachable indicator", await waitText("Fuse API reachable"));
  const owner = await ev("window.__walletReady.then(w => w.addr)");
  console.log("owner wallet", owner);

  // Fund the owner and create a local mint the owner holds.
  sh(`solana -u ${RPC} airdrop 10 ${owner}`);
  const kpPath = join(profile, "payer.json");
  sh(`solana-keygen new --no-bip39-passphrase --silent --force -o ${kpPath}`);
  sh(`solana -u ${RPC} airdrop 10 $(solana-keygen pubkey ${kpPath})`);
  const mint = sh(`spl-token -u ${RPC} --fee-payer ${kpPath} create-token --decimals 6 --mint-authority ${kpPath} --output json`).match(/"commandOutput":\s*\{[^}]*"address":\s*"(\w+)"/)?.[1]
    ?? sh(`spl-token -u ${RPC} --fee-payer ${kpPath} create-token --decimals 6 --mint-authority ${kpPath}`).match(/Address:\s+(\w+)/)[1];
  sh(`spl-token -u ${RPC} --fee-payer ${kpPath} create-account ${mint} --owner ${owner}`);
  sh(`spl-token -u ${RPC} --fee-payer ${kpPath} mint ${mint} 100 --mint-authority ${kpPath} --recipient-owner ${owner}`);
  const merchantKp = join(profile, "merchant.json");
  sh(`solana-keygen new --no-bip39-passphrase --silent --force -o ${merchantKp}`);
  const merchantAddr = sh(`solana-keygen pubkey ${merchantKp}`);
  sh(`spl-token -u ${RPC} --fee-payer ${kpPath} create-account ${mint} --owner ${merchantAddr}`);
  const attackerKp = join(profile, "attacker.json");
  sh(`solana-keygen new --no-bip39-passphrase --silent --force -o ${attackerKp}`);
  const attacker = sh(`solana-keygen pubkey ${attackerKp}`);
  sh(`spl-token -u ${RPC} --fee-payer ${kpPath} create-account ${mint} --owner ${attacker}`);
  console.log("mint", mint, "merchant", merchantAddr, "attacker", attacker);
  await shot("01-sign-in");

  await click("Phantom");
  check("wallet sign-in → create organization", await waitText("Create an organization", 20000));
  await click("Create", "Create an organization");
  check("organization created → vaults section", await waitText("Create vault", 20000));

  await fill("Token mint", mint, "Vaults");
  await click("Create vault", "Vaults");
  check("create vault confirmed on-chain", await waitText("Confirmed on-chain. In force.", 90000));
  await waitText("Agent budget");
  // The deposit field appears once the API sees the vault as active on-chain.
  for (let i = 0; i < 60 && !(await ev(`!!document.querySelector('input[aria-label="Amount"]')`)); i++) await sleep(1000);
  await ev(`(() => { const el = document.querySelector('input[aria-label="Amount"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,"50"); el.dispatchEvent(new Event("input",{bubbles:true})); })()`);
  await click("Deposit", "Vaults");
  await sleep(1000);
  check("deposit 50 confirmed", await waitText("Deposit 50:Confirmed on-chain", 90000) || (await waitText("Confirmed on-chain. In force.", 5000)));
  await sleep(6500);
  check("vault balance shows 50.00", (await text()).includes("50.00"));
  await shot("02-vault");

  await click("Create agent", "Agents and policies");
  check("demo agent created with bound signer", await waitText("demo key in this tab", 30000));
  await fill("Agent", await ev(`[...document.querySelectorAll("select")].find(s=>[...s.options].some(o=>o.text==="research-agent"))?.options[1]?.value`), "Agents and policies");
  await fill("Vault", await ev(`[...document.querySelectorAll("select")].find(s=>[...s.options].some(o=>o.text==="Agent budget"))?.options[1]?.value`), "Agents and policies");
  await fill("Approved recipients", merchantAddr, "Agents and policies");
  await click("Sign delegation", "Agents and policies");
  check("delegation confirmed", await waitText("Delegate agent:Confirmed on-chain", 90000) || (await waitText("Confirmed on-chain. In force.", 5000)));
  check("policy shows active on-chain", await waitText("On-chain: active", 20000));
  check("act-as-agent panel appears", await waitText("Act as the agent", 20000));
  await shot("03-delegated");

  // Agent pays its own fees: fund the in-tab agent key.
  const agentKey = await ev(`document.body.innerText.match(/Agent key (\\w+)…(\\w+)/)?.[0]`);
  const agentAddr = await ev(`(() => { const a = [...document.querySelectorAll("li")].find(l=>l.textContent.includes("demo key in this tab")); return a?.textContent.match(/signer (\\w+)…(\\w+)/)?.slice(1); })()`);
  console.log("agent", agentKey, agentAddr);
  await click("Airdrop SOL for fees", "Act as the agent");
  await sleep(4000);

  await fill("Recipient wallet", merchantAddr, "Act as the agent");
  await fill("Amount", "5", "Act as the agent");
  await click("Request payment", "Act as the agent");
  check("agent pays 5 to approved merchant → confirmed", await waitText("View on Explorer", 90000));
  await shot("04-paid");

  await fill("Recipient wallet", attacker, "Act as the agent");
  await click("Request payment", "Act as the agent");
  check("agent pays attacker → blocked RECIPIENT_NOT_ALLOWED", await waitText("RECIPIENT_NOT_ALLOWED", 60000));
  check("blocked shown as guaranteed by program", (await text()).includes("Guaranteed: the program rejects this"));
  await fill("Recipient wallet", merchantAddr, "Act as the agent");
  await fill("Amount", "11", "Act as the agent");
  await click("Request payment", "Act as the agent");
  check("agent pays 11 > 10 → blocked", await waitText("EXCEEDS_PER_PAYMENT_LIMIT", 60000));
  await sleep(6500);
  check("incidents opened", !(await text()).includes("No incidents"));
  await shot("05-blocked");

  // ---- Real pages on the same live data
  await go("/console");
  check("overview: daily allowance from chain", await waitText("left today", 20000) && (await text()).includes("20.00"));
  check("overview: breakers show tripped rules", (await text()).includes("RecipientNotAllowed × 1") && (await text()).includes("ExceedsPerPaymentLimit × 1"));
  check("overview: payment log and incidents", (await text()).includes("Payment log") && !(await text()).includes("No incidents."));
  check("nav: approvals badge shows 1", await ev(`[...document.querySelectorAll('nav[aria-label="Console"] a')].find(a => a.textContent.startsWith("Approvals"))?.textContent.includes("1")`));
  check("status rail: real vault telemetry", (await text()).includes("Agent active") && (await text()).includes("spent today"));
  await shot("06-overview");

  await go("/console/activity");
  check("activity: 3 payments with results", await waitText("Paid", 10000) && (await text()).includes("Rejected") && (await text()).includes("on-chain rule"));
  await go("/console/events");
  check("events: incidents listed", await waitText("Blocked payment", 10000));

  await go("/console/approvals");
  check("approvals: attacker recipient in queue", await waitText("Approve recipient", 10000) && (await text()).includes("never paid this address"));
  await shot("07-approvals");
  await click("Approve recipient");
  check("approvals: allowlist update confirmed on-chain", await waitText("Confirmed on-chain. In force.", 90000));
  await sleep(6500);
  check("approvals: queue empty after approval", (await text()).includes("Nothing to review"));

  await go("/console/policy");
  check("policy: shows on-chain rules", await waitText("Within the per-payment limit", 10000) && (await text()).includes("Policy version"));
  check("policy: allowlist now has 2 recipients", await ev(`document.querySelectorAll('button[aria-label^="Remove "]').length`) === 2);
  await ev(`(() => { const el = document.querySelector('input[aria-label="Per-payment limit"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,"12"); el.dispatchEvent(new Event("input",{bubbles:true})); })()`);
  await sleep(300);
  check("policy: diff shows change", (await text()).includes("1 rule changed"));
  await click("Sign with owner wallet");
  check("policy: update confirmed on-chain", await waitText("Update policy:Confirmed on-chain", 90000) || (await waitText("Confirmed on-chain. In force.", 5000)));
  await sleep(6500);
  await go("/console");
  check("overview: per-payment limit now 12", await waitText("12 max", 15000));
  await shot("08-policy");

  // Approved recipient can now be paid by the agent.
  await go("/console/setup");
  await waitText("Act as the agent", 20000);
  await fill("Recipient wallet", attacker, "Act as the agent");
  await fill("Amount", "5", "Act as the agent");
  await click("Request payment", "Act as the agent");
  check("after approval: payment to that recipient confirms", await waitText("View on Explorer", 90000));

  // Simulator still works next to real data.
  await go("/console/demo");
  check("simulator: renders with demo banner", await waitText("Attack simulator", 10000) && (await text()).includes("Demo data only"));
  await ev(`document.querySelector('[aria-label="Play three times faster"]')?.click()`);
  await click("Run scenario");
  check("simulator: injection scenario completes", await waitText("Run again", 90000));
  await go("/console/setup");
  await waitText("Agents and policies", 20000);

  await click("Emergency stop");
  check("emergency stop: API suspended now", await waitText("API access suspended", 30000));
  check("emergency stop: on-chain pause confirmed", await waitText("On-chain pause (Agent budget):Confirmed on-chain", 90000) || (await waitText("Confirmed on-chain. In force.", 5000)));
  check("policy now paused on-chain", await waitText("On-chain: paused", 20000));
  check("activity feed populated", !(await text()).includes("No activity yet."));
  await shot("06-stopped");

  check("no uncaught page errors", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
} catch (e) {
  fails++;
  console.log("ERROR", e.message);
  await shot("error").catch(() => {});
} finally {
  ws.close();
  chrome.kill();
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
  process.exit(fails ? 1 : 0);
}
