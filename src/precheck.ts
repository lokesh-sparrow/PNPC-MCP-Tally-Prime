import { tallyRequestText, parseTallyResponse } from "./tally.js";
import { render } from "./templates.js";
import { objectsIn, tdlText } from "./reads.js";
import { childNodes, childText, unescapeXml } from "./preserve.js";

// Checks a write before it is sent. Tally doesn't just reject an entry with a
// wrong name or a used number: it keeps a copy under Import Exceptions, where
// somebody can later accept it by mistake, and which blocks deleting the
// masters it mentions (both seen live). So nothing is sent unless every name in
// it exists and its number is free.

const plain = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

export async function listObjects(
  type: string,
  fetch: string,
  filter?: string,
  range?: { from: string; to: string },
  ask: (request: string) => Promise<string> = tallyRequestText
): Promise<{ name: string; inner: string }[]> {
  const text = await ask(render("object-list.xml.njk", { type, fetch, filter, ...range }));
  parseTallyResponse(text);
  return objectsIn(text).map((o) => ({ name: o.name, inner: o.nodes.map((n) => n.full).join("") }));
}

export async function missingMasters(type: string, names: string[], ask: (request: string) => Promise<string> = tallyRequestText): Promise<string[]> {
  let left = [...new Map(names.map((n) => [plain(n), n.trim()])).values()];
  for (let i = 0; i < left.length; i += 20) {
    const part = left.slice(i, i + 20);
    const found = new Set((await listObjects(type, "Name", part.map((n) => `$Name = ${tdlText(n)}`).join(" OR "), undefined, ask)).map((o) => plain(o.name)));
    left = left.map((n) => (part.includes(n) && found.has(plain(n)) ? "" : n));
  }
  left = left.filter(Boolean);
  if (left.length === 0) return [];
  // Tally also accepts an alias wherever a name is expected.
  const known = new Set<string>();
  for (const o of await listObjects(type, "Name,LanguageName", undefined, undefined, ask)) {
    known.add(plain(o.name));
    for (const m of o.inner.matchAll(/<NAME(?: [^>]*)?>([^<]*)<\/NAME>/g)) known.add(plain(unescapeXml(m[1])));
  }
  return left.filter((n) => !known.has(plain(n)));
}

const IN_VOUCHER: Record<string, string> = {
  LEDGERNAME: "Ledger",
  PARTYLEDGERNAME: "Ledger",
  STOCKITEMNAME: "Stock Item",
  GODOWNNAME: "Godown",
  DESTINATIONGODOWNNAME: "Godown",
  VOUCHERTYPENAME: "Voucher Type",
  COSTCENTRENAME: "Cost Centre",
  CATEGORY: "Cost Category",
};

const IN_MASTER: Record<string, Record<string, string>> = {
  LEDGER: { PARENT: "Group" },
  GROUP: { PARENT: "Group" },
  STOCKGROUP: { PARENT: "Stock Group" },
  STOCKITEM: { PARENT: "Stock Group", BASEUNITS: "Unit", ADDITIONALUNITS: "Unit" },
  UNIT: { BASEUNITS: "Unit", ADDITIONALUNITS: "Unit" },
  GODOWN: { PARENT: "Godown" },
  COSTCENTRE: { PARENT: "Cost Centre", CATEGORY: "Cost Category" },
  VOUCHERTYPE: { PARENT: "Voucher Type" },
};

type Names = Map<string, string[]>;

function collect(names: Names, type: string, value: string): void {
  const name = unescapeXml(value).trim();
  if (!name || name.includes("&#4;") || plain(name) === "primary") return;
  names.set(type, [...(names.get(type) ?? []), name]);
}

