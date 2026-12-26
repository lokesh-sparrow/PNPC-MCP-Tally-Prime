import nunjucks from "nunjucks";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
// templates/ lives next to src/ and dist/, not inside either.
const TEMPLATES_DIR = join(__dirname, "..", "templates");

const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(TEMPLATES_DIR), {
  autoescape: true,
  trimBlocks: true,
  lstripBlocks: true,
});

export function render(templateName: string, context: Record<string, unknown>): string {
  return env
    .render(templateName, protectBreaks(context) as Record<string, unknown>)
    .trim()
    .replace(/\uE00D/g, "&#13;")
    .replace(/\uE00A/g, "&#10;");
}

// A Windows line break inside a value (some stock item names have one) must
// reach Tally as character references, or the name no longer matches.
function protectBreaks(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\r\n/g, "\uE00D\uE00A");
  if (Array.isArray(value)) return value.map(protectBreaks);
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, protectBreaks(v)]));
  }
  return value;
}
