import { tallyRequestText } from "./tally.js";
import { withGuid } from "./context.js";
import { childNodes, childText, linesWithLedger } from "./preserve.js";
import { nameIs, objectQuery, objectsIn, textOf } from "./reads.js";
import { iso, vouchers, Voucher } from "./analysis.js";
import { lostFields } from "./kept.js";
import { render } from "./templates.js";

// Finding vouchers by anything on them, and making the same change to many.

const low = (s: string) => s.trim().toLowerCase();
const cents = (n: number) => Math.round(n * 10000) / 10000;
const day = (d: string) => `${d.slice(6)}-${d.slice(4, 6)}-${d.slice(0, 4)}`;

export type Find = {
  text?: string; amount?: number; minAmount?: number; maxAmount?: number; ledger?: string; party?: string;
  voucherType?: string; number?: string; guids?: string[];
};

const everything = (v: Voucher) =>
  [v.number, v.narration, v.reference, v.party, ...v.entries.flatMap((e) => [e.ledger, ...e.bills.map((b) => b.name), ...e.cheques.flatMap((c) => [c.number, c.payee])])].map(low);

export function matches(v: Voucher, f: Find): boolean {
  const amounts = v.entries.map((e) => Math.abs(e.amount));
  const total = v.entries.reduce((t, e) => t + (e.amount > 0 ? e.amount : 0), 0);
  const all = [...amounts, total];
  return (
    (!f.guids || f.guids.includes(v.guid)) &&
    (!f.voucherType || low(v.type) === low(f.voucherType)) &&
    (!f.number || low(v.number) === low(f.number)) &&
    (!f.party || low(v.party).includes(low(f.party))) &&
    (!f.ledger || v.entries.some((e) => low(e.ledger).includes(low(f.ledger!)))) &&
    (f.amount === undefined || all.some((a) => Math.abs(a - Math.abs(f.amount!)) < 0.005)) &&
    (f.minAmount === undefined || total >= f.minAmount - 0.005) &&
    (f.maxAmount === undefined || total <= f.maxAmount + 0.005) &&
    // Every word has to be somewhere on the voucher, in any order.
    (!f.text || low(f.text).split(/\s+/).every((word) => everything(v).some((t) => t.includes(word))))
  );
}

const shown = (v: Voucher) => ({
  date: iso(v.date), type: v.type, number: v.number, party: v.party,
  amount: cents(v.entries.reduce((t, e) => t + (e.amount > 0 ? e.amount : 0), 0)),
  ledgers: v.entries.map((e) => `${e.ledger} ${e.amount < 0 ? "Dr" : "Cr"} ${cents(Math.abs(e.amount))}`).join("; "),
  reference: v.reference,
  bills: [...new Set(v.entries.flatMap((e) => e.bills.map((b) => b.name)).filter(Boolean))].join(", "),
  cheques: [...new Set(v.entries.flatMap((e) => e.cheques.map((c) => c.number)).filter(Boolean))].join(", "),
  narration: v.narration, guid: v.guid,
});

export async function searchVouchers(f: Find & { from: string; to: string; limit?: number }) {
  if (!["text", "amount", "minAmount", "maxAmount", "ledger", "party", "voucherType", "number"].some((k) => (f as Record<string, unknown>)[k] !== undefined)) {
    throw new Error("Say what to look for: text, amount, ledger, party, voucherType or number.");
  }
  const found = (await vouchers(f.from, f.to, true, true)).filter((v) => matches(v, f));
  const limit = Math.max(1, Math.min(f.limit ?? 50, 500));
  return {
    period: { from: iso(f.from), to: iso(f.to) }, found: found.length,
    totalAmount: cents(found.reduce((t, v) => t + v.entries.reduce((s, e) => s + (e.amount > 0 ? e.amount : 0), 0), 0)),
    rows: found.slice(0, limit).map(shown),
    ...(found.length > limit ? { note: `Only the first ${limit} are shown. Narrow the search, or raise limit.` } : {}),
  };
}

export type Change = {
  ledgerFrom?: string; ledgerTo?: string; narration?: string; narrationFind?: string; narrationReplace?: string; narrationAdd?: string; reference?: string;
};

// Text that already holds the replacement isn't changed again, so a large edit can
// be done in several calls.
export function replaced(text: string, find: string, to: string): string {
  const change = (s: string) => s.split(find).join(to);
  return to.includes(find) ? text.split(to).map(change).join(to) : change(text);
}

async function ledgerFacts(name: string) {
  const [l] = objectsIn(await tallyRequestText(objectQuery({ type: "Ledger", fetch: "Name,IsBillWiseOn,IsCostCentresOn", compute: [{ name: "PcTop", formula: "$_PrimaryGroup" }], filter: nameIs(name) })));
  if (!l) throw new Error(`Nothing was changed: ledger '${name}' was not found in Tally — check the exact name.`);
  return { name: l.name, billWise: textOf(l.nodes, "ISBILLWISEON") === "Yes", centres: textOf(l.nodes, "ISCOSTCENTRESON") === "Yes", bank: /bank/i.test(textOf(l.nodes, "PCTOP")) };
}