function voucherNames(inner: string, names: Names): void {
  for (const [tag, type] of Object.entries(IN_VOUCHER)) {
    for (const m of inner.matchAll(new RegExp(`<${tag}(?: [^>]*)?>([^<]*)</${tag}>`, "g"))) collect(names, type, m[1]);
  }
  for (const m of inner.matchAll(/<COSTCENTREALLOCATIONS\.LIST>([^]*?)<\/COSTCENTREALLOCATIONS\.LIST>/g)) {
    collect(names, "Cost Centre", /<NAME(?: [^>]*)?>([^<]*)<\/NAME>/.exec(m[1])?.[1] ?? "");
  }
}

const shift = (yyyymmdd: string, years: number) => String(Number(yyyymmdd.slice(0, 4)) + years) + yyyymmdd.slice(4);

const writtenVouchers = (xml: string) => [...xml.matchAll(/<VOUCHER ([^>]*)>([^]*?)<\/VOUCHER>/g)].filter((m) => !/ACTION="Delete"/.test(m[1]));

// Every master a write refers to, by type.
export function namesIn(xml: string): Names {
  const names: Names = new Map();
  const vouchers = writtenVouchers(xml);
  for (const m of vouchers) voucherNames(m[2], names);
  for (const [tag, fields] of Object.entries(IN_MASTER)) {
    for (const m of xml.matchAll(new RegExp(`<${tag} NAME="[^"]*" ACTION="(?:Create|Alter)"[^>]*>([^]*?)</${tag}>`, "g"))) {
      for (const node of childNodes(m[1])) if (fields[node.tag]) collect(names, fields[node.tag], node.inner);
      if (tag === "STOCKITEM") voucherNames(m[1], names);
    }
  }
  return names;
}

// Throws with every problem found, having sent nothing.
export async function precheckWrite(xml: string, booksFrom: string, yearStart: string): Promise<void> {
  const problems: string[] = [];
  const vouchers = writtenVouchers(xml);
  for (const [type, list] of namesIn(xml)) {
    for (const name of await missingMasters(type, list)) problems.push(`${type} '${name}' was not found in Tally`);
  }

  const booksStart = booksFrom.replace(/-/g, "");
  const seen = new Set<string>();
  for (const [, attrs, inner] of vouchers) {
    const date = childText(inner, "DATE") || /\bDATE="(\d{8})"/.exec(attrs)?.[1] || "";
    if (!/^\d{8}$/.test(date)) {
      problems.push("the voucher date is missing or not a real date");
      continue;
    }
    if (/^\d{8}$/.test(booksStart) && date < booksStart) {
      problems.push(`the date is before this company's books start (${booksFrom})`);
      continue;
    }
    const number = childText(inner, "VOUCHERNUMBER");
    const type = childText(inner, "VOUCHERTYPENAME");
    if (!number || !/ACTION="Create"/.test(attrs) || problems.length > 0) continue;
    // Numbers normally restart each financial year.
    let from = date.slice(0, 4) + (yearStart.slice(4) || "0101");
    if (from > date) from = shift(from, -1);
    const used = await listObjects(
      "Voucher",
      "Date,VoucherNumber",
      `$VoucherNumber = ${tdlText(number)} AND $VoucherTypeName = ${tdlText(type)}`,
      { from, to: shift(from, 1) }
    );
    const clash = used.find((v) => childText(v.inner, "DATE") < shift(from, 1));
    const key = `${plain(type)}|${plain(number)}|${from}`;
    if (clash) {
      const d = childText(clash.inner, "DATE");
      problems.push(`${type} number '${number}' is already used, on ${d.slice(6)}-${d.slice(4, 6)}-${d.slice(0, 4)}`);
    } else if (seen.has(key)) problems.push(`${type} number '${number}' is given twice`);
    seen.add(key);
  }
  if (problems.length > 0) {
    throw new Error(
      `Nothing was sent to Tally: ${[...new Set(problems)].join("; ")}. Check the exact name or number and try again${problems.some((p) => p.includes("already used")) ? " (or leave the number out if Tally numbers this voucher type itself)" : ""}.`
    );
  }
}
