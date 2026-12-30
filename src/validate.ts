// Checks a tool's arguments against its own published schema before anything
// runs. A misspelt or missing field used to be ignored: a stock count sent as
// "qty" instead of "actualQty" was saved as a count of 0 (seen live).
import { normalizeDate } from "./dates.js";

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: readonly string[];
  items?: Schema;
  enum?: readonly unknown[];
  additionalProperties?: unknown;
};

const kindOf = (v: unknown) => (Array.isArray(v) ? "array" : typeof v);

function check(value: unknown, schema: Schema, path: string, problems: string[]): unknown {
  const type = schema.type;
  // Assistants often send numbers and yes/no as text; that is harmless to accept.
  if (type === "number" && typeof value === "string" && /^-?\d[\d,]*(\.\d+)?$/.test(value.trim())) value = Number(value.replace(/,/g, ""));
  if (type === "boolean" && (value === "true" || value === "false")) value = value === "true";
  if (type === "string" && typeof value === "number") value = String(value);

  if (type && kindOf(value) !== type) {
    problems.push(`${path || "arguments"} should be ${type === "object" ? "an object" : type === "array" ? "a list" : `a ${type}`}, not ${JSON.stringify(value)?.slice(0, 60)}`);
    return value;
  }
  if (type === "number" && !Number.isFinite(value as number)) problems.push(`${path} isn't a valid number`);
  // A negative amount would quietly swap debit and credit.
  if (type === "number" && /(^|\.)amount$/.test(path) && !/^lines\[/.test(path) && (value as number) < 0) {
    problems.push(`${path} can't be negative: give the amount as it is and say which side it goes on`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    problems.push(`${path} should be one of ${schema.enum.map((e) => `'${e}'`).join(", ")}, not '${value}'`);
  }
  if (type === "array" && schema.items) {
    return (value as unknown[]).map((v, i) => check(v, schema.items!, `${path}[${i + 1}]`, problems));
  }
  if (type === "object" && schema.properties) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      const at = path ? `${path}.${key}` : key;
      const known = schema.properties[key];
      if (known) out[key] = check(v, known, at, problems);
      else if (schema.additionalProperties) out[key] = v;
      else problems.push(`'${at}' isn't a field here (fields: ${Object.keys(schema.properties).join(", ")})`);
    }
    for (const key of schema.required ?? []) {
      if (out[key] === undefined) problems.push(`'${path ? `${path}.` : ""}${key}' is missing`);
    }
    return out;
  }
  return value;
}

export function validateArgs(tool: string, schema: unknown, args: Record<string, unknown>): Record<string, unknown> {
  const problems: string[] = [];
  const checked = check(args, schema as Schema, "", problems) as Record<string, unknown>;
  const [from, to] = [checked?.from ?? checked?.fromDate, checked?.to ?? checked?.toDate].map((d) => (typeof d === "string" ? normalizeDate(d) : null));
  if (from && to && from.split("-").reverse().join("") > to.split("-").reverse().join("")) problems.push(`the period is the wrong way round: ${from} is after ${to}`);
  if (problems.length > 0) {
    const shown = problems.slice(0, 6).join("; ") + (problems.length > 6 ? `; and ${problems.length - 6} more` : "");
    throw new Error(`Nothing was done: ${tool} was called with wrong fields: ${shown}.`);
  }
  return checked;
}
