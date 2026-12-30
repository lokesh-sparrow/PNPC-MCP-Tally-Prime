import { tallyRequestText } from "./tally.js";
import { requestCompany } from "./context.js";
import { childNodes, childText, toNumber, unescapeXml } from "./preserve.js";
import { objectQuery, objectsIn, textOf } from "./reads.js";

// Currencies: the company's own one, the others set up in it, and how an amount
// in one of those is written for Tally: "-$ 500.00 @ ₹ 85.60/$  = -₹ 42800.00".

export type Currency = { symbol: string; name: string; decimals: number; suffix: boolean };
export type Currencies = { base: Currency; all: Currency[] };

const low = (s: string) => s.trim().toLowerCase();

export async function companyCurrencies(): Promise<Currencies> {
  const all = objectsIn(await tallyRequestText(objectQuery({ type: "Currency", fetch: "Name,MailingName,DecimalPlaces,IsSuffix" }))).map(({ name, nodes }) => {
    const places = parseInt(textOf(nodes, "DECIMALPLACES"), 10);
    return { symbol: name || textOf(nodes, "NAME"), name: textOf(nodes, "MAILINGNAME"), decimals: Number.isNaN(places) ? 2 : places, suffix: textOf(nodes, "ISSUFFIX") === "Yes" };
  });
  const companies = objectsIn(await tallyRequestText(objectQuery({ type: "Company", fetch: "Name,CurrencyName" })));
  const mine = companies.find((c) => low(c.name) === low(requestCompany() ?? "")) ?? (companies.length === 1 ? companies[0] : undefined);
  const symbol = mine ? textOf(mine.nodes, "CURRENCYNAME") : "";
  const base = all.find((c) => c.symbol === symbol) ?? (all.length === 1 ? all[0] : undefined);
  if (!base) throw new Error("Could not read this company's own currency from Tally.");
  return { base, all };
}

const known = new Map<string, Currencies>();
// What the amounts of a report are in. A company's own currency doesn't change.
export async function currencyNote(): Promise<string> {
  const company = requestCompany() ?? "";
  const c = known.get(company) ?? (await companyCurrencies());
  if (company) known.set(company, c);
  const own = `${company ? `Company: ${company}. ` : ""}Amounts are in ${label(c.base)}, this company's own currency in Tally.`;
  return c.all.length > 1 ? `${own} Entries in another currency are counted at their value in it.` : own;
}

export const label = (c: Currency) => (c.name && c.name !== c.symbol ? `${c.name} (${c.symbol})` : c.symbol);

// The world's currencies by their three-letter code.
export function worldCurrency(code: string): { name: string; symbol: string; decimals: number } | undefined {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) return undefined;
  const name = new Intl.DisplayNames(["en"], { type: "currency", fallback: "none" }).of(c);
  if (!name) return undefined;
  const format = new Intl.NumberFormat("en", { style: "currency", currency: c, currencyDisplay: "narrowSymbol" });
  return { name, symbol: format.formatToParts(1).find((p) => p.type === "currency")?.value ?? c, decimals: format.resolvedOptions().maximumFractionDigits ?? 2 };
}

export function findCurrency({ all }: Currencies, wanted: string): Currency {
  const w = low(wanted);
  const world = worldCurrency(wanted);
  const hit =
    all.filter((c) => low(c.symbol) === w || low(c.name) === w)[0] ??
    (world && all.filter((c) => low(c.name) === low(world.name) || low(c.name).split(/[^a-z]+/).includes(w))[0]);
  if (!hit) {
    throw new Error(
      `Nothing was sent to Tally: '${wanted}' isn't a currency of this company. It has ${all.map(label).join(", ")}. ` +
        `Use one of those symbols, or add the currency with create_currency.`
    );
  }
  return hit;
}

const round = (n: number, places: number) => Number(`${Math.round(Number(`${n}e${places}`))}e-${places}`) || 0;
const written = (c: Currency, figure: string) => (c.suffix ? `${figure} ${c.symbol}` : `${c.symbol} ${figure}`);

export function foreignAmount(amount: number, currency: Currency, rate: number, base: Currency, baseValue = round(amount * rate, base.decimals)): string {
  const minus = (n: number) => (n < 0 ? "-" : "");
  return (
    `${minus(amount)}${written(currency, Math.abs(amount).toFixed(currency.decimals))} @ ${written(base, String(rate))}/${currency.symbol}  = ` +
    `${minus(baseValue)}${written(base, Math.abs(baseValue).toFixed(base.decimals))}`
  );
}

