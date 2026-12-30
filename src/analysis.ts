import { tallyRequestText } from "./tally.js";
import { XmlNode, childNodes, toNumber } from "./preserve.js";
import { foreignIn, objectQuery, objectsIn, ledgerLinesOf, NOT_ORDER, POSTS, textOf } from "./reads.js";
import { companyCurrencies, label as currencyLabel } from "./currency.js";

// Reports worked out here from the books: bill ageing, bank reconciliation, a
// UAE VAT return working and a set of checks. They only read. Where the books
// don't say something, the entry is listed for a person to decide, never guessed.

const cents = (n: number) => Math.round(n * 10000) / 10000;
const add = (list: number[]) => cents(list.reduce((a, b) => a + b, 0));
const low = (s: string) => s.toLowerCase();
export const iso = (d: string) => (/^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : d);
const dayNumber = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6))) / 86_400_000;
const days = (from: string, to: string) => dayNumber(to) - dayNumber(from);
const nextDay = (d: string) => new Date((dayNumber(d) + 1) * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");

export type Ledger = {
  name: string; parent: string; group: string; closing: number; opening: number;
  trn: string; dealer: string; country: string; taxType: string; billWise: boolean;
  // Set for an account kept in another currency.
  currency: string; foreign?: number;
  // Income or expense, as Tally sees it.
  revenue: boolean;
};

export async function ledgers(from: string, to: string): Promise<Ledger[]> {
  const fields: Record<string, string> = {
    Group: "$_PrimaryGroup", Country: "$CountryName", Trn: "$VATTINNumber", Revenue: 'if $IsRevenue then "Yes" else "No"',
  };
  const text = await tallyRequestText(
    objectQuery({
      type: "Ledger", from, to, fetch: "Name,Parent,ClosingBalance,OpeningBalance,VATDealerType,TaxType,IsBillWiseOn,CurrencyName",
      compute: Object.entries(fields).map(([name, formula]) => ({ name: `Pc${name}`, formula })),
    })
  );
  return objectsIn(text).map(({ name, nodes }) => ({
    name,
    parent: textOf(nodes, "PARENT"),
    group: textOf(nodes, "PCGROUP"),
    closing: toNumber(textOf(nodes, "CLOSINGBALANCE") || "0"),
    opening: toNumber(textOf(nodes, "OPENINGBALANCE") || "0"),
    trn: textOf(nodes, "PCTRN"),
    revenue: textOf(nodes, "PCREVENUE") === "Yes",
    dealer: textOf(nodes, "VATDEALERTYPE"),
    country: textOf(nodes, "PCCOUNTRY"),
    taxType: textOf(nodes, "TAXTYPE"),
    billWise: textOf(nodes, "ISBILLWISEON") === "Yes",
    currency: textOf(nodes, "CURRENCYNAME"),
    foreign: foreignIn(textOf(nodes, "CLOSINGBALANCE"))?.amount,
  }));
}

type Bill = { name: string; type: string; amount: number; foreign?: { symbol: string; amount: number }; date: string };
type Cheque = { type: string; number: string; date: string; bankDate: string; payee: string; amount: number; foreign?: number };
export type Entry = { ledger: string; amount: number; foreign?: number; bills: Bill[]; cheques: Cheque[]; centres: { name: string; amount: number }[] };
export type Voucher = {
  guid: string; date: string; type: string; number: string; party: string; narration: string; reference: string;
  emirate: string; supplyCountry: string; trn: string; entries: Entry[];
};

const listsOf = (nodes: XmlNode[], tag: string) => nodes.filter((n) => n.tag === tag).map((n) => childNodes(n.inner)).filter((n) => n.length);

// Vouchers in the books (not cancelled, optional or orders), a month at a time so
// that no single answer is too big for Tally to give. Delivery notes and others
// that post to no ledger only come when asked for.
export async function vouchers(from: string, to: string, withCheques = false, withStockOnly = false): Promise<Voucher[]> {
  const out: Voucher[] = [];
  const e = "AllLedgerEntries.";
  const fetch = [
    "Date,VoucherNumber,VoucherTypeName,IsCancelled,IsOptional,PartyLedgerName,Narration,Reference,EmiratePos,PlaceOfSupplyCountry,TraderConsVatTinNo",
    `${e}LedgerName,${e}Amount,${e}BillAllocations.Name,${e}BillAllocations.BillType,${e}BillAllocations.Amount,${e}BillAllocations.BillDate`,
    "AllInventoryEntries.AccountingAllocations", `${e}CategoryAllocations`,
    ...(withCheques ? [`${e}BankAllocations`] : []),
  ].join(",");
  for (let start = from; start <= to; ) {
    const monthEnd = new Date(Date.UTC(Number(start.slice(0, 4)), Number(start.slice(4, 6)), 0)).toISOString().slice(0, 10).replace(/-/g, "");
    const end = monthEnd < to ? monthEnd : to;
    const text = await tallyRequestText(objectQuery({ type: "Voucher", from: start, to: end, fetch, filter: withStockOnly ? NOT_ORDER : POSTS }));
    for (const { nodes } of objectsIn(text)) {
      if (textOf(nodes, "ISCANCELLED") === "Yes" || textOf(nodes, "ISOPTIONAL") === "Yes") continue;
      out.push({
        guid: textOf(nodes, "GUID"), date: textOf(nodes, "DATE"), type: textOf(nodes, "VOUCHERTYPENAME"), number: textOf(nodes, "VOUCHERNUMBER"),
        party: textOf(nodes, "PARTYLEDGERNAME"), narration: textOf(nodes, "NARRATION"), reference: textOf(nodes, "REFERENCE"),
        emirate: textOf(nodes, "EMIRATEPOS"), supplyCountry: textOf(nodes, "PLACEOFSUPPLYCOUNTRY"), trn: textOf(nodes, "TRADERCONSVATTINNO"),
        entries: ledgerLinesOf(nodes).map((l) => ({
          ledger: l.ledger,
          amount: l.amount,
          foreign: l.foreign?.amount,
          bills: listsOf(l.nodes, "BILLALLOCATIONS.LIST").map((b) => ({
            name: textOf(b, "NAME"), type: textOf(b, "BILLTYPE"), amount: toNumber(textOf(b, "AMOUNT") || "0"), foreign: foreignIn(textOf(b, "AMOUNT")), date: textOf(b, "BILLDATE"),
          })),
          centres: listsOf(l.nodes, "CATEGORYALLOCATIONS.LIST").flatMap((g) => listsOf(g, "COSTCENTREALLOCATIONS.LIST")).map((k) => ({ name: textOf(k, "NAME"), amount: toNumber(textOf(k, "AMOUNT") || "0") })),
          cheques: listsOf(l.nodes, "BANKALLOCATIONS.LIST").map((b) => ({
            type: textOf(b, "TRANSACTIONTYPE"), number: textOf(b, "INSTRUMENTNUMBER"), date: textOf(b, "INSTRUMENTDATE"),
            bankDate: textOf(b, "BANKERSDATE"), payee: textOf(b, "PAYMENTFAVOURING"), amount: toNumber(textOf(b, "AMOUNT") || "0"), foreign: foreignIn(textOf(b, "AMOUNT"))?.amount,
          })),
        })),
      });
    }
    start = nextDay(end);
  }
  return out;
}

const label = (v: Voucher) => ({ date: iso(v.date), type: v.type, number: v.number, party: v.party });

// ---- Bill ageing ----------------------------------------------------------

// The day a bill falls due. Tally gives its credit period as typed: "30 Days",
// "2 Months", "1 Week", a plain number of days, or a date.
export function dueOn(billDate: string, credit: string): string {
  const text = credit.trim();
  const shifted = (n: number) => new Date((dayNumber(billDate) + n) * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
  const date = /^(\d{1,2})-([a-z]{3})-(\d{2}|\d{4})$/i.exec(text);
  if (date) {
    const month = "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(low(date[2])) / 3 + 1;
    return `${date[3].length === 2 ? "20" : ""}${date[3]}${String(month).padStart(2, "0")}${date[1].padStart(2, "0")}`;
  }
  if (/^(19|20)\d{6}$/.test(text)) return text;
  const n = parseInt(text, 10) || 0;
  if (/week/i.test(text)) return shifted(n * 7);
  const months = /year/i.test(text) ? n * 12 : /month/i.test(text) ? n : 0;
  if (!months) return shifted(n);
  const [y, m, d] = [Number(billDate.slice(0, 4)), Number(billDate.slice(4, 6)) - 1 + months, Number(billDate.slice(6))];
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10).replace(/-/g, "");
}

export async function billAgeing(o: { side: "receivable" | "payable"; asOf: string; yearFrom: string; lastEntry: string; party?: string; buckets: number[]; from: "bill date" | "due date" }) {
  const group = o.side === "receivable" ? "Sundry Debtors" : "Sundry Creditors";
  const parties = new Map((await ledgers(o.yearFrom, o.asOf)).filter((l) => l.group === group && (!o.party || low(l.name) === low(o.party))).map((l) => [low(l.name), l]));
  if (parties.size === 0) throw new Error(o.party ? `'${o.party}' isn't a ledger under ${group}.` : `There are no ledgers under ${group}.`);
  type Open = { party: string; bill: string; date: string; credit: string; amount: number; foreign?: { symbol: string; amount: number } };
  const open = new Map<string, Open>();
  const key = (party: string, bill: string) => `${low(party)}|${low(bill)}`;
  for (const { nodes } of objectsIn(await tallyRequestText(objectQuery({ type: "Bills", fetch: "Name,Parent,BillDate,ClosingBalance,BillCreditPeriod" })))) {
    const party = textOf(nodes, "PARENT");
    if (!parties.has(low(party))) continue;
    const bill = textOf(nodes, "NAME");
    open.set(key(party, bill), {
      party, bill, date: textOf(nodes, "BILLDATE"), credit: textOf(nodes, "BILLCREDITPERIOD"), amount: toNumber(textOf(nodes, "CLOSINGBALANCE") || "0"),
      foreign: foreignIn(textOf(nodes, "CLOSINGBALANCE")),
    });
  }
  // Tally only gives bills as they stand after the last entry, so for an earlier
  // date everything posted since is taken back out.
  if (o.lastEntry > o.asOf) {
    for (const v of await vouchers(nextDay(o.asOf), o.lastEntry)) {
      for (const e of v.entries) {
        if (!parties.has(low(e.ledger))) continue;
        for (const b of e.bills) {
          if (!b.name) continue;
          const id = key(e.ledger, b.name);
          const now = open.get(id) ?? { party: e.ledger, bill: b.name, date: b.date || v.date, credit: "", amount: 0 };
          now.amount = cents(now.amount - b.amount);
          if (b.foreign) now.foreign = { symbol: b.foreign.symbol, amount: cents((now.foreign?.amount ?? 0) - b.foreign.amount) };
          open.set(id, now);
        }
      }
    }
  }
  const sign = o.side === "receivable" ? -1 : 1;
  const edges = [...o.buckets].sort((a, b) => a - b);
  const names = [...edges.map((e, i) => `${i ? edges[i - 1] + 1 : 0}-${e}`), `over ${edges[edges.length - 1]}`];
  const bills = [...open.values()]
    .filter((b) => Math.abs(b.amount) > 0.005 && b.date <= o.asOf)
    .map((b) => {
      const age = days(b.date, o.asOf);
      const overdue = days(dueOn(b.date, b.credit), o.asOf);
      const counted = Math.max(0, o.from === "due date" ? overdue : age);
      const at = edges.findIndex((e) => counted <= e);
      return { party: b.party, bill: b.bill, billDate: iso(b.date), amount: cents(b.amount * sign), ...(b.foreign ? { inItsCurrency: `${b.foreign.symbol} ${cents(b.foreign.amount * sign)}` } : {}), ageDays: age, overdueDays: Math.max(0, overdue), bucket: names[at < 0 ? names.length - 1 : at] };
    })
    .sort((a, b) => b.ageDays - a.ageDays);
  const rows = [...parties.values()]
    .map((p) => {
      const own = bills.filter((b) => low(b.party) === low(p.name));
      const balance = cents(p.closing * sign);
      const inBills = add(own.map((b) => b.amount));
      return {
        party: p.name, balance,
        ...Object.fromEntries(names.map((n) => [n, add(own.filter((b) => b.bucket === n).map((b) => b.amount))])),
        notAgainstAnyBill: cents(balance - inBills),
      } as Record<string, string | number>;
    })
    .filter((r) => names.concat("balance", "notAgainstAnyBill").some((k) => Math.abs(Number(r[k])) > 0.005))
    .sort((a, b) => Number(b.balance) - Number(a.balance));
  const total = Object.fromEntries(["balance", ...names, "notAgainstAnyBill"].map((k) => [k, add(rows.map((r) => Number(r[k])))]));
  return {
    asOf: iso(o.asOf), side: o.side, agedFrom: o.from, total, parties: rows, bills,
    note: "balance is Tally's own ledger balance. notAgainstAnyBill is the part of it not linked to a bill: receipts or payments left On Account, or entries made without a bill reference.",
  };
}

// ---- Bank reconciliation --------------------------------------------------

export async function bankReconciliation(o: { bank: string; asOf: string; from: string; yearFrom: string }) {
  const ledger = (await ledgers(o.yearFrom, o.asOf)).find((l) => low(l.name) === low(o.bank));
  if (!ledger) throw new Error(`Ledger '${o.bank}' was not found in Tally — check the exact name with get_ledgers.`);
  if (!/bank/i.test(ledger.group)) throw new Error(`'${ledger.name}' isn't a bank account in Tally (it is under ${ledger.group}).`);
  // An account kept in dollars has a statement in dollars.
  const { base, all } = await companyCurrencies();
  const kept = all.find((c) => c.symbol === ledger.currency && c.symbol !== base.symbol);
  const figure = (x: { amount: number; foreign?: number }) => (kept ? x.foreign ?? 0 : x.amount);
  const open: Record<string, unknown>[] = [];
  let reconciled = 0;
  let deposits = 0;
  let payments = 0;
  for (const v of await vouchers(o.from, o.asOf, true)) {
    for (const e of v.entries.filter((x) => low(x.ledger) === low(o.bank))) {
      const parts = e.cheques.length ? e.cheques : [{ type: "", number: "", date: "", bankDate: "", payee: "", amount: e.amount, foreign: e.foreign }];
      for (const c of parts) {
        // A date later than asOf means it hadn't cleared yet at that point.
        if (c.bankDate && c.bankDate <= o.asOf) {
          reconciled++;
          continue;
        }
        const amount = figure(c) || figure(e);
        if (amount < 0) deposits = cents(deposits - amount);
        else payments = cents(payments + amount);
        open.push({
          ...label(v), other: v.entries.find((x) => low(x.ledger) !== low(o.bank))?.ledger ?? "", received: amount < 0 ? cents(-amount) : 0, paid: amount > 0 ? cents(amount) : 0,
          ...(c.number ? { chequeOrReference: c.number } : {}), ...(c.type ? { transactionType: c.type } : {}), ...(c.bankDate ? { clearedLaterOn: iso(c.bankDate) } : {}),
          daysOpen: days(v.date, o.asOf), narration: v.narration, guid: v.guid,
        });
      }
    }
  }
  const books = cents(-figure({ amount: ledger.closing, foreign: ledger.foreign }));
  return {
    bank: ledger.name, asOf: iso(o.asOf), entriesFrom: iso(o.from), currency: currencyLabel(kept ?? base),
    balanceAsPerBooks: books, receiptsNotYetInBank: deposits, paymentsNotYetInBank: payments,
    balanceAsPerBank: cents(books - deposits + payments),
    reconciledEntries: reconciled, notReconciled: open,
    note: `balanceAsPerBank should equal the bank statement on ${iso(o.asOf)}. Entries before ${iso(o.from)} aren't looked at, so anything still open from before then would show as a difference.`,
  };
}

// ---- UAE VAT return working -----------------------------------------------

const EMIRATES = ["Abu Dhabi", "Dubai", "Sharjah", "Ajman", "Umm Al Quwain", "Ras Al Khaimah", "Fujairah"];
const plainName = (s: string) => low(s).replace(/[^a-z]/g, "").replace(/^umm?alqu?a?wain$/, "ummalquwain").replace(/^rasalkhaimah$/, "rasalkhaimah");
const emirateOf = (s: string) => EMIRATES.find((e) => plainName(e) === plainName(s));

export async function vatReturn(o: { from: string; to: string; yearFrom: string; companyEmirate: string; emirateBy: "place of supply" | "company" }) {
  const all = await ledgers(o.yearFrom, o.to);
  const byName = new Map(all.map((l) => [low(l.name), l]));
  // A name that says input or output is enough, whatever group the ledger is kept
  // under: "Input VAT Receivable" is often a current asset.
  const isTax = (l?: Ledger): boolean => {
    if (!l || l.revenue || !/vat|r\.?c\.?m|reverse/i.test(`${l.name} ${l.taxType}`) || /refund|control|penalt|fine\b|settle/i.test(l.name)) return false;
    if (/(^|[^a-z])vat|vat([^a-z]|$)|r\.?c\.?m|reverse/i.test(l.name) && /input|output|recoverable/i.test(l.name)) return true;
    return l.group === "Duties & Taxes" && !/payable|receivable/i.test(l.name);
  };
  const kind = (l: Ledger) => (/r\.?c\.?m|reverse/i.test(l.name) ? "reverse" : /input|recover/i.test(l.name) ? "input" : /output/i.test(l.name) ? "output" : "unclear");
  const income = new Set(["Sales Accounts", "Direct Incomes", "Indirect Incomes"]);
  const cost = new Set(["Purchase Accounts", "Direct Expenses", "Indirect Expenses", "Fixed Assets"]);
  const box1 = new Map<string, { amount: number; vat: number }>();
  const box9 = { amount: 0, vat: 0 };
  const reverse = { amount: 0, output: 0, input: 0 };
  const review: Record<string, unknown>[] = [];
  const flag = (v: Voucher, why: string, amount: number, vat = 0) => review.push({ ...label(v), why, amount: cents(amount), vat: cents(vat), narration: v.narration, guid: v.guid });
  for (const v of await vouchers(o.from, o.to)) {
    const lines = v.entries.map((e) => ({ ...e, l: byName.get(low(e.ledger)) }));
    const taxes = lines.filter((x) => isTax(x.l));
    const sum = (k: string) => add(taxes.filter((x) => kind(x.l!) === k).map((x) => x.amount));
    const sales = add(lines.filter((x) => x.l && income.has(x.l.group)).map((x) => x.amount));
    const spend = add(lines.filter((x) => x.l && cost.has(x.l.group)).map((x) => -x.amount));
    const output = sum("output");
    const input = -sum("input");
    if (taxes.some((x) => kind(x.l!) === "unclear")) flag(v, "VAT ledger name doesn't say input or output", sales || spend, sum("unclear"));
    // A closing entry may carry a small round-off: far too little for the VAT on it.
    const other = Math.max(Math.abs(sales), Math.abs(spend));
    const settles = output !== 0 && other <= Math.max(1, (Math.abs(output) / 0.05) * 0.01);
    if (settles || (input !== 0 && other <= Math.min(1, Math.abs(input)))) {
      flag(v, "VAT entry with no sale or expense on it (a payment, adjustment or VAT closing entry?) — not included", 0, output - input);
      continue;
    }
    const rcm = taxes.filter((x) => kind(x.l!) === "reverse");
    if (rcm.length) {
      // By the ledger's name where it says which side it is, so a reversal is taken
      // off; otherwise by debit and credit, the other way round when the cost is reversed.
      const side = (x: (typeof rcm)[number]) => (/output|payable/i.test(x.l!.name) ? "out" : /input|recover|receivable/i.test(x.l!.name) ? "in" : x.amount > 0 !== spend < 0 ? "out" : "in");
      const out = add(rcm.filter((x) => side(x) === "out").map((x) => x.amount));
      const inn = add(rcm.filter((x) => side(x) === "in").map((x) => -x.amount));
      if (spend === 0 && out <= 0 && inn <= 0) {
        flag(v, "reverse charge ledgers cleared, with no expense on the voucher (a VAT closing entry?) — not included", 0, out);
      } else {
        const base = cents((out || inn) / 0.05);
        reverse.output = cents(reverse.output + out);
        reverse.input = cents(reverse.input + inn);
        reverse.amount = cents(reverse.amount + base);
        if (Math.abs(out - inn) > 0.05) flag(v, `reverse charge is ${out} on the output side and ${inn} on the input side`, base, cents(out - inn));
        if (spend && Math.abs(base) - Math.abs(spend) > Math.max(1, Math.abs(spend) * 0.005)) flag(v, `reverse charge VAT is more than 5% of the expense (${spend})`, spend, out);
      }
    }
    if (output !== 0) {
      const emirate = emirateOf(o.emirateBy === "company" ? o.companyEmirate : v.emirate);
      const base = cents(output / 0.05);
      if (!emirate) flag(v, "no emirate on the invoice — VAT is in the total, under 'not stated'", sales, output);
      const at = emirate ?? "not stated";
      const now = box1.get(at) ?? { amount: 0, vat: 0 };
      box1.set(at, { amount: cents(now.amount + base), vat: cents(now.vat + output) });
      if (Math.abs(sales - base) > Math.max(1, Math.abs(base) * 0.005)) {
        flag(v, `VAT is 5% of ${base}, but the sale is ${sales}: the other ${cents(sales - base)} has no VAT on it (zero-rated, exempt or out of scope?)`, sales - base);
      }
    } else if (sales !== 0 && input === 0 && rcm.length === 0) {
      flag(v, "sale with no VAT: decide zero-rated (box 4), exempt (box 5) or out of scope", sales);
    }
    if (input !== 0) {
      const base = cents(input / 0.05);
      box9.amount = cents(box9.amount + base);
      box9.vat = cents(box9.vat + input);
      if (spend && base - spend > Math.max(1, spend * 0.005)) flag(v, `input VAT is more than 5% of the expense (${spend})`, spend, input);
    }
  }
  const standard = [...EMIRATES, "not stated"].filter((e) => box1.has(e)).map((e) => ({ emirate: e, ...box1.get(e)! }));
  const outputTotal = cents(add(standard.map((s) => s.vat)) + reverse.output);
  const inputTotal = cents(box9.vat + reverse.input);
  const names = new Set(["output", "input", "reverse"]);
  // Named like VAT but in no box: for a person to look at.
  const leftOut = all
    .filter((l) => !isTax(l) && !l.revenue && !/^(Sundry (Debtors|Creditors)|Bank Accounts|Cash-in-Hand)$/.test(l.group) && /(^|[^a-z])vat([^a-z]|$)/i.test(l.name) && (l.closing || l.opening))
    .map((l) => ({ ledger: l.name, group: l.group, balanceAtEnd: cents(l.closing) }));
  const ledgerCheck = all.filter((l) => isTax(l) && names.has(kind(l)) && (l.closing || l.opening)).map((l) => ({ ledger: l.name, balanceAtEnd: cents(l.closing) }));
  return {
    period: { from: iso(o.from), to: iso(o.to) }, emirateTakenFrom: o.emirateBy,
    box1_standardRatedSupplies: standard,
    box3_reverseChargeSupplies: { amount: reverse.amount, vat: reverse.output },
    box4_zeroRated: "decide from the review list", box5_exempt: "decide from the review list",
    box6_7_imports: "take from the FTA portal",
    box9_standardRatedExpenses: box9,
    box10_reverseChargeExpenses: { amount: reverse.amount, vat: reverse.input },
    box12_outputVat: outputTotal, box13_recoverableVat: inputTotal, box14_payable: cents(outputTotal - inputTotal),
    toReview: review, vatLedgers: ledgerCheck, ...(leftOut.length ? { vatLedgersNotCounted: leftOut } : {}),
    note: "A working from the books, not a filed return. Amounts are VAT divided by 5%. The FTA asks for box 1 by the emirate of your own establishment; use emirateBy 'company' for that, or 'place of supply' to follow what is on each invoice.",
  };
}

// ---- Checks on the books ---------------------------------------------------

// Numbers that are skipped, for each series: "INV/12/25-26" or, for a run, "INV/12/25-26 to
// INV/20/25-26 (9)". Of several figures in a number, the one that counts up is the one that varies most.
export function missingNumbers(numbers: string[]): string[] {
  const shapes = new Map<string, string[][]>();
  for (const n of new Set(numbers)) {
    const parts = n.split(/(\d+)/);
    if (parts.length < 3) continue;
    const shape = parts.filter((_p, i) => i % 2 === 0).join("#");
    shapes.set(shape, [...(shapes.get(shape) ?? []), parts]);
  }
  const out: string[] = [];
  for (const all of shapes.values()) {
    const places = all[0].map((_p, i) => i).filter((i) => i % 2 === 1);
    const varied = (i: number) => new Set(all.map((p) => p[i])).size;
    const at = places.reduce((best, i) => (varied(i) > varied(best) ? i : best));
    const series = new Map<string, string[][]>();
    for (const p of all) {
      const rest = p.map((x, i) => (i === at ? "#" : x)).join("");
      series.set(rest, [...(series.get(rest) ?? []), p]);
    }
    for (const own of series.values()) {
      const width = Math.min(...own.map((p) => p[at].length));
      const nums = [...new Set(own.map((p) => Number(p[at])))].sort((a, b) => a - b);
      const text = (n: number) => own[0].map((x, i) => (i === at ? String(n).padStart(width, "0") : x)).join("");
      for (let i = 1; i < nums.length; i++) {
        const [from, to] = [nums[i - 1] + 1, nums[i] - 1];
        if (from === to) out.push(text(from));
        else if (from < to) out.push(`${text(from)} to ${text(to)} (${to - from + 1})`);
      }
    }
  }
  return out;
}

export async function checkBooks(o: { from: string; to: string; yearFrom: string }) {
  const all = await ledgers(o.yearFrom, o.to);
  const byName = new Map(all.map((l) => [low(l.name), l]));
  const list = await vouchers(o.from, o.to);
  const found: { check: string; count: number; items: unknown[] }[] = [];
  const report = (check: string, items: unknown[]) => found.push({ check, count: items.length, items: items.slice(0, 50) });
  const partyOf = (v: Voucher) => byName.get(low(v.party));
  const total = (v: Voucher) => add(v.entries.filter((e) => e.amount > 0).map((e) => e.amount));
  const groupBy = <T,>(items: T[], key: (t: T) => string) => {
    const m = new Map<string, T[]>();
    for (const i of items) if (key(i)) m.set(key(i), [...(m.get(key(i)) ?? []), i]);
    return [...m.values()].filter((g) => g.length > 1);
  };

  report("Debits and credits don't match", list.filter((v) => Math.abs(add(v.entries.map((e) => e.amount))) > 0.01).map((v) => ({ ...label(v), difference: add(v.entries.map((e) => e.amount)) })));
  report("Possible duplicates: same type, date, party, amount and narration", groupBy(list, (v) => [v.type, v.date, low(v.party), total(v), low(v.narration)].join("|")).map((g) => ({ amount: total(g[0]), vouchers: g.map(label) })));
  report("Same supplier bill number used more than once", groupBy(list.filter((v) => v.reference && partyOf(v)?.group === "Sundry Creditors" && !/payment|journal/i.test(v.type)), (v) => `${low(v.party)}|${low(v.reference)}`).map((g) => ({ reference: g[0].reference, vouchers: g.map(label) })));
  report("Same voucher number used more than once", groupBy(list.filter((v) => v.number), (v) => `${low(v.type)}|${low(v.number)}`).map((g) => g.map(label)));

  const gaps = [...new Set(list.map((v) => v.type))].flatMap((type) => missingNumbers(list.filter((v) => v.type === type).map((v) => v.number)).map((missing) => ({ type, missing })));
  report("Missing numbers in a series (deleted, cancelled or never used)", gaps);

  const used = new Set(list.flatMap((v) => v.entries.map((e) => low(e.ledger))));
  const parties = all.filter((l) => /^Sundry (Debtors|Creditors)$/.test(l.group));
  const uae = (l: Ledger) => !l.country || /^(uae|u\.a\.e\.?|united arab emirates)$/i.test(l.country);
  report("VAT-registered party without a TRN", parties.filter((l) => used.has(low(l.name)) && l.dealer === "Regular" && !l.trn && uae(l)).map((l) => l.name));
  report("TRN that isn't 15 digits starting with 1", parties.filter((l) => l.trn && uae(l) && !/^1\d{14}$/.test(l.trn.replace(/\s/g, ""))).map((l) => ({ ledger: l.name, trn: l.trn })));
  report("Same TRN on more than one party", groupBy(parties.filter((l) => l.trn), (l) => l.trn).map((g) => ({ trn: g[0].trn, ledgers: g.map((l) => l.name) })));
  report("Cash or bank below zero at the end", all.filter((l) => /^(Cash-in-Hand|Bank Accounts)$/.test(l.group) && l.closing > 0.005).map((l) => ({ ledger: l.name, balance: cents(-l.closing) })));

  const cash: unknown[] = [];
  for (const l of all.filter((x) => x.group === "Cash-in-Hand")) {
    const moves = list.flatMap((v) => v.entries.filter((e) => low(e.ledger) === low(l.name)).map((e) => ({ date: v.date, amount: e.amount }))).sort((a, b) => a.date.localeCompare(b.date));
    let balance = cents(l.closing - add(moves.map((m) => m.amount)));
    for (let i = 0; i < moves.length; i++) {
      balance = cents(balance + moves[i].amount);
      if (balance > 0.005 && moves[i + 1]?.date !== moves[i].date) {
        cash.push({ ledger: l.name, firstDate: iso(moves[i].date), balance: cents(-balance) });
        break;
      }
    }
  }
  report("Cash below zero on some day", cash);
  report("Customer with a credit balance", all.filter((l) => l.group === "Sundry Debtors" && l.closing > 0.005).map((l) => ({ ledger: l.name, balance: cents(l.closing) })));
  report("Supplier with a debit balance", all.filter((l) => l.group === "Sundry Creditors" && l.closing < -0.005).map((l) => ({ ledger: l.name, balance: cents(-l.closing) })));
  report("Suspense not cleared", all.filter((l) => /suspense/i.test(`${l.group} ${l.name}`) && Math.abs(l.closing) > 0.005).map((l) => ({ ledger: l.name, balance: cents(l.closing) })));
  report("Receipts and payments left On Account", list.flatMap((v) => v.entries.filter((e) => byName.get(low(e.ledger))?.billWise && e.bills.some((b) => b.type === "On Account" && Math.abs(b.amount) > 0.005)).map((e) => ({ ...label(v), ledger: e.ledger, amount: add(e.bills.filter((b) => b.type === "On Account").map((b) => Math.abs(b.amount))) }))));
  report("Entries without a narration", list.filter((v) => !v.narration).map(label));
  const clean = found.filter((f) => f.count === 0).map((f) => f.check);
  return {
    period: { from: iso(o.from), to: iso(o.to) }, vouchersChecked: list.length, ledgersChecked: all.length,
    toLookAt: found.filter((f) => f.count > 0), nothingFound: clean,
    note: "These are things to look at, not errors: many will have a good reason. Lists stop at 50 items; count is the full number.",
  };
}
