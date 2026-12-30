import { childNodes, childText, linesWithCostCentre, unescapeXml } from "./preserve.js";
import { objectQuery, objectsIn, textOf } from "./reads.js";
import { render } from "./templates.js";
import { lostFields } from "./kept.js";
import { Change, keepChange, newChangeId, readChanges } from "./undo.js";

// Taking changes back. Every write passes through keepBefore and keepAfter, so
// there is always a copy of what a voucher was, whichever tool changed it.

type Ask = (request: string) => Promise<string>;
const attribute = (tag: string, name: string) => unescapeXml(new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? "");
const companyOf = (xml: string) => unescapeXml(/<SVCURRENTCOMPANY>([^<]*)</.exec(xml)?.[1] ?? "");
const vouchersIn = (xml: string) => [...xml.matchAll(/(<VOUCHER [^>]*>)([^]*?)<\/VOUCHER>/g)].map(([, open, inner]) => ({ open, inner, action: attribute(open, "ACTION") as Change["action"] }));

async function wholeVoucher(id: number, day: string, ask: Ask): Promise<string | undefined> {
  const text = await ask(render("voucher-full.xml.njk", { tallyDate: day, filter: `$MasterID = ${id}` }));
  return /<VOUCHER [^>]*>([^]*)<\/VOUCHER>/.exec(text)?.[1];
}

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
  const made = vouchersIn(xml).filter((v) => v.action === "Create");
  const last = count("LASTVCHID");
  if (made.length === 0 || last === 0) return;
  // Vouchers of one request get ids one after the other, ending with the last.
  const from = last - count("CREATED") + 1;
  for (const day of new Set(made.map((v) => childText(v.inner, "DATE")))) {
    const text = await ask(objectQuery({ type: "Voucher", from: day, to: day, fetch: "Date,VoucherNumber,VoucherTypeName,Narration,MasterID", filter: `$MasterID >= ${from} AND $MasterID <= ${last}` }));
    for (const { nodes } of objectsIn(text)) {
      const [type, narration] = [textOf(nodes, "VOUCHERTYPENAME"), textOf(nodes, "NARRATION")];
      if (!made.some((v) => childText(v.inner, "VOUCHERTYPENAME").toLowerCase() === type.toLowerCase() && childText(v.inner, "NARRATION").trim() === narration)) continue;
      keepChange({ id: newChangeId(), at: new Date().toISOString(), company: companyOf(xml), action: "Create", masterId: Number(textOf(nodes, "MASTERID")), type, number: textOf(nodes, "VOUCHERNUMBER"), date: textOf(nodes, "DATE") });
    }
  }
}

const day = (d: string) => `${d.slice(6)}-${d.slice(4, 6)}-${d.slice(0, 4)}`;
const DID: Record<Change["action"], string> = { Create: "posted", Alter: "changed", Delete: "deleted", Cancel: "cancelled" };

export function listChanges(company: string, limit = 30) {
  const all = readChanges().filter((c) => c.company.toLowerCase() === company.toLowerCase() && c.undone !== "not made");
  return {
    rows: all.slice(-limit).reverse().map((c) => ({
      id: c.id, when: new Date(c.at).toLocaleString("en-GB", { hour12: false }), what: DID[c.action], type: c.type, number: c.number, date: day(c.date),
      party: c.before && childText(c.before, "PARTYLEDGERNAME"), narration: c.before && childText(c.before, "NARRATION").slice(0, 80), undone: c.undone,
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

export async function undoChanges(ids: string[], company: string, ask: Ask, save: (xml: string) => Promise<string>, remove: (c: Change) => Promise<string>) {
  const all = readChanges();
  const chosen = ids.map((id) => {
    const c = all.find((x) => x.id === id && x.undone !== "not made");
    if (!c) throw new Error(`Nothing was undone: there is no change with id '${id}'. Look it up with list_changes.`);
    if (c.company.toLowerCase() !== company.toLowerCase()) throw new Error(`Nothing was undone: change '${id}' was made in '${c.company}', not in '${company}'. Pass company '${c.company}'.`);
    if (c.undone) throw new Error(`Nothing was undone: change '${id}' has already been undone.`);
    return c;
  });
  // The last change is taken back first.
  chosen.sort((a, b) => all.indexOf(b) - all.indexOf(a));
  const done: string[] = [];
  const problems: string[] = [];
  for (const c of chosen) {
    const what = `${c.type} ${c.number} of ${day(c.date)}`;
    try {
      const later = all.filter((x) => all.indexOf(x) > all.indexOf(c) && x.masterId === c.masterId && x.company === c.company && !x.undone && !chosen.includes(x));
      if (later.length) throw new Error(`it was changed again afterwards; undo ${later.map((x) => `'${x.id}'`).join(", ")} as well`);
      let answer: string;
      if (c.action === "Create") answer = await remove(c);
      else {
        const now = c.action === "Delete" ? undefined : await wholeVoucher(c.masterId, c.date, ask);
        if (c.action !== "Delete" && !now) throw new Error("the voucher isn't in Tally on that date any more");
        const body = asItWas(c.before!, now);
        answer = await save(render("restore-voucher.xml.njk", { voucherType: c.type, id: c.masterId, tallyDate: c.date, create: c.action === "Delete", cancelled: c.action === "Cancel", body }));
      }
      if (!/^Success/.test(answer)) throw new Error(answer.slice(0, 300));
      let note = "";
      if (c.action !== "Create") {
        const id = c.action === "Delete" ? Number(/<<(\d+)>>/.exec(answer)?.[1] ?? 0) : c.masterId;
        const after = id ? await wholeVoucher(id, c.date, ask) : undefined;
        const lost = after ? lostFields(c.before!, after, /^(GUID|MASTERID|VOUCHERNUMBER|VOUCHERKEY|VOUCHERRETAINKEY|REMOTEID|VCHKEY|ENTEREDBY|CREATEDBY|CREATEDDATE|NUMBERINGSTYLE|\w*CRC)$/) : [];
        const number = after ? childText(after, "VOUCHERNUMBER") : c.number;
        if (number !== c.number) note = `. Its number is now ${number}, it was ${c.number}: Tally numbers this type itself`;
        if (lost.length) note += ` — CHECK: not as it was: ${lost.slice(0, 6).join("; ")}`;
      }
      const undone = new Date().toISOString();
      keepChange({ id: c.id, undone });
      c.undone = undone;
      done.push(`${what}: ${c.action === "Create" ? "removed again" : c.action === "Delete" ? "put back (as a new entry in Tally)" : "as it was before"}${note}`);
    } catch (err) {
      problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { undone: done.length, notUndone: problems.length, done, problems };
}
