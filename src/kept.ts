import { tallyRequestText } from "./tally.js";
import { savedId, sentWrite } from "./context.js";
import { childNodes, childText, toNumber, unescapeXml } from "./preserve.js";
import { nameIs, numberIn } from "./reads.js";
import { render } from "./templates.js";

// Tally answers "created" even when it has ignored part of what was sent: a tag
// it doesn't know, or a feature that is switched off. So after a write the saved
// record is read back and every value sent is looked for in it.

const MASTERS: Record<string, string> = {
  LEDGER: "Ledger", GROUP: "Group", STOCKITEM: "Stock Item", STOCKGROUP: "Stock Group", UNIT: "Unit", GODOWN: "Godown",
  COSTCATEGORY: "Cost Category", COSTCENTRE: "Cost Centre", VOUCHERTYPE: "Voucher Type", CURRENCY: "Currency",
};
// How the entry is shown or filed, not something the caller gave.
const OWN = /^(PERSISTEDVIEW|VCHENTRYMODE|ISINVOICE|ISPARTYLEDGER|ISDEEMEDPOSITIVE|NUMBERINGMETHOD|CALCULATIONTYPE|BILLTYPE|CHEQUEPRINTED|BANKKEYVALUESCRC|STATUS|PAYMENTMODE)$/;

type Leaf = { tag: string; value: string };
export function leaves(xml: string): Leaf[] {
  return childNodes(xml).flatMap((n) => {
    const inside = childNodes(n.inner);
    if (inside.length) return leaves(n.inner);
    const value = unescapeXml(n.inner).replace(/\s+/g, " ").trim();
    return value ? [{ tag: n.tag, value }] : [];
  });
}

const isNumber = (s: string) => /\d/.test(s) && /^[-(]?[^a-z]*[\d.,)]+\s*(\/?\s*\S+)?$/i.test(s);
export function sameValue(sent: string, saved: string): boolean {
  const [a, b] = [sent, saved].map((s) => s.toLowerCase().replace(/[^\p{L}\p{N}.%@&/()+-]+/gu, " ").trim());
  if (a === b) return true;
  if (sent.includes("=") || saved.includes("=")) return Math.abs(Math.abs(toNumber(sent)) - Math.abs(toNumber(saved))) < 0.006;
  return isNumber(sent) && isNumber(saved) && Math.abs(Math.abs(numberIn(sent)) - Math.abs(numberIn(saved))) < 0.006;
}

export function missingFrom(sent: Leaf[], saved: Leaf[]): Leaf[] {
  const seen = new Set<string>();
  return sent.filter(({ tag, value }) => {
    if (OWN.test(tag) || !/[\p{L}\p{N}]/u.test(value) || value === "No" || Number(value) === 0 || seen.has(`${tag}|${value}`)) return false;
    seen.add(`${tag}|${value}`);
    // Tally keeps a few values under another name of its own (a part number, for one).
    const distinct = value.length > 3 && /\p{L}/u.test(value);
    return !saved.some((s) => (s.tag === tag || distinct) && sameValue(value, s.value));
  });
}

// What was sent but isn't in the saved record; undefined when it can't be told.
export async function notKept(): Promise<Leaf[] | undefined> {
  const xml = sentWrite() ?? "";
  if ((xml.match(/<TALLYMESSAGE/g) ?? []).length !== 1 || (xml.match(/<VOUCHER /g) ?? []).length > 1) return undefined;
  const open = /<([A-Z]+) (?:[^>]* )?ACTION="(Create|Alter)"[^>]*>/.exec(xml);
  if (!open) return undefined;
  const tag = open[1];
  const inner = xml.slice(open.index + open[0].length, xml.lastIndexOf(`</${tag}>`));
  let request: string;
  if (tag === "VOUCHER") {
    const id = savedId() ?? /TAGVALUE="(\d+)"/.exec(open[0])?.[1];
    const date = childText(inner, "DATE") || /DATE="(\d{8})"/.exec(open[0])?.[1];
    if (!id || !date) return undefined;
    request = render("voucher-full.xml.njk", { tallyDate: date, filter: `$MasterID = ${Number(id)}` });
  } else {
    if (!MASTERS[tag]) return undefined;
    request = render("master-full.xml.njk", { type: MASTERS[tag], filter: nameIs(childText(inner, "NAME")) });
  }
  const text = await tallyRequestText(request);
  const saved = new RegExp(`<${tag} [^>]*>([^]*)</${tag}>`).exec(text)?.[1];
  return saved === undefined ? undefined : missingFrom(leaves(inner), leaves(saved));
}

