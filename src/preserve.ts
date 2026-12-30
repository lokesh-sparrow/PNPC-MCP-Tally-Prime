// Keeps what a voucher or master already holds when an edit doesn't mention it.
//
// How Tally treats an Alter, confirmed live on a test copy:
// - a header tag that is left out keeps its value; the same tag sent empty wipes it
// - sending any ledger/item line replaces all of them, and whatever the new line
//   doesn't carry is gone: cost centre, description, cheque details, and the bill
//   reference, which quietly becomes "On Account"
// - a dated list (mailing address, GST details) is replaced as a whole
// So the existing object is read first and its details are put back into the
// request, as the XML Tally itself exported.

export type XmlNode = { tag: string; full: string; inner: string };

// Direct children of an XML fragment, as raw text.
export function childNodes(xml: string): XmlNode[] {
  const nodes: XmlNode[] = [];
  const re = /<(\/?)([A-Za-z0-9_:.]+)((?:"[^"]*"|[^">])*?)(\/?)>/g;
  let depth = 0;
  let start = 0;
  let innerStart = 0;
  let tag = "";
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (m[1]) {
      depth--;
      if (depth === 0) nodes.push({ tag, full: xml.slice(start, re.lastIndex), inner: xml.slice(innerStart, m.index) });
    } else if (m[4]) {
      if (depth === 0) nodes.push({ tag: m[2], full: m[0], inner: "" });
    } else {
      if (depth === 0) {
        start = m.index;
        innerStart = re.lastIndex;
        tag = m[2];
      }
      depth++;
    }
  }
  return nodes;
}

export function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(9|10|13|3[2-9]|[4-9]\d|\d{3,6});/g, (_m, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&");
}

export function childText(inner: string, tag: string): string {
  const node = childNodes(inner).find((n) => n.tag === tag);
  return node ? unescapeXml(node.inner).trim() : "";
}

const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const sameName = (a: string, b: string) =>
  a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

const hasContent = (n: XmlNode) => childNodes(n.inner).some((c) => c.inner.trim() !== "");

function sameAmount(a: string, b: string): boolean {
  const x = toNumber(a);
  const y = toNumber(b);
  return Number.isNaN(x) || Number.isNaN(y) ? a.trim() === b.trim() : Math.abs(x - y) < 0.005;
}

// Tally exports every field it knows, most of them empty.
function withoutEmpty(xml: string): string {
  let out = xml;
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/<([\w:.]+)(?: [^>]*)?\/>/g, "").replace(/<([\w:.]+)(?: [^>]*)?>\s*<\/\1>/g, "");
  }
  return out;
}

// BILLID is Tally's own internal key; empty lists only add noise.
function tidy(xml: string): string {
  let out = xml.replace(/<BILLID[^>]*>[^<]*<\/BILLID>/g, "");
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/<([A-Za-z0-9_:.]+\.LIST)(?: [^>]*)?>\s*<\/\1>/g, "");
  }
  return out;
}

const setTag = (xml: string, tag: string, value: string) =>
  xml.replace(new RegExp(`(<${tag}(?: [^>]*)?>)[^<]*(</${tag}>)`, "g"), (_m, a, b) => a + value + b);

// An amount with the sign asked for, on both figures of a foreign one.
const signed = (amount: string, minus: boolean) =>
  amount.split("=").map((part) => part.replace(/^(\s*)-?(.*)$/, (_m, space, rest) => space + (minus ? "-" : "") + rest)).join("=");

type Rule = { tag: string; split: string; key: string; label: string };
const LINE_LISTS: Rule[] = [
  { tag: "CATEGORYALLOCATIONS.LIST", split: "COSTCENTREALLOCATIONS.LIST", key: "costCentre", label: "cost centres" },
  { tag: "BILLALLOCATIONS.LIST", split: "BILLALLOCATIONS.LIST", key: "billName", label: "bill references" },
  { tag: "BANKALLOCATIONS.LIST", split: "BANKALLOCATIONS.LIST", key: "bank", label: "bank/cheque entries" },
];
const DESCRIPTION = "UDF:USERDESCRIPTION.LIST";
// Said by the edit itself, or worked out by Tally when it saves the line.
const NOT_CARRIED = /^(LEDGERNAME|AMOUNT|ISDEEMEDPOSITIVE|ISLASTDEEMEDPOSITIVE|ISPARTYLEDGER|OLDAUDITENTRYIDS\.LIST|AUDITENTRIES\.LIST|LEDGERFROMITEM|REMOVEZEROENTRIES|LINEALTERID)$/;

// An amount in another currency comes as "-$ 500.00 @ ₹ 85.60/$  = -₹ 42800.00":
// the books, and every total, are in the last figure.
export function toNumber(s: string): number {
  if (!s.includes("=")) return Number(s.replace(/,/g, ""));
  const m = /^\s*(\(-\)|-)?[^\d]*?(\d[\d,]*(?:\.\d+)?)/.exec(s.slice(s.lastIndexOf("=") + 1));
  return m ? Number(m[2].replace(/,/g, "")) * (m[1] ? -1 : 1) : NaN;
}

const isForeign = (amount: string) => amount.includes("=");
// "-$ 500.00 @ ..." -> 500
const foreignFigure = (amount: string) => Number((/\d[\d,]*(?:\.\d+)?/.exec(amount)?.[0] ?? "").replace(/,/g, ""));

// A line in another currency, given back as a plain figure. The same amount, in
// either currency, keeps Tally's own text with its rate; for a new one the
// currency and rate have to be said.
function inOldCurrency(node: XmlNode, match: Match | undefined): XmlNode {
  const now = childText(node.inner, "AMOUNT");
  const old = match?.olds.map((o) => childNodes(o.inner).find((n) => n.tag === "AMOUNT")?.inner ?? "").find(isForeign);
  if (!old || !now || isForeign(now)) return node;
  const figure = Math.abs(toNumber(now));
  const same = [Math.abs(toNumber(old)), foreignFigure(old)].some((x) => Math.abs(x - figure) < 0.0005);
  if (!same || match!.olds.length > 1 || match!.share || toNumber(now) < 0 !== old.trim().startsWith("-")) {
    throw new Error(
      `Nothing was changed: '${childText(node.inner, "LEDGERNAME") || childText(node.inner, "STOCKITEMNAME")}' is in another currency in Tally ` +
        `(${unescapeXml(old).trim()}). To change its amount, pass the new one with currency and exchangeRate.`
    );
  }
  // Its VAT value is in the books' currency: the line keeps the one it had.
  const inner = setTag(node.inner, "AMOUNT", old).replace(/<VATEXPAMOUNT[^>]*>[^<]*<\/VATEXPAMOUNT>/, "");
  return { ...node, inner, full: node.full.replace(node.inner, () => inner) };
}

