/**
 * Structural validation of docs/openapi.json (no external validator is installed):
 * - OpenAPI 3.1.0, info, servers-independent;
 * - every local $ref resolves; every operation has tags, a summary and at least one 2xx response;
 * - every security requirement names a declared security scheme;
 * - path parameters in templates are declared;
 * - every endpoint written as "METHOD /api/v1/…" in docs/FRONTEND_INTEGRATION.md and
 *   docs/API_CONTRACT.md exists in the document (no invented endpoints).
 *
 *   npm run openapi:check
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Json = Record<string, unknown>;
const root = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const doc = JSON.parse(readFileSync(root("docs/openapi.json"), "utf8")) as Json;
const errors: string[] = [];

if (doc.openapi !== "3.1.0") errors.push(`openapi must be 3.1.0, got ${String(doc.openapi)}`);
const paths = doc.paths as Record<string, Record<string, Json>>;
const schemes = Object.keys(((doc.components as Json | undefined)?.securitySchemes as Json | undefined) ?? {});

function resolve(ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  return ref
    .slice(2)
    .split("/")
    .reduce<unknown>((node, key) => (node !== null && typeof node === "object" ? (node as Json)[key.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined), doc);
}
function walk(node: unknown, where: string): void {
  if (Array.isArray(node)) node.forEach((entry, i) => { walk(entry, `${where}[${String(i)}]`); });
  else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string" && resolve(value) === undefined) errors.push(`${where}: unresolved $ref ${value}`);
      walk(value, `${where}.${key}`);
    }
  }
}
walk(doc, "$");

const methods = ["get", "post", "put", "patch", "delete"];
const operations = new Set<string>();
for (const [path, item] of Object.entries(paths)) {
  const templateParams = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  for (const method of methods) {
    const op = item[method];
    if (op === undefined) continue;
    operations.add(`${method.toUpperCase()} ${path}`);
    const label = `${method.toUpperCase()} ${path}`;
    if (!Array.isArray(op.tags) || op.tags.length === 0) errors.push(`${label}: no tags`);
    if (typeof op.summary !== "string" || op.summary.length === 0) errors.push(`${label}: no summary`);
    const responses = Object.keys((op.responses as Json | undefined) ?? {});
    if (!responses.some((code) => code.startsWith("2"))) errors.push(`${label}: no 2xx response`);
    for (const requirement of (op.security as Json[] | undefined) ?? []) {
      for (const name of Object.keys(requirement)) if (!schemes.includes(name)) errors.push(`${label}: unknown security scheme ${name}`);
    }
    const declared = ((op.parameters as Json[] | undefined) ?? []).filter((p) => p.in === "path").map((p) => p.name);
    for (const param of templateParams) if (!declared.includes(param)) errors.push(`${label}: path parameter {${String(param)}} not declared`);
  }
}

const documented = new Set<string>();
for (const file of ["docs/FRONTEND_INTEGRATION.md", "docs/API_CONTRACT.md"]) {
  let text: string;
  try {
    text = readFileSync(root(file), "utf8");
  } catch {
    continue;
  }
  for (const match of text.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+`?(\/api\/v1\/[A-Za-z0-9/_:{}.-]+)/g)) {
    const path = (match[2] ?? "").replace(/:([A-Za-z]+)/g, "{$1}").replace(/[.,)`]+$/, "");
    documented.add(`${match[1] ?? ""} ${path}`);
  }
}
for (const endpoint of documented) {
  const [method, path] = endpoint.split(" ") as [string, string];
  const normalized = path.replace(/\{[^}]+\}/g, "{}");
  const exists = [...operations].some((op) => {
    const [m, p] = op.split(" ") as [string, string];
    return m === method && p.replace(/\{[^}]+\}/g, "{}") === normalized;
  });
  if (!exists) errors.push(`documented endpoint not in OpenAPI: ${endpoint}`);
}

if (errors.length > 0) {
  process.stderr.write(`OpenAPI check FAILED (${String(errors.length)}):\n${errors.map((e) => `  - ${e}`).join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`OpenAPI check passed: ${String(Object.keys(paths).length)} paths, ${String(operations.size)} operations, ${String(documented.size)} documented endpoints all exist.\n`);
}
