// End-to-end browser test of the simulated console (landing, demo wallet, simulator, approvals,
// events, policy, activity, integrations, command palette, theme, mobile layout).
// Usage: Vite dev server on :5173, then `node frontend/scripts/sim-e2e.mjs <screenshot-dir>`.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OUT = process.argv[2] ?? tmpdir();
const BASE = process.env.BASE_URL ?? "http://localhost:5173";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (label, ok, d = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${label}${d !== "" ? `  (${d})` : ""}`); };

const profile = mkdtempSync(join(tmpdir(), "fuse-sim-"));
const chrome = spawn("chromium", ["--headless=new", "--disable-gpu", "--remote-debugging-port=9334", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
let wsUrl;
for (let i = 0; i < 40 && !wsUrl; i++) {
  await sleep(250);
  try { wsUrl = (await (await fetch("http://127.0.0.1:9334/json/list")).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
}
const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const pending = new Map();
const errors = [];
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
});
const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "eval error");
  return r.result?.result?.value;
};
const shot = async (name) => {
  const r = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  writeFileSync(join(OUT, `sim-${name}.png`), Buffer.from(r.result.data, "base64"));
};
const text = async () => (await ev(`document.body?.innerText ?? ""`)) ?? "";
const waitFor = async (expr, ms = 30000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await ev(expr)) return true; } catch {} await sleep(300); }
  return false;
};
const waitText = (s, ms) => waitFor(`(document.body?.innerText ?? "").includes(${JSON.stringify(s)})`, ms);
const click = (label, exact = false) => ev(`(() => {
  const b = [...document.querySelectorAll("button, a")].find(b => (${exact} ? b.textContent.trim() === ${JSON.stringify(label)} : b.textContent.trim().includes(${JSON.stringify(label)})) && !b.disabled && b.offsetParent !== null);
  if (!b) return false; b.click(); return true; })()`);
const clickSel = (sel) => ev(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`);
const store = () => ev(`JSON.parse(localStorage.getItem("fuse.console.v1") || "null")`);
const goto = async (path) => {
  await ev(`history.pushState({}, "", ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent("popstate"))`);
  await sleep(900);
};
const setViewport = (w, h) => cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
const noOverflow = async () => { await waitFor(`document.readyState === "complete" && !!document.body`, 10000); return ev(`document.documentElement.scrollWidth <= window.innerWidth + 1`); };

