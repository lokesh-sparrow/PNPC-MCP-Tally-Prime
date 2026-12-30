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
  const inner = setTag(node.inner, "AMOUNT", old);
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

const addInside = (node: XmlNode, extra: string) =>
  extra ? node.full.slice(0, node.full.lastIndexOf("</")) + extra + `</${node.tag}>` : node.full;

const INVENTORY = ["ALLINVENTORYENTRIES.LIST", "INVENTORYENTRIESIN.LIST", "INVENTORYENTRIESOUT.LIST"];

export type KeepOptions = {
  // "<ledger or item name, lower case>|<detail>" the caller asked to remove.
  cleared: Set<string>;
  canSetDiscount: boolean;
  discountGiven: boolean;
  batchGiven: boolean;
  // Item tools only send the party and tax lines they know about.
  isItemTool: boolean;
};

function keepItemDetails(node: XmlNode, old: XmlNode, name: string, opts: KeepOptions): string {
  const now = childNodes(node.inner);
  const before = childNodes(old.inner);
  const amount = childText(node.inner, "AMOUNT");
  const qty = childText(node.inner, "ACTUALQTY");
  const oldQty = childText(old.inner, "ACTUALQTY");
  if (opts.canSetDiscount && !opts.discountGiven && parseFloat(childText(old.inner, "DISCOUNT")) > 0) {
    throw new Error(
      `Nothing was changed: '${name}' has a ${childText(old.inner, "DISCOUNT")}% discount in Tally that this edit ` +
        `doesn't mention. Pass discountPercent to keep it, or 0 to remove it.`
    );
  }
  let body = "";
  for (const n of now) {
    if (n.tag === "ACCOUNTINGALLOCATIONS.LIST") {
      const ledger = childText(n.inner, "LEDGERNAME");
      const was = before.find((b) => b.tag === n.tag && sameName(childText(b.inner, "LEDGERNAME"), ledger));
      body += addInside(n, was ? lineAdditions(n.inner, { olds: [was] }, ledger, opts.cleared) : "");
    } else body += n.full;
  }
  if (!now.some((n) => n.tag === "BASICUSERDESCRIPTION.LIST") && !opts.cleared.has(`${name.toLowerCase()}|description`)) {
    body += before.filter((n) => n.tag === "BASICUSERDESCRIPTION.LIST" && hasContent(n)).map((n) => n.full).join("");
  }
  // The item's other fields (tax details and so on) go back as they were when
  // the line itself isn't changing.
  if (sameAmount(amount, childText(old.inner, "AMOUNT")) && parseFloat(qty) === parseFloat(oldQty)) {
    for (const n of before) {
      const handled = /^(STOCKITEMNAME|RATE|DISCOUNT|BILLEDQTY|ACTUALQTY|BASICUSERDESCRIPTION\.LIST|BATCHALLOCATIONS\.LIST|ACCOUNTINGALLOCATIONS\.LIST)$/;
      if (handled.test(n.tag) || NOT_CARRIED.test(n.tag) || now.some((x) => x.tag === n.tag) || !n.inner.trim()) continue;
      if (!n.tag.endsWith(".LIST")) body += n.full;
      else if (hasContent(n)) body += tidy(n.full);
    }
  }
  const oldBatches = before.filter((n) => n.tag === "BATCHALLOCATIONS.LIST" && hasContent(n));
  const newBatches = now.filter((n) => n.tag === "BATCHALLOCATIONS.LIST");
  if (newBatches.length === 0 && oldBatches.length > 0) {
    const xml = tidy(oldBatches.map((n) => n.full).join(""));
    const same = sameAmount(amount, childText(old.inner, "AMOUNT")) && parseFloat(qty) === parseFloat(oldQty);
    if (same) body += xml;
    else if (oldBatches.length === 1) {
      body += setTag(setTag(setTag(xml, "AMOUNT", amount), "ACTUALQTY", ` ${qty}`), "BILLEDQTY", ` ${qty}`);
    } else {
      throw new Error(
        `Nothing was changed: '${name}' is split over ${oldBatches.length} godowns/batches in Tally and its quantity ` +
          `or amount is changing, so the split can't be kept as it is. Pass the godown for this item, or change it in Tally itself.`
      );
    }
  } else if (newBatches.length === 1 && oldBatches.length === 1 && !opts.batchGiven) {
    const batch = childNodes(oldBatches[0].inner).find((n) => n.tag === "BATCHNAME")?.inner;
    const sameGodown = sameName(childText(newBatches[0].inner, "GODOWNNAME"), childText(oldBatches[0].inner, "GODOWNNAME"));
    if (batch && sameGodown) body = body.replace(newBatches[0].full, () => setTag(newBatches[0].full, "BATCHNAME", batch));
  }
  return node.full.slice(0, node.full.indexOf(">") + 1) + body + `</${node.tag}>`;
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

  if (opts.isItemTool && own.length > 0) {
    const sent = nodes.filter(isLedgerLine).map((n) => childText(n.inner, "LEDGERNAME"));
    const lost = own
      .map((n) => childText(n.inner, "LEDGERNAME"))
      .filter((l) => !sent.some((s) => sameName(s, l)) && !/\b(vat|gst|cgst|sgst|igst|tax)\b/i.test(l));
    if (lost.length > 0 && own.length > sent.length) {
      throw new Error(
        `Nothing was changed: this voucher also has ${lost.map((l) => `'${l}'`).join(", ")} in Tally, which this tool ` +
          `can't send back, so editing it here would remove it. Edit this voucher in Tally itself.`
      );
    }
  }

  const oldLines = own.length >= all.length ? own : all;
  const ledgerMatch = matchLines(nodes.filter(isLedgerLine), oldLines, "LEDGERNAME");
  // Tally takes the first line as the voucher's party, so lines stay in the
  // order the voucher had, whatever order the edit lists them in.
  const place = (n: XmlNode) => oldLines.indexOf(ledgerMatch.get(n)?.olds[0] as XmlNode);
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
      const line = completeCheque(inOldCurrency(n, match), match);
      return match ? addInside(line, lineAdditions(line.inner, match, name, opts.cleared)) : line.full;
    }
    if (INVENTORY.includes(n.tag)) {
      const old = itemMatch.get(n)?.olds[0];
      return old ? keepItemDetails(n, old, childText(n.inner, "STOCKITEMNAME"), opts) : n.full;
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
  const own = top.filter((n) => n.tag === "ALLLEDGERENTRIES.LIST" && hasContent(n));
  const lines = own.length ? own : top.filter((n) => n.tag === "LEDGERENTRIES.LIST" && hasContent(n));
  for (const line of lines) {
    const ledger = childText(line.inner, "LEDGERNAME");
    for (const n of childNodes(line.inner)) {
      if (n.tag === "BILLALLOCATIONS.LIST" && childText(n.inner, "NAME")) {
        out.push(`${childText(n.inner, "BILLTYPE")} bill on ${ledger}: ${childText(n.inner, "NAME")}`);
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

// The voucher's own ledger lines, to send back with an edit that has none. Left
// out, Tally puts its lines back itself, but clears the bank date on them, which
// undoes the reconciliation (seen live). Undefined when there is none to lose.
export function linesToKeep(existingInner: string): string | undefined {
  const top = childNodes(existingInner);
  if (top.some((n) => INVENTORY.includes(n.tag) && hasContent(n))) return undefined;
  if (!ledgerLines(top).some((l) => childNodes(l.inner).some((n) => n.tag === "BANKALLOCATIONS.LIST" && childText(n.inner, "BANKERSDATE")))) return undefined;
  return linesAsTheyAre(top);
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
export function linesWithBills(existingInner: string, party: string, bills: { name: string; amount: number }[]): string {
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
        if (now > 0.004) {
          const text = `<NAME>${escapeXml(b.name)}</NAME><BILLTYPE>Agst Ref</BILLTYPE><AMOUNT>${(side * now).toFixed(2)}</AMOUNT>`;
          made.push({ tag: n.tag, inner: text, full: `<${n.tag}>${text}</${n.tag}>` });
          free = Math.round((free - now) * 10000) / 10000;
        }
        if (b.amount - now > 0.004) later.push({ name: b.name, amount: Math.round((b.amount - now) * 10000) / 10000 });
      }
      left = later;
      return [...made, ...(free > 0.004 ? [{ ...n, full: setTag(n.full, "AMOUNT", (side * free).toFixed(2)) }] : [])];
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