// Which existing line(s) each new line stands for. The same ledger can be on
// several lines, and an edit may reorder, merge or split them: equal amounts
// are paired first, then what is left over.
type Match = { olds: XmlNode[]; share?: boolean };
function matchLines(news: XmlNode[], olds: XmlNode[], nameTag: string): Map<XmlNode, Match> {
  const out = new Map<XmlNode, Match>();
  const nameOf = (n: XmlNode) => childText(n.inner, nameTag);
  const amountOf = (n: XmlNode) => childText(n.inner, "AMOUNT");
  const free = new Set(olds);
  for (const n of news) {
    const hit = [...free].find((o) => sameName(nameOf(o), nameOf(n)) && sameAmount(amountOf(o), amountOf(n)));
    if (hit) {
      out.set(n, { olds: [hit] });
      free.delete(hit);
    }
  }
  const left = news.filter((n) => !out.has(n));
  for (const n of left) {
    if (out.has(n)) continue;
    const group = left.filter((x) => !out.has(x) && sameName(nameOf(x), nameOf(n)));
    const before = [...free].filter((o) => sameName(nameOf(o), nameOf(n)));
    if (before.length === 0) continue;
    const sum = (list: XmlNode[]) => String(Math.round(list.reduce((t, x) => t + toNumber(amountOf(x)), 0) * 10000) / 10000);
    if (group.length === 1 && before.length > 1 && sameAmount(sum(group), sum(before))) {
      out.set(n, { olds: before });
      before.forEach((o) => free.delete(o));
    } else if (group.length > 1 && before.length === 1 && sameAmount(sum(group), sum(before))) {
      group.forEach((x) => out.set(x, { olds: before, share: true }));
      free.delete(before[0]);
    } else {
      group.forEach((x, k) => {
        if (before[k]) {
          out.set(x, { olds: [before[k]] });
          free.delete(before[k]);
        }
      });
    }
  }
  return out;
}

// NAME inside a cheque entry is Tally's own id for it. Sent back unchanged, it
// makes Tally clear the bank date (undoing the reconciliation) — confirmed live.
const withoutChequeId = (xml: string) => xml.replace(/<NAME(?: [^>]*)?>[^<]*<\/NAME>/g, "");

// One cost centre or bill on several merged lines becomes one entry.
function mergeEntries(nodes: XmlNode[], rule: Rule): string {
  if (rule.key === "bank") return nodes.map((n) => n.full).join("");
  const entries = rule.key === "costCentre"
    ? nodes.flatMap((n) => childNodes(n.inner).filter((c) => c.tag === rule.split).map((c) => ({ category: childText(n.inner, "CATEGORY"), node: c })))
    : nodes.map((n) => ({ category: "", node: n }));
  const merged = new Map<string, { category: string; node: XmlNode; amount: number }>();
  for (const e of entries) {
    const id = `${e.category}|${childText(e.node.inner, "NAME")}|${childText(e.node.inner, "BILLTYPE")}`.toLowerCase();
    const amount = toNumber(childText(e.node.inner, "AMOUNT"));
    const known = merged.get(id);
    if (known) known.amount += amount;
    else merged.set(id, { ...e, amount });
  }
  const text = (m: { node: XmlNode; amount: number }) => setTag(m.node.full, "AMOUNT", String(Math.round(m.amount * 10000) / 10000));
  if (rule.key !== "costCentre") return [...merged.values()].map(text).join("");
  const categories = [...new Set([...merged.values()].map((m) => m.category))];
  return categories
    .map((c) => {
      const inside = [...merged.values()].filter((m) => m.category === c).map(text).join("");
      const flag = childNodes(nodes[0].inner).find((n) => n.tag === "ISDEEMEDPOSITIVE")?.full ?? "";
      return `<${rule.tag}><CATEGORY>${escapeXml(c)}</CATEGORY>${flag}${inside}</${rule.tag}>`;
    })
    .join("");
}

function lineAdditions(newInner: string, match: Match, name: string, cleared: Set<string>): string {
  const now = childNodes(newInner);
  const has = (tag: string) => now.some((n) => n.tag === tag);
  const isCleared = (key: string) => cleared.has(`${name.toLowerCase()}|${key}`);
  const newAmount = childText(newInner, "AMOUNT");
  const olds = match.olds.map((o) => childNodes(o.inner));
  const oldAmount = String(Math.round(match.olds.reduce((t, o) => t + toNumber(childText(o.inner, "AMOUNT")), 0) * 10000) / 10000);
  const wasForeign = match.olds.map((o) => childText(o.inner, "AMOUNT")).find(isForeign) ?? "";
  const unchanged =
    sameAmount(newAmount, oldAmount) && isForeign(newAmount) === !!wasForeign && (!wasForeign || foreignFigure(newAmount) === foreignFigure(wasForeign));
  let added = "";
  for (const rule of LINE_LISTS) {
    if (isCleared(rule.key)) continue;
    const kept = olds.flatMap((o) => o.filter((n) => n.tag === rule.tag && hasContent(n)));
    if (kept.length === 0) continue;
    if (has(rule.tag)) continue;
    let xml = tidy(match.olds.length > 1 ? mergeEntries(kept, rule) : kept.map((n) => n.full).join(""));
    if (rule.key === "bank") xml = withoutChequeId(xml);
    if (!unchanged) {
      const parts = xml.split(`<${rule.split}`).length - 1;
      if (parts > 1) {
        throw new Error(
          `Nothing was changed: '${name}' is split over ${parts} ${rule.label} in Tally and its amount is changing from ` +
            `${oldAmount} to ${newAmount}, so the split can't be kept as it is. Change this line in Tally itself, or ` +
            `give the line's own value to replace the split with a single one.`
        );
      }
      xml = setTag(xml, "AMOUNT", newAmount);
    }
    added += xml;
  }
  if (!has(DESCRIPTION) && !isCleared("description")) {
    added += [...new Set(olds.flatMap((o) => o.filter((n) => n.tag === DESCRIPTION && hasContent(n)).map((n) => tidy(n.full))))].join("");
  }
  // Everything else on the line: VAT amounts and flags, tax details and so on.
  // With a new amount, figures equal to the old amount follow it; a list holding
  // other figures would no longer add up, so it is left for Tally to work out.
  if (match.olds.length === 1) {
    for (const n of olds[0]) {
      if (NOT_CARRIED.test(n.tag) || has(n.tag) || n.tag === DESCRIPTION || LINE_LISTS.some((r) => r.tag === n.tag)) continue;
      if (n.tag.endsWith(".LIST")) {
        if (hasContent(n) && (unchanged || !/<[A-Z]*(AMOUNT|VALUE)[ >]/.test(n.inner))) added += tidy(n.full);
        continue;
      }
      const value = n.inner.trim();
      if (!value) continue;
      if (unchanged || !(/^-?\d[\d,]*\.\d+$/.test(value) || isForeign(value))) added += n.full;
      else if (Math.abs(toNumber(value)) === Math.abs(toNumber(oldAmount))) {
        added += setTag(n.full, n.tag, signed(newAmount, toNumber(value) < 0));
      }
    }
  }
  return added;
}

