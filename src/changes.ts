import { childNodes, childText, linesWithCostCentre, unescapeXml } from "./preserve.js";
import { tdlText } from "./reads.js";
import { render } from "./templates.js";
import { contentOf, differsIn, lostFields } from "./kept.js";
import { Change, keepChange, newChangeId, readChanges } from "./undo.js";

// Taking changes back. Every write passes through keepBefore and keepAfter, so
// there is always a copy of what a voucher was, whichever tool changed it.

type Ask = (request: string) => Promise<string>;
const attribute = (tag: string, name: string) => unescapeXml(new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? "");
const companyOf = (xml: string) => unescapeXml(/<SVCURRENTCOMPANY>([^<]*)</.exec(xml)?.[1] ?? "");
const vouchersIn = (xml: string) => [...xml.matchAll(/(<VOUCHER [^>]*>)([^]*?)<\/VOUCHER>/g)].map(([, open, inner]) => ({ open, inner, action: attribute(open, "ACTION") as Change["action"] }));

async function wholeVouchers(filter: string, day: string, ask: Ask): Promise<string[]> {
  const text = await ask(render("voucher-full.xml.njk", { tallyDate: day, filter }));
  return [...text.matchAll(/<VOUCHER [^>]*>([^]*?)<\/VOUCHER>/g)].map((m) => m[1]);
}
const wholeVoucher = async (id: number, day: string, ask: Ask): Promise<string | undefined> => (await wholeVouchers(`$MasterID = ${id}`, day, ask))[0];

export async function keepBefore(xml: string, ask: Ask): Promise<string[]> {
  const ids: string[] = [];
  for (const v of vouchersIn(xml)) {
    if (v.action === "Create") continue;
    const masterId = Number(attribute(v.open, "TAGVALUE"));
    const before = await wholeVoucher(masterId, attribute(v.open, "DATE"), ask);
    if (!before) throw new Error("Nothing was changed: the voucher could not be read first, so the change could not have been undone.");
    const id = newChangeId();
    keepChange({
      id, at: new Date().toISOString(), company: companyOf(xml), action: v.action, masterId, before,
      type: childText(before, "VOUCHERTYPENAME"), number: childText(before, "VOUCHERNUMBER"), date: childText(before, "DATE"),
    });
    ids.push(id);
  }
  return ids;
}

export async function keepAfter(xml: string, answer: string, kept: string[], ask: Ask): Promise<void> {
  const count = (tag: string) => Number(new RegExp(`<${tag}>(\\d+)<`).exec(answer)?.[1] ?? 0);
  if (count("CREATED") + count("ALTERED") + count("DELETED") + count("CANCELLED") + count("COMBINED") === 0) {
    for (const id of kept) keepChange({ id, undone: "not made" });
    return;
  }
  const vouchers = vouchersIn(xml);
  const changed = vouchers.filter((v) => v.action !== "Create");
  for (const [i, v] of changed.entries()) {
    if (v.action === "Delete") continue;
    const now = await wholeVoucher(Number(attribute(v.open, "TAGVALUE")), childText(v.inner, "DATE") || attribute(v.open, "DATE"), ask);
    if (now) keepChange({ id: kept[i], after: contentOf(now) });
  }
  const made = vouchers.filter((v) => v.action === "Create");
  const last = count("LASTVCHID");
  if (made.length === 0) return;
  // Vouchers of one request get ids one after the other, ending with the last.
  const from = last - count("CREATED") + 1;
  const plain = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  let found = 0;
  for (const day of last === 0 ? [] : new Set(made.map((v) => childText(v.inner, "DATE")))) {
    for (const v of await wholeVouchers(`$MasterID >= ${from} AND $MasterID <= ${last}`, day, ask)) {
      const [type, narration] = [childText(v, "VOUCHERTYPENAME"), childText(v, "NARRATION")];
      // Someone else may have posted in Tally at the same moment.
      if (!made.some((m) => plain(childText(m.inner, "VOUCHERTYPENAME")) === plain(type) && plain(childText(m.inner, "NARRATION")) === plain(narration))) continue;
      keepChange({
        id: newChangeId(), at: new Date().toISOString(), company: companyOf(xml), action: "Create", masterId: Number(childText(v, "MASTERID")),
        type, number: childText(v, "VOUCHERNUMBER"), date: childText(v, "DATE"), after: contentOf(v),
      });
      found++;
    }
  }
  if (found < count("CREATED")) throw new Error(`${count("CREATED") - found} of the new vouchers could not be read back`);
}

