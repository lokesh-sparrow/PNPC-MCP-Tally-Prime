// Edits of vouchers with stock items, and the safety checks around writes.
import "./setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { childNodes, childText, keepNamedLists, keepVoucherDetails, linesToKeep, linesWithBills, newPartyHeader, voucherDetails, voucherFigures } from "../dist/preserve.js";
import { normalizeDateArgs } from "../dist/dates.js";
import { replaced } from "../dist/search.js";
import { toMoney, tools } from "../dist/tools.js";

const opts = { cleared: new Set(), canSetDiscount: true, items: [], billTypeGiven: new Set(), taxRemoved: false, isItemTool: true };
const led = (name, amount, more = "") => `<LEDGERENTRIES.LIST><LEDGERNAME>${name}</LEDGERNAME><AMOUNT>${amount}</AMOUNT>${more}</LEDGERENTRIES.LIST>`;
const batch = (amount, qty, { godown = "Main", name = "Primary Batch", more = "" } = {}) =>
  `<BATCHALLOCATIONS.LIST><GODOWNNAME>${godown}</GODOWNNAME><BATCHNAME>${name}</BATCHNAME>${more}<AMOUNT>${amount}</AMOUNT><ACTUALQTY> ${qty} Nos</ACTUALQTY><BILLEDQTY> ${qty} Nos</BILLEDQTY></BATCHALLOCATIONS.LIST>`;
const item = (name, amount, qty, batches = batch(amount, qty), more = "") =>
  `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>${name}</STOCKITEMNAME><RATE>100/Nos</RATE>${more}<AMOUNT>${amount}</AMOUNT><ACTUALQTY> ${qty} Nos</ACTUALQTY><BILLEDQTY> ${qty} Nos</BILLEDQTY>${batches}<ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${amount}</AMOUNT></ACCOUNTINGALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST>`;
const party = "<PARTYLEDGERNAME>Cust</PARTYLEDGERNAME>";
const edit = (...parts) => `<ENVELOPE><VOUCHER DATE="20261210" VCHTYPE="Sales" ACTION="Alter">${parts.join("")}</VOUCHER></ENVELOPE>`;
const inside = (xml) => childNodes(/<VOUCHER [^>]*>([^]*)<\/VOUCHER>/.exec(xml)[1]);
const amountOf = (xml, ledger) => childText(inside(xml).find((n) => childText(n.inner, "LEDGERNAME") === ledger)?.inner ?? "", "AMOUNT");
const batchesOf = (xml, name) => childNodes(inside(xml).find((n) => childText(n.inner, "STOCKITEMNAME") === name).inner).filter((n) => n.tag === "BATCHALLOCATIONS.LIST");
const LINKS = "<TRACKINGNUMBER>DN-12</TRACKINGNUMBER><ORDERNO>SO-3</ORDERNO><EXPIRYPERIOD>31-Dec-27</EXPIRYPERIOD>";

const invoice = party + item("A", 1000, 10) + led("Cust", -1130) + led("Output VAT", 50) + led("Freight", 80);

test("an item edit keeps the VAT and freight it doesn't mention when the items are the same", () => {
  const out = keepVoucherDetails(edit(party, item("A", 1000, 10), led("Cust", -1000)), invoice, opts);
  assert.deepEqual([amountOf(out, "Output VAT"), amountOf(out, "Freight"), amountOf(out, "Cust")], ["50", "80", "-1130"]);
});

test("VAT given again is used, and freight still stays", () => {
  const out = keepVoucherDetails(edit(party, item("A", 1000, 10), led("Cust", -1100), led("Output VAT", 100)), invoice, opts);
  assert.deepEqual([amountOf(out, "Output VAT"), amountOf(out, "Freight"), amountOf(out, "Cust")], ["100", "80", "-1180"]);
});

