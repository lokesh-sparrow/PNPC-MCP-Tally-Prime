import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { auditLogPath } from "./audit.js";

// What a voucher looked like before each change, so the change can be taken back.
// Kept on this computer only, next to the activity log, for 90 days.

export type Change = {
  id: string; at: string; company: string; action: "Create" | "Alter" | "Delete" | "Cancel";
  type: string; number: string; date: string; masterId: number;
  // The inside of the <VOUCHER> element as Tally exported it; none for a new voucher.
  before?: string;
  undone?: string;
};

const FILE = join(dirname(auditLogPath()), "undo.jsonl");
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 100 * 1024 * 1024;

export function readChanges(): Change[] {
  if (!existsSync(FILE)) return [];
  const byId = new Map<string, Change>();
  for (const line of readFileSync(FILE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const c = JSON.parse(line);
      byId.set(c.id, { ...byId.get(c.id), ...c });
    } catch {
      // A line cut short by a crash is left out.
    }
  }
  return [...byId.values()];
}

let counter = 0;
export const newChangeId = () => `${Date.now().toString(36)}${(counter++ % 1296).toString(36).padStart(2, "0")}`;

// Throws when it can't be written: a change that couldn't be taken back isn't made.
export function keepChange(change: Change | (Pick<Change, "id"> & Partial<Change>)): void {
  mkdirSync(dirname(FILE), { recursive: true });
  appendFileSync(FILE, JSON.stringify(change) + "\n", "utf8");
}

export function pruneChanges(): void {
  try {
    const all = readChanges();
    let kept = all.filter((c) => Date.now() - Date.parse(c.at) < KEEP_MS);
    for (let size = kept.reduce((n, c) => n + (c.before?.length ?? 0), 0); size > MAX_BYTES && kept.length; ) {
      size -= kept[0].before?.length ?? 0;
      kept = kept.slice(1);
    }
    if (kept.length < all.length) writeFileSync(FILE, kept.map((c) => JSON.stringify(c) + "\n").join(""), "utf8");
  } catch {
    // Tidying up never stops the connector from starting.
  }
}
