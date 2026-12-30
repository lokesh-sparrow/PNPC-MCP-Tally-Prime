# Tool Reference

All dates are `DD-MM-YYYY` unless stated otherwise. `2026-03-31`, `31/03/2026` and
`31-Mar-2026` are also accepted and converted; all-numeric dates are read day-first.
A date that isn't real (e.g. `31-02-2026`) is rejected before anything is sent to Tally.

## Read tools

| Tool | Args | Returns |
|---|---|---|
| `get_ledgers` | `query?` | All ledgers (name, parent group, closing balance, VAT TRN, VAT dealer type, state, country, GSTIN, PAN, GST registration type, GST type of supply, contact person), or — with `query` — a fuzzy-ranked shortlist of the closest-matching names (exact/prefix/substring, then a loose in-order character match for typos/abbreviations), capped to the top 20, best match first. GSTIN/PAN/GST registration type/GST type of supply are India-specific — a UAE company will have these blank and `trn`/`vatDealerType`/`state`/`country` populated instead, and vice versa. |
| `get_stock_items` | — | All stock items: name, parent group, closing balance, description, part number, costing method, GST type of supply, GST applicable (read-only — Tally computes this from the item's own GST configuration, it is never settable), plus `GSTDETAILS: {hsnCode, taxability, applicableFrom, isReverseChargeApplicable, gstIneligibleItc}` (or `null` if never set) — pulled from Tally's own date-versioned "GST Details" list (`$HSNCode`/`$Taxability`/`$IsReverseChargeApplicable`/`$GSTIneligibleITC`/`$ApplicableFrom` read from inside a `GSTDetails` `EXPLODE`, confirmed live — a flat Stock Item accessor for these always returns empty even when the item genuinely has them set). When an item has more than one dated GST Details entry, only the one with the latest `applicableFrom` is shown, not the full history. |
| `get_groups` | — | All account groups: name, parent |
| `get_voucher_types` | — | All configured voucher types: name, parent |
| `get_cost_centres` | — | All cost centres: name, parent |
| `get_vouchers` | `from`, `to`, `includeOptional?` | Day Book entries in the date range — a flat array of header rows (guid, date, voucher_type, voucher_number, reference, party_ledger, amount, narration), no line detail. Rebuilt on the same Voucher collection query `sync_vouchers_to_sql` uses. An earlier version called Tally's canned "Day Book" report directly and was confirmed live to silently ignore the date range entirely — returning the identical fixed set of vouchers regardless of the requested range, even for a year before the company's books start. Fixed by switching to the collection-based query, which does respect the range |
| `get_ledger_vouchers` | `ledgerName`, `from`, `to` | One ledger's opening balance, movements and closing balance; a ledger used on several lines of a voucher counts with all of them |
| `get_bill_ageing` | `side` (`receivable`/`payable`), `asOf`, `party?`, `agedFrom?` (`bill date`/`due date`), `buckets?` | Each customer's or supplier's balance split by age (0-30, 31-60, 61-90, over 90 days), the open bills behind it, and what isn't linked to a bill. Works for any past date |
| `get_bank_reconciliation` | `bankLedger`, `asOf`, `from?` | Balance as per books, entries the bank hasn't cleared, and the balance the bank statement should show |
| `get_uae_vat_return` | `from`, `to`, `emirateBy?` (`place of supply`/`company`) | VAT 201 working: standard-rated sales by emirate, reverse charge, expenses, net payable, and a list of entries that need a decision |
| `check_books` | `from`, `to` | Things worth checking in a period: possible duplicates, repeated or missing numbers, missing or wrong TRNs, cash or bank below zero, wrong-side balances, suspense, On Account entries, missing narrations |
| `search_vouchers` | `text?`, `amount?`, `minAmount?`, `maxAmount?`, `ledger?`, `party?`, `voucherType?`, `number?`, `from?`, `to?`, `limit?` | Finds vouchers by anything on them, such as words, amount, ledger, party, cheque or bill number |
| `get_statement_of_account` | `party`, `from`, `to` | Opening balance, every entry with a running balance, closing balance and open bills by age, for one customer, supplier or ledger |
| `get_profit_breakdown` | `from`, `to`, `by` (`month`/`cost centre`), `ledgerDetail?` | Income, expenses and profit side by side by month or by cost centre |
| `get_gst_return` | `from`, `to`, `invoices?` | India: a working for GSTR-1 and GSTR-3B from the invoices, compared with the tax ledgers, with an HSN summary and a list of entries that need a decision |
| `list_changes` | `limit?` | What this connector has posted, changed, deleted or cancelled in the company, newest first |
| `get_company_info` | — | Currently open company details |
| `get_profit_and_loss` | `from`, `to` | Income and expenses by ledger, opening and closing stock, and the net profit |
| `get_balance_sheet` | `asOf` | Balance Sheet as of a date, per group, with both totals |
| `get_trial_balance` | `from`, `to` | Trial Balance: debit and credit per group, with totals |
| `get_stock_summary` | `asOf` | Opening (start of the financial year) and closing quantity and value per item as of a date, with totals; items with nothing in stock are left out and counted |
| `get_bills_receivable` | `asOf` | Tally's own Bills Receivable list: open bills only, without receipts entered under a reference of their own. For what customers really owe use `get_bill_ageing` |
| `get_bills_payable` | `asOf` | Tally's own Bills Payable list: open credit bills only. For what is really owed use `get_bill_ageing` |
| `get_cash_flow` | `from`, `to` | Cash and bank month by month: inflow, outflow and net |
| `get_funds_flow` | `from`, `to` | Working capital month by month: opening, closing and increase |
| `get_ratio_analysis` | `from`, `to` | Tally's Ratio Analysis: working capital, turnover, profit percentages and more |
| `get_sales_register` | `from`, `to` | Sales vouchers month by month: totals and a running total |
| `get_purchase_register` | `from`, `to` | Purchase vouchers month by month: totals and a running total |
| `get_journal_register` | `from`, `to` | How many journals each month, and how many cancelled |
| `get_payment_register` | `from`, `to` | How many payments each month, and how many cancelled |
| `get_receipts_and_payments` | `from`, `to` | Opening balance, receipts and payments by group, and closing balance of cash and bank |
| `get_reorder_status` | `from`, `to` | Stock items with a reorder level configured, and how their quantity stands against it (`closingStock`, `onPurchaseOrder`, `onSaleOrder`, `reorderLevel`, `shortfall`, `minimumQty`, `requiredQty`). Tally's own report returns every stock item regardless of reorder setup — confirmed live on a 10,770-item company with no reorder levels configured at all, which returned a ~1.4MB all-null dump. This tool filters that down client-side to only rows where a reorder level is actually set; an empty `rows` array with a note means none are configured, not an error |
| `get_vat_liability_summary` | `from`, `to` | UAE VAT ledgers: opening balance, what was posted in the period and closing balance, with input, output and reverse charge for the period |
| `get_gst_liability_summary` | `from`, `to` | India GST ledgers: opening balance, what was posted in the period and closing balance, with input, output and reverse charge for the period |
| `get_audit_log` | `limit?` (default 50), `toolFilter?`, `writesOnly?`, `fromDate?`/`toDate?` (DD-MM-YYYY), `company?`, `format?` (`'json'`/`'summary'`) | Reads entries from the local append-only audit log (`audit.ts`) — every tool call through this server, read or write, with timestamp/args/outcome/company tag. `company` filters to entries tagged with that exact Tally company name. `format: 'summary'` returns a compact table + outcome counts instead of raw JSON, for handing to a reviewer. Entries older than 90 days are hard-deleted — see "Audit trail & permission scoping" below. |
| `get_health_check` | — | Attempts a real Company collection query and inspects the *shape* of the response, not just whether the HTTP call succeeded — a wrong port can still return `200 OK` from an entirely different service (Tally's own license server on port 9999 answers with an HTML status page) which would otherwise look like a working gateway. Reports `tallyUrl`, `gatewayReachable`, `companyOpen`, `connectionError`, `readOnlyMode`, `disabledTools`, `auditLogPath`. Always allowed regardless of read-only mode (it's in `READ_ONLY_TOOLS`). |
| `preview_write` | `toolName`, `args` | Builds the exact XML any write tool (`create_*`/`update_*`/`delete_*`/`set_bill_of_materials`) would send, without sending it — nothing touches Tally. Reuses that tool's own arg parsing and pre-checks (e.g. finding the exact voucher for `update_*`/`delete_voucher`), so the preview already reflects any refusal. Returns `{previewId, toolName, description, xml}` and stores the entry in-memory for 15 minutes. In `READ_ONLY_TOOLS` — a preview only makes the same read-only checks that tool makes first, so it works even when writes are blocked. |

## Write tools

Every `create_*`/`update_*`/`delete_*` tool below re-reads what it just wrote
straight back from Tally and appends the result as a `Verified in Tally: ...`
line — not just whether Tally accepted the request, but the actual field
values (or, for a delete, confirmation the record is really gone) as Tally
now has them. Ledger/stock item/master writes are checked field-for-field
against what was sent; voucher writes are checked ledger-leg-by-leg
(amount, cost centre, bill reference) and item-line-by-item-line (qty, rate,
amount). A `create_*` call with no `voucherNumber` (Tally auto-numbers it)
skips voucher verification and says so — there's no reliable key to look the
voucher back up by without one.

| Tool | Args | Effect |
|---|---|---|
| `confirm_write` | `previewId` | Sends a previously-built `preview_write` result to Tally, verbatim. The only tool that actually posts when a change went through preview first. Single-use — an already-confirmed or expired (15 min) `previewId` throws rather than reposting or silently reusing stale XML. |
| `create_ledger` | `name`, `oldName?`, `parent`, `openingBalance?`, `maintainBillWise?`, `costCentresApplicable?`, `trn?`, `email?`, `website?`, `phone?`, `mobile?`, `contactPerson?`, `gstin?`, `pan?`, `gstRegistrationType?`, `gstTypeOfSupply?`, `vatDealerType?`, `billCreditPeriod?`, `creditLimit?`, `address?`, `state?`, `country?`, `pincode?`, `mailingName?`, `addressApplicableFrom?`, `extraFields?` | Creates a new ledger, or (if `oldName` is passed) alters/renames an existing one. `maintainBillWise` is required for bill-wise `create_voucher` allocation to work. `gstin`/`pan`/`gstRegistrationType`/`gstTypeOfSupply` are India's tax fields — distinct from `trn`/`vatDealerType`, which are UAE-specific; a ledger normally uses one country's set or the other, not both. `costCentresApplicable` turns Tally's "Cost centres are applicable" on or off for the ledger. When altering, anything you leave out (opening balance and address included) stays as it is. Creating a ledger that already exists is refused, and so is altering one that doesn't. Every name and voucher number is checked before anything is sent, so a wrong one never leaves an entry under Tally's Import Exceptions. Address fields use Tally's `LEDMAILINGDETAILS.LIST` (a date-versioned list — `addressApplicableFrom` defaults to today if omitted, and is required internally for the address to actually persist). `country`/`state` are plain free text with no validation against a master list — match the company's existing convention rather than a formal name. `extraFields` (object) passes through any other native Tally ledger field by exact XML tag name — not validated. |
| `create_group` | `name`, `oldName?`, `parent` | Creates a new account group, or (if `oldName` is passed) renames/reparents an existing one instead. `parent: "Primary"` maps to an empty `<PARENT>` tag — Tally rejects the literal string "Primary" as a real group name. |
| `create_stock_group` | `name`, `parent` | Creates a new Stock Group (`<STOCKGROUP>` — distinct from `create_group`'s account `<GROUP>`). This is the category `create_stock_item`'s `group` field references; required before filing a stock item under a brand-new category. |
| `create_stock_item` | `name`, `group`, `unit`, `openingBalance?`, `openingRate?`, `description?`, `partNumber?`, `costingMethod?`, `hsnCode?`, `taxability?`, `gstDetailsApplicableFrom?`, `gstTypeOfSupply?`, `isReverseChargeApplicable?`, `gstIneligibleItc?`, `rateOfVat?`, `ignoreNegativeStock?`, `extraFields?` | Creates a new stock item. Same `"Primary"` handling as `create_group`. `costingMethod` is plain text matching Tally's own dropdown options exactly (e.g. `'Avg. Cost'`). `hsnCode`/`taxability`/`isReverseChargeApplicable`/`gstIneligibleItc` all write to the same entry in Tally's date-versioned GST Details list — same `GSTDETAILS.LIST`/`APPLICABLEFROM` pattern as `create_ledger`'s address, confirmed live (writing `<GSTDETAILS.LIST><APPLICABLEFROM>...<HSNCODE>...<TAXABILITY>...<ISREVERSECHARGEAPPLICABLE>...<GSTINELIGIBLEITC>...` and reading it back through the same nested list all round-tripped correctly); `gstDetailsApplicableFrom` defaults to today if any of those fields is set and it's omitted. `gstTypeOfSupply` ('Goods'/'Services') is a separate, flat item field, also confirmed live. `extraFields` is the same escape hatch as on `create_ledger`. |
| `create_unit` | `symbol`, `formalName?`, `decimalPlaces?` (default 0) **or** `baseUnit`+`additionalUnit`+`conversion` | Creates a Unit of Measure. Default is simple (`<UNIT>`, `ISSIMPLEUNIT=Yes`). Passing `baseUnit` switches to a compound unit (e.g. "Box of 12 Nos" — `ISSIMPLEUNIT=No`, `<BASEUNITS>`, `<ADDITIONALUNITS>`, `<CONVERSION>`) — a real Tally-exported XML shape, but both simple units referenced must already exist first. Required before referencing a unit that doesn't exist yet (fails with `Unit does not exist!` otherwise). **Verified:** a simple unit's symbol (and `baseUnit`/`additionalUnit`, which reference existing simple units' symbols) cannot contain whitespace — Tally rejects it with `Master name contains invalid characters`; this tool now checks client-side and throws before sending anything. A compound unit's own display name is unaffected and can contain spaces. |
| `create_currency` | `code?` (e.g. `USD`), `name?`, `symbol?`, `decimalPlaces?`, `decimalName?`, `symbolAfterAmount?` | Adds a currency to the company: any world currency by its three-letter code, or your own |
| `create_godown` | `name`, `parent?` | Creates a Godown/Location. Pass the parent's plain name, not a dotted path — `"MAIN LOCATION.DUBAI"` is invalid, `parent: "MAIN LOCATION"` + `name: "DUBAI"` is correct. |
| `create_cost_category` | `name`, `allocateToRevenue?` (default true), `allocateToNonRevenue?` (default true) | Creates a Cost Category (`<COSTCATEGORY>`) — a grouping of cost centres. |
| `create_cost_centre` | `name`, `category?`, `parent?` | Creates a Cost Centre (`<COSTCENTRE>`) for tagging voucher entries via `create_voucher`'s `debitCostCentre`/`creditCostCentre`/`costCentre` fields. `category` defaults to Tally's "Primary Cost Category" if omitted. |
| `set_bill_of_materials` | `stockItem`, `componentListName?` (default `"Primary"`), `basicQty?` (default 1), `unit?`, `components` (array of `stockItem`, `qty`, `unit`, `natureOfItem?`, `godown?`) | Attaches a Bill of Materials to an existing finished-goods `<STOCKITEM>` via `ACTION="Alter"` + a `<MULTICOMPONENTLIST.LIST>` (with `COMPONENTLISTNAME`, `COMPONENTBASICQTY`, and nested `MULTICOMPONENTITEMLIST.LIST` per component — `STOCKITEMNAME`, `ACTUALQTY`, `NATUREOFITEM`, `GODOWNNAME`). Pure convenience layer — doesn't move stock or post anything by itself; `create_stock_journal` still records the actual production. Verified live: attaches without error and causes no stock movement on the finished item or its components. `natureOfItem`'s four values (`Component`/`Co-Product`/`By-Product`/`Scrap`) were each checked against Tally's own BoM screen — all map to the matching "Type of Item" label there. **Note:** Tally's "Set Components List (Bill of Materials)" feature must be enabled for the company (Alter Stock Item screen → F12 → "Set Components List (Bill of Materials) in Stock Items" → Yes) before the Components field is visible at all — the write itself succeeds either way, but without this on, nothing shows it in Tally's UI. |
| `create_voucher_type` | `name`, `oldName?`, `parent`, `numberingMethod?`, `abbreviation?`, `preventDuplicates?`, `useAsManufacturingJournal?`, `extraFields?` | Creates a custom `<VOUCHERTYPE>` derived from a base type (e.g. `parent: "Payment"` for a new "Bank Payment" type, or `parent: "Stock Journal"` + `useAsManufacturingJournal: true` for a real Manufacturing Journal type — sets `<ASMFGJRNL>Yes</ASMFGJRNL>`) — or renames/reconfigures an existing one if `oldName` is passed. `parent` must be an exact existing voucher type name (check `get_voucher_types`). Verified: create, use in a real voucher end-to-end, rename via `oldName`, delete via `delete_master`. **Also verified:** a new custom type created without `numberingMethod` set can accept vouchers with a completely blank voucher number (not even `"1"`) — pass `numberingMethod: "Automatic"` explicitly, or you can only reference the resulting vouchers by date + empty-string voucher number. |
| `create_voucher` | `voucherType`, `date`, `voucherNumber?`, `reference?`, `narration?`, `debitLedger`/`creditLedger`/`amount` (2-leg) or `entries?` (N legs), `debitBillName?`, `debitBillType?`, `creditBillName?`, `creditBillType?`, `debitDescription?`, `creditDescription?`, `mode?`, `partyLedger?`, `voucherCostCentre?`, `buyerName?` | Creates a voucher (Payment, Receipt, Journal, Contra, ...) with 2 or more ledger lines. Pass `entries: [{ledgerName, amount, type: "debit"|"credit", billName?, billType?, costCentre?, costCategory?}]` for 3+ legs (e.g. one payment split across several expense ledgers) — validated client-side to balance before it ever reaches Tally. `debitBillType`/`creditBillType` is `"New Ref"` (open a new bill) or `"Agst Ref"` (settle an existing one by exact bill reference name) — only takes effect if the ledger has `maintainBillWise` enabled. `costCentre` needs a ledger with cost centres applicable — otherwise Tally would drop it silently, so the voucher is refused before posting and the ledger is named. `voucherCostCentre` (Accounting Invoice only) fills the invoice's "Cost Centre/Classes" box and puts that cost centre on every line whose ledger allows one, as Tally does when it is typed in by hand. `voucherNumber` overrides Tally's automatic numbering (normally omit it; pass it explicitly if a company's numbering series doesn't pick up correctly — confirmed live, a 'INV/2026/...' series silently restarted from '1'). `reference` maps to Tally's own voucher-level `<REFERENCE>` field (e.g. a supplier's bill number like `PI-061538`) — independent of `voucherNumber` and of the per-leg bill reference name/type. `debitDescription`/`creditDescription` (and `description` on each `entries` item) set Tally's built-in "Additional Descriptions for Ledgers" text — one array entry per line, shown under that ledger line. Confirmed live on a Journal: written through Tally's own `UserDescription` custom field and read back, regardless of voucher type. `mode` picks Tally's voucher entry mode — `"Accounting Invoice"` (with `partyLedger`) or `"As Voucher"`; see [Voucher entry modes](#voucher-entry-modes). `buyerName` sets the name printed in the voucher's Buyer (Bill to) box without touching the customer ledger — handy when many sales go against one shared ledger; see [Buyer name on a voucher](#buyer-name-on-a-voucher). |
| `create_vouchers_batch` | `vouchers` (array, same fields as `create_voucher` but `narration` is required and must be unique per `voucherType` across the batch), `chunkSize?` (default 10, max 50) | Posts many vouchers in one call for bulk work (e.g. hundreds of adjustment journals) where one-at-a-time posting is impractical. Splits into chunks and, after each chunk posts, runs one bulk query against Tally to confirm exactly which vouchers in that chunk actually exist now — this runs even if the post itself errored or timed out, since a client-side timeout doesn't mean Tally didn't still create some of them server-side; retrying blind risks duplicates. Matches by (`voucherType`, `narration`), not `voucherNumber` — **confirmed live that an explicit `voucherNumber` is not a reliable match key**: posting a Journal with one set had Tally silently reassign its own auto-series number instead, so matching on the requested number found nothing even though the voucher posted correctly; `reference` was tried next and also came back empty on read. `narration` is what's confirmed live to persist exactly as sent, hence the uniqueness requirement (two vouchers sharing `voucherType`+`narration` can't be told apart afterward and are rejected up front, not silently mismatched). Returns, per chunk, which vouchers were confirmed and which weren't, so a partial failure can be retried by resending only the ones that didn't land. Does not go through `preview_write`/`confirm_write` given the scale involved. Each voucher also accepts the same `debitDescription`/`creditDescription`, per-entry `description`, `mode` and `partyLedger` as `create_voucher`, plus an optional `buyerName` per voucher; each Accounting Invoice party's ledger is read once per batch. |
| `create_stock_journal` | `date`, `narration?`, `sources` (array of `stockItem`, `qty`, `rate`, `unit`, `godown?`, `batchName?`), `destinations` (same shape), `voucherType?` (default `"Stock Journal"`), `voucherNumber?` | Creates a Stock Journal (or Manufacturing Journal, via `voucherType`) voucher moving inventory from one or more source items to one or more destination items in a single voucher (multi-raw-material-in, multi-finished/by-product-out). Uses Tally's real native schema — separate `INVENTORYENTRIESIN.LIST` (destinations) / `INVENTORYENTRIESOUT.LIST` (sources), each looped, not the single-list pattern other voucher types use. To add labour or freight to what is produced, include it in the destination's rate |
| `create_sales_invoice` | `voucherType?`, `date`, `narration?`, `partyLedger`, `items` (`stockItem`, `qty`, `rate`, `unit`, `salesLedger`, `godown?`, `batchName?`, `discountPercent?`, `vatLedger?`, `vatRatePercent?`, `description?`), `vatLedger?`, `vatRatePercent?`, `billName?`, `billType?`, `voucherNumber?` | Creates a real item-invoice Sales voucher (Tally's Item Invoice mode). `voucherType` defaults to `Sales`; pass your own Sales-class type, e.g. `Tax Invoice` or `Credit Sales`, to post under it — confirmed live on a custom `Credit Sales` type. The same optional `voucherType` applies to `update_sales_invoice`, the purchase invoice tools, and the credit/debit note tools. Each item's optional `description` (one array entry per line) is printed under that stock line — confirmed live, including on an update, which replaces the lines. — `ALLINVENTORYENTRIES.LIST` per stock item line (each with its own nested `ACCOUNTINGALLOCATIONS.LIST` to a Sales ledger, optional per-line `DISCOUNT` and `BATCHALLOCATIONS.LIST`), plus one `LEDGERENTRIES.LIST` VAT line **per distinct (vatLedger, vatRatePercent) pair** across all items — so a multi-rate invoice gets multiple tax lines, each summed separately. Reverse-engineered from a real manually-created invoice. **Fixed (was a silent failure):** omitting `godown` on an item line used to fail silently (`CREATED:0`, `EXCEPTIONS:1`, no error text — Tally's own Import Exceptions report showed "Godown name in Item Allocations is missing/invalid") whenever the company had multi-godown tracking enabled. Every item line's `godown` is now resolved against a live query of the company's actual godowns: if there is exactly one, it's used automatically (same convenience as `batchName` defaulting to "Primary Batch"); if the company has two or more (e.g. Dubai/Sharjah/Ajman), `godown` is required on every line and the call fails up front naming the available godowns, rather than silently guessing and misallocating stock into the wrong location. **Also verified:** some Tally configurations stop auto-numbering item-invoice vouchers via the XML gateway entirely — the real error ("Voucher No. is missing") only surfaces through Tally's own Import Data UI, not the gateway response. If creation fails with a blank `EXCEPTIONS:1`, pass `voucherNumber` explicitly (check `get_vouchers` for the next free number of that type). **Dual-role deletion caveat:** a ledger or stock item used in only a Sales invoice, or only a Purchase invoice, deletes cleanly afterward. Using the **same** master in *both* a Sales and a Purchase item-invoice leaves it permanently returning `Cannot be deleted!` via the API, even at zero balance — not a permanent lock, **Company Data → Rewrite** inside Tally clears it. When deleting a voucher and a master it referenced together, delete the voucher first and confirm success before deleting the master — doing both in one parallel batch can race. |
| `update_sales_invoice` | Same fields as `create_sales_invoice`, plus required `voucherNumber` | Changes a Sales invoice in place instead of deleting and recreating it. The items you pass replace the old ones; what you don't mention stays: batches, tracking and order numbers, bill references, bank dates, tax and other ledger lines such as freight. If the item amounts change, pass the tax again (`vatLedger: ""` takes it off); an edit that would drop a ledger line is refused, naming the line. With a new party, the old party's name, address and tax number are replaced by the new one's. The other item `update_*` tools work the same way. |
| `create_purchase_invoice` | `voucherType?`, `date`, `narration?`, `partyLedger`, `items` (`stockItem`, `qty`, `rate`, `unit`, `purchaseLedger`, `godown?`, `batchName?`, `discountPercent?`, `vatLedger?`, `vatRatePercent?`), `vatLedger?`, `vatRatePercent?`, `billName?`, `billType?`, `voucherNumber?` | Buying-side mirror of `create_sales_invoice` — same shape with the debit/credit convention flipped (inward stock + expense/input-VAT increase = `ISDEEMEDPOSITIVE=Yes` + negative amount; creditor liability increase = `No` + positive amount). Verified against a real Purchase Accounts + Input VAT ledger, including a verified Stock Summary check (buy 100, sell 40 of the same item → closing balance 60, exactly right). Same multi-rate-tax-group, godown, voucherNumber, and dual-role deletion caveats as `create_sales_invoice` apply. |
| `update_purchase_invoice` | Same fields as `create_purchase_invoice`, plus required `voucherNumber` | Replaces an existing Purchase invoice's item lines in place. |
| `create_credit_note` | Same shape as `create_sales_invoice`; `billType` defaults to `"Agst Ref"` (vs. Sales's `"New Ref"`) | Creates a Sales-return Credit Note (`VCHTYPE="Credit Note"`). Sign convention mirrors Purchase's (structurally a reverse Sales entry). **Verified:** returning 5 units of a real stock item increased its book quantity by 5. Same godown/dual-role caveats as `create_sales_invoice` apply. |
| `update_credit_note` | Same fields as `create_credit_note`, plus required `voucherNumber` | Replaces an existing Credit Note's item lines in place. |
| `create_debit_note` | Same shape as `create_purchase_invoice`; `billType` defaults to `"Agst Ref"` | Creates a Purchase-return Debit Note (`VCHTYPE="Debit Note"`). Sign convention mirrors Sales's (structurally a reverse Purchase entry). **Verified:** returning 3 units decreased book quantity by 3. Same godown/dual-role caveats as `create_purchase_invoice` apply. |
| `update_debit_note` | Same fields as `create_debit_note`, plus required `voucherNumber` | Replaces an existing Debit Note's item lines in place. |
| `create_delivery_note` | `date`, `narration?`, `partyLedger`, `items` (`stockItem`, `qty`, `rate`, `unit`, `salesLedger`, `godown?`, `batchName?`, `discountPercent?`), `voucherNumber?` | Creates a Delivery Note (`VCHTYPE="Delivery Note"`, `OBJVIEW="Invoice Voucher View"`, `ISINVOICE=No`) — item-line dispatch of goods before/without a full Sales invoice. **Confirmed live:** the voucher type must be active in the company (a company-level toggle, same as `set_bill_of_materials`'s prerequisite) or the API reports `CREATED:1` for a voucher that shows in no report and isn't findable by `get_vouchers`/`delete_voucher`. Once active, both find it correctly — `get_ledger_vouchers` will still never show it, by design (it deliberately excludes inventory-classified vouchers). `godown` auto-fills only if this company has exactly one godown, same as `create_sales_invoice`; it's required if the company has more than one. **Also confirmed live:** can silently stop auto-numbering (blank `EXCEPTIONS:1`, real cause "Voucher No. is missing" only visible in Tally's own Import Data UI) — pass `voucherNumber` explicitly if this happens, same fix as the item-invoice types below. |
| `update_delivery_note` | Same fields as `create_delivery_note`, plus required `voucherNumber` | Replaces an existing Delivery Note's item lines in place. Same voucher-type-active and auto-numbering caveats. Matched by date + voucher number; refuses on a cross-type collision, same as every other `update_*` tool. **Confirmed live.** |
| `create_receipt_note` | `date`, `narration?`, `partyLedger`, `items` (`stockItem`, `qty`, `rate`, `unit`, `purchaseLedger`, `godown?`, `batchName?`, `discountPercent?`), `voucherNumber?` | Creates a Receipt Note (`VCHTYPE="Receipt Note"`) — the buying-side mirror of `create_delivery_note`, same voucher-type-active caveat. |
| `update_receipt_note` | Same fields as `create_receipt_note`, plus required `voucherNumber` | Replaces an existing Receipt Note's item lines in place. **Confirmed live.** |
| `create_sales_order` | `date`, `narration?`, `partyLedger`, `items` (`stockItem`, `qty`, `rate`, `unit`, `salesLedger`, `dueDate`, `godown?`, `batchName?`, `discountPercent?`), `orderNumber`, `voucherNumber?` | Creates a Sales Order (`VCHTYPE="Sales Order"`) — a future commitment to sell, no stock/ledger movement. **Confirmed live via a real manually-created Sales Order's own export:** the UI's "Order no." field is the voucher-level `REFERENCE` tag, independent of the voucher number; each item's Order No./Due Date live nested inside that item's `BATCHALLOCATIONS.LIST` (not direct `ALLINVENTORYENTRIES` fields as their names suggest) — omitting either fails with "Order No. is missing in Item Allocations"/"Due Date of Order is missing in Item Allocations" respectively. Tally silently reassigns its own voucher number for this voucher class ("Auto Retain" numbering) regardless of an explicit `voucherNumber` — check the real number via `get_vouchers` afterward. Same voucher-type-active prerequisite as `create_delivery_note`. |
| `update_sales_order` | Same fields as `create_sales_order`, plus required `voucherNumber` (the existing voucher's number to match by) | Replaces an existing Sales Order's item lines, party, and order number in place. **Confirmed live.** |
| `create_purchase_order` | `date`, `narration?`, `partyLedger`, `items` (`stockItem`, `qty`, `rate`, `unit`, `purchaseLedger`, `dueDate`, `godown?`, `batchName?`, `discountPercent?`), `orderNumber`, `voucherNumber?` | Creates a Purchase Order (`VCHTYPE="Purchase Order"`) — buying-side mirror of `create_sales_order`, same confirmed caveats. |
| `update_purchase_order` | Same fields as `create_purchase_order`, plus required `voucherNumber` | Replaces an existing Purchase Order's item lines, party, and order number in place. **Confirmed live.** |
| `create_sales_quotation` | `date`, `narration?`, `partyLedger`, `items` (`stockItem`, `qty`, `rate`, `unit`, `salesLedger`, `dueDate`, `godown?`, `batchName?`, `discountPercent?`), `orderNumber`, `voucherNumber?` | Creates a Sales Quotation (`VCHTYPE="Sales Quotation"`) — a pre-order price quote to a prospective customer, one step before `create_sales_order`. **Confirmed live:** Tally classifies this as an Order-class voucher (`PARENT` is `"Sales Order"` in `get_voucher_types`) and requires the same `orderNumber` (`REFERENCE`)/per-item `dueDate` as `create_sales_order` — omitting them fails silently (`EXCEPTIONS:1`, no error text in the raw response). Same voucher-type-active prerequisite as `create_delivery_note`. |
| `update_sales_quotation` | Same fields as `create_sales_quotation`, plus required `voucherNumber` | Replaces an existing Sales Quotation's item lines, party, and order number in place. **Confirmed live.** |
| `create_job_work_in_order` | `date`, `narration?`, `partyLedger`, `items` (`stockItem`, `qty`, `rate`, `unit`, `dueDate`, `godown?`, `batchName?`, `components`: array of `stockItem`, `qty`, `rate`, `unit`, `godown?`, `batchName?`), `orderNumber`, `voucherNumber?` | Creates a Job Work In Order (`VCHTYPE="Job Work In Order"`) — this company is the job worker, booking an order to process raw materials a customer will supply into a finished item delivered back. **Confirmed live via a real manually-created Job Work In Order's own export:** each item's component list lives nested two levels deep — `VOUCHERCOMPONENTLIST.LIST` inside `BATCHALLOCATIONS.LIST` inside `ALLINVENTORYENTRIES.LIST` — each component carrying its own `BATCHALLOCATIONS.LIST` with a `PARENTITEM` back-reference. No VAT/tax lines, no per-item ledger allocation — just one balancing party ledger entry for the total. Same voucher-type-active prerequisite and required `orderNumber`/`dueDate` as `create_sales_order`. |
| `update_job_work_in_order` | Same fields as `create_job_work_in_order`, plus required `voucherNumber` | Replaces an existing Job Work In Order's item lines (and their component lists), party, and order number in place. **Confirmed live.** |
| `create_job_work_out_order` | Same shape as `create_job_work_in_order` | Creates a Job Work Out Order (`VCHTYPE="Job Work Out Order"`) — mirror image: this company is the principal, sending raw materials (each item's `components`) out to a job worker and expecting a finished item back. Same nested structure as `create_job_work_in_order` with the accounting direction flipped (matching this connector's existing Sales-side vs Purchase-side sign convention). **Confirmed live:** creates cleanly with no exceptions. |
| `update_job_work_out_order` | Same fields as `create_job_work_out_order`, plus required `voucherNumber` | Replaces an existing Job Work Out Order's item lines (and their component lists), party, and order number in place. **Confirmed live.** |
| `create_material_in` | `date`, `narration?`, `partyLedger`, `items` (`stockItem`, `qty`, `rate`, `unit`, `godown?`, `batchName?`), `voucherNumber?` | Creates a Material In voucher (`VCHTYPE="Material In"`, `PERSISTEDVIEW="Multi Consumption Voucher View"`) — stock received back from a job worker, tracked via a `LEDGERENTRIES.LIST` party leg that does **not** balance against the inventory legs (both share the same sign — based on a real Tally-exported template for this exact shape; this is job-work memorandum tracking, not a real Dr/Cr pair). Verified live: stock quantity increases and the party ledger's balance stays unchanged. |
| `update_material_in` | Same fields as `create_material_in`, plus required `voucherNumber` | Replaces an existing Material In voucher's item lines in place. **Confirmed live.** |
| `create_material_out` | Same shape as `create_material_in` | Mirror of `create_material_in` (`VCHTYPE="Material Out"`, `INVENTORYENTRIESOUT.LIST`) — stock sent out to a job worker. Same verified-live behavior. |
| `update_material_out` | Same fields as `create_material_out`, plus required `voucherNumber` | Replaces an existing Material Out voucher's item lines in place. **Confirmed live.** |
| `create_rejections_in` | `date`, `narration?`, `items` (`stockItem`, `qty`, `rate`, `unit`, `godown?`, `batchName?`), `voucherNumber?` | Creates a Rejections In voucher (`VCHTYPE="Rejections In"`, `ALLINVENTORYENTRIES.LIST`, `ISDEEMEDPOSITIVE=Yes`) — goods rejected and returned to you, inventory-only, no ledger. Verified live: stock quantity increases. |
| `update_rejections_in` | Same fields as `create_rejections_in`, plus required `voucherNumber` | Replaces an existing Rejections In voucher's item lines in place. **Confirmed live.** |
| `create_rejections_out` | Same shape as `create_rejections_in` | Mirror of `create_rejections_in` (`VCHTYPE="Rejections Out"`, `ISDEEMEDPOSITIVE=No`) — goods rejected and sent outward. Same verified-live behavior. |
| `update_rejections_out` | Same fields as `create_rejections_out`, plus required `voucherNumber` | Replaces an existing Rejections Out voucher's item lines in place. **Confirmed live.** |
| `create_physical_stock` | `date`, `narration?`, `items` (`stockItem`, `actualQty`, `unit`, `godown?`, `batchName?`), `voucherNumber?` | Creates a Physical Stock voucher (`VCHTYPE="Physical Stock"`, `PERSISTEDVIEW="Invoice Voucher View"`, voucher-level `DIFFACTUALQTY=Yes`, `ISDEEMEDPOSITIVE=Yes`, no `RATE`/`AMOUNT`/`BILLEDQTY`) — updates the item's book quantity to match a physical count. **Bug found and fixed**: an earlier version of this template (`ISDEEMEDPOSITIVE=No` + a per-line `ISPHYSICALQTYENTERED` flag that doesn't actually exist for this purpose) corrupted the reported closing balance to a nonsensical negative number instead of the counted quantity. Rebuilt against a genuine Tally-exported XML template and re-verified: counting 95 of an item that had 100 in stock closed it at 95. Does not post any monetary write-off for the resulting shortage/excess value — use `create_voucher` separately for that. |
| `update_physical_stock` | Same fields as `create_physical_stock`, plus required `voucherNumber` | Replaces an existing Physical Stock voucher's counted lines in place. |
| `update_voucher` | `voucherType`, `voucherNumber`, `date`, `reference?`, `narration?`, `debitLedger`/`creditLedger`/`amount` **or** `entries?` (3+ legs, same shape as `create_voucher`), `debitDescription?`, `creditDescription?`, `mode?`, `partyLedger?`, `buyerName?` | Replaces the ledger entries/narration/`<REFERENCE>` of an existing voucher. **Matched by type + date + voucher number** — that combination must uniquely identify the voucher (confirm with `get_ledger_vouchers` first). What the edit doesn't mention stays as it is: narration, reference, buyer details, and each line's cost centre, bill reference, description and cheque details. Pass an empty value to remove one. The narration or another header detail can be changed on its own, without passing the lines. A line split over several bills or cost centres is kept when its amount is unchanged; if the amount changes, the edit is refused rather than guessing the split. When editing an Accounting Invoice, pass `mode: "Accounting Invoice"` and `partyLedger` again so the line VAT amounts and party details are rebuilt from the new lines (confirmed live that an edit without `mode` keeps the voucher in its existing mode). |
| `update_stock_journal` | Same fields as `create_stock_journal`, plus required `voucherNumber` | Replaces an existing Stock Journal's source/destination lines in place. |
| `update_stock_item` | `name`, `group?`, `unit?`, `description?`, `partNumber?`, `costingMethod?`, `hsnCode?`, `taxability?`, `gstDetailsApplicableFrom?`, `gstTypeOfSupply?`, `isReverseChargeApplicable?`, `gstIneligibleItc?`, `rateOfVat?`, `ignoreNegativeStock?`, `extraFields?` | Updates any subset of an existing stock item's fields — genuinely partial, same field coverage as `create_stock_item`, all optional except `name`. |
| `delete_stock_item` | `name` | Deletes a stock item (fails if it has transactions posted against it). |
| `delete_voucher` | `voucherType`, `voucherNumber`, `date` | Permanently deletes a voucher (true delete, no trace — distinct from Cancel). Matched the same way as `update_voucher`. |
| `set_bank_dates` | `bankLedger`, `entries` (`voucherType`, `voucherNumber`, `date`, `bankDate`, `guid?`) | Marks entries as cleared by the bank, up to 100 at a time, by setting their bank date. Nothing else on the vouchers changes |
| `cancel_voucher` | `voucherType`, `voucherNumber`, `date`, `narration?`, `guid?` | Cancels a voucher: it keeps its number but no longer affects the books, so an issued invoice leaves no gap in the series |
| `undo_changes` | `ids`, `overwriteLaterEdits` | Takes changes back: an edited or cancelled voucher becomes what it was, a deleted one is put back, a new one is removed. Stops if the voucher was edited in Tally afterwards |
| `edit_vouchers` | `find` (as in `search_vouchers`, or `guids`), `change` (`ledgerFrom`/`ledgerTo`, `narration`, `narrationFind`/`narrationReplace`, `narrationAdd`, `reference`), `from`, `to`, `apply?`, `limit?` | Makes the same change to many vouchers. Lists them first; `apply: true` saves, and every other field is compared afterwards |
| `match_bank_statement` | `bankLedger`, `lines` (array of `date`, `amount`, `reference?`, `description?`), `daysApart?`, `apply?` | Compares a bank statement with a bank ledger: matched, not sure, only on the statement, only in Tally. `apply: true` sets the bank dates of the matched lines; it never posts entries |
| `settle_bills` | `party`, `from`, `to`, `settle?` (array of `voucherType`, `voucherNumber`, `date`, `bills`), `apply?` | Puts receipts or payments left On Account against a party's open bills. Lists both sides first |
| `set_cost_centres_on` | `ledgers?`, `groups?`, `on?` (default true) | Turns cost centres on (or off) for many ledgers at once, by name or whole group, and for the company if they are off there |
| `assign_cost_centres` | `assignments` (array of `costCentre`, `ledgers?`, `groups?`), `from`, `to`, `voucherTypes?`, `replaceExisting?`, `voucherBox?`, `apply?`, `limit?` | Puts vouchers already in Tally under cost centres, by ledger: each line and the invoice's Cost Centre box. Lists the vouchers first; `apply: true` saves, and every other field is compared afterwards |
| `delete_master` | `collection`, `names` | Deletes one or more masters of any collection type (`LEDGER`, `GROUP`, `STOCKGROUP`, `STOCKITEM`, `VOUCHERTYPE`, `UNIT`, `GODOWN`, `COSTCATEGORY`, `COSTCENTRE`, ...) by exact name. |

### Options on many tools

- **`company`** — on every tool that reads or writes: which open company this one request is for. A posting stays with that company to the end, even if somebody switches company on Tally's screen meanwhile.
- **`optional`** — on every voucher tool: `true` saves an Optional voucher, which can be reviewed in Tally but doesn't affect the books. Update it with `optional: false` to make it regular. `get_vouchers` lists them with `includeOptional: true`.
- **`bankDetails`** (simple Payment or Receipt) or **`bank`** on a line of `entries` — cheque or transfer details: `transactionType`, `instrumentNumber`, `instrumentDate`, `bankName`, `payTo`, `upiId`, `bankDate`. Only a bank account can hold them.

### Party details on invoices and notes

The invoice, credit/debit note, delivery and receipt note tools, and
`create_voucher`/`update_voucher`, also take `reference`, `referenceDate`,
`buyerTrn`, `buyerState`, `buyerCountry`, `placeOfSupplyEmirate` and
`placeOfSupplyCountry`. On an update, `""` removes the one that is there.
`create_stock_item` and `update_stock_item` take `gstRate` and `gstCess` in percent.

### Voucher entry modes

TallyPrime enters an accounting voucher in one of three modes (Ctrl+H, "Change Voucher Mode" in the voucher screen). Each is stored differently, so each needs its own shape — read back live from real vouchers of each kind:

| Mode | Tool | What gets written |
|---|---|---|
| **Item Invoice** | `create_sales_invoice`, `create_purchase_invoice`, `create_credit_note`, `create_debit_note` (and their `update_*`) | Stock lines with the sales/purchase ledger inside each line, party and tax lines alongside. Pass `voucherType` for your own type (e.g. `Tax Invoice`, `Credit Sales`). |
| **Accounting Invoice** | `create_voucher` / `update_voucher` / `create_vouchers_batch` with `mode: "Accounting Invoice"` and `partyLedger` | Invoice view with plain ledger lines (no stock): party line first and marked as the party, every other line carrying its VAT assessable amount equal to its own amount, and the party's details copied from its ledger — buyer name, address, Emirate/state, country, VAT dealer type, and TRN for a Regular (VAT-registered) party only. This matches all 307 invoice-mode vouchers checked in a real company. Place of supply stays an explicit choice (`placeOfSupplyEmirate`/`placeOfSupplyCountry`). `partyLedger` must be one of the voucher's own lines. |
| **As Voucher** | `create_voucher` (and siblings) with `mode: "As Voucher"`, or no `mode` at all | Plain Dr/Cr voucher view. With `mode: "As Voucher"` the mode is recorded on the voucher; without `mode` nothing is stamped, which is right for Payment, Receipt and Contra. |

Some voucher types are set up for manual numbering. A Tax Invoice with no `voucherNumber` was rejected outright in a real company (`EXCEPTIONS:1`), while the same voucher with `voucherNumber` set posted. For types with automatic numbering, Tally ignores a requested number and uses the next one in its series.

### Buyer name on a voucher

`buyerName` (on `create_voucher`, `update_voucher`, `create_vouchers_batch`, `create_sales_invoice`/`update_sales_invoice` and `create_credit_note`/`update_credit_note`) sets the mailing name in the voucher's own Party Details — the Buyer (Bill to) box — without changing the party ledger. Leave it out and the ledger's mailing name is used, as before. An edit that leaves it out keeps it. Confirmed live on create, edit, bulk posting and item invoices: Tally stores the override on the voucher while the ledger and every other voucher on it stay unchanged.

### Vouchers that share a number

Vouchers of different types often share a number on the same date (a Payment 1 and a
Receipt 1). Every edit and delete finds the voucher by type, date and number, then
points Tally at that voucher's own internal id, so only that one can be touched. If two
vouchers of the *same* type share a number and date, nothing is changed and you are asked
to renumber one in Tally first.

### Audit trail & permission scoping

Every tool call — read or write — passes through `server.ts`'s
`CallToolRequestSchema` handler, which wraps `handleTool` with two things:

1. **Permission check** (`permissions.ts`, before `handleTool` even runs): if
   `TALLY_READ_ONLY=true` or `TALLY_PERMISSION_MODE=read_only` (either one —
   the former is what Claude Desktop's Extensions UI "Read-only mode" toggle
   sets via `manifest.json`'s `user_config.read_only_mode`; the latter is the
   string-form equivalent for HTTP/manual deployments), any tool not in
   `server.ts`'s `READ_ONLY_TOOLS` set is denied outright — never reaches
   `handleTool`, never builds XML, never touches Tally. `TALLY_DISABLED_TOOLS`
   (comma-separated exact names, also exposed as the "Disabled tools" field
   in the Extensions UI) denies specific tools regardless of mode.
2. **Audit logging** (`audit.ts`, after `handleTool` resolves or throws):
   appends one JSON line — `ts`, `tool`, `readOnly`, `outcome`
   (`success`/`error`/`denied`), `detail` (result text or error message,
   truncated to 500 chars), `durationMs`, `args`, `company` — to a local
   file, opened in append mode every time (`appendFileSync`). A logging
   failure is swallowed, not surfaced, so it can never block the underlying
   Tally operation. `get_audit_log` reads this file back for review from
   within the assistant itself.

   `company` is a best-effort tag: an in-memory cache updated whenever
   `get_company_info`, `get_health_check`, or `set_company` succeeds, not a
   live lookup before every call. Entries logged before the cache first
   learns a company name have `company: null`. All companies share one
   audit log file rather than one file per company.

   Once per server process start (`pruneAuditLog`, called from
   `createServer`), entries older than 90 days are permanently deleted by
   rewriting the file — this is a hard delete, not an archive, and it's the
   one case where the file is rewritten rather than only appended to. A
   long-lived process doesn't have to wait for a restart to benefit from
   this: after every write, a cheap file-size check (metadata only, no
   content read) also triggers the same 90-day prune if the file has grown
   past 50MB, so growth is bounded even between restarts.

This directly addresses the two original gaps (tight permission scopes,
append-only audit trail) an external reviewer flagged for write-back
operations against vouchers/ledgers.

## Context switching tools

| Tool | Args | Effect |
|---|---|---|
| `set_company` | `companyName` | Chooses the open company the next calls work on. Only this connector is affected: Tally's own screen doesn't change. The company must be open in Tally, otherwise nothing is done and the open ones are named. For a single request, pass `company` to that tool instead. |
| `set_period` | `from`, `to` | Chooses the period for later reads that have no dates of their own, such as ledger balances. Until one is chosen, they cover the financial year of the company's latest entry. Tally's own screen doesn't change. |

## SQL cache tools

| Tool | Args | Effect |
|---|---|---|
| `sync_to_sql` | — | Loads ledgers/groups/stock items into an in-memory SQL cache (PGLite), scoped to this session only |
| `sync_vouchers_to_sql` | `from`, `to` | Loads voucher headers (no line items) for one date range into the same cache — additive by date range, so calling it repeatedly for different chunks builds up full history within the session |
| `sync_voucher_items_to_sql` | `from`, `to` | Loads voucher inventory line items (stock item, qty, rate, amount, godown, batch) for one date range into the same cache — the raw data behind movement/godown/ageing analysis, since Tally has no exportable report for those (confirmed live against all 138 registered report names) and per-godown `$ClosingBalance`/`SVGODOWNNAME` scoping doesn't work either (confirmed live). Built on two levels of nested TDL `EXPLODE` (voucher → `AllInventoryEntries` → `BatchAllocations`), confirmed live safe and correct against known ground truth. |
| `sync_voucher_ledger_entries_to_sql` | `from`, `to` | Loads voucher ledger lines (ledger name, amount, cost centre, bill allocation) for one date range into the same cache — the piece `get_vouchers`/`sync_vouchers_to_sql` can't give you, since those only carry each voucher's overall total, not which ledgers it posted to. Reuses the same TDL template `verifyVoucherWrite` already relies on internally for post-write verification, now exposed for bulk historical queries. `amount` is signed (negative debit, positive credit, confirmed live against a real Sales invoice whose lines summed to zero) — the intended use is splitting a combined ledger's balance apart by voucher (e.g. a VAT ledger into Output vs Input via `GROUP BY ledger, voucher_type`), which the connector otherwise has no way to answer. `description` carries each line's "Additional Descriptions for Ledgers" text (several lines joined with ` | `, null when none) — each line is read separately from Tally, so a comma inside one survives. |
| `query_sql` | `sql` | Runs a read-only `SELECT` against that cache |

`get_profit_and_loss`, `get_stock_summary`, `get_balance_sheet`,
`get_trial_balance`, `get_vat_liability_summary`, and
`get_gst_liability_summary` populate six more tables automatically as a
side effect of being called — `profit_and_loss`, `stock_summary`,
`balance_sheet`, `trial_balance`, `vat_summary`, `gst_summary` — no
explicit sync tool for any of them.
Each call does a whole-table replace (`DELETE` then re-`INSERT`), so the
table always reflects only the most recent call to that report tool, not
accumulated history across multiple periods.

Tally sends its ready-made reports as names in one list and figures in others,
matched only by position. `src/statements.ts` turns them into plain rows with
totals. Lists that don't match in length are reported, never paired.

Fields that are empty in Tally are left out of a result.

**Deliberately not persisted, and not company-aware.** The cache is pure in-memory PGLite with no disk backing — it disappears when the process exits. This was a deliberate design choice, not an oversight: since one server instance can be pointed at many different client companies over the life of a session (`set_company`), and no cached row tracks which company it came from, persisting across restarts would risk silently mixing one client's cached data with the next. Re-sync after switching companies before running `query_sql` (or, for `profit_and_loss`/`stock_summary`, just re-call the report tool).

See [SQL_CACHE.md](./SQL_CACHE.md) for schema and examples.

After a write, the saved record is read back and compared with what was sent. The
result says `Checked: everything sent is in Tally.`, or names each detail Tally
did not keep.

Write tools return a plain-text summary: `Success. Created: N. ...` or
`Failed. Tally reported N error(s). ...` — always check the response text
before assuming a write succeeded, since Tally reports errors inside the XML
body rather than via HTTP status.

## Adding a new tool

1. Add an entry to the `tools` array in [`src/tools.ts`](../src/tools.ts)
   with a `name`, `description`, and JSON Schema `inputSchema`.
2. If the request needs new XML shape, add a `.xml.njk` file to
   [`templates/`](../templates/) and render it with `render(name, context)`
   from `src/templates.ts` (see the existing `report.xml.njk` /
   `create-ledger.xml.njk` for the two shapes: Export Data vs Import Data).
3. Add a case to the `switch` in `handleTool` in `src/tools.ts` that builds
   the XML and calls `tallyRequest`.
4. Run `npm run build` to type-check.
5. If it's a report you haven't used before, confirm the exact `REPORTNAME`
   string by checking what Tally calls it on-screen — see
   [TALLY_XML_GUIDE.md](./TALLY_XML_GUIDE.md).

## Currencies

The company's own currency is read from Tally, and each report says which one its
amounts are in. Entries in another currency count at the value Tally holds for
them, with the original amount shown beside it.

To post in another currency, say which one and the exchange rate: "invoice them
USD 500 at 3.6725". It works for vouchers, invoices, notes, orders and batches,
and a payment can mix currencies line by line. A currency the company doesn't
have yet can be added by its code with `create_currency` (USD, KWD, JPY and the
rest, each with its own number of decimals). The rate is always asked for, never
assumed. An edit keeps the currency and rate a voucher already has.