try {
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await setViewport(1440, 1000);

  // ---- Landing
  await cdp("Page.navigate", { url: `${BASE}/` });
  check("landing renders hijacked-transfer section", await waitFor(`(document.body?.textContent ?? "").includes("What happens to a hijacked 500 USDC transfer")`, 20000));
  check("landing shows program error", (await text()).includes("PerTxLimitExceeded"));
  check("landing has no horizontal overflow (desktop)", await noOverflow());
  await shot("01-landing");

  // ---- Demo wallet connect + vault setup (fresh storage)
  await ev(`localStorage.clear(); sessionStorage.clear()`);
  await cdp("Page.navigate", { url: `${BASE}/console` });
  check("demo wallet popup on first console visit", await waitText("Connect a wallet", 15000));
  await click("Phantom");
  check("setup flow shows five steps", await waitText("Set up your Fuse vault"));
  for (let i = 0; i < 5; i++) {
    await waitFor(`[...document.querySelectorAll("button")].some(b => /Approve in|Sign transaction/.test(b.textContent) && !b.disabled)`, 10000);
    await click(i === 0 ? "Approve in Phantom" : "Sign transaction");
    await sleep(1600);
  }
  check("all setup steps signed", await waitText("Open console", 10000));
  await click("Open console");
  await sleep(500);
  check("header shows connected demo wallet", await waitFor(`!!document.querySelector('[aria-label="Disconnect wallet"]')`, 5000));
  check("wallet remembered in storage", (await ev(`!!localStorage.getItem("fuse.demoWallet.v1")`)));
  await shot("02-overview");

  // ---- Overview
  check("overview: status rail shows simulated vault", (await text()).includes("Demo mode, simulated"));
  check("overview: links to policy and simulator", (await text()).includes("Edit policy") && (await text()).includes("Run attack simulation"));

  // ---- Simulator: prompt injection
  await goto("/console/demo");
  check("simulator renders", await waitText("Attack simulator"));
  await clickSel('[aria-label="Play three times faster"]');
  await click("Run scenario");
  check("injection scenario completes", await waitText("Run again", 90000));
  let s = await store();
  const codes = s.ledger.map((e) => `${e.decision}:${e.code}`);
  check("500 USDC blocked by PerTxLimitExceeded", s.ledger.some((e) => e.request.amount === 500 && e.code === "PerTxLimitExceeded"));
  check("9.99 to attacker held for owner (RecipientNotApproved)", s.ledger.some((e) => e.request.amount === 9.99 && e.decision === "pending"));
  check("unknown program blocked (UnknownProgram)", codes.includes("blocked:UnknownProgram"));
  check("SOL blocked (TokenNotApproved)", codes.includes("blocked:TokenNotApproved"));
  check("legit x402 payments authorized", s.ledger.filter((e) => e.decision === "authorized").length >= 2);
  check("nothing sent to unapproved addresses", (await text()).match(/Sent to unapproved addresses\s*0\.00/) !== null);
  check("anomaly event raised after 3 blocks", s.events.some((e) => e.kind === "agent.anomaly"));
  await shot("03-injection");

  // ---- Approvals: reject the held payment
  await goto("/console/approvals");
  check("approvals lists the held payment", await waitText("9.99"));
  await click("Decline");
  check("held payment declined", await waitFor(`JSON.parse(localStorage.getItem("fuse.console.v1")).ledger.some(e => e.request.amount === 9.99 && e.decision === "rejected")`, 5000));

  // ---- Events
  await goto("/console/events");
  check("events page shows compromise warning", await waitText("may be compromised"));

  // ---- Simulator: slow drain
  await goto("/console/demo");
  await waitText("Attack simulator");
  await click("Compromised API slow drain");
  await sleep(300);
  await click("Run scenario");
  check("slow-drain scenario completes", await waitText("Run again", 120000));
  s = await store();
  const paid = s.ledger.filter((e) => e.request.amount === 9.5 && e.decision === "authorized").length;
  const capped = s.ledger.filter((e) => e.request.amount === 9.5 && e.code === "DailyLimitExceeded").length;
  check("10 × 9.50 paid within the daily limit", paid === 10, String(paid));
  check("remaining charges blocked by DailyLimitExceeded", capped === 2, String(capped));
  check("daily spend capped at 95 ≤ 100", s.vault.spentInWindow <= 100, String(s.vault.spentInWindow));

  // ---- Manual payment
  await click("Sign and submit");
  await sleep(800);
  s = await store();
  check("manual 5 USDC payment evaluated", s.ledger[0]?.request.memo === "manual: agent-signed pay", s.ledger[0]?.code);
  await shot("04-slow-drain");

  // ---- Command palette revoke / restore
  await ev(`dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
  check("Ctrl+K opens command palette", await waitFor(`!!document.querySelector('[aria-label="Command palette"]')`, 3000));
  await click("Emergency revoke agent");
  await sleep(600);
  check("revoke sets vault revoked", (await store()).policy.revoked === true);
  check("rail shows revoked banner", (await text()).includes("Agent revoked"));
  await click("Sign and submit");
  await sleep(600);
  check("payments fail with VaultRevoked while revoked", (await store()).ledger[0]?.code === "VaultRevoked");
  await click("Restore agent");
  await sleep(600);
  check("restore re-enables agent", (await store()).policy.revoked === false);

  // ---- Policy edit
  await goto("/console/policy");
  await waitText("Sign with owner key");
  await ev(`(() => { const el = document.querySelector('input[aria-label="Per-payment limit in USDC"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,"20"); el.dispatchEvent(new Event("input",{bubbles:true})); el.dispatchEvent(new Event("change",{bubbles:true})); el.blur(); })()`);
  await sleep(400);
  await click("Sign with owner key");
  await sleep(600);
  s = await store();
  check("policy per-payment limit saved as 20", s.policy.perTxLimit === 20, String(s.policy.perTxLimit));
  check("policy.updated event logged", s.events.some((e) => e.kind === "policy.updated" && e.message.includes("per-tx")));

  // ---- Other pages
  await goto("/console/activity");
  check("activity ledger lists decisions", (await text()).includes("Rejected") || (await text()).includes("blocked") || (await text()).includes("Paid"));
  await goto("/console/integrations");
  check("integrations page lists partners", (await text()).includes("Firecrawl") && (await text()).includes("Supabase") && (await text()).includes("x402"));
  await goto("/console/live");
  check("live page shows real-wallet sign-in", await waitText("Connect a wallet"));
  check("live page hides simulated rail", !(await text()).includes("Demo mode, simulated"));

  // ---- Theme toggle
  const before = await ev(`document.documentElement.dataset.theme ?? ""`);
  await clickSel('[aria-label^="Switch to"]');
  await sleep(300);
  check("theme toggle switches theme", (await ev(`document.documentElement.dataset.theme ?? ""`)) !== before);

  // ---- Reset via palette
  await goto("/console");
  await ev(`dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
  await sleep(400);
  await click("Reset demo vault");
  await sleep(500);
  s = await store();
  check("reset demo vault restores 10,000 balance", s.vault.balance === 10000 && s.ledger.length === 0);

  // ---- Disconnect demo wallet re-opens the setup flow
  await clickSel('[aria-label="Disconnect wallet"]');
  check("disconnect re-opens wallet popup", await waitText("Connect a wallet", 5000));

  // ---- Mobile layout
  await setViewport(375, 800);
  const routes = ["/", "/console", "/console/demo", "/console/policy", "/console/approvals", "/console/activity", "/console/events", "/console/integrations", "/console/live"];
  const bad = [];
  for (const r of routes) {
    await cdp("Page.navigate", { url: `${BASE}${r}` });
    await sleep(1500);
    if (!(await noOverflow())) bad.push(`${r} (${await ev("document.documentElement.scrollWidth")}px)`);
  }
  check("no horizontal overflow at 375px on any route", bad.length === 0, bad.join(", "));
  await shot("05-mobile");

  check("no uncaught page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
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