export async function editVouchers(
  a: { find: Find; change: Change; from: string; to: string; apply?: boolean; limit?: number },
  read: (type: string, number: string, date: string) => Promise<string>,
  save: (xml: string) => Promise<string>
) {
  const c = a.change;
  if (!!c.ledgerFrom !== !!c.ledgerTo) throw new Error("Nothing was changed: ledgerFrom and ledgerTo go together.");
  if (!!c.narrationFind !== (c.narrationReplace !== undefined)) throw new Error("Nothing was changed: narrationFind and narrationReplace go together.");
  if ([c.narration !== undefined, !!c.narrationFind, !!c.narrationAdd].filter(Boolean).length > 1) throw new Error("Nothing was changed: change the narration in one way at a time.");
  if (!c.ledgerFrom && c.narration === undefined && !c.narrationFind && !c.narrationAdd && c.reference === undefined) throw new Error("Nothing was changed: say what to change.");
  if (!Object.values(a.find).some((v) => v !== undefined)) throw new Error("Nothing was changed: say which vouchers, e.g. by ledger, text or guids.");
  const from = c.ledgerFrom ? await ledgerFacts(c.ledgerFrom) : undefined;
  const to = c.ledgerTo ? await ledgerFacts(c.ledgerTo) : undefined;
  if (from && to && low(from.name) === low(to.name)) throw new Error("Nothing was changed: ledgerFrom and ledgerTo are the same ledger.");

  const found = (await vouchers(a.from, a.to, true, true)).filter((v) => matches(v, a.find) && (!from || v.entries.some((e) => low(e.ledger) === low(from.name))));
  const limit = Math.max(1, Math.min(a.limit ?? 50, 200));
  const rows: Record<string, unknown>[] = [];
  const problems: string[] = [];
  let changed = 0;
  let waiting = 0;
  for (const v of found) {
    if (rows.length >= limit) {
      waiting++;
      continue;
    }
    const what = `${v.type} ${v.number} of ${day(v.date)}`;
    const narration =
      c.narration !== undefined ? c.narration
      : c.narrationFind ? replaced(v.narration, c.narrationFind, c.narrationReplace!)
      : c.narrationAdd ? (v.narration.endsWith(c.narrationAdd.trim()) ? v.narration : `${v.narration} ${c.narrationAdd}`.trim())
      : v.narration;
    const reference = c.reference ?? v.reference;
    if (!from && narration === v.narration && reference === v.reference) continue;
    await withGuid(v.guid, async () => {
      try {
        const before = await read(v.type, v.number, day(v.date));
        const isParty = !!from && low(childText(before, "PARTYLEDGERNAME")) === low(from.name);
        const isInvoice = childText(before, "ISINVOICE") === "Yes";
        if (from && to) {
          const own = v.entries.filter((e) => low(e.ledger) === low(from.name));
          if (isParty && isInvoice) throw new Error(`'${from.name}' is the customer or supplier of this invoice, with their address and tax number on it: change it with the invoice's own update tool`);
          if (own.some((e) => e.cheques.length) && !to.bank) throw new Error(`the line has cheque or bank details, and '${to.name}' isn't a bank account`);
          if (own.some((e) => e.bills.some((b) => b.name)) && !to.billWise) throw new Error(`the line is against a bill, and '${to.name}' doesn't keep bills`);
          if (childNodes(before).some((n) => n.inner.includes("COSTCENTREALLOCATIONS")) && own.some((e) => e.centres.length) && !to.centres) throw new Error(`the line has a cost centre, and '${to.name}' has cost centres off (set_cost_centres_on)`);
        }
        const row = {
          date: iso(v.date), type: v.type, number: v.number, party: v.party, amount: shown(v).amount,
          ...(from && to ? { ledger: `${from.name} -> ${to.name}` } : {}),
          ...(narration !== v.narration ? { narrationNow: v.narration, narrationNew: narration } : {}),
          ...(reference !== v.reference ? { referenceNow: v.reference, referenceNew: reference } : {}),
        };
        if (!a.apply) {
          rows.push(row);
          return;
        }
        const lines = linesWithLedger(before, from?.name, to?.name);
        const answer = await save(
          render("alter-voucher-lines.xml.njk", {
            voucherType: v.type, id: String(parseInt(v.guid.split("-").pop()!, 16)), tallyDate: v.date, lines,
            narration: narration !== v.narration ? narration : undefined, reference: reference !== v.reference ? reference : undefined,
            partyLedger: isParty ? to!.name : undefined,
          })
        );
        if (!/^Success/.test(answer)) throw new Error(answer.slice(0, 250));
        const after = await read(v.type, v.number, day(v.date));
        const expected = /^(NARRATION|REFERENCE|LEDGERNAME|PARTYLEDGERNAME)$/;
        const lost = lostFields(before, after, expected);
        const names = (xml: string) => [...xml.matchAll(/<LEDGERNAME[^>]*>([^<]*)</g)].map((m) => low(m[1].replace(/&amp;/g, "&")));
        if (from && names(after).includes(low(from.name))) lost.push(`ledger still '${from.name}' on a line`);
        if (childText(after, "NARRATION") !== narration.trim()) lost.push("narration not as asked");
        if (lost.length) throw new Error(`saved, but not as expected: ${lost.slice(0, 6).join("; ")}. undo_changes can take it back`);
        rows.push(row);
        changed++;
      } catch (err) {
        problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    if (a.apply && problems.length >= 3) break;
  }
  return {
    applied: !!a.apply, vouchersFound: found.length, ...(a.apply ? { changed } : { toChange: rows.length }), stillWaiting: waiting, problems, rows,
    note: a.apply
      ? `Every other field of each changed voucher was compared with what it was before. undo_changes can take any of it back.${waiting ? " Call again for the ones still waiting." : ""}`
      : "Nothing was changed yet. Show the user this list; after they agree, call again with apply: true.",
  };
}