// A cheque entry given in part (say, only its bank date) keeps the rest of the
// one already there.
function completeCheque(node: XmlNode, match: Match | undefined): XmlNode {
  const given = childNodes(node.inner).find((n) => n.tag === "BANKALLOCATIONS.LIST");
  const before = match?.olds.flatMap((o) => childNodes(o.inner).filter((n) => n.tag === "BANKALLOCATIONS.LIST" && hasContent(n))) ?? [];
  if (!given || before.length !== 1) return node;
  const now = childNodes(given.inner);
  const type = childText(given.inner, "TRANSACTIONTYPE");
  if (type && type !== childText(before[0].inner, "TRANSACTIONTYPE")) return node;
  const rest = childNodes(before[0].inner).filter((n) => n.inner.trim() && n.tag !== "NAME" && !now.some((x) => x.tag === n.tag));
  const full = `<${given.tag}>${given.inner}${tidy(rest.map((n) => n.full).join(""))}</${given.tag}>`;
  const inner = node.inner.replace(given.full, () => full);
  return { ...node, inner, full: node.full.replace(node.inner, () => inner) };
}

// A bill named again keeps its type and credit period, unless a new type is given.
function completeBill(node: XmlNode, match: Match | undefined, typeGiven: boolean): XmlNode {
  const given = childNodes(node.inner).filter((n) => n.tag === "BILLALLOCATIONS.LIST");
  if (given.length !== 1) return node;
  const before = (match?.olds ?? []).flatMap((o) => childNodes(o.inner)).filter((n) => n.tag === "BILLALLOCATIONS.LIST" && sameName(childText(n.inner, "NAME"), childText(given[0].inner, "NAME")));
  if (before.length !== 1 || (typeGiven && childText(before[0].inner, "BILLTYPE") !== childText(given[0].inner, "BILLTYPE"))) return node;
  const own = childNodes(given[0].inner).filter((n) => n.tag !== "BILLTYPE" && n.tag !== "NAME");
  const rest = childNodes(before[0].inner).filter((n) => n.inner.trim() && !own.some((x) => x.tag === n.tag));
  const full = `<${given[0].tag}>${tidy(rest.map((n) => n.full).join(""))}${own.map((n) => n.full).join("")}</${given[0].tag}>`;
  const inner = node.inner.replace(given[0].full, () => full);
  return { ...node, inner, full: node.full.replace(node.inner, () => inner) };
}

const addInside = (node: XmlNode, extra: string) =>
  extra ? node.full.slice(0, node.full.lastIndexOf("</")) + extra + `</${node.tag}>` : node.full;

const INVENTORY = ["ALLINVENTORYENTRIES.LIST", "INVENTORYENTRIESIN.LIST", "INVENTORYENTRIESOUT.LIST"];

export type KeepOptions = {
  // "<ledger or item name, lower case>|<detail>" the caller asked to remove.
  cleared: Set<string>;
  canSetDiscount: boolean;
  // The item lines as the caller gave them.
  items: ItemGiven[];
  // Ledgers (lower case) for which a kind of bill reference was given.
  billTypeGiven: Set<string>;
  // The caller asked for the tax to be taken off.
  taxRemoved: boolean;
  // Ledgers (lower case) that sound like a tax but are income or expense.
  notTax?: Set<string>;
  // Item tools only send the party and tax lines they know about.
  isItemTool: boolean;
};
export type ItemGiven = { stockItem?: unknown; qty?: unknown; discountPercent?: unknown; batchName?: unknown; godown?: unknown };

const FIGURE = /RATE|AMOUNT|QTY|VALUE|DISCOUNT/;
const LINKS = ["BATCHNAME", "TRACKINGNUMBER", "ORDERNO", "ORDERDUEDATE"];

// The batches of an item line: godown, batch, expiry, and the delivery note and
// order it belongs to. What the caller didn't give stays as it is in Tally.
function keepBatches(fresh: XmlNode[], olds: XmlNode[], line: { name: string; amount: string; qty: string; same: boolean }, given: ItemGiven): string {
  if (olds.length === 0) return fresh.map((n) => n.full).join("");
  const sent = fresh.length ? childNodes(fresh[0].inner) : [];
  const godownStays = given.godown === undefined || olds.every((b) => sameName(childText(b.inner, "GODOWNNAME"), String(given.godown)));
  const orderStays = sent.filter((n) => /^ORDER(NO|DUEDATE)$/.test(n.tag)).every((n) => olds.every((b) => childText(b.inner, n.tag) === unescapeXml(n.inner).trim()));
  if (line.same && godownStays && orderStays && given.batchName === undefined) return tidy(olds.map((n) => n.full).join(""));
  const differ = LINKS.filter((t) => new Set(olds.map((b) => childText(b.inner, t))).size > 1 && !(t === "BATCHNAME" && given.batchName !== undefined) && !sent.some((n) => n.tag === t && t.startsWith("ORDER")));
  if (olds.length > 1 && (differ.length > 0 || given.godown === undefined)) {
    throw new Error(
      `Nothing was changed: '${line.name}' is split over ${olds.length} godowns or batches in Tally, and this edit changes the line, ` +
        "so the split can't be kept as it is. Pass godown and batchName to put it all in one, or change it in Tally itself."
    );
  }
  const mine = (n: XmlNode) => (/GODOWNNAME$/.test(n.tag) ? given.godown !== undefined || !childText(olds[0].inner, n.tag) : n.tag === "BATCHNAME" ? given.batchName !== undefined || !childText(olds[0].inner, n.tag) : true);
  const own = fresh.length ? sent.filter(mine) : childNodes(`<AMOUNT>${line.amount}</AMOUNT><ACTUALQTY> ${line.qty}</ACTUALQTY><BILLEDQTY> ${line.qty}</BILLEDQTY>`);
  const otherBatch = given.batchName !== undefined && !sameName(String(given.batchName), childText(olds[0].inner, "BATCHNAME"));
  const kept = childNodes(olds[0].inner).filter(
    (n) => n.inner.trim() && !own.some((x) => x.tag === n.tag) && !(FIGURE.test(n.tag) && !n.tag.endsWith(".LIST")) && !(otherBatch && /^(MFDON|EXPIRYPERIOD|BATCHID)$/.test(n.tag))
  );
  return `<BATCHALLOCATIONS.LIST>${tidy(kept.map((n) => n.full).join(""))}${own.map((n) => n.full).join("")}</BATCHALLOCATIONS.LIST>`;
}