// An amount still to be converted, as the voucher templates pass it on.
export const pending = (amount: number, currency: string | undefined, rate: number | undefined): number | string =>
  currency ? `${amount}@@${currency}@@${rate ?? ""}` : amount;

export async function moneyPlaces(currency: string | undefined): Promise<number> {
  const c = await companyCurrencies();
  return currency ? findCurrency(c, currency).decimals : c.base.decimals;
}

// Turns the amounts of a voucher into the currency asked for: line by line where
// a line names its own, or all of them (`whole`) on an invoice with items.
export async function inCurrency(xml: string, whole?: { currency?: string; exchangeRate?: number }): Promise<string> {
  if (whole && !whole.currency) {
    if (whole.exchangeRate !== undefined) throw new Error("Nothing was sent to Tally: exchangeRate needs a currency with it.");
    whole = undefined;
  }
  if (!whole && !xml.includes("@@")) return xml;
  const c = await companyCurrencies();
  const convert = (amount: number, wanted: string, rate: number | undefined) => {
    const currency = findCurrency(c, wanted);
    if (currency === c.base) {
      if (rate !== undefined && rate !== 1) throw new Error(`Nothing was sent to Tally: ${label(currency)} is the company's own currency, so it has no exchange rate.`);
      return String(amount);
    }
    if (!rate || !(rate > 0)) {
      throw new Error(`Nothing was sent to Tally: exchangeRate is needed, as ${c.base.symbol} for one ${currency.symbol}. Ask the user for it; don't assume one.`);
    }
    if (Math.abs(round(amount, currency.decimals) - amount) > 1e-9) {
      throw new Error(`Nothing was sent to Tally: ${amount} has more decimals than ${label(currency)} allows (${currency.decimals}).`);
    }
    return foreignAmount(amount, currency, rate, c.base);
  };
  const out = xml.replace(/<((?:VATEXP)?AMOUNT)>([^<]*)<\/\1>/g, (all, tag, text) => {
    const [amount, wanted, rate] = unescapeXml(text).split("@@");
    if (wanted !== undefined) return `<${tag}>${convert(Number(amount), wanted, rate ? Number(rate) : undefined)}</${tag}>`;
    return whole ? `<${tag}>${convert(Number(amount), whole.currency!, whole.exchangeRate)}</${tag}>` : all;
  });
  const priced = whole ? rates(out, findCurrency(c, whole.currency!), whole.exchangeRate, c.base) : out;
  return priced.replace(/(<VOUCHER [^>]*>)([^]*?)(<\/VOUCHER>)/g, (_m, open, inner, close) => open + balanced(inner, c.base) + close);
}

function rates(xml: string, currency: Currency, rate: number | undefined, base: Currency): string {
  if (currency === base || !rate) return xml;
  return xml.replace(/<RATE>(-?[\d.]+)\/([^<]*)<\/RATE>/g, (_m, price, unit) =>
    `<RATE>${written(currency, price)} = ${written(base, String(round(Number(price) * rate, 4)))}/${unit}</RATE>`
  );
}

// Each line is rounded on its own, so their values can be a cent or two apart
// from the total: the party's line takes the difference.
function balanced(inner: string, base: Currency): string {
  const nodes = childNodes(inner);
  const lines = nodes.filter((n) => /^(ALL)?(LEDGERENTRIES|INVENTORYENTRIES)\.LIST$/.test(n.tag) && childText(n.inner, "AMOUNT"));
  const off = round(lines.reduce((t, n) => t + toNumber(childText(n.inner, "AMOUNT")), 0), base.decimals);
  if (off === 0 || Math.abs(off) > lines.length * 10 ** -base.decimals + 1e-9) return inner;
  const ledgers = lines.filter((n) => n.tag.includes("LEDGER") && childText(n.inner, "AMOUNT").includes("="));
  const party = ledgers.find((n) => childText(n.inner, "ISPARTYLEDGER") === "Yes") ?? ledgers[0];
  if (!party) return inner;
  const was = childNodes(party.inner).find((n) => n.tag === "AMOUNT")!.inner;
  const value = round(toNumber(was) - off, base.decimals);
  const now = `${was.slice(0, was.lastIndexOf("=") + 1)} ${value < 0 ? "-" : ""}${written(base, Math.abs(value).toFixed(base.decimals))}`;
  return inner.replace(party.full, () => party.full.split(`>${was}<`).join(`>${now}<`));
}
