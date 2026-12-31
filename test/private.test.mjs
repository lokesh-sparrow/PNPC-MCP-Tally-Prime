// This project is public: no real tax number may be in any of its files.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const SAMPLES = /^(100000000000003|(\d{2})?ABCDE1234F(1Z5)?)$/;

test("no log or packed file is in the project", () => {
  const files = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter((f) => /\.(mcpb|zip|jsonl|log|lock|env)$|audit\.log/.test(f));
  assert.deepEqual(files, []);
});

test("only made-up tax numbers are in the project's files", () => {
  const files = execFileSync("git", ["ls-files", "-c", "-o", "--exclude-standard"], { encoding: "utf8" }).split("\n").filter((f) => /\.(ts|mjs|js|json|md|njk|ya?ml|txt)$/.test(f) && f !== "package-lock.json");
  const found = files.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\b(1\d{14}|\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]|[A-Z]{5}\d{4}[A-Z])\b/g)].map((m) => m[1]).filter((n) => !SAMPLES.test(n)).map(() => f));
  assert.deepEqual([...new Set(found)], []);
});