function keepItemDetails(node: XmlNode, olds: XmlNode[], name: string, opts: KeepOptions, given: ItemGiven): string {
  const old = olds[0];
  const now = childNodes(node.inner);
  const before = childNodes(old.inner);
  const amount = childText(node.inner, "AMOUNT");
  const qty = childText(node.inner, "ACTUALQTY");
  const discounts = [...new Set(olds.map((o) => parseFloat(childText(o.inner, "DISCOUNT")) || 0))].filter((d) => d > 0);
  if (opts.canSetDiscount && given.discountPercent === undefined && discounts.length > 0) {
    throw new Error(
      `Nothing was changed: '${name}' has a ${discounts.join("% / ")}% discount in Tally that this edit ` +
        `doesn't mention. Pass discountPercent on this item to keep it, or 0 to remove it.`
    );
  }
  const sum = (tag: string) => olds.reduce((t, o) => t + (tag === "AMOUNT" ? toNumber(childText(o.inner, tag)) : parseFloat(childText(o.inner, tag).replace(/,/g, ""))), 0);
  const same = sameAmount(amount, String(sum("AMOUNT"))) && parseFloat(qty) === sum("ACTUALQTY");
  const isBatch = (n: XmlNode) => n.tag === "BATCHALLOCATIONS.LIST";
  const batches = keepBatches(now.filter(isBatch), olds.flatMap((o) => childNodes(o.inner)).filter((n) => isBatch(n) && hasContent(n)), { name, amount, qty, same }, given);
  let body = "";
  let placed = false;
  for (const n of now) {
    if (isBatch(n)) continue;
    if (n.tag === "ACCOUNTINGALLOCATIONS.LIST") {
      if (!placed) body += batches;
      placed = true;
      const ledger = childText(n.inner, "LEDGERNAME");
      const was = before.find((b) => b.tag === n.tag && sameName(childText(b.inner, "LEDGERNAME"), ledger));
      body += addInside(n, was ? lineAdditions(n.inner, { olds: [was] }, ledger, opts.cleared) : "");
    } else body += n.full;
  }
  if (!placed) body += batches;
  if (!now.some((n) => n.tag === "BASICUSERDESCRIPTION.LIST") && !opts.cleared.has(`${name.toLowerCase()}|description`)) {
    body += before.filter((n) => n.tag === "BASICUSERDESCRIPTION.LIST" && hasContent(n)).map((n) => n.full).join("");
  }
  // The item's other fields (tax details and so on) go back as they were when
  // the line itself isn't changing.
  if (same && olds.length === 1) {
    for (const n of before) {
      const handled = /^(STOCKITEMNAME|RATE|DISCOUNT|BILLEDQTY|ACTUALQTY|BASICUSERDESCRIPTION\.LIST|BATCHALLOCATIONS\.LIST|ACCOUNTINGALLOCATIONS\.LIST)$/;
      if (handled.test(n.tag) || NOT_CARRIED.test(n.tag) || now.some((x) => x.tag === n.tag) || !n.inner.trim()) continue;
      if (!n.tag.endsWith(".LIST")) body += n.full;
      else if (hasContent(n)) body += tidy(n.full);
    }
  }
  return node.full.slice(0, node.full.indexOf(">") + 1) + body + `</${node.tag}>`;
}

const TAX = /(^|[^a-z])(vat|gst|cgst|sgst|igst|utgst|cess|tax)([^a-z]|$)/i;
// Which tax a ledger is for, by its name. "other" stands beside VAT or GST, never in its place.
const taxKind = (name: string): string => {
  const has = (words: string) => new RegExp(`(^|[^a-z])(${words})([^a-z]|$)`, "i").test(name);
  if (has("rcm|cess|excise|tcs|tds|customs|withholding") || /reverse/i.test(name)) return "other";
  return has("igst") ? "igst" : has("cgst") ? "cgst" : has("sgst|utgst") ? "sgst" : has("vat|gst") ? "vat" : "unclear";
};
export const looksLikeTax = (name: string): boolean => TAX.test(name);

// Whether the new tax ledgers clearly stand for the old ones: one for one, or
// IGST for CGST and SGST. Anything else could leave both on the invoice.
function replaces(fresh: string[], old: string[]): boolean {
  const [now, was] = [fresh.map(taxKind).sort(), old.map(taxKind).sort()];
  if (now.join() === was.join()) return true;
  if (now.length !== 1) return false;
  const half = /^(cgst|sgst)$/;
  return was.length === 1 ? !half.test(now[0]) && !half.test(was[0]) : was.join() === "cgst,sgst" && /^(igst|vat)$/.test(now[0]);
}

// An item tool sends the items, the party and the tax it was given. Any other
// ledger line the voucher has (freight, round-off, a tax not mentioned) goes back
// as it is when the items still add up to the same; otherwise the edit is refused,
// since what those lines should be then isn't known.
function restoreLines(nodes: XmlNode[], before: XmlNode[], xmlParty: string, oldParty: string, opts: KeepOptions): XmlNode[] {
  const isLine = (n: XmlNode) => /^(ALL)?LEDGERENTRIES\.LIST$/.test(n.tag);
  const own = before.filter((n) => n.tag === "LEDGERENTRIES.LIST" && hasContent(n));
  const nameOf = (n: XmlNode) => childText(n.inner, "LEDGERNAME");
  const inItems = [...before, ...nodes].filter((n) => INVENTORY.includes(n.tag)).flatMap((n) => childNodes(n.inner)).filter((n) => n.tag === "ACCOUNTINGALLOCATIONS.LIST").map(nameOf);
  const lines = own.length ? own : before.filter((n) => n.tag === "ALLLEDGERENTRIES.LIST" && hasContent(n) && !inItems.some((i) => sameName(i, nameOf(n))));
  const sent = nodes.filter(isLine).map(nameOf);
  const known = (list: string[], name: string) => list.some((x) => sameName(x, name));
  let lost = lines.filter((n) => !known(sent, nameOf(n)) && !sameName(nameOf(n), oldParty) && childText(n.inner, "ISPARTYLEDGER") !== "Yes");
  const lostTax = lost.filter((n) => TAX.test(nameOf(n)) && taxKind(nameOf(n)) !== "other" && !opts.notTax?.has(nameOf(n).toLowerCase()));
  const newTax = sent.filter((l) => !sameName(l, xmlParty) && !known(lines.map(nameOf), l));
  if (!opts.taxRemoved && lostTax.length > 0 && newTax.length > 0 && !replaces(newTax, lostTax.map(nameOf))) {
    throw new Error(
      `Nothing was changed: this voucher has ${lostTax.map((n) => `'${nameOf(n)}' ${childText(n.inner, "AMOUNT")}`).join(" and ")} in Tally, and the edit brings ` +
        `${newTax.map((l) => `'${l}'`).join(" and ")}. It isn't clear whether that comes in their place or on top. Use the same tax ledger, or change this voucher in Tally itself.`
    );
  }
  if (opts.taxRemoved || newTax.length > 0) lost = lost.filter((n) => !lostTax.includes(n));
  if (lost.length === 0) return [];
  const amounts = (list: XmlNode[]) => list.map((n) => childText(n.inner, "AMOUNT"));
  const total = (list: string[]) => list.reduce((t, a) => t + toNumber(a), 0);
  const isItem = (n: XmlNode) => INVENTORY.includes(n.tag) && !!childText(n.inner, "STOCKITEMNAME");
  const party = nodes.findIndex((n) => isLine(n) && sameName(nameOf(n), xmlParty));
  const everything = amounts([...nodes.filter(isItem), ...nodes.filter(isLine), ...lost]);
  if (party < 0 || everything.some(isForeign) || !sameAmount(String(total(amounts(nodes.filter(isItem)))), String(total(amounts(before.filter(isItem)))))) {
    throw new Error(
      `Nothing was changed: this voucher also has ${lost.map((n) => `'${nameOf(n)}' ${childText(n.inner, "AMOUNT")}`).join(", ")} in Tally, which this edit would remove. ` +
        (lost.every((n) => TAX.test(nameOf(n))) ? 'Pass vatLedger and vatRatePercent if this tool has them, so the tax is worked out again (vatLedger "" takes it off). ' : "") +
        "Otherwise change this voucher in Tally itself."
    );
  }
  const others = total(amounts([...nodes.filter(isItem), ...nodes.filter((n, i) => isLine(n) && i !== party), ...lost]));
  const full = setTag(nodes[party].full, "AMOUNT", String(Math.round(-others * 10000) / 10000));
  nodes[party] = childNodes(full)[0];
  return childNodes(linesAsTheyAre(lost.map((n) => ({ ...n, tag: "LEDGERENTRIES.LIST" }))));
}

