import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTokensCss } from "../src/css";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "tokens.css");
writeFileSync(out, buildTokensCss());
console.warn(`Wrote ${out}`);
