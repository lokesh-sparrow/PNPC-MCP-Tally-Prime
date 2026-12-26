import { AsyncLocalStorage } from "node:async_hooks";

// Which company and period requests are for. Both are named in every request
// sent to Tally instead of changing what is selected on Tally's own screen, so
// nobody working in Tally is disturbed, and a switch made on that screen can't
// redirect a posting that is already under way.

type Period = { from: string; to: string };

const running = new AsyncLocalStorage<{ company: string; period?: Period }>();
let chosenCompany: string | undefined;
let chosenPeriod: Period | undefined;

export const requestCompany = (): string | undefined => running.getStore()?.company ?? chosenCompany;
export const pinnedCompany = (): string | undefined => running.getStore()?.company;
export const sessionCompany = (): string | undefined => chosenCompany;

export function chooseCompany(name: string | undefined): void {
  chosenCompany = name;
}

// Dates as YYYYMMDD.
export function choosePeriod(period: Period | undefined): void {
  chosenPeriod = period;
}

// The period used where a read has no dates of its own.
export const requestPeriod = (): Period | undefined => chosenPeriod ?? running.getStore()?.period;

export function runForCompany<T>(company: string, period: Period | undefined, work: () => Promise<T>): Promise<T> {
  return running.run({ company, period }, work);
}

// The financial year the latest entry falls in. Left to itself Tally answers
// with whatever period is on its screen at that moment, so the same balance
// could come back different from one call to the next (seen live).
export function financialYear(yearStart: string, latestEntry: string): Period | undefined {
  if (!/^\d{8}$/.test(yearStart)) return undefined;
  const latest = /^\d{8}$/.test(latestEntry) ? latestEntry : yearStart;
  const startDay = yearStart.slice(4);
  const year = Number(latest.slice(0, 4)) - (latest.slice(4) < startDay ? 1 : 0);
  const last = new Date(Date.UTC(year + 1, Number(startDay.slice(0, 2)) - 1, Number(startDay.slice(2)) - 1));
  return { from: `${year}${startDay}`, to: last.toISOString().slice(0, 10).replace(/-/g, "") };
}

const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function addContext(xml: string): string {
  const company = requestCompany();
  const isWrite = xml.includes("<IMPORTDATA>");
  let vars = company && !xml.includes("<SVCURRENTCOMPANY>") ? `<SVCURRENTCOMPANY>${escapeText(company)}</SVCURRENTCOMPANY>` : "";
  const period = requestPeriod();
  if (period && !isWrite && !/<SV(FROM|TO)DATE\b/.test(xml)) {
    vars += `<SVFROMDATE TYPE="Date">${period.from}</SVFROMDATE><SVTODATE TYPE="Date">${period.to}</SVTODATE>`;
  }
  // Tally can refuse a voucher dated outside the period on its screen, so a
  // posting carries the financial year of its own dates.
  if (isWrite && !/<SV(FROM|TO)DATE\b/.test(xml)) {
    const dates = [...xml.matchAll(/<VOUCHER [^>]*\bDATE="(\d{8})"|<VOUCHER [^>]*>[^]*?<DATE>(\d{8})<\/DATE>/g)].map((m) => m[1] ?? m[2]).sort();
    const yearStart = running.getStore()?.period?.from ?? "00000101";
    const first = dates.length ? financialYear(yearStart, dates[0]) : undefined;
    const last = dates.length ? financialYear(yearStart, dates[dates.length - 1]) : undefined;
    if (first && last) vars += `<SVFROMDATE TYPE="Date">${first.from}</SVFROMDATE><SVTODATE TYPE="Date">${last.to}</SVTODATE>`;
  }
  if (!vars) return xml;
  if (xml.includes("<STATICVARIABLES>")) return xml.replace("<STATICVARIABLES>", () => `<STATICVARIABLES>${vars}`);
  return xml.replace("</REPORTNAME>", () => `</REPORTNAME><STATICVARIABLES>${vars}</STATICVARIABLES>`);
}
