import { tallyRequest, tallyRequestText } from "./tally.js";
import { requestCompany, withGuid } from "./context.js";
import { childText, linesWithCostCentre, Allocation } from "./preserve.js";
import { objectQuery, objectsIn, textOf } from "./reads.js";
import { iso, vouchers } from "./analysis.js";
import { lostFields } from "./kept.js";
import { render } from "./templates.js";

// Cost centres in bulk: switching them on for many ledgers, and putting vouchers
// that are already there under one. Everything else on a voucher stays, and is
// compared field by field afterwards.

const low = (s: string) => s.trim().toLowerCase();

type LedgerRow = { name: string; parent: string; on: boolean };

async function allLedgers(): Promise<LedgerRow[]> {
  const text = await tallyRequestText(objectQuery({ type: "Ledger", fetch: "Name,Parent,IsCostCentresOn" }));
  return objectsIn(text).map(({ name, nodes }) => ({ name, parent: textOf(nodes, "PARENT"), on: textOf(nodes, "ISCOSTCENTRESON") === "Yes" }));
}

// A group stands for every ledger under it, however deep.
async function pick(ledgers: LedgerRow[], names: string[] = [], groups: string[] = []): Promise<LedgerRow[]> {
  const missing = names.filter((n) => !ledgers.some((l) => low(l.name) === low(n)));
  const wanted = new Set(groups.map(low));
  if (groups.length) {
    const all = objectsIn(await tallyRequestText(objectQuery({ type: "Group", fetch: "Name,Parent" }))).map(({ name, nodes }) => ({ name, parent: textOf(nodes, "PARENT") }));
    missing.push(...groups.filter((g) => !all.some((a) => low(a.name) === low(g))));
    for (let grew = true; grew; ) {
      grew = false;
      for (const g of all) if (wanted.has(low(g.parent)) && !wanted.has(low(g.name))) grew = !!wanted.add(low(g.name));
    }
  }
  if (missing.length) throw new Error(`Nothing was changed: ${missing.map((m) => `'${m}'`).join(", ")} was not found in Tally — check the exact name.`);
  const own = new Set(names.map(low));
  return ledgers.filter((l) => own.has(low(l.name)) || wanted.has(low(l.parent)));
}

async function companyHasCostCentres(): Promise<boolean | undefined> {
  const all = objectsIn(await tallyRequestText(objectQuery({ type: "Company", fetch: "Name,IsCostCentresOn" })));
  const mine = all.find((c) => low(c.name) === low(requestCompany() ?? ""));
  const value = mine ? textOf(mine.nodes, "ISCOSTCENTRESON") : "";
  return value ? value === "Yes" : undefined;
}

const HOW_TO_TURN_ON = "In Tally: F11 (Company Features) > Accounting > Enable Cost Centres > Yes, then accept the screen.";

export async function setCostCentresOn(a: { ledgers?: string[]; groups?: string[]; on?: boolean }) {
  const on = a.on ?? true;
  if (!a.ledgers?.length && !a.groups?.length) throw new Error("Nothing was changed: say which ledgers or groups.");
  const chosen = await pick(await allLedgers(), a.ledgers, a.groups);
  const change = chosen.filter((l) => l.on !== on);
  let company = await companyHasCostCentres();
  let companyNote: string | undefined;
  if (on && company === false) {
    await tallyRequest(render("set-cost-centres-on.xml.njk", { tag: "COMPANY", names: [requestCompany()], on: true }));
    company = await companyHasCostCentres();
    companyNote = company ? "Cost centres were off for the whole company and are now on." : `Cost centres are off for the whole company, and Tally didn't let them be turned on from here. ${HOW_TO_TURN_ON}`;
    if (!company) throw new Error(`Nothing was changed. ${companyNote}`);
  }
  for (let i = 0; i < change.length; i += 50) {
    await tallyRequest(render("set-cost-centres-on.xml.njk", { tag: "LEDGER", names: change.slice(i, i + 50).map((l) => l.name), on }));
  }
  const now = new Map((change.length ? await allLedgers() : []).map((l) => [low(l.name), l.on]));
  const failed = change.filter((l) => now.get(low(l.name)) !== on).map((l) => l.name);
  return {
    costCentres: on ? "on" : "off", company: companyNote, changed: change.length - failed.length, alreadySo: chosen.length - change.length,
    changedLedgers: change.filter((l) => !failed.includes(l.name)).map((l) => l.name), notChanged: failed,
    note: failed.length ? `Tally didn't accept the change for the ledgers in notChanged. If that is all of them, cost centres may be off for the company. ${HOW_TO_TURN_ON}` : undefined,
  };
}

export type Assignment = { costCentre: string; ledgers?: string[]; groups?: string[] };

