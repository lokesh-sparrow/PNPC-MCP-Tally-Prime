// Checks that need no Tally: how answers are read, how edits keep details, how
// calls are refused. Run with: npm test
import "./setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { asText, balanceSheet, bills, monthly, ratios, receiptsAndPayments, trialBalance } from "../dist/statements.js";
import { contentOf, leaves, lostFields, missingFrom, sameValue } from "../dist/kept.js";
import { assertAcceptable } from "../dist/guard.js";
import { cleanTallyResult, extractRecords } from "../dist/clean.js";
import { clearOfEdges, tallyRequestText } from "../dist/tally.js";
import { matches } from "../dist/search.js";
import { pairUp } from "../dist/accounts.js";
import { buildReturn } from "../dist/gst.js";
import { asItWas, undoChanges } from "../dist/changes.js";
import { keepChange, readChanges } from "../dist/undo.js";
import { companiesIn } from "../dist/finder.js";
import { currencyNote, inCurrency, pending, worldCurrency } from "../dist/currency.js";
import { foreignIn, tdlText, numberIn, masterList, voucherLines, ledgerMovements } from "../dist/reads.js";
import { childNodes, childText, keepVoucherDetails, keepDatedVersions, voucherDetails, linesToKeep, linesWithBankDate, linesWithBills, linesWithCostCentre, linesWithLedger, toNumber, unescapeXml } from "../dist/preserve.js";
import { validateArgs } from "../dist/validate.js";
import { financialYear, addContext, runForCompany, choosePeriod } from "../dist/context.js";
import { yearOf } from "../dist/numbering.js";
import { normalizeDate } from "../dist/dates.js";
import { checkImportResult, tools } from "../dist/tools.js";
import { render } from "../dist/templates.js";