// Which of the item lines given by the caller each item line of the request is.
function givenFor(nodes: XmlNode[], items: ItemGiven[]): Map<XmlNode, ItemGiven> {
  const free = [...items];
  const out = new Map<XmlNode, ItemGiven>();
  for (const n of nodes) {
    const alike = free.filter((i) => sameName(String(i.stockItem ?? ""), childText(n.inner, "STOCKITEMNAME")));
    const hit = alike.find((i) => Number(i.qty) === parseFloat(childText(n.inner, "ACTUALQTY"))) ?? alike[0];
    if (hit) {
      out.set(n, hit);
      free.splice(free.indexOf(hit), 1);
    }
  }
  return out;
}

// existingInner: the inside of the <VOUCHER> element Tally exported.
export function keepVoucherDetails(xml: string, existingInner: string, opts: KeepOptions): string {
  const open = xml.match(/<VOUCHER [^>]*>/);
  const end = xml.lastIndexOf("</VOUCHER>");
  if (!open || end < 0) return xml;
  const from = open.index! + open[0].length;
  const nodes = childNodes(xml.slice(from, end));
  const before = childNodes(existingInner);
  const own = before.filter((n) => n.tag === "LEDGERENTRIES.LIST" && hasContent(n));
  const all = before.filter((n) => n.tag === "ALLLEDGERENTRIES.LIST" && hasContent(n));
  const isLedgerLine = (n: XmlNode) => n.tag === "LEDGERENTRIES.LIST" || n.tag === "ALLLEDGERENTRIES.LIST";
  const foreignItem = before.find((n) => INVENTORY.includes(n.tag) && isForeign(childText(n.inner, "AMOUNT")));
  if (foreignItem && nodes.some((n) => INVENTORY.includes(n.tag) && !isForeign(childText(n.inner, "AMOUNT")))) {
    throw new Error(
      `Nothing was changed: this voucher is in another currency in Tally (${childText(foreignItem.inner, "AMOUNT")}). ` +
        "Pass currency and exchangeRate with the edit, and the rates in that currency."
    );
  }

  const isItem = (n: XmlNode) => INVENTORY.includes(n.tag) && hasContent(n);
  if (!opts.isItemTool && nodes.some(isLedgerLine) && !nodes.some(isItem) && before.some(isItem)) {
    throw new Error(
      "Nothing was changed: this voucher has stock items, and sending only its ledger lines would remove them. Use the tool for it " +
        "(update_sales_invoice, update_purchase_invoice and so on), or leave the lines out to change only the narration or header."
    );
  }
  const restored = opts.isItemTool ? restoreLines(nodes, before, childText(xml.slice(from, end), "PARTYLEDGERNAME"), childText(existingInner, "PARTYLEDGERNAME"), opts) : [];
  nodes.push(...restored);
  const asked = givenFor(nodes.filter(isItem), opts.items);

  const oldLines = own.length >= all.length ? own : all;
  const ledgerMatch = matchLines(nodes.filter(isLedgerLine), oldLines, "LEDGERNAME");
  // Moved to another party: its line stands for the old party's, with the bill the
  // voucher opened itself. Bills it was set against belong to the old party.
  const [partyNow, partyWas] = [childText(xml.slice(from, end), "PARTYLEDGERNAME"), childText(existingInner, "PARTYLEDGERNAME")];
  const moved = partyNow && partyWas && !sameName(partyNow, partyWas) ? nodes.find((n) => isLedgerLine(n) && !ledgerMatch.has(n) && sameName(childText(n.inner, "LEDGERNAME"), partyNow)) : undefined;
  const oldParty = oldLines.find((n) => sameName(childText(n.inner, "LEDGERNAME"), partyWas));
  if (moved && oldParty && ![...ledgerMatch.values()].some((m) => m.olds.includes(oldParty))) {
    const isBill = (n: XmlNode) => n.tag === "BILLALLOCATIONS.LIST" && hasContent(n);
    const parts = childNodes(oldParty.inner);
    const bills = parts.filter(isBill);
    const staying = bills.filter((n) => /^(New Ref|Advance)$/.test(childText(n.inner, "BILLTYPE")));
    const short = staying.length > 0 && staying.length < bills.length;
    if (short && staying.length > 1 && !childNodes(moved.inner).some(isBill)) {
      throw new Error(`Nothing was changed: part of this voucher is set against bills of '${partyWas}', which '${partyNow}' doesn't have. Pass billName for the new party's bill.`);
    }
    // What was set against the old party's bills joins the voucher's own bill.
    const inner = parts
      .filter((n) => !isBill(n) || staying.includes(n))
      .map((n) => (short && isBill(n) ? setTag(n.full, "AMOUNT", childText(oldParty.inner, "AMOUNT")) : n.full)).join("");
    ledgerMatch.set(moved, { olds: [{ ...oldParty, inner }] });
  }
  // Tally takes the first line as the voucher's party, so lines stay in the
  // order the voucher had, whatever order the edit lists them in.
  const place = (n: XmlNode) => oldLines.indexOf((n === moved ? oldParty : ledgerMatch.get(n)?.olds[0]) as XmlNode);
  const slots = nodes.map((n, i) => (isLedgerLine(n) ? i : -1)).filter((i) => i >= 0);
  const sorted = slots.map((i) => nodes[i]);
  sorted.sort((x, y) => (place(x) < 0 ? oldLines.length : place(x)) - (place(y) < 0 ? oldLines.length : place(y)));
  slots.forEach((slot, i) => (nodes[slot] = sorted[i]));
  const itemMatch = new Map<XmlNode, Match>();
  for (const tag of INVENTORY) {
    const pairs = matchLines(nodes.filter((n) => n.tag === tag), before.filter((n) => n.tag === tag), "STOCKITEMNAME");
    pairs.forEach((m, n) => itemMatch.set(n, m));
  }
  const body = nodes.map((n) => {
    if (isLedgerLine(n)) {
      const name = childText(n.inner, "LEDGERNAME");
      const match = ledgerMatch.get(n);
      if (restored.includes(n)) return n.full;
      const line = completeBill(completeCheque(inOldCurrency(n, match), match), match, opts.billTypeGiven.has(name.toLowerCase()));
      return match ? addInside(line, lineAdditions(line.inner, match, name, opts.cleared)) : line.full;
    }
    if (INVENTORY.includes(n.tag)) {
      const olds = itemMatch.get(n)?.olds;
      return olds?.length ? keepItemDetails(n, olds, childText(n.inner, "STOCKITEMNAME"), opts, asked.get(n) ?? {}) : n.full;
    }
    return n.full;
  });
  return xml.slice(0, from) + body.join("\n") + xml.slice(end);
}