test("an item edit that would remove a ledger line is refused", () => {
  const more = (...tax) => () => keepVoucherDetails(edit(party, item("A", 2000, 20), led("Cust", -2000), ...tax), invoice, opts);
  assert.throws(more(), /Nothing was changed.*'Output VAT' 50, 'Freight' 80/);
  assert.throws(more(led("Output VAT", 100)), /'Freight' 80/);
  const plain = party + item("A", 1000, 10) + led("Cust", -1050) + led("Output VAT", 50);
  assert.throws(() => keepVoucherDetails(edit(party, item("A", 2000, 20), led("Cust", -2000)), plain, opts), /vatLedger/);
  assert.doesNotThrow(() => keepVoucherDetails(edit(party, item("A", 2000, 20), led("Cust", -2000)), plain, { ...opts, taxRemoved: true }));
  assert.doesNotThrow(() => keepVoucherDetails(edit(party, item("A", 2000, 20), led("Cust", -2100), led("VAT 5% new", 100)), plain, opts), "one tax ledger in place of another");
  const two = party + item("A", 1000, 10) + led("Cust", -1180) + led("CGST", 90) + led("SGST", 90);
  assert.throws(() => keepVoucherDetails(edit(party, item("A", 2000, 20), led("Cust", -2180), led("CGST", 180)), two, opts), /'SGST'/);
});

test("another kind of tax takes the old one's place, or is refused", () => {
  const with_ = (...lines) => party + item("A", 1000, 10) + led("Cust", -1180) + lines.join("");
  const go = (before, tax, o = {}) => keepVoucherDetails(edit(party, item("A", 1000, 10), led("Cust", -1000 - tax.reduce((t, [, a]) => t + a, 0)), ...tax.map(([l, a]) => led(l, a))), before, { ...opts, ...o });
  const two = with_(led("Output CGST", 90), led("Output SGST", 90));
  const igst = go(two, [["Output IGST", 180]]);
  assert.deepEqual(["Output CGST", "Output SGST", "Output IGST", "Cust"].map((l) => amountOf(igst, l)), ["", "", "180", "-1180"]);
  assert.throws(() => go(two, [["Excise Duty Tax", 50]]), /Nothing was changed.*'Output CGST' 90 and 'Output SGST' 90.*in their place or on top/);
  assert.throws(() => go(with_(led("Output IGST", 180)), [["Output CGST", 90]]), /in their place or on top/);
  const excise = go(with_(led("Excise Tax", 500)), [["Output VAT", 50]]);
  assert.deepEqual([amountOf(excise, "Excise Tax"), amountOf(excise, "Cust")], ["500", "-1550"]);
  const fees = go(with_(led("Output VAT", 50), led("Tax Filing Fees", 250)), [], { taxRemoved: true, notTax: new Set(["tax filing fees"]) });
  assert.deepEqual([amountOf(fees, "Output VAT"), amountOf(fees, "Tax Filing Fees"), amountOf(fees, "Cust")], ["", "250", "-1250"]);
});

test("moved to another party, the voucher's own bill covers the whole amount", () => {
  const bill = (name, type, amount) => `<BILLALLOCATIONS.LIST><NAME>${name}</NAME><BILLTYPE>${type}</BILLTYPE><AMOUNT>${amount}</AMOUNT></BILLALLOCATIONS.LIST>`;
  const go = (...bills) => keepVoucherDetails(edit("<PARTYLEDGERNAME>New</PARTYLEDGERNAME>", item("A", 1000, 10), led("New", -1000)), party + item("A", 1000, 10) + led("Cust", -1000, bills.join("")), opts);
  const billsOf = (xml) => childNodes(inside(xml).find((n) => childText(n.inner, "LEDGERNAME") === "New").inner).filter((n) => n.tag === "BILLALLOCATIONS.LIST").map((n) => [childText(n.inner, "NAME"), childText(n.inner, "AMOUNT")]);
  assert.deepEqual(billsOf(go(bill("N1", "New Ref", -600), bill("OLD", "Agst Ref", -400))), [["N1", "-1000"]]);
  assert.deepEqual(billsOf(go(bill("N1", "New Ref", -600), bill("N2", "New Ref", -400))), [["N1", "-600"], ["N2", "-400"]]);
  assert.throws(() => go(bill("N1", "New Ref", -300), bill("N2", "New Ref", -300), bill("OLD", "Agst Ref", -400)), /Pass billName/);
});

