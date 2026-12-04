import { cp, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const source = path.join(root, "pages");
const output = path.join(root, "dist");

if (!(await stat(source)).isDirectory()) {
  throw new Error("Expected the static site in the pages/ directory.");
}

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await cp(source, output, { recursive: true });

console.log("Copied pages/ to dist/.");
