import { toNumber } from "./preserve.js";

// Tally's ready-made reports come as its screen layout: names in one list and
// figures in others, matched only by position, with debits negative. Here they
// become plain rows. Lists that don't match in length are never paired.

type Node = Record<string, any>;
const list = (v: unknown): any[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const cents = (n: number) => Math.round(n * 10000) / 10000;
const sum = (ns: number[]) => cents(ns.reduce((a, b) => a + b, 0));
const text = (v: unknown) => String(v ?? "");
const envelope = (cleaned: unknown): Node => ((cleaned as Node)?.ENVELOPE ?? {}) as Node;

function paired(names: any[], figures: any[], report: string): void {
  if (names.length !== figures.length) {
    throw new Error(`Tally's ${report} came back in a form this connector can't read safely (${names.length} names, ${figures.length} figures).`);
  }
}

const debitCredit = (amount: number) => (amount < 0 ? { debit: cents(-amount) } : { credit: cents(amount) });

export function trialBalance(cleaned: unknown) {
  const e = envelope(cleaned);
  const [names, info] = [list(e.DSPACCNAME), list(e.DSPACCINFO)];
  paired(names, info, "Trial Balance");
  const rows = names.map((n, i) => ({
    group: text(n?.DSPDISPNAME),
    debit: cents(Math.abs(Number(info[i]?.DSPCLDRAMT?.DSPCLDRAMTA ?? 0))),
    credit: cents(Math.abs(Number(info[i]?.DSPCLCRAMT?.DSPCLCRAMTA ?? 0))),
  }));
  return { rows, totalDebit: sum(rows.map((r) => r.debit)), totalCredit: sum(rows.map((r) => r.credit)) };
}

export function balanceSheet(cleaned: unknown) {
  const e = envelope(cleaned);
  const [names, amounts] = [list(e.BSNAME), list(e.BSAMT)];
  paired(names, amounts, "Balance Sheet");
  const rows = names.map((n, i) => ({ group: text(n?.DSPACCNAME?.DSPDISPNAME), amount: Number(amounts[i]?.BSMAINAMT ?? amounts[i]?.BSSUBAMT ?? 0) })).filter((r) => r.amount !== 0);
  return {
    rows: rows.map((r) => ({ group: r.group, ...debitCredit(r.amount) })),
    totalAssetsSide: sum(rows.filter((r) => r.amount < 0).map((r) => -r.amount)),
    totalLiabilitiesSide: sum(rows.filter((r) => r.amount > 0).map((r) => r.amount)),
  };
}

type Kind = "cash flow" | "funds flow" | "amounts" | "count";
// Month by month reports share one layout, but its columns mean different things.
export function monthly(cleaned: unknown, kind: Kind) {
  const e = envelope(cleaned);
  const [periods, info] = [list(e.DSPPERIOD), list(e.DSPACCINFO)];
  paired(periods, info, "monthly report");
  const rows = periods.map((p, i) => {
    const dr = Number(info[i]?.DSPDRAMT?.DSPDRAMTA ?? 0);
    const cr = Number(info[i]?.DSPCRAMT?.DSPCRAMTA ?? 0);
    const cl = Number(info[i]?.DSPCLAMT?.DSPCLAMTA ?? 0);
    const month = text(p);
    if (kind === "cash flow") return { month, inflow: cents(-dr), outflow: cents(cr), net: cents(-cl) };
    if (kind === "funds flow") return { month, openingWorkingCapital: cents(-dr), closingWorkingCapital: cents(-cr), increase: cents(-cl) };
    if (kind === "count") return { month, vouchers: Math.abs(dr), cancelled: Math.abs(cr) };
    return { month, debit: cents(-dr), credit: cents(cr), runningTotal: cents(Math.abs(cl)), side: cl < 0 ? "debit" : "credit" };
  });
  const total = (k: string) => sum(rows.map((r) => Number((r as Node)[k])));
  const totals =
    kind === "cash flow" ? { inflow: total("inflow"), outflow: total("outflow"), net: total("net") }
    : kind === "funds flow" ? { increase: total("increase") }
    : kind === "count" ? { vouchers: total("vouchers"), cancelled: total("cancelled") }
    : { debit: total("debit"), credit: total("credit") };
  return { rows, totals };
}

export function ratios(cleaned: unknown) {
  const e = envelope(cleaned);
  const [names, values] = [list(e.RATIONAME), list(e.RATIOVALUE)];
  paired(names, values, "Ratio Analysis");
  return { rows: names.map((n, i) => ({ name: /^\(/.test(text(n)) ? `${text(names[i - 1])} ${text(n)}` : text(n), value: values[i] ?? 0 })) };
}

export function receiptsAndPayments(cleaned: unknown) {
  const e = envelope(cleaned);
  const [names, amounts] = [list(e.DSPACCNAME), list(e.RPAMT)];
  paired(names, amounts, "Receipts and Payments");
  type Group = { group: string; amount: number; details: { name: string; amount: number }[] };
  const groups: Group[] = [];
  names.forEach((n, i) => {
    const name = text(n?.DSPDISPNAME);
    const { RPMAINAMT: main, RPSUBAMT: part } = amounts[i] ?? {};
    if (main !== null && main !== undefined) groups.push({ group: name, amount: Number(main), details: [] });
    else if (part !== null && part !== undefined && groups.length) groups[groups.length - 1].details.push({ name, amount: Number(part) });
    else groups.push({ group: name, amount: 0, details: [] });
  });
  const find = (name: string) => cents(groups.find((g) => g.group === name)?.amount ?? 0);
  const flows = groups.filter((g) => !/^(Opening|Closing) Balance$/.test(g.group) && g.amount !== 0);
  const side = (sign: number) =>
    flows.filter((g) => g.amount * sign > 0).map((g) => ({ group: g.group, amount: cents(g.amount * sign), details: g.details.map((d) => ({ name: d.name, amount: cents(d.amount * sign) })) }));
  const [receipts, payments] = [side(-1), side(1)];
  return {
    openingBalance: cents(-find("Opening Balance")) || 0,
    receipts, totalReceipts: sum(receipts.map((r) => r.amount)),
    payments, totalPayments: sum(payments.map((p) => p.amount)),
    closingBalance: find("Closing Balance"),
  };
}

// A bill in another currency counts at its value in the books; without one it is
// shown as Tally wrote it and left out of the total.
const amountOf = (value: unknown, sign: number): { amount?: number; amountInTally?: string } => {
  const written = text(value ?? 0);
  const n = toNumber(written);
  return Number.isNaN(n) ? { amountInTally: written } : { amount: cents(n * sign) };
};

export function bills(cleaned: unknown, side: "receivable" | "payable") {
  const e = envelope(cleaned);
  const [fixed, closing, due, overdue] = [list(e.BILLFIXED), list(e.BILLCL), list(e.BILLDUE), list(e.BILLOVERDUE)];
  paired(fixed, closing, "bills report");
  const sign = side === "receivable" ? -1 : 1;
  const rows = fixed.map((b, i) => ({
    party: text(b?.BILLPARTY), bill: text(b?.BILLREF), date: text(b?.BILLDATE), ...amountOf(closing[i], sign),
    ...(due.length === fixed.length ? { due: text(due[i]) } : {}), ...(overdue.length === fixed.length ? { overdueDays: Number(overdue[i] ?? 0) } : {}),
  }));
  const unread = rows.filter((r) => r.amount === undefined).length;
  return {
    rows, total: sum(rows.map((r) => r.amount ?? 0)), ...(unread ? { notInTotal: `${unread} bills in another currency that Tally gave no value for: see amountInTally` } : {}),
    note:
      side === "receivable"
        ? "Tally lists only what customers were billed and haven't settled bill by bill. Receipts entered under a reference of their own are in Bills Payable, so this total can be far above what customers owe. For that, use get_bill_ageing."
        : "Tally lists only open credit bills, including customers' receipts entered under a reference of their own, so this total can be far above what is owed to suppliers. For that, use get_bill_ageing.",
  };
}

// One row per line, without the fields that are empty.
export function asText(value: unknown): string {
  const filled = (v: any): any =>
    Array.isArray(v) ? v.map(filled)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== undefined && x !== "").map(([k, x]) => [k, filled(x)]))
    : v;
  const top = filled(value) as Node;
  const parts = Object.entries(top).map(([k, v]) =>
    Array.isArray(v) && v.some((x) => x && typeof x === "object") ? `${JSON.stringify(k)}: [\n${v.map((x) => JSON.stringify(x)).join(",\n")}\n]` : `${JSON.stringify(k)}: ${JSON.stringify(v)}`
  );
  return `{${parts.join(",\n")}}`;
}