const day = (d: string) => `${d.slice(6)}-${d.slice(4, 6)}-${d.slice(0, 4)}`;
const DID: Record<Change["action"], string> = { Create: "posted", Alter: "changed", Delete: "deleted", Cancel: "cancelled" };

export function listChanges(company: string, limit = 30) {
  const all = readChanges().filter((c) => c.company.toLowerCase() === company.toLowerCase() && c.undone !== "not made");
  return {
    rows: all.slice(-limit).reverse().map((c) => ({
      id: c.id, when: new Date(c.at).toLocaleString("en-GB", { hour12: false }), what: c.undoOf ? `${DID[c.action]} by undo_changes` : DID[c.action], type: c.type, number: c.number, date: day(c.date),
      party: c.before && childText(c.before, "PARTYLEDGERNAME"), narration: c.before && childText(c.before, "NARRATION").slice(0, 80), undone: c.undone || undefined,
    })),
    olderNotShown: Math.max(0, all.length - limit),
    note: "Newest first. undo_changes takes these ids. Copies are kept on this computer for 90 days; only changes made through this connector are here.",
  };
}

// Tally's own keys and marks, which are never sent back.
const NOT_SENT =
  /^(GUID|MASTERID|ALTERID|VOUCHERKEY|VOUCHERRETAINKEY|REMOTEID|REMOTEALT\w*|VCHKEY|PURPOSEID|VOUCHERTYPEORIGNAME|LASTVCHID|UPDATEDDATETIME|ENTEREDBY|ALTEREDBY|ALTEREDON|CREATEDBY|CREATEDDATE|LASTEDITEDBY|VCHSTATUS\w*|NUMBERINGSTYLE|AUDITED\w*|\w*CRC|OLDAUDITENTRY\w*(\.LIST)?|AUDITENTRIES\.LIST|ISDELETED|ISCANCELLED|(ALL)?LEDGERENTRIES\.LIST|(ALL)?INVENTORYENTRIES(IN|OUT)?\.LIST)$/;

// The voucher as it was, to send back. Fields it has now but didn't have then are
// sent empty, which clears them.
export function asItWas(before: string, now = ""): string {
  const top = childNodes(before).filter((n) => !NOT_SENT.test(n.tag) && n.inner.trim() !== "");
  const had = new Set(top.map((n) => n.tag));
  const added = childNodes(now).filter((n) => !NOT_SENT.test(n.tag) && !n.tag.endsWith(".LIST") && n.inner.trim() !== "" && n.inner.trim() !== "No" && !had.has(n.tag));
  return top.map((n) => n.full.replace(/>\s+</g, "><")).join("") + added.map((n) => `<${n.tag}></${n.tag}>`).join("") + linesWithCostCentre(before, new Map(), false).lines;
}

