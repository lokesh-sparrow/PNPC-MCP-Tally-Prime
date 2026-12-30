import { listObjects } from "./precheck.js";
import { childNodes, childText, toNumber } from "./preserve.js";
import { nameIs, numberIn, tdlText } from "./reads.js";

// Voucher numbers for new vouchers. Tally only numbers an imported voucher by
// itself when its type is plain "Automatic". For "Automatic (Manual Override)"
// every import without a number is saved as 1, again and again (seen live), so
// the next free number is worked out here from the ones already used.

const shiftDays = (yyyymmdd: string, days: number) => {
  const d = new Date(Date.UTC(Number(yyyymmdd.slice(0, 4)), Number(yyyymmdd.slice(4, 6)) - 1, Number(yyyymmdd.slice(6)) + days));
  return d.toISOString().slice(0, 10).replace(/-/g, "");
};

export function yearOf(date: string, yearStart: string): { from: string; to: string } {
  const day = /^\d{8}$/.test(yearStart) ? yearStart.slice(4) : "0101";
  const year = Number(date.slice(0, 4)) - (date.slice(4) < day ? 1 : 0);
  return { from: `${year}${day}`, to: shiftDays(`${year + 1}${day}`, -1) };
}

type Used = { date: string; number: string; style: string };

async function usedNumbers(type: string, from: string, to: string): Promise<Used[]> {
  const rows = await listObjects("Voucher", "Date,VoucherNumber,NumberingStyle", `$VoucherTypeName = ${tdlText(type)}`, { from, to });
  return rows.map((r) => ({
    date: childText(r.inner, "DATE"),
    number: childText(r.inner, "VOUCHERNUMBER"),
    style: childText(r.inner, "NUMBERINGSTYLE"),
  }));
}

const split = (n: string) => /^(.*?)(\d+)(\D*)$/.exec(n);

// How many vouchers of an automatically numbered type come after this date in its
// year: Tally renumbers them when one is added or removed before them.
export async function laterInSeries(type: string, date: string, yearStart: string): Promise<number> {
  const year = yearOf(date, yearStart);
  if (date >= year.to) return 0;
  return (await usedNumbers(type, shiftDays(date, 1), year.to)).filter((u) => u.style === "Auto Renumber" || u.style === "Automatic").length;
}

