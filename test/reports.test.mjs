// Reports worked out from books whose right answer is known, given by a stand-in
// for Tally on this computer.
import "./setup.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

let books = { ledgers: [], vouchers: [], broken: false };
const el = (tag, value) => `<${tag}>${String(value).replace(/&/g, "&amp;")}</${tag}>`;
const voucherXml = (v) =>
  `<VOUCHER>${el("GUID", v.guid)}${el("DATE", v.date)}${el("VOUCHERTYPENAME", v.type ?? "Journal")}${el("VOUCHERNUMBER", v.number ?? "1")}${el("PARTYLEDGERNAME", v.party ?? "")}${el("EMIRATEPOS", v.emirate ?? "Dubai")}${el("NARRATION", v.narration ?? "")}` +
  v.lines.map(([l, a]) => `<ALLLEDGERENTRIES.LIST>${el("LEDGERNAME", l)}${el("AMOUNT", a)}</ALLLEDGERENTRIES.LIST>`).join("") + `</VOUCHER>`;
const server = createServer((req, res) => {
  const parts = [];
  req.on("data", (d) => parts.push(d));
  req.on("end", () => {
    const xml = Buffer.concat(parts).toString("utf16le");
    const type = /<TYPE>(?!Collection)([^<]+)<\/TYPE>/.exec(xml)?.[1];
    const [from, to] = ["SVFROMDATE", "SVTODATE"].map((t) => new RegExp(`<${t}[^>]*>(\\d+)`).exec(xml)?.[1]);
    let inside = "";
    if (type === "Company") inside = `<COMPANY NAME="${/<SVCURRENTCOMPANY>([^<]*)/.exec(xml)?.[1] ?? "D"}"></COMPANY>`;
    if (type === "Ledger") inside = books.ledgers.map(([name, group, closing = 0]) => `<LEDGER NAME="${name}">${el("PCGROUP", group)}${el("CLOSINGBALANCE", closing)}${el("PCREVENUE", /Sales|Purchase|Expenses|Incomes/.test(group) ? "Yes" : "No")}</LEDGER>`).join("");
    const number = /\$VoucherNumber = (?:"|&quot;)(.*?)(?:"|&quot;)/.exec(xml)?.[1];
    if (type === "Voucher") inside = books.vouchers.filter((v) => v.date >= from && v.date <= to && (!number || v.number === number)).map(voucherXml).join("");
    const wait = type === "Voucher" ? books.wait ?? 0 : 0;
    setTimeout(() => {
      res.setHeader("content-type", "text/xml; charset=utf-16");
      res.end(Buffer.from(books.broken ? "<RESPONSE>Unknown Request, cannot be processed</RESPONSE>" : `<ENVELOPE><DATA><COLLECTION>${inside}</COLLECTION></DATA></ENVELOPE>`, "utf16le"));
    }, wait);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.TALLY_URL = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());
const { vatReturn, dueOn, missingNumbers } = await import("../dist/analysis.js");
const { pairUp } = await import("../dist/accounts.js");
const { buildReturn } = await import("../dist/gst.js");
const { objectsIn, voucherTotals, voucherLines } = await import("../dist/reads.js");
const { nextNumber } = await import("../dist/numbering.js");
const { tallyRequestText } = await import("../dist/tally.js");
const { runForCompany } = await import("../dist/context.js");
const { runSql, syncVouchers, syncVoucherLedgerEntries } = await import("../dist/db.js");

const LEDGERS = [
  ["Sales", "Sales Accounts"], ["Software", "Indirect Expenses"], ["Bank Charges", "Indirect Expenses"], ["Round Off", "Indirect Expenses"], ["Customer", "Sundry Debtors"], ["Supplier", "Sundry Creditors"],
  ["Output VAT", "Duties & Taxes"], ["Input VAT Receivable", "Current Assets"], ["RCM Output VAT", "Duties & Taxes"], ["RCM Input VAT", "Duties & Taxes"], ["VAT Payable", "Duties & Taxes", 50], ["VAT Refund", "Current Assets", -9],
];
let n = 0;
const v = (lines, more = {}) => ({ guid: `g${++n}`, date: "20260115", lines, ...more });
const vat = async (...vouchers) => {
  books = { ledgers: LEDGERS, vouchers };
  return runForCompany("Test Co", { from: "20260101", to: "20261231" }, () => vatReturn({ from: "20260101", to: "20260331", yearFrom: "20260101", companyEmirate: "Dubai", emirateBy: "company" }));
};
const sale = v([["Customer", -1050], ["Sales", 1000], ["Output VAT", 50]]);
const rcm = (sign = 1) => v([["Software", -1000 * sign], ["Supplier", 1000 * sign], ["RCM Input VAT", -50 * sign], ["RCM Output VAT", 50 * sign]]);

test("input VAT counts whatever group its ledger is under, and what is left out is shown", async () => {
  const r = await vat(v([["Software", -1000], ["Input VAT Receivable", -50], ["Supplier", 1050]]));
  assert.deepEqual(r.box9_standardRatedExpenses, { amount: 1000, vat: 50 });
  assert.deepEqual(r.vatLedgersNotCounted.map((l) => l.ledger), ["VAT Payable", "VAT Refund"]);
});

test("a reversed or cleared reverse charge isn't counted twice", async () => {
  const both = await vat(rcm(), rcm(-1));
  assert.deepEqual([both.box3_reverseChargeSupplies, both.box10_reverseChargeExpenses], [{ amount: 0, vat: 0 }, { amount: 0, vat: 0 }]);
  const cleared = await vat(rcm(), v([["RCM Output VAT", -50], ["RCM Input VAT", 50]]));
  assert.deepEqual([cleared.box3_reverseChargeSupplies, cleared.box10_reverseChargeExpenses], [{ amount: 1000, vat: 50 }, { amount: 1000, vat: 50 }]);
  assert.match(cleared.toReview[0].why, /cleared/);
});

test("reverse charge beside other expenses keeps to its own part", async () => {
  const r = await vat(v([["Software", -1000], ["Bank Charges", -200], ["Input VAT Receivable", -10], ["RCM Input VAT", -50], ["RCM Output VAT", 50], ["Supplier", 1210]]));
  assert.deepEqual(r.box3_reverseChargeSupplies, { amount: 1000, vat: 50 });
  assert.deepEqual(r.box9_standardRatedExpenses, { amount: 200, vat: 10 });
});

test("a VAT closing entry with a round-off doesn't undo the quarter's sales", async () => {
  const r = await vat(sale, v([["Output VAT", -50], ["Input VAT Receivable", 20], ["Round Off", -0.4], ["VAT Payable", 30.4]]));
  assert.deepEqual(r.box1_standardRatedSupplies, [{ emirate: "Dubai", amount: 1000, vat: 50 }]);
  assert.equal(r.box9_standardRatedExpenses.vat, 0);
  assert.match(r.toReview[0].why, /closing entry/);
});

test("when Tally doesn't answer, no figure is given", async () => {
  books.broken = true;
  await assert.rejects(runForCompany("Test Co", undefined, () => vatReturn({ from: "20260101", to: "20260331", yearFrom: "20260101", companyEmirate: "Dubai", emirateBy: "company" })), /didn't answer/);
  books.broken = false;
  assert.throws(() => objectsIn("<ENVELOPE><LINEERROR>Bad</LINEERROR></ENVELOPE>"), /it said: Bad/);
  assert.deepEqual(objectsIn('<COLLECTION X="1"> </COLLECTION>'), []);
});

test("delivery notes, memorandums and orders aren't entries in the books", () => {
  for (const r of [voucherTotals("20260101", "20260131"), voucherLines("20260101", "20260131")]) {
    for (const part of ["IsOrderVch", "IsInventoryVch", "Memorandum", "Reversing Journal"]) assert.ok(r.xml.includes(part), part);
  }
});

test("due dates follow the credit period as Tally writes it", () => {
  assert.equal(dueOn("20260131", "30 Days"), "20260302");
  assert.equal(dueOn("20260131", "1 Months"), "20260228");
  assert.equal(dueOn("20260101", "2 Weeks"), "20260115");
  assert.equal(dueOn("20260101", "28-Feb-2026"), "20260228");
  assert.equal(dueOn("20260101", ""), "20260101");
});

test("missing numbers are found inside a number too, and long gaps are said", () => {
  assert.deepEqual(missingNumbers(["001/25-26", "002/25-26", "007/25-26"]), ["003/25-26 to 006/25-26 (4)"]);
  assert.deepEqual(missingNumbers(["INV-1", "INV-3", "INV-500"]), ["INV-2", "INV-4 to INV-499 (496)"]);
  assert.deepEqual(missingNumbers(["A", "7"]), []);
});

test("a different cheque number is never a sure match", () => {
  const e = (date, cheque, amount = -100) => ({ v: { date }, amount, cheque, bankDate: "", several: false });
  const r = pairUp([{ date: "20261215", amount: -100, reference: "000801" }], [e("20261214", "000999")], 10);
  assert.deepEqual([r.sure.length, r.unsure.length], [0, 1]);
  const same = pairUp([{ date: "20261215", amount: -100, reference: "000801" }], [e("20261001", "801")], 10);
  assert.equal(same.sure.length, 1, "a cheque presented late");
  const late = pairUp([{ date: "20261215", amount: -100, description: "TRANSFER FT2611" }], [e("20261001", "")], 10);
  assert.deepEqual([late.sure.length, late.unsure.length, late.onlyInBank.length], [0, 1, 0]);
  assert.equal(pairUp([{ date: "20261215", amount: -100, reference: "FT2612345" }], [e("20261214", "999")], 10).sure.length, 1, "a bank's own reference isn't a cheque number");
});

test("GST: rates by line, credit notes to consumers, and the wrong kind of tax", () => {
  const ledger = [["Sales A", "Sales Accounts"], ["Sales B", "Sales Accounts"], ["Output IGST", "Duties & Taxes"], ["Output CGST", "Duties & Taxes"], ["Output SGST", "Duties & Taxes"], ["RCM Output IGST", "Duties & Taxes"], ["RCM Input IGST", "Duties & Taxes"], ["GST on RCM", "Current Assets"], ["Bank", "Bank Accounts"], ["Rent", "Indirect Expenses"]].map(([name, group]) => ({ name, group, opening: 0, closing: 0 }));
  const g = (lines, o = {}) => ({ date: "20250510", type: "Sales", number: "1", cancelled: false, party: "P", gstin: "", place: "Kerala", own: "Kerala", country: "India", reference: "", referenceDate: "", value: 0, items: [], lines: lines.map(([l, amount, rate = 0]) => ({ ledger: l, amount, rate })), ...o });
  const run = (...vs) => buildReturn(vs, ledger, "20250501", "20250531", true);
  const two = run(g([["Sales A", 1000, 18], ["Sales B", 1000, 5], ["Output CGST", 115], ["Output SGST", 115]]));
  assert.deepEqual(two.gstr1["7 B2C others"].map((x) => [x.rate, x.taxable]), [[18, 1000], [5, 1000]]);
  assert.match(run(g([["Sales A", 1000], ["Sales B", 1000], ["Output CGST", 115], ["Output SGST", 115]])).toReview[0].why, /isn't a GST rate/);
  const net = run(g([["Sales A", 1000, 18], ["Output CGST", 90], ["Output SGST", 90]]), g([["Sales A", -400, 18], ["Output CGST", -36], ["Output SGST", -36]], { type: "Credit Note" }));
  assert.deepEqual([net.gstr1["7 B2C others"][0].taxable, net.gstr1["9B credit and debit notes"].notes], [600, 0]);
  assert.match(run(g([["Sales A", 1000, 18], ["Output CGST", 90], ["Output SGST", 90]], { place: "Delhi" })).toReview[0].why, /another state: IGST/);
  const twice = run(g([["Rent", -1000], ["RCM Input IGST", -180], ["RCM Output IGST", 180]]), g([["Rent", 1000], ["RCM Input IGST", 180], ["RCM Output IGST", -180]]));
  assert.equal(twice.gstr3b["3.1(d) inward supplies under reverse charge"].igst, 0);
  const r3 = (r) => [r.gstr3b["3.1(d) inward supplies under reverse charge"].igst, r.gstr3b["4(A)(3) credit on reverse charge"].igst];
  const rent = g([["Rent", -1000], ["GST on RCM", -180], ["RCM Output IGST", 180]]);
  const paid = g([["RCM Output IGST", -90], ["Bank", 90]]);
  assert.deepEqual(r3(run(rent, paid)), [180, 180], "paying last month's reverse charge is no negative supply");
});

test("the SQL cache never mixes companies, and says what it holds", async () => {
  const as = (company, work) => runForCompany(company, undefined, work);
  await assert.rejects(as("A", () => runSql("SELECT COUNT(*) FROM vouchers")), /Nothing is loaded.*sync_vouchers_to_sql/);
  books = { ledgers: LEDGERS, vouchers: [v([["Sales", 5], ["Customer", -5]])], wait: 30 };
  await Promise.all([as("A", () => syncVouchers("01-01-2026", "31-01-2026")), as("B", () => syncVouchers("01-01-2026", "31-01-2026"))]);
  assert.match(await as("B", () => runSql("SELECT COUNT(*) AS n FROM vouchers")), /"n": 1[^]*Loaded for "B" — vouchers: 2026-01-01 to 2026-01-31/);
  await assert.rejects(as("A", () => runSql("SELECT COUNT(*) FROM vouchers")), /different company/);
  await assert.rejects(as("A", () => runSql("SELECT * INTO TEMP x FROM ledgers")), /read-only/);
});

test("a connection that breaks off: a question is asked again, a save is not", async () => {
  let [asked, saves] = [0, 0];
  const shaky = createServer((req, res) => {
    const parts = [];
    req.on("data", (d) => parts.push(d));
    req.on("end", () => {
      const xml = Buffer.concat(parts).toString("utf16le");
      if (xml.includes("<IMPORTDATA>")) return saves++, req.socket.destroy();
      if (xml.includes("<Q>") && ++asked === 1) return req.socket.destroy();
      res.setHeader("content-type", "text/xml; charset=utf-16");
      res.end(Buffer.from('<ENVELOPE><COMPANY NAME="F"></COMPANY></ENVELOPE>', "utf16le"));
    });
  });
  await new Promise((r) => shaky.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${shaky.address().port}`;
    const as = (xml) => runForCompany("F", undefined, () => tallyRequestText(xml), undefined, url);
    assert.match(await as("<Q></Q>"), /COMPANY NAME="F"/);
    assert.equal(asked, 2);
    await assert.rejects(as("<ENVELOPE><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>X</REPORTNAME></REQUESTDESC><REQUESTDATA></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>"), /may ALREADY BE SAVED/);
    assert.equal(saves, 1);
  } finally {
    shaky.close();
  }
});

test("loading a period again clears the warning, and an alias isn't a table", async () => {
  books = { ledgers: LEDGERS, vouchers: [v([["Sales", 5], ["Customer", -5]])] };
  const as = (work) => runForCompany("D", undefined, work);
  await as(() => syncVouchers("01-01-2026", "31-01-2026"));
  await as(() => syncVouchers("01-02-2026", "28-02-2026"));
  await new Promise((r) => setTimeout(r, 5));
  await as(() => tallyRequestText("<ENVELOPE><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>X</REPORTNAME></REQUESTDESC><REQUESTDATA></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>"));
  await new Promise((r) => setTimeout(r, 5));
  const said = () => as(() => runSql("SELECT COUNT(*) AS ledgers FROM vouchers"));
  assert.match(await said(), /2026-01-01 to 2026-02-28 — entries were posted or changed after this was loaded/);
  await as(() => syncVouchers("01-01-2026", "31-01-2026"));
  assert.match(await said(), /after 2026-02-01 to 2026-02-28 was loaded/);
  await as(() => syncVouchers("01-02-2026", "28-02-2026"));
  assert.doesNotMatch(await said(), /load it again/);
});

test("an entry well before the latest ones still gets a free number", async () => {
  const j = (number, date) => v([["Sales", 5], ["Customer", -5]], { number, date });
  books = { ledgers: LEDGERS, vouchers: [...Array.from({ length: 20 }, (_, i) => j(`J/${i + 1}`, "20260105")), ...Array.from({ length: 380 }, (_, i) => j(`J/${i + 21}`, "20261005"))] };
  const as = (work) => runForCompany("E", undefined, work);
  assert.equal(await as(() => nextNumber("Journal", "20260110", "20260101")), "J/401");
  books = { ledgers: LEDGERS, vouchers: [j("J/7", "20260105")] };
  assert.equal(await as(() => nextNumber("Journal", "20260110", "20260101", new Set(["J/8", "ABC"]))), "J/9");
});

test("a voucher moved to another month isn't counted in both", async () => {
  const one = v([["Sales", 5], ["Customer", -5]]);
  books = { ledgers: LEDGERS, vouchers: [one] };
  const as = (work) => runForCompany("C", undefined, work);
  await as(() => syncVoucherLedgerEntries("01-01-2026", "31-01-2026"));
  one.date = "20260210";
  await as(() => syncVoucherLedgerEntries("01-02-2026", "28-02-2026"));
  assert.match(await as(() => runSql("SELECT SUM(amount) AS s FROM voucher_ledger_entries WHERE ledger = 'Sales'")), /"s": "5"[^]*2026-01-01 to 2026-02-28/);
});
