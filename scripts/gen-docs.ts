import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateReference } from "../src/docs/reference";

const dir = join(import.meta.dirname, "..", "docs", "reference");

mkdirSync(dir, { recursive: true });

for (const [file, text] of Object.entries(generateReference())) {
  writeFileSync(join(dir, file), text);
  console.log(`docs/reference/${file}`);
}