test("ledger lines alone are refused on a voucher with stock items", () => {
  assert.throws(() => keepVoucherDetails(edit(led("Cust", -5), led("Sales", 5)), invoice, { ...opts, isItemTool: false }), /has stock items/);
});

test("batch, tracking number, order and expiry stay", () => {
  const before = party + item("A", 1000, 10, batch(1000, 10, { name: "LOT-9", more: LINKS })) + led("Cust", -1000);
  for (const [amount, qty] of [[1000, 10], [2000, 20]]) {
    const out = keepVoucherDetails(edit(party, item("A", amount, qty), led("Cust", -amount)), before, { ...opts, items: [{ stockItem: "A", qty }] });
    const [b, ...others] = batchesOf(out, "A");
    assert.equal(others.length, 0);
    assert.deepEqual(["BATCHNAME", "TRACKINGNUMBER", "ORDERNO", "EXPIRYPERIOD", "AMOUNT"].map((t) => childText(b.inner, t)), ["LOT-9", "DN-12", "SO-3", "31-Dec-27", String(amount)]);
  }
  const moved = keepVoucherDetails(edit(party, item("A", 1000, 10, batch(1000, 10, { godown: "Two" })), led("Cust", -1000)), before, { ...opts, items: [{ stockItem: "A", qty: 10, godown: "Two" }] });
  assert.deepEqual(["GODOWNNAME", "BATCHNAME", "TRACKINGNUMBER"].map((t) => childText(batchesOf(moved, "A")[0].inner, t)), ["Two", "LOT-9", "DN-12"]);
});

test("a line split over batches stays split, or is refused", () => {
  const before = party + item("A", 1000, 10, batch(400, 4, { name: "LOT-1" }) + batch(600, 6, { name: "LOT-2" })) + led("Cust", -1000);
  const given = { ...opts, items: [{ stockItem: "A", qty: 10 }] };
  assert.deepEqual(batchesOf(keepVoucherDetails(edit(party, item("A", 1000, 10), led("Cust", -1000)), before, given), "A").map((b) => childText(b.inner, "BATCHNAME")), ["LOT-1", "LOT-2"]);
  assert.throws(() => keepVoucherDetails(edit(party, item("A", 2000, 20), led("Cust", -2000)), before, given), /split over 2 godowns or batches/);
});

test("discount and batch count for the item they are given on only", () => {
  const before = party + item("A", 900, 10, undefined, "<DISCOUNT>10</DISCOUNT>") + item("B", 900, 10, batch(900, 10, { name: "LOT-9" }), "<DISCOUNT>10</DISCOUNT>") + led("Cust", -1800);
  const change = (b) => keepVoucherDetails(edit(party, item("A", 900, 10), item("B", 1000, 10), led("Cust", -1900)), before, { ...opts, items: [{ stockItem: "A", qty: 10, discountPercent: 10, batchName: "X" }, { stockItem: "B", qty: 10, ...b }] });
  assert.throws(() => change({}), /'B' has a 10% discount/);
  assert.equal(childText(batchesOf(change({ discountPercent: 0 }), "B")[0].inner, "BATCHNAME"), "LOT-9");
});

test("a bill named again keeps its type and credit period", () => {
  const bill = (type, more = "") => `<BILLALLOCATIONS.LIST><NAME>INV1</NAME><BILLTYPE>${type}</BILLTYPE>${more}<AMOUNT>-1000</AMOUNT></BILLALLOCATIONS.LIST>`;
  const before = party + item("A", 1000, 10) + led("Cust", -1000, bill("Agst Ref", "<BILLCREDITPERIOD>30 Days</BILLCREDITPERIOD>"));
  const go = (o) => keepVoucherDetails(edit(party, item("A", 1000, 10), led("Cust", -1000, bill("New Ref"))), before, { ...opts, ...o });
  assert.match(go({}), /<BILLTYPE>Agst Ref<\/BILLTYPE><BILLCREDITPERIOD>30 Days/);
  assert.match(go({ billTypeGiven: new Set(["cust"]) }), /<BILLTYPE>New Ref/);
});