const opts = { cleared: new Set(), canSetDiscount: false, items: [], billTypeGiven: new Set(), taxRemoved: false, isItemTool: false };
const line = (ledger, amount, more = "") =>
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${ledger}</LEDGERNAME><ISDEEMEDPOSITIVE>${amount < 0 ? "Yes" : "No"}</ISDEEMEDPOSITIVE><AMOUNT>${amount}</AMOUNT>${more}</ALLLEDGERENTRIES.LIST>`;
const bill = (name, amount, type = "Agst Ref") => `<BILLALLOCATIONS.LIST><NAME>${name}</NAME><BILLTYPE>${type}</BILLTYPE><BILLID>7</BILLID><AMOUNT>${amount}</AMOUNT></BILLALLOCATIONS.LIST>`;
const cheque = (no, amount, cleared = "20261212") =>
  `<BANKALLOCATIONS.LIST><INSTRUMENTDATE>20261209</INSTRUMENTDATE><BANKERSDATE>${cleared}</BANKERSDATE><NAME>id-${no}</NAME><TRANSACTIONTYPE>Cheque</TRANSACTIONTYPE><INSTRUMENTNUMBER>${no}</INSTRUMENTNUMBER><AMOUNT>${amount}</AMOUNT></BANKALLOCATIONS.LIST>`;
const centre = (name, amount) =>
  `<CATEGORYALLOCATIONS.LIST><CATEGORY>Primary Cost Category</CATEGORY><COSTCENTREALLOCATIONS.LIST><NAME>${name}</NAME><AMOUNT>${amount}</AMOUNT></COSTCENTREALLOCATIONS.LIST></CATEGORYALLOCATIONS.LIST>`;
const edit = (...lines) => `<ENVELOPE><VOUCHER DATE="20261210" VCHTYPE="Receipt" ACTION="Alter"><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>${lines.join("")}</VOUCHER></ENVELOPE>`;
const linesOf = (xml) => childNodes(/<VOUCHER [^>]*>([^]*)<\/VOUCHER>/.exec(xml)[1]).filter((n) => n.tag === "ALLLEDGERENTRIES.LIST");

const receipt =
  "<DATE>20261210</DATE><NARRATION>n</NARRATION>" +
  line("Customer", 100, bill("INV1", 100) + centre("Main", 100) + "<VATEXPAMOUNT>100.00</VATEXPAMOUNT>") +
  line("Bank", -98, cheque("000771", -98)) +
  line("Charges", -2);

test("an edit keeps the bill, cost centre, cheque and bank date it doesn't mention", () => {
  const out = keepVoucherDetails(edit(line("Customer", 100), line("Bank", -98), line("Charges", -2)), receipt, opts);
  assert.match(out, /<NAME>INV1<\/NAME><BILLTYPE>Agst Ref/);
  assert.match(out, /<BANKERSDATE>20261212/);
  assert.match(out, /000771/);
  assert.match(out, /<NAME>Main<\/NAME>/);
  assert.match(out, /<VATEXPAMOUNT>100\.00/);
  assert.doesNotMatch(out, /id-000771|BILLID/, "Tally's own ids are not sent back: one of them would clear the bank date");
});

test("a new amount moves with the bill, cheque and VAT figure", () => {
  const out = keepVoucherDetails(edit(line("Customer", 90), line("Bank", -88), line("Charges", -2)), receipt, opts);
  assert.doesNotMatch(out, />100(\.00)?</);
  assert.equal(childText(childNodes(linesOf(out)[0].inner).find((n) => n.tag === "BILLALLOCATIONS.LIST").inner, "AMOUNT"), "90");
  assert.match(out, /<VATEXPAMOUNT>90</);
});

test("lines keep the voucher's order, whatever order the edit uses", () => {
  const out = keepVoucherDetails(edit(line("Charges", -2), line("Bank", -98), line("Customer", 100)), receipt, opts);
  assert.deepEqual(linesOf(out).map((l) => childText(l.inner, "LEDGERNAME")), ["Customer", "Bank", "Charges"]);
});

test("the same ledger on two lines is paired by amount", () => {
  const before = line("Customer", 30, bill("A", 30)) + line("Customer", 70, bill("B", 70)) + line("Bank", -100);
  const out = keepVoucherDetails(edit(line("Customer", 70), line("Customer", 30), line("Bank", -100)), before, opts);
  for (const l of linesOf(out).slice(0, 2)) {
    const name = childText(childNodes(l.inner).find((n) => n.tag === "BILLALLOCATIONS.LIST").inner, "NAME");
    assert.equal(name, childText(l.inner, "AMOUNT") === "30" ? "A" : "B");
  }
});

test("two lines merged into one keep both bills and both cheques", () => {
  const before = line("Customer", 30, bill("A", 30)) + line("Customer", 70, bill("B", 70)) + line("Bank", -40, cheque("1", -40)) + line("Bank", -60, cheque("2", -60));
  const out = keepVoucherDetails(edit(line("Customer", 100), line("Bank", -100)), before, opts);
  assert.equal(out.split("<BILLALLOCATIONS.LIST>").length, 3);
  assert.equal(out.split("<BANKERSDATE>").length, 3);
});

test("a split that can't be kept with a new amount is refused", () => {
  const before = line("Customer", 100, bill("A", 30) + bill("B", 70)) + line("Bank", -100);
  assert.throws(() => keepVoucherDetails(edit(line("Customer", 80), line("Bank", -80)), before, opts), /Nothing was changed.*split over 2 bill references/);
});

test("a detail removed on purpose stays removed", () => {
  const out = keepVoucherDetails(edit(line("Customer", 100), line("Bank", -98), line("Charges", -2)), receipt, { ...opts, cleared: new Set(["customer|billName"]) });
  assert.doesNotMatch(out, /INV1/);
  assert.match(out, /<NAME>Main<\/NAME>/);
});

test("a narration-only edit sends the lines back only when a bank date would be lost", () => {
  assert.match(linesToKeep(receipt), /<BANKERSDATE>20261212/);
  assert.equal(linesToKeep(line("Customer", 100, bill("A", 100)) + line("Cash", -100)), undefined);
});

test("setting a bank date changes nothing else", () => {
  const out = linesWithBankDate(receipt, "bank", "20261220");
  assert.match(out, /<BANKERSDATE>20261220/);
  assert.doesNotMatch(out, /20261212/);
  assert.match(out, /000771/);
  assert.match(out, /INV1/);
  assert.doesNotMatch(linesWithBankDate(receipt, "Bank", ""), /BANKERSDATE/);
});

test("the after-edit check sees what matters", () => {
  const seen = voucherDetails(receipt).join("\n");
  for (const part of ["narration: n", "Agst Ref bill on Customer: INV1", "bank date on Bank: 20261212", "cost centre on Customer: Main"]) assert.ok(seen.includes(part), part);
});

test("changing the emirate keeps the rest of the address and older versions", () => {
  const old =
    "<LEDMAILINGDETAILS.LIST><APPLICABLEFROM>20250101</APPLICABLEFROM><STATE>Dubai</STATE></LEDMAILINGDETAILS.LIST>" +
    "<LEDMAILINGDETAILS.LIST><APPLICABLEFROM>20260101</APPLICABLEFROM><PINCODE>111</PINCODE><STATE>Dubai</STATE></LEDMAILINGDETAILS.LIST>";
  const out = keepDatedVersions("<LEDGER><LEDMAILINGDETAILS.LIST><APPLICABLEFROM>20261230</APPLICABLEFROM><STATE>Ajman</STATE></LEDMAILINGDETAILS.LIST></LEDGER>", old, "LEDMAILINGDETAILS.LIST", false);
  assert.match(out, /20250101/);
  assert.match(out, /<APPLICABLEFROM>20260101<\/APPLICABLEFROM><STATE>Ajman<\/STATE><PINCODE>111/);
  assert.doesNotMatch(out, /20261230/);
});

test("names with quotes and line breaks never reach a formula as they are", () => {
  assert.equal(tdlText("Khan"), '"Khan"');
  assert.equal(tdlText('Pipe 4"'), '("" + "Pipe 4" + $$StrByCharCode:34)');
  assert.doesNotMatch(tdlText("a\r\nb"), /[\r\n]/);
});

test("numbers are read as Tally writes them", () => {
  for (const [text, n] of [["-4600.00", -4600], ["1,200.50", 1200.5], ["50.00/Nos", 50], ["(-)308 Box", -308], ["", 0]]) assert.equal(numberIn(text), n);
});

test("text from Tally is decoded", () => assert.equal(unescapeXml("A &amp; B&#13;&#10;C"), "A & B\r\nC"));

const answer = (body) => `<ENVELOPE><BODY><DATA><COLLECTION>${body}</COLLECTION></DATA></BODY></ENVELOPE>`;

test("a ledger used twice in a voucher counts with both lines", () => {
  const v = `<VOUCHER><DATE>20261201</DATE><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME><VOUCHERNUMBER>1</VOUCHERNUMBER>${line("A", -100)}${line("A", -50)}${line("B", 150)}</VOUCHER>`;
  assert.equal(ledgerMovements("a", "1-Dec-2026", "1-Dec-2026").shape(answer(v)).DATA.ROW.AMOUNT, -150);
});

test("sales inside item lines are added only when the voucher needs them", () => {
  const item = "<ALLINVENTORYENTRIES.LIST><ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>100</AMOUNT></ACCOUNTINGALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST>";
  const total = (v) => voucherLines("1-Dec-2026", "1-Dec-2026").shape(answer(`<VOUCHER>${v}</VOUCHER>`)).DATA.ROW.ENTRY.reduce((s, e) => s + e.AMOUNT, 0);
  assert.equal(total(line("Customer", -100) + item), 0);
  assert.equal(total(line("Customer", -100) + line("Sales", 100) + item), 0);
});

test("a renamed ledger is known by its present name", () => {
  const out = masterList("Ledger", [{ name: "NAME" }]).shape(answer('<LEDGER NAME="NEW NAME LLC" RESERVEDNAME=""><LANGUAGENAME.LIST><NAME.LIST><NAME>Old Name</NAME></NAME.LIST></LANGUAGENAME.LIST></LEDGER>'));
  assert.equal(out.DATA.ROW.NAME, "NEW NAME LLC");
});

test("wrong or missing fields are refused", () => {
  const schema = tools.find((t) => t.name === "create_physical_stock").inputSchema;
  assert.throws(() => validateArgs("create_physical_stock", schema, { date: "01-12-2026", items: [{ stockItem: "x", qty: 4, unit: "Nos" }] }), /'items\[1\]\.qty' isn't a field.*'items\[1\]\.actualQty' is missing/);
  assert.equal(validateArgs("t", { type: "object", properties: { n: { type: "number" } } }, { n: "1,200" }).n, 1200);
});

test("financial years", () => {
  assert.deepEqual(financialYear("20240401", "20260315"), { from: "20250401", to: "20260331" });
  assert.deepEqual(yearOf("20260401", "20240401"), { from: "20260401", to: "20270331" });
  assert.deepEqual(yearOf("20261230", "20230101"), { from: "20260101", to: "20261231" });
});

test("every request names its company, and a posting its own year", async () => {
  choosePeriod(undefined);
  await runForCompany("A & B", { from: "20260401", to: "20270331" }, async () => {
    assert.match(addContext("<STATICVARIABLES></STATICVARIABLES>"), /<SVCURRENTCOMPANY>A &amp; B<.*20260401/);
    const post = addContext('<IMPORTDATA><REPORTNAME>Vouchers</REPORTNAME><VOUCHER VCHTYPE="J" ACTION="Create"><DATE>20250215</DATE></VOUCHER>');
    assert.match(post, /<SVFROMDATE TYPE="Date">20240401/);
  });
});

test("dates", () => {
  assert.equal(normalizeDate("2026-12-05"), "05-12-2026");
  assert.equal(normalizeDate("31/02/2026"), null);
});

test("every tool is described, listed in the manifest and documented", () => {
  const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(manifest.tools.map((t) => t.name).sort(), names);
  const docs = readFileSync("docs/TOOLS.md", "utf8");
  for (const t of tools) {
    assert.ok(t.description, t.name);
    assert.ok(docs.includes(`\`${t.name}\``), `${t.name} is missing from docs/TOOLS.md`);
    for (const r of t.inputSchema.required ?? []) assert.ok(t.inputSchema.properties[r], `${t.name}.${r}`);
  }
  assert.ok(JSON.stringify(tools).length < 130_000, "the tool list has grown too big");
});

