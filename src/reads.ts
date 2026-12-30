import { render } from "./templates.js";
import { childNodes, toNumber, unescapeXml, XmlNode } from "./preserve.js";

// Reading from Tally: ask for plain objects, then do the arithmetic, filtering
// and formatting here. Each read is a request plus the function that turns
// Tally's answer into { DATA: { ROW } }, the shape the tools work with.
export type ReadRequest = { xml: string; shape: (text: string) => unknown };

type Row = Record<string, unknown>;

// A name as a TDL text literal. A double quote can't be escaped inside one:
// doubling it opens a "Bad formula" box in Tally that freezes the window until
// somebody clicks it away (seen live), so it goes in by character code, and so
// do line breaks.
export function tdlText(value: string): string {
  if (!/["\r\n]/.test(value)) return `"${value}"`;
  const parts = value
    .split(/(["\r\n])/)
    .filter(Boolean)
    .map((part) => (/^["\r\n]$/.test(part) ? `$$StrByCharCode:${part.charCodeAt(0)}` : `"${part}"`));
  return `("" + ${parts.join(" + ")})`;
}

export const nameIs = (name: string) => `$Name = ${tdlText(name)}`;

const result = (rows: Row[]) => ({ DATA: rows.length === 0 ? "" : { ROW: rows.length === 1 ? rows[0] : rows } });

// Control characters Tally adds as markers are dropped; real line breaks stay
// (stock item names pasted in from elsewhere do contain them).
const clean = (raw: string) => unescapeXml(raw).replace(/&#\d+;/g, "").trim();

// The number in "-4600.00", "1,200.50", "50.00/Nos" or "(-)308 Box"; 0 if none.
export function numberIn(raw: string): number {
  const m = /(\(-\)|-)?\s*(\d[\d,]*(?:\.\d+)?|\.\d+)/.exec(raw);
  return m ? Number(m[2].replace(/,/g, "")) * (m[1] ? -1 : 1) : 0;
}

// Money: a foreign-currency amount counts at its value in the books.
const amountIn = (raw: string) => (raw.includes("=") ? toNumber(raw) || 0 : numberIn(raw));

// The part of an amount that is in another currency, if it is in one.
export function foreignIn(raw: string): { symbol: string; amount: number; text: string } | undefined {
  if (!/@.*=/.test(raw)) return undefined;
  const text = raw.slice(0, raw.indexOf("@")).trim();
  const figure = /\d[\d,]*(?:\.\d+)?/.exec(text);
  if (!figure) return undefined;
  const minus = /^(\(-\)|-)/.exec(text);
  const symbol = (text.slice(minus?.[0].length ?? 0, figure.index) + text.slice(figure.index + figure[0].length)).trim();
  return { symbol, amount: Number(figure[0].replace(/,/g, "")) * (minus ? -1 : 1), text };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const isoDate = (raw: string) => (/^\d{8}$/.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}` : raw);
const shortDate = (raw: string) => (/^\d{8}$/.test(raw) ? `${Number(raw.slice(6))}-${MONTHS[Number(raw.slice(4, 6)) - 1]}-${raw.slice(2, 4)}` : raw);
// Accepts 1-Dec-2026 or 20261201.
function compactDate(date: string): string {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(date);
  if (!m) return date;
  return m[3] + String(MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase()) + 1).padStart(2, "0") + m[1].padStart(2, "0");
}

type ObjectQuery = {
  type: string;
  childOf?: string;
  fetch: string;
  compute?: { name: string; formula: string }[];
  filter?: string;
  from?: string;
  to?: string;
};

export function objectQuery(q: ObjectQuery): string {
  return render("object-list.xml.njk", { ...q, from: q.from && compactDate(q.from), to: q.to && compactDate(q.to) });
}

// Every exported object, as its name plus its direct child elements.
export function objectsIn(text: string): { name: string; nodes: XmlNode[] }[] {
  const start = text.search(/<COLLECTION\b/);
  const end = text.lastIndexOf("</COLLECTION>");
  // Nothing found still comes as an empty collection. Anything else is Tally
  // failing to answer, which must never pass for "there are none".
  if (/<LINEERROR>/.test(text) || (start < 0 && !/<COLLECTION\b/.test(text))) {
    const said = clean(/<LINEERROR>([^<]*)/.exec(text)?.[1] ?? /<RESPONSE>([^<]*)/.exec(text)?.[1] ?? "").slice(0, 200);
    throw new Error(`Tally didn't answer this request${said ? ` (it said: ${said})` : ""}, so nothing is reported rather than figures that may be incomplete. Try again, for a shorter period if it was a long one.`);
  }
  if (end < 0) return [];
  return childNodes(text.slice(text.indexOf(">", start) + 1, end)).map((n) => ({
    name: clean(/^<[^>]*?\sNAME="([^"]*)"/.exec(n.full)?.[1] ?? ""),
    nodes: childNodes(n.inner),
  }));
}

const first = (nodes: XmlNode[], tag: string) => clean(nodes.find((n) => n.tag === tag)?.inner ?? "");
const lists = (nodes: XmlNode[], tag: string) => nodes.filter((n) => n.tag === `${tag}.LIST`).map((n) => childNodes(n.inner)).filter((n) => n.length > 0);
const deepNames = (nodes: XmlNode[], outer: string, inner: string) =>
  lists(nodes, outer).flatMap((o) => lists(o, inner)).map((i) => first(i, "NAME")).filter(Boolean);

export type CollectionField = {
  name: string;
  datatype?: "string" | "date" | "amount" | "foreign" | "number" | "boolean" | "quantity" | "rate";
  // A TDL formula, for values that aren't simply a field of the same name.
  expression?: string;
};

export type CollectionFilter = { name: string; expression: string };

function convert(raw: string, datatype: CollectionField["datatype"]): unknown {
  switch (datatype) {
    case "amount":
      return amountIn(raw);
    case "foreign":
      return foreignIn(raw)?.text;
    case "number":
    case "quantity":
    case "rate":
      return numberIn(raw);
    case "boolean":
      return raw === "Yes" ? 1 : 0;
    case "date":
      return isoDate(raw);
    default:
      return raw;
  }
}

// Masters: one row per object, with the fields asked for.
export function masterList(
  type: string,
  fields: CollectionField[],
  filters: CollectionFilter[] = [],
  range?: { fromDate: string; toDate: string }
): ReadRequest {
  const formula = (f: CollectionField) =>
    f.expression ?? (f.datatype === "quantity" ? `$$String:$${f.name}:"TailUnits"` : f.name === "NAME" ? undefined : `$${f.name}`);
  return {
    xml: objectQuery({
      type,
      fetch: "Name",
      compute: fields.flatMap((f) => (formula(f) ? [{ name: `Pc${f.name}`, formula: formula(f)! }] : [])),
      filter: filters.map((f) => `(${f.expression})`).join(" AND ") || undefined,
      from: range?.fromDate,
      to: range?.toDate,
    }),
    shape: (text) =>
      result(
        objectsIn(text).map(({ name, nodes }) =>
          Object.fromEntries(
            fields.map((f) => [f.name, formula(f) ? convert(first(nodes, `PC${f.name.toUpperCase()}`), f.datatype) : name || first(nodes, "NAME")])
          )
        )
      ),
  };
}

export const NOT_ORDER = "NOT $$IsOrderVch:$VoucherTypeName";
// Vouchers that post to the ledgers. A delivery or receipt note names a party and
// a value too, but only its invoice is an entry; a memorandum or reversing
// journal never is one.
export const POSTS = [
  NOT_ORDER, "NOT $$IsInventoryVch:$VoucherTypeName",
  ...["Memorandum", "Reversing Journal"].map((t) => `NOT $$IsEqual:($Parent:VoucherType:$VoucherTypeName):"${t}"`),
].join(" AND ");
const HEAD = "Date,VoucherNumber,VoucherTypeName,IsCancelled,IsOptional";
const LINES = "AllLedgerEntries.LedgerName,AllLedgerEntries.Amount";
// On an invoice with stock items, the sales or purchase ledger is held inside
// each item line, not among the voucher's own ledger lines.
const ITEM_LINES = "AllInventoryEntries.AccountingAllocations";

const isYes = (nodes: XmlNode[], tag: string) => first(nodes, tag) === "Yes";
const inBooks = (v: XmlNode[]) => !isYes(v, "ISCANCELLED") && !isYes(v, "ISOPTIONAL");
const ledgerLines = (v: XmlNode[]) =>
  lists(v, "ALLLEDGERENTRIES").map((l) => ({ nodes: l, ledger: first(l, "LEDGERNAME"), amount: amountIn(first(l, "AMOUNT")), foreign: foreignIn(first(l, "AMOUNT")) }));
const total = (lines: { amount: number }[]) => Math.round(lines.reduce((s, l) => s + l.amount, 0) * 10000) / 10000;
// Some vouchers list that ledger both ways, so the item lines are only added
// when the voucher's own lines don't already balance.
const allLines = (v: XmlNode[]) => {
  const own = ledgerLines(v);
  const off = Math.abs(total(own));
  if (off < 0.01) return own;
  const fromItems = lists(v, "ALLINVENTORYENTRIES")
    .flatMap((i) => lists(i, "ACCOUNTINGALLOCATIONS"))
    .map((l) => ({ nodes: l, ledger: first(l, "LEDGERNAME"), amount: amountIn(first(l, "AMOUNT")), foreign: foreignIn(first(l, "AMOUNT")) }));
  const both = [...own, ...fromItems.filter((l) => l.ledger)];
  return Math.abs(total(both)) < off ? both : own;
};
const foreignTotal = (lines: { foreign?: { symbol: string; amount: number } }[]) => {
  const symbol = lines[0]?.foreign?.symbol;
  if (!symbol || lines.some((l) => l.foreign?.symbol !== symbol)) return {};
  return { FOREIGN_AMOUNT: total(lines.map((l) => ({ amount: l.foreign!.amount }))), FOREIGN_CURRENCY: symbol };
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function vouchers(q: Partial<ObjectQuery> & { fetch: string }, rowsOf: (v: XmlNode[]) => Row[], keep = inBooks): ReadRequest {
  return {
    xml: objectQuery({ type: "Voucher", ...q }),
    shape: (text) => result(objectsIn(text).map((o) => o.nodes).filter(keep).flatMap(rowsOf)),
  };
}

const partyTotal = (v: XmlNode[]) => {
  const party = first(v, "PARTYLEDGERNAME");
  const lines = ledgerLines(v);
  const own = lines.filter((l) => same(l.ledger, party));
  // A journal needn't name a party: then it is the total debited, as a debit.
  return total(own.length ? own : lines.filter((l) => l.amount < 0));
};

const key = (v: XmlNode[]) => ({
  GUID: first(v, "GUID"),
  DATE: shortDate(first(v, "DATE")),
  VOUCHER_TYPE: first(v, "VOUCHERTYPENAME"),
  VOUCHER_NUMBER: first(v, "VOUCHERNUMBER"),
});

// Voucher headers, order-class vouchers included.
export function voucherHeaders(from: string, to: string, includeOptional = false): ReadRequest {
  return vouchers(
    {
      from,
      to,
      fetch: `${HEAD},PartyLedgerName,Narration,Reference,ReferenceDate,TraderConsVatTinNo,StateName,CountryOfResidence,EmiratePos,PlaceOfSupplyCountry,CostCentreName,${LINES}`,
    },
    (v) => [
      {
        ...key(v),
        REFERENCE: first(v, "REFERENCE"),
        REFERENCE_DATE: isoDate(first(v, "REFERENCEDATE")),
        PARTY_LEDGER: first(v, "PARTYLEDGERNAME"),
        AMOUNT: partyTotal(v),
        NARRATION: first(v, "NARRATION"),
        BUYER_TRN: first(v, "TRADERCONSVATTINNO"),
        BUYER_STATE: first(v, "STATENAME"),
        BUYER_COUNTRY: first(v, "COUNTRYOFRESIDENCE"),
        PLACE_OF_SUPPLY_EMIRATE: first(v, "EMIRATEPOS"),
        PLACE_OF_SUPPLY_COUNTRY: first(v, "PLACEOFSUPPLYCOUNTRY"),
        VOUCHER_COST_CENTRE: first(v, "COSTCENTRENAME"),
        ...(isYes(v, "ISOPTIONAL") ? { OPTIONAL: "Yes" } : {}),
      },
    ],
    (v) => !isYes(v, "ISCANCELLED") && (includeOptional || !isYes(v, "ISOPTIONAL"))
  );
}

// Every voucher on a date, cancelled and optional ones too: used to make sure
// a number identifies exactly one voucher before it is edited or deleted.
export function voucherNumbersOn(date: string): ReadRequest {
  return vouchers({ from: date, to: date, fetch: `${HEAD},MasterID` }, (v) => [{ ...key(v), MASTER_ID: first(v, "MASTERID"), IS_CANCELLED: first(v, "ISCANCELLED") }], () => true);
}

// Accounting vouchers for the SQL cache.
export function voucherTotals(from: string, to: string): ReadRequest {
  return vouchers({ from, to, fetch: `${HEAD},PartyLedgerName,Narration,${LINES}`, filter: POSTS }, (v) => [
    { ...key(v), PARTY_LEDGER: first(v, "PARTYLEDGERNAME"), AMOUNT: partyTotal(v), NARRATION: first(v, "NARRATION") },
  ]);
}

// Ledger lines of each voucher, with cost centres, bills and descriptions.
// Reading back a saved voucher ("full") adds cheque details, which Tally only
// gives as a whole block, and optional vouchers.
export function voucherLines(from: string, to: string, full = false): ReadRequest {
  const line = (f: string) => `AllLedgerEntries.${f}`;
  return vouchers(
    {
      from,
      to,
      fetch: [
        HEAD, LINES, ITEM_LINES, line("IsDeemedPositive"), line("CategoryAllocations"),
        line("BillAllocations.Name"), line("BillAllocations.BillType"), line("UserDescription"),
        ...(full ? [line("BankAllocations")] : []),
      ].join(","),
      ...(full ? {} : { filter: POSTS }),
    },
    (v) => {
      const { GUID, ...rest } = key(v);
      return [
        {
          VOUCHER_GUID: GUID,
          ...rest,
          ENTRY: allLines(v).map(({ nodes, ledger, amount }) => ({
            LEDGER: ledger,
            AMOUNT: amount,
            IS_DEEMED_POSITIVE: isYes(nodes, "ISDEEMEDPOSITIVE") ? 1 : 0,
            COST_CENTRE: [...new Set(deepNames(nodes, "CATEGORYALLOCATIONS", "COSTCENTREALLOCATIONS"))].join(" + "),
            BILL: lists(nodes, "BILLALLOCATIONS").map((b) => ({ BILL_NAME: first(b, "NAME"), BILL_TYPE: first(b, "BILLTYPE") })),
            DESCLINE: nodes
              .filter((n) => n.tag === "UDF:USERDESCRIPTION.LIST")
              .flatMap((n) => childNodes(n.inner))
              .map((n) => ({ TEXT: clean(n.inner) }))
              .filter((d) => d.TEXT),
            ...bankDetails(nodes),
          })),
        },
      ];
    },
    (v) => !isYes(v, "ISCANCELLED") && (full || !isYes(v, "ISOPTIONAL"))
  );
}

function bankDetails(nodes: XmlNode[]): Row {
  const bank = lists(nodes, "BANKALLOCATIONS").map((b) => ({
    TRANSACTION_TYPE: first(b, "TRANSACTIONTYPE"),
    INSTRUMENT_NUMBER: first(b, "INSTRUMENTNUMBER"),
    INSTRUMENT_DATE: isoDate(first(b, "INSTRUMENTDATE")),
    BANK_NAME: first(b, "BANKNAME"),
    PAY_TO: first(b, "PAYMENTFAVOURING"),
    BANK_DATE: isoDate(first(b, "BANKERSDATE")),
  }));
  return bank.length ? { BANK: bank } : {};
}

// One ledger's movements. A ledger used on several lines of a voucher counts
// with all of them.
export function ledgerMovements(ledger: string, from: string, to: string): ReadRequest {
  return vouchers(
    {
      type: "Vouchers : Ledger",
      childOf: tdlText(ledger),
      from,
      to,
      fetch: `${HEAD},PartyLedgerName,Narration,${LINES},${ITEM_LINES}`,
      filter: POSTS,
    },
    (v) => {
      const lines = allLines(v);
      const own = lines.filter((l) => same(l.ledger, ledger));
      if (own.length === 0) return [];
      return [
        {
          ...key(v),
          ALTERNATE_LEDGER: lines.find((l) => !same(l.ledger, ledger))?.ledger ?? "",
          PARTY_LEDGER: first(v, "PARTYLEDGERNAME"),
          AMOUNT: total(own),
          ...foreignTotal(own),
          NARRATION: first(v, "NARRATION"),
        },
      ];
    }
  );
}

// Stock lines. These come through a small report rather than plain objects,
// because only a report field can give a quantity in its smallest unit.
export function voucherItems(from: string, to: string, includeOptional = false): ReadRequest {
  return {
    xml: render("voucher-stock-lines.xml.njk", { fromDate: compactDate(from), toDate: compactDate(to), includeOptional }),
    shape: (text) => {
      const rows = childNodes(text.slice(text.indexOf("<DATA>") + 6, text.lastIndexOf("</DATA>"))).filter((n) => n.tag === "ROW");
      return result(
        rows.map((r) => {
          const v = childNodes(r.inner);
          const sub = (nodes: XmlNode[], tag: string) => nodes.filter((n) => n.tag === tag).map((n) => childNodes(n.inner));
          return {
            VOUCHER_GUID: first(v, "VOUCHER_GUID"),
            DATE: first(v, "DATE"),
            VOUCHER_TYPE: first(v, "VOUCHER_TYPE"),
            VOUCHER_NUMBER: first(v, "VOUCHER_NUMBER"),
            ITEM: sub(v, "ITEM").map((i) => ({
              STOCK_ITEM: first(i, "STOCK_ITEM"),
              QTY: numberIn(first(i, "QTY")),
              RATE: first(i, "RATE"),
              AMOUNT: Math.abs(amountIn(first(i, "AMOUNT"))) * (first(i, "SIDE") === "Dr" ? -1 : 1),
              IS_DEEMED_POSITIVE: first(i, "INWARD") === "Yes" ? 1 : 0,
              BATCH: sub(i, "BATCH").map((b) => ({ GODOWN: first(b, "GODOWN"), BATCH: first(b, "BATCHNAME") })),
            })),
          };
        })
      );
    },
  };
}

// For reports that work on whole vouchers.
export const textOf = first;
export const ledgerLinesOf = allLines;