test("a narration edit on an item invoice keeps its bank date", () => {
  const paid = item("A", 1000, 10) + led("Bank", -1000, "<BANKALLOCATIONS.LIST><BANKERSDATE>20261212</BANKERSDATE><AMOUNT>-1000</AMOUNT></BANKALLOCATIONS.LIST>");
  assert.match(linesToKeep(paid), /<ALLINVENTORYENTRIES\.LIST>[^]*<BANKERSDATE>20261212/);
  assert.equal(linesToKeep(invoice), undefined);
});

test("another party brings its own details, and the old one's go", () => {
  const before = "<PARTYMAILINGNAME>Cust</PARTYMAILINGNAME><TRADERCONSVATTINNO>111</TRADERCONSVATTINNO><STATENAME>Dubai</STATENAME><BASICBUYERNAME>Us</BASICBUYERNAME>";
  const out = newPartyHeader(edit(party), before, { mailingName: "New & Co" }, true);
  assert.match(out, /<PARTYMAILINGNAME>New &amp; Co</);
  assert.match(out, /<TRADERCONSVATTINNO><\/TRADERCONSVATTINNO><?/);
  assert.match(out, /<STATENAME><\/STATENAME>/);
  assert.doesNotMatch(out, /BASICBUYERNAME/, "on a purchase the buyer is the company itself");
});

test("the after-edit check sees batches, discounts and figures", () => {
  const v = party + item("A", 900, 10, batch(900, 10, { name: "LOT-9", more: LINKS }), "<DISCOUNT>10</DISCOUNT>") + led("Cust", -900);
  const seen = voucherDetails(v).join("\n");
  for (const part of ["discount on A: 10%", "batch of A: LOT-9", "tracking number of A: DN-12", "order of A: SO-3", "expiry of A"]) assert.ok(seen.includes(part), part);
  assert.deepEqual(voucherFigures(v), ["A 10 Nos = 900", "Cust -900"]);
});

test("other component lists and number settings stay", () => {
  const old = "<MULTICOMPONENTLIST.LIST><COMPONENTLISTNAME>Export</COMPONENTLISTNAME><COMPONENTBASICQTY>1</COMPONENTBASICQTY></MULTICOMPONENTLIST.LIST>";
  const out = keepNamedLists("<STOCKITEM><MULTICOMPONENTLIST.LIST><COMPONENTLISTNAME>Primary</COMPONENTLISTNAME></MULTICOMPONENTLIST.LIST></STOCKITEM>", old, "MULTICOMPONENTLIST.LIST", "COMPONENTLISTNAME");
  assert.match(out, /Export[^]*Primary/);
  const series = "<VOUCHERNUMBERSERIES.LIST><NAME>Default</NAME><PREFILLZERO>Yes</PREFILLZERO><PREVENTDUPLICATES>No</PREVENTDUPLICATES></VOUCHERNUMBERSERIES.LIST>";
  const changed = keepNamedLists("<VOUCHERTYPE><VOUCHERNUMBERSERIES.LIST><NAME>Default</NAME><PREVENTDUPLICATES>Yes</PREVENTDUPLICATES></VOUCHERNUMBERSERIES.LIST></VOUCHERTYPE>", series, "VOUCHERNUMBERSERIES.LIST", "NAME");
  assert.equal(changed, "<VOUCHERTYPE><VOUCHERNUMBERSERIES.LIST><NAME>Default</NAME><PREVENTDUPLICATES>Yes</PREVENTDUPLICATES><PREFILLZERO>Yes</PREFILLZERO></VOUCHERNUMBERSERIES.LIST></VOUCHERTYPE>");
});

test("bills are settled to the currency's own decimals", () => {
  const before = led("Cust", 100.125, "<BILLALLOCATIONS.LIST><BILLTYPE>On Account</BILLTYPE><AMOUNT>100.125</AMOUNT></BILLALLOCATIONS.LIST>") + led("Bank", -100.125);
  const out = linesWithBills(before, "Cust", [{ name: "I1", amount: 50.375 }], 3);
  assert.match(out, />50\.375<[^]*>49\.750</);
});