test("versions agree", () => {
  const version = JSON.parse(readFileSync("package.json", "utf8")).version;
  assert.equal(JSON.parse(readFileSync("manifest.json", "utf8")).version, version);
  assert.equal(JSON.parse(readFileSync("package-lock.json", "utf8")).version, version);
  assert.ok(readFileSync("docs/tool-playbook.html", "utf8").includes(`v${version}<`));
});

test("every template used is there, and none is left over", () => {
  const code = readdirSync("src").map((f) => readFileSync(`src/${f}`, "utf8")).join("\n");
  const used = new Set([...code.matchAll(/render\(\s*"([^"]+)"/g)].map((m) => m[1]));
  for (const t of used) assert.ok(existsSync(`templates/${t}`), t);
  for (const t of readdirSync("templates")) assert.ok(used.has(t) || code.includes(t), `${t} isn't used`);
});

test("values are escaped in what is sent", () => {
  const xml = render("cancel-voucher.xml.njk", { tallyDate: "20261201", id: "5", voucherType: "A & B", narration: '<x> "q"' });
  assert.match(xml, /VCHTYPE="A &amp; B"/);
  assert.doesNotMatch(xml, /<x>/);
});

test("a foreign-currency amount counts at its value in the books", () => {
  assert.equal(toNumber("-$ 38135.91 @ ₹ 97.2606/$  = -₹ 3709121.62"), -3709121.62);
  assert.equal(toNumber("-$ 46512.54 @ ₹ 27.6548/$  = ₹ 1286295.64"), 1286295.64);
  assert.equal(toNumber("-$ 22938.36 @ ₹ /$  = ₹ 0.00"), 0);
  assert.equal(toNumber("$ 100.00 @ Rs. 85.60/$  = -Rs. 8,560.00"), -8560);
  assert.equal(toNumber("-1,200.50"), -1200.5);
  const read = masterList("Ledger", [{ name: "NAME" }, { name: "CLOSINGBALANCE", datatype: "amount" }]);
  const out = read.shape('<COLLECTION><LEDGER NAME="Buyer"><PCCLOSINGBALANCE>-$ 10.00 @ ₹ 85.00/$  = -₹ 850.00</PCCLOSINGBALANCE></LEDGER></COLLECTION>');
  assert.equal(out.DATA.ROW.CLOSINGBALANCE, -850);
});

const fx = (n, sign = "") => `${sign}$ ${n}.00 @ ₹ 85.00/$  = ${sign}₹ ${n * 85}.00`;
const export10 = line("Buyer", fx(10, "-"), bill("E1", fx(10, "-")) + `<VATEXPAMOUNT>${fx(10, "-")}</VATEXPAMOUNT>`).replace("No</ISD", "Yes</ISD") + line("Export", fx(10));

test("a line in another currency keeps its amount and rate, whichever figure the edit repeats", () => {
  for (const n of [10, 850]) {
    const out = linesOf(keepVoucherDetails(edit(line("Buyer", -n), line("Export", n)), export10, opts));
    assert.equal(childText(out[0].inner, "AMOUNT"), fx(10, "-"));
    assert.equal(childText(out[1].inner, "AMOUNT"), fx(10));
    assert.match(out[0].inner, /<NAME>E1</);
  }
  assert.doesNotThrow(() => keepVoucherDetails(edit("<NARRATION>x</NARRATION>"), export10, opts));
});

test("a new amount on such a line needs its currency", () => {
  assert.throws(() => keepVoucherDetails(edit(line("Buyer", -12), line("Export", 12)), export10, opts), /currency and exchangeRate/);
  const out = linesOf(keepVoucherDetails(edit(line("Buyer", fx(12, "-")), line("Export", fx(12))), export10, opts));
  assert.ok(!out[0].inner.includes("850"), "bill and VAT figure follow the new amount");
  assert.equal(childText(out[0].inner, "VATEXPAMOUNT"), fx(12, "-"));
});

test("the same value at another rate counts as a change", () => {
  const other = "-$ 8.50 @ ₹ 100.00/$  = -₹ 850.00";
  const out = linesOf(keepVoucherDetails(edit(line("Buyer", other), line("Export", other.replaceAll("-", ""))), export10, opts));
  assert.ok(!out[0].inner.includes("85.00/$"));
});

test("foreign amounts are read with their currency", () => {
  assert.deepEqual(foreignIn("-$ 38,135.91 @ ₹ 97.2606/$  = -₹ 3709121.62"), { symbol: "$", amount: -38135.91, text: "-$ 38,135.91" });
  assert.equal(foreignIn("100.125 KD @ 11.95 د.إ/KD  = 1196.49 د.إ").symbol, "KD");
  assert.equal(foreignIn("-500.00"), undefined);
});

test("world currencies come with their own decimals", () => {
  assert.deepEqual(["USD", "KWD", "JPY", "OMR"].map((c) => worldCurrency(c).decimals), [2, 3, 0, 3]);
  assert.equal(worldCurrency("XYZ"), undefined);
  assert.ok(Intl.supportedValuesOf("currency").every((c) => worldCurrency(c)?.name && worldCurrency(c)?.symbol));
});

// Tally's answers to the two questions asked about currencies.
async function withCurrencies(work) {
  const real = globalThis.fetch;
  const cur = (s, n, d, suffix = "No") => `<CURRENCY NAME="${s}"><MAILINGNAME>${n}</MAILINGNAME><DECIMALPLACES> ${d}</DECIMALPLACES><ISSUFFIX>${suffix}</ISSUFFIX></CURRENCY>`;
  globalThis.fetch = async (_url, init) => {
    const asked = Buffer.from(init.body).toString("utf16le");
    const body = asked.includes("<TYPE>Currency</TYPE>") ? cur("₹", "INR", 2) + cur("$", "US Dollar", 2) + cur("KD", "Kuwaiti Dinar", 3) + cur("kr", "Swedish Krona", 2, "Yes")
      : '<COMPANY NAME="Test"><CURRENCYNAME>₹</CURRENCYNAME></COMPANY>';
    return new Response(`<ENVELOPE><BODY><DATA><COLLECTION>${body}</COLLECTION></DATA></BODY></ENVELOPE>`);
  };
  try {
    return await runForCompany("Test", undefined, work);
  } finally {
    globalThis.fetch = real;
  }
}
const amounts = (xml) => [...xml.matchAll(/<AMOUNT>([^<]*)</g)].map((m) => m[1]);

test("amounts are written in the currency asked for", () => withCurrencies(async () => {
  const one = (cur, rate, n = 100) => inCurrency(edit(line("A", pending(-n, cur, rate)), line("B", pending(n, cur, rate)))).then(amounts);
  assert.deepEqual(await one("$", 85.6), ["-$ 100.00 @ ₹ 85.6/$  = -₹ 8560.00", "$ 100.00 @ ₹ 85.6/$  = ₹ 8560.00"]);
  assert.deepEqual(await one("USD", 85.6), await one("us dollar", 85.6));
  assert.equal((await one("KWD", 280, 1.125))[1], "KD 1.125 @ ₹ 280/KD  = ₹ 315.00");
  assert.equal((await one("kr", 8))[1], "100.00 kr @ ₹ 8/kr  = ₹ 800.00");
  assert.deepEqual(await one("INR"), ["-100", "100"]);
  await assert.rejects(one("$"), /exchangeRate is needed/);
  await assert.rejects(one("EUR", 90), /isn't a currency of this company/);
  await assert.rejects(one("$", 85, 1.005), /more decimals/);
}));

test("an invoice's rounding differences go to the party line", () => withCurrencies(async () => {
  const item = (n) => `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>I</STOCKITEMNAME><RATE>${n}/Nos</RATE><AMOUNT>${n}</AMOUNT></ALLINVENTORYENTRIES.LIST>`;
  const party = "<LEDGERENTRIES.LIST><LEDGERNAME>P</LEDGERNAME><ISPARTYLEDGER>Yes</ISPARTYLEDGER><AMOUNT>-0.99</AMOUNT><BILLALLOCATIONS.LIST><NAME>B</NAME><AMOUNT>-0.99</AMOUNT></BILLALLOCATIONS.LIST></LEDGERENTRIES.LIST>";
  const out = await inCurrency(edit(item(0.33), item(0.33), item(0.33), party), { currency: "$", exchangeRate: 85.65 });
  const all = amounts(out);
  assert.equal(Math.round(all.slice(0, 4).reduce((t, a) => t + toNumber(a), 0) * 100), 0);
  assert.equal(all[3], all[4], "the bill follows");
  assert.match(out, /<RATE>\$ 0\.33 = ₹ 28\.2645\/Nos</);
}));

test("reports say which currency they are in", () => withCurrencies(async () => {
  assert.match(await currencyNote(), /^Company: Test\. Amounts are in INR \(₹\)/);
}));

test("an answer without a result is a failure, not a success", async () => {
  assert.match(await checkImportResult({ RESPONSE: "Unknown Request, cannot be processed" }), /^Failed: Tally did not process/);
  assert.match(await checkImportResult({ RESPONSE: { CREATED: 0, ALTERED: 0 } }), /^Failed/);
  assert.match(await checkImportResult({ RESPONSE: { CREATED: 0, ALTERED: 1 } }), /^Success/);
});

test("a bank date goes out without stray characters between the tags", () => {
  const before = "<DATE>20261210</DATE>" + line("Bank", -100, cheque("1", -100)) + line("Customer", 100, bill("INV1", 100).replaceAll("><", ">\r\n   <"));
  const xml = render("alter-voucher-lines.xml.njk", { voucherType: "Receipt", id: "5", tallyDate: "20261210", lines: linesWithBankDate(before, "Bank", "20261215") });
  assert.doesNotMatch(xml, /&#1[03];/);
  assert.match(xml, /<NAME>INV1</);
});

const named = (...n) => n.map((DSPDISPNAME) => ({ DSPDISPNAME }));
const month = (dr, cr, cl) => ({ DSPDRAMT: { DSPDRAMTA: dr }, DSPCRAMT: { DSPCRAMTA: cr }, DSPCLAMT: { DSPCLAMTA: cl } });

test("reports come as plain rows with totals", () => {
  const tb = trialBalance({ ENVELOPE: { DSPACCNAME: named("Capital", "Cash"), DSPACCINFO: [{ DSPCLDRAMT: { DSPCLDRAMTA: null }, DSPCLCRAMT: { DSPCLCRAMTA: 100 } }, { DSPCLDRAMT: { DSPCLDRAMTA: -100 }, DSPCLCRAMT: { DSPCLCRAMTA: null } }] } });
  assert.deepEqual([tb.totalDebit, tb.totalCredit, tb.rows[1].debit], [100, 100, 100]);
  const bs = balanceSheet({ ENVELOPE: { BSNAME: [{ DSPACCNAME: { DSPDISPNAME: "Capital" } }, { DSPACCNAME: { DSPDISPNAME: "Assets" } }], BSAMT: [{ BSMAINAMT: 50 }, { BSMAINAMT: -50 }] } });
  assert.equal(bs.totalAssetsSide, bs.totalLiabilitiesSide);
  const flow = monthly({ ENVELOPE: { DSPPERIOD: "May", DSPACCINFO: month(-70, 30, -40) } }, "cash flow");
  assert.deepEqual(flow.rows, [{ month: "May", inflow: 70, outflow: 30, net: 40 }], "one month is still a list");
  assert.deepEqual(monthly({ ENVELOPE: { DSPPERIOD: ["April", "May"], DSPACCINFO: [month(3, 1, null), month(4, null, null)] } }, "count").totals, { vouchers: 7, cancelled: 1 });
  assert.equal(ratios({ ENVELOPE: { RATIONAME: ["Sundry Debtors", "(due till today)"], RATIOVALUE: ["5 Dr", null] } }).rows[1].name, "Sundry Debtors (due till today)");
  assert.throws(() => trialBalance({ ENVELOPE: { DSPACCNAME: named("A", "B"), DSPACCINFO: [{}] } }), /can't read safely/);
});

test("bills in another currency count at their value in the books", () => {
  const r = bills({ ENVELOPE: { BILLFIXED: [{ BILLPARTY: "A", BILLREF: "1" }, { BILLPARTY: "B", BILLREF: "2" }, { BILLPARTY: "C", BILLREF: "3" }], BILLCL: ["-$ 500.00 @ ₹ 85.60/$  = -₹ 42800.00", -100, "$ x"] } }, "receivable");
  assert.deepEqual([r.rows[0].amount, r.total, r.rows[2].amountInTally], [42800, 42900, "$ x"]);
  assert.match(r.notInTotal, /1 bills/);
});

test("receipts and payments add up to the closing balance", () => {
  const amt = (RPMAINAMT, RPSUBAMT) => ({ RPMAINAMT, RPSUBAMT });
  const r = receiptsAndPayments({ ENVELOPE: { DSPACCNAME: named("Opening Balance", "Bank Accounts", "Sales", "Shop", "Expenses", "Rent", "Closing Balance", "Bank Accounts"), RPAMT: [amt(-100, null), amt(null, -100), amt(-50, null), amt(null, -50), amt(30, null), amt(null, 30), amt(120, null), amt(null, -120)] } });
  assert.deepEqual([r.openingBalance, r.totalReceipts, r.totalPayments, r.closingBalance], [100, 50, 30, 120]);
  assert.deepEqual(r.payments, [{ group: "Expenses", amount: 30, details: [{ name: "Rent", amount: 30 }] }]);
});

test("names and bill numbers stay text", () => {
  const b = bills(cleanTallyResult({ ENVELOPE: { BILLFIXED: { BILLDATE: "1-Apr-25", BILLREF: "1.50", BILLPARTY: "007" }, BILLCL: "-10.00", BILLDUE: "1-Apr-25", BILLOVERDUE: "5" } }), "receivable");
  assert.deepEqual([b.rows[0].bill, b.rows[0].party, b.rows[0].amount], ["1.50", "007", 10]);
  assert.equal(extractRecords({ DATA: { ROW: [{ NAME: "1.50", N: 2 }] } })[0].NAME, "1.50");
  assert.deepEqual(JSON.parse(asText({ rows: [{ a: 1, b: null, c: "" }], total: 0 })), { rows: [{ a: 1 }], total: 0 });
});

test("what Tally didn't keep is found", () => {
  const sent = leaves("<NAME>X</NAME><ABBR>ZZV</ABBR><AMOUNT>-5</AMOUNT><QTY> 3 Nos</QTY><DATE>20260101</DATE><FLAG>No</FLAG>");
  assert.deepEqual(missingFrom(sent, leaves("<NAME>x</NAME><AMOUNT>-5.00</AMOUNT><QTY>3.00 Nos</QTY><DATE>20260101</DATE>")).map((l) => l.tag), ["ABBR"]);
  assert.ok(sameValue("$ 5.00 @ ₹ 85/$  = ₹ 425.00", "$ 5.00 @ ₹ 85.00/$ = ₹ 425.00"));
  assert.ok(!sameValue("INV-1", "INV-2") && !sameValue("20260101", "20260102"));
});

test("negative amounts and reversed dates are refused", () => {
  const schema = (n) => tools.find((t) => t.name === n).inputSchema;
  assert.throws(() => validateArgs("create_voucher", schema("create_voucher"), { voucherType: "Journal", date: "01-01-2026", debitLedger: "A", creditLedger: "B", amount: -5 }), /can't be negative/);
  assert.throws(() => validateArgs("get_vouchers", schema("get_vouchers"), { from: "31-01-2026", to: "01-01-2026" }), /wrong way round/);
});

test("a cost centre is added to the lines asked for, and nothing else changes", () => {
  const to = new Map([["rent", { costCentre: "Dubai", costCategory: "Primary Cost Category" }]]);
  const before = "<DATE>20261210</DATE>" + line("Rent", -100, "<VATEXPAMOUNT>-100.00</VATEXPAMOUNT>") + line("Bank", 100, cheque("9", 100).replace("id-9", "00000000-0000-4000-8000-000000000001") + bill("B", 100));
  const { lines, touched } = linesWithCostCentre(before, to, false);
  assert.deepEqual(touched, ["Rent"]);
  assert.match(lines, /<NAME>Dubai<\/NAME><AMOUNT>-100</);
  assert.equal(lines.match(/CATEGORYALLOCATIONS/g).length, 2, "one line only");
  assert.deepEqual(lostFields(before, "<DATE>20261210</DATE>" + lines, /^$/), []);
  assert.deepEqual(linesWithCostCentre(lines, to, true).touched, [], "a second run changes nothing");
  const other = line("Rent", -100, centre("Abu Dhabi", -100));
  assert.deepEqual(linesWithCostCentre(other, to, false).touched, [], "another cost centre stays");
  assert.match(linesWithCostCentre(other, to, true).lines, /Dubai/);
});

test("any field lost in a change is found", () => {
  assert.deepEqual(lostFields("<A>1</A><B>x</B><ALTERID>5</ALTERID>", "<A>1</A><ALTERID>6</ALTERID>", /^$/), ["b x"]);
});

test("long requests get blank space at regular places, and nothing else changes", () => {
  for (const extra of [0, 7, 40, 111]) {
    const xml = "<A>" + "x".repeat(extra) + "</A><L>" + "<ENTRY.LIST><NAME>Some name</NAME><AMOUNT>-12.50</AMOUNT></ENTRY.LIST>".repeat(3000) + "</L>";
    const out = clearOfEdges(xml);
    for (let edge = 32768; edge < out.length; edge += 32768) assert.equal(out.slice(edge - 40, edge + 40).trim(), "", "blank around " + edge);
    assert.equal(out.replace(/>\s+</g, "><"), xml, "nothing else changes");
  }
  assert.equal(clearOfEdges("<A>small</A>"), "<A>small</A>");
});

// A stand-in for Tally that knows a few records and keeps every write it is sent.
async function withPretendTally(work, { pinned = true } = {}) {
  const real = globalThis.fetch;
  const sent = [];
  const has = { Ledger: ["Bank", "Rent"], "Voucher Type": ["Journal"], Unit: ["Nos", "Box"], Group: ["Sundry Debtors"] };
  globalThis.fetch = async (_url, init) => {
    const asked = Buffer.from(init.body).toString("utf16le");
    const reply = (body) => new Response(`<ENVELOPE><BODY><DATA><COLLECTION>${body}</COLLECTION></DATA></BODY></ENVELOPE>`);
    if (asked.includes("<IMPORTDATA>")) {
      sent.push(asked);
      return new Response("<RESPONSE><CREATED>1</CREATED><ALTERED>0</ALTERED></RESPONSE>");
    }
    if (asked.includes("Company") && !asked.includes("<IMPORTDATA>")) return reply('<COMPANY NAME="Test"><NAME>Test</NAME></COMPANY>');
    const type = /<TYPE>([^<]*)<\/TYPE>\s*(?:<CHILDOF|<FETCH|<COMPUTE|<FILTER)/.exec(asked)?.[1] ?? /<COLLECTION[^>]*>\s*<TYPE>([^<]*)/.exec(asked)?.[1];
    if (type === "Voucher") return reply(asked.includes("$MasterID = 7") ? "<VOUCHER VCHTYPE=\"Journal\"><MASTERID> 7</MASTERID><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME></VOUCHER>" : "");
    return reply((has[type] ?? []).map((n) => `<X NAME="${n}"><NAME>${n}</NAME></X>`).join(""));
  };
  try {
    const run = () => work(async (body) => { try { await tallyRequestText(body); return ""; } catch (e) { return e.message; } });
    const result = pinned ? await runForCompany("Test", undefined, run) : await run();
    return { result, sent };
  } finally {
    globalThis.fetch = real;
  }
}
const importing = (...messages) =>
  `<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME></REQUESTDESC><REQUESTDATA>${messages.map((m) => `<TALLYMESSAGE>${m}</TALLYMESSAGE>`).join("")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const existing = (id, action, inner = "") => `<VOUCHER DATE="20261210" TAGNAME="MASTER ID" TAGVALUE="${id}" VCHTYPE="Journal" ACTION="${action}"><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>${inner}</VOUCHER>`;
const fresh = (date, ...lines) => `<VOUCHER VCHTYPE="Journal" ACTION="Create"><DATE>${date}</DATE><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>${lines.join("")}</VOUCHER>`;

test("an entry Tally would reject never leaves", async () => {
  const bad = [
    [existing(99999999, "Alter"), /no Journal with id 99999999/],
    [existing(99999999, "Cancel"), /no Journal with id/],
    [existing(99999999, "Delete"), /no Journal with id/],
    [existing(7, "Alter").replaceAll("Journal", "Payment"), /isn't a Payment/],
    [existing(7, "Alter").replace("MASTER ID", "Voucher Number"), /isn't pointed out/],
    [existing(7, "Alter").replace("20261210", ""), /no real date/],
    [fresh("", line("Rent", -5), line("Bank", 5)), /no real date/],
    [fresh("20260231", line("Rent", -5), line("Bank", 5)), /no real date/],
    [fresh("20261210"), /no lines/],
    [fresh("20261210", line("Rent", -5), line("Bank", 4)), /differ by 1/],
    [fresh("20261210", line("Nobody", -5), line("Bank", 5)), /Ledger 'Nobody' was not found/],
    ['<UNIT NAME="Nos of 12 Nos" ACTION="Create"><NAME>Nos of 12 Nos</NAME><BASEUNITS>Nos</BASEUNITS><ADDITIONALUNITS>Nos</ADDITIONALUNITS></UNIT>', /made of 'Nos' twice/],
    ['<UNIT NAME="Pcs" ACTION="Create"><NAME>Pcs</NAME><ORIGINALNAME>Pcs</ORIGINALNAME></UNIT>', /formal name 'Pcs' is its own symbol/],
    ['<LEDGER NAME="Bank" ACTION="Create"><NAME>Bank</NAME></LEDGER>', /already in Tally/],
    ['<LEDGER NAME="Gone" ACTION="Alter"><NAME>Gone</NAME></LEDGER>', /isn't in Tally/],
    ['<LEDGER NAME="Gone" ACTION="Delete"><NAME>Gone</NAME></LEDGER>', /isn't in Tally/],
    ['<LEDGER NAME="New" ACTION="Create"><NAME>New</NAME><PARENT>No Group</PARENT></LEDGER>', /Group 'No Group' was not found/],
  ];
  for (const [entry, why] of bad) {
    const { result, sent } = await withPretendTally((send) => send(importing(entry)));
    assert.match(result, why);
    assert.match(result, /^Nothing was sent/);
    assert.equal(sent.length, 0, entry);
  }
  const mixed = await withPretendTally((send) => send(importing(fresh("20261210", line("Rent", -5), line("Bank", 5)), existing(99999999, "Alter"))));
  assert.equal(mixed.sent.length, 0, "one bad entry holds back the whole request");
  const nowhere = await withPretendTally((send) => send(importing(existing(7, "Alter"))), { pinned: false });
  assert.match(nowhere.result, /which company/);
  assert.equal(nowhere.sent.length, 0);
});

test("good entries go through", async () => {
  const moved = '<INVENTORYENTRIESIN.LIST><ACTUALQTY>2 Nos</ACTUALQTY><AMOUNT>-10</AMOUNT></INVENTORYENTRIESIN.LIST>';
  for (const entry of [fresh("20261210", moved, line("Rent", -10)), existing(7, "Alter"), existing(7, "Delete"), fresh("20261210", line("Rent", -5), line("Bank", 5)), '<LEDGER NAME="New" ACTION="Create"><NAME>New</NAME><PARENT>Sundry Debtors</PARENT></LEDGER>', '<LEDGER NAME="Bank" ACTION="Alter"><NAME>Bank</NAME></LEDGER>']) {
    const { result, sent } = await withPretendTally((send) => send(importing(entry)));
    assert.equal(result, "");
    assert.equal(sent.length, 1, entry);
  }
});

const found = (o = {}) => ({ guid: "g", date: "20261210", type: "Payment", number: "5", party: "ABC Trading", narration: "Taxi to airport", reference: "R9", entries: [{ ledger: "Travel", amount: -50.25, bills: [], cheques: [], centres: [] }, { ledger: "Bank", amount: 50.25, bills: [{ name: "INV-7" }], cheques: [{ number: "000123", payee: "Uber" }], centres: [] }], ...o });

test("a voucher is found by anything on it", () => {
  for (const f of [{ text: "airport taxi" }, { text: "000123" }, { text: "inv-7 travel" }, { amount: 50.25 }, { amount: -50.25 }, { party: "abc" }, { ledger: "trav" }, { number: "5", voucherType: "payment" }, { minAmount: 50, maxAmount: 51 }]) assert.ok(matches(found(), f), JSON.stringify(f));
  for (const f of [{ text: "taxi hotel" }, { amount: 50.2 }, { party: "xyz" }, { voucherType: "Receipt" }, { minAmount: 51 }, { guids: ["h"] }]) assert.ok(!matches(found(), f), JSON.stringify(f));
});

test("bank lines are matched only when there is no doubt", () => {
  const e = (number, amount, cheque = "", date = "20261210", bankDate = "") => ({ v: found({ number, date }), amount, cheque, bankDate, several: false });
  const r = pairUp(
    [{ date: "20261212", amount: -100, description: "CHQ 801 PAID" }, { date: "20261212", amount: -75 }, { date: "20261213", amount: 40 }, { date: "20261214", amount: -9 }, { date: "20261211", amount: -20 }],
    [e("1", -100, "000801"), e("2", -100, "000999"), e("3", -75), e("4", -75), e("5", 40), e("6", -20, "", "20261210", "20261211"), e("7", 40, "", "20260101")],
    10
  );
  assert.deepEqual(r.sure.map(([, x]) => x.v.number), ["1", "5"]);
  assert.equal(r.already[0][1].v.number, "6");
  assert.equal(r.unsure[0].hits.length, 2, "two of 75 are left to the user");
  assert.deepEqual(r.onlyInBank.map((l) => l.amount), [-9]);
  assert.deepEqual(r.open.map((x) => x.v.number), ["2", "7"]);
});

test("part of what is On Account goes to bills, the rest stays", () => {
  const before = line("Customer", 650, bill("x", 650, "On Account")) + line("Bank", -650, cheque("1", -650));
  const out = linesWithBills(before, "Customer", [{ name: "A", amount: 500 }, { name: "B", amount: 100 }]);
  assert.deepEqual([...out.matchAll(/<BILLTYPE>([^<]*)<\/BILLTYPE>(?:<BILLID>7<\/BILLID>)?<AMOUNT>([^<]*)/g)].map((m) => m[1] + m[2]), ["Agst Ref500.00", "Agst Ref100.00", "On Account50.00"]);
  assert.throws(() => linesWithBills(before, "Customer", [{ name: "A", amount: 700 }]), /not enough/);
  assert.match(linesWithLedger(before, "Bank", "Cash & Co"), /<LEDGERNAME>Cash &amp; Co<.*INSTRUMENTNUMBER>1</s);
});

test("a voucher is put back as it was, without Tally's own keys", () => {
  const before = "<GUID>a</GUID><MASTERID>5</MASTERID><NARRATION>old</NARRATION>" + line("Rent", -5) + line("Bank", 5);
  const out = asItWas(before, "<NARRATION>new</NARRATION><REFERENCE>added</REFERENCE>");
  assert.match(out, /<NARRATION>old</);
  assert.match(out, /<REFERENCE><\/REFERENCE>/, "what was added is cleared");
  assert.doesNotMatch(out, /GUID|MASTERID/);
  keepChange({ id: "t1", at: new Date().toISOString(), company: "Test", action: "Alter", type: "Journal", number: "1", date: "20261210", masterId: 5, before });
  keepChange({ id: "t1", undone: "now" });
  const kept = readChanges().find((c) => c.id === "t1");
  assert.deepEqual([kept.before, kept.undone], [before, "now"]);
});

test("the GST return is worked out from the lines", () => {
  const books = [["Sales", "Sales Accounts"], ["Output IGST", "Duties & Taxes", 180], ["Output CGST", "Duties & Taxes", 90], ["Output SGST", "Duties & Taxes", 90], ["Input CGST", "Duties & Taxes"], ["Input SGST", "Duties & Taxes"], ["Purchases", "Purchase Accounts"]].map(([name, group, closing = 0]) => ({ name, group, opening: 0, closing }));
  const v = (o, items, lines) => ({ date: "20250510", type: "Sales", number: "1", cancelled: false, party: "P", gstin: "", place: "Kerala", own: "Kerala", country: "India", reference: "", referenceDate: "", value: 0, items, lines: lines.map(([ledger, amount]) => ({ ledger, amount, rate: 0 })), ...o });
  const item = (value, rate, taxability = "Taxable") => ({ hsn: "8414", name: "I", qty: 1, unit: "Nos", value, taxability, rate, cess: 0 });
  const r = buildReturn(
    [
      v({ gstin: "07ABCDE1234F1Z5", place: "Delhi", value: 1180 }, [item(1000, 18)], [["Sales", 1000], ["Output IGST", 180]]),
      v({ number: "2", value: 1180 }, [item(1000, 18)], [["Sales", 1000], ["Output CGST", 90], ["Output SGST", 90]]),
      v({ number: "3", country: "Korea", place: "" }, [item(500, 0, "Exempt")], [["Sales", 500]]),
      v({ type: "Purchase", gstin: "33ABCDE1234F1Z5" }, [], [["Purchases", -100], ["Input CGST", -9], ["Input SGST", -9]]),
      v({ number: "4", cancelled: true }, [item(9, 18)], [["Sales", 9]]),
    ],
    books, "20250501", "20250531", true
  );
  assert.equal(r.gstr3b["3.1(a) taxable outward supplies"].taxable, 2000);
  assert.equal(r.gstr3b["3.1(b) zero rated (exports)"].taxable, 500);
  assert.deepEqual(r.gstr3b["4(A)(5) all other credit"], { igst: 0, cgst: 9, sgst: 9, cess: 0 });
  assert.equal(r.gstr1["4 B2B"].invoices, 1);
  assert.deepEqual(r.gstr1["7 B2C others"], [{ place: "Kerala", rate: 18, taxable: 1000, igst: 0, cgst: 90, sgst: 90, cess: 0 }]);
  assert.match(r.check, /agrees/);
  assert.equal(r.toReview.length, 0);
});

test("companies are read from Tally's answer", () => assert.deepEqual(companiesIn('<COMPANY NAME="A &amp; B" RESERVEDNAME=""><COMPANY NAME="C">'), ["A & B", "C"]));

test("undo stops when the voucher was edited in Tally afterwards", async () => {
  const voucher = (narration, extra = "") => `<GUID>g</GUID><MASTERID>77</MASTERID><DATE>20261210</DATE><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME><VOUCHERNUMBER>4</VOUCHERNUMBER><NARRATION>${narration}</NARRATION>${extra}` + line("Rent", -5) + line("Bank", 5);
  let inTally = voucher("new");
  const ask = async () => `<ENVELOPE><VOUCHER X="1">${inTally}</VOUCHER></ENVELOPE>`;
  let saves = 0;
  const save = async () => (saves++, (inTally = voucher("old")), "Success: altered 1");
  const change = (id, after) => keepChange({ id, at: new Date().toISOString(), company: "Undo Co", action: "Alter", type: "Journal", number: "4", date: "20261210", masterId: 77, before: voucher("old"), after });

  change("u1", contentOf(voucher("new")));
  inTally = voucher("new", "<REFERENCE>typed by hand</REFERENCE>");
  const stopped = await undoChanges(["u1"], "Undo Co", ask, save);
  assert.deepEqual([stopped.undone, saves], [0, 0]);
  assert.match(stopped.problems[0], /edited in Tally after this change \(reference\)/);

  inTally = voucher("new").replace("<VOUCHERNUMBER>4<", "<VOUCHERNUMBER>5<") + "<ALTERID>99</ALTERID>";
  assert.equal((await undoChanges(["u1"], "Undo Co", ask, save)).undone, 1, "a new number or Tally's own marks are no edit");

  change("u2", undefined);
  inTally = voucher("new");
  assert.match((await undoChanges(["u2"], "Undo Co", ask, save)).problems[0], /isn't known/);
  assert.equal((await undoChanges(["u2"], "Undo Co", ask, save, undefined, true)).undone, 1, "only when told to");

  // Its number was given to another voucher after it was deleted.
  keepChange({ id: "u3", at: new Date().toISOString(), company: "Undo Co", action: "Delete", type: "Journal", number: "4", date: "20261210", masterId: 77, before: voucher("old") });
  const gone = async () => "<ENVELOPE></ENVELOPE>";
  const before = saves;
  const twice = await undoChanges(["u3"], "Undo Co", gone, save, undefined, false, async (type, number) => type === "Journal" && number === "4");
  assert.match(twice.problems[0], /another Journal has the number 4 now/);
  assert.equal(saves, before);
});

test("lines sent with an edit have to balance", async () => {
  const there = async () => `<COLLECTION><VOUCHER><MASTERID>5</MASTERID><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME></VOUCHER></COLLECTION>`;
  const xml = `<SVCURRENTCOMPANY>X</SVCURRENTCOMPANY><VOUCHER DATE="20261210" TAGNAME="MASTER ID" TAGVALUE="5" VCHTYPE="Journal" ACTION="Alter">${line("Rent", -5)}${line("Bank", 4)}</VOUCHER>`;
  await assert.rejects(assertAcceptable(xml, there), /differ by 1/);
});
