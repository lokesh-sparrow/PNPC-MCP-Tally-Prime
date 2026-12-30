import { childNodes, childText, toNumber, unescapeXml } from "./preserve.js";
import { missingMasters, namesIn } from "./precheck.js";
import { objectQuery, objectsIn, textOf } from "./reads.js";

// The last gate before a write leaves for Tally. An entry Tally rejects isn't just
// refused: a copy stays under Import Exceptions, where it can be accepted by
// mistake and blocks deleting the masters it names. So every write, whichever
// tool or script it comes from, is checked here, and one that Tally would reject
// is not sent at all.

export type Ask = (request: string) => Promise<string>;

const MASTERS: Record<string, string> = {
  LEDGER: "Ledger", GROUP: "Group", STOCKITEM: "Stock Item", STOCKGROUP: "Stock Group", UNIT: "Unit", GODOWN: "Godown",
  COSTCATEGORY: "Cost Category", COSTCENTRE: "Cost Centre", VOUCHERTYPE: "Voucher Type", CURRENCY: "Currency",
};

const attribute = (tag: string, name: string) => unescapeXml(new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? "");

function isRealDay(d: string): boolean {
  if (!/^\d{8}$/.test(d)) return false;
  const day = new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6))));
  return day.toISOString().slice(0, 10).replace(/-/g, "") === d;
}

const linesOf = (inner: string) => childNodes(inner).filter((n) => /^(ALL)?(LEDGER|INVENTORY)ENTRIES(IN|OUT)?\.LIST$/.test(n.tag) && n.inner.trim());

function offBalance(what: string, inner: string): string[] {
  const lines = linesOf(inner);
  // Only where money is posted. Goods moved for job work name a party and a value,
  // but post to no sales or purchase ledger, so there is nothing to balance.
  const items = lines.filter((n) => /INVENTORY/.test(n.tag));
  if (lines.length > items.length && items.every((n) => n.inner.includes("<ACCOUNTINGALLOCATIONS.LIST>"))) {
    const off = lines.reduce((t, n) => t + (toNumber(childText(n.inner, "AMOUNT") || "0") || 0), 0);
    if (Math.abs(off) > 0.01 * lines.length + 1e-6) return [`${what}: debits and credits differ by ${Math.abs(Math.round(off * 100) / 100)}`];
  }
  return [];
}

export async function assertAcceptable(xml: string, ask: Ask): Promise<void> {
  const problems: string[] = [];
  if (!/<SVCURRENTCOMPANY>[^<]+</.test(xml)) problems.push("the request doesn't say which company it is for");

  // Edits, deletions and cancellations: the voucher has to be there.
  const wanted = new Map<string, { id: number; type: string }[]>();
  for (const [, open, inner] of xml.matchAll(/(<VOUCHER [^>]*>)([^]*?)<\/VOUCHER>/g)) {
    const type = attribute(open, "VCHTYPE") || childText(inner, "VOUCHERTYPENAME");
    const what = `the ${type || "voucher"}`;
    if (attribute(open, "ACTION") === "Create") {
      if (!isRealDay(childText(inner, "DATE"))) problems.push(`${what} has no real date`);
      if (linesOf(inner).length === 0) problems.push(`${what} has no lines`);
      problems.push(...offBalance(what, inner));
      continue;
    }
    // Lines sent with an edit replace all the voucher had, so they balance too.
    problems.push(...offBalance(what, inner));
    const id = attribute(open, "TAGNAME") === "MASTER ID" ? Number(attribute(open, "TAGVALUE")) : 0;
    const day = attribute(open, "DATE");
    if (!Number.isInteger(id) || id <= 0) problems.push(`${what} to change isn't pointed out by Tally's own id`);
    else if (!isRealDay(day)) problems.push(`${what} to change has no real date`);
    else wanted.set(day, [...(wanted.get(day) ?? []), { id, type }]);
  }
  for (const [day, list] of wanted) {
    const filter = list.map((v) => `$MasterID = ${v.id}`).join(" OR ");
    const there = new Map(
      objectsIn(await ask(objectQuery({ type: "Voucher", from: day, to: day, fetch: "MasterID,VoucherTypeName", filter }))).map(({ nodes }) => [Number(textOf(nodes, "MASTERID")), textOf(nodes, "VOUCHERTYPENAME").toLowerCase()])
    );
    for (const { id, type } of list) {
      const date = `${day.slice(6)}-${day.slice(4, 6)}-${day.slice(0, 4)}`;
      if (!there.has(id)) problems.push(`there is no ${type} with id ${id} on ${date} in Tally`);
      else if (type && there.get(id) !== type.toLowerCase()) problems.push(`the voucher with id ${id} on ${date} isn't a ${type}`);
    }
  }

  // Masters: one that is changed or deleted has to exist, a new one mustn't.
  const masters = new Map<string, { name: string; action: string }[]>();
  for (const [open, tag, inner] of [...xml.matchAll(/<([A-Z]+) NAME="[^"]*" ACTION="(?:Create|Alter|Delete)"[^>]*>([^]*?)<\/\1>/g)].map((m) => [m[0].slice(0, m[0].indexOf(">") + 1), m[1], m[2]])) {
    if (!MASTERS[tag]) continue;
    masters.set(tag, [...(masters.get(tag) ?? []), { name: attribute(open, "NAME"), action: attribute(open, "ACTION") }]);
    const [first, second] = [childText(inner, "BASEUNITS"), childText(inner, "ADDITIONALUNITS")];
    if (tag === "UNIT" && first && first.toLowerCase() === second.toLowerCase()) problems.push(`the unit '${attribute(open, "NAME")}' is made of '${first}' twice`);
    // No two units may have one formal name, and a unit's own symbol isn't taken for it.
    const formal = tag === "UNIT" ? childText(inner, "ORIGINALNAME").toLowerCase() : "";
    if (formal) {
      const units = objectsIn(await ask(objectQuery({ type: "Unit", fetch: "Name,OriginalName" })));
      const taken = units.map(({ nodes }) => textOf(nodes, "ORIGINALNAME").toLowerCase());
      if (formal === attribute(open, "NAME").toLowerCase() || taken.includes(formal)) problems.push(`the unit's formal name '${childText(inner, "ORIGINALNAME")}' is its own symbol, or another unit has it`);
    }
  }
  for (const [tag, list] of masters) {
    const missing = new Set((await missingMasters(MASTERS[tag], list.map((m) => m.name), ask)).map((n) => n.toLowerCase()));
    for (const { name, action } of list) {
      const absent = missing.has(name.trim().toLowerCase());
      if (action === "Create" ? !absent : absent) problems.push(`${MASTERS[tag]} '${name}' ${absent ? "isn't in Tally" : "is already in Tally"}`);
    }
  }

  // Every ledger, item, godown, cost centre and so on that is named.
  for (const [type, names] of namesIn(xml)) {
    for (const name of await missingMasters(type, names, ask)) problems.push(`${type} '${name}' was not found in Tally`);
  }

  if (problems.length > 0) {
    const all = [...new Set(problems)];
    throw new Error(`Nothing was sent to Tally, because it would have been rejected: ${all.slice(0, 8).join("; ")}${all.length > 8 ? `; and ${all.length - 8} more` : ""}.`);
  }
}