// Mailing address / GST details: a list of dated versions. Updates the version
// in force (or the one for the date given) and sends the others back untouched.
export function keepDatedVersions(xml: string, existingInner: string, tag: string, dateGiven: boolean): string {
  const start = xml.indexOf(`<${tag}>`);
  const end = xml.lastIndexOf(`</${tag}>`);
  const old = childNodes(existingInner).filter((n) => n.tag === tag && childText(n.inner, "APPLICABLEFROM"));
  if (start < 0 || end < 0 || old.length === 0) return xml;
  const dateOf = (n: XmlNode) => childText(n.inner, "APPLICABLEFROM");
  old.sort((a, b) => dateOf(a).localeCompare(dateOf(b)));
  const sent = childNodes(xml.slice(start + tag.length + 2, end));
  const date = dateGiven ? sent.find((n) => n.tag === "APPLICABLEFROM")!.inner.trim() : dateOf(old[old.length - 1]);
  const base = old.filter((n) => dateOf(n) <= date).pop();
  const merged = base ? childNodes(base.inner).filter((n) => !sent.some((s) => s.tag === n.tag)) : [];
  const fresh = sent.filter((n) => n.tag !== "APPLICABLEFROM").map((n) => n.full).join("");
  const version =
    `<${tag}><APPLICABLEFROM>${date}</APPLICABLEFROM>` +
    fresh + tidy(merged.filter((n) => n.tag !== "APPLICABLEFROM").map((n) => n.full).join("")) + `</${tag}>`;
  const others = old.filter((n) => dateOf(n) !== date).map((n) => tidy(n.full)).join("");
  return xml.slice(0, start) + others + version + xml.slice(end + tag.length + 3);
}

// What a voucher holds that somebody would miss, as "what: value" lines.
export function voucherDetails(existingInner: string): string[] {
  const top = childNodes(existingInner);
  const out: string[] = [];
  const header: Record<string, string> = {
    NARRATION: "narration", REFERENCE: "reference", REFERENCEDATE: "reference date", PARTYMAILINGNAME: "buyer name",
    TRADERCONSVATTINNO: "buyer TRN", EMIRATEPOS: "place of supply", COSTCENTRENAME: "cost centre box",
  };
  for (const [tag, label] of Object.entries(header)) {
    const value = childText(existingInner, tag);
    if (value) out.push(`${label}: ${value}`);
  }
  for (const line of top.filter((n) => INVENTORY.includes(n.tag) && hasContent(n))) {
    const item = childText(line.inner, "STOCKITEMNAME");
    if (parseFloat(childText(line.inner, "DISCOUNT")) > 0) out.push(`discount on ${item}: ${childText(line.inner, "DISCOUNT")}%`);
    for (const n of childNodes(line.inner)) {
      if (n.tag === "BASICUSERDESCRIPTION.LIST") for (const d of childNodes(n.inner)) if (d.inner.trim()) out.push(`description on ${item}: ${unescapeXml(d.inner).trim()}`);
      if (n.tag !== "BATCHALLOCATIONS.LIST") continue;
      for (const [tag, label] of [["GODOWNNAME", "godown"], ["BATCHNAME", "batch"], ["EXPIRYPERIOD", "expiry"], ["TRACKINGNUMBER", "tracking number"], ["ORDERNO", "order"], ["ORDERDUEDATE", "order due"]]) {
        const value = childText(n.inner, tag);
        if (value && !/Not Applicable$/.test(value) && value !== "Primary Batch") out.push(`${label} of ${item}: ${value}`);
      }
    }
  }
  for (const line of ledgerLines(top)) {
    const ledger = childText(line.inner, "LEDGERNAME");
    for (const n of childNodes(line.inner)) {
      if (n.tag === "BILLALLOCATIONS.LIST" && childText(n.inner, "NAME")) {
        out.push(`${childText(n.inner, "BILLTYPE")} bill on ${ledger}: ${childText(n.inner, "NAME")}`);
        if (childText(n.inner, "BILLCREDITPERIOD")) out.push(`credit period of bill ${childText(n.inner, "NAME")}: ${childText(n.inner, "BILLCREDITPERIOD")}`);
      }
      if (n.tag === "BANKALLOCATIONS.LIST") {
        for (const [tag, label] of [["BANKERSDATE", "bank date"], ["INSTRUMENTNUMBER", "cheque/transfer number"], ["INSTRUMENTDATE", "cheque date"], ["PAYMENTFAVOURING", "payee"]]) {
          if (childText(n.inner, tag)) out.push(`${label} on ${ledger}: ${childText(n.inner, tag)}`);
        }
      }
      if (n.tag === "CATEGORYALLOCATIONS.LIST") {
        for (const c of childNodes(n.inner)) if (c.tag === "COSTCENTREALLOCATIONS.LIST") out.push(`cost centre on ${ledger}: ${childText(c.inner, "NAME")}`);
      }
      if (n.tag === DESCRIPTION) for (const d of childNodes(n.inner)) if (d.inner.trim()) out.push(`description on ${ledger}: ${unescapeXml(d.inner).trim()}`);
    }
  }
  return out;
}