export async function undoChanges(
  ids: string[], company: string, ask: Ask, save: (xml: string) => Promise<string>, remove: (c: Change) => Promise<string>, overwriteLaterEdits = false,
  taken: (type: string, number: string, date: string, exceptId: number) => Promise<boolean> = async () => false
) {
  const all = readChanges();
  const chosen = [...new Set(ids)].map((id) => {
    const c = all.find((x) => x.id === id && x.undone !== "not made");
    if (!c) throw new Error(`Nothing was undone: there is no change with id '${id}'. Look it up with list_changes.`);
    if (c.company.toLowerCase() !== company.toLowerCase()) throw new Error(`Nothing was undone: change '${id}' was made in '${c.company}', not in '${company}'. Pass company '${c.company}'.`);
    if (c.undone) throw new Error(`Nothing was undone: change '${id}' has already been undone.`);
    return c;
  });
  const sameVoucher = (a: Change, b: Change) => a.masterId === b.masterId && a.company.toLowerCase() === b.company.toLowerCase();
  // The last change is taken back first.
  chosen.sort((a, b) => all.indexOf(b) - all.indexOf(a));
  const done: string[] = [];
  const problems: string[] = [];
  for (const c of chosen) {
    const what = `${c.type} ${c.number} of ${day(c.date)}`;
    try {
      const now = c.action === "Delete" ? undefined : await wholeVoucher(c.masterId, c.date, ask);
      if (c.action !== "Delete") {
        if (!now) throw new Error("the voucher isn't in Tally on that date any more: it was deleted there, or its date was changed");
        // It has to be as this change left it: an edit made since, by anyone, would be lost.
        const content = contentOf(now);
        if (content !== c.after) {
          const later = all.filter((x) => all.indexOf(x) > all.indexOf(c) && sameVoucher(x, c) && !x.undone && !x.undoOf);
          if (later.length) throw new Error(`it was changed again afterwards; undo ${later.map((x) => `'${x.id}'`).join(", ")} as well`);
          if (!overwriteLaterEdits) {
            const fields = c.after === undefined ? [] : differsIn(c.after, content);
            throw new Error(
              (c.after === undefined ? "how this change was saved isn't known, so an edit made in Tally since can't be ruled out"
                : `it was edited in Tally after this change (${fields.slice(0, 8).join(", ")}${fields.length > 8 ? " and more" : ""})`) +
                `. Nothing was done to it. Undoing would ${c.action === "Create" ? "delete the voucher with that edit" : "lose that edit"}; only if the user agrees to that, pass overwriteLaterEdits: true`
            );
          }
        }
      }
      if (c.action === "Delete") {
        if (await wholeVoucher(c.masterId, c.date, ask)) throw new Error("it is still in Tally, so there is nothing to put back");
        const was = contentOf(c.before!);
        const back = c.tried ? (await wholeVouchers(`$VoucherTypeName = ${tdlText(c.type)}`, c.date, ask)).find((v) => contentOf(v) === was) : undefined;
        if (back) throw new Error(`an earlier try already put it back, as number ${childText(back, "VOUCHERNUMBER")}`);
      }
      // Its old number may have gone to another voucher since. Types numbered by Tally sort that out themselves.
      const number = childText(c.before ?? "", "VOUCHERNUMBER");
      if (c.action !== "Create" && number && !/^(Automatic|Auto Renumber|Auto Retain)$/.test(childText(c.before!, "NUMBERINGSTYLE")) && (!now || childText(now, "VOUCHERNUMBER") !== number) && (await taken(c.type, number, c.date, c.masterId))) {
        throw new Error(`another ${c.type} has the number ${number} now, so there would be two. Nothing was done; give that one another number (or delete it) first`);
      }
      keepChange({ id: c.id, tried: new Date().toISOString() });
      let answer: string;
      if (c.action === "Create") answer = await remove(c);
      else {
        const body = asItWas(c.before!, now);
        answer = await save(render("restore-voucher.xml.njk", { voucherType: c.type, id: c.masterId, tallyDate: c.date, create: c.action === "Delete", cancelled: c.action === "Cancel", body }));
      }
      if (!/^Success/.test(answer)) throw new Error(answer.slice(0, 300));
      const undone = new Date().toISOString();
      keepChange({ id: c.id, undone });
      c.undone = undone;
      // What was taken back is itself a change: undoing that one brings this one back.
      const known = new Set(all.map((x) => x.id));
      const id = c.action === "Delete" ? Number(/<<(\d+)>>/.exec(answer)?.[1] ?? 0) : c.masterId;
      for (const x of readChanges().filter((x) => !known.has(x.id) && sameVoucher(x, { ...c, masterId: id }))) {
        keepChange({ id: x.id, undoOf: c.id });
        all.push({ ...x, undoOf: c.id });
      }
      const first = all.find((x) => x.id === c.undoOf);
      if (first) {
        keepChange({ id: first.id, undone: "" });
        first.undone = "";
      }
      // Put back, a voucher has a new id: its earlier changes are found by that one.
      if (c.action === "Delete" && id) {
        for (const x of all.filter((x) => x !== c && sameVoucher(x, c))) {
          keepChange({ id: x.id, masterId: id });
          x.masterId = id;
        }
      }
      let note = "";
      if (c.action !== "Create") {
        const after = id ? await wholeVoucher(id, c.date, ask) : undefined;
        const lost = after ? lostFields(c.before!, after, /^(GUID|MASTERID|VOUCHERNUMBER|VOUCHERKEY|VOUCHERRETAINKEY|REMOTEID|VCHKEY|ENTEREDBY|CREATEDBY|CREATEDDATE|NUMBERINGSTYLE|\w*CRC)$/) : [];
        const number = after ? childText(after, "VOUCHERNUMBER") : c.number;
        if (!after) note = " — CHECK: it could not be read back";
        if (number !== c.number) note = `. Its number is now ${number}, it was ${c.number}: Tally numbers this type itself`;
        if (lost.length) note += ` — CHECK: not as it was: ${lost.slice(0, 6).join("; ")}`;
      }
      done.push(`${what}: ${c.action === "Create" ? "removed again" : c.action === "Delete" ? "put back (as a new entry in Tally)" : "as it was before"}${note}`);
    } catch (err) {
      problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { undone: done.length, notUndone: problems.length, done, problems };
}
