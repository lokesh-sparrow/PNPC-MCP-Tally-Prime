import { tallyRequestText } from "./tally.js";
import { childNodes, childText, toNumber, XmlNode } from "./preserve.js";
import { numberIn, objectQuery, objectsIn, POSTS, textOf } from "./reads.js";
import { iso, Ledger, ledgers } from "./analysis.js";

// India: a working for GSTR-1 and GSTR-3B from the invoices themselves, compared
// with what the tax ledgers say. It only reads. Whatever doesn't fit a table
// without a decision is listed for a person, never placed by guesswork.

type Heads = { igst: number; cgst: number; sgst: number; cess: number };
type Item = { hsn: string; name: string; qty: number; unit: string; value: number; taxability: string; rate: number; cess: number };
export type GstVoucher = {
  date: string; type: string; number: string; cancelled: boolean; party: string; gstin: string; place: string; own: string; country: string;
  reference: string; referenceDate: string; value: number; items: Item[]; lines: { ledger: string; amount: number; rate: number }[];
};

const low = (s: string) => s.trim().toLowerCase();
const round = (n: number) => Math.round(n * 100) / 100 || 0;
const none = (): Heads => ({ igst: 0, cgst: 0, sgst: 0, cess: 0 });
const plus = (a: Heads, b: Heads, sign = 1): Heads => ({ igst: a.igst + sign * b.igst, cgst: a.cgst + sign * b.cgst, sgst: a.sgst + sign * b.sgst, cess: a.cess + sign * b.cess });
const neat = (h: Heads): Heads => ({ igst: round(h.igst), cgst: round(h.cgst), sgst: round(h.sgst), cess: round(h.cess) });
const sum = (h: Heads) => h.igst + h.cgst + h.sgst + h.cess;
const plain = (s: string) => s.replace(/&#\d+;/g, "").trim();
const inIndia = (c: string) => !c || /^(india|bharat)$/i.test(c);

function rateOf(nodes: XmlNode[]): { rate: number; cess: number } {
  const by: Record<string, number> = {};
  for (const n of nodes) if (n.tag === "RATEDETAILS.LIST") by[childText(n.inner, "GSTRATEDUTYHEAD").toUpperCase()] = Number(childText(n.inner, "GSTRATE")) || 0;
  return { rate: by.IGST || (by.CGST ?? 0) + (by["SGST/UTGST"] ?? by.SGST ?? 0), cess: by.CESS ?? 0 };
}

async function readVouchers(from: string, to: string): Promise<GstVoucher[]> {
  const out: GstVoucher[] = [];
  const [l, i] = ["AllLedgerEntries.", "AllInventoryEntries."];
  const fetch = [
    "Date,VoucherNumber,VoucherTypeName,IsCancelled,IsOptional,PartyLedgerName,PartyGSTIN,PlaceOfSupply,CmpGSTState,CountryOfResidence,Reference,ReferenceDate",
    `${l}LedgerName,${l}Amount,${l}RateDetails`,
    `${i}StockItemName,${i}Amount,${i}BilledQty,${i}GSTHSNName,${i}GSTOvrdnTaxability,${i}RateDetails,${i}AccountingAllocations`,
  ].join(",");
  for (let start = from; start <= to; ) {
    const end = [new Date(Date.UTC(Number(start.slice(0, 4)), Number(start.slice(4, 6)), 0)).toISOString().slice(0, 10).replace(/-/g, ""), to].sort()[0];
    const text = await tallyRequestText(objectQuery({ type: "Voucher", from: start, to: end, fetch, filter: POSTS }));
    for (const { nodes } of objectsIn(text)) {
      if (textOf(nodes, "ISOPTIONAL") === "Yes") continue;
      const t = (tag: string) => plain(textOf(nodes, tag));
      const money = (n: XmlNode) => toNumber(childText(n.inner, "AMOUNT") || "0") || 0;
      const own = nodes.filter((n) => n.tag === "ALLLEDGERENTRIES.LIST" && childText(n.inner, "LEDGERNAME")).map((n) => ({ ledger: childText(n.inner, "LEDGERNAME"), amount: money(n), rate: rateOf(childNodes(n.inner)).rate }));
      const inv = nodes.filter((n) => n.tag === "ALLINVENTORYENTRIES.LIST" && childText(n.inner, "STOCKITEMNAME"));
      // The sales or purchase ledger of an item invoice may only be in its item lines.
      const inItems = inv.flatMap((n) => childNodes(n.inner).filter((c) => c.tag === "ACCOUNTINGALLOCATIONS.LIST" && childText(c.inner, "LEDGERNAME")).map((c) => ({ ledger: childText(c.inner, "LEDGERNAME"), amount: money(c), rate: 0 })));
      const lines = Math.abs(own.reduce((s, x) => s + x.amount, 0)) < 0.02 ? own : [...own, ...inItems];
      out.push({
        date: t("DATE"), type: t("VOUCHERTYPENAME"), number: t("VOUCHERNUMBER"), cancelled: t("ISCANCELLED") === "Yes", party: t("PARTYLEDGERNAME"), gstin: t("PARTYGSTIN").toUpperCase(),
        place: t("PLACEOFSUPPLY"), own: t("CMPGSTSTATE"), country: t("COUNTRYOFRESIDENCE"), reference: t("REFERENCE"), referenceDate: t("REFERENCEDATE"),
        value: -own.filter((x) => low(x.ledger) === low(t("PARTYLEDGERNAME"))).reduce((s, x) => s + x.amount, 0),
        items: inv.map((n) => {
          const inside = childNodes(n.inner);
          const billed = childText(n.inner, "BILLEDQTY");
          return { hsn: childText(n.inner, "GSTHSNNAME"), name: childText(n.inner, "STOCKITEMNAME"), qty: Math.abs(numberIn(billed)), unit: /[a-z]+\s*$/i.exec(billed)?.[0].trim() ?? "", value: money(n), taxability: plain(childText(n.inner, "GSTOVRDNTAXABILITY")), ...rateOf(inside) };
        }),
        lines,
      });
    }
    start = new Date(Date.UTC(Number(end.slice(0, 4)), Number(end.slice(4, 6)) - 1, Number(end.slice(6)) + 1)).toISOString().slice(0, 10).replace(/-/g, "");
  }
  return out;
}

const taxHead = (name: string): keyof Heads | undefined =>
  /\bigst|igst\b/i.test(name) ? "igst" : /\bcgst|cgst\b/i.test(name) ? "cgst" : /\b(sgst|utgst)|(sgst|utgst)\b/i.test(name) ? "sgst" : /\bcess\b/i.test(name) ? "cess" : undefined;
const isTax = (l: Ledger | undefined, name: string) => taxHead(name) !== undefined && !(l && /^(Sales Accounts|Purchase Accounts|Direct Expenses|Indirect Expenses|Direct Incomes|Indirect Incomes)$/.test(l.group));
const reverse = (name: string) => /\brcm\b|reverse/i.test(name);
const blocked = (name: string) => /[- ]nc\b|ineligible|in-eligible|blocked|not claim/i.test(name);

const SLABS = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];

