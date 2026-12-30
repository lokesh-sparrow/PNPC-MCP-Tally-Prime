// Tests keep their log and undo copies in a folder of their own.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.TALLY_AUDIT_LOG_PATH ??= join(mkdtempSync(join(tmpdir(), "pnpc-test-")), "audit.log.jsonl");