// The same for several new vouchers at once, one request to a date.
export async function notKeptIn<T extends { id: number; date: string; inner: string; narration?: string }>(posted: T[]): Promise<{ narration?: string; notSaved: string }[]> {
  const out: { narration?: string; notSaved: string }[] = [];
  for (const date of new Set(posted.map((p) => p.date))) {
    const those = posted.filter((p) => p.date === date);
    const text = await tallyRequestText(render("voucher-full.xml.njk", { tallyDate: date, filter: those.map((p) => `$MasterID = ${p.id}`).join(" OR ") }));
    for (const [, inner] of text.matchAll(/<VOUCHER [^>]*>([^]*?)<\/VOUCHER>/g)) {
      const mine = those.find((p) => p.id === Number(childText(inner, "MASTERID")));
      const missing = mine ? missingFrom(leaves(mine.inner), leaves(inner)) : [];
      if (missing.length) out.push({ narration: mine!.narration, notSaved: missing.map((l) => `${l.tag.toLowerCase()} ${l.value}`).join("; ") });
    }
  }
  return out;
}

// Changed by Tally itself on every save.
const BY_TALLY = /^(ALTERID|ALTEREDON|ALTEREDBY|ALTEREDDATE|LASTVCHID|UPDATEDDATETIME|BILLID|LINEALTERID|VCHSTATUS\w*|REMOTEALT\w*|OLDAUDITENTRYIDS|AUDITED\w*|ISGSTOVRDNCRC|VOUCHERTYPEORIGNAME|PURPOSEID|BATCHID|LASTEDITEDBY|BANKKEYVALUESCRC)$/;

// What a voucher holds, one field to a line, without what Tally changes by itself:
// its own keys and marks, and the number, which moves when others are inserted.
const KEYS = /^(GUID|MASTERID|VOUCHERNUMBER|VOUCHERKEY|VOUCHERRETAINKEY|REMOTEID|VCHKEY|ENTEREDBY|CREATEDBY|CREATEDDATE|NUMBERINGSTYLE|\w*CRC)$/;
export function contentOf(voucher: string): string {
  return leaves(voucher)
    .filter((l) => !BY_TALLY.test(l.tag) && !KEYS.test(l.tag) && l.value !== "No" && !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(l.value))
    .map((l) => `${l.tag}=${l.value}`)
    .sort()
    .join("\n");
}

// The names of the fields in which two contents differ.
export function differsIn(a: string, b: string): string[] {
  const count = (s: string) => s.split("\n").reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());
  const [x, y] = [count(a), count(b)];
  const lines = [...new Set([...x.keys(), ...y.keys()])].filter((l) => l && x.get(l) !== y.get(l));
  return [...new Set(lines.map((l) => l.slice(0, l.indexOf("=")).toLowerCase()))];
}

// Everything a voucher had before a change that it doesn't have after, whatever
// the field. `expected` are the fields the change was about.
export function lostFields(before: string, after: string, expected: RegExp): string[] {
  const list = (xml: string) => leaves(xml).filter((l) => !BY_TALLY.test(l.tag) && !expected.test(l.tag) && !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(l.value));
  const left = list(after);
  return list(before)
    .filter((b) => {
      const at = left.findIndex((a) => a.tag === b.tag && (a.value === b.value || sameValue(b.value, a.value)));
      if (at >= 0) left.splice(at, 1);
      // To Tally a flag that is "No" and one that isn't there are the same.
      return at < 0 && (b.value !== "No" || left.some((a) => a.tag === b.tag && a.value === "Yes"));
    })
    .map((l) => `${l.tag.toLowerCase()} ${l.value}`);
}
