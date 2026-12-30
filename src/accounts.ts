import { withGuid } from "./context.js";
import { childText, linesWithBills } from "./preserve.js";
import { billAgeing, iso, ledgers, vouchers, Voucher } from "./analysis.js";
import { companyCurrencies } from "./currency.js";
import { lostFields } from "./kept.js";
import { render } from "./templates.js";

// Work an accountant does with the entries: matching a bank statement, settling
// bills, a party's statement of account, and profit by month or cost centre.

const low = (s: string) => s.trim().toLowerCase();
const cents = (n: number) => Math.round(n * 10000) / 10000 || 0;
const add = (ns: number[]) => cents(ns.reduce((a, b) => a + b, 0));
const day = (d: string) => `${d.slice(6)}-${d.slice(4, 6)}-${d.slice(0, 4)}`;
const at = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6))) / 86_400_000;
const shift = (d: string, days: number) => new Date((at(d) + days) * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
const label = (v: Voucher) => ({ date: iso(v.date), type: v.type, number: v.number, party: v.party });

// ---- Bank statement --------------------------------------------------------

export type StatementLine = { date: string; amount: number; reference?: string; description?: string };
type Entry = { v: Voucher; amount: number; cheque: string; bankDate: string; several: boolean };

const codes = (s: string) => (s.match(/[a-z0-9]*\d[a-z0-9]*/gi) ?? []).map((c) => low(c).replace(/^0+/, "")).filter((c) => c.length >= 3);

export function pairUp(lines: StatementLine[], entries: Entry[], daysApart: number) {
  const same = (l: StatementLine, e: Entry) => Math.abs(l.amount - e.amount) < 0.005;
  const near = (l: StatementLine, e: Entry) => Math.abs(at(l.date) - at(e.v.date)) <= daysApart;
  const free = new Set(entries);
  const left = new Set(lines);
  const already: [StatementLine, Entry][] = [];
  const sure: [StatementLine, Entry, string][] = [];
  for (const l of lines) {
    const e = [...free].find((x) => x.bankDate === l.date && same(l, x));
    if (!e) continue;
    already.push([l, e]);
    left.delete(l);
    free.delete(e);
  }
  const open = () => [...free].filter((e) => !e.bankDate && !e.several);
  // The cheque or transfer number is on the statement line, and the amount agrees.
  for (const l of [...left]) {
    const on = codes(`${l.reference ?? ""} ${l.description ?? ""}`);
    const hits = open().filter((e) => same(l, e) && e.cheque && codes(e.cheque).some((c) => on.includes(c)));
    if (hits.length !== 1) continue;
    sure.push([l, hits[0], "same amount and number"]);
    left.delete(l);
    free.delete(hits[0]);
  }
  // Otherwise only when there is exactly one candidate on both sides.
  const otherCheque = (l: StatementLine, e: Entry) => {
    const said = `${l.reference ?? ""} ${l.description ?? ""}`;
    const plain = (l.reference ?? "").trim();
    if (!/^\d{3,9}$/.test(plain) && !/\b(chq|cheque|check|clg|clearing)\b/i.test(said)) return false;
    const [on, own] = [codes(said).filter((c) => /^\d+$/.test(c)), codes(e.cheque).filter((c) => /^\d+$/.test(c))];
    return on.length > 0 && own.length > 0 && !own.some((c) => on.includes(c));
  };
  for (const l of [...left]) {
    const hits = open().filter((e) => same(l, e) && near(l, e));
    // Another cheque number on it means it is most likely another cheque.
    if (hits.length !== 1 || otherCheque(l, hits[0])) continue;
    if ([...left].filter((x) => same(x, hits[0]) && near(x, hits[0])).length !== 1) continue;
    sure.push([l, hits[0], "same amount, close in date, no other candidate"]);
    left.delete(l);
    free.delete(hits[0]);
  }
  // An older entry of the same amount may be a cheque presented late: for the user to say.
  const unsure = [...left]
    .map((l) => {
      const all = open().filter((e) => same(l, e));
      const close = all.filter((e) => near(l, e));
      return { l, hits: close.length ? close : all.filter((e) => e.v.date <= l.date) };
    })
    .filter((u) => u.hits.length > 0);
  unsure.forEach((u) => left.delete(u.l));
  return { already, sure, unsure, onlyInBank: [...left], open: open().filter((e) => !unsure.some((u) => u.hits.includes(e))), several: [...free].filter((e) => !e.bankDate && e.several) };
}

export async function matchStatement(
  a: { bankLedger: string; lines: StatementLine[]; daysApart?: number; apply?: boolean; yearFrom: string },
  setDates: (entries: { voucherType: string; voucherNumber: string; date: string; bankDate: string; guid: string }[]) => Promise<{ saved: number; problems: string[] }>
) {
  if (a.lines.length === 0) throw new Error("Nothing was done: the statement has no lines.");
  const days = a.lines.map((l) => l.date).sort();
  const apart = Math.max(0, Math.min(a.daysApart ?? 10, 90));
  // Cheques can be presented up to six months after their date.
  const from = shift(days[0], -183);
  const to = shift(days[days.length - 1], apart);
  const ledger = (await ledgers(a.yearFrom, to)).find((l) => low(l.name) === low(a.bankLedger));
  if (!ledger) throw new Error(`Nothing was done: ledger '${a.bankLedger}' was not found in Tally — check the exact name.`);
  if (!/bank/i.test(ledger.group)) throw new Error(`Nothing was done: '${ledger.name}' isn't a bank account in Tally.`);
  const { base, all } = await companyCurrencies();
  const foreign = all.some((c) => c.symbol === ledger.currency && c.symbol !== base.symbol);
  const entries: Entry[] = (await vouchers(from, to, true)).flatMap((v) =>
    v.entries.filter((e) => low(e.ledger) === low(ledger.name)).map((e) => ({
      v, amount: cents(-(foreign ? e.foreign ?? 0 : e.amount)), cheque: e.cheques.map((c) => c.number).join(" "), bankDate: e.cheques[0]?.bankDate ?? "", several: e.cheques.length > 1,
    }))
  );
  const r = pairUp(a.lines, entries, apart);
  const line = (l: StatementLine) => ({ date: iso(l.date), amount: l.amount, reference: l.reference, description: l.description });
  const entry = (e: Entry) => ({ ...label(e.v), amount: e.amount, cheque: e.cheque, narration: e.v.narration.slice(0, 80), guid: e.v.guid });
  let saved: { saved: number; problems: string[] } | undefined;
  if (a.apply && r.sure.length) {
    saved = { saved: 0, problems: [] };
    for (let i = 0; i < r.sure.length; i += 100) {
      const part = await setDates(r.sure.slice(i, i + 100).map(([l, e]) => ({ voucherType: e.v.type, voucherNumber: e.v.number, date: day(e.v.date), bankDate: day(l.date), guid: e.v.guid })));
      saved.saved += part.saved;
      saved.problems.push(...part.problems);
    }
  }
  return {
    bank: ledger.name, entriesLookedAt: { from: iso(from), to: iso(to) }, statement: { from: iso(days[0]), to: iso(days[days.length - 1]), lines: a.lines.length, in: add(a.lines.filter((l) => l.amount > 0).map((l) => l.amount)), out: add(a.lines.filter((l) => l.amount < 0).map((l) => -l.amount)) },
    alreadyReconciled: r.already.length, matched: r.sure.length, notSure: r.unsure.length, onlyOnStatement: r.onlyInBank.length, onlyInTally: r.open.length,
    ...(saved ? { bankDatesSet: saved.saved, problems: saved.problems } : {}),
    matchedLines: r.sure.map(([l, e, why]) => ({ bankDate: iso(l.date), amount: l.amount, on: l.reference || l.description, voucher: `${e.v.type} ${e.v.number} of ${iso(e.v.date)}`, party: e.v.party, why })),
    notSureLines: r.unsure.map((u) => ({ ...line(u.l), couldBe: u.hits.map((e) => `${e.v.type} ${e.v.number} of ${iso(e.v.date)} (${e.v.party})`).join("; ") })),
    onlyOnStatementLines: r.onlyInBank.map(line),
    onlyInTallyEntries: r.open.map(entry),
    ...(r.several.length ? { severalChequesOnOneLine: r.several.map(entry) } : {}),
    note: a.apply
      ? "Bank dates were set for the matched lines only. Lines only on the statement are not in Tally yet: ask the user before posting any."
      : "Nothing was changed. Show the user the matches; after they agree, call again with apply: true to set the bank dates of the matched lines. Lines only on the statement are not in Tally yet.",
  };
}

// ---- Settling bills --------------------------------------------------------

export type Settlement = { voucherType: string; voucherNumber: string; date: string; guid?: string; bills: { name: string; amount: number }[] };

export async function settleBills(
  a: { party: string; from: string; to: string; settle?: Settlement[]; apply?: boolean; yearFrom: string; lastEntry: string },
  read: (type: string, number: string, date: string) => Promise<string>,
  save: (xml: string) => Promise<string>
) {
  const ledger = (await ledgers(a.yearFrom, a.to)).find((l) => low(l.name) === low(a.party));
  if (!ledger) throw new Error(`Nothing was changed: ledger '${a.party}' was not found in Tally — check the exact name.`);
  if (!ledger.billWise) throw new Error(`Nothing was changed: '${ledger.name}' doesn't keep bills in Tally.`);
  const side = ledger.group === "Sundry Creditors" ? "payable" : "receivable";
  const last = a.lastEntry > a.to ? a.lastEntry : a.to;
  const sign = side === "receivable" ? -1 : 1;
  const open = (await billAgeing({ side, asOf: last, yearFrom: a.yearFrom, lastEntry: a.lastEntry, party: ledger.name, buckets: [30, 60, 90], from: "bill date" })).bills.filter((b) => b.amount > 0.005);
  const loose = (await vouchers(a.from, a.to)).flatMap((v) =>
    v.entries.filter((e) => low(e.ledger) === low(ledger.name)).map((e) => ({ v, amount: cents(add(e.bills.filter((b) => b.type === "On Account").map((b) => b.amount)) * -sign) })).filter((x) => x.amount > 0.005)
  );
  if (!a.settle?.length) {
    const taken = new Set<string>();
    return {
      party: ledger.name, onAccount: loose.map(({ v, amount }) => {
        const exact = open.filter((b) => Math.abs(b.amount - amount) < 0.005 && b.billDate <= iso(v.date) && !taken.has(b.bill));
        const onlyOne = exact.length === 1 && loose.filter((x) => Math.abs(x.amount - amount) < 0.005).length === 1;
        if (onlyOne) taken.add(exact[0].bill);
        return { ...label(v), onAccount: amount, narration: v.narration.slice(0, 100), guid: v.guid, sameAmountAsBill: onlyOne ? exact[0].bill : undefined };
      }),
      openBills: open.map((b) => ({ bill: b.bill, date: b.billDate, open: b.amount, ageDays: b.ageDays })),
      note: "Nothing was changed. sameAmountAsBill is only a hint. Ask the user which bills each entry settles, then call again with settle, and with apply: true once they have agreed.",
    };
  }
  const rest = new Map(open.map((b) => [low(b.bill), b.amount]));
  const rows: Record<string, unknown>[] = [];
  const problems: string[] = [];
  let changed = 0;
  for (const s of a.settle) {
    const what = `${s.voucherType} ${s.voucherNumber} of ${s.date}`;
    const x = loose.filter(({ v }) => (s.guid ? v.guid === s.guid : low(v.type) === low(s.voucherType) && low(v.number) === low(s.voucherNumber) && day(v.date) === s.date));
    try {
      if (x.length !== 1) throw new Error(x.length ? "more than one voucher fits: pass its guid" : `has nothing On Account for '${ledger.name}' in this period`);
      const sum = add(s.bills.map((b) => b.amount));
      if (s.bills.length === 0 || s.bills.some((b) => !(b.amount > 0))) throw new Error("give each bill with an amount above zero");
      if (sum > x[0].amount + 0.005) throw new Error(`the bills add up to ${sum}, but only ${x[0].amount} is On Account`);
      for (const b of s.bills) {
        const left = rest.get(low(b.name));
        if (left === undefined) throw new Error(`'${b.name}' isn't an open bill of '${ledger.name}'`);
        if (b.amount > left + 0.005) throw new Error(`bill '${b.name}' has only ${left} open`);
      }
      const { v } = x[0];
      const row = { ...label(v), settles: s.bills.map((b) => `${b.name} ${b.amount}`).join("; "), stillOnAccount: cents(x[0].amount - sum) };
      if (a.apply) {
        await withGuid(v.guid, async () => {
          const before = await read(v.type, v.number, day(v.date));
          const lines = linesWithBills(before, ledger.name, s.bills, (await companyCurrencies()).base.decimals);
          const answer = await save(render("alter-voucher-lines.xml.njk", { voucherType: v.type, id: String(parseInt(v.guid.split("-").pop()!, 16)), tallyDate: v.date, lines }));
          if (!/^Success/.test(answer)) throw new Error(answer.slice(0, 250));
          const after = await read(v.type, v.number, day(v.date));
          const noBills = (xml: string) => xml.replace(/<BILLALLOCATIONS\.LIST[^>]*>[^]*?<\/BILLALLOCATIONS\.LIST>/g, "");
          const lost = lostFields(noBills(before), noBills(after), /^$/);
          for (const b of s.bills) if (!childNodesNamed(after, b.name)) lost.push(`bill ${b.name}`);
          if (lost.length) throw new Error(`saved, but not as expected: ${lost.slice(0, 6).join("; ")}. undo_changes can take it back`);
        });
        changed++;
      }
      for (const b of s.bills) rest.set(low(b.name), cents(rest.get(low(b.name))! - b.amount));
      rows.push(row);
    } catch (err) {
      problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return {
    party: ledger.name, applied: !!a.apply, ...(a.apply ? { changed } : { toChange: rows.length }), problems, rows,
    note: a.apply ? "Everything else on each voucher was compared with what it was before. undo_changes can take it back." : "Nothing was changed yet. After the user agrees, call again with the same settle and apply: true.",
  };
}

function childNodesNamed(voucher: string, bill: string): boolean {
  return [...voucher.matchAll(/<BILLALLOCATIONS\.LIST[^>]*>([^]*?)<\/BILLALLOCATIONS\.LIST>/g)].some((m) => low(childText(m[1], "NAME")) === low(bill) && childText(m[1], "BILLTYPE") === "Agst Ref");
}

// ---- Statement of account --------------------------------------------------

export async function statementOfAccount(a: { party: string; from: string; to: string; yearFrom: string; lastEntry: string }) {
  const l = (await ledgers(a.from, a.to)).find((x) => low(x.name) === low(a.party));
  if (!l) throw new Error(`Ledger '${a.party}' was not found in Tally — check the exact name with get_ledgers.`);
  let balance = l.opening;
  const words = (n: number) => `${Math.abs(cents(n)).toFixed(2)} ${n < -0.004 ? "Dr" : n > 0.004 ? "Cr" : ""}`.trim();
  const rows = (await vouchers(a.from, a.to))
    .map((v) => ({ v, amount: add(v.entries.filter((e) => low(e.ledger) === low(l.name)).map((e) => e.amount)), bills: v.entries.filter((e) => low(e.ledger) === low(l.name)).flatMap((e) => e.bills.map((b) => b.name)).filter(Boolean) }))
    .filter((x) => x.amount !== 0)
    .sort((p, q) => p.v.date.localeCompare(q.v.date))
    .map(({ v, amount, bills }) => {
      balance = cents(balance + amount);
      return { date: iso(v.date), type: v.type, number: v.number, reference: v.reference, bills: [...new Set(bills)].join(", "), narration: v.narration, debit: amount < 0 ? cents(-amount) : undefined, credit: amount > 0 ? amount : undefined, balance: words(balance) };
    });
  const kind = l.group === "Sundry Debtors" ? "receivable" : l.group === "Sundry Creditors" ? "payable" : undefined;
  const age = kind && l.billWise ? await billAgeing({ side: kind, asOf: a.to, yearFrom: a.yearFrom, lastEntry: a.lastEntry, party: l.name, buckets: [30, 60, 90], from: "bill date" }) : undefined;
  return {
    party: l.name, taxNumber: l.trn, period: { from: iso(a.from), to: iso(a.to) }, openingBalance: words(l.opening), rows,
    totalDebit: add(rows.map((r) => r.debit ?? 0)), totalCredit: add(rows.map((r) => r.credit ?? 0)), closingBalance: words(balance),
    ...(Math.abs(balance - l.closing) > 0.01 ? { check: `Tally's own closing balance is ${words(l.closing)}` } : {}),
    ...(age ? { ageing: age.total, openBills: age.bills.map((b) => ({ bill: b.bill, date: b.billDate, amount: b.amount, inItsCurrency: (b as { inItsCurrency?: string }).inItsCurrency, ageDays: b.ageDays })) } : {}),
  };
}

// ---- Profit by month or cost centre ----------------------------------------

export async function profitBreakdown(a: { from: string; to: string; by: "month" | "cost centre"; ledgerDetail?: boolean }) {
  const all = await ledgers(a.from, a.to);
  const byName = new Map(all.filter((l) => l.revenue).map((l) => [low(l.name), l]));
  const table = new Map<string, Map<string, number>>();
  const columns = new Set<string>();
  const NONE = "no cost centre";
  const put = (row: string, column: string, amount: number) => {
    columns.add(column);
    const r = table.get(row) ?? new Map<string, number>();
    r.set(column, cents((r.get(column) ?? 0) + amount));
    table.set(row, r);
  };
  for (const v of await vouchers(a.from, a.to)) {
    for (const e of v.entries) {
      const l = byName.get(low(e.ledger));
      if (!l) continue;
      const row = a.ledgerDetail ? `${l.group} / ${l.name}` : l.group;
      if (a.by === "month") put(row, `${v.date.slice(0, 4)}-${v.date.slice(4, 6)}`, e.amount);
      else {
        const given = add(e.centres.map((c) => c.amount));
        for (const c of e.centres) put(row, c.name, c.amount);
        if (Math.abs(e.amount - given) > 0.004) put(row, NONE, cents(e.amount - given));
      }
    }
  }
  const order = [...columns].sort((x, y) => (x === NONE ? 1 : y === NONE ? -1 : x.localeCompare(y)));
  const rows = [...table].sort(([x], [y]) => x.localeCompare(y)).map(([name, cells]) => ({ name, ...Object.fromEntries(order.map((c) => [c, cells.get(c) ?? 0])), total: add([...cells.values()]) }));
  const total = (c: string) => add([...table.values()].map((r) => r.get(c) ?? 0));
  const net = add(order.map(total));
  const moved = add([...byName.values()].map((l) => l.closing - l.opening));
  const stock = all.filter((l) => l.group === "Stock-in-Hand");
  return {
    period: { from: iso(a.from), to: iso(a.to) }, by: a.by, rows, profit: { ...Object.fromEntries(order.map((c) => [c, total(c)])), total: net },
    ...(Math.abs(net - moved) > 0.05 && a.from.slice(4) !== "" ? { ledgersMoved: moved } : {}),
    ...(stock.length ? { changeInStock: add(stock.map((l) => l.opening - l.closing)) } : {}),
    note: "Income is positive and expenses negative. The change in stock is not in these figures; get_profit_and_loss has it.",
  };
}