export async function assignCostCentres(
  a: { assignments: Assignment[]; from: string; to: string; voucherTypes?: string[]; replaceExisting?: boolean; voucherBox?: boolean; apply?: boolean; limit?: number },
  read: (type: string, number: string, date: string) => Promise<string>,
  save: (xml: string) => Promise<string>
) {
  const ledgers = await allLedgers();
  const centres = objectsIn(await tallyRequestText(objectQuery({ type: "Cost Centre", fetch: "Name,Category" }))).map(({ name, nodes }) => ({ name, category: textOf(nodes, "CATEGORY") || "Primary Cost Category" }));
  const wanted = new Map<string, Allocation>();
  const off: string[] = [];
  for (const s of a.assignments) {
    const centre = centres.find((c) => low(c.name) === low(s.costCentre));
    if (!centre) throw new Error(`Nothing was changed: cost centre '${s.costCentre}' was not found in Tally. Create it with create_cost_centre first.`);
    const chosen = await pick(ledgers, s.ledgers, s.groups);
    if (chosen.length === 0) throw new Error(`Nothing was changed: no ledgers were given for cost centre '${s.costCentre}'.`);
    for (const l of chosen) {
      const other = wanted.get(low(l.name));
      if (other && low(other.costCentre) !== low(centre.name)) throw new Error(`Nothing was changed: '${l.name}' is given for both '${other.costCentre}' and '${centre.name}'.`);
      if (!l.on) off.push(l.name);
      wanted.set(low(l.name), { costCentre: centre.name, costCategory: centre.category });
    }
  }
  const types = a.voucherTypes?.map(low);
  const found = (await vouchers(a.from, a.to)).filter((v) => (!types || types.includes(low(v.type))) && v.entries.some((e) => wanted.has(low(e.ledger))));
  const limit = Math.max(1, Math.min(a.limit ?? 50, 200));
  const replace = a.replaceExisting ?? false;
  const plan: Record<string, unknown>[] = [];
  const problems: string[] = [];
  let changed = 0;
  let already = 0;
  let waiting = 0;
  const canSave = !!a.apply && off.length === 0;
  for (const v of found) {
    if (plan.length >= limit) {
      waiting++;
      continue;
    }
    const day = `${v.date.slice(6)}-${v.date.slice(4, 6)}-${v.date.slice(0, 4)}`;
    const what = { date: iso(v.date), type: v.type, number: v.number, party: v.party, narration: v.narration.slice(0, 80) };
    await withGuid(v.guid, async () => {
      try {
        const before = await read(v.type, v.number, day);
        const { lines, touched, centres: used } = linesWithCostCentre(before, wanted, replace);
        const one = [...new Set(used)];
        const isInvoice = childText(before, "ISINVOICE") === "Yes";
        const all = [...new Set(v.entries.filter((e) => wanted.has(low(e.ledger))).map((e) => wanted.get(low(e.ledger))!.costCentre))];
        const boxNow = childText(before, "COSTCENTRENAME");
        const box = (a.voucherBox ?? true) && isInvoice && all.length === 1 && (one.length === 1 || !boxNow) && low(boxNow) !== low(all[0]) && (replace || !boxNow) ? all[0] : undefined;
        if (touched.length === 0 && !box) {
          already++;
          return;
        }
        const row = { ...what, costCentre: (one.length ? one : all).join(", "), ledgers: [...new Set(touched)].join(", "), voucherBox: box };
        if (!canSave) {
          plan.push(row);
          return;
        }
        const id = String(parseInt(v.guid.split("-").pop()!, 16));
        const answer = await save(render("alter-voucher-lines.xml.njk", { voucherType: v.type, id, tallyDate: v.date, lines, costCentre: box }));
        if (!/^Success/.test(answer)) throw new Error(answer.slice(0, 200));
        const after = await read(v.type, v.number, day);
        const lost = lostFields(before, after, replace ? /^(CATEGORY|COSTCENTRENAME|ISCOSTCENTRE)$/ : /^(COSTCENTRENAME|ISCOSTCENTRE)$/).filter((l) => !replace || !/^name /.test(l));
        const still = linesWithCostCentre(after, wanted, replace);
        if (still.touched.length) throw new Error(`Tally didn't keep the cost centre on ${[...new Set(still.touched)].join(", ")}`);
        if (lost.length) throw new Error(`saved, but this is no longer as it was: ${lost.slice(0, 8).join("; ")}`);
        plan.push(row);
        changed++;
      } catch (err) {
        problems.push(`${v.type} ${v.number} of ${day}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    // Something unexpected: stop instead of repeating it on every voucher.
    if (canSave && problems.length >= 3) break;
  }
  return {
    applied: canSave, vouchersWithTheseLedgers: found.length, alreadyDone: already, ...(canSave ? { changed } : { toChange: plan.length }), stillWaiting: waiting,
    ledgersWithCostCentresOff: off, problems, vouchers: plan,
    note:
      off.length ? "Nothing was changed: turn cost centres on for the ledgers listed first, with set_cost_centres_on."
      : canSave ? `Every other field of each changed voucher was compared with what it was before.${waiting ? " Call again to do the vouchers still waiting." : ""}`
      : "Nothing was changed yet. Show the user this list; after they agree, call again with apply: true.",
  };
}
