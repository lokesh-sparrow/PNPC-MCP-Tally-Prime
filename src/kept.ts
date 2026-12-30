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

// Changed by Tally itself on every save.
const BY_TALLY = /^(ALTERID|ALTEREDON|ALTEREDBY|ALTEREDDATE|LASTVCHID|UPDATEDDATETIME|BILLID|LINEALTERID|VCHSTATUS\w*|REMOTEALT\w*|OLDAUDITENTRYIDS|AUDITED\w*|ISGSTOVRDNCRC|VOUCHERTYPEORIGNAME|PURPOSEID|BATCHID|LASTEDITEDBY|BANKKEYVALUESCRC)$/;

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