test("tax is rounded the way people round it", () => {
  for (const [net, vat] of [[2.9, 0.15], [20.7, 1.04], [1000, 50], [0.09, 0]]) assert.equal(toMoney((net * 5) / 100, 100), vat);
});

test("every date field is put in one format", () => {
  const schema = (name) => tools.find((t) => t.name === name).inputSchema;
  for (const name of ["update_credit_note", "update_debit_note", "update_delivery_note", "update_receipt_note"]) {
    assert.equal(normalizeDateArgs(schema(name), { referenceDate: "2026-12-10" }).referenceDate, "10-12-2026", name);
  }
  assert.equal(normalizeDateArgs(schema("create_vouchers_batch"), { vouchers: [{ date: "31/12/2026" }] }).vouchers[0].date, "31-12-2026");
  assert.equal(normalizeDateArgs(schema("update_voucher"), { bankDetails: { bankDate: "" } }).bankDetails.bankDate, "", "empty takes it off");
});

test("a text change done twice changes once", () => {
  assert.equal(replaced("rent Dec", "rent", "office rent"), "office rent Dec");
  assert.equal(replaced("office rent Dec", "rent", "office rent"), "office rent Dec");
  assert.equal(replaced("a b a", "a", "c"), "c b c");
});

const serve = async (env, port, work) => {
  const child = spawn(process.execPath, ["dist/http-server.js"], { env: { ...process.env, PORT: String(port), TALLY_MCP_TOKEN: "", TALLY_READ_ONLY: "yes", ...env }, stdio: ["ignore", "ignore", "pipe"] });
  try {
    await new Promise((ok, no) => (child.stderr.on("data", (d) => /running/.test(d) && ok()), child.on("exit", () => no(new Error("the server stopped")))));
    await work(`http://127.0.0.1:${port}`);
  } finally {
    child.kill();
  }
};
const post = (url, body, headers = {}) =>
  fetch(url, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });

test("the web server without a token answers this computer only", () => serve({}, 39391, async (url) => {
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  assert.equal((await post(`${url}/mcp`, {}, { origin: "https://example.com" })).status, 403);
  const write = (args) => post(`${url}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "edit_vouchers", arguments: args } }).then((r) => r.text());
  for (const apply of [true, "true", "TRUE"]) assert.match(await write({ from: "01-12-2026", to: "02-12-2026", text: "x", narrationAdd: "y", apply }), /read-only/i, `apply ${apply}`);
}));

test("the web server's sign-in", () => serve({ TALLY_MCP_TOKEN: "right-token" }, 39392, async (url) => {
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  assert.equal((await post(`${url}/mcp`, {})).status, 401);
  assert.equal((await post(`${url}/register`, { redirect_uris: ["javascript:alert(1)"] })).status, 400);
  const { client_id } = await (await post(`${url}/register`, { redirect_uris: ["https://app.example.com/back"] })).json();
  const ask = (redirect_uri, state = "s", id = client_id) =>
    fetch(`${url}/authorize?${new URLSearchParams({ client_id: id, redirect_uri, state, code_challenge: "c", code_challenge_method: "S256", response_type: "code" })}`);
  assert.equal((await ask("https://evil.example.com/back")).status, 400);
  assert.equal((await ask("not a url")).status, 400);
  assert.equal((await ask("https://claude.ai/api/mcp/auth_callback", "s", "forgotten")).status, 200);
  const page = await (await ask("https://app.example.com/back", '"><script>x</script>')).text();
  assert.doesNotMatch(page, /<script>/);
  const login = (token) => post(`${url}/authorize`, { client_id, redirect_uri: "https://app.example.com/back", state: "s", code_challenge: "c", token });
  assert.match((await login("right-token")).headers.get("location"), /^https:\/\/app\.example\.com\/back\?code=/);
  for (let i = 0; i < 10; i++) await login("wrong");
  assert.equal((await login("right-token")).status, 429);
}));