// The number to give a new voucher, or undefined to leave it to Tally.
export async function nextNumber(type: string, date: string, yearStart: string, taken: Set<string> = new Set()): Promise<string | undefined> {
  const year = yearOf(date, yearStart);
  const clip = (d: string) => (d < year.from ? year.from : d > year.to ? year.to : d);
  // Recent vouchers are enough to see the pattern; the whole year only if none.
  let used = await usedNumbers(type, clip(shiftDays(date, -45)), clip(shiftDays(date, 45)));
  if (!used.some((u) => split(u.number))) used = await usedNumbers(type, year.from, year.to);
  const numbered = used.filter((u) => split(u.number));
  let style = used[used.length - 1]?.style ?? "";
  let [firstNumber, width] = [1, 1];
  if (numbered.length === 0) {
    // The first of its type this year: how it is numbered is read from the type.
    const [kind] = await listObjects("Voucher Type", "NumberingMethod,VoucherNumberSeries.*", nameIs(type));
    const method = kind ? childText(kind.inner, "NUMBERINGMETHOD") : "";
    if (!/Override|Manual/i.test(method)) return undefined;
    if (method === "Manual") style = "Manual";
    const series = kind ? childNodes(kind.inner).find((n) => n.tag === "VOUCHERNUMBERSERIES.LIST")?.inner ?? "" : "";
    firstNumber = Number(childText(series, "BEGINNINGNUMBER")) || 1;
    if (childText(series, "PREFILLZERO") === "Yes") width = Number(childText(series, "WIDTHOFNUMBER")) || 1;
    const affix = childNodes(series).some((n) => /^(PREFIX|SUFFIX)LIST\.LIST$/.test(n.tag) && childNodes(n.inner).some((c) => c.tag === "NAME" && c.inner.trim()));
    if (affix && !taken.size) {
      throw new Error(`Nothing was sent to Tally: this is the first '${type}' voucher of the year, and this type's numbers have a prefix or suffix. Ask the user for the first number and pass it as voucherNumber.`);
    }
    const last = (await usedNumbers(type, `${Number(year.from.slice(0, 4)) - 1}${year.from.slice(4)}`, shiftDays(year.from, -1))).map((u) => split(u.number)).find((s) => s && (s[1] || s[3]));
    if (last && !taken.size) {
      throw new Error(`Nothing was sent to Tally: this is the first '${type}' voucher of the year, and last year's numbers looked like '${last[0]}'. Ask the user for the first number and pass it as voucherNumber.`);
    }
  }
  if (/^(Automatic|Auto Renumber|Auto Retain)$/.test(style)) return undefined;
  const value = (u: Used) => Number(split(u.number)![2]);
  const latest = numbered.reduce<Used | undefined>((a, b) => (!a || b.date > a.date || (b.date === a.date && value(b) > value(a)) ? b : a), undefined);
  const [, before, digits, after] = split(latest?.number ?? [...taken].reverse().find((n) => split(n)) ?? "0".repeat(width))!;
  const alike = numbered.map((u) => split(u.number)!).filter((s) => s[1] === before && s[3] === after);
  let next = Math.max(...alike.map((s) => Number(s[2])), firstNumber - 1) + 1;
  const text = (n: number) => `${before}${String(n).padStart(digits.length, "0")}${after}`;
  let inYear: Set<string> | undefined;
  for (let clashes = 0; ; next++) {
    if (taken.has(text(next)) || inYear?.has(text(next).toLowerCase())) continue;
    // Several used already: the entry lies well before the latest ones.
    if (clashes === 3 && !inYear) {
      inYear = new Set((await usedNumbers(type, year.from, year.to)).map((u) => u.number.toLowerCase()));
      next--;
      continue;
    }
    if (inYear) break;
    const clash = await listObjects("Voucher", "VoucherNumber", `$VoucherNumber = ${tdlText(text(next))} AND $VoucherTypeName = ${tdlText(type)}`, year);
    if (clash.length === 0) break;
    clashes++;
  }
  if (style === "Manual") {
    throw new Error(
      `Nothing was sent to Tally: '${type}' vouchers are numbered by hand in this company, so voucherNumber is needed. ` +
        `${latest ? `The latest is ${latest.number}; the` : "The"} next free one would be ${text(next)}.`
    );
  }
  taken.add(text(next));
  return text(next);
}

const shape = (inner: string) => {
  const nodes = childNodes(inner);
  const ledgers = nodes
    .filter((n) => /^(ALL)?LEDGERENTRIES\.LIST$/.test(n.tag) && childText(n.inner, "LEDGERNAME"))
    .map((n) => `${childText(n.inner, "LEDGERNAME").toLowerCase()}|${toNumber(childText(n.inner, "AMOUNT")).toFixed(2)}`);
  if (ledgers.length) return ledgers.sort().join(";");
  // Goods only: a stock journal, a count, goods moved.
  return nodes
    .filter((n) => /^(ALL)?INVENTORYENTRIES(IN|OUT)?\.LIST$/.test(n.tag) && childText(n.inner, "STOCKITEMNAME"))
    .map((n) => `${n.tag.replace(/^ALL/, "").slice(0, 18)}|${childText(n.inner, "STOCKITEMNAME").toLowerCase()}|${Math.abs(numberIn(childText(n.inner, "ACTUALQTY")))}`)
    .sort()
    .join(";");
};

// A call repeated after a timeout would post the same voucher twice. Returns the
// number of one that is already there with the same date, lines and narration.
export async function alreadyPosted(type: string, date: string, inner: string): Promise<string | undefined> {
  const wanted = shape(inner);
  if (!wanted) return undefined;
  const same = (
    await listObjects("Voucher", "Date,VoucherNumber,Narration,IsCancelled,AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,AllInventoryEntries.StockItemName,AllInventoryEntries.ActualQty,InventoryEntriesIn.StockItemName,InventoryEntriesIn.ActualQty,InventoryEntriesOut.StockItemName,InventoryEntriesOut.ActualQty", `$VoucherTypeName = ${tdlText(type)}`, { from: date, to: date })
  ).filter((v) => childText(v.inner, "ISCANCELLED") !== "Yes" && childText(v.inner, "NARRATION") === childText(inner, "NARRATION"));
  const twin = same.find((v) => shape(v.inner) === wanted);
  return twin && childText(twin.inner, "VOUCHERNUMBER");
}
