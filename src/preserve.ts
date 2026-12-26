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

const sameName = (a: string, b: string) =>
  a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

const hasContent = (n: XmlNode) => childNodes(n.inner).some((c) => c.inner.trim() !== "");

function sameAmount(a: string, b: string): boolean {
  const x = Number(a.replace(/,/g, ""));
  const y = Number(b.replace(/,/g, ""));
  return Number.isNaN(x) || Number.isNaN(y) ? a.trim() === b.trim() : Math.abs(x - y) < 0.005;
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

const LINE_DETAILS = [
  { tag: "CATEGORYALLOCATIONS.LIST", split: "COSTCENTREALLOCATIONS.LIST", key: "costCentre", label: "cost centres" },
  { tag: "BILLALLOCATIONS.LIST", split: "BILLALLOCATIONS.LIST", key: "billName", label: "bill references" },
  { tag: "BANKALLOCATIONS.LIST", split: "BANKALLOCATIONS.LIST", key: "bank", label: "bank/cheque entries" },
  { tag: "UDF:USERDESCRIPTION.LIST", split: "", key: "description", label: "descriptions" },
] as const;

// Lines are matched by name, and by order where the same name appears twice.
function matcher(old: XmlNode[], nameTag: string) {
  const used = new Set<XmlNode>();
  return (name: string): XmlNode | undefined => {
    const hit = old.find((n) => !used.has(n) && sameName(childText(n.inner, nameTag), name));
    if (hit) used.add(hit);
    return hit;
  };
}

function lineAdditions(newInner: string, oldInner: string, name: string, cleared: Set<string>): string {
  const now = childNodes(newInner);
  const before = childNodes(oldInner);
  const newAmount = childText(newInner, "AMOUNT");
  const oldAmount = childText(oldInner, "AMOUNT");
  let added = "";
  for (const d of LINE_DETAILS) {
    if (now.some((n) => n.tag === d.tag) || cleared.has(`${name.toLowerCase()}|${d.key}`)) continue;
    const kept = before.filter((n) => n.tag === d.tag && hasContent(n));
    if (kept.length === 0) continue;
    let xml = tidy(kept.map((n) => n.full).join(""));
    // NAME here is Tally's own id for the cheque entry. Sent back unchanged, it
    // makes Tally clear the bank date (undoing the reconciliation) — confirmed live.
    if (d.key === "bank") xml = xml.replace(/<NAME(?: [^>]*)?>[^<]*<\/NAME>/g, "");
    if (!d.split || sameAmount(newAmount, oldAmount)) {
      added += xml;
      continue;
    }
    const parts = xml.split(`<${d.split}`).length - 1;
    if (parts > 1) {
      throw new Error(
        `Nothing was changed: '${name}' is split over ${parts} ${d.label} in Tally and its amount is changing from ` +
          `${oldAmount} to ${newAmount}, so the split can't be kept as it is. Change this line in Tally itself, or ` +
          `give the line's own value to replace the split with a single one.`
      );
    }
    added += setTag(xml, "AMOUNT", newAmount);
  }
  return added;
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
      body += addInside(n, was ? lineAdditions(n.inner, was.inner, ledger, opts.cleared) : "");
    } else body += n.full;
  }
  if (!now.some((n) => n.tag === "BASICUSERDESCRIPTION.LIST") && !opts.cleared.has(`${name.toLowerCase()}|description`)) {
    body += before.filter((n) => n.tag === "BASICUSERDESCRIPTION.LIST" && hasContent(n)).map((n) => n.full).join("");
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

  const findLedger = matcher(own.length >= all.length ? own : all, "LEDGERNAME");
  const findItem = new Map(INVENTORY.map((t) => [t, matcher(before.filter((n) => n.tag === t), "STOCKITEMNAME")]));
  const body = nodes.map((n) => {
    if (isLedgerLine(n)) {
      const name = childText(n.inner, "LEDGERNAME");
      const old = findLedger(name);
      return old ? addInside(n, lineAdditions(n.inner, old.inner, name, opts.cleared)) : n.full;
    }
    const find = findItem.get(n.tag);
    if (find) {
      const name = childText(n.inner, "STOCKITEMNAME");
      const old = find(name);
      return old ? keepItemDetails(n, old, name, opts) : n.full;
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