// Its lines with their figures, as "ledger amount" and "item quantity = amount".
export function voucherFigures(existingInner: string): string[] {
  const top = childNodes(existingInner);
  return [
    ...top.filter((n) => INVENTORY.includes(n.tag) && hasContent(n)).map((n) => `${childText(n.inner, "STOCKITEMNAME")} ${childText(n.inner, "ACTUALQTY")} = ${childText(n.inner, "AMOUNT")}`),
    ...ledgerLines(top).map((n) => `${childText(n.inner, "LEDGERNAME")} ${childText(n.inner, "AMOUNT")}`),
  ];
}

// The voucher's own ledger lines, to send back with an edit that has none. Left
// out, Tally puts its lines back itself, but clears the bank date on them, which
// undoes the reconciliation (seen live). Undefined when there is none to lose.
export function linesToKeep(existingInner: string): string | undefined {
  const top = childNodes(existingInner);
  if (!ledgerLines(top).some((l) => childNodes(l.inner).some((n) => n.tag === "BANKALLOCATIONS.LIST" && childText(n.inner, "BANKERSDATE")))) return undefined;
  return linesWithLedger(existingInner);
}

export type PartyFacts = { mailingName: string; address?: string[]; state?: string; country?: string; vatDealerType?: string; trn?: string; gstin?: string; gstRegistrationType?: string; pincode?: string };

// A voucher moved to another party still carries the old one's name, address and
// tax number, because Tally keeps every header field that isn't sent. So each one
// is sent with what the new party has, or empty. On a purchase the "buyer" and
// "consignee" are the company itself, and stay.
export function newPartyHeader(xml: string, existingInner: string, party: PartyFacts, isPurchase: boolean): string {
  const open = /<VOUCHER [^>]*>/.exec(xml);
  if (!open) return xml;
  const start = open.index + open[0].length;
  const sent = childNodes(xml.slice(start, xml.lastIndexOf("</VOUCHER>")));
  const before = childNodes(existingInner);
  const ours = /^(BASICBUYER|CONSIGNEE)/;
  const facts: Record<string, string | string[] | undefined> = {
    PARTYMAILINGNAME: party.mailingName, BASICBUYERNAME: party.mailingName, CONSIGNEEMAILINGNAME: party.mailingName,
    "ADDRESS.LIST": party.address, "BASICBUYERADDRESS.LIST": party.address,
    STATENAME: party.state, CONSIGNEESTATENAME: party.state, COUNTRYOFRESIDENCE: party.country, CONSIGNEECOUNTRYNAME: party.country,
    VATDEALERTYPE: party.vatDealerType, TRADERCONSVATTINNO: party.trn, BASICBUYERSSALESTAXNO: party.trn,
    PARTYGSTIN: party.gstin, CONSIGNEEGSTIN: party.gstin, GSTREGISTRATIONTYPE: party.gstRegistrationType,
    PARTYPINCODE: party.pincode, CONSIGNEEPINCODE: party.pincode,
  };
  let added = "";
  for (const [tag, value] of Object.entries(facts)) {
    if ((isPurchase && ours.test(tag)) || sent.some((n) => n.tag === tag)) continue;
    const had = before.some((n) => n.tag === tag && n.inner.trim() && (!tag.endsWith(".LIST") || hasContent(n)));
    if (!had && !value?.length) continue;
    if (tag.endsWith(".LIST")) {
      const line = tag.replace(".LIST", "");
      added += `<${tag} TYPE="String">${(value?.length ? (value as string[]) : [""]).map((l) => `<${line}>${escapeXml(l)}</${line}>`).join("")}</${tag}>`;
    } else added += `<${tag}>${escapeXml((value as string) ?? "")}</${tag}>`;
  }
  return xml.slice(0, start) + added + xml.slice(start);
}

// A named list inside a master (a component list, a number series): the one being
// changed keeps what isn't mentioned, and the others go back untouched.
export function keepNamedLists(xml: string, existingInner: string, tag: string, nameTag: string): string {
  const start = xml.indexOf(`<${tag}>`);
  const end = xml.indexOf(`</${tag}>`);
  const old = childNodes(existingInner).filter((n) => n.tag === tag && hasContent(n));
  if (start < 0 || end < 0 || old.length === 0) return xml;
  const sent = childNodes(xml.slice(start + tag.length + 2, end));
  const name = unescapeXml(sent.find((n) => n.tag === nameTag)?.inner ?? "");
  const same = old.find((n) => sameName(childText(n.inner, nameTag), name));
  const rest = same ? childNodes(same.inner).filter((n) => n.inner.trim() && !sent.some((x) => x.tag === n.tag)) : [];
  const own = `<${tag}>${sent.map((n) => n.full).join("")}${tidy(rest.map((n) => n.full).join(""))}</${tag}>`;
  return xml.slice(0, start) + old.map((n) => (n === same ? own : tidy(n.full))).join("") + (same ? "" : own) + xml.slice(end + tag.length + 3);
}

function ledgerLines(top: XmlNode[]): XmlNode[] {
  const all = top.filter((n) => n.tag === "ALLLEDGERENTRIES.LIST" && hasContent(n));
  return all.length ? all : top.filter((n) => n.tag === "LEDGERENTRIES.LIST" && hasContent(n));
}

function linesAsTheyAre(top: XmlNode[], change: (line: XmlNode, kept: XmlNode[]) => XmlNode[] = (_l, kept) => kept): string {
  return ledgerLines(top)
    .map((l) => {
      const kept = childNodes(l.inner).filter((n) => !/^(OLDAUDITENTRYIDS\.LIST|AUDITENTRIES\.LIST|ISLASTDEEMEDPOSITIVE)$/.test(n.tag) && n.inner.trim());
      const inner = change(l, kept).map((n) => (n.tag === "BANKALLOCATIONS.LIST" ? withoutChequeId(n.full) : n.full)).join("");
      // Line breaks between tags would go out as character codes, which Tally can't read there.
      return withoutEmpty(`<${l.tag}>${tidy(inner)}</${l.tag}>`.replace(/>\s+</g, "><"));
    })
    .join("");
}

