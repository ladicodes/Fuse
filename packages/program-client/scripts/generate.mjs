// Regenerates src/generated from the Anchor IDL (`npm run generate -w @fuse/program-client`).
//
// 1. Copies target/idl/fuse.json (produced by `npm run program:build`) to idl/fuse.json, the
//    committed source of truth for the client.
// 2. Renders a @solana/kit client with Codama (DECISIONS D-021): `.js` import extensions for
//    NodeNext ESM, root `@solana/kit` imports, and no nested package.json (the generated code is
//    part of this ESM package).
import { copyFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createFromRoot } from "codama";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import { renderVisitor } from "@codama/renderers-js";
import { readFileSync } from "node:fs";

const root = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const built = fileURLToPath(new URL("../../../target/idl/fuse.json", import.meta.url));
if (existsSync(built)) {
  copyFileSync(built, root("idl/fuse.json"));
  process.stdout.write("copied target/idl/fuse.json -> idl/fuse.json\n");
}
const idl = JSON.parse(readFileSync(root("idl/fuse.json"), "utf8"));
const codama = createFromRoot(rootNodeFromAnchor(idl));
await codama.accept(
  renderVisitor(root("src"), {
    generatedFolder: "generated",
    deleteFolderBeforeRendering: true,
    formatCode: false,
    importExtension: "js",
    kitImportStrategy: "rootOnly",
    syncPackageJson: false,
  }),
);
process.stdout.write("rendered src/generated\n");