// From August 2024 a large invoice to an unregistered buyer in another state is one above one lakh.
const largeFrom = (date: string) => (date >= "20240801" ? 100000 : 250000);

export function buildReturn(all: GstVoucher[], books: Ledger[], from: string, to: string, invoices: boolean) {
  const byName = new Map(books.map((l) => [low(l.name), l]));
  const b2b: Record<string, unknown>[] = [];
  const large: Record<string, unknown>[] = [];
  const exports: Record<string, unknown>[] = [];
  const notes: Record<string, unknown>[] = [];
  const small = new Map<string, { place: string; rate: number; taxable: number; tax: Heads }>();
  const hsn = new Map<string, { hsn: string; rate: number; unit: string; qty: number; taxable: number; tax: Heads }>();
  const unregisteredOther = new Map<string, { taxable: number; igst: number }>();
  const review: Record<string, unknown>[] = [];
  const total = { taxable: 0, tax: none() };
  const zero = { taxable: 0, tax: none() };
  let exempt = 0;
  const count = { b2b: 0, b2bTaxable: 0, notes: 0, notesTaxable: 0 };
  let [itc, notAllowed, rcmOut, rcmIn, outBooks] = [none(), none(), none(), none(), none()];
  const say = (v: GstVoucher, why: string, more: object = {}) => review.push({ date: iso(v.date), type: v.type, number: v.number, party: v.party, why, ...more });

  for (const v of all) {
    if (v.cancelled) continue;
    const L = v.lines.map((x) => ({ ...x, l: byName.get(low(x.ledger)) }));
    const taxes = L.filter((x) => isTax(x.l, x.ledger));
    const heads = (pick: (name: string) => boolean) => taxes.filter((x) => pick(x.ledger)).reduce((h, x) => ({ ...h, [taxHead(x.ledger)!]: h[taxHead(x.ledger)!] + x.amount }), none());
    const sales = L.filter((x) => x.l?.group === "Sales Accounts" || (/Incomes$/.test(x.l?.group ?? "") && taxes.some((t) => /output/i.test(t.ledger))));
    const isSale = sales.length > 0;
    const out = heads((n) => !reverse(n) && (isSale || /output|payable/i.test(n)));
    const inn = heads((n) => !reverse(n) && !(isSale || /output|payable/i.test(n)));
    const rcm = taxes.filter((x) => reverse(x.ledger));
    // By the ledger's own name where it says which side it is, so that a reversal is taken off.
    const cost = (group = "") => /^(Purchase Accounts|Direct Expenses|Indirect Expenses|Fixed Assets)$/.test(group);
    // With no expense on it, reverse charge going down is a payment to the government
    // or one tax ledger closed into another, not less of a supply.
    const isOut = (name: string) => /output|payable/i.test(name);
    const closing = rcm.length > 0 && !L.some((x) => cost(x.l?.group)) && rcm.every((x) => (isOut(x.ledger) ? x.amount < 0 : x.amount > 0));
    if (closing) say(v, "reverse charge ledgers cleared, with no expense on the voucher (paid, or set off?) — not included", { tax: round(rcm.reduce((s, x) => s + Math.abs(x.amount), 0) / (rcm.some((x) => isOut(x.ledger)) && rcm.some((x) => !isOut(x.ledger)) ? 2 : 1)) });
    else {
      const undo = L.filter((x) => cost(x.l?.group)).reduce((s, x) => s + x.amount, 0) > 0;
      for (const x of rcm) {
        const side = /output|payable/i.test(x.ledger) ? "out" : /input|receivable/i.test(x.ledger) ? "in" : x.amount > 0 !== undo ? "out" : "in";
        side === "out" ? (rcmOut[taxHead(x.ledger)!] += x.amount) : (rcmIn[taxHead(x.ledger)!] -= x.amount);
      }
      // A credit ledger whose name doesn't say which tax: split as the tax it answers to.
      const plain = L.filter((x) => reverse(x.ledger) && !taxHead(x.ledger) && x.l && !/^(Sales Accounts|Purchase Accounts|Sundry (Debtors|Creditors)|(Direct|Indirect) (Expenses|Incomes))$/.test(x.l.group));
      const credit = round(-plain.reduce((s, x) => s + x.amount, 0));
      const due = rcm.filter((x) => isOut(x.ledger));
      if (credit !== 0 && Math.abs(credit - due.reduce((s, x) => s + x.amount, 0)) < 0.05 && due.length === rcm.length) for (const x of due) rcmIn[taxHead(x.ledger)!] += x.amount;
      else if (credit !== 0) say(v, `reverse charge on '${plain[0].ledger}', whose name doesn't say which tax it is — not included`, { tax: credit });
    }

    if (!isSale) {
      if (sum(out) !== 0) {
        outBooks = plus(outBooks, out);
        say(v, "output tax with no sale on the voucher (payment, set-off or adjustment?) — not included", { tax: round(sum(out)) });
      }
      const claim = taxes.filter((x) => !reverse(x.ledger) && !/output|payable/i.test(x.ledger));
      const setOff = claim.length > 0 && !L.some((x) => /^(Purchase Accounts|Direct Expenses|Indirect Expenses|Fixed Assets)$/.test(x.l?.group ?? "")) && claim.reduce((s, x) => s + x.amount, 0) > 0;
      if (setOff) {
        say(v, "input tax reduced with no purchase on the voucher (set-off against output tax?) — not included", { tax: round(-sum(inn)) });
        continue;
      }
      for (const x of claim) (blocked(x.ledger) ? notAllowed : itc)[taxHead(x.ledger)!] -= x.amount;
      if (claim.length > 0 && !v.gstin) say(v, inIndia(v.country) ? "input tax from a supplier without a GSTIN on the voucher" : "input tax on an import: belongs in 4(A)(1), and needs the bill of entry", { tax: round(-sum(inn)) });
      continue;
    }

    outBooks = plus(outBooks, out);
    const abroad = !inIndia(v.country);
    const other = out.igst !== 0 || (!!v.place && !!v.own && low(v.place) !== low(v.own));
    // Taxable value by rate, from the item lines; without items, from the tax itself.
    const parts: Item[] = v.items.length
      ? v.items
      : (() => {
          const value = sales.reduce((s, x) => s + x.amount, 0);
          const tax = sum(out) - out.cess;
          const each = sales.map((x) => ({ hsn: "", name: "", qty: 0, unit: "", value: x.amount, taxability: x.rate ? "Taxable" : "", rate: x.rate, cess: 0 }));
          if (each.length > 1 && Math.abs(each.reduce((s, p) => s + (p.value * p.rate) / 100, 0) - tax) <= 1) return each;
          const average = value ? round((tax / value) * 100) : 0;
          const rate = SLABS.find((s) => Math.abs((value * s) / 100 - tax) <= 1 && Math.abs(s - average) < 0.5) ?? average;
          if (!SLABS.includes(rate)) say(v, `the tax is ${rate}% of the sale, which isn't a GST rate: more than one rate, or part of it without tax?`, { value: round(value) });
          return [{ hsn: "", name: "", qty: 0, unit: "", value, taxability: sum(out) ? "Taxable" : "", rate, cess: 0 }];
        })();
    const itemsValue = parts.reduce((s, p) => s + p.value, 0);
    const charges = L.filter((x) => !isTax(x.l, x.ledger) && low(x.ledger) !== low(v.party) && x.l && x.l.group !== "Sales Accounts" && x.rate > 0).reduce((s, x) => s + x.amount, 0);
    const byRate = new Map<number, { taxable: number; tax: Heads }>();
    let free = 0;
    for (const p of parts) {
      const taxed = !abroad && p.rate > 0 && !/exempt|nil|non/i.test(p.taxability) && sum(out) !== 0;
      const tax: Heads = taxed ? (other ? { ...none(), igst: (p.value * p.rate) / 100 } : { ...none(), cgst: (p.value * p.rate) / 200, sgst: (p.value * p.rate) / 200 }) : none();
      tax.cess = taxed ? (p.value * p.cess) / 100 : 0;
      const rate = taxed ? p.rate : 0;
      const r = byRate.get(rate) ?? { taxable: 0, tax: none() };
      byRate.set(rate, { taxable: r.taxable + p.value, tax: plus(r.tax, tax) });
      if (!taxed && !abroad) free += p.value;
      const key = `${p.hsn}|${rate}|${p.unit}`;
      const h = hsn.get(key) ?? { hsn: p.hsn || "(none)", rate, unit: p.unit, qty: 0, taxable: 0, tax: none() };
      hsn.set(key, { ...h, qty: h.qty + (p.value < 0 ? -p.qty : p.qty), taxable: h.taxable + p.value, tax: plus(h.tax, tax) });
    }
    const worked = [...byRate.values()].reduce((h, r) => plus(h, r.tax), none());
    if (!abroad && Math.abs(sum(worked) - sum(out)) > 1) {
      say(v, `the rates on the lines give ${round(sum(worked))} of tax, the voucher has ${round(sum(out))}${charges ? ` (it also has other charges of ${round(charges)})` : ""}`, { difference: round(sum(out) - sum(worked)) });
    }
    else if (!abroad && (Math.abs(worked.igst - out.igst) > 1 || Math.abs(worked.cgst - out.cgst) > 1 || Math.abs(worked.sgst - out.sgst) > 1)) {
      say(v, out.igst && (out.cgst || out.sgst) ? "both IGST and CGST/SGST are on the voucher"
        : out.igst ? "IGST is on the voucher, but not in the amount its lines give"
        : other ? `CGST/SGST is charged, but the place of supply (${v.place}) is another state: IGST?` : "CGST and SGST aren't equal", { ...neat(out) });
    }
    if (sum(out) === 0 && !abroad && itemsValue !== 0) say(v, "sale with no GST on it: nil rated, exempt or a mistake?", { value: round(itemsValue) });
    const isNote = itemsValue < 0;
    const base = { date: iso(v.date), number: v.number, party: v.party, gstin: v.gstin || undefined, placeOfSupply: v.place, invoiceValue: round(Math.abs(v.value)) };
    const rows = [...byRate].map(([rate, r]) => ({ ...base, rate, taxable: round(Math.abs(r.taxable)), ...neat(isNote ? plus(none(), r.tax, -1) : r.tax) }));
    if (abroad) {
      zero.taxable += itemsValue;
      zero.tax = plus(zero.tax, out);
      (isNote ? notes : exports).push(...rows.map((r) => ({ ...r, country: v.country, withPaymentOfTax: sum(out) !== 0, igst: round(Math.abs(out.igst)) })));
      if (isNote) (count.notes++, (count.notesTaxable += itemsValue));
      continue;
    }
    total.taxable += itemsValue - free;
    total.tax = plus(total.tax, out);
    exempt += free;
    // A note to an unregistered buyer is taken off table 7, unless its invoice was a large one.
    const against = isNote && !v.gstin && other && (Math.abs(v.value) > largeFrom(v.date) || (!!v.reference && large.some((r) => low(String(r.number)) === low(v.reference))));
    if (isNote && (v.gstin || against)) {
      notes.push(...rows.map((r) => ({ ...r, registered: !!v.gstin })));
      count.notes++;
      count.notesTaxable += itemsValue;
      if (!v.reference) say(v, "credit note without the number of the invoice it is against");
      if (against) {
        const u = unregisteredOther.get(v.place) ?? { taxable: 0, igst: 0 };
        unregisteredOther.set(v.place, { taxable: u.taxable + itemsValue, igst: u.igst + out.igst });
      }
    } else if (v.gstin) {
      b2b.push(...rows);
      count.b2b++;
      count.b2bTaxable += itemsValue;
      if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(v.gstin)) say(v, `the GSTIN '${v.gstin}' isn't in the right form`);
    } else {
      if (other) {
        const u = unregisteredOther.get(v.place) ?? { taxable: 0, igst: 0 };
        unregisteredOther.set(v.place, { taxable: u.taxable + itemsValue, igst: u.igst + out.igst });
      }
      if (isNote && other) say(v, "credit note to an unregistered buyer in another state: taken off table 7. If its invoice was a B2C large one, it belongs in 9B");
      if (!isNote && other && Math.abs(v.value) > largeFrom(v.date)) large.push(...rows);
      else {
        for (const [rate, r] of byRate) {
          const key = `${v.place}|${rate}`;
          const s = small.get(key) ?? { place: v.place, rate, taxable: 0, tax: none() };
          small.set(key, { ...s, taxable: s.taxable + r.taxable, tax: plus(s.tax, r.tax) });
        }
      }
    }
    if (!v.place) say(v, "no place of supply on the invoice");
    if (v.items.some((p) => !p.hsn)) say(v, "an item without an HSN code");
  }

  // The numbers used, by voucher type, for the list of documents issued.
  const saleTypes = new Set(all.filter((v) => v.lines.some((x) => byName.get(low(x.ledger))?.group === "Sales Accounts")).map((v) => v.type));
  const documents = [...saleTypes].map((type) => {
    const own = all.filter((v) => v.type === type);
    const numbers = own.map((v) => v.number).filter(Boolean).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    return { type, from: numbers[0], to: numbers[numbers.length - 1], total: own.length, cancelled: own.filter((v) => v.cancelled).length };
  });
  const ledgerMovement = books.filter((l) => isTax(l, l.name) && /output/i.test(l.name) && !reverse(l.name)).reduce((h, l) => ({ ...h, [taxHead(l.name)!]: h[taxHead(l.name)!] + l.closing - l.opening }), none());
  const gap = round(sum(ledgerMovement) - sum(outBooks));
  const outTax = neat(plus(plus(total.tax, zero.tax), rcmOut));
  const inTax = neat(plus(itc, rcmIn));
  return {
    period: { from: iso(from), to: iso(to) },
    gstr3b: {
      "3.1(a) taxable outward supplies": { taxable: round(total.taxable), ...neat(total.tax) },
      "3.1(b) zero rated (exports)": { taxable: round(zero.taxable), ...neat(zero.tax) },
      "3.1(c) nil rated and exempt": { value: round(exempt) },
      "3.1(d) inward supplies under reverse charge": neat(rcmOut),
      "3.2 to unregistered buyers in other states": [...unregisteredOther].map(([place, u]) => ({ place, taxable: round(u.taxable), igst: round(u.igst) })),
      "4(A)(3) credit on reverse charge": neat(rcmIn),
      "4(A)(5) all other credit": neat(itc),
      "4(D) credit not allowed": neat(notAllowed),
      outputTax: outTax, credit: inTax, differenceBeforeSetOff: neat(plus(outTax, inTax, -1)),
    },
    gstr1: {
      "4 B2B": { invoices: count.b2b, taxable: round(count.b2bTaxable) },
      "5 B2C large": { rows: large.length },
      "6A exports": { rows: exports.length, taxable: round(zero.taxable) },
      "7 B2C others": [...small.values()].map((s) => ({ place: s.place, rate: s.rate, taxable: round(s.taxable), ...neat(s.tax) })),
      "8 nil rated and exempt": round(exempt),
      "9B credit and debit notes": { notes: count.notes, taxable: round(count.notesTaxable) },
      "13 documents issued": documents,
    },
    ...(invoices ? { b2bInvoices: b2b, b2cLargeInvoices: large, exportInvoices: exports, creditNotes: notes } : {}),
    hsnSummary: [...hsn.values()].sort((a, b) => a.hsn.localeCompare(b.hsn)).map((h) => ({ hsn: h.hsn, rate: h.rate, unit: h.unit, qty: round(h.qty), taxable: round(h.taxable), ...neat(h.tax) })),
    check: gap === 0 ? "Output tax agrees with the tax ledgers." : `Output tax ledgers moved by ${round(sum(ledgerMovement))}, the vouchers read here have ${round(sum(outBooks))}: a difference of ${gap}.`,
    toReview: review,
    note: `A working from the books, not a filed return. Credit has to be matched with GSTR-2B on the portal.${invoices ? "" : " Pass invoices: true for the invoice rows of GSTR-1."}`,
  };
}

export async function gstReturn(a: { from: string; to: string; invoices?: boolean }) {
  return buildReturn(await readVouchers(a.from, a.to), await ledgers(a.from, a.to), a.from, a.to, a.invoices ?? false);
}