// The same lines with the bank's cleared date set (or removed, when empty).
export function linesWithBankDate(existingInner: string, bank: string, bankDate: string): string {
  const top = childNodes(existingInner);
  if (top.some((n) => INVENTORY.includes(n.tag) && hasContent(n))) throw new Error("this voucher has stock items, so set its bank date in Tally itself");
  if (!ledgerLines(top).some((l) => sameName(childText(l.inner, "LEDGERNAME"), bank))) throw new Error(`'${bank}' isn't on this voucher`);
  const voucherDate = childText(existingInner, "DATE");
  const node = (tag: string, inner: string): XmlNode => ({ tag, inner, full: `<${tag}>${inner}</${tag}>` });
  return linesAsTheyAre(top, (line, kept) => {
    if (!sameName(childText(line.inner, "LEDGERNAME"), bank)) return kept;
    const dated = bankDate ? `<BANKERSDATE>${bankDate}</BANKERSDATE>` : "";
    if (!kept.some((n) => n.tag === "BANKALLOCATIONS.LIST" && hasContent(n))) {
      const amount = childText(line.inner, "AMOUNT");
      const made = `<DATE>${voucherDate}</DATE><INSTRUMENTDATE>${voucherDate}</INSTRUMENTDATE>${dated}<TRANSACTIONTYPE>Others</TRANSACTIONTYPE><AMOUNT>${amount}</AMOUNT>`;
      return [...kept.filter((n) => n.tag !== "BANKALLOCATIONS.LIST"), node("BANKALLOCATIONS.LIST", made)];
    }
    return kept.map((n) => {
      if (n.tag !== "BANKALLOCATIONS.LIST") return n;
      const rest = childNodes(n.inner).filter((c) => !/^(BANKERSDATE|BANKMANUALSTATUS|BANKRECONSTATUS)$/.test(c.tag)).map((c) => c.full).join("");
      return node(n.tag, dated + rest);
    });
  });
}

export type Allocation = { costCentre: string; costCategory: string };

// The voucher's lines as they are, with the given ledgers put under a cost
// centre. On an invoice with items, the sales or purchase ledger is inside each
// item line. `touched` says which ledgers were changed.
export function linesWithCostCentre(existingInner: string, wanted: Map<string, Allocation>, replace: boolean): { lines: string; touched: string[]; centres: string[] } {
  const top = childNodes(existingInner);
  const touched: string[] = [];
  const centres: string[] = [];
  const lines = eachLine(top, (ledger, inner) => {
    const to = wanted.get(ledger.trim().toLowerCase());
    if (!to) return inner;
    const has = inner.filter((n) => n.tag === "CATEGORYALLOCATIONS.LIST" && hasContent(n));
    if (has.length > 0 && !replace) return inner;
    const only = has.length === 1 ? childNodes(has[0].inner).filter((n) => n.tag === "COSTCENTREALLOCATIONS.LIST") : [];
    if (only.length === 1 && sameName(childText(only[0].inner, "NAME"), to.costCentre)) return inner;
    const amount = inner.find((n) => n.tag === "AMOUNT")?.inner ?? "";
    const side = inner.find((n) => n.tag === "ISDEEMEDPOSITIVE")?.full ?? "";
    touched.push(ledger);
    centres.push(to.costCentre);
    const made = `<CATEGORY>${escapeXml(to.costCategory)}</CATEGORY>${side}<COSTCENTREALLOCATIONS.LIST><NAME>${escapeXml(to.costCentre)}</NAME><AMOUNT>${amount}</AMOUNT></COSTCENTREALLOCATIONS.LIST>`;
    return [...inner.filter((n) => n.tag !== "CATEGORYALLOCATIONS.LIST"), { tag: "CATEGORYALLOCATIONS.LIST", inner: made, full: `<CATEGORYALLOCATIONS.LIST>${made}</CATEGORYALLOCATIONS.LIST>` }];
  });
  return { lines, touched, centres };
}

// The same lines, with part of what is On Account for a party put against bills.
export function linesWithBills(existingInner: string, party: string, bills: { name: string; amount: number }[], places = 2): string {
  let left = bills.map((b) => ({ ...b }));
  const out = eachLine(childNodes(existingInner), (ledger, inner) => {
    if (!sameName(ledger, party) || left.length === 0) return inner;
    return inner.flatMap((n) => {
      if (n.tag !== "BILLALLOCATIONS.LIST" || childText(n.inner, "BILLTYPE") !== "On Account" || left.length === 0) return [n];
      const raw = childText(n.inner, "AMOUNT");
      if (isForeign(raw)) throw new Error("this line is in another currency: settle it in Tally itself");
      const whole = toNumber(raw);
      const side = whole < 0 ? -1 : 1;
      let free = Math.abs(whole);
      const made: XmlNode[] = [];
      const later: typeof left = [];
      for (const b of left) {
        const now = Math.min(free, b.amount);
        if (now > 10 ** -places * 0.4) {
          const text = `<NAME>${escapeXml(b.name)}</NAME><BILLTYPE>Agst Ref</BILLTYPE><AMOUNT>${(side * now).toFixed(places)}</AMOUNT>`;
          made.push({ tag: n.tag, inner: text, full: `<${n.tag}>${text}</${n.tag}>` });
          free = Math.round((free - now) * 10000) / 10000;
        }
        if (b.amount - now > 10 ** -places * 0.4) later.push({ name: b.name, amount: Math.round((b.amount - now) * 10000) / 10000 });
      }
      left = later;
      return [...made, ...(free > 10 ** -places * 0.4 ? [{ ...n, full: setTag(n.full, "AMOUNT", (side * free).toFixed(places)) }] : [])];
    });
  });
  if (left.length) throw new Error("not enough is On Account on this voucher");
  return out;
}

// The same lines with one ledger in place of another.
export function linesWithLedger(existingInner: string, from?: string, to?: string): string {
  return eachLine(childNodes(existingInner), (ledger, inner) =>
    from && to && sameName(ledger, from)
      ? inner.map((n) => (n.tag === "LEDGERNAME" ? { ...n, inner: escapeXml(to), full: `<LEDGERNAME>${escapeXml(to)}</LEDGERNAME>` } : n))
      : inner
  );
}

// All lines of a voucher as they are, each passed through `change` on the way: the
// voucher's own ledger lines, and the ledgers held inside its item lines.
function eachLine(top: XmlNode[], change: (ledger: string, inner: XmlNode[]) => XmlNode[]): string {
  const items = top
    .filter((n) => INVENTORY.includes(n.tag) && hasContent(n))
    .map((n) => {
      const inner = childNodes(n.inner)
        .filter((c) => c.inner.trim() && !/^(OLDAUDITENTRYIDS\.LIST|AUDITENTRIES\.LIST)$/.test(c.tag))
        .map((c) => {
          if (c.tag !== "ACCOUNTINGALLOCATIONS.LIST" || !hasContent(c)) return c.full;
          const now = change(childText(c.inner, "LEDGERNAME"), childNodes(c.inner).filter((x) => x.inner.trim()));
          return `<${c.tag}>${now.map((x) => x.full).join("")}</${c.tag}>`;
        })
        .join("");
      return withoutEmpty(`<${n.tag}>${tidy(inner)}</${n.tag}>`.replace(/>\s+</g, "><"));
    })
    .join("");
  const own = top.filter((n) => n.tag === "LEDGERENTRIES.LIST" && hasContent(n));
  return items + linesAsTheyAre(items && own.length ? own : top, (line, kept) => change(childText(line.inner, "LEDGERNAME"), kept));
}
