// Tests keep their log and undo copies in a folder of their own.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
if (!process.env.TALLY_AUDIT_LOG_PATH) {
  const folder = mkdtempSync(join(tmpdir(), "pnpc-test-"));
  process.env.TALLY_AUDIT_LOG_PATH = join(folder, "audit.log.jsonl");
  process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
}
