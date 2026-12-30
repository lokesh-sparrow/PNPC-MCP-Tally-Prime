import { randomBytes } from "node:crypto";
import { addressOf, hasMoved, seenAt, locateTally, tallyAddress, tallyRequest, tallyRequestText, parseTallyResponse, buildCollectionXml, TallyConnectionError, TALLY_URL, CollectionField } from "./tally.js";
import { cleanTallyResult, extractRecords } from "./clean.js";
import { render } from "./templates.js";
import { syncAll, syncVouchers, syncVoucherItems, syncVoucherLedgerEntries, runSql, cacheProfitAndLoss, cacheStockSummary, cacheBalanceSheet, cacheTrialBalance, cacheVatSummary, cacheGstSummary, clearCache, setKnownCompany } from "./db.js";
import { readAuditLog, summarizeAuditLog, auditLogPath, setActiveCompany } from "./audit.js";
import { checkPermission, getPermissionStatus } from "./permissions.js";
import { toolText, fieldText } from "./brief.js";
import { lostFields, notKept, notKeptIn } from "./kept.js";
import { Assignment, assignCostCentres, setCostCentresOn } from "./costcentres.js";
import { listChanges, undoChanges } from "./changes.js";
import { gstReturn } from "./gst.js";
import { editVouchers, searchVouchers } from "./search.js";
import { matchStatement, profitBreakdown, settleBills, Settlement, statementOfAccount, StatementLine } from "./accounts.js";
import { asText, balanceSheet, bills, monthly, ratios, receiptsAndPayments, trialBalance } from "./statements.js";
import { companyCurrencies, currencyNote, findCurrency, inCurrency, label, moneyPlaces, pending, worldCurrency } from "./currency.js";
import { validateArgs } from "./validate.js";
import { markDates, normalizeDateArgs, normalizeDate } from "./dates.js";
import { isShared, addNote, rememberGodowns, godownThere, notes, sentWrite, chooseCompany, choosePeriod, requestCompany, sessionCompany, requestPeriod, financialYear, runForCompany, wantedGuid, withGuid, rememberSavedId, savedId } from "./context.js";
import { objectQuery, objectsIn, voucherHeaders, voucherLines, voucherItems, voucherNumbersOn, ledgerMovements, nameIs, tdlText, ReadRequest } from "./reads.js";
import { childNodes, childText, looksLikeTax, unescapeXml, keepVoucherDetails, keepDatedVersions, keepNamedLists, newPartyHeader, voucherDetails, voucherFigures, linesToKeep, linesWithBankDate } from "./preserve.js";
import { laterInSeries, nextNumber, alreadyPosted, yearOf } from "./numbering.js";
import { billAgeing, bankReconciliation, vatReturn, checkBooks, iso } from "./analysis.js";
import { listObjects, precheckWrite, missingMasters } from "./precheck.js";

const FIND = {
  text: { type: "string", description: "Words anywhere on the voucher: narration, party, ledger, bill, cheque number, reference." },
  amount: { type: "number", description: "Exact amount of any line or of the voucher." },
  minAmount: { type: "number" },
  maxAmount: { type: "number" },
  ledger: { type: "string", description: "Ledger name or part of it." },
  party: { type: "string", description: "Party name or part of it." },
  voucherType: { type: "string" },
  number: { type: "string", description: "Voucher number." },
};

export const tools = [
  {
    name: "get_ledgers",
    description:
      "Get ledgers (accounts) from TallyPrime. Omit query to get every ledger. Pass query to instead get a " +
      "fuzzy-ranked shortlist of the closest-matching ledger names — useful when you have a rough or partial " +
      "name (e.g. from a client document) and need Tally's exact spelling before creating a voucher or a new " +
      "ledger, without pulling and scanning the entire ledger list yourself. Matches on exact/prefix/substring, " +
      "then falls back to a loose in-order character match for abbreviations and typos (e.g. 'acme' finds 'ACME " +
      "Technology'). Returns at most the top 20 matches, ranked best first; an empty result means create the " +
      "ledger — nothing close enough exists yet. COSTCENTRESAPPLICABLE says whether the ledger accepts a cost " +
      "centre at all. Each ledger includes VATTINNUMBER, VATDEALERTYPE, STATE, and " +
      "COUNTRY (the values set via create_ledger's trn/vatDealerType/state/country fields, blank if never set), " +
      "plus GSTIN, PAN, GSTREGISTRATIONTYPE, GSTTYPEOFSUPPLY, and CONTACTPERSON (set via create_ledger's " +
      "gstin/pan/gstRegistrationType/gstTypeOfSupply/contactPerson fields — GSTIN/PAN/GSTREGISTRATIONTYPE are " +
      "India's fields, distinct from trn/VATDEALERTYPE which are UAE-specific; a company only uses one country's " +
      "set or the other, not both) — check the relevant ones before creating a " +
      "Sales/Purchase invoice (or Credit/Debit Note, Delivery/Receipt Note) for that party: Tally itself defaults " +
      "a new invoice's Buyer/Place-of-Supply details from the party ledger's own master data, so use these same " +
      "values for buyerTrn/buyerState/buyerCountry rather than leaving them blank or guessing. Only ask the user " +
      "to confirm instead of defaulting when the party has multiple registered delivery locations/addresses and " +
      "it's genuinely unclear which one applies to this specific transaction (confirmed live: a real customer " +
      "ledger can carry dozens of named addresses, and one invoice's Buyer address and Consignee/Ship-to address " +
      "can legitimately differ from both the ledger's default and each other).",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Rough or partial ledger name to fuzzy-match against. Omit to get the full ledger list instead.",
        },
      },
      required: [],
    },
  },
  {
    name: "get_stock_items",
    description:
      "Get all stock items from TallyPrime. Each item includes NAME, PARENT, CLOSINGBALANCE, plus DESCRIPTION, " +
      "PARTNUMBER, COSTINGMETHOD (e.g. 'Avg. Cost', 'FIFO'), GSTTYPEOFSUPPLY ('Goods'/'Services') — blank/empty " +
      "if never set on that item — and GSTAPPLICABLE (read-only: Tally computes this from the item's own GST " +
      "configuration, it cannot be set directly). Also includes GSTDETAILS: {hsnCode, taxability, applicableFrom, " +
      "isReverseChargeApplicable, gstIneligibleItc} (or null if no GST Details entry exists at all), taken from " +
      "Tally's own date-versioned GST Details list — set via create_stock_item's/update_stock_item's " +
      "hsnCode/taxability/isReverseChargeApplicable/gstIneligibleItc fields. When an item has more than one dated " +
      "entry (a rate/HSN change over time), this shows only the one with the latest applicableFrom, not the full " +
      "history.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_vouchers",
    description:
      "Get vouchers (Day Book) from TallyPrime filtered by date range. Returns a flat array of rows (guid, date, " +
      "voucher_type, voucher_number, reference, party_ledger, amount, narration) — headers only, no stock item or ledger " +
      "line detail (use get_ledger_vouchers or query_sql for that). Rebuilt on the same Voucher collection query " +
      "sync_vouchers_to_sql already uses: an earlier version called Tally's canned 'Day Book' report directly, " +
      "which was confirmed live to silently ignore the date range entirely (returning the same fixed set " +
      "regardless of what was requested, even for a year before the company's books start) — this version " +
      "correctly scopes to the requested range.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date in DD-MM-YYYY format" },
        to: { type: "string", description: "End date in DD-MM-YYYY format" },
        includeOptional: {
          type: "boolean",
          description: "Also list Optional vouchers, marked OPTIONAL: Yes. They are left out otherwise, as they aren't in the books.",
        },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_company_info",
    description: "Get the currently open company info from TallyPrime",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_profit_and_loss",
    description: "Get the Profit & Loss statement from TallyPrime for a date range",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date in DD-MM-YYYY format" },
        to: { type: "string", description: "End date in DD-MM-YYYY format" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_balance_sheet",
    description: "Get the Balance Sheet from TallyPrime as of a given date",
    inputSchema: {
      type: "object",
      properties: {
        asOf: { type: "string", description: "As-of date in DD-MM-YYYY format" },
      },
      required: ["asOf"],
    },
  },
  {
    name: "get_trial_balance",
    description: "Get the Trial Balance from TallyPrime for a date range",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date in DD-MM-YYYY format" },
        to: { type: "string", description: "End date in DD-MM-YYYY format" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_groups",
    description: "Get all account groups (e.g. Sundry Debtors, Fixed Assets) from TallyPrime",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_voucher_types",
    description: "Get all voucher types configured in TallyPrime (e.g. Payment, Sales, Journal)",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_cost_centres",
    description: "Get all cost centres from TallyPrime",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_stock_summary",
    description: "Get the Stock Summary report from TallyPrime as of a given date",
    inputSchema: {
      type: "object",
      properties: {
        asOf: { type: "string", description: "As-of date in DD-MM-YYYY format" },
      },
      required: ["asOf"],
    },
  },
  {
    name: "get_bills_receivable",
    description: "Get outstanding Bills Receivable from TallyPrime as of a given date",
    inputSchema: {
      type: "object",
      properties: {
        asOf: { type: "string", description: "As-of date in DD-MM-YYYY format" },
      },
      required: ["asOf"],
    },
  },
  {
    name: "get_bills_payable",
    description: "Get outstanding Bills Payable from TallyPrime as of a given date",
    inputSchema: {
      type: "object",
      properties: {
        asOf: { type: "string", description: "As-of date in DD-MM-YYYY format" },
      },
      required: ["asOf"],
    },
  },
  {
    name: "get_cash_flow",
    description:
      "Get the Cash Flow statement from TallyPrime for a date range — Tally's own canned report, reachable " +
      "directly via a plain Export Data request (confirmed live, unlike the VAT/GST return reports). Returns " +
      "Tally's native monthly-period breakdown shape (DSPPERIOD/DSPACCINFO arrays) as-is.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_funds_flow",
    description:
      "Get the Funds Flow statement from TallyPrime for a date range — Tally's own canned report, reachable " +
      "directly via a plain Export Data request. Returns Tally's native monthly-period breakdown shape as-is.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_ratio_analysis",
    description:
      "Get the Ratio Analysis report from TallyPrime for a date range (Working Capital, Current Ratio, Quick " +
      "Ratio, Inventory Turnover, Debtors/Creditors Turnover, and similar standard ratios) — Tally's own canned " +
      "report, reachable directly via a plain Export Data request. Returns Tally's native RATIONAME/value array " +
      "shape as-is.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_sales_register",
    description:
      "Get the Sales Register from TallyPrime for a date range — a month-by-month summary of Sales voucher " +
      "activity, Tally's own canned report reachable directly via a plain Export Data request. For individual " +
      "Sales voucher line detail (not just monthly totals), use get_vouchers or get_ledger_vouchers instead.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_purchase_register",
    description:
      "Get the Purchase Register from TallyPrime for a date range — a month-by-month summary of Purchase " +
      "voucher activity, same design as get_sales_register.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_journal_register",
    description:
      "Get the Journal Register from TallyPrime for a date range — a month-by-month summary of Journal voucher " +
      "activity, same design as get_sales_register.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_payment_register",
    description:
      "Get the Payment Register from TallyPrime for a date range — a month-by-month summary of Payment voucher " +
      "activity, same design as get_sales_register. For Receipt vouchers specifically, use " +
      "get_receipts_and_payments instead — Tally has no separate standalone 'Receipt Register' report reachable " +
      "this way (confirmed live: 'Could not find Report').",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_receipts_and_payments",
    description:
      "Get the Receipts and Payments report from TallyPrime for a date range — a cash/bank-ledger-wise view " +
      "combining Receipt and Payment activity, Tally's own canned report. This is the closest reachable " +
      "equivalent to a standalone Cash Book/Bank Book — Tally's actual 'Cash Book'/'Bank Book' menu reports are " +
      "not reachable via a plain Export Data request (confirmed live: 'Could not find Report'), even though " +
      "they're registered report names — for a single cash or bank ledger's own transaction history instead, " +
      "use get_ledger_vouchers with that ledger's name.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_reorder_status",
    description:
      "Get the Reorder Status report from TallyPrime for a date range — stock items with a reorder level " +
      "configured, and where their current quantity stands against it (closingStock, onPurchaseOrder, " +
      "onSaleOrder, reorderLevel, shortfall, minimumQty, requiredQty per row). Tally's own report returns every " +
      "stock item regardless of reorder setup (confirmed live: a 10,770-item company with no reorder levels " +
      "configured returned a ~1.4MB all-null dump) — this tool filters that down to only rows that actually have " +
      "a reorder level set, since that's the only subset the report can say anything useful about. An empty " +
      "rows array with a note means no items have a reorder level configured at all, not an error — use " +
      "get_stock_summary for a plain quantity view of every item regardless of reorder setup.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_vat_liability_summary",
    description:
      "Get a UAE VAT liability summary for a date range. Each row is a VAT ledger with its closing balance for " +
      "the period, classified as input/output/rcm/other — 'rcm' (reverse charge) is kept separate from plain " +
      "input/output because reverse-charge liability is the thing that's easily missed manually, even though it " +
      "nets to a wash for most businesses — tagged with how it was found — 'structural' (Tally's own " +
      "Type-of-duty/tax field is set to VAT on that ledger) or 'name_pattern' (matched Input/Output/Payable/" +
      "Receivable VAT naming). Both signals are used together, not one alone — confirmed live on real company " +
      "data that Tally's structural tag is precise but has near-zero recall: every properly-tagged ledger had a " +
      "zero balance, while the ledgers actually carrying real money were created without that tag set at all. " +
      "Not filtered by any particular parent group — real companies were confirmed to scatter these ledgers " +
      "across many different groups, not one standard group. netTotal sums all rows using Tally's own debit/" +
      "credit sign convention. Not Tally's canned VAT return report (confirmed live it isn't reachable via a " +
      "plain Export Data request) — reconstructed from ledger balances the same way get_profit_and_loss is. If " +
      "no matching ledgers exist, returns an explicit note instead of a bare zero — a company with no VAT " +
      "ledgers (not registered, or unrecognizable naming) is a different fact from a real zero liability period.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_gst_liability_summary",
    description:
      "Get an India GST liability summary for a date range. Same design as get_vat_liability_summary — each row " +
      "is a GST ledger (CGST/SGST/IGST, input/output/payable/receivable/RCM) with its closing balance for the " +
      "period, classified as input/output/rcm/other ('rcm' kept separate from input/output — reverse-charge " +
      "liability is the thing that's easily missed manually), tagged 'structural' (Tally's Type-of-duty/tax field = GST) or " +
      "'name_pattern' (matched Input/Output CGST/SGST/IGST or GST Payable/Receivable/RCM naming) — both signals " +
      "used together for the same reason: confirmed live that Tally's structural tag alone misses every ledger " +
      "with real activity in a real company file. Deliberately excludes generic expense ledgers that merely " +
      "mention GST in their name (a freight ledger, a GST write-off/ineligible-ITC ledger) — those aren't tax " +
      "liability lines and including them would misstate the position. netTotal sums all rows using Tally's own " +
      "debit/credit sign convention. Not a canned GSTR export — reconstructed from ledger balances. If no " +
      "matching ledgers exist, returns an explicit note instead of a bare zero.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date, DD-MM-YYYY" },
        to: { type: "string", description: "End date, DD-MM-YYYY" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_ledger_vouchers",
    description: "Get all voucher entries posted to a specific ledger within a date range",
    inputSchema: {
      type: "object",
      properties: {
        ledgerName: { type: "string", description: "Exact ledger name" },
        from: { type: "string", description: "Start date in DD-MM-YYYY format" },
        to: { type: "string", description: "End date in DD-MM-YYYY format" },
      },
      required: ["ledgerName", "from", "to"],
    },
  },
  {
    name: "create_ledger",
    description:
      "Create a new ledger (account) in TallyPrime, or rename/update an existing one by passing oldName",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of the new ledger, or the new name when renaming an existing one" },
        oldName: {
          type: "string",
          description:
            "Exact name of an existing ledger to alter/rename (optional). If provided, updates that ledger instead of creating a new one — pass the same value as 'name' to update parent/opening balance without renaming.",
        },
        parent: {
          type: "string",
          description: "Parent group, e.g. 'Sundry Debtors', 'Sundry Creditors', 'Bank Accounts'",
        },
        openingBalance: {
          type: "number",
          description:
            "Opening balance (optional). Defaults to 0 for a new ledger; when altering an existing one, omit it to leave its opening balance as it is.",
        },
        costCentresApplicable: {
          type: "boolean",
          description:
            "Tally's 'Cost centres are applicable' setting on this ledger. Must be on for any ledger line that carries a costCentre — Tally silently drops the cost centre otherwise. Turn it on for an existing ledger by passing oldName. Omit to leave it unchanged.",
        },
        maintainBillWise: {
          type: "boolean",
          description:
            "Enable bill-wise tracking on this ledger (required for create_voucher's Agst Ref / New Ref bill allocation to work). Almost always wanted for Sundry Debtors/Creditors party ledgers. Defaults to false/off.",
        },
        trn: {
          type: "string",
          description: "Tax Registration Number (UAE VAT TRN) for this party ledger, e.g. '100000000000003'.",
        },
        email: { type: "string", description: "Contact email for this ledger." },
        website: { type: "string", description: "Website for this ledger." },
        phone: { type: "string", description: "Landline phone number for this ledger." },
        mobile: { type: "string", description: "Mobile number for this ledger." },
        contactPerson: { type: "string", description: "Contact person's name for this ledger — distinct from the ledger/party name itself." },
        gstin: {
          type: "string",
          description:
            "India GSTIN (GST Identification Number) for this party ledger, e.g. '27ABCDE1234F1Z5'. This is India's equivalent of the UAE trn field, not an alias for it — set whichever applies to the company's country.",
        },
        pan: { type: "string", description: "India PAN (Permanent Account Number) for this party ledger, e.g. 'ABCDE1234F'." },
        gstRegistrationType: {
          type: "string",
          description:
            "India GST registration type for this party, e.g. 'Regular', 'Composition', 'Unregistered', 'Consumer'. Plain text matching Tally's own options — check an existing ledger or Tally's own dropdown if unsure of this company's exact wording.",
        },
        gstTypeOfSupply: {
          type: "string",
          description: "India GST type of supply for this ledger — 'Goods' or 'Services'. Confirmed live as a real, independently settable field.",
        },
        vatDealerType: {
          type: "string",
          description:
            "UAE VAT dealer type for this party ledger, e.g. 'Regular', 'Unregistered'. This is UAE's equivalent of India's gstRegistrationType, not an alias for it — set whichever applies to the company's country.",
        },
        billCreditPeriod: { type: "number", description: "Credit period in days for bill-wise settlement." },
        creditLimit: {
          type: "number",
          description: "Credit limit amount for this party ledger. Setting this also enables 'override credit limit' so the limit actually takes effect.",
        },
        address: {
          type: "array",
          items: { type: "string" },
          description: "Mailing address, one line per array entry (e.g. ['Office 12, Port Saeed', 'Deira']).",
        },
        state: {
          type: "string",
          description:
            "State/Emirate, e.g. 'Dubai'. Plain free text — Tally does not validate this against a master list, so match this company's existing convention (check get_company_info or an existing ledger) rather than a formal name.",
        },
        country: {
          type: "string",
          description:
            "Country, e.g. 'UAE'. Plain free text — Tally does not validate or normalize this (e.g. 'United Arab Emirates' is stored literally, not converted to 'UAE'), so match this company's existing convention (check get_company_info or an existing ledger) instead of guessing a formal name.",
        },
        pincode: { type: "string", description: "Postal/PIN code (optional — omit for countries that don't use one)." },
        mailingName: { type: "string", description: "Mailing name for the address, if different from the ledger name." },
        addressApplicableFrom: {
          type: "string",
          description:
            "Date in DD-MM-YYYY format from which this address is effective. Required by Tally for the address to actually persist (it's a date-versioned list internally) — defaults to today if any address field is set and this is omitted.",
        },
        extraFields: {
          type: "object",
          description:
            "Escape hatch for any other native Tally ledger field not covered above — pass exact Tally XML tag names as keys (e.g. {'LEDGERCONTACT': 'Ahmed'}). Not validated; use exact Tally field names from a master export.",
          additionalProperties: { type: "string" },
        },
      },
      required: ["name", "parent"],
    },
  },
  {
    name: "delete_master",
    description:
      "Delete one or more masters (ledger, group, stock item, voucher type, unit, godown, cost centre, etc.) from TallyPrime by name. " +
      "If a master was used in a voucher you're also deleting, delete the voucher first and confirm it succeeded before calling this — " +
      "doing both in the same parallel batch can race (the master delete reaching Tally before the voucher delete has committed), " +
      "confirmed live. If a ledger/stock item was used in both a Sales AND a Purchase item-invoice, it may return 'Cannot be deleted!' " +
      "permanently even with no transactions left — this is fixed by running Company Data → Rewrite in Tally itself (confirmed live), " +
      "not by retrying or sequencing.",
    inputSchema: {
      type: "object",
      properties: {
        collection: {
          type: "string",
          description:
            "Type of master to delete, as Tally's XML tag name, e.g. 'LEDGER', 'GROUP', 'STOCKITEM', 'VOUCHERTYPE', 'UNIT', 'GODOWN', 'COSTCATEGORY', 'COSTCENTRE'",
        },
        names: {
          type: "array",
          items: { type: "string" },
          description: "Exact name(s) of the master(s) to delete",
        },
      },
      required: ["collection", "names"],
    },
  },
  {
    name: "set_company",
    description:
      "Choose which open company the next tool calls work on. Applies to this connector only: what is selected on Tally's own screen doesn't change. The company must be open in Tally. For a single request, pass 'company' to that tool instead.",
    inputSchema: {
      type: "object",
      properties: {
        companyName: { type: "string", description: "Exact name of the company to make active, as it appears in Tally" },
      },
      required: ["companyName"],
    },
  },
  {
    name: "set_period",
    description:
      "Choose the reporting period for later reads that aren't given dates of their own, such as ledger balances. Until one is chosen, they cover the financial year of the company's latest entry. Applies to this connector only: the period on Tally's own screen doesn't change.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date in DD-MM-YYYY format" },
        to: { type: "string", description: "End date in DD-MM-YYYY format" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "create_voucher",
    description:
      "Create a new voucher (e.g. Payment, Receipt, Sales, Purchase, Journal) in TallyPrime. " +
      "Either pass debitLedger/creditLedger/amount for a simple 2-leg voucher, or pass 'entries' " +
      "for a voucher with 3+ lines (e.g. one payment split across several expense ledgers). " +
      "Normally omit voucherNumber and let Tally auto-number — but if Tally's numbering series doesn't pick up " +
      "correctly (confirmed live: a company on a 'INV/2026/...' series silently restarted from '1' instead of " +
      "continuing it), pass voucherNumber explicitly to force the value you want; check get_vouchers for the " +
      "correct next number first.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: {
          type: "string",
          description: "Voucher type, e.g. 'Payment', 'Receipt', 'Sales', 'Purchase', 'Journal'",
        },
        date: { type: "string", description: "Voucher date in DD-MM-YYYY format" },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number, overriding Tally's automatic numbering. Optional — omit to let Tally " +
            "assign the next number in its series.",
        },
        reference: {
          type: "string",
          description:
            "Free-text reference for this voucher, backed by Tally's voucher-level REFERENCE field (the same " +
            "field the 'Order no.' UI field on Order-class vouchers uses) — e.g. a supplier's bill/invoice number " +
            "like 'PI-061538' on a Payment or Journal settling that bill. Independent of voucherNumber and of any " +
            "per-leg bill reference name (debitBillName/creditBillName/entries[].billName), which is Tally's " +
            "separate bill-wise settlement mechanism, not this field.",
        },
        referenceDate: {
          type: "string",
          description: "Date for the reference above, in DD-MM-YYYY format (Tally's REFERENCEDATE field). Independent of the voucher's own date. Only meaningful if reference is also set.",
        },
        buyerTrn: {
          type: "string",
          description:
            "The buyer's TRN as it should appear on THIS voucher, when voucherType is a Sales-side accounting " +
            "document (e.g. a custom 'Tax Invoice' voucher type entered in Accounting Invoice mode — plain ledger " +
            "entries, no stock items) — Tally's TRADERCONSVATTINNO/BASICBUYERSSALESTAXNO fields, reverse-engineered " +
            "from a real such voucher. Only correct when the party ledger IS the buyer (Sales-class); for a " +
            "Purchase-class voucher the buyer is your own company instead, which this generic field does not " +
            "distinguish — use create_purchase_invoice's separate buyerTrn/supplierTrn for that case.",
        },
        buyerName: { type: "string", description: "Name to print in this voucher's Buyer (Bill to) box, when it should differ from the customer ledger's own name — Tally's per-voucher Party Details mailing name. The ledger itself is not changed. Useful when many sales are posted against one shared ledger (e.g. cash or card sales) but each invoice needs its own readable buyer name." },
        buyerState: {
          type: "string",
          description: "The buyer's Emirate/state on this voucher's Party Details (voucher-level STATENAME) — same Sales-class caveat as buyerTrn.",
        },
        buyerCountry: {
          type: "string",
          description: "The buyer's country on this voucher's Party Details (voucher-level COUNTRYOFRESIDENCE) — same Sales-class caveat as buyerTrn.",
        },
        placeOfSupplyEmirate: {
          type: "string",
          description: "UAE VAT Place of Supply Emirate for this voucher (Tally's EMIRATEPOS field) — for a standard domestic supply this is normally your own company's Emirate (check get_company_info).",
        },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country (Tally's PLACEOFSUPPLYCOUNTRY field), e.g. 'UAE'." },
        narration: { type: "string", description: "Narration / description for the voucher" },
        mode: { type: "string", enum: ["As Voucher", "Accounting Invoice"], description: "Tally's voucher entry mode (the 'Change Voucher Mode' choice in the voucher screen). 'Accounting Invoice' posts it as an invoice with plain ledger lines, the way invoice-mode Tax Invoices are entered — partyLedger is then required. 'As Voucher' posts the normal Dr/Cr voucher view and records that mode. Omit to post the normal voucher view without stamping a mode (right for Payment, Receipt, Contra). For Item Invoice (stock lines) use create_sales_invoice and its siblings instead." },
        voucherCostCentre: { type: "string", description: "Tally's 'Cost Centre/Classes' box at the top of an invoice screen — needs mode 'Accounting Invoice'. Fills the box and, as Tally itself does, allocates this cost centre to every line whose ledger has cost centres applicable (a line's own costCentre wins). Use this rather than setting costCentre line by line when the whole invoice belongs to one cost centre." },
        partyLedger: { type: "string", description: "The customer or supplier ledger the invoice is raised on — required with mode 'Accounting Invoice', and must be one of this voucher's own ledger lines (it's placed first and marked as the party, as Tally does)." },
        debitLedger: { type: "string", description: "Ledger name to debit (simple 2-leg mode; omit if using 'entries')" },
        creditLedger: { type: "string", description: "Ledger name to credit (simple 2-leg mode; omit if using 'entries')" },
        amount: { type: "number", description: "Amount of the transaction (simple 2-leg mode; omit if using 'entries')" },
        debitBillName: {
          type: "string",
          description:
            "Bill reference name to allocate the debit leg against, e.g. for a Payment settling a Purchase bill. Omit for vouchers with no bill-wise tracking.",
        },
        debitBillType: {
          type: "string",
          description:
            "'New Ref' to open a new bill (e.g. a Purchase/Sales invoice), or 'Agst Ref' to settle an existing one by its exact bill reference name (e.g. a Payment/Receipt against a prior invoice). Also accepts 'Advance' or 'On Account'. Defaults to 'New Ref' if debitBillName is set.",
        },
        creditBillName: { type: "string", description: "Same as debitBillName, for the credit leg." },
        creditBillType: { type: "string", description: "Same as debitBillType, for the credit leg." },
        debitCostCentre: { type: "string", description: "Cost centre to allocate the debit leg to (optional)." },
        creditCostCentre: { type: "string", description: "Cost centre to allocate the credit leg to (optional)." },
        debitDescription: {
          type: "array",
          items: { type: "string" },
          description:
            "Additional description lines for the debit leg — Tally's built-in 'Provide Additional Descriptions for Ledgers' " +
            "text shown in italics under that ledger line (one array entry per line, e.g. ['For Alpha Trading and', 'Beta Trading']). Optional.",
        },
        creditDescription: {
          type: "array",
          items: { type: "string" },
          description: "Same as debitDescription, for the credit leg.",
        },
        costCategory: {
          type: "string",
          description: "Cost category the cost centre belongs to. Defaults to 'Primary Cost Category'.",
        },
        entries: {
          type: "array",
          description:
            "For a voucher with more than 2 lines (e.g. one payment covering three expense ledgers): an array of " +
            "{ ledgerName, amount, type: 'debit'|'credit', billName?, billType?, costCentre?, costCategory?, description? }. " +
            "Debit and credit amounts must sum to the same total (Tally's double-entry rule) or the call fails " +
            "with a clear error before reaching Tally. When provided, this replaces debitLedger/creditLedger/amount entirely.",
          items: {
            type: "object",
            properties: {
              ledgerName: { type: "string" },
              amount: { type: "number" },
              type: { type: "string", enum: ["debit", "credit"] },
              billName: { type: "string" },
              billType: { type: "string" },
              costCentre: {
                type: "string",
                description:
                  "Cost centre for this line only. The ledger must have cost centres applicable. For an invoice's 'Cost Centre/Classes' box, use voucherCostCentre instead.",
              },
              costCategory: { type: "string" },
              description: { type: "array", items: { type: "string" }, description: "Additional description lines for this ledger line, one array entry per line." },
            },
            required: ["ledgerName", "amount", "type"],
          },
        },
      },
      required: ["voucherType", "date"],
    },
  },
  {
    name: "create_vouchers_batch",
    description:
      "Post many vouchers (Journal, Payment, Receipt, etc. — same shape as create_voucher, one entry per voucher) " +
      "in one call, for bulk work where posting one at a time is impractical (e.g. hundreds of balance-" +
      "confirmation adjustment journals). Internally splits into chunks (default 10, max 50 — Tally's own gateway " +
      "has a 10-second timeout per request, and a bigger single import risks silently exceeding it) and, after " +
      "each chunk posts, runs ONE bulk query to confirm exactly which vouchers in that chunk actually exist in " +
      "Tally now — this always runs, even if the post itself errored or timed out, because a client-side timeout " +
      "does not mean Tally didn't still create some or all of them server-side; retrying without checking first " +
      "risks posting duplicates. Verification matches each voucher back by (voucherType, narration) — NOT " +
      "voucherNumber, confirmed live to be unreliable even when set explicitly (Tally silently reassigned its own " +
      "auto-series number instead for a Journal voucher); reference was tried next and also came back empty on " +
      "read. narration is what's confirmed live to persist exactly as sent, so it's REQUIRED and must be non-" +
      "empty on every voucher, and must be unique per voucherType across the whole batch — two vouchers sharing " +
      "the same (voucherType, narration) can't be told apart afterward and are rejected up front as invalid " +
      "rather than silently mismatched (e.g. embed each row's own reference/id in the narration text). The " +
      "result names exactly which vouchers were confirmed and which were not, per chunk, so a partial failure " +
      "can be retried by resending only the ones that didn't land — never blindly resend the whole batch. Does " +
      "not go through preview_write/confirm_write given the scale involved; sending a small batch (2-3 vouchers) " +
      "first to confirm shape/ledger names before a large run is recommended.",
    inputSchema: {
      type: "object",
      properties: {
        vouchers: {
          type: "array",
          description: "One entry per voucher, same fields as create_voucher — narration is required here and must be unique per voucherType across the batch (see the tool description).",
          items: {
            type: "object",
            properties: {
              voucherType: { type: "string", description: "Voucher type, e.g. 'Payment', 'Receipt', 'Journal'" },
              date: { type: "string", description: "Voucher date in DD-MM-YYYY format" },
              voucherNumber: { type: "string", description: "Optional, same as create_voucher — NOT used for verification here (confirmed live unreliable, see narration instead). Omit to let Tally auto-number." },
              reference: { type: "string", description: "Free-text reference (Tally's voucher-level REFERENCE field)." },
              referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
              narration: { type: "string", description: "Required and must be non-empty — the key this tool uses to confirm a voucher posted. Must be unique per voucherType across the batch." },
              mode: { type: "string", enum: ["As Voucher", "Accounting Invoice"], description: "Tally's voucher entry mode (the 'Change Voucher Mode' choice in the voucher screen). 'Accounting Invoice' posts it as an invoice with plain ledger lines, the way invoice-mode Tax Invoices are entered — partyLedger is then required. 'As Voucher' posts the normal Dr/Cr voucher view and records that mode. Omit to post the normal voucher view without stamping a mode (right for Payment, Receipt, Contra). For Item Invoice (stock lines) use create_sales_invoice and its siblings instead." },
              voucherCostCentre: { type: "string", description: "Tally's 'Cost Centre/Classes' box at the top of an invoice screen — needs mode 'Accounting Invoice'. Fills the box and, as Tally itself does, allocates this cost centre to every line whose ledger has cost centres applicable (a line's own costCentre wins). Use this rather than setting costCentre line by line when the whole invoice belongs to one cost centre." },
        partyLedger: { type: "string", description: "The customer or supplier ledger the invoice is raised on — required with mode 'Accounting Invoice', and must be one of this voucher's own ledger lines (it's placed first and marked as the party, as Tally does)." },
              debitLedger: { type: "string", description: "Ledger to debit (simple 2-leg mode; omit if using 'entries')" },
              creditLedger: { type: "string", description: "Ledger to credit (simple 2-leg mode; omit if using 'entries')" },
              amount: { type: "number", description: "Amount (simple 2-leg mode; omit if using 'entries')" },
              debitBillName: { type: "string", description: "Bill reference name for the debit leg (optional)." },
              debitBillType: { type: "string", description: "'New Ref' or 'Agst Ref' for the debit leg. Defaults to 'New Ref' if debitBillName is set." },
              creditBillName: { type: "string", description: "Same as debitBillName, for the credit leg." },
              creditBillType: { type: "string", description: "Same as debitBillType, for the credit leg." },
              debitCostCentre: { type: "string", description: "Cost centre for the debit leg (optional)." },
              creditCostCentre: { type: "string", description: "Cost centre for the credit leg (optional)." },
              debitDescription: { type: "array", items: { type: "string" }, description: "Additional description lines for the debit leg (Tally's 'Additional Descriptions for Ledgers'), one array entry per line. Optional." },
              creditDescription: { type: "array", items: { type: "string" }, description: "Same as debitDescription, for the credit leg." },
              costCategory: { type: "string", description: "Cost category. Defaults to 'Primary Cost Category'." },
              entries: {
                type: "array",
                description: "For a voucher with more than 2 lines — replaces debitLedger/creditLedger/amount entirely.",
                items: {
                  type: "object",
                  properties: {
                    ledgerName: { type: "string" },
                    amount: { type: "number" },
                    type: { type: "string", enum: ["debit", "credit"] },
                    billName: { type: "string" },
                    billType: { type: "string" },
                    costCentre: { type: "string" },
                    costCategory: { type: "string" },
                    description: { type: "array", items: { type: "string" } },
                  },
                  required: ["ledgerName", "amount", "type"],
                },
              },
              buyerTrn: { type: "string", description: "Buyer's TRN, Sales-class vouchers only — see create_voucher." },
              buyerName: { type: "string", description: "Name to print in this voucher's Buyer (Bill to) box, when it should differ from the customer ledger's own name — Tally's per-voucher Party Details mailing name. The ledger itself is not changed. Useful when many sales are posted against one shared ledger (e.g. cash or card sales) but each invoice needs its own readable buyer name." },
              buyerState: { type: "string", description: "Buyer's Emirate/state, Sales-class vouchers only." },
              buyerCountry: { type: "string", description: "Buyer's country, Sales-class vouchers only." },
              placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate." },
              placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country." },
            },
            required: ["voucherType", "date", "narration"],
          },
        },
        chunkSize: {
          type: "number",
          description: "Vouchers per internal request. Defaults to 10. Keep at or below 50 — Tally's gateway has a 10-second timeout per request and larger imports take proportionally longer server-side.",
        },
      },
      required: ["vouchers"],
    },
  },
  {
    name: "create_stock_journal",
    description:
      "Create a Stock Journal voucher in TallyPrime, moving inventory from one or more source stock items to " +
      "one or more destination stock items (transfer, manufacturing-style conversion with multiple raw materials " +
      "consumed and/or multiple finished/by-products produced, etc). Inventory-only — no ledger entries. " +
      "Every source/destination line's godown is auto-filled only when this company has exactly one godown; if it " +
      "has more than one (e.g. Dubai/Sharjah/Ajman), godown is required on each line and the call fails naming the " +
      "available godowns rather than guessing (previously an omitted godown was silently dropped — blank " +
      "EXCEPTIONS:1, no error text — this is now caught explicitly instead of guessing wrong).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Voucher date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        sources: {
          type: "array",
          description: "One or more stock items being consumed/issued.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item being consumed" },
              qty: { type: "number", description: "Quantity consumed" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this line is issued from. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
        destinations: {
          type: "array",
          description: "One or more stock items being produced/received.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item being produced" },
              qty: { type: "number", description: "Quantity produced" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this line is received into. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Stock Journal). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one.",
        },
        voucherType: {
          type: "string",
          description:
            "Voucher type to post against. Defaults to 'Stock Journal'. Pass the name of a voucher type " +
            "created via create_voucher_type with useAsManufacturingJournal to post as a real Manufacturing " +
            "Journal instead — same underlying voucher shape either way.",
        },
      },
      required: ["date", "sources", "destinations"],
    },
  },
  {
    name: "update_stock_journal",
    description:
      "Update an existing Stock Journal voucher in TallyPrime, replacing its source/destination lines and " +
      "narration. Same fields as create_stock_journal, plus voucherNumber. Matched by date + voucher number — " +
      "use get_ledger_vouchers or get_vouchers first to confirm it exists and is unique. The type, date and " +
      "number must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing voucher's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the stock journal to update" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        sources: {
          type: "array",
          description: "One or more stock items being consumed/issued.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item being consumed" },
              qty: { type: "number", description: "Quantity consumed" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this line is issued from. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
        destinations: {
          type: "array",
          description: "One or more stock items being produced/received.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item being produced" },
              qty: { type: "number", description: "Quantity produced" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this line is received into. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
        voucherType: {
          type: "string",
          description:
            "Voucher type of the existing voucher. Defaults to 'Stock Journal' — must match the type it was " +
            "originally created with (e.g. a custom Manufacturing Journal type), or the lookup will not find it.",
        },
      },
      required: ["date", "voucherNumber", "sources", "destinations"],
    },
  },
  {
    name: "create_material_in",
    description:
      "Create a Material In voucher in TallyPrime — records stock received back from a job worker (or any party " +
      "holding your material for processing), tracked against that party's ledger without a real accounting " +
      "posting (this is Tally's job-work memorandum tracking, not a purchase). Uses Tally's native 'Multi " +
      "Consumption Voucher View' shape. EXTRAPOLATED from a genuine Tally-exported XML template for this exact " +
      "voucher type, not verified against a real manually-created example in this project — verify carefully " +
      "after use, especially on a company with godown/batch tracking enabled (pass godown on every item). If creation fails with " +
      "LINEERROR 'Voucher date is missing' even though the date field is set correctly, the date is outside " +
      "Tally's active period (Alt+F2) — call set_period to cover it and retry (confirmed live).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Voucher date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        partyLedger: { type: "string", description: "Exact name of the job worker/party ledger this material is being received from" },
        items: {
          type: "array",
          description: "One or more stock items being received.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item received" },
              qty: { type: "number", description: "Quantity received" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this is received into. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Material In). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one.",
        },
      },
      required: ["date", "partyLedger", "items"],
    },
  },
  {
    name: "update_material_in",
    description:
      "Update an existing Material In voucher in TallyPrime, replacing its item lines and narration. Same " +
      "fields as create_material_in, plus voucherNumber. Matched by date + voucher number — use " +
      "get_ledger_vouchers or get_vouchers first to confirm it exists and is unique. The type, date and number " +
      "must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing voucher's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the voucher to update" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        partyLedger: { type: "string", description: "Exact name of the job worker/party ledger this material is being received from" },
        items: {
          type: "array",
          description: "One or more stock items being received — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item received" },
              qty: { type: "number", description: "Quantity received" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this is received into. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
      },
      required: ["date", "voucherNumber", "partyLedger", "items"],
    },
  },
  {
    name: "create_material_out",
    description:
      "Create a Material Out voucher in TallyPrime — records stock sent out to a job worker for processing, " +
      "tracked against that party's ledger without a real accounting posting (job-work memorandum tracking, not " +
      "a sale). Mirror of create_material_in. Same EXTRAPOLATED caveat and godown requirement apply. If creation " +
      "fails with LINEERROR 'Voucher date is missing' even though the date field is set correctly, the date is " +
      "outside Tally's active period (Alt+F2) — call set_period to cover it and retry (confirmed live).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Voucher date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        partyLedger: { type: "string", description: "Exact name of the job worker/party ledger this material is being sent to" },
        items: {
          type: "array",
          description: "One or more stock items being sent out.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item sent out" },
              qty: { type: "number", description: "Quantity sent" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this is issued from. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Material Out). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one.",
        },
      },
      required: ["date", "partyLedger", "items"],
    },
  },
  {
    name: "update_material_out",
    description:
      "Update an existing Material Out voucher in TallyPrime, replacing its item lines and narration. Same " +
      "fields as create_material_out, plus voucherNumber. Matched the same way as update_material_in.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing voucher's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the voucher to update" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        partyLedger: { type: "string", description: "Exact name of the job worker/party ledger this material is being sent to" },
        items: {
          type: "array",
          description: "One or more stock items being sent out — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item sent out" },
              qty: { type: "number", description: "Quantity sent" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this is issued from. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
      },
      required: ["date", "voucherNumber", "partyLedger", "items"],
    },
  },
  {
    name: "create_rejections_in",
    description:
      "Create a Rejections In voucher in TallyPrime — records goods rejected and returned to you (e.g. by a " +
      "customer or a job worker returning defective components). Inventory movement only, same shape as a " +
      "Sales/Purchase item line but with no party ledger. EXTRAPOLATED: no confirmed real-world XML example was " +
      "available for this exact voucher type — built by analogy to Tally's other inventory-only voucher shapes " +
      "(Physical Stock). Verify carefully after use — godown is required on every item unless the company has " +
      "exactly one godown, in which case it auto-fills. If creation fails with LINEERROR 'Voucher date is missing' even though the " +
      "date field is set correctly, the date is outside Tally's active period (Alt+F2) — call set_period to " +
      "cover it and retry (confirmed live).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Voucher date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        items: {
          type: "array",
          description: "One or more stock items being received back as rejected.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity received" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this is received into. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Rejections In). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one.",
        },
      },
      required: ["date", "items"],
    },
  },
  {
    name: "update_rejections_in",
    description:
      "Update an existing Rejections In voucher in TallyPrime, replacing its item lines and narration. Same " +
      "fields as create_rejections_in, plus voucherNumber. Matched the same way as update_material_in.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing voucher's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the voucher to update" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        items: {
          type: "array",
          description: "One or more stock items being received back as rejected — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity received" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this is received into. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
      },
      required: ["date", "voucherNumber", "items"],
    },
  },
  {
    name: "create_rejections_out",
    description:
      "Create a Rejections Out voucher in TallyPrime — records goods you're rejecting and returning outward " +
      "(e.g. back to a supplier, or components you're sending back to a job worker as defective). Mirror of " +
      "create_rejections_in. Same EXTRAPOLATED caveat and godown requirement apply. If creation fails with " +
      "LINEERROR 'Voucher date is missing' even though the date field is set correctly, the date is outside " +
      "Tally's active period (Alt+F2) — call set_period to cover it and retry (confirmed live).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Voucher date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        items: {
          type: "array",
          description: "One or more stock items being sent out as rejected.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity sent" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this is issued from. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Rejections Out). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one.",
        },
      },
      required: ["date", "items"],
    },
  },
  {
    name: "update_rejections_out",
    description:
      "Update an existing Rejections Out voucher in TallyPrime, replacing its item lines and narration. Same " +
      "fields as create_rejections_out, plus voucherNumber. Matched the same way as update_material_in.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing voucher's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the voucher to update" },
        narration: { type: "string", description: "Narration / description for the voucher" },
        items: {
          type: "array",
          description: "One or more stock items being sent out as rejected — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity sent" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos'" },
              godown: { type: "string", description: "Godown this is issued from. Auto-fills only if this company has exactly one godown; required if it has more than one." },
              batchName: { type: "string", description: "Batch name (optional, defaults to 'Primary Batch')" },
            },
            required: ["stockItem", "qty", "rate", "unit"],
          },
        },
      },
      required: ["date", "voucherNumber", "items"],
    },
  },
  {
    name: "create_physical_stock",
    description:
      "Create a Physical Stock voucher in TallyPrime — records a physical count and updates the stock item's " +
      "book quantity to match it (that's the point of the voucher). Confirmed live against a real Tally-exported " +
      "XML template (uses DIFFACTUALQTY=Yes at voucher level, not a per-line flag) after an earlier version of " +
      "this tool was found to corrupt the closing balance to a nonsensical negative number — fixed and " +
      "re-verified: counting 95 of an item that had 100 correctly closed the item at 95. It does not post any " +
      "monetary/ledger write-off for the resulting shortage or excess value — do that separately with " +
      "create_voucher if needed.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Physical count date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        items: {
          type: "array",
          description: "One entry per counted stock item.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item counted" },
              actualQty: { type: "number", description: "Actual counted quantity" },
              unit: { type: "string" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Defaults to 'Primary Batch' if the item is batch-tracked." },
            },
            required: ["stockItem", "actualQty", "unit"],
          },
        },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types). If " +
            "creation fails with a blank EXCEPTIONS:1, check get_vouchers for the highest existing number of this " +
            "voucher type and retry with voucherNumber set to the next one.",
        },
      },
      required: ["date", "items"],
    },
  },
  {
    name: "update_physical_stock",
    description:
      "Update an existing Physical Stock voucher in TallyPrime, replacing its counted item lines and narration. " +
      "Same fields as create_physical_stock, plus voucherNumber. Matched by date + voucher number — use " +
      "get_ledger_vouchers or get_vouchers first to confirm it exists and is unique. The type, date and number " +
      "must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing voucher's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the physical stock voucher to update" },
        narration: { type: "string", description: "Narration / description" },
        items: {
          type: "array",
          description: "One entry per counted stock item — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item counted" },
              actualQty: { type: "number", description: "Actual counted quantity" },
              unit: { type: "string" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Defaults to 'Primary Batch' if the item is batch-tracked." },
            },
            required: ["stockItem", "actualQty", "unit"],
          },
        },
      },
      required: ["date", "voucherNumber", "items"],
    },
  },
  {
    name: "create_sales_invoice",
    description:
      "Create an item-invoice Sales voucher in TallyPrime — a real invoice with stock item lines (quantity, rate), " +
      "each posted to its own Sales ledger, plus one optional VAT/tax line on the total. Distinct from create_voucher, " +
      "which only supports plain ledger-to-ledger entries with no stock items. WARNING (confirmed live): if the same " +
      "party ledger or stock item is used in BOTH a Sales and a Purchase item-invoice, it can become undeletable via " +
      "the API afterward (returns 'Cannot be deleted!' even with zero balance) — using it in only one of the two is " +
      "fine and stays deletable. If it does happen, running Company Data → Rewrite in Tally itself clears it " +
      "(confirmed live) — this is not a permanent lock.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type to post as, for a company that uses its own Sales-class type in Item Invoice mode (e.g. 'Tax Invoice', 'Export Invoice'). Defaults to 'Sales'." },
        date: { type: "string", description: "Invoice date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description for the invoice" },
        partyLedger: { type: "string", description: "Customer ledger name (the party being invoiced)" },
        items: {
          type: "array",
          description: "One entry per invoice line.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              description: { type: "array", items: { type: "string" }, description: "Description lines shown under this stock line on the invoice, one array entry per line (e.g. a size, colour or service period). Optional." },
              qty: { type: "number", description: "Quantity" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos' — must match the stock item's unit" },
              salesLedger: { type: "string", description: "Sales ledger this line's amount is posted to, e.g. 'Sales Accounts'" },
              godown: {
                type: "string",
                description:
                  "Godown for this line. Only skip this if the company has no multi-godown tracking at all — if it does, " +
                  "omitting this fails silently (CREATED:0, EXCEPTIONS:1, no error text) even though everything else is valid. " +
                  "Confirmed by live testing. Check get_company_info or an existing invoice first if unsure.",
              },
              batchName: { type: "string", description: "Real batch/lot number for this line, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount (e.g. 10 for 10% off). Optional." },
              vatLedger: { type: "string", description: "Per-item VAT ledger override, if this line has a different tax rate than the invoice default. Requires vatRatePercent." },
              vatRatePercent: { type: "number", description: "Per-item VAT rate override, e.g. 5. Required if this item's vatLedger is set." },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger"],
          },
        },
        vatLedger: { type: "string", description: "Default VAT/tax ledger applied to any item that doesn't set its own vatLedger (optional — omit for a fully non-taxable invoice)." },
        vatRatePercent: { type: "number", description: "Default VAT rate as a percentage, e.g. 5. Required if vatLedger is set. Items with mixed rates can override this per-line." },
        billName: {
          type: "string",
          description: "Bill reference name for bill-wise tracking (requires the party ledger's maintainBillWise to be on). Omit if not using bill-wise tracking.",
        },
        billType: { type: "string", description: "Defaults to 'New Ref'." },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit this and let Tally auto-number — but some Tally configurations " +
            "(confirmed live: after a Company Data → Rewrite in at least one case) stop auto-numbering item-invoice " +
            "vouchers via the XML gateway and fail with a blank EXCEPTIONS:1/no error text unless a number is given " +
            "explicitly. If a create call fails with no error text, check get_vouchers for the highest existing " +
            "number of this voucher type and retry with voucherNumber set to the next one.",
        },
        reference: {
          type: "string",
          description: "Free-text reference for this invoice (Tally's voucher-level REFERENCE field), e.g. a purchase order or bill number the customer quoted.",
        },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format. Independent of the invoice's own date." },
        buyerTrn: {
          type: "string",
          description:
            "The buyer's Tax Registration Number as it should appear on THIS invoice — a per-voucher snapshot " +
            "(Tally's TRADERCONSVATTINNO/BASICBUYERSSALESTAXNO fields), separate from and not inherited from the " +
            "party ledger's own trn (create_ledger). Reverse-engineered from a real Tax Invoice export: leaving " +
            "this unset is exactly what leaves the invoice's Party Details showing a blank TRN even when the " +
            "party ledger has one set — always pass this explicitly for a UAE VAT tax invoice.",
        },
        buyerName: { type: "string", description: "Name to print in this voucher's Buyer (Bill to) box, when it should differ from the customer ledger's own name — Tally's per-voucher Party Details mailing name. The ledger itself is not changed. Useful when many sales are posted against one shared ledger (e.g. cash or card sales) but each invoice needs its own readable buyer name." },
        buyerState: {
          type: "string",
          description:
            "The buyer's Emirate/state as it should appear on THIS invoice's Party Details (voucher-level " +
            "STATENAME) — not inherited from the party ledger master. Match the company's existing convention " +
            "(check get_company_info or an existing invoice).",
        },
        buyerCountry: {
          type: "string",
          description: "The buyer's country as it should appear on THIS invoice's Party Details (voucher-level COUNTRYOFRESIDENCE). Plain free text, e.g. 'UAE'.",
        },
        placeOfSupplyEmirate: {
          type: "string",
          description:
            "UAE VAT Place of Supply Emirate for this invoice (Tally's EMIRATEPOS field) — for a standard domestic " +
            "B2B supply of services this is normally the SUPPLIER's own Emirate (check get_company_info), not the " +
            "buyer's. Required for a compliant UAE tax invoice; omitting it is what left this blank on a real " +
            "invoice this was reverse-engineered from.",
        },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country (Tally's PLACEOFSUPPLYCOUNTRY field), e.g. 'UAE'." },
      },
      required: ["date", "partyLedger", "items"],
    },
  },
  {
    name: "update_sales_invoice",
    description:
      "Update an existing item-invoice Sales voucher in TallyPrime, replacing its item lines, party, and " +
      "narration. Same fields as create_sales_invoice, plus voucherNumber. Matched by date + voucher number — " +
      "use get_ledger_vouchers or get_vouchers first to confirm it exists and is unique. The type, date and " +
      "number must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type of the existing voucher, if it isn't the default 'Sales' (e.g. 'Tax Invoice'). Used to find it and to check no other voucher shares its number." },
        voucherNumber: { type: "string", description: "Exact voucher number of the invoice to update" },
        date: { type: "string", description: "Existing invoice's date in DD-MM-YYYY format" },
        narration: { type: "string", description: "New narration / description for the invoice" },
        partyLedger: { type: "string", description: "Customer ledger name (the party being invoiced)" },
        items: {
          type: "array",
          description: "One entry per invoice line — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string" },
              description: { type: "array", items: { type: "string" }, description: "Description lines shown under this stock line on the invoice, one array entry per line (e.g. a size, colour or service period). Optional." },
              qty: { type: "number" },
              rate: { type: "number" },
              unit: { type: "string" },
              salesLedger: { type: "string" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown (same as create_sales_invoice); required if it has more than one." },
              batchName: { type: "string" },
              discountPercent: { type: "number" },
              vatLedger: { type: "string" },
              vatRatePercent: { type: "number" },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger"],
          },
        },
        vatLedger: { type: "string", description: "Default VAT ledger for items without their own override." },
        vatRatePercent: { type: "number", description: "Default VAT rate. Required if vatLedger is set." },
        billName: { type: "string" },
        billType: { type: "string" },
        reference: { type: "string", description: "Free-text reference for this invoice (Tally's voucher-level REFERENCE field)." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        buyerTrn: { type: "string", description: "The buyer's TRN as it should appear on this invoice — same voucher-level snapshot field as create_sales_invoice's buyerTrn." },
        buyerName: { type: "string", description: "Name to print in this voucher's Buyer (Bill to) box, when it should differ from the customer ledger's own name — Tally's per-voucher Party Details mailing name. The ledger itself is not changed. Useful when many sales are posted against one shared ledger (e.g. cash or card sales) but each invoice needs its own readable buyer name." },
        buyerState: { type: "string", description: "The buyer's Emirate/state as it should appear on this invoice's Party Details." },
        buyerCountry: { type: "string", description: "The buyer's country as it should appear on this invoice's Party Details." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this invoice." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country for this invoice." },
      },
      required: ["voucherNumber", "date", "partyLedger", "items"],
    },
  },
  {
    name: "create_purchase_invoice",
    description:
      "Create an item-invoice Purchase voucher in TallyPrime — mirror of create_sales_invoice for the buying side. " +
      "A real invoice with stock item lines (quantity, rate), each posted to its own Purchase ledger, plus one " +
      "optional VAT/tax line on the total. WARNING (confirmed live, same as create_sales_invoice): if the same party " +
      "ledger or stock item is used in BOTH a Sales and a Purchase item-invoice, it can become undeletable via the " +
      "API afterward — using it in only one of the two is fine and stays deletable. If it does happen, running " +
      "Company Data → Rewrite in Tally itself clears it (confirmed live) — this is not a permanent lock.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type to post as, for a company that uses its own Purchase-class type in Item Invoice mode (e.g. 'Tax Invoice', 'Export Invoice'). Defaults to 'Purchase'." },
        date: { type: "string", description: "Invoice date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description for the invoice" },
        partyLedger: { type: "string", description: "Supplier ledger name (the party being paid)" },
        items: {
          type: "array",
          description: "One entry per invoice line.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              description: { type: "array", items: { type: "string" }, description: "Description lines shown under this stock line on the invoice, one array entry per line (e.g. a size, colour or service period). Optional." },
              qty: { type: "number", description: "Quantity" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure, e.g. 'Nos' — must match the stock item's unit" },
              purchaseLedger: { type: "string", description: "Purchase ledger this line's amount is posted to, e.g. 'Purchase Accounts'" },
              godown: {
                type: "string",
                description:
                  "Godown for this line. Only skip this if the company has no multi-godown tracking at all — if it does, " +
                  "omitting this fails silently (CREATED:0, EXCEPTIONS:1, no error text) even though everything else is valid. " +
                  "Confirmed by live testing. Check get_company_info or an existing invoice first if unsure.",
              },
              batchName: { type: "string", description: "Real batch/lot number for this line, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount (e.g. 10 for 10% off). Optional." },
              vatLedger: { type: "string", description: "Per-item VAT ledger override, if this line has a different tax rate than the invoice default. Requires vatRatePercent." },
              vatRatePercent: { type: "number", description: "Per-item VAT rate override, e.g. 5. Required if this item's vatLedger is set." },
            },
            required: ["stockItem", "qty", "rate", "unit", "purchaseLedger"],
          },
        },
        vatLedger: { type: "string", description: "Default Input VAT ledger applied to any item that doesn't set its own vatLedger (optional — omit for a fully non-taxable invoice)." },
        vatRatePercent: { type: "number", description: "Default VAT rate as a percentage, e.g. 5. Required if vatLedger is set. Items with mixed rates can override this per-line." },
        billName: {
          type: "string",
          description: "Bill reference name for bill-wise tracking (requires the party ledger's maintainBillWise to be on). Omit if not using bill-wise tracking.",
        },
        billType: { type: "string", description: "Defaults to 'New Ref'." },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit this and let Tally auto-number — but some Tally configurations " +
            "(confirmed live: after a Company Data → Rewrite in at least one case) stop auto-numbering item-invoice " +
            "vouchers via the XML gateway and fail with a blank EXCEPTIONS:1/no error text unless a number is given " +
            "explicitly. If a create call fails with no error text, check get_vouchers for the highest existing " +
            "number of this voucher type and retry with voucherNumber set to the next one.",
        },
        reference: {
          type: "string",
          description: "Free-text reference for this invoice (Tally's voucher-level REFERENCE field) — typically the supplier's own bill/invoice number.",
        },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format. Independent of the invoice's own date." },
        supplierTrn: {
          type: "string",
          description:
            "The supplier's (party's) TRN as it should appear on THIS invoice — Tally's TRADERCONSVATTINNO field. " +
            "NOTE the asymmetry vs create_sales_invoice: on a purchase, the party is the supplier, not the buyer, " +
            "so this is a distinct field from buyerTrn below (they held different real values in a reverse-engineered " +
            "example — do not set them to the same value).",
        },
        buyerTrn: {
          type: "string",
          description:
            "YOUR OWN company's TRN, as it should appear on this purchase invoice (Tally's BASICBUYERSSALESTAXNO " +
            "field) — you are the buyer on a purchase. Check get_company_info or an existing purchase invoice for " +
            "the correct value; this is normally constant across all purchase invoices for one company.",
        },
        buyerState: {
          type: "string",
          description: "YOUR OWN company's Emirate/state on this invoice's Party Details (voucher-level STATENAME) — you are the buyer on a purchase. Normally constant; check get_company_info.",
        },
        buyerCountry: {
          type: "string",
          description: "YOUR OWN company's country on this invoice's Party Details (voucher-level COUNTRYOFRESIDENCE). Normally constant; check get_company_info.",
        },
        placeOfSupplyEmirate: {
          type: "string",
          description: "UAE VAT Place of Supply Emirate for this invoice (Tally's EMIRATEPOS field).",
        },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country (Tally's PLACEOFSUPPLYCOUNTRY field), e.g. 'UAE'." },
      },
      required: ["date", "partyLedger", "items"],
    },
  },
  {
    name: "update_purchase_invoice",
    description:
      "Update an existing item-invoice Purchase voucher in TallyPrime, replacing its item lines, party, and " +
      "narration. Same fields as create_purchase_invoice, plus voucherNumber. Matched by date + voucher number " +
      "— use get_ledger_vouchers or get_vouchers first to confirm it exists and is unique. The type, date and " +
      "number must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type of the existing voucher, if it isn't the default 'Purchase' (e.g. 'Tax Invoice'). Used to find it and to check no other voucher shares its number." },
        voucherNumber: { type: "string", description: "Exact voucher number of the invoice to update" },
        date: { type: "string", description: "Existing invoice's date in DD-MM-YYYY format" },
        narration: { type: "string", description: "New narration / description for the invoice" },
        partyLedger: { type: "string", description: "Supplier ledger name (the party being paid)" },
        items: {
          type: "array",
          description: "One entry per invoice line — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string" },
              description: { type: "array", items: { type: "string" }, description: "Description lines shown under this stock line on the invoice, one array entry per line (e.g. a size, colour or service period). Optional." },
              qty: { type: "number" },
              rate: { type: "number" },
              unit: { type: "string" },
              purchaseLedger: { type: "string" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown (same as create_purchase_invoice); required if it has more than one." },
              batchName: { type: "string" },
              discountPercent: { type: "number" },
              vatLedger: { type: "string" },
              vatRatePercent: { type: "number" },
            },
            required: ["stockItem", "qty", "rate", "unit", "purchaseLedger"],
          },
        },
        vatLedger: { type: "string", description: "Default VAT ledger for items without their own override." },
        vatRatePercent: { type: "number", description: "Default VAT rate. Required if vatLedger is set." },
        billName: { type: "string" },
        billType: { type: "string" },
        reference: { type: "string", description: "Free-text reference for this invoice (Tally's voucher-level REFERENCE field)." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        supplierTrn: { type: "string", description: "The supplier's (party's) TRN on this invoice — same voucher-level field as create_purchase_invoice's supplierTrn. Distinct from buyerTrn." },
        buyerTrn: { type: "string", description: "YOUR OWN company's TRN on this invoice — same voucher-level field as create_purchase_invoice's buyerTrn." },
        buyerState: { type: "string", description: "YOUR OWN company's Emirate/state on this invoice's Party Details." },
        buyerCountry: { type: "string", description: "YOUR OWN company's country on this invoice's Party Details." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this invoice." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country for this invoice." },
      },
      required: ["voucherNumber", "date", "partyLedger", "items"],
    },
  },
  {
    name: "create_credit_note",
    description:
      "Create an item-invoice Credit Note in TallyPrime — a Sales return, reversing stock and revenue for returned " +
      "items. Same shape as create_sales_invoice but with the debit/credit convention flipped, matching Purchase's " +
      "sign pattern (a Credit Note is structurally a reverse Sales entry). Confirmed live on a real company: " +
      "returning 5 units correctly increased the item's book quantity by exactly 5. Same godown and dual-role " +
      "deletion caveats as create_sales_invoice apply.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type to post as, for a company that uses its own Credit Note-class type in Item Invoice mode (e.g. 'Tax Invoice', 'Export Invoice'). Defaults to 'Credit Note'." },
        date: { type: "string", description: "Credit note date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Customer ledger name (the party being credited)" },
        items: {
          type: "array",
          description: "One entry per returned line.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item being returned" },
              description: { type: "array", items: { type: "string" }, description: "Description lines shown under this stock line on the invoice, one array entry per line (e.g. a size, colour or service period). Optional." },
              qty: { type: "number", description: "Quantity returned" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string" },
              salesLedger: { type: "string", description: "Sales/Sales Returns ledger this line is reversed against, e.g. the same ledger used on the original invoice" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown (same as create_sales_invoice); required if it has more than one." },
              batchName: { type: "string" },
              discountPercent: { type: "number" },
              vatLedger: { type: "string" },
              vatRatePercent: { type: "number" },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger"],
          },
        },
        vatLedger: { type: "string", description: "Default VAT ledger for items without their own override." },
        vatRatePercent: { type: "number", description: "Default VAT rate. Required if vatLedger is set." },
        billName: { type: "string", description: "Bill reference to settle against, e.g. the original invoice's bill name. Defaults to 'Agst Ref' billType." },
        billType: { type: "string", description: "Defaults to 'Agst Ref' — settling against the original invoice's bill, unlike create_sales_invoice's 'New Ref' default." },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering item-invoice vouchers via the XML gateway (confirmed live). If creation fails with a " +
            "blank EXCEPTIONS:1, check get_vouchers for the highest existing number of this voucher type and retry " +
            "with voucherNumber set to the next one.",
        },
        reference: { type: "string", description: "Free-text reference for this credit note (Tally's voucher-level REFERENCE field)." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        buyerTrn: { type: "string", description: "The buyer's (customer's) TRN as it should appear on this credit note (Tally's TRADERCONSVATTINNO/BASICBUYERSSALESTAXNO fields) — a per-voucher snapshot, not inherited from the party ledger master." },
        buyerName: { type: "string", description: "Name to print in this voucher's Buyer (Bill to) box, when it should differ from the customer ledger's own name — Tally's per-voucher Party Details mailing name. The ledger itself is not changed. Useful when many sales are posted against one shared ledger (e.g. cash or card sales) but each invoice needs its own readable buyer name." },
        buyerState: { type: "string", description: "The buyer's Emirate/state on this credit note's Party Details (voucher-level STATENAME)." },
        buyerCountry: { type: "string", description: "The buyer's country on this credit note's Party Details (voucher-level COUNTRYOFRESIDENCE)." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this credit note (Tally's EMIRATEPOS field)." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country (Tally's PLACEOFSUPPLYCOUNTRY field)." },
      },
      required: ["date", "partyLedger", "items"],
    },
  },
  {
    name: "update_credit_note",
    description:
      "Update an existing item-invoice Credit Note in TallyPrime, replacing its item lines, party, and " +
      "narration. Same fields as create_credit_note, plus voucherNumber. Matched by date + voucher number — use " +
      "get_ledger_vouchers or get_vouchers first to confirm it exists and is unique. The type, date and number " +
      "must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type of the existing voucher, if it isn't the default 'Credit Note' (e.g. 'Tax Invoice'). Used to find it and to check no other voucher shares its number." },
        date: { type: "string", description: "Existing credit note's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the credit note to update" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Customer ledger name (the party being credited)" },
        items: {
          type: "array",
          description: "One entry per returned line — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item being returned" },
              description: { type: "array", items: { type: "string" }, description: "Description lines shown under this stock line on the invoice, one array entry per line (e.g. a size, colour or service period). Optional." },
              qty: { type: "number", description: "Quantity returned" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string" },
              salesLedger: { type: "string", description: "Sales/Sales Returns ledger this line is reversed against, e.g. the same ledger used on the original invoice" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown (same as create_sales_invoice); required if it has more than one." },
              batchName: { type: "string" },
              discountPercent: { type: "number" },
              vatLedger: { type: "string" },
              vatRatePercent: { type: "number" },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger"],
          },
        },
        vatLedger: { type: "string", description: "Default VAT ledger for items without their own override." },
        vatRatePercent: { type: "number", description: "Default VAT rate. Required if vatLedger is set." },
        billName: { type: "string", description: "Bill reference to settle against, e.g. the original invoice's bill name. Defaults to 'Agst Ref' billType." },
        billType: { type: "string", description: "Defaults to 'Agst Ref' — settling against the original invoice's bill, unlike create_sales_invoice's 'New Ref' default." },
        reference: { type: "string", description: "Free-text reference for this credit note." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        buyerTrn: { type: "string", description: "The buyer's TRN on this credit note — same voucher-level field as create_credit_note's buyerTrn." },
        buyerName: { type: "string", description: "Name to print in this voucher's Buyer (Bill to) box, when it should differ from the customer ledger's own name — Tally's per-voucher Party Details mailing name. The ledger itself is not changed. Useful when many sales are posted against one shared ledger (e.g. cash or card sales) but each invoice needs its own readable buyer name." },
        buyerState: { type: "string", description: "The buyer's Emirate/state on this credit note's Party Details." },
        buyerCountry: { type: "string", description: "The buyer's country on this credit note's Party Details." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this credit note." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country for this credit note." },
      },
      required: ["date", "voucherNumber", "partyLedger", "items"],
    },
  },
  {
    name: "create_debit_note",
    description:
      "Create an item-invoice Debit Note in TallyPrime — a Purchase return, reversing stock and expense for " +
      "returned items. Same shape as create_purchase_invoice but with the debit/credit convention flipped, " +
      "matching Sales's sign pattern (a Debit Note is structurally a reverse Purchase entry). Confirmed live on a " +
      "real company: returning 3 units correctly decreased the item's book quantity by exactly 3. Same godown " +
      "and dual-role deletion caveats as create_purchase_invoice apply.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type to post as, for a company that uses its own Debit Note-class type in Item Invoice mode (e.g. 'Tax Invoice', 'Export Invoice'). Defaults to 'Debit Note'." },
        date: { type: "string", description: "Debit note date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Supplier ledger name (the party being debited)" },
        items: {
          type: "array",
          description: "One entry per returned line.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item being returned" },
              description: { type: "array", items: { type: "string" }, description: "Description lines shown under this stock line on the invoice, one array entry per line (e.g. a size, colour or service period). Optional." },
              qty: { type: "number", description: "Quantity returned" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string" },
              purchaseLedger: { type: "string", description: "Purchase/Purchase Returns ledger this line is reversed against" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown (same as create_purchase_invoice); required if it has more than one." },
              batchName: { type: "string" },
              discountPercent: { type: "number" },
              vatLedger: { type: "string" },
              vatRatePercent: { type: "number" },
            },
            required: ["stockItem", "qty", "rate", "unit", "purchaseLedger"],
          },
        },
        vatLedger: { type: "string", description: "Default VAT ledger for items without their own override." },
        vatRatePercent: { type: "number", description: "Default VAT rate. Required if vatLedger is set." },
        billName: { type: "string", description: "Bill reference to settle against, e.g. the original bill's name. Defaults to 'Agst Ref' billType." },
        billType: { type: "string", description: "Defaults to 'Agst Ref' — settling against the original purchase's bill, unlike create_purchase_invoice's 'New Ref' default." },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering item-invoice vouchers via the XML gateway (confirmed live). If creation fails with a " +
            "blank EXCEPTIONS:1, check get_vouchers for the highest existing number of this voucher type and retry " +
            "with voucherNumber set to the next one.",
        },
        reference: { type: "string", description: "Free-text reference for this debit note (Tally's voucher-level REFERENCE field)." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        supplierTrn: { type: "string", description: "The supplier's (party's) TRN on this debit note (Tally's TRADERCONSVATTINNO field). Distinct from buyerTrn below — NOTE the asymmetry: on a purchase-side document the party is the supplier, not the buyer." },
        buyerTrn: { type: "string", description: "YOUR OWN company's TRN on this debit note (Tally's BASICBUYERSSALESTAXNO field) — you are the buyer on a purchase-side document. Normally constant; check get_company_info." },
        buyerState: { type: "string", description: "YOUR OWN company's Emirate/state on this debit note's Party Details." },
        buyerCountry: { type: "string", description: "YOUR OWN company's country on this debit note's Party Details." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this debit note." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country for this debit note." },
      },
      required: ["date", "partyLedger", "items"],
    },
  },
  {
    name: "update_debit_note",
    description:
      "Update an existing item-invoice Debit Note in TallyPrime, replacing its item lines, party, and " +
      "narration. Same fields as create_debit_note, plus voucherNumber. Matched by date + voucher number — use " +
      "get_ledger_vouchers or get_vouchers first to confirm it exists and is unique. The type, date and number " +
      "must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type of the existing voucher, if it isn't the default 'Debit Note' (e.g. 'Tax Invoice'). Used to find it and to check no other voucher shares its number." },
        date: { type: "string", description: "Existing debit note's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the debit note to update" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Supplier ledger name (the party being debited)" },
        items: {
          type: "array",
          description: "One entry per returned line — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item being returned" },
              description: { type: "array", items: { type: "string" }, description: "Description lines shown under this stock line on the invoice, one array entry per line (e.g. a size, colour or service period). Optional." },
              qty: { type: "number", description: "Quantity returned" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string" },
              purchaseLedger: { type: "string", description: "Purchase/Purchase Returns ledger this line is reversed against" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown (same as create_purchase_invoice); required if it has more than one." },
              batchName: { type: "string" },
              discountPercent: { type: "number" },
              vatLedger: { type: "string" },
              vatRatePercent: { type: "number" },
            },
            required: ["stockItem", "qty", "rate", "unit", "purchaseLedger"],
          },
        },
        vatLedger: { type: "string", description: "Default VAT ledger for items without their own override." },
        vatRatePercent: { type: "number", description: "Default VAT rate. Required if vatLedger is set." },
        billName: { type: "string", description: "Bill reference to settle against, e.g. the original bill's name. Defaults to 'Agst Ref' billType." },
        billType: { type: "string", description: "Defaults to 'Agst Ref' — settling against the original purchase's bill, unlike create_purchase_invoice's 'New Ref' default." },
        reference: { type: "string", description: "Free-text reference for this debit note." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        supplierTrn: { type: "string", description: "The supplier's (party's) TRN on this debit note. Distinct from buyerTrn — same asymmetry as create_debit_note." },
        buyerTrn: { type: "string", description: "YOUR OWN company's TRN on this debit note." },
        buyerState: { type: "string", description: "YOUR OWN company's Emirate/state on this debit note's Party Details." },
        buyerCountry: { type: "string", description: "YOUR OWN company's country on this debit note's Party Details." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this debit note." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country for this debit note." },
      },
      required: ["date", "voucherNumber", "partyLedger", "items"],
    },
  },
  {
    name: "create_delivery_note",
    description:
      "Create a Delivery Note in TallyPrime — an item-line inventory voucher recording goods dispatched to a " +
      "customer before or without a full Sales invoice (e.g. against a Sales Order). Same item-line shape as " +
      "create_sales_invoice (stock item, quantity, rate, Sales ledger per line) but ISINVOICE is set to No and " +
      "there's no VAT/tax line — a Delivery Note doesn't invoice the customer, it just moves stock out and " +
      "records the reference. Distinct from create_rejections_out, which has no party/ledger amount at all. " +
      "IMPORTANT (confirmed live): the Delivery Note voucher type must be active in the company first — check in " +
      "Tally's UI (voucher types can be turned off per company) — otherwise the API still reports CREATED:1 " +
      "even though the voucher won't show up in any report or be findable by get_vouchers/delete_voucher until " +
      "the type is turned on. Once active, get_vouchers and delete_voucher find it correctly. " +
      "get_ledger_vouchers will still never show it, by design, not a gap — that tool deliberately excludes " +
      "inventory-classified vouchers (see its own description). ALSO confirmed live: Delivery Note can silently " +
      "stop auto-numbering via the gateway, same failure mode as item-invoice types (Sales/Purchase/Credit " +
      "Note/Debit Note) — symptom is a blank EXCEPTIONS:1 with no useful error text (the real cause, 'Voucher " +
      "No. is missing', only shows in Tally's own Import Data UI). If creation fails this way, pass " +
      "voucherNumber explicitly (check get_vouchers for the next free number of this voucher type).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Delivery date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Customer ledger name" },
        items: {
          type: "array",
          description: "One entry per line.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity dispatched" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              salesLedger: { type: "string", description: "Sales ledger this line's amount is notionally posted to, e.g. 'Sales Accounts'" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown (same as create_sales_invoice); required if it has more than one." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger"],
          },
        },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but this connector confirmed live " +
            "that Delivery Note can stop auto-numbering via the gateway (same as item-invoice types). If creation " +
            "fails with a blank EXCEPTIONS:1, check get_vouchers for the highest existing number of this voucher " +
            "type and retry with voucherNumber set to the next one.",
        },
        reference: { type: "string", description: "Free-text reference for this delivery note (Tally's voucher-level REFERENCE field), e.g. a dispatch or challan number." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        buyerTrn: { type: "string", description: "The buyer's TRN as it should appear on this delivery note's Party Details (voucher-level TRADERCONSVATTINNO/BASICBUYERSSALESTAXNO). Confirmed live: Delivery Note carries the same Buyer Details block as Sales/Credit Note." },
        buyerState: { type: "string", description: "The buyer's Emirate/state on this delivery note's Party Details (voucher-level STATENAME)." },
        buyerCountry: { type: "string", description: "The buyer's country on this delivery note's Party Details (voucher-level COUNTRYOFRESIDENCE)." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this delivery note (Tally's EMIRATEPOS field)." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country (Tally's PLACEOFSUPPLYCOUNTRY field)." },
      },
      required: ["date", "partyLedger", "items"],
    },
  },
  {
    name: "update_delivery_note",
    description:
      "Update an existing Delivery Note in TallyPrime, replacing its item lines, party, and narration. Same " +
      "fields as create_delivery_note, plus voucherNumber. Matched by date + voucher number — use " +
      "get_ledger_vouchers or get_vouchers first to confirm it exists and is unique. The type, date and number " +
      "must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing delivery note's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the delivery note to update" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Customer ledger name" },
        items: {
          type: "array",
          description: "One entry per line — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity dispatched" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              salesLedger: { type: "string", description: "Sales ledger this line's amount is notionally posted to, e.g. 'Sales Accounts'" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger"],
          },
        },
        reference: { type: "string", description: "Free-text reference for this delivery note." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        buyerTrn: { type: "string", description: "The buyer's TRN on this delivery note — same voucher-level field as create_delivery_note's buyerTrn." },
        buyerState: { type: "string", description: "The buyer's Emirate/state on this delivery note's Party Details." },
        buyerCountry: { type: "string", description: "The buyer's country on this delivery note's Party Details." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this delivery note." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country for this delivery note." },
      },
      required: ["date", "voucherNumber", "partyLedger", "items"],
    },
  },
  {
    name: "create_receipt_note",
    description:
      "Create a Receipt Note in TallyPrime — an item-line inventory voucher recording goods received from a " +
      "supplier before or without a full Purchase invoice (e.g. against a Purchase Order). Same item-line shape " +
      "as create_purchase_invoice (stock item, quantity, rate, Purchase ledger per line) but ISINVOICE is set to " +
      "No and there's no VAT/tax line — mirror of create_delivery_note on the buying side. Same caveat as " +
      "create_delivery_note: the voucher type must be active in the company first, or it won't show up in " +
      "get_vouchers/delete_voucher until it is. get_ledger_vouchers will still never show it, by design. If " +
      "creation fails with LINEERROR 'Voucher date is missing' even though the date field is set correctly, the " +
      "date is outside Tally's active period (Alt+F2) — call set_period to cover it and retry (confirmed live).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Receipt date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Supplier ledger name" },
        items: {
          type: "array",
          description: "One entry per line.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity received" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              purchaseLedger: { type: "string", description: "Purchase ledger this line's amount is notionally posted to, e.g. 'Purchase Accounts'" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "purchaseLedger"],
          },
        },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Receipt Note). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one.",
        },
        reference: { type: "string", description: "Free-text reference for this receipt note (Tally's voucher-level REFERENCE field), e.g. the supplier's delivery/challan number." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        supplierTrn: { type: "string", description: "The supplier's (party's) TRN on this receipt note (Tally's TRADERCONSVATTINNO field). Distinct from buyerTrn below — on a purchase-side document the party is the supplier, not the buyer." },
        buyerTrn: { type: "string", description: "YOUR OWN company's TRN on this receipt note (Tally's BASICBUYERSSALESTAXNO field) — you are the buyer on a purchase-side document. Normally constant; check get_company_info." },
        buyerState: { type: "string", description: "YOUR OWN company's Emirate/state on this receipt note's Party Details." },
        buyerCountry: { type: "string", description: "YOUR OWN company's country on this receipt note's Party Details." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this receipt note." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country for this receipt note." },
      },
      required: ["date", "partyLedger", "items"],
    },
  },
  {
    name: "update_receipt_note",
    description:
      "Update an existing Receipt Note in TallyPrime, replacing its item lines, party, and narration. Same " +
      "fields as create_receipt_note, plus voucherNumber. Matched the same way as update_delivery_note.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing receipt note's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the receipt note to update" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Supplier ledger name" },
        items: {
          type: "array",
          description: "One entry per line — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity received" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              purchaseLedger: { type: "string", description: "Purchase ledger this line's amount is notionally posted to, e.g. 'Purchase Accounts'" },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "purchaseLedger"],
          },
        },
        reference: { type: "string", description: "Free-text reference for this receipt note." },
        referenceDate: { type: "string", description: "Date for the reference above, in DD-MM-YYYY format." },
        supplierTrn: { type: "string", description: "The supplier's (party's) TRN on this receipt note. Distinct from buyerTrn — same asymmetry as create_receipt_note." },
        buyerTrn: { type: "string", description: "YOUR OWN company's TRN on this receipt note." },
        buyerState: { type: "string", description: "YOUR OWN company's Emirate/state on this receipt note's Party Details." },
        buyerCountry: { type: "string", description: "YOUR OWN company's country on this receipt note's Party Details." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this receipt note." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country for this receipt note." },
      },
      required: ["date", "voucherNumber", "partyLedger", "items"],
    },
  },
  {
    name: "create_sales_order",
    description:
      "Create a Sales Order in TallyPrime — a future commitment to sell, before any goods move or invoicing " +
      "happens. Same item-line shape as create_sales_invoice/create_delivery_note but VCHTYPE is 'Sales Order' " +
      "and Tally classifies it as an Order-class voucher, structurally different from Delivery Note's " +
      "inventory-class. Follow up with create_delivery_note (dispatch) and/or create_sales_invoice (billing) " +
      "against the same party once goods actually move. Same voucher-type-active prerequisite as " +
      "create_delivery_note (confirmed live) — check it's on in the company before relying on this. " +
      "orderNumber and each item's dueDate are REQUIRED (unlike other item-invoice tools, where the equivalent " +
      "fields are optional): confirmed live that Tally rejects an Order-class voucher with 'Order No. is " +
      "missing in Item Allocations' and separately 'Due Date of Order is missing in Item Allocations' without " +
      "them. Reverse-engineered from a real manually-created Sales Order's own export: the UI's 'Order no.' " +
      "field is backed by the voucher-level REFERENCE tag (independent of the voucher number — the real example " +
      "had voucherNumber '1' and Order no. '12345' as genuinely different values), while the per-item Order No. " +
      "and Due Date both live nested inside each item's BATCHALLOCATIONS.LIST, not as direct ALLINVENTORYENTRIES " +
      "fields as their names might suggest. Also confirmed live: Tally silently reassigns its own voucher number " +
      "for Order-class vouchers regardless of an explicit voucherNumber passed in (its 'Auto Retain' numbering " +
      "style for this voucher type) — check the actual assigned number via get_vouchers after creating one, " +
      "don't assume the value you passed was used.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Order date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Customer ledger name" },
        items: {
          type: "array",
          description: "One entry per line.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity ordered" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              salesLedger: { type: "string", description: "Sales ledger this line's amount is notionally posted to" },
              dueDate: { type: "string", description: "Expected delivery date for this line, DD-MM-YYYY. REQUIRED — confirmed live that Tally rejects an Order-class voucher with 'Due Date of Order is missing in Item Allocations' without one." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger", "dueDate"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI. Independent of voucherNumber; can be any value the customer/business uses to reference this order." },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Sales Order). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one. Distinct from orderNumber.",
        },
      },
      required: ["date", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "update_sales_order",
    description:
      "Update an existing Sales Order in TallyPrime, replacing its item lines, party, order number, and " +
      "narration. Same fields as create_sales_order (orderNumber and each item's dueDate still REQUIRED), plus " +
      "voucherNumber to locate the existing voucher. Matched by date + voucher number — use get_ledger_vouchers " +
      "or get_vouchers first to confirm it exists and is unique. The type, date and number must match exactly " +
      "one voucher. Note voucherNumber here is the existing voucher's own number to match by — Tally may still " +
      "not let you change it, since Order-class vouchers use 'Auto Retain' numbering (see create_sales_order).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing order's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the sales order to update" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Customer ledger name" },
        items: {
          type: "array",
          description: "One entry per line — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity ordered" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              salesLedger: { type: "string", description: "Sales ledger this line's amount is notionally posted to" },
              dueDate: { type: "string", description: "Expected delivery date for this line, DD-MM-YYYY. REQUIRED." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger", "dueDate"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI." },
      },
      required: ["date", "voucherNumber", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "create_purchase_order",
    description:
      "Create a Purchase Order in TallyPrime — a future commitment to buy, before any goods move or invoicing " +
      "happens. Same item-line shape as create_purchase_invoice/create_receipt_note but VCHTYPE is 'Purchase " +
      "Order' and Tally classifies it as an Order-class voucher. Follow up with create_receipt_note (goods in) " +
      "and/or create_purchase_invoice (billing) against the same party once goods actually arrive. Same " +
      "voucher-type-active prerequisite as create_delivery_note (confirmed live). orderNumber and each item's " +
      "dueDate are REQUIRED — same reasoning as create_sales_order: reverse-engineered from a real Sales Order " +
      "export, confirmed the same live errors and Auto Retain numbering behavior apply here too.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Order date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Supplier ledger name" },
        items: {
          type: "array",
          description: "One entry per line.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity ordered" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              purchaseLedger: { type: "string", description: "Purchase ledger this line's amount is notionally posted to" },
              dueDate: { type: "string", description: "Expected receipt date for this line, DD-MM-YYYY. REQUIRED — confirmed live that Tally rejects an Order-class voucher with 'Due Date of Order is missing in Item Allocations' without one." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "purchaseLedger", "dueDate"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI. Independent of voucherNumber; can be any value the business uses to reference this order." },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Purchase Order). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one. Distinct from orderNumber.",
        },
      },
      required: ["date", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "update_purchase_order",
    description:
      "Update an existing Purchase Order in TallyPrime, replacing its item lines, party, order number, and " +
      "narration. Same fields as create_purchase_order, plus voucherNumber. Matched the same way as " +
      "update_sales_order.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing order's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the purchase order to update" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Supplier ledger name" },
        items: {
          type: "array",
          description: "One entry per line — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity ordered" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              purchaseLedger: { type: "string", description: "Purchase ledger this line's amount is notionally posted to" },
              dueDate: { type: "string", description: "Expected receipt date for this line, DD-MM-YYYY. REQUIRED." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "purchaseLedger", "dueDate"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI." },
      },
      required: ["date", "voucherNumber", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "create_job_work_in_order",
    description:
      "Create a Job Work In Order in TallyPrime — used when this company is the job worker, booking an order to " +
      "process raw materials a customer will supply, into a finished item the company will deliver back. Each " +
      "item line is the finished item expected to be delivered eventually, plus a nested list of components — " +
      "the raw materials the customer is expected to supply for that item. Reverse-engineered from a real " +
      "manually-created Job Work In Order's own export (same technique used for Sales Order): the component list " +
      "lives nested two levels deep, inside each item's own order allocation (VOUCHERCOMPONENTLIST.LIST inside " +
      "BATCHALLOCATIONS.LIST inside ALLINVENTORYENTRIES.LIST), each component carrying its own nested " +
      "BATCHALLOCATIONS.LIST with a PARENTITEM back-reference to the item it belongs to. Confirmed live: this " +
      "structure creates cleanly (no VAT/tax lines, no per-item ledger allocation — just the one balancing party " +
      "ledger entry for the total). Same voucher-type-active prerequisite as other Order-class vouchers, and " +
      "orderNumber + each item's dueDate are REQUIRED (same reasoning as create_sales_order). Distinct from " +
      "create_job_work_out_order, which is for the opposite direction (sending materials out to a job worker).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Order date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Customer ledger name (the principal who is giving this job work order)" },
        items: {
          type: "array",
          description: "One entry per finished item this company will deliver back to the customer.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the finished/output stock item to be delivered" },
              qty: { type: "number", description: "Quantity of the finished item expected" },
              rate: { type: "number", description: "Rate per unit of the finished item" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              dueDate: { type: "string", description: "Expected delivery date for this line, DD-MM-YYYY. REQUIRED — same 'Due Date of Order' requirement as Sales Order/Purchase Order." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              components: {
                type: "array",
                description: "Raw materials the customer is expected to supply for this finished item.",
                items: {
                  type: "object",
                  properties: {
                    stockItem: { type: "string", description: "Exact name of the raw material stock item" },
                    qty: { type: "number", description: "Quantity of raw material expected from the customer" },
                    rate: { type: "number", description: "Rate per unit of the raw material" },
                    unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
                    godown: { type: "string", description: "Godown for this component. Auto-fills only if this company has exactly one godown; required if it has more than one." },
                    batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
                  },
                  required: ["stockItem", "qty", "rate", "unit"],
                },
              },
            },
            required: ["stockItem", "qty", "rate", "unit", "dueDate", "components"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI. Independent of voucherNumber." },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Job Work In Order). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one. Distinct from orderNumber.",
        },
      },
      required: ["date", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "update_job_work_in_order",
    description:
      "Update an existing Job Work In Order in TallyPrime, replacing its item lines (and their component " +
      "lists), party, order number, and narration. Same fields as create_job_work_in_order, plus voucherNumber. " +
      "Matched by date + voucher number — use get_ledger_vouchers or get_vouchers first to confirm it exists " +
      "and is unique. The type, date and number must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing order's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the job work order to update" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Customer ledger name (the principal who is giving this job work order)" },
        items: {
          type: "array",
          description: "One entry per finished item — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the finished/output stock item to be delivered" },
              qty: { type: "number", description: "Quantity of the finished item expected" },
              rate: { type: "number", description: "Rate per unit of the finished item" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              dueDate: { type: "string", description: "Expected delivery date for this line, DD-MM-YYYY. REQUIRED." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              components: {
                type: "array",
                description: "Raw materials the customer is expected to supply for this finished item.",
                items: {
                  type: "object",
                  properties: {
                    stockItem: { type: "string", description: "Exact name of the raw material stock item" },
                    qty: { type: "number", description: "Quantity of raw material expected from the customer" },
                    rate: { type: "number", description: "Rate per unit of the raw material" },
                    unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
                    godown: { type: "string", description: "Godown for this component. Auto-fills only if this company has exactly one godown; required if it has more than one." },
                    batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
                  },
                  required: ["stockItem", "qty", "rate", "unit"],
                },
              },
            },
            required: ["stockItem", "qty", "rate", "unit", "dueDate", "components"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI." },
      },
      required: ["date", "voucherNumber", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "create_job_work_out_order",
    description:
      "Create a Job Work Out Order in TallyPrime — used when this company is the principal, sending raw " +
      "materials out to a job worker (subcontractor) and expecting a finished item back. Mirror image of " +
      "create_job_work_in_order: each item line is the finished item expected to be received from the job " +
      "worker, plus a nested list of components — the raw materials this company will send out for that item. " +
      "Same nested XML structure as create_job_work_in_order, with the accounting direction flipped (matching " +
      "the existing Sales-side vs Purchase-side sign convention already used by create_sales_order vs " +
      "create_purchase_order in this connector) since this voucher represents an inward expected receipt rather " +
      "than an outward delivery. Confirmed live: creates cleanly with no exceptions. Same voucher-type-active " +
      "prerequisite and required orderNumber/dueDate as create_job_work_in_order.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Order date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Job worker (subcontractor) ledger name" },
        items: {
          type: "array",
          description: "One entry per finished item expected back from the job worker.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the finished/output stock item expected back" },
              qty: { type: "number", description: "Quantity of the finished item expected" },
              rate: { type: "number", description: "Rate per unit of the finished item" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              dueDate: { type: "string", description: "Expected receipt date for this line, DD-MM-YYYY. REQUIRED." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              components: {
                type: "array",
                description: "Raw materials this company will send out to the job worker for this finished item.",
                items: {
                  type: "object",
                  properties: {
                    stockItem: { type: "string", description: "Exact name of the raw material stock item" },
                    qty: { type: "number", description: "Quantity of raw material to be sent out" },
                    rate: { type: "number", description: "Rate per unit of the raw material" },
                    unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
                    godown: { type: "string", description: "Godown for this component. Auto-fills only if this company has exactly one godown; required if it has more than one." },
                    batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
                  },
                  required: ["stockItem", "qty", "rate", "unit"],
                },
              },
            },
            required: ["stockItem", "qty", "rate", "unit", "dueDate", "components"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI. Independent of voucherNumber." },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Job Work Out Order). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one. Distinct from orderNumber.",
        },
      },
      required: ["date", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "update_job_work_out_order",
    description:
      "Update an existing Job Work Out Order in TallyPrime, replacing its item lines (and their component " +
      "lists), party, order number, and narration. Same fields as create_job_work_out_order, plus " +
      "voucherNumber. Matched the same way as update_job_work_in_order.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing order's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the job work order to update" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Job worker (subcontractor) ledger name" },
        items: {
          type: "array",
          description: "One entry per finished item — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the finished/output stock item expected back" },
              qty: { type: "number", description: "Quantity of the finished item expected" },
              rate: { type: "number", description: "Rate per unit of the finished item" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              dueDate: { type: "string", description: "Expected receipt date for this line, DD-MM-YYYY. REQUIRED." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              components: {
                type: "array",
                description: "Raw materials this company will send out to the job worker for this finished item.",
                items: {
                  type: "object",
                  properties: {
                    stockItem: { type: "string", description: "Exact name of the raw material stock item" },
                    qty: { type: "number", description: "Quantity of raw material to be sent out" },
                    rate: { type: "number", description: "Rate per unit of the raw material" },
                    unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
                    godown: { type: "string", description: "Godown for this component. Auto-fills only if this company has exactly one godown; required if it has more than one." },
                    batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
                  },
                  required: ["stockItem", "qty", "rate", "unit"],
                },
              },
            },
            required: ["stockItem", "qty", "rate", "unit", "dueDate", "components"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI." },
      },
      required: ["date", "voucherNumber", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "create_sales_quotation",
    description:
      "Create a Sales Quotation in TallyPrime — a pre-order price quote to a prospective customer, one step " +
      "before create_sales_order. Same item-line shape as create_sales_order, including the same orderNumber " +
      "(REFERENCE) and per-item dueDate requirements — confirmed live that Tally classifies Sales Quotation as " +
      "an Order-class voucher (PARENT 'Sales Order' in get_voucher_types) and rejects it the same way without " +
      "them. Same voucher-type-active prerequisite as create_delivery_note. Follow up with create_sales_order " +
      "once the customer accepts.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Quotation date in DD-MM-YYYY format" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Prospective customer ledger name" },
        items: {
          type: "array",
          description: "One entry per line.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity quoted" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              salesLedger: { type: "string", description: "Sales ledger this line's amount is notionally posted to" },
              dueDate: { type: "string", description: "Expected validity/delivery date for this line, DD-MM-YYYY. REQUIRED — same 'Due Date of Order' requirement as create_sales_order." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger", "dueDate"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI. Independent of voucherNumber." },
        voucherNumber: {
          type: "string",
          description:
            "Explicit voucher number. Normally omit and let Tally auto-number — but some Tally configurations stop " +
            "auto-numbering certain voucher types via the XML gateway (confirmed live for item-invoice types; " +
            "unconfirmed either way for Sales Quotation). If creation fails with a blank EXCEPTIONS:1, check " +
            "get_vouchers for the highest existing number of this voucher type and retry with voucherNumber set " +
            "to the next one. Distinct from orderNumber.",
        },
      },
      required: ["date", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "update_sales_quotation",
    description:
      "Update an existing Sales Quotation in TallyPrime, replacing its item lines, party, order number, and " +
      "narration. Same fields as create_sales_quotation, plus voucherNumber. Matched the same way as " +
      "update_sales_order.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Existing quotation's date in DD-MM-YYYY format" },
        voucherNumber: { type: "string", description: "Exact voucher number of the quotation to update" },
        narration: { type: "string", description: "Narration / description" },
        partyLedger: { type: "string", description: "Prospective customer ledger name" },
        items: {
          type: "array",
          description: "One entry per line — replaces all existing lines.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the stock item" },
              qty: { type: "number", description: "Quantity quoted" },
              rate: { type: "number", description: "Rate per unit" },
              unit: { type: "string", description: "Unit of measure — must match the stock item's unit" },
              salesLedger: { type: "string", description: "Sales ledger this line's amount is notionally posted to" },
              dueDate: { type: "string", description: "Expected validity/delivery date for this line, DD-MM-YYYY. REQUIRED." },
              godown: { type: "string", description: "Godown for this line. Auto-fills only if this company has exactly one godown; if it has more than one (e.g. Dubai/Sharjah/Ajman), this is required and the call fails naming the available godowns rather than guessing." },
              batchName: { type: "string", description: "Real batch/lot number, if the item has batch tracking. Defaults to 'Primary Batch'." },
              discountPercent: { type: "number", description: "Discount percentage applied to this line's amount. Optional." },
            },
            required: ["stockItem", "qty", "rate", "unit", "salesLedger", "dueDate"],
          },
        },
        orderNumber: { type: "string", description: "REQUIRED — the order reference shown as 'Order no.' in Tally's UI." },
      },
      required: ["date", "voucherNumber", "partyLedger", "items", "orderNumber"],
    },
  },
  {
    name: "create_group",
    description:
      "Create a new account group in TallyPrime, nested under a parent group, or rename/reparent an existing one " +
      "by passing oldName.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of the group (the new name, if renaming)" },
        oldName: { type: "string", description: "Existing group's current name — pass this to rename/reparent instead of creating a new group." },
        parent: {
          type: "string",
          description: "Parent group, e.g. 'Primary', 'Current Assets'",
        },
      },
      required: ["name", "parent"],
    },
  },
  {
    name: "create_stock_group",
    description:
      "Create a new Stock Group in TallyPrime, nested under a parent stock group. Distinct from create_group " +
      "(account groups like Sundry Debtors) — this is the category stock items are filed under (create_stock_item's " +
      "'group' field). Required before creating a stock item under a brand-new category that doesn't exist yet.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of the new stock group" },
        parent: { type: "string", description: "Parent stock group, e.g. 'Primary'" },
      },
      required: ["name", "parent"],
    },
  },
  {
    name: "create_unit",
    description:
      "Create a new Unit of Measure in TallyPrime — a simple unit (e.g. 'Kg', 'Box', 'Ltr') by default, or a " +
      "compound unit (e.g. 'Box of 12 Nos') by passing baseUnit/additionalUnit/conversion. Required before " +
      "creating or invoicing a stock item in a unit that doesn't exist yet — stock item/invoice tools fail with " +
      "'Unit does not exist!' otherwise. For a compound unit, both baseUnit and additionalUnit must already " +
      "exist as simple units first (confirmed live pattern: create both simple units, then the compound unit " +
      "referencing them). A simple unit's symbol (and baseUnit/additionalUnit, since those reference existing " +
      "simple units' symbols) cannot contain whitespace — confirmed live: Tally rejects that with 'Master name " +
      "contains invalid characters', checked client-side before this ever reaches Tally. A compound unit's own " +
      "display name (e.g. 'Box of 12 Nos') can still contain spaces.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "The unit symbol as referenced elsewhere, e.g. 'Kg', 'Box', 'Box of 12 Nos'" },
        formalName: { type: "string", description: "Full name, e.g. 'Kilograms'. Optional." },
        decimalPlaces: { type: "number", description: "Decimal precision for quantities in this simple unit. Defaults to 0 (whole numbers only, e.g. 'Nos'). Ignored for a compound unit." },
        baseUnit: { type: "string", description: "For a compound unit only: the larger/outer unit, e.g. 'Box'. Must already exist as a simple unit." },
        additionalUnit: { type: "string", description: "For a compound unit only: the smaller unit it's made of, e.g. 'Nos'. Must already exist as a simple unit. Required if baseUnit is set." },
        conversion: { type: "number", description: "For a compound unit only: how many additionalUnit make one baseUnit, e.g. 12. Required if baseUnit is set." },
      },
      required: ["symbol"],
    },
  },
  {
    name: "create_currency",
    description:
      "Add a currency to the company, so vouchers can be made in it. Any world currency by its three-letter code, or your own with name and symbol.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "e.g. 'USD', 'KWD': fills in name, symbol and decimals." },
        name: { type: "string", description: "Formal name, e.g. 'US Dollar'." },
        symbol: { type: "string", description: "Symbol shown before amounts." },
        decimalPlaces: { type: "number", description: "0 to 4." },
        decimalName: { type: "string", description: "e.g. 'cents'." },
        symbolAfterAmount: { type: "boolean", description: "true to show the symbol after the amount." },
      },
    },
  },
  {
    name: "create_godown",
    description:
      "Create a new Godown/Location in TallyPrime, optionally nested under a parent godown (e.g. a sub-location " +
      "under a main warehouse). Required before referencing a godown that doesn't exist yet on an invoice/voucher " +
      "line — those fail with 'Godown does not exist!' otherwise. Pass the parent's plain name, not a dotted path " +
      "(confirmed live: 'MAIN LOCATION.DUBAI' is invalid, 'MAIN LOCATION' as parent + 'DUBAI' as name is correct).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of the new godown" },
        parent: { type: "string", description: "Parent godown name, if nesting under an existing one. Omit for a top-level godown." },
      },
      required: ["name"],
    },
  },
  {
    name: "create_cost_category",
    description:
      "Create a new Cost Category in TallyPrime (a grouping of cost centres, e.g. 'Branch', 'Project'). Required " +
      "before creating a cost centre under a category that doesn't exist yet.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of the new cost category" },
        allocateToRevenue: { type: "boolean", description: "Allow allocation to revenue items. Defaults to true." },
        allocateToNonRevenue: { type: "boolean", description: "Allow allocation to non-revenue (balance sheet) items. Defaults to true." },
      },
      required: ["name"],
    },
  },
  {
    name: "create_cost_centre",
    description:
      "Create a new Cost Centre in TallyPrime (e.g. a department, branch, or project used to tag voucher entries " +
      "for cost tracking — see create_voucher's costCentre fields).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of the new cost centre" },
        category: { type: "string", description: "Cost category this belongs to. Defaults to 'Primary Cost Category' if omitted." },
        parent: { type: "string", description: "Parent cost centre, if nesting under an existing one." },
      },
      required: ["name"],
    },
  },
  {
    name: "create_voucher_type",
    description:
      "Create a new custom Voucher Type in TallyPrime (e.g. 'Bank Payment' as a sub-type of 'Payment', with its " +
      "own numbering series/abbreviation) — or rename/reconfigure an existing one by passing oldName. Base types " +
      "to derive from: 'Payment', 'Receipt', 'Journal', 'Contra', 'Sales', 'Purchase', 'Credit Note', 'Debit " +
      "Note', 'Stock Journal', 'Physical Stock', etc. — must be an exact existing voucher type name (check " +
      "get_voucher_types first). Setting numberingMethod explicitly is useful given the confirmed-live issue " +
      "where some Tally configurations stop auto-numbering item-invoice-mode voucher types via the XML gateway " +
      "unless a voucherNumber is supplied on every create call — see create_sales_invoice's voucherNumber note. " +
      "Confirmed live separately: a brand-new custom voucher type created WITHOUT numberingMethod set can accept " +
      "vouchers with a completely blank voucher number (not even '1') — pass numberingMethod: 'Automatic' " +
      "explicitly to avoid ending up with unreferenceable vouchers you can only look up/delete by date.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of the voucher type (the new name, if renaming)" },
        oldName: { type: "string", description: "Existing voucher type's current name — pass this to rename/reconfigure instead of creating a new one." },
        parent: { type: "string", description: "Base voucher type this derives from, e.g. 'Payment', 'Sales', 'Journal'. Must already exist (see get_voucher_types)." },
        numberingMethod: {
          type: "string",
          description:
            "'Automatic', 'Manual', 'Automatic (Manual Override)', or 'Multi User Auto'. Controls whether Tally " +
            "auto-assigns voucher numbers on create, and whether an explicit voucherNumber is accepted/required.",
        },
        abbreviation: { type: "string", description: "Short code shown for this voucher type in reports, e.g. 'Bank Pymt'." },
        preventDuplicates: { type: "boolean", description: "Reject a new voucher if its number duplicates an existing one of this type." },
        useAsManufacturingJournal: {
          type: "boolean",
          description:
            "Flag this voucher type as a Manufacturing Journal (only meaningful with parent 'Stock Journal'). " +
            "Same underlying voucher XML as a plain Stock Journal — this only changes how Tally labels/reports " +
            "it. Pass this voucher type's name as 'voucherType' to create_stock_journal/update_stock_journal to " +
            "post against it instead of the generic 'Stock Journal' type.",
        },
        extraFields: { type: "object", description: "Escape hatch for any other native Tally VOUCHERTYPE field by exact XML tag name — not validated." },
      },
      required: ["name", "parent"],
    },
  },
  {
    name: "create_stock_item",
    description: "Create a new stock item in TallyPrime",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of the new stock item" },
        group: {
          type: "string",
          description: "Stock group, e.g. 'Primary' (use 'Primary' if there are no custom stock groups)",
        },
        unit: { type: "string", description: "Unit of measure, e.g. 'Nos', 'Kg', 'Box'" },
        openingBalance: { type: "number", description: "Opening quantity (optional, defaults to 0)" },
        openingRate: { type: "number", description: "Opening rate per unit (optional, defaults to 0)" },
        description: { type: "string", description: "Free-text description of the item." },
        partNumber: { type: "string", description: "Part number for this item, e.g. a manufacturer's catalogue number." },
        costingMethod: {
          type: "string",
          description:
            "Stock valuation method for this item, e.g. 'Avg. Cost', 'FIFO', 'LIFO Perpetual', 'Std.Cost'. Plain text matching Tally's own dropdown options exactly.",
        },
        hsnCode: {
          type: "string",
          description:
            "India HSN/SAC code for this item, e.g. '85071000'. Lives in Tally's own date-versioned GST Details list (confirmed live) — setting this or taxability writes a new GST Details entry effective from gstDetailsApplicableFrom.",
        },
        taxability: {
          type: "string",
          description: "India GST taxability for this item — 'Taxable', 'Exempt', or 'Nil Rated'. Same GST Details entry as hsnCode.",
        },
        gstRate: { type: "number", description: "India: total GST rate in percent, e.g. 18 (9 + 9, or 18 between states)." },
        gstCess: { type: "number", description: "India: cess in percent." },
        gstDetailsApplicableFrom: {
          type: "string",
          description:
            "Date in DD-MM-YYYY format from which this hsnCode/taxability entry is effective. Defaults to today if either field is set and this is omitted — required internally by Tally for the entry to persist (it's a date-versioned list).",
        },
        gstTypeOfSupply: {
          type: "string",
          description: "India GST type of supply for this item — 'Goods' or 'Services'. Confirmed live as a real, independently settable field (flat, not part of the GST Details list).",
        },
        isReverseChargeApplicable: {
          type: "boolean",
          description: "Whether reverse-charge GST applies to this item. Same date-versioned GST Details entry as hsnCode/taxability — setting this alone also creates/updates that entry.",
        },
        gstIneligibleItc: {
          type: "boolean",
          description: "Whether input tax credit on this item is ineligible under GST. Same date-versioned GST Details entry as hsnCode/taxability — setting this alone also creates/updates that entry.",
        },
        rateOfVat: { type: "number", description: "VAT rate percentage for this item, e.g. 5." },
        ignoreNegativeStock: {
          type: "boolean",
          description: "Allow this item's stock to go negative without a warning/block.",
        },
        extraFields: {
          type: "object",
          description:
            "Escape hatch for any other native Tally stock item field not covered above — pass exact Tally XML tag names as keys. Not validated; use exact field names from a master export.",
          additionalProperties: { type: "string" },
        },
      },
      required: ["name", "group", "unit"],
    },
  },
  {
    name: "update_stock_item",
    description: "Update an existing stock item in TallyPrime — same fields as create_stock_item, all optional except name.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact name of the existing stock item" },
        group: { type: "string", description: "New stock group" },
        unit: { type: "string", description: "New unit of measure" },
        description: { type: "string", description: "Free-text description of the item." },
        partNumber: { type: "string", description: "Part number for this item, e.g. a manufacturer's catalogue number." },
        costingMethod: {
          type: "string",
          description:
            "Stock valuation method for this item, e.g. 'Avg. Cost', 'FIFO', 'LIFO Perpetual', 'Std.Cost'. Plain text matching Tally's own dropdown options exactly.",
        },
        hsnCode: {
          type: "string",
          description:
            "India HSN/SAC code for this item, e.g. '85071000'. Lives in Tally's own date-versioned GST Details list (confirmed live) — setting this or taxability writes a new GST Details entry effective from gstDetailsApplicableFrom.",
        },
        taxability: {
          type: "string",
          description: "India GST taxability for this item — 'Taxable', 'Exempt', or 'Nil Rated'. Same GST Details entry as hsnCode.",
        },
        gstRate: { type: "number", description: "India: total GST rate in percent, e.g. 18 (9 + 9, or 18 between states)." },
        gstCess: { type: "number", description: "India: cess in percent." },
        gstDetailsApplicableFrom: {
          type: "string",
          description:
            "Date in DD-MM-YYYY format from which this hsnCode/taxability entry is effective. Defaults to today if either field is set and this is omitted — required internally by Tally for the entry to persist (it's a date-versioned list).",
        },
        gstTypeOfSupply: {
          type: "string",
          description: "India GST type of supply for this item — 'Goods' or 'Services'. Confirmed live as a real, independently settable field (flat, not part of the GST Details list).",
        },
        isReverseChargeApplicable: {
          type: "boolean",
          description: "Whether reverse-charge GST applies to this item. Same date-versioned GST Details entry as hsnCode/taxability — setting this alone also creates/updates that entry.",
        },
        gstIneligibleItc: {
          type: "boolean",
          description: "Whether input tax credit on this item is ineligible under GST. Same date-versioned GST Details entry as hsnCode/taxability — setting this alone also creates/updates that entry.",
        },
        rateOfVat: { type: "number", description: "VAT rate percentage for this item, e.g. 5." },
        ignoreNegativeStock: { type: "boolean", description: "Allow this item's stock to go negative without a warning/block." },
        extraFields: {
          type: "object",
          description: "Escape hatch for any other native Tally stock item field, same as on create_stock_item.",
          additionalProperties: { type: "string" },
        },
      },
      required: ["name"],
    },
  },
  {
    name: "delete_stock_item",
    description:
      "Delete a stock item from TallyPrime. Fails if it has transactions posted against it. If deleting a voucher that " +
      "used this item in the same turn, delete the voucher first and confirm it succeeded before calling this — doing " +
      "both in parallel can race (confirmed live). If this item was used in both a Sales AND a Purchase item-invoice, " +
      "it may return 'Cannot be deleted!' even with zero balance and no transactions left — fixed by Company Data → " +
      "Rewrite in Tally itself (confirmed live), not by retrying.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact name of the stock item to delete" },
      },
      required: ["name"],
    },
  },
  {
    name: "set_bill_of_materials",
    description:
      "Attach a Bill of Materials (recipe) to an existing finished-goods stock item, so a Manufacturing/Stock " +
      "Journal producing this item can have its component quantities computed from a fixed ratio instead of " +
      "typed by hand every time. Uses Tally's native MULTICOMPONENTLIST.LIST structure. This is a pure " +
      "convenience layer over create_stock_journal — it does not affect stock or post anything by itself; you " +
      "still call create_stock_journal to actually record a production run, scaling each component's qty by " +
      "the ratio to basicQty yourself (this tool does not auto-compute that scaling for you). EXTRAPOLATED from " +
      "a genuine Tally-exported XML template's stock item master shape, not reverse-engineered from a real " +
      "manually-created BOM — verify carefully after use, especially natureOfItem's accepted values.",
    inputSchema: {
      type: "object",
      properties: {
        stockItem: { type: "string", description: "Exact name of the existing finished-goods stock item to attach this BOM to" },
        componentListName: { type: "string", description: "Name for this BOM/recipe (Tally allows more than one per item). Defaults to 'Primary'." },
        basicQty: { type: "number", description: "The quantity of stockItem this recipe produces (the ratio base). Defaults to 1." },
        unit: { type: "string", description: "Unit of measure for basicQty, e.g. 'Nos'." },
        components: {
          type: "array",
          description: "The raw materials (and any co-products/scrap) in this recipe.",
          items: {
            type: "object",
            properties: {
              stockItem: { type: "string", description: "Exact name of the component stock item" },
              qty: { type: "number", description: "Quantity of this component required to produce basicQty of the finished item" },
              unit: { type: "string", description: "Unit of measure for qty" },
              natureOfItem: {
                type: "string",
                enum: ["Component", "Co-Product", "By-Product", "Scrap"],
                description: "What role this line plays in the recipe. Defaults to 'Component' (a consumed raw material).",
              },
              godown: { type: "string", description: "Godown this component is normally drawn from (optional)." },
            },
            required: ["stockItem", "qty", "unit"],
          },
        },
      },
      required: ["stockItem", "components"],
    },
  },
  {
    name: "update_voucher",
    description:
      "Update an existing voucher in TallyPrime. Anything not passed stays as it is: narration, reference, buyer " +
      "details, and each line's cost centre, bill reference, description and cheque details (pass \"\" or [] to remove " +
      "one). To change only the narration or another header detail, leave the lines out entirely; if lines are passed, " +
      "pass all of them. " +
      "The voucher is matched by type + date + voucher number, so that combination must be unique " +
      "and must exactly match an existing voucher (use get_ledger_vouchers or get_vouchers first to confirm it). " +
      "Either pass debitLedger/creditLedger/amount for a simple 2-leg voucher, or pass 'entries' for 3+ lines, " +
      "same as create_voucher. The type, date and number must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type, e.g. 'Payment', 'Receipt', 'Journal'" },
        voucherNumber: { type: "string", description: "Exact voucher number of the voucher to update" },
        date: { type: "string", description: "Existing voucher's date in DD-MM-YYYY format" },
        reference: {
          type: "string",
          description:
            "Free-text reference for this voucher, backed by Tally's voucher-level REFERENCE field — same field " +
            "and same independence from voucherNumber/bill references as on create_voucher.",
        },
        referenceDate: {
          type: "string",
          description: "Date for the reference above, in DD-MM-YYYY format (Tally's REFERENCEDATE field). Independent of the voucher's own date.",
        },
        buyerTrn: { type: "string", description: "The buyer's TRN on this voucher — same voucher-level field and Sales-class caveat as create_voucher's buyerTrn." },
        buyerName: { type: "string", description: "Name to print in this voucher's Buyer (Bill to) box, when it should differ from the customer ledger's own name — Tally's per-voucher Party Details mailing name. The ledger itself is not changed. Useful when many sales are posted against one shared ledger (e.g. cash or card sales) but each invoice needs its own readable buyer name." },
        buyerState: { type: "string", description: "The buyer's Emirate/state on this voucher's Party Details." },
        buyerCountry: { type: "string", description: "The buyer's country on this voucher's Party Details." },
        placeOfSupplyEmirate: { type: "string", description: "UAE VAT Place of Supply Emirate for this voucher." },
        placeOfSupplyCountry: { type: "string", description: "UAE VAT Place of Supply Country for this voucher." },
        narration: { type: "string", description: "New narration / description for the voucher" },
        mode: { type: "string", enum: ["As Voucher", "Accounting Invoice"], description: "Tally's voucher entry mode (the 'Change Voucher Mode' choice in the voucher screen). 'Accounting Invoice' posts it as an invoice with plain ledger lines, the way invoice-mode Tax Invoices are entered — partyLedger is then required. 'As Voucher' posts the normal Dr/Cr voucher view and records that mode. Omit to post the normal voucher view without stamping a mode (right for Payment, Receipt, Contra). For Item Invoice (stock lines) use create_sales_invoice and its siblings instead." },
        voucherCostCentre: { type: "string", description: "Tally's 'Cost Centre/Classes' box at the top of an invoice screen — needs mode 'Accounting Invoice'. Fills the box and, as Tally itself does, allocates this cost centre to every line whose ledger has cost centres applicable (a line's own costCentre wins). Use this rather than setting costCentre line by line when the whole invoice belongs to one cost centre." },
        partyLedger: { type: "string", description: "The customer or supplier ledger the invoice is raised on — required with mode 'Accounting Invoice', and must be one of this voucher's own ledger lines (it's placed first and marked as the party, as Tally does)." },
        debitLedger: { type: "string", description: "Ledger name to debit (simple 2-leg mode; omit if using 'entries')" },
        creditLedger: { type: "string", description: "Ledger name to credit (simple 2-leg mode; omit if using 'entries')" },
        amount: { type: "number", description: "New amount of the transaction (simple 2-leg mode; omit if using 'entries')" },
        debitCostCentre: { type: "string", description: "Cost centre to allocate the debit leg to (optional)." },
        creditCostCentre: { type: "string", description: "Cost centre to allocate the credit leg to (optional)." },
        debitDescription: {
          type: "array",
          items: { type: "string" },
          description:
            "Additional description lines for the debit leg (Tally's 'Additional Descriptions for Ledgers'), one array " +
            "entry per line. Omit to keep the existing ones, or pass [] to remove them.",
        },
        creditDescription: { type: "array", items: { type: "string" }, description: "Same as debitDescription, for the credit leg." },
        costCategory: {
          type: "string",
          description: "Cost category the cost centre belongs to. Defaults to 'Primary Cost Category'.",
        },
        entries: {
          type: "array",
          description:
            "For a voucher with more than 2 lines: an array of { ledgerName, amount, type: 'debit'|'credit', " +
            "billName?, billType?, costCentre?, costCategory?, description? }, same shape as create_voucher's entries. Debit and " +
            "credit amounts must sum to the same total. When provided, this replaces debitLedger/creditLedger/amount.",
          items: {
            type: "object",
            properties: {
              ledgerName: { type: "string" },
              amount: { type: "number" },
              type: { type: "string", enum: ["debit", "credit"] },
              billName: { type: "string" },
              billType: { type: "string" },
              costCentre: {
                type: "string",
                description:
                  "Cost centre for this line only. The ledger must have cost centres applicable. For an invoice's 'Cost Centre/Classes' box, use voucherCostCentre instead.",
              },
              costCategory: { type: "string" },
              description: { type: "array", items: { type: "string" }, description: "Additional description lines for this ledger line, one array entry per line." },
            },
            required: ["ledgerName", "amount", "type"],
          },
        },
      },
      required: ["voucherType", "voucherNumber", "date"],
    },
  },
  {
    name: "delete_voucher",
    description:
      "Permanently delete an existing voucher from TallyPrime — removes it entirely with no trace (distinct " +
      "from cancelling, which keeps it visible but marked Cancelled). The voucher is matched by type + date + " +
      "voucher number, so that combination must be unique and must exactly match an existing voucher (use " +
      "get_ledger_vouchers or get_vouchers first to confirm it). This has no undo. The type, date and number " +
      "must match exactly one voucher.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string", description: "Voucher type, e.g. 'Payment', 'Receipt', 'Journal'" },
        voucherNumber: { type: "string", description: "Exact voucher number of the voucher to delete" },
        date: { type: "string", description: "Existing voucher's date in DD-MM-YYYY format" },
      },
      required: ["voucherType", "voucherNumber", "date"],
    },
  },
  {
    name: "sync_to_sql",
    description:
      "Pull ledgers, groups, and stock items from TallyPrime into this session's SQL cache (in-memory — gone when " +
      "this session ends), so query_sql can run fast arbitrary queries without hitting Tally each time. Every " +
      "sync/query tool checks which company is actually open in Tally right before touching the cache and clears " +
      "it if that's changed since the last one — however the switch happened (set_company, Tally's own UI, or a " +
      "connector restart) — so a stale company's rows never silently answer under a new company's name; the " +
      "return message says so when it happens. Does NOT sync vouchers — use sync_vouchers_to_sql for those, one " +
      "date range at a time.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "sync_vouchers_to_sql",
    description:
      "Pull voucher HEADERS (date, type, number, party ledger, amount, narration — not line items) for one date " +
      "range into this session's SQL cache (in-memory, gone when the session ends), so query_sql can " +
      "aggregate/report on them (e.g. sales by customer by month) without re-fetching from Tally. Call this once " +
      "per chunk to build up full multi-year history for the CURRENTLY OPEN company within this session — " +
      "re-running for the SAME range just refreshes it (safe to re-run), and each call only touches vouchers " +
      "within its own date range, so calling it for 2024 then 2025 gives you both, not just the latest. Checks " +
      "which company is actually open in Tally first and clears the whole cache if it's changed since the last " +
      "sync/query — however that happened, not just via set_company — so a prior company's vouchers never " +
      "silently mix into this one's results. " +
      "IMPORTANT: pick a chunk size that won't " +
      "time out — a full year (~7,500 vouchers here) took ~6s against the 10s request timeout; prefer quarterly " +
      "or monthly chunks for a busy company, and back off further if a call times out. Does not include stock " +
      "item / ledger line detail (see get_ledger_vouchers/get_vouchers for that).",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date in DD-MM-YYYY format" },
        to: { type: "string", description: "End date in DD-MM-YYYY format" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "sync_voucher_items_to_sql",
    description:
      "Pull voucher INVENTORY LINE ITEMS (stock item, qty, rate, amount, godown, batch — one row per stock line; a line " +
      "spread over several godowns/batches shows their names joined with ' + ' and keeps the line's full total) for one date range into this session's SQL cache, so query_sql can compute movement " +
      "analysis, godown-wise stock, or batch detail directly. This is the raw data those analyses need — Tally " +
      "has no exportable 'Movement Analysis'/'Stock Ageing Analysis'/'Godown Summary' report reachable over the " +
      "gateway (confirmed live against all 138 registered report names, and confirmed live that per-godown " +
      "$ClosingBalance/SVGODOWNNAME scoping doesn't work either), so this connector doesn't try to replicate " +
      "those as report tools — pull the line items with this, then write the aggregation as SQL. qty/amount are " +
      "UNSIGNED as Tally stores them on the inventory entry; use is_deemed_positive together with voucher_type " +
      "to work out inward vs outward direction. A voucher with no stock items (Payment, Journal, etc.) " +
      "contributes zero rows, not an empty one. Same chunked, additive-by-date-range model and same timeout " +
      "caution as sync_vouchers_to_sql — quarterly/monthly chunks for a busy company. Checks which company is " +
      "actually open in Tally first and clears the whole cache if it's changed since the last sync/query — " +
      "however that happened, not just via set_company.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date in DD-MM-YYYY format" },
        to: { type: "string", description: "End date in DD-MM-YYYY format" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "sync_voucher_ledger_entries_to_sql",
    description:
      "Pull voucher LEDGER LINES (which ledger each voucher posted to, the amount, cost centre, and bill " +
      "allocation — one row per ledger line; several bills on one line are joined with ' + ') for one date range into this session's SQL " +
      "cache. This is the piece get_vouchers/sync_vouchers_to_sql can't give you — those return only each " +
      "voucher's single overall total, not which ledgers it actually posted to and for how much. Use this " +
      "whenever a ledger's balance needs to be broken down by the vouchers that make it up — e.g. a combined " +
      "VAT ledger split into Output vs Input (GROUP BY ledger, voucher_type), or reconciling a party ledger's " +
      "movements voucher by voucher. amount is SIGNED (negative for a debit line, positive for a credit line — " +
      "confirmed live: a Sales invoice's party ledger line comes back negative while its Sales/VAT lines come " +
      "back positive, summing to zero across the voucher) — sum it directly. description carries a ledger line's " +
      "'Additional Descriptions for Ledgers' text (several lines joined with ' | ', null where none). Same chunked, additive-by-date-" +
      "range model and same timeout caution as sync_vouchers_to_sql/sync_voucher_items_to_sql — quarterly/" +
      "monthly chunks for a busy company. Checks which company is actually open in Tally first and clears the " +
      "whole cache if it's changed since the last sync/query — however that happened, not just via set_company.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date in DD-MM-YYYY format" },
        to: { type: "string", description: "End date in DD-MM-YYYY format" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "query_sql",
    description:
      "Run a read-only SQL SELECT query against this session's in-memory cache (gone when the session ends). " +
      "Tables: ledgers(name, parent, closing_balance, trn, state, country), groups(name, parent), stock_items(name, parent, " +
      "closing_balance), vouchers(guid, date, voucher_type, voucher_number, party_ledger, amount, narration), " +
      "voucher_items(voucher_guid, date, voucher_type, voucher_number, stock_item, qty, rate, amount, " +
      "is_deemed_positive, godown, batch), voucher_ledger_entries(voucher_guid, date, voucher_type, " +
      "voucher_number, ledger, amount, is_deemed_positive, cost_centre, bill_name, bill_type, description) — all six populated " +
      "only by explicitly calling sync_to_sql/sync_vouchers_to_sql/sync_voucher_items_to_sql/" +
      "sync_voucher_ledger_entries_to_sql first. Movement analysis, godown-wise stock, and batch/ageing detail " +
      "are just SELECTs over voucher_items — there is no separate report tool for them. Splitting a ledger's " +
      "balance apart by voucher (e.g. a combined VAT ledger into Output vs Input), or reconciling a party " +
      "ledger's movements voucher by voucher, is just a SELECT over voucher_ledger_entries the same way — " +
      "voucher_ledger_entries.amount is signed (negative debit, positive credit), so GROUP BY ledger, " +
      "voucher_type with SUM(amount) is the natural query. " +
      "profit_and_loss(ledger_name, group_name, closing_balance, period_from, period_to), " +
      "stock_summary(name, parent, opening_qty, closing_qty, opening_value, closing_value, as_of_date), " +
      "balance_sheet(group_name, amount, as_of_date), trial_balance(name, debit_amount, credit_amount, " +
      "period_from, period_to), vat_summary(ledger_name, category, closing_balance, period_from, period_to), and " +
      "gst_summary(ledger_name, category, closing_balance, period_from, period_to) are populated automatically, " +
      "no separate sync step — every get_profit_and_loss/get_stock_summary/get_balance_sheet/get_trial_balance/" +
      "get_vat_liability_summary/get_gst_liability_summary call refreshes its table with that call's result, so a " +
      "follow-up question about the same report can query it here instead of re-fetching from Tally. Each of " +
      "these six only ever holds the most recent call's data, not a history — re-call the report tool if you " +
      "need a different period. Every call here checks which company is actually open in Tally right now against " +
      "what the cache was last synced/queried for, however that company was arrived at (set_company, Tally's own " +
      "UI, or a connector restart) — a mismatch clears the stale cache and refuses to run, rather than silently " +
      "answering with a previous company's rows under the new company's name.",
    inputSchema: {
      type: "object",
      properties: {
        sql: { type: "string", description: "A single SELECT statement" },
      },
      required: ["sql"],
    },
  },
  {
    name: "get_bill_ageing",
    description:
      "Who owes us (or whom we owe) and for how long, as of any date: each party's balance split into age buckets, the open bills behind it, and what isn't linked to any bill.",
    inputSchema: {
      type: "object",
      properties: {
        side: { type: "string", enum: ["receivable", "payable"] },
        asOf: { type: "string", description: "DD-MM-YYYY" },
        party: { type: "string", description: "One party only (exact ledger name)." },
        agedFrom: { type: "string", enum: ["bill date", "due date"], description: "Default 'bill date'. 'due date' uses the credit days on the bill." },
        buckets: { type: "array", items: { type: "number" }, description: "Upper day limits, default [30, 60, 90]." },
      },
      required: ["side", "asOf"],
    },
  },
  {
    name: "get_bank_reconciliation",
    description:
      "Bank reconciliation for one bank ledger: balance as per books, entries with no bank date yet, and the balance the bank statement should show.",
    inputSchema: {
      type: "object",
      properties: {
        bankLedger: { type: "string" },
        asOf: { type: "string", description: "DD-MM-YYYY" },
        from: { type: "string", description: "Look at entries from this date, DD-MM-YYYY. Defaults to the start of the financial year." },
      },
      required: ["bankLedger", "asOf"],
    },
  },
  {
    name: "set_bank_dates",
    description:
      "Mark entries as cleared by the bank (Tally's bank reconciliation) by setting their bank date, up to 100 at a time. Nothing else on the vouchers changes. Take the dates from the bank statement; never guess one.",
    inputSchema: {
      type: "object",
      properties: {
        bankLedger: { type: "string" },
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: {
              voucherType: { type: "string" },
              voucherNumber: { type: "string" },
              date: { type: "string", description: "The voucher's date, DD-MM-YYYY" },
              bankDate: { type: "string", description: "Date on the bank statement, DD-MM-YYYY; '' to mark it not cleared again." },
              guid: { type: "string", description: "Only if two vouchers share type, number and date." },
            },
            required: ["voucherType", "voucherNumber", "date", "bankDate"],
          },
        },
      },
      required: ["bankLedger", "entries"],
    },
  },
  {
    name: "set_cost_centres_on",
    description:
      "Turn cost centres on (or off) for many ledgers at once, by name or by whole group. If they are off for the company, turns that on first.",
    inputSchema: {
      type: "object",
      properties: {
        ledgers: { type: "array", items: { type: "string" }, description: "Exact ledger names." },
        groups: { type: "array", items: { type: "string" }, description: "Groups: every ledger under them." },
        on: { type: "boolean", description: "Default true." },
      },
    },
  },
  {
    name: "assign_cost_centres",
    description:
      "Put vouchers that are already in Tally under cost centres, by ledger, for a period: each ledger line, and the invoice's Cost Centre box. First call lists what would change; after the user agrees, call again with apply: true. Everything else on the vouchers stays and is compared.",
    inputSchema: {
      type: "object",
      properties: {
        assignments: {
          type: "array",
          description: "Which ledgers go to which cost centre.",
          items: {
            type: "object",
            properties: {
              costCentre: { type: "string", description: "An existing cost centre." },
              ledgers: { type: "array", items: { type: "string" }, description: "Exact ledger names." },
              groups: { type: "array", items: { type: "string" }, description: "Groups: every ledger under them." },
            },
            required: ["costCentre"],
          },
        },
        from: { type: "string", description: "DD-MM-YYYY" },
        to: { type: "string", description: "DD-MM-YYYY" },
        voucherTypes: { type: "array", items: { type: "string" }, description: "Only these voucher types." },
        replaceExisting: { type: "boolean", description: "true to also change lines that have another cost centre. Default false." },
        voucherBox: { type: "boolean", description: "Fill the invoice's Cost Centre box too. Default true." },
        apply: { type: "boolean", description: "true to save. Only after the user has seen the list and agreed." },
        limit: { type: "number", description: "Vouchers per call, up to 200 (default 50)." },
      },
      required: ["assignments", "from", "to"],
    },
  },
  {
    name: "search_vouchers",
    description: "Find vouchers by anything on them: words, amount, ledger, party, number, cheque or bill. Covers the current financial year unless dates are given.",
    inputSchema: {
      type: "object",
      properties: {
        ...FIND,
        from: { type: "string", description: "DD-MM-YYYY" },
        to: { type: "string", description: "DD-MM-YYYY" },
        limit: { type: "number", description: "Default 50." },
      },
    },
  },
  {
    name: "edit_vouchers",
    description:
      "Make the same change to many vouchers: move lines from one ledger to another, or change narration or reference. First call lists what would change; after the user agrees, call again with apply: true. Everything else stays and is compared.",
    inputSchema: {
      type: "object",
      properties: {
        find: { type: "object", description: "Which vouchers, as in search_vouchers, or guids from it.", properties: { ...FIND, guids: { type: "array", items: { type: "string" } } } },
        change: {
          type: "object",
          properties: {
            ledgerFrom: { type: "string", description: "Exact ledger name on the lines now." },
            ledgerTo: { type: "string", description: "Exact ledger to use instead." },
            narration: { type: "string", description: "New narration for all of them." },
            narrationFind: { type: "string", description: "Text to replace in the narration." },
            narrationReplace: { type: "string" },
            narrationAdd: { type: "string", description: "Text to add at the end." },
            reference: { type: "string" },
          },
        },
        from: { type: "string", description: "DD-MM-YYYY" },
        to: { type: "string", description: "DD-MM-YYYY" },
        apply: { type: "boolean", description: "true to save. Only after the user has seen the list and agreed." },
        limit: { type: "number", description: "Vouchers per call, up to 200 (default 50)." },
      },
      required: ["find", "change", "from", "to"],
    },
  },
  {
    name: "match_bank_statement",
    description:
      "Compare a bank statement with a bank ledger: what matches, what isn't sure, what is only on the statement and what is only in Tally. First call changes nothing; after the user agrees, apply: true sets the bank dates of the matched lines. It never posts entries.",
    inputSchema: {
      type: "object",
      properties: {
        bankLedger: { type: "string" },
        lines: {
          type: "array",
          description: "Every line of the statement.",
          items: {
            type: "object",
            properties: { date: { type: "string", description: "DD-MM-YYYY" }, amount: { type: "number", description: "Money in is positive, money out negative." }, reference: { type: "string", description: "Cheque or transfer number." }, description: { type: "string" } },
            required: ["date", "amount"],
          },
        },
        daysApart: { type: "number", description: "Days between voucher and bank date still taken as a match (default 10)." },
        apply: { type: "boolean", description: "true to save. Only after the user has seen the matches and agreed." },
      },
      required: ["bankLedger", "lines"],
    },
  },
  {
    name: "settle_bills",
    description:
      "Put receipts or payments left On Account against a party's open bills. Without settle, lists both sides. The user says which bills each one settles; never decide it yourself.",
    inputSchema: {
      type: "object",
      properties: {
        party: { type: "string", description: "Exact ledger name." },
        from: { type: "string", description: "DD-MM-YYYY" },
        to: { type: "string", description: "DD-MM-YYYY" },
        settle: {
          type: "array",
          items: {
            type: "object",
            properties: {
              voucherType: { type: "string" }, voucherNumber: { type: "string" }, date: { type: "string", description: "DD-MM-YYYY" }, guid: { type: "string" },
              bills: { type: "array", items: { type: "object", properties: { name: { type: "string", description: "Bill as in openBills." }, amount: { type: "number" } }, required: ["name", "amount"] } },
            },
            required: ["voucherType", "voucherNumber", "date", "bills"],
          },
        },
        apply: { type: "boolean", description: "true to save. Only after the user agreed." },
      },
      required: ["party", "from", "to"],
    },
  },
  {
    name: "get_statement_of_account",
    description: "Statement of account for one customer, supplier or any ledger: opening balance, every entry with a running balance, closing balance, and open bills by age.",
    inputSchema: { type: "object", properties: { party: { type: "string", description: "Exact ledger name." }, from: { type: "string", description: "DD-MM-YYYY" }, to: { type: "string", description: "DD-MM-YYYY" } }, required: ["party", "from", "to"] },
  },
  {
    name: "get_gst_return",
    description:
      "India: a working for GSTR-1 and GSTR-3B for a period, from the invoices, compared with the tax ledgers, with an HSN summary and a list of entries that need a decision.",
    inputSchema: {
      type: "object",
      properties: { from: { type: "string", description: "DD-MM-YYYY" }, to: { type: "string", description: "DD-MM-YYYY" }, invoices: { type: "boolean", description: "true to list every invoice of GSTR-1." } },
      required: ["from", "to"],
    },
  },
  {
    name: "get_profit_breakdown",
    description: "Income, expenses and profit side by side by month or by cost centre.",
    inputSchema: {
      type: "object",
      properties: { from: { type: "string", description: "DD-MM-YYYY" }, to: { type: "string", description: "DD-MM-YYYY" }, by: { type: "string", enum: ["month", "cost centre"] }, ledgerDetail: { type: "boolean", description: "true for a row per ledger instead of per group." } },
      required: ["from", "to", "by"],
    },
  },
  {
    name: "list_changes",
    description: "The vouchers this connector has posted, changed, deleted or cancelled in this company, newest first, with the id undo_changes needs.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Default 30." } } },
  },
  {
    name: "undo_changes",
    description:
      "Take back changes this connector made: an edited or cancelled voucher becomes what it was, a deleted one is put back, a new one is removed. Show the user which ones first (list_changes).",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "From list_changes." },
        overwriteLaterEdits: { type: "boolean", description: "Undo although the voucher was edited in Tally afterwards. That edit is lost: only when the user has been told and agrees." },
      },
      required: ["ids"],
    },
  },
  {
    name: "cancel_voucher",
    description:
      "Cancel a voucher: it keeps its number and date but no longer affects the books. Use this rather than delete_voucher for an issued invoice, so the number series has no gap. Confirm with the user first.",
    inputSchema: {
      type: "object",
      properties: {
        voucherType: { type: "string" },
        voucherNumber: { type: "string" },
        date: { type: "string", description: "DD-MM-YYYY" },
        narration: { type: "string", description: "Reason, saved as the narration." },
      },
      required: ["voucherType", "voucherNumber", "date"],
    },
  },
  {
    name: "get_uae_vat_return",
    description:
      "UAE VAT 201 working for a period: standard-rated sales by emirate, reverse charge, expenses with input VAT and the net payable, plus every entry that needs a decision (sales without VAT, no emirate, odd VAT). A working to check, not a filed return.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "DD-MM-YYYY" },
        to: { type: "string", description: "DD-MM-YYYY" },
        emirateBy: { type: "string", enum: ["place of supply", "company"], description: "Where box 1's emirate comes from: each invoice's place of supply (default) or the company's own emirate." },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "check_books",
    description:
      "Look through a period for things worth checking: possible duplicates, repeated or missing numbers, VAT-registered parties without a TRN, wrong TRNs, cash or bank below zero, wrong-side balances, suspense, On Account receipts, missing narrations.",
    inputSchema: {
      type: "object",
      properties: { from: { type: "string", description: "DD-MM-YYYY" }, to: { type: "string", description: "DD-MM-YYYY" } },
      required: ["from", "to"],
    },
  },
  {
    name: "get_audit_log",
    description:
      "Read this connector's append-only audit log — every tool call made through it (read or write), with " +
      "timestamp, arguments, outcome (success/error/denied), and a best-effort Tally company tag. Entries older " +
      "than 90 days are permanently deleted (checked once per server startup, not kept indefinitely) — this is " +
      "not a full historical record beyond that window. Use this to review what an agent actually did against " +
      "this Tally company, e.g. before trusting a session's claimed results, or to hand a reviewer a plain " +
      "record of every write made in a given period.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max number of most-recent matching entries to return. Defaults to 50." },
        toolFilter: { type: "string", description: "Only return entries for this exact tool name." },
        writesOnly: { type: "boolean", description: "Only return write calls (skip reads) — for reviewing what actually changed." },
        fromDate: { type: "string", description: "Inclusive start date, DD-MM-YYYY. Filters by when the call happened." },
        toDate: { type: "string", description: "Inclusive end date, DD-MM-YYYY." },
        company: {
          type: "string",
          description:
            "Only return entries tagged with this exact Tally company name. Tagging is best-effort — a call " +
            "made before this connector learned which company was open (via get_company_info, get_health_check, " +
            "or set_company) is stored with no company and won't match any value here.",
        },
        format: {
          type: "string",
          enum: ["json", "summary"],
          description:
            "'json' (default) returns the raw matching entries. 'summary' returns a compact table with " +
            "counts by outcome — meant to be handed to someone reviewing what changed, without them needing " +
            "to parse JSON themselves.",
        },
      },
    },
  },
  {
    name: "get_health_check",
    description:
      "Check whether this connector is actually safe and working right now: is Tally's gateway reachable, is a " +
      "company open (and which one), what TALLY_URL it's talking to, whether read-only mode is on, and which " +
      "tools (if any) are explicitly disabled. Use this before trusting a session, or when something feels off, " +
      "instead of inferring connector state from a single tool call's success/failure.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "preview_write",
    description:
      "Build the exact XML for any write tool WITHOUT sending it to Tally — nothing is touched. Returns a " +
      "previewId plus a plain-English description and the raw XML, so you (or whoever's reviewing) can see " +
      "precisely what would happen before it happens. Use this instead of calling a create_*/update_*/delete_* " +
      "tool directly whenever you want a human to review a batch of changes first — e.g. drafting several " +
      "vouchers from a folder of client documents, where posting the wrong one is costly. Every applicable " +
      "safety check this tool would normally run (e.g. finding the exact voucher for update_*/delete_voucher) " +
      "runs now, at preview time, so the preview already reflects any refusal. A preview expires after 15 minutes " +
      "and is single-use — call confirm_write with its previewId to actually post it, or just don't confirm it " +
      "if it's wrong. Never touches Tally with a write of its own (a preview makes at most the same read-only " +
      "lookups that tool would normally make first, such as finding the exact voucher or the cost centre check) — so unlike every other write tool, preview_write still works even when read-only mode is " +
      "on. confirm_write is the one that's actually blocked by read-only mode.",
    inputSchema: {
      type: "object",
      properties: {
        toolName: {
          type: "string",
          description:
            "Exact name of the write tool to preview, e.g. 'create_sales_invoice' or 'update_voucher'. Must be " +
            "a create_*/update_*/delete_* tool or set_bill_of_materials — read tools, context-switching, SQL " +
            "sync, and audit tools have nothing to preview and aren't accepted here.",
        },
        args: {
          type: "object",
          description: "The exact same arguments you'd pass to that tool directly.",
        },
      },
      required: ["toolName", "args"],
    },
  },
  {
    name: "confirm_write",
    description:
      "Post a previously-built preview to Tally — this is the only tool that actually writes, when the batch " +
      "went through preview_write first. Takes the previewId from a prior preview_write call and sends that " +
      "exact XML, unchanged, to Tally. A previewId can only be confirmed once — reusing an already-confirmed " +
      "or expired one fails rather than silently reposting or reusing stale data.",
    inputSchema: {
      type: "object",
      properties: {
        previewId: { type: "string", description: "The previewId returned by preview_write." },
      },
      required: ["previewId"],
    },
  },
];

// Options shared by many tools, added in one place.
const NO_COMPANY_OPTION = new Set(["set_company", "set_period", "get_audit_log", "confirm_write"]);
const BANK_SCHEMA = {
  type: "object",
  description:
    "Cheque or transfer details, for a bank account's line only: what Tally shows under Bank Allocations and uses for cheque printing and bank reconciliation.",
  properties: {
    transactionType: {
      type: "string",
      enum: ["Cheque", "Cheque/DD", "Inter Bank Transfer", "e-Fund Transfer", "UPI", "Card", "ATM", "Cash", "Others"],
      description: "How it was paid.",
    },
    instrumentNumber: { type: "string", description: "Cheque number, or the transfer's reference number." },
    instrumentDate: { type: "string", description: "Date on the cheque, DD-MM-YYYY. Defaults to the voucher date; later than that for a post-dated cheque." },
    bankName: { type: "string", description: "The other party's bank." },
    payTo: { type: "string", description: "Name the cheque is made out to." },
    upiId: { type: "string", description: "UPI ID, for a UPI payment (India)." },
    bankDate: { type: "string", description: "Date it cleared on the bank statement, DD-MM-YYYY: marks it reconciled in Tally." },
  },
  required: ["transactionType"],
};
for (const tool of tools) {
  const props = tool.inputSchema.properties as Record<string, any>;
  if (!NO_COMPANY_OPTION.has(tool.name)) {
    props.company = {
      type: "string",
      description:
        "Open company to use for this request only (default: the set_company one, else Tally's active one).",
    };
  }
  if ((/^update_/.test(tool.name) && props.date) || tool.name === "delete_voucher" || tool.name === "cancel_voucher") {
    props.guid = { type: "string", description: "The voucher's GUID from get_vouchers; only needed when two vouchers share type, number and date." };
  }
  const voucherProps = tool.name === "create_vouchers_batch" ? props.vouchers.items.properties : /^(create|update)_/.test(tool.name) && props.date ? props : undefined;
  if (!voucherProps) continue;
  voucherProps.optional = {
    type: "boolean",
    description:
      "true = Optional voucher, kept out of the books until made regular (update with optional: false). Tell the user when used.",
  };
  if (!tool.name.startsWith("update_")) {
    voucherProps.allowRepeat = { type: "boolean", description: "true to post it although an identical voucher is already there on this date. Ask the user first." };
  }
  const lines = voucherProps.entries?.items?.properties;
  if (lines?.ledgerName || (props.partyLedger && props.items && !/job_work|material_/.test(tool.name))) {
    for (const p of lines?.ledgerName ? [voucherProps, lines] : [voucherProps]) {
      p.currency = { type: "string", description: "Currency of the amounts." };
      p.exchangeRate = { type: "number", description: "Rate." };
    }
  }
  if (!lines?.ledgerName) continue;
  voucherProps.entries.items.properties.bank = BANK_SCHEMA;
  voucherProps.bankDetails = {
    ...BANK_SCHEMA,
    description: "Cheque or transfer details for a simple 2-leg Payment or Receipt; goes on the bank side by itself. With 'entries', use 'bank' on the bank's line instead.",
  };
}

// An assistant reads every tool's text in every conversation, so it is kept
// short: notes on how something was found out stay in this file, and an update
// tool doesn't repeat what the matching create tool already explains.
const NOTES = [
  / ?\([^()]*(?:onfirmed live|everse-engineered|verified live)[^()]*\)/g,
  /(?:^|(?<=[.!?] ))(?:Confirmed|Reverse-engineered|Verified live)[^.]*(?:\.(?=\S)[^.]*)*\.(?: |$)/g,
];
const brief = (text: string) => NOTES.reduce((t, pattern) => t.replace(pattern, ""), text).replace(/ {2,}/g, " ").trim();

function shorten(tool: string, schema: any, model: any, field = ""): void {
  if (!schema || typeof schema !== "object") return;
  const text = fieldText(tool, field, schema.description);
  if (text && model?.description !== schema.description) schema.description = brief(text);
  else delete schema.description;
  for (const [key, value] of Object.entries(schema.properties ?? {})) shorten(tool, value, model?.properties?.[key], key);
  if (schema.items) shorten(tool, schema.items, model?.items);
}

{
  const full = new Map(tools.map((t) => [t.name, structuredClone(t.inputSchema) as any]));
  for (const tool of tools) {
    markDates(tool.inputSchema as Parameters<typeof markDates>[0]);
    const model =
      tool.name === "create_vouchers_batch" ? { properties: { vouchers: { items: full.get("create_voucher") } } }
      : tool.name.startsWith("update_") ? full.get(tool.name.replace("update_", "create_"))
      : undefined;
    tool.description = brief(toolText(tool.name, tool.description));
    shorten(tool.name, tool.inputSchema, model);
  }
}

function reportXml(reportName: string, staticVariables: Record<string, string>): string {
  return render("report.xml.njk", { reportName, staticVariables: Object.entries(staticVariables) });
}

type TaxLedgerRow = { ledgerName: string; category: "input" | "output" | "rcm" | "other"; matchMethod: "structural" | "name_pattern"; openingBalance: number; movement: number; closingBalance: number };

// Shared by get_vat_liability_summary and get_gst_liability_summary. Neither
// tax return report is reachable via a plain Export Data request (confirmed
// live for both VAT's "Vat Return and Annexures" and GST's canned reports),
// so both are reconstructed from ledger balances instead, the same
// technique get_profit_and_loss uses.
//
// Hybrid classification, not either signal alone — confirmed live on two
// real companies that Tally's own $TaxType field (set via the proper GST/VAT
// ledger-creation wizard) is precise but has near-zero recall: every
// TaxType-tagged ledger in both test companies had a ZERO balance, while
// every ledger actually carrying real money was created as a plain ledger
// without TaxType set at all. Relying on TaxType alone would return a
// structurally correct but financially empty result. So: include a ledger
// if EITHER its $TaxType matches OR its name matches a known pattern, and
// tag which method found it so a reviewer can see the confidence per row —
// not filtered by parent group at all, since real companies were confirmed
// to scatter these ledgers across many different groups, not one standard
// "Duties & Taxes" group as official docs describe.
async function buildTaxLiabilitySummary(
  { from, to }: { from: string; to: string },
  taxType: string,
  namePatterns: RegExp[]
): Promise<{ rows: TaxLedgerRow[]; netTotal: number | null; from: string; to: string }> {
  const dateRange = { fromDate: toTallyActionDate(from), toDate: toTallyActionDate(to) };
  const xml = buildCollectionXml(
    "Ledger",
    [{ name: "NAME" }, { name: "OPENINGBALANCE", datatype: "amount" }, { name: "CLOSINGBALANCE", datatype: "amount" }, { name: "TAXTYPE" }, { name: "TOPGROUP", expression: "$_PrimaryGroup" }],
    [],
    dateRange
  );
  const allRows = extractRecords(await tallyRequest(xml)) as { NAME: string; OPENINGBALANCE: number; CLOSINGBALANCE: number; TAXTYPE: string; TOPGROUP: string }[];

  const rows: TaxLedgerRow[] = [];
  for (const r of allRows) {
    const isStructural = r.TAXTYPE === taxType;
    const inTaxGroup = /^(Duties & Taxes|Loans & Advances \(Asset\)|Current Assets|Current Liabilities|Provisions)$/.test(r.TOPGROUP) && (taxType === "GST" ? /gst/i : /\bvat\b/i).test(r.NAME);
    const isNamePattern = inTaxGroup || namePatterns.some((p) => p.test(r.NAME));
    if (!isStructural && !isNamePattern) continue;
    rows.push({
      ledgerName: r.NAME,
      // RCM checked first and kept as its own category, separate from
      // input/output — reverse-charge liability is the thing that's
      // "easily missed manually" (it nets to a wash for most businesses,
      // but still has to be booked on both sides), so an "Input VAT - RCM"
      // ledger getting folded into the generic "input" bucket would bury
      // exactly the exposure this is meant to surface.
      // Word-boundary match anywhere in the name, not just a prefix —
      // confirmed live that real companies name these both ways ("Input
      // CGST" vs "CGST INPUT"/"CGST OUTPUT"), and a prefix-only check
      // silently miscategorized every row as "other" for a company using
      // the suffix style, even though inclusion still worked correctly.
      category: /\brcm\b/i.test(r.NAME) || /reverse\s*charge/i.test(r.NAME)
        ? "rcm"
        : /\binput\b/i.test(r.NAME)
        ? "input"
        : /\boutput\b/i.test(r.NAME)
        ? "output"
        : "other",
      matchMethod: isStructural ? "structural" : "name_pattern",
      openingBalance: r.OPENINGBALANCE,
      movement: Math.round((r.CLOSINGBALANCE - r.OPENINGBALANCE) * 10000) / 10000,
      closingBalance: r.CLOSINGBALANCE,
    });
  }

  const netTotal = rows.length > 0 ? rows.reduce((sum, r) => sum + (r.closingBalance || 0), 0) : null;
  return { rows, netTotal, from, to };
}

function taxSummaryText({ rows, netTotal }: { rows: TaxLedgerRow[]; netTotal: number | null }): string {
  const movement = (category: string) => Math.round(rows.filter((r) => r.category === category).reduce((sum, r) => sum + r.movement, 0) * 10000) / 10000;
  return asText({
    rows: rows.filter((r) => r.openingBalance || r.movement || r.closingBalance).map(({ matchMethod, ...r }) => r),
    forThePeriod: { output: movement("output"), input: movement("input"), reverseCharge: movement("rcm"), other: movement("other") },
    netBalanceAtEnd: Math.round(Number(netTotal ?? 0) * 10000) / 10000,
    note: "movement is what was posted in the period; closingBalance also has everything before it. Credit (payable) is positive, debit (recoverable) negative.",
  });
}

function todayTallyDate(): string {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yyyy}${mm}${dd}`;
}

function createLedgerXml(args: {
  name: string;
  parent: string;
  openingBalance?: number;
  oldName?: string;
  maintainBillWise?: boolean;
  costCentresApplicable?: boolean;
  trn?: string;
  email?: string;
  website?: string;
  phone?: string;
  mobile?: string;
  contactPerson?: string;
  gstin?: string;
  pan?: string;
  gstRegistrationType?: string;
  gstTypeOfSupply?: string;
  vatDealerType?: string;
  billCreditPeriod?: number;
  creditLimit?: number;
  address?: string[];
  state?: string;
  country?: string;
  pincode?: string;
  mailingName?: string;
  addressApplicableFrom?: string;
  extraFields?: Record<string, string>;
}): string {
  const hasAddressFields = !!(args.address?.length || args.state || args.country || args.pincode || args.mailingName);
  return render("create-ledger.xml.njk", {
    ...args,
    // Only a new ledger defaults to 0 — on an alter, sending 0 would wipe an
    // opening balance the caller simply didn't mention.
    openingBalance: args.openingBalance ?? (args.oldName ? undefined : 0),
    addressApplicableFrom: hasAddressFields
      ? args.addressApplicableFrom
        ? args.addressApplicableFrom.split("-").reverse().join("")
        : todayTallyDate()
      : undefined,
  });
}

function deleteMasterXml(collectionTag: string, names: string[]): string {
  return render("delete-master.xml.njk", { collectionTag, names });
}

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function toTallyActionDate(ddmmyyyy: string): string {
  const [dd, mm, yyyy] = ddmmyyyy.split("-");
  return `${parseInt(dd, 10)}-${MONTH_ABBR[parseInt(mm, 10) - 1]}-${yyyy}`;
}

type VoucherEntryInput = {
  ledgerName: string;
  amount: number;
  type: "debit" | "credit";
  billName?: string;
  billType?: string;
  costCentre?: string;
  costCategory?: string;
  // Tally's built-in "Additional Descriptions for Ledgers" lines (the
  // voucher configuration option of that name) — one array entry per line.
  description?: string[];
  bank?: BankInput;
  currency?: string;
  exchangeRate?: number;
};

type BankInput = {
  transactionType: string;
  instrumentNumber?: string;
  instrumentDate?: string;
  bankName?: string;
  payTo?: string;
  upiId?: string;
  bankDate?: string;
};

function bankLine(bank: BankInput | undefined, voucherDate: string) {
  if (!bank) return undefined;
  const date = bank.instrumentDate ? normalizeDate(bank.instrumentDate) : voucherDate;
  if (!date) throw new Error(`instrumentDate '${bank.instrumentDate}' isn't a real date — use DD-MM-YYYY.`);
  if (!bank.transactionType) throw new Error("bank.transactionType is required, e.g. 'Cheque' or 'e-Fund Transfer'.");
  // An empty bank date takes the one that is there off.
  const bankDate = bank.bankDate ? normalizeDate(bank.bankDate) : undefined;
  if (bankDate === null) throw new Error(`bankDate '${bank.bankDate}' isn't a real date — use DD-MM-YYYY.`);
  return { ...bank, bankDate: bank.bankDate === "" ? "" : bankDate?.split("-").reverse().join(""), tallyDate: voucherDate.split("-").reverse().join(""), instrumentDate: date.split("-").reverse().join(""), dateGiven: !!bank.instrumentDate };
}

// Blank lines are dropped: a line with no text has nothing to show in Tally
// and would only add an empty element to the import.
function cleanDescription(lines: string[] | undefined): string[] | undefined {
  const cleaned = (lines ?? []).map((l) => String(l).trim()).filter((l) => l.length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

// A payment credits the bank and a receipt debits it.
function bankSideOf(voucherType: string | undefined): "debit" | "credit" {
  if (/payment/i.test(voucherType ?? "")) return "credit";
  if (/receipt/i.test(voucherType ?? "")) return "debit";
  throw new Error("bankDetails works with Payment and Receipt vouchers. For others, pass 'entries' with 'bank' on the bank's own line.");
}

const SIDE_FIELDS = [
  "debitLedger", "creditLedger", "amount", "debitBillName", "debitBillType", "creditBillName", "creditBillType",
  "debitCostCentre", "creditCostCentre", "debitDescription", "creditDescription",
];

function buildVoucherEntries(args: {
  debitLedger?: string;
  creditLedger?: string;
  amount?: number;
  debitBillName?: string;
  debitBillType?: string;
  creditBillName?: string;
  creditBillType?: string;
  debitCostCentre?: string;
  creditCostCentre?: string;
  debitDescription?: string[];
  creditDescription?: string[];
  costCategory?: string;
  entries?: VoucherEntryInput[];
  voucherType?: string;
  date?: string;
  bankDetails?: BankInput;
  currency?: string;
  exchangeRate?: number;
}) {
  if (args.bankDetails && args.entries?.length) {
    throw new Error("With 'entries', give the cheque or transfer details as 'bank' on the bank's own line.");
  }
  const kind = (type: string | undefined, name: string | undefined, ledger: string | undefined) => {
    if (type && !name && type !== "On Account") throw new Error(`Nothing was sent to Tally: '${ledger}' has the bill type '${type}' but no bill name.`);
  };
  kind(args.debitBillType, args.debitBillName, args.debitLedger);
  kind(args.creditBillType, args.creditBillName, args.creditLedger);
  for (const e of args.entries ?? []) kind(e.billType, e.billName, e.ledgerName);
  if (args.entries?.length) {
    const unused = SIDE_FIELDS.filter((f) => (args as Record<string, unknown>)[f] !== undefined);
    if (unused.length) throw new Error(`Nothing was sent to Tally: with 'entries', ${unused.join(", ")} would be ignored. Put these on the lines themselves.`);
    const money = (e: VoucherEntryInput) => (e.currency ? { currency: e.currency, rate: e.exchangeRate } : { currency: args.currency, rate: args.exchangeRate });
    const total = (type: string) => args.entries!.filter((e) => e.type === type).reduce((s, e) => s + e.amount * (money(e).currency ? money(e).rate ?? 1 : 1), 0);
    const debitTotal = total("debit");
    const creditTotal = total("credit");
    const foreign = args.entries.some((e) => money(e).currency);
    if (Math.abs(debitTotal - creditTotal) > (foreign ? 0.01 * args.entries.length : 0.0005)) {
      throw new Error(
        `Voucher entries do not balance: debits total ${debitTotal}, credits total ${creditTotal}. Tally requires double-entry balance.` +
          (foreign ? " These are the values in the company's own currency; an exchange difference needs its own line." : "")
      );
    }
    return args.entries.map((e) => ({
      ledgerName: e.ledgerName,
      isDeemedPositive: e.type === "debit" ? "Yes" : "No",
      amount: pending(e.type === "debit" ? -e.amount : e.amount, money(e).currency, money(e).rate),
      billName: e.billName,
      billType: e.billType ?? "New Ref",
      costCentre: e.costCentre,
      costCategory: e.costCategory ?? args.costCategory ?? "Primary Cost Category",
      description: cleanDescription(e.description),
      bank: bankLine(e.bank, args.date ?? ""),
    }));
  }

  if (!args.debitLedger || !args.creditLedger || args.amount === undefined) {
    throw new Error("create_voucher requires either 'entries', or all of debitLedger/creditLedger/amount.");
  }
  const bank = bankLine(args.bankDetails, args.date ?? "");
  const bankSide = args.bankDetails && bankSideOf(args.voucherType);
  return [
    {
      ledgerName: args.debitLedger,
      isDeemedPositive: "Yes",
      amount: pending(-args.amount, args.currency, args.exchangeRate),
      billName: args.debitBillName,
      billType: args.debitBillType ?? "New Ref",
      costCentre: args.debitCostCentre,
      costCategory: args.costCategory ?? "Primary Cost Category",
      description: cleanDescription(args.debitDescription),
      bank: bankSide === "debit" ? bank : undefined,
    },
    {
      ledgerName: args.creditLedger,
      isDeemedPositive: "No",
      amount: pending(args.amount, args.currency, args.exchangeRate),
      billName: args.creditBillName,
      billType: args.creditBillType ?? "New Ref",
      costCentre: args.creditCostCentre,
      costCategory: args.costCategory ?? "Primary Cost Category",
      description: cleanDescription(args.creditDescription),
      bank: bankSide === "credit" ? bank : undefined,
    },
  ];
}

// TallyPrime's "Change Voucher Mode" for an accounting voucher (Ctrl+H in the
// voucher screen). Left unset, the voucher goes in exactly as before — plain
// voucher view with no mode stamped, which is what Payments/Receipts expect.
// "Accounting Invoice" reproduces Tally's own invoice-mode vouchers, read
// back live from a real one: invoice view, ISINVOICE=Yes, the party named at
// voucher level, the party line first and flagged, and every line under
// LEDGERENTRIES.LIST instead of ALLLEDGERENTRIES.LIST. Item Invoice needs
// stock lines, so it stays with create_sales_invoice and its siblings.
function applyVoucherMode<E extends { ledgerName: string }>(
  entries: E[],
  mode: string | undefined,
  partyLedger: string | undefined
) {
  if (!mode) {
    if (partyLedger) throw new Error("partyLedger only applies with mode 'Accounting Invoice'.");
    return { entryMode: undefined, isAccountingInvoice: false, partyLedger: undefined, entries };
  }
  if (mode === "Item Invoice") {
    throw new Error(
      "Item Invoice mode needs stock item lines — use create_sales_invoice, create_purchase_invoice, " +
        "create_credit_note or create_debit_note (each takes your own voucherType, e.g. 'Tax Invoice')."
    );
  }
  if (mode === "As Voucher") {
    if (partyLedger) throw new Error("partyLedger only applies with mode 'Accounting Invoice'.");
    return { entryMode: mode, isAccountingInvoice: false, partyLedger: undefined, entries };
  }
  if (mode !== "Accounting Invoice") {
    throw new Error(`mode must be 'As Voucher' or 'Accounting Invoice' (got '${mode}').`);
  }
  if (!partyLedger) {
    throw new Error("mode 'Accounting Invoice' needs partyLedger — the customer or supplier ledger the invoice is raised on.");
  }
  const partyIndex = entries.findIndex((e) => e.ledgerName === partyLedger);
  if (partyIndex < 0) {
    throw new Error(`partyLedger '${partyLedger}' must be one of this voucher's own ledger lines.`);
  }
  const ordered = [
    { ...entries[partyIndex], isPartyLedger: true },
    ...entries.filter((_, i) => i !== partyIndex),
  ];
  return { entryMode: mode, isAccountingInvoice: true, partyLedger, entries: ordered };
}

// Tally silently drops a cost centre posted on a ledger whose "Cost centres
// are applicable" is No: the import reports success and the line comes back
// with no cost centre (confirmed live on a real customer invoice). Refuse
// before posting instead, naming the ledger and the way to turn it on.
type CostCentreFlagCache = Map<string, Promise<boolean | undefined>>;

async function ledgerAcceptsCostCentres(ledgerName: string): Promise<boolean | undefined> {
  const xml = buildCollectionXml(
    "Ledger",
    [{ name: "NAME" }, { name: "COSTCENTRESAPPLICABLE", expression: 'if $IsCostCentresOn then "Yes" else "No"' }],
    [{ name: "FilterName", expression: nameIs(ledgerName) }]
  );
  const rows = extractRecords(await tallyRequest(xml)) as Record<string, unknown>[];
  // An unknown ledger is left for Tally's own import error to report.
  return rows.length === 0 ? undefined : String(rows[0].COSTCENTRESAPPLICABLE).trim() === "Yes";
}

function hasVoucherLines(args: { entries?: unknown[]; debitLedger?: string; creditLedger?: string; amount?: number }): boolean {
  return !!args.entries?.length || !!args.debitLedger || !!args.creditLedger || args.amount !== undefined;
}

// The inside of one <VOUCHER> element exactly as Tally exports it. Always
// scoped to a single date and number — a wide export can hang the gateway.
async function fetchVoucherXml(voucherType: string, voucherNumber: string, date: string): Promise<string> {
  const exact = parseInt(wantedGuid()?.split("-").pop() ?? "", 16);
  const text = await tallyRequestText(
    render("voucher-full.xml.njk", {
      tallyDate: date.split("-").reverse().join(""),
      filter: exact ? `$MasterID = ${exact}` : `$VoucherNumber = ${tdlText(voucherNumber)} AND $VoucherTypeName = ${tdlText(voucherType)}`,
    })
  );
  parseTallyResponse(text);
  const guid = wantedGuid();
  const found = [...text.matchAll(/<VOUCHER [^>]*>([^]*?)<\/VOUCHER>/g)].filter((m) => !guid || childText(m[1], "GUID") === guid);
  if (found.length !== 1) {
    throw new Error(
      `Nothing was changed: expected one ${voucherType} #${voucherNumber} on ${date} in Tally but found ${found.length}, so its existing details can't be kept safely.`
    );
  }
  return found[0][1];
}

async function fetchMasterXml(type: "Ledger" | "Stock Item" | "Voucher Type", name: string): Promise<string> {
  const text = await tallyRequestText(
    render("master-full.xml.njk", { type, filter: nameIs(name) })
  );
  parseTallyResponse(text);
  const tag = type.replace(" ", "").toUpperCase();
  return text.match(new RegExp(`<${tag} NAME=[^>]*>([^]*?)</${tag}>`))?.[1] ?? "";
}

// An edit that doesn't mention the invoice mode or party keeps the ones the
// voucher has, and party details changed on that voucher (a different buyer
// name, address or TRN) aren't overwritten with the ledger's own.
async function prepareVoucherUpdate<T extends Parameters<typeof updateVoucherXml>[0]>(input: T): Promise<T> {
  const args = { ...input };
  if (!hasVoucherLines(args)) {
    const needLines = [...SIDE_FIELDS, "voucherCostCentre", "mode", "partyLedger", "bankDetails", "currency", "exchangeRate", "costCategory"].filter(
      (f) => (args as Record<string, unknown>)[f] !== undefined
    );
    if (needLines.length) throw new Error(`Nothing was changed: ${needLines.join(", ")} need the voucher's lines passed as well, as 'entries'.`);
    return args;
  }
  const existing = await fetchVoucherXml(args.voucherType, args.voucherNumber, args.date);
  const existingParty = childText(existing, "PARTYLEDGERNAME");
  if (!args.mode && childText(existing, "VCHENTRYMODE") === "Accounting Invoice") {
    args.mode = "Accounting Invoice";
    args.partyLedger = args.partyLedger ?? existingParty;
  }
  const keepParty = args.partyLedger === existingParty && childText(existing, "PARTYMAILINGNAME") !== "";
  const shaped = await applyVoucherCostCentre(args);
  return { ...shaped, partyDetails: keepParty ? undefined : await resolvePartyDetails(args.mode, args.partyLedger) };
}

// The invoice screen's "Cost Centre/Classes" box is its own voucher field
// (COSTCENTRENAME + ISCOSTCENTRE), separate from the per-line allocations —
// read back live from hand-entered invoices. Filling it by hand also makes
// Tally allocate the cost centre to every line whose ledger allows one, and
// an import doesn't, so that is reproduced here.
async function applyVoucherCostCentre<
  T extends { mode?: string; voucherCostCentre?: string; costCategory?: string; entries?: VoucherEntryInput[] }
>(args: T & Parameters<typeof buildVoucherEntries>[0], cache: CostCentreFlagCache = new Map()): Promise<T> {
  await assertCostCentresAccepted(args, cache);
  const costCentre = args.voucherCostCentre;
  if (!costCentre) return args;
  if (args.mode !== "Accounting Invoice") {
    throw new Error("voucherCostCentre only applies with mode 'Accounting Invoice' — use costCentre on the ledger lines instead.");
  }
  const known = extractRecords(
    await tallyRequest(
      buildCollectionXml("Cost Centre", [{ name: "NAME" }], [
        { name: "FilterName", expression: nameIs(costCentre) },
      ])
    )
  );
  if (known.length === 0) throw new Error(`Cost centre '${costCentre}' was not found in Tally — check the name with get_cost_centres.`);
  if (!args.entries?.length) {
    throw new Error("voucherCostCentre needs the voucher's lines passed as 'entries'.");
  }
  const entries: VoucherEntryInput[] = [];
  for (const e of args.entries) {
    if (!cache.has(e.ledgerName)) cache.set(e.ledgerName, ledgerAcceptsCostCentres(e.ledgerName));
    const accepts = await cache.get(e.ledgerName);
    entries.push(e.costCentre || !accepts ? e : { ...e, costCentre, costCategory: e.costCategory ?? args.costCategory });
  }
  return { ...args, entries };
}

async function assertCostCentresAccepted(
  args: {
    debitLedger?: string;
    creditLedger?: string;
    debitCostCentre?: string;
    creditCostCentre?: string;
    entries?: VoucherEntryInput[];
  },
  cache: CostCentreFlagCache = new Map()
): Promise<void> {
  const lines = args.entries?.length
    ? args.entries.map((e) => ({ ledger: e.ledgerName as string | undefined, costCentre: e.costCentre }))
    : [
        { ledger: args.debitLedger, costCentre: args.debitCostCentre },
        { ledger: args.creditLedger, costCentre: args.creditCostCentre },
      ];
  const ledgers = [...new Set(lines.filter((l) => l.ledger && l.costCentre).map((l) => l.ledger!))];
  const refused: string[] = [];
  for (const ledger of ledgers) {
    if (!cache.has(ledger)) cache.set(ledger, ledgerAcceptsCostCentres(ledger));
    if ((await cache.get(ledger)) === false) refused.push(ledger);
  }
  if (refused.length > 0) {
    throw new Error(
      `Nothing was posted: ${refused.map((l) => `'${l}'`).join(", ")} ${refused.length > 1 ? "have" : "has"} ` +
        `"Cost centres are applicable" set to No, so Tally would silently drop the cost centre. Ask the user ` +
        `whether to turn it on (set_cost_centres_on), then post again. ` +
        `Don't move the cost centre to a different line just to get it accepted.`
    );
  }
}

type PartyDetails = {
  mailingName: string;
  address?: string[];
  state?: string;
  country?: string;
  vatDealerType?: string;
  trn?: string;
  gstin?: string;
  gstRegistrationType?: string;
  pincode?: string;
};

// When an invoice is entered by hand in Accounting Invoice mode, Tally copies
// the party's details from its ledger onto the voucher. An import doesn't —
// confirmed live: a test invoice came back with no buyer name, address,
// state or dealer type. So read them from the ledger here. The TRN is only
// copied for a Regular (VAT-registered) party, matching every real invoice
// checked (307 of them: never on an Unregistered party's invoice).
async function resolvePartyDetails(mode: string | undefined, partyLedger: string | undefined): Promise<PartyDetails | undefined> {
  if (mode !== "Accounting Invoice" || !partyLedger) return undefined;
  const xml = buildCollectionXml(
    "Ledger",
    [
      { name: "NAME" },
      { name: "MAILINGNAME" },
      { name: "ADDRESS", expression: 'if $$IsEmpty:$Address then "" else $$FullListEx:"|":Address:$Address' },
      { name: "STATE", expression: "$LedStateName" },
      { name: "COUNTRY", expression: "$CountryName" },
      { name: "VATDEALERTYPE", expression: 'if $$IsEmpty:$VATDealerType then "" else $VATDealerType' },
      { name: "TRN", expression: 'if $$IsEmpty:$VATTINNumber then "" else $VATTINNumber' },
      { name: "GSTIN", expression: 'if $$IsEmpty:$PartyGSTIN then "" else $PartyGSTIN' },
      { name: "GSTREGISTRATIONTYPE", expression: 'if $$IsEmpty:$GSTRegistrationType then "" else $GSTRegistrationType' },
      { name: "PINCODE" },
    ],
    [{ name: "FilterName", expression: nameIs(partyLedger) }]
  );
  const rows = extractRecords(await tallyRequest(xml)) as Record<string, unknown>[];
  if (rows.length === 0) {
    throw new Error(`partyLedger '${partyLedger}' was not found in Tally — check the ledger name.`);
  }
  const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
  const row = rows[0];
  const address = text(row.ADDRESS).split("|").map((l) => l.trim()).filter((l) => l.length > 0);
  const vatDealerType = text(row.VATDEALERTYPE) || undefined;
  return {
    mailingName: text(row.MAILINGNAME) || partyLedger,
    address: address.length > 0 ? address : undefined,
    state: text(row.STATE) || undefined,
    country: text(row.COUNTRY) || undefined,
    vatDealerType,
    trn: vatDealerType === "Regular" ? text(row.TRN) || undefined : undefined,
    gstin: text(row.GSTIN) || undefined,
    gstRegistrationType: text(row.GSTREGISTRATIONTYPE) || undefined,
    pincode: text(row.PINCODE) || undefined,
  };
}

function createVoucherXml(args: {
  voucherType: string;
  date: string;
  voucherNumber?: string;
  reference?: string;
  referenceDate?: string;
  narration?: string;
  debitLedger?: string;
  creditLedger?: string;
  amount?: number;
  debitBillName?: string;
  debitBillType?: string;
  creditBillName?: string;
  creditBillType?: string;
  debitCostCentre?: string;
  creditCostCentre?: string;
  debitDescription?: string[];
  creditDescription?: string[];
  costCategory?: string;
  entries?: VoucherEntryInput[];
  buyerName?: string;
  buyerTrn?: string;
  buyerState?: string;
  buyerCountry?: string;
  placeOfSupplyEmirate?: string;
  placeOfSupplyCountry?: string;
  mode?: string;
  voucherCostCentre?: string;
  partyLedger?: string;
  partyDetails?: PartyDetails;
}): string {
  const voucherMode = applyVoucherMode(buildVoucherEntries(args), args.mode, args.partyLedger);
  return render("create-voucher.xml.njk", {
    ...voucherMode,
    party: args.partyDetails,
    voucherCostCentre: args.voucherCostCentre,
    buyerName: args.buyerName,
    voucherType: args.voucherType,
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    narration: args.narration ?? "",
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

type VoucherBatchItem = {
  voucherType: string;
  date: string;
  // Optional, same as create_voucher — confirmed live NOT to be a reliable
  // matching key even when explicitly set: Tally silently reassigned its
  // own auto-series number instead of honoring an explicit VOUCHERNUMBER
  // for a Journal voucher here. reference was tried next and also came back
  // empty on read for a Journal (its own description already hints it's
  // really an Order-class field). narration is the one field confirmed
  // live to persist and read back exactly as sent, across multiple
  // vouchers — see the required, non-empty check on it below and the
  // narration-based matching in verifyVouchersBatchBulk.
  voucherNumber?: string;
  reference?: string;
  referenceDate?: string;
  narration?: string;
  debitLedger?: string;
  creditLedger?: string;
  amount?: number;
  debitBillName?: string;
  debitBillType?: string;
  creditBillName?: string;
  creditBillType?: string;
  debitCostCentre?: string;
  creditCostCentre?: string;
  debitDescription?: string[];
  creditDescription?: string[];
  costCategory?: string;
  entries?: VoucherEntryInput[];
  buyerName?: string;
  buyerTrn?: string;
  buyerState?: string;
  buyerCountry?: string;
  placeOfSupplyEmirate?: string;
  placeOfSupplyCountry?: string;
  mode?: string;
  voucherCostCentre?: string;
  partyLedger?: string;
  partyDetails?: PartyDetails;
  optional?: boolean;
  allowRepeat?: boolean;
  bankDetails?: BankInput;
};

// Validates and shapes one batch item without sending anything — split out
// so the caller can validate every item in a chunk up front (e.g. a
// double-entry imbalance, or a blank narration — see below) and exclude
// just the bad ones, rather than one bad item silently taking down XML
// generation for the whole chunk.
function buildVoucherBatchEntry(v: VoucherBatchItem) {
  // narration is the only field confirmed live to survive the round trip
  // (voucherNumber gets silently reassigned by Tally's own auto-series even
  // when set explicitly; reference came back empty on read for a Journal
  // voucher) — so it's what bulk verification below matches on. A blank or
  // shared narration makes that matching meaningless (every posted voucher
  // with the same text looks the same), so it's required and checked for
  // uniqueness across the batch by the caller (create_vouchers_batch),
  // not here — this only checks it's non-empty.
  if (!v.narration || !v.narration.trim()) {
    throw new Error("narration is required and must be non-empty for create_vouchers_batch — it's the only field this can reliably verify a posted voucher by.");
  }
  return {
    ...applyVoucherMode(buildVoucherEntries(v), v.mode, v.partyLedger),
    party: v.partyDetails,
    buyerName: v.buyerName,
    voucherCostCentre: v.voucherCostCentre,
    optional: v.optional,
    voucherType: v.voucherType,
    tallyDate: v.date.split("-").reverse().join(""),
    voucherNumber: v.voucherNumber,
    reference: v.reference,
    referenceDate: v.referenceDate ? v.referenceDate.split("-").reverse().join("") : undefined,
    narration: v.narration,
    buyerTrn: v.buyerTrn,
    buyerState: v.buyerState,
    buyerCountry: v.buyerCountry,
    placeOfSupplyEmirate: v.placeOfSupplyEmirate,
    placeOfSupplyCountry: v.placeOfSupplyCountry,
  };
}

function createVouchersBatchXml(vouchers: ReturnType<typeof buildVoucherBatchEntry>[]): Promise<string> {
  return inCurrency(render("create-vouchers-batch.xml.njk", { vouchers }));
}

// Bulk equivalent of verifyVoucherWrite — one query covering every date in
// the batch, instead of one query per voucher. Tally's own import response
// for a multi-voucher request only ever gives aggregate CREATED/ERRORS/
// EXCEPTIONS counts (confirmed live against tally.imp's own log — it never
// names which voucher within a batch failed), so this is the only way to
// know which specific vouchers actually landed. Matches by (voucherType,
// narration) within the covered date range — NOT voucherNumber, confirmed
// live to be unreliable: posting a Journal with an explicit voucherNumber
// had Tally silently reassign its own auto-series number instead, so
// matching on the requested number found nothing even though the voucher
// posted correctly. narration is what's confirmed live to persist exactly
// as sent. If two items in the same batch share the same (voucherType,
// narration), this can't tell them apart — create_vouchers_batch's own
// validation catches that before anything is sent.
async function verifyVouchersBatchBulk(
  items: { voucherType: string; narration: string; date: string }[],
  before: Set<string>
): Promise<Map<string, string>> {
  const confirmed = new Map<string, string>();
  const [first, last] = datesOf(items);
  // One that was there before the batch was sent is another voucher.
  const rows = (await headersBetween(first, last)).filter((r) => !before.has(String(r.GUID)));
  const text = (v: unknown) => String(v ?? "").trim().toLowerCase();
  for (const it of items) {
    const row = rows.find((r) => text(r.VOUCHER_TYPE) === text(it.voucherType) && text(r.NARRATION) === text(it.narration));
    if (row) confirmed.set(`${it.voucherType}|${it.narration}|${it.date}`, String(row.GUID));
  }
  return confirmed;
}

const headersBetween = async (from: string, to: string) =>
  extractRecords(await tallyRequest(voucherHeaders(toTallyActionDate(from), toTallyActionDate(to), true))) as { GUID?: unknown; VOUCHER_TYPE?: unknown; NARRATION?: unknown }[];

function datesOf(items: { date: string }[]): [string, string] {
  const toIso = (ddmmyyyy: string) => {
    const [dd, mm, yyyy] = ddmmyyyy.split("-");
    return `${yyyy}-${mm}-${dd}`;
  };
  let minItem = items[0];
  let maxItem = items[0];
  let minIso = toIso(items[0].date);
  let maxIso = minIso;
  for (const it of items) {
    const iso = toIso(it.date);
    if (iso < minIso) {
      minIso = iso;
      minItem = it;
    }
    if (iso > maxIso) {
      maxIso = iso;
      maxItem = it;
    }
  }
  return [minItem.date, maxItem.date];
}

// Omitting godown on an inventory line doesn't just leave it blank — the
// templates only emit BATCHALLOCATIONS.LIST (godown + batch together) when
// godown is set, so skipping it silently drops the whole allocation. Tally
// then rejects the line with "Godown name in Item Allocations is
// missing/invalid" — visible only in Tally's own Import Exceptions report,
// never in the gateway's response (confirmed live: blank EXCEPTIONS:1, no
// LINEERROR text). A company with exactly one godown has an unambiguous
// default ("Main Location" unless renamed); a company with more than one
// does NOT — silently guessing one would misallocate stock into the wrong
// physical location while reporting success. So: 0 godowns → leave unset
// (no inventory/location feature at all), 1 → use it, 2+ → refuse and make
// the caller specify. The list is kept
// no longer than one call: a second godown made meanwhile must be noticed.
async function getGodownNames(): Promise<string[]> {
  const xml = buildCollectionXml("Godown", [{ name: "NAME" }]);
  const rows = extractRecords(await tallyRequest(xml)) as { NAME?: string }[];
  return rows.map((r) => String(r.NAME)).filter(Boolean);
}

function resolveGodown(godown: string | undefined, itemLabel: string, godowns: string[]): string | undefined {
  if (godown) return godown;
  if (godowns.length === 0) return undefined;
  if (godowns.length === 1) return godowns[0];
  throw new Error(
    `'${itemLabel}': godown is required — this company has ${godowns.length} godowns ` +
      `(${godowns.join(", ")}), so there's no safe single default to guess. Pass an explicit godown for this line.`
  );
}

async function resolveGodownsForLines<T extends { godown?: string; stockItem: string }>(lines: T[]): Promise<T[]> {
  const godowns = lines.every((l) => l.godown) ? [] : await getGodownNames();
  return lines.map((line) => ({ ...line, godown: resolveGodown(line.godown ?? godownThere(line.stockItem), line.stockItem, godowns) }));
}

type StockJournalLineInput = {
  stockItem: string;
  qty: number;
  rate: number;
  unit: string;
  godown?: string;
  batchName?: string;
};

async function computeStockJournalLines(lines: StockJournalLineInput[]) {
  const resolved = await resolveGodownsForLines(lines);
  return resolved.map((line) => ({
    ...line,
    amount: line.qty * line.rate,
    batchName: line.batchName ?? "Primary Batch",
  }));
}

async function createDeliveryNoteXml(args: {
  date: string;
  narration?: string;
  partyLedger: string;
  items: (Omit<InvoiceItemInput, "vatLedger" | "vatRatePercent"> & { salesLedger: string })[];
  voucherNumber?: string;
  reference?: string;
  referenceDate?: string;
  buyerTrn?: string;
  buyerState?: string;
  buyerCountry?: string;
  placeOfSupplyEmirate?: string;
  placeOfSupplyCountry?: string;
}): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("create-delivery-note.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    voucherNumber: args.voucherNumber,
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

async function updateDeliveryNoteXml(
  args: Parameters<typeof createDeliveryNoteXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("update-delivery-note.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

async function createReceiptNoteXml(args: {
  date: string;
  narration?: string;
  partyLedger: string;
  items: (Omit<InvoiceItemInput, "vatLedger" | "vatRatePercent"> & { purchaseLedger: string })[];
  voucherNumber?: string;
  reference?: string;
  referenceDate?: string;
  supplierTrn?: string;
  buyerTrn?: string;
  buyerState?: string;
  buyerCountry?: string;
  placeOfSupplyEmirate?: string;
  placeOfSupplyCountry?: string;
}): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("create-receipt-note.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    voucherNumber: args.voucherNumber,
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    supplierTrn: args.supplierTrn,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

async function updateReceiptNoteXml(
  args: Parameters<typeof createReceiptNoteXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("update-receipt-note.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    supplierTrn: args.supplierTrn,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

async function createSalesOrderXml(args: {
  date: string;
  narration?: string;
  partyLedger: string;
  items: (Omit<InvoiceItemInput, "vatLedger" | "vatRatePercent"> & { salesLedger: string; dueDate: string })[];
  orderNumber: string;
  voucherNumber?: string;
}): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("create-sales-order.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items: items.map((item, i) => ({ ...item, dueDate: toTallyActionDate(args.items[i].dueDate) })),
    partyAmount,
    orderNumber: args.orderNumber,
    voucherNumber: args.voucherNumber,
  });
}

async function updateSalesOrderXml(
  args: Parameters<typeof createSalesOrderXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("update-sales-order.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items: items.map((item, i) => ({ ...item, dueDate: toTallyActionDate(args.items[i].dueDate) })),
    partyAmount,
    orderNumber: args.orderNumber,
  });
}

async function createSalesQuotationXml(args: {
  date: string;
  narration?: string;
  partyLedger: string;
  items: (Omit<InvoiceItemInput, "vatLedger" | "vatRatePercent"> & { salesLedger: string; dueDate: string })[];
  orderNumber: string;
  voucherNumber?: string;
}): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("create-sales-quotation.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items: items.map((item, i) => ({ ...item, dueDate: toTallyActionDate(args.items[i].dueDate) })),
    partyAmount,
    orderNumber: args.orderNumber,
    voucherNumber: args.voucherNumber,
  });
}

async function updateSalesQuotationXml(
  args: Parameters<typeof createSalesQuotationXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("update-sales-quotation.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items: items.map((item, i) => ({ ...item, dueDate: toTallyActionDate(args.items[i].dueDate) })),
    partyAmount,
    orderNumber: args.orderNumber,
  });
}

type JobWorkComponentInput = {
  stockItem: string;
  qty: number;
  rate: number;
  unit: string;
  godown?: string;
  batchName?: string;
};

type JobWorkItemInput = {
  stockItem: string;
  qty: number;
  rate: number;
  unit: string;
  dueDate: string;
  godown?: string;
  batchName?: string;
  components: JobWorkComponentInput[];
};

async function computeJobWorkItems(items: JobWorkItemInput[], dueDates: string[]) {
  const resolvedItems = await resolveGodownsForLines(items);
  return Promise.all(
    resolvedItems.map(async (item, i) => {
      const resolvedComponents = await resolveGodownsForLines(item.components);
      return {
        ...item,
        amount: item.qty * item.rate,
        batchName: item.batchName ?? "Primary Batch",
        dueDate: dueDates[i],
        components: resolvedComponents.map((c) => ({
          ...c,
          amount: c.qty * c.rate,
          batchName: c.batchName ?? "Primary Batch",
        })),
      };
    })
  );
}

async function createJobWorkInOrderXml(args: {
  date: string;
  narration?: string;
  partyLedger: string;
  items: JobWorkItemInput[];
  orderNumber: string;
  voucherNumber?: string;
}): Promise<string> {
  const items = await computeJobWorkItems(
    args.items,
    args.items.map((i) => toTallyActionDate(i.dueDate))
  );
  return render("create-job-work-in-order.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items,
    totalAmount: items.reduce((s, i) => s + i.amount, 0),
    orderNumber: args.orderNumber,
    voucherNumber: args.voucherNumber,
  });
}

async function createJobWorkOutOrderXml(args: {
  date: string;
  narration?: string;
  partyLedger: string;
  items: JobWorkItemInput[];
  orderNumber: string;
  voucherNumber?: string;
}): Promise<string> {
  const items = await computeJobWorkItems(
    args.items,
    args.items.map((i) => toTallyActionDate(i.dueDate))
  );
  return render("create-job-work-out-order.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items,
    totalAmount: items.reduce((s, i) => s + i.amount, 0),
    orderNumber: args.orderNumber,
    voucherNumber: args.voucherNumber,
  });
}

async function updateJobWorkInOrderXml(
  args: Parameters<typeof createJobWorkInOrderXml>[0] & { voucherNumber: string }
): Promise<string> {
  const items = await computeJobWorkItems(
    args.items,
    args.items.map((i) => toTallyActionDate(i.dueDate))
  );
  return render("update-job-work-in-order.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items,
    totalAmount: items.reduce((s, i) => s + i.amount, 0),
    orderNumber: args.orderNumber,
  });
}

async function updateJobWorkOutOrderXml(
  args: Parameters<typeof createJobWorkOutOrderXml>[0] & { voucherNumber: string }
): Promise<string> {
  const items = await computeJobWorkItems(
    args.items,
    args.items.map((i) => toTallyActionDate(i.dueDate))
  );
  return render("update-job-work-out-order.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items,
    totalAmount: items.reduce((s, i) => s + i.amount, 0),
    orderNumber: args.orderNumber,
  });
}

async function createPurchaseOrderXml(args: {
  date: string;
  narration?: string;
  partyLedger: string;
  items: (Omit<InvoiceItemInput, "vatLedger" | "vatRatePercent"> & { purchaseLedger: string; dueDate: string })[];
  orderNumber: string;
  voucherNumber?: string;
}): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("create-purchase-order.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items: items.map((item, i) => ({ ...item, dueDate: toTallyActionDate(args.items[i].dueDate) })),
    partyAmount,
    orderNumber: args.orderNumber,
    voucherNumber: args.voucherNumber,
  });
}

async function updatePurchaseOrderXml(
  args: Parameters<typeof createPurchaseOrderXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { items, partyAmount } = await computeInvoiceLines(args.items, undefined, undefined, args);
  return render("update-purchase-order.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items: items.map((item, i) => ({ ...item, dueDate: toTallyActionDate(args.items[i].dueDate) })),
    partyAmount,
    orderNumber: args.orderNumber,
  });
}

async function createStockJournalXml(args: {
  date: string;
  narration?: string;
  sources: StockJournalLineInput[];
  destinations: StockJournalLineInput[];
  voucherNumber?: string;
  // Defaults to plain "Stock Journal". Pass the name of a voucher type created
  // via create_voucher_type with useAsManufacturingJournal to post against a
  // real Manufacturing Journal instead — same XML shape either way.
  voucherType?: string;
}): Promise<string> {
  const { date, narration, sources, destinations, voucherNumber, voucherType } = args;
  return render("create-stock-journal.xml.njk", {
    tallyDate: date.split("-").reverse().join(""),
    narration: narration ?? "",
    sources: await computeStockJournalLines(sources),
    destinations: await computeStockJournalLines(destinations),
    voucherNumber,
    voucherType: voucherType ?? "Stock Journal",
  });
}

async function updateStockJournalXml(
  args: Parameters<typeof createStockJournalXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { date, narration, sources, destinations, voucherNumber, voucherType } = args;
  return render("update-stock-journal.xml.njk", {
    tallyDate: date.split("-").reverse().join(""),
    voucherNumber,
    narration: narration,
    sources: await computeStockJournalLines(sources),
    destinations: await computeStockJournalLines(destinations),
    voucherType: voucherType ?? "Stock Journal",
  });
}

type MaterialMoveItemInput = {
  stockItem: string;
  qty: number;
  rate: number;
  unit: string;
  godown?: string;
  batchName?: string;
};

async function computeMaterialMoveItems(items: MaterialMoveItemInput[]) {
  const resolved = await resolveGodownsForLines(items);
  return resolved.map((item) => ({
    ...item,
    amount: item.qty * item.rate,
    batchName: item.batchName ?? "Primary Batch",
  }));
}

async function createMaterialInXml(args: {
  date: string;
  narration?: string;
  partyLedger: string;
  items: MaterialMoveItemInput[];
  voucherNumber?: string;
}): Promise<string> {
  const computedItems = await computeMaterialMoveItems(args.items);
  return render("create-material-in.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items: computedItems,
    totalAmount: computedItems.reduce((s, i) => s + i.amount, 0),
    voucherNumber: args.voucherNumber,
  });
}

async function createMaterialOutXml(args: Parameters<typeof createMaterialInXml>[0]): Promise<string> {
  const computedItems = await computeMaterialMoveItems(args.items);
  return render("create-material-out.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items: computedItems,
    totalAmount: computedItems.reduce((s, i) => s + i.amount, 0),
    voucherNumber: args.voucherNumber,
  });
}

async function updateMaterialInXml(
  args: Parameters<typeof createMaterialInXml>[0] & { voucherNumber: string }
): Promise<string> {
  const computedItems = await computeMaterialMoveItems(args.items);
  return render("update-material-in.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items: computedItems,
    totalAmount: computedItems.reduce((s, i) => s + i.amount, 0),
  });
}

async function updateMaterialOutXml(args: Parameters<typeof updateMaterialInXml>[0]): Promise<string> {
  const computedItems = await computeMaterialMoveItems(args.items);
  return render("update-material-out.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items: computedItems,
    totalAmount: computedItems.reduce((s, i) => s + i.amount, 0),
  });
}

async function createRejectionsInXml(args: {
  date: string;
  narration?: string;
  items: MaterialMoveItemInput[];
  voucherNumber?: string;
}): Promise<string> {
  return render("create-rejections-in.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    items: await computeMaterialMoveItems(args.items),
    voucherNumber: args.voucherNumber,
  });
}

async function createRejectionsOutXml(args: Parameters<typeof createRejectionsInXml>[0]): Promise<string> {
  return render("create-rejections-out.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    items: await computeMaterialMoveItems(args.items),
    voucherNumber: args.voucherNumber,
  });
}

async function updateRejectionsInXml(
  args: Parameters<typeof createRejectionsInXml>[0] & { voucherNumber: string }
): Promise<string> {
  return render("update-rejections-in.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    items: await computeMaterialMoveItems(args.items),
  });
}

async function updateRejectionsOutXml(args: Parameters<typeof updateRejectionsInXml>[0]): Promise<string> {
  return render("update-rejections-out.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    items: await computeMaterialMoveItems(args.items),
  });
}

type PhysicalStockItemInput = {
  stockItem: string;
  actualQty: number;
  unit: string;
  godown?: string;
  batchName?: string;
};

async function createPhysicalStockXml(args: {
  date: string;
  narration?: string;
  items: PhysicalStockItemInput[];
  voucherNumber?: string;
}): Promise<string> {
  const resolvedItems = await resolveGodownsForLines(args.items);
  return render("create-physical-stock.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    items: resolvedItems.map((item) => ({ ...item, batchName: item.batchName ?? "Primary Batch" })),
    voucherNumber: args.voucherNumber,
  });
}

async function updatePhysicalStockXml(
  args: Parameters<typeof createPhysicalStockXml>[0] & { voucherNumber: string }
): Promise<string> {
  const resolvedItems = await resolveGodownsForLines(args.items);
  return render("update-physical-stock.xml.njk", {
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    items: resolvedItems.map((item) => ({ ...item, batchName: item.batchName ?? "Primary Batch" })),
  });
}

type InvoiceItemInput = {
  stockItem: string;
  qty: number;
  rate: number;
  unit: string;
  godown?: string;
  batchName?: string;
  discountPercent?: number;
  vatLedger?: string;
  vatRatePercent?: number;
  // Description lines shown under this stock line on the invoice (Tally's
  // BASICUSERDESCRIPTION list), one array entry per line.
  description?: string[];
};

// Half a fils goes up, also where a computer holds 0.145 as 0.14499999.
export const toMoney = (n: number, unit: number): number => (Math.sign(n) * Math.round(Math.abs(n) * unit + 1e-6)) / unit;

async function computeInvoiceLines(
  items: InvoiceItemInput[],
  defaultVatLedger: string | undefined,
  defaultVatRatePercent: number | undefined,
  voucher: object
) {
  const unit = 10 ** (await moneyPlaces((voucher as { currency?: string }).currency));
  for (const item of items) {
    if (item.vatLedger && item.vatRatePercent === undefined) {
      throw new Error(`Item '${item.stockItem}': vatRatePercent is required when vatLedger is set on an item.`);
    }
  }
  const untaxed = items.find((i) => i.vatRatePercent && !(i.vatLedger ?? defaultVatLedger));
  if (untaxed || (defaultVatRatePercent && !defaultVatLedger && !items.some((i) => i.vatLedger))) {
    throw new Error("Nothing was sent to Tally: vatRatePercent was given without vatLedger, so no VAT would be posted. Pass the VAT/GST ledger too.");
  }
  const { billName, billType } = voucher as { billName?: string; billType?: string };
  if (billType && !billName && billType !== "On Account") throw new Error(`Nothing was sent to Tally: billType '${billType}' needs a billName.`);
  if (defaultVatLedger && defaultVatRatePercent === undefined) {
    throw new Error("vatRatePercent is required when vatLedger is set.");
  }

  const godownResolved = await resolveGodownsForLines(items);
  const computedItems = godownResolved.map((item) => {
    const gross = item.qty * item.rate;
    const discounted = item.discountPercent ? gross * (1 - item.discountPercent / 100) : gross;
    return {
      ...item,
      description: cleanDescription(item.description),
      amount: toMoney(discounted, unit),
      batchName: item.batchName ?? "Primary Batch",
    };
  });
  const netTotal = computedItems.reduce((s, i) => s + i.amount, 0);

  const groups = new Map<string, { vatLedger: string; vatRatePercent: number; netAmount: number }>();
  for (const item of computedItems) {
    const ledger = item.vatLedger ?? defaultVatLedger;
    const rate = item.vatRatePercent ?? defaultVatRatePercent;
    if (!ledger) continue;
    const key = `${ledger}::${rate}`;
    const g = groups.get(key) ?? { vatLedger: ledger, vatRatePercent: rate!, netAmount: 0 };
    g.netAmount += item.amount;
    groups.set(key, g);
  }
  const taxGroups = [...groups.values()].map((g) => ({
    vatLedger: g.vatLedger,
    vatRatePercent: g.vatRatePercent,
    vatAmount: toMoney((g.netAmount * g.vatRatePercent) / 100, unit),
  }));
  const totalVat = taxGroups.reduce((s, g) => s + g.vatAmount, 0);
  const partyAmount = toMoney(netTotal + totalVat, unit);

  return { items: computedItems, taxGroups, partyAmount };
}

async function createSalesInvoiceXml(args: {
  voucherType?: string;
  date: string;
  narration?: string;
  partyLedger: string;
  items: (InvoiceItemInput & { salesLedger: string })[];
  vatLedger?: string;
  vatRatePercent?: number;
  billName?: string;
  billType?: string;
  voucherNumber?: string;
  reference?: string;
  referenceDate?: string;
  buyerName?: string;
  buyerTrn?: string;
  buyerState?: string;
  buyerCountry?: string;
  placeOfSupplyEmirate?: string;
  placeOfSupplyCountry?: string;
}): Promise<string> {
  const { items, taxGroups, partyAmount } = await computeInvoiceLines(args.items, args.vatLedger, args.vatRatePercent, args);
  return render("create-sales-invoice.xml.njk", {
    voucherType: args.voucherType ?? "Sales",
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    taxGroups,
    billName: args.billName,
    billType: args.billType ?? "New Ref",
    voucherNumber: args.voucherNumber,
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    buyerName: args.buyerName,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

async function createPurchaseInvoiceXml(args: {
  voucherType?: string;
  date: string;
  narration?: string;
  partyLedger: string;
  items: (InvoiceItemInput & { purchaseLedger: string })[];
  vatLedger?: string;
  vatRatePercent?: number;
  billName?: string;
  billType?: string;
  voucherNumber?: string;
  reference?: string;
  referenceDate?: string;
  supplierTrn?: string;
  buyerTrn?: string;
  buyerState?: string;
  buyerCountry?: string;
  placeOfSupplyEmirate?: string;
  placeOfSupplyCountry?: string;
}): Promise<string> {
  const { items, taxGroups, partyAmount } = await computeInvoiceLines(args.items, args.vatLedger, args.vatRatePercent, args);
  return render("create-purchase-invoice.xml.njk", {
    voucherType: args.voucherType ?? "Purchase",
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    taxGroups,
    billName: args.billName,
    billType: args.billType ?? "New Ref",
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    supplierTrn: args.supplierTrn,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
    voucherNumber: args.voucherNumber,
  });
}

async function createCreditNoteXml(args: {
  voucherType?: string;
  date: string;
  narration?: string;
  partyLedger: string;
  items: (InvoiceItemInput & { salesLedger: string })[];
  vatLedger?: string;
  vatRatePercent?: number;
  billName?: string;
  billType?: string;
  voucherNumber?: string;
  reference?: string;
  referenceDate?: string;
  buyerName?: string;
  buyerTrn?: string;
  buyerState?: string;
  buyerCountry?: string;
  placeOfSupplyEmirate?: string;
  placeOfSupplyCountry?: string;
}): Promise<string> {
  const { items, taxGroups, partyAmount } = await computeInvoiceLines(args.items, args.vatLedger, args.vatRatePercent, args);
  return render("create-credit-note.xml.njk", {
    voucherType: args.voucherType ?? "Credit Note",
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    taxGroups,
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    buyerName: args.buyerName,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
    billName: args.billName,
    billType: args.billType ?? "Agst Ref",
    voucherNumber: args.voucherNumber,
  });
}

async function createDebitNoteXml(args: {
  voucherType?: string;
  date: string;
  narration?: string;
  partyLedger: string;
  items: (InvoiceItemInput & { purchaseLedger: string })[];
  vatLedger?: string;
  vatRatePercent?: number;
  billName?: string;
  billType?: string;
  voucherNumber?: string;
  reference?: string;
  referenceDate?: string;
  supplierTrn?: string;
  buyerTrn?: string;
  buyerState?: string;
  buyerCountry?: string;
  placeOfSupplyEmirate?: string;
  placeOfSupplyCountry?: string;
}): Promise<string> {
  const { items, taxGroups, partyAmount } = await computeInvoiceLines(args.items, args.vatLedger, args.vatRatePercent, args);
  return render("create-debit-note.xml.njk", {
    voucherType: args.voucherType ?? "Debit Note",
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration ?? "",
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    taxGroups,
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    supplierTrn: args.supplierTrn,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
    billName: args.billName,
    billType: args.billType ?? "Agst Ref",
    voucherNumber: args.voucherNumber,
  });
}

async function updateSalesInvoiceXml(
  args: Parameters<typeof createSalesInvoiceXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { items, taxGroups, partyAmount } = await computeInvoiceLines(args.items, args.vatLedger, args.vatRatePercent, args);
  return render("update-sales-invoice.xml.njk", {
    voucherType: args.voucherType ?? "Sales",
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    taxGroups,
    billName: args.billName,
    billType: args.billType ?? "New Ref",
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    buyerName: args.buyerName,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

async function updatePurchaseInvoiceXml(
  args: Parameters<typeof createPurchaseInvoiceXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { items, taxGroups, partyAmount } = await computeInvoiceLines(args.items, args.vatLedger, args.vatRatePercent, args);
  return render("update-purchase-invoice.xml.njk", {
    voucherType: args.voucherType ?? "Purchase",
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    taxGroups,
    billName: args.billName,
    billType: args.billType ?? "New Ref",
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    supplierTrn: args.supplierTrn,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

async function updateCreditNoteXml(
  args: Parameters<typeof createCreditNoteXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { items, taxGroups, partyAmount } = await computeInvoiceLines(args.items, args.vatLedger, args.vatRatePercent, args);
  return render("update-credit-note.xml.njk", {
    voucherType: args.voucherType ?? "Credit Note",
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    taxGroups,
    billName: args.billName,
    billType: args.billType ?? "Agst Ref",
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    buyerName: args.buyerName,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

async function updateDebitNoteXml(
  args: Parameters<typeof createDebitNoteXml>[0] & { voucherNumber: string }
): Promise<string> {
  const { items, taxGroups, partyAmount } = await computeInvoiceLines(args.items, args.vatLedger, args.vatRatePercent, args);
  return render("update-debit-note.xml.njk", {
    voucherType: args.voucherType ?? "Debit Note",
    tallyDate: args.date.split("-").reverse().join(""),
    voucherNumber: args.voucherNumber,
    narration: args.narration,
    partyLedger: args.partyLedger,
    items,
    partyAmount,
    taxGroups,
    billName: args.billName,
    billType: args.billType ?? "Agst Ref",
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    supplierTrn: args.supplierTrn,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

// "Primary" is the conceptual root of Tally's group/stock-group hierarchy,
// not a real master record — passing it literally as PARENT throws
// "Group 'Primary' does not exist!" (confirmed live). An empty PARENT tag
// is what actually means "top level" to Tally's import.
function normalizeParent(parent: string): string {
  return parent.trim().toLowerCase() === "primary" ? "" : parent;
}

function createGroupXml(name: string, parent: string, oldName?: string): string {
  return render("create-group.xml.njk", { name, parent: normalizeParent(parent), oldName });
}

function createStockGroupXml(name: string, parent: string): string {
  return render("create-stock-group.xml.njk", { name, parent: normalizeParent(parent) });
}

function createUnitXml(args: {
  symbol: string;
  formalName?: string;
  decimalPlaces?: number;
  baseUnit?: string;
  additionalUnit?: string;
  conversion?: number;
}): string {
  // The same word twice adds nothing, and Tally rejects it.
  if (args.formalName?.trim().toLowerCase() === args.symbol.trim().toLowerCase()) args = { ...args, formalName: undefined };
  if (args.baseUnit && (!args.additionalUnit || !args.conversion)) {
    throw new Error("additionalUnit and conversion are both required when baseUnit is set (compound unit).");
  }
  // Confirmed live: Tally rejects a simple unit's SYMBOL/NAME containing whitespace
  // with "Master name contains invalid characters" — but a compound unit's own
  // NAME (e.g. "Box of 12 Nos") is unaffected; only the simple units it references
  // (baseUnit/additionalUnit) need to be space-free, since those are real SYMBOLs.
  if (args.baseUnit && args.baseUnit.toLowerCase() === args.additionalUnit!.toLowerCase()) {
    throw new Error("Nothing was saved: a compound unit is made of two different units, e.g. baseUnit 'Box', additionalUnit 'Nos', conversion 12.");
  }
  const namesToCheck = args.baseUnit ? [args.baseUnit, args.additionalUnit as string] : [args.symbol];
  for (const name of namesToCheck) {
    if (/\s/.test(name)) {
      throw new Error(
        `Unit symbol "${name}" contains whitespace — Tally rejects this with "Master name contains invalid ` +
          `characters" for a simple unit's symbol (confirmed live). Use a space-free symbol, e.g. "Box" or ` +
          `"Nos", not "Box Unit". A compound unit's own display name (the 'symbol' argument when baseUnit is ` +
          `set) can still contain spaces, e.g. "Box of 12 Nos" — only the simple units it references cannot.`
      );
    }
  }
  return render("create-unit.xml.njk", {
    symbol: args.baseUnit ? `${args.baseUnit} of ${args.conversion} ${args.additionalUnit}` : args.symbol,
    formalName: args.formalName,
    decimalPlaces: args.decimalPlaces ?? 0,
    baseUnit: args.baseUnit,
    additionalUnit: args.additionalUnit,
    conversion: args.conversion,
  });
}

function createGodownXml(name: string, parent?: string): string {
  return render("create-godown.xml.njk", { name, parent: parent ? normalizeParent(parent) : undefined });
}

function createCostCategoryXml(args: { name: string; allocateToRevenue?: boolean; allocateToNonRevenue?: boolean }): string {
  return render("create-cost-category.xml.njk", {
    name: args.name,
    allocateToRevenue: args.allocateToRevenue ?? true,
    allocateToNonRevenue: args.allocateToNonRevenue ?? true,
  });
}

function createCostCentreXml(args: { name: string; category?: string; parent?: string }): string {
  return render("create-cost-centre.xml.njk", args);
}

function createVoucherTypeXml(args: {
  name: string;
  oldName?: string;
  parent: string;
  numberingMethod?: string;
  abbreviation?: string;
  preventDuplicates?: boolean;
  // Tally's flag (confirmed live via a real Tally-exported voucher type template)
  // that marks this voucher type as a Manufacturing Journal — same underlying
  // Stock Journal XML shape, but reported/labelled distinctly in Tally.
  useAsManufacturingJournal?: boolean;
  extraFields?: Record<string, string>;
}): string {
  return render("create-voucher-type.xml.njk", args);
}

function updateStockItemXml(args: {
  name: string;
  group?: string;
  unit?: string;
  description?: string;
  partNumber?: string;
  costingMethod?: string;
  hsnCode?: string;
  taxability?: string;
  gstRate?: number;
  gstCess?: number;
  gstDetailsApplicableFrom?: string;
  gstTypeOfSupply?: string;
  isReverseChargeApplicable?: boolean;
  gstIneligibleItc?: boolean;
  rateOfVat?: number;
  ignoreNegativeStock?: boolean;
  extraFields?: Record<string, string>;
}): string {
  const gstRates = gstRateHeads(args.gstRate, args.gstCess);
  const hasGstDetails = !!(gstRates || args.hsnCode || args.taxability || args.isReverseChargeApplicable !== undefined || args.gstIneligibleItc !== undefined);
  return render("update-stock-item.xml.njk", {
    ...args,
    gstRates,
    group: args.group ? normalizeParent(args.group) : undefined,
    gstDetailsApplicableFrom: hasGstDetails
      ? args.gstDetailsApplicableFrom
        ? args.gstDetailsApplicableFrom.split("-").reverse().join("")
        : todayTallyDate()
      : undefined,
  });
}

type BomComponentInput = {
  stockItem: string;
  qty: number;
  unit: string;
  natureOfItem?: string;
  godown?: string;
};

function setBillOfMaterialsXml(args: {
  stockItem: string;
  componentListName?: string;
  basicQty?: number;
  unit?: string;
  components: BomComponentInput[];
}): string {
  return render("set-bill-of-materials.xml.njk", {
    stockItem: args.stockItem,
    componentListName: args.componentListName ?? "Primary",
    basicQty: args.basicQty ?? 1,
    unit: args.unit ?? "",
    components: args.components.map((c) => ({ ...c, natureOfItem: c.natureOfItem ?? "Component" })),
  });
}

function deleteStockItemXml(name: string): string {
  // A hand-rolled template that omitted the <NAME> child element (only had
  // the NAME attribute) reproducibly hung Tally's gateway on delete
  // (confirmed live, twice, against a real existing item — required manually
  // reopening Tally both times). delete_master's template always includes
  // the child tag and is proven safe, so reuse it instead of a divergent one.
  return deleteMasterXml("STOCKITEM", [name]);
}

function updateVoucherXml(args: {
  voucherType: string;
  voucherNumber: string;
  date: string;
  reference?: string;
  referenceDate?: string;
  narration?: string;
  debitLedger?: string;
  creditLedger?: string;
  amount?: number;
  debitCostCentre?: string;
  creditCostCentre?: string;
  debitDescription?: string[];
  creditDescription?: string[];
  costCategory?: string;
  entries?: VoucherEntryInput[];
  buyerName?: string;
  buyerTrn?: string;
  buyerState?: string;
  buyerCountry?: string;
  placeOfSupplyEmirate?: string;
  placeOfSupplyCountry?: string;
  mode?: string;
  voucherCostCentre?: string;
  partyLedger?: string;
  partyDetails?: PartyDetails;
}): string {
  const voucherMode = hasVoucherLines(args)
    ? applyVoucherMode(buildVoucherEntries(args), args.mode, args.partyLedger)
    : { entries: [] };
  return render("update-voucher.xml.njk", {
    ...voucherMode,
    party: args.partyDetails,
    voucherCostCentre: args.voucherCostCentre,
    buyerName: args.buyerName,
    voucherType: args.voucherType,
    voucherNumber: args.voucherNumber,
    reference: args.reference,
    referenceDate: args.referenceDate?.split("-").reverse().join(""),
    tallyDate: args.date.split("-").reverse().join(""),
    narration: args.narration,
    buyerTrn: args.buyerTrn,
    buyerState: args.buyerState,
    buyerCountry: args.buyerCountry,
    placeOfSupplyEmirate: args.placeOfSupplyEmirate,
    placeOfSupplyCountry: args.placeOfSupplyCountry,
  });
}

function deleteVoucherXml(voucherType: string, voucherNumber: string, date: string): string {
  return render("delete-voucher.xml.njk", {
    voucherType,
    voucherNumber,
    tallyDate: date.split("-").reverse().join(""),
  });
}

// Tally keeps the central, state and integrated rates separately.
function gstRateHeads(rate?: number, cess?: number): { head: string; rate: number }[] | undefined {
  if (rate === undefined && cess === undefined) return undefined;
  if (rate === undefined) throw new Error("Nothing was saved: gstCess needs gstRate with it.");
  if (rate < 0 || rate > 100 || (cess ?? 0) < 0) throw new Error("Nothing was saved: gstRate must be a percentage, e.g. 18.");
  return [{ head: "CGST", rate: rate / 2 }, { head: "SGST/UTGST", rate: rate / 2 }, { head: "IGST", rate }, ...(cess ? [{ head: "Cess", rate: cess }] : [])];
}

function createStockItemXml(args: {
  name: string;
  group: string;
  unit: string;
  openingBalance: number;
  openingRate: number;
  description?: string;
  partNumber?: string;
  costingMethod?: string;
  hsnCode?: string;
  taxability?: string;
  gstRate?: number;
  gstCess?: number;
  gstDetailsApplicableFrom?: string;
  gstTypeOfSupply?: string;
  isReverseChargeApplicable?: boolean;
  gstIneligibleItc?: boolean;
  rateOfVat?: number;
  ignoreNegativeStock?: boolean;
  extraFields?: Record<string, string>;
}): string {
  const {
    name, group, unit, openingBalance, openingRate, description, partNumber, costingMethod,
    hsnCode, taxability, gstDetailsApplicableFrom, gstTypeOfSupply, isReverseChargeApplicable,
    gstIneligibleItc, rateOfVat, ignoreNegativeStock, extraFields,
  } = args;
  const gstRates = gstRateHeads(args.gstRate, args.gstCess);
  const hasGstDetails = !!(gstRates || hsnCode || taxability || isReverseChargeApplicable !== undefined || gstIneligibleItc !== undefined);
  return render("create-stock-item.xml.njk", {
    name,
    group: normalizeParent(group),
    unit,
    openingBalance,
    openingRate,
    openingValue: openingBalance * openingRate,
    description,
    partNumber,
    costingMethod,
    hsnCode,
    taxability,
    gstRates,
    gstDetailsApplicableFrom: hasGstDetails
      ? gstDetailsApplicableFrom
        ? gstDetailsApplicableFrom.split("-").reverse().join("")
        : todayTallyDate()
      : undefined,
    gstTypeOfSupply,
    isReverseChargeApplicable,
    gstIneligibleItc,
    rateOfVat,
    ignoreNegativeStock,
    extraFields,
  });
}

function vouchersByDateXml(date: string): ReadRequest {
  const tallyDate = toTallyActionDate(date);
  return voucherNumbersOn(tallyDate);
}

// Finds the one voucher an edit or delete is meant for and returns Tally's own
// id for it. Matching by date and number, as Tally's import does by default,
// ignores the voucher type: altering "Purchase" #4 once hit an unrelated
// "Sales" #4 of the same date and corrupted it. The id can only mean one
// voucher (checked live with four vouchers sharing a number and date).
async function findVoucherId(voucherType: string, voucherNumber: string, date: string): Promise<string> {
  const rows = extractRecords(await tallyRequest(vouchersByDateXml(date))) as {
    VOUCHER_TYPE?: string;
    VOUCHER_NUMBER?: string | number;
    MASTER_ID?: string | number;
    GUID?: string;
  }[];
  const guid = wantedGuid();
  // Numbers can move when Tally renumbers a series; a GUID never does.
  const sameNumber = rows.filter((r) => (guid ? r.GUID === guid : String(r.VOUCHER_NUMBER ?? "").trim() === String(voucherNumber).trim()));
  const found = sameNumber.filter((r) => String(r.VOUCHER_TYPE).toLowerCase() === voucherType.trim().toLowerCase() && (!guid || r.GUID === guid));
  if (found.length === 1 && found[0].MASTER_ID) return String(found[0].MASTER_ID);
  if (found.length > 1) {
    throw new Error(
      `Nothing was changed: there are ${found.length} ${voucherType} vouchers numbered "${voucherNumber}" on ${date}, so it isn't ` +
        `clear which one is meant. Pass 'guid' as well (from get_vouchers): ${found.map((f) => f.GUID).join(" or ")}.`
    );
  }
  if (sameNumber.length > 0) {
    throw new Error(
      `Voucher number "${voucherNumber}" on ${date} exists only as type "${[...new Set(sameNumber.map((m) => m.VOUCHER_TYPE))].join('", "')}", ` +
        `not "${voucherType}" as requested — check the voucherType argument.`
    );
  }
  throw new Error(
    `No voucher numbered "${voucherNumber}" found on ${date} (any type) — check the number and date with ` +
      `get_vouchers or get_ledger_vouchers first.`
  );
}

// Points an edit or delete at the voucher's id instead of its number.
async function targetById(xml: string, voucherNumber: unknown): Promise<string> {
  const tag = /<VOUCHER DATE="(\d{4})(\d{2})(\d{2})" TAGNAME="(Voucher Number|MASTER ID)" TAGVALUE="([^"]*)" VCHTYPE="([^"]*)"/.exec(xml);
  if (!tag) return xml;
  const id = await findVoucherId(unescapeXml(tag[6]), String(voucherNumber), `${tag[3]}-${tag[2]}-${tag[1]}`);
  if (tag[4] === "MASTER ID" && tag[5] !== id) {
    throw new Error("Nothing was posted: this voucher was replaced in Tally after the preview was made. Make a new preview.");
  }
  return xml.replace(tag[0], () => tag[0].replace(/TAGNAME="[^"]*" TAGVALUE="[^"]*"/, () => `TAGNAME="MASTER ID" TAGVALUE="${id}"`));
}

// Verification helpers ------------------------------------------------------
// checkImportResult (below) only proves Tally *accepted* the write — it
// never proves the fields actually landed the way they were sent (e.g. a
// field silently ignored by a TDL quirk). These re-query the object right
// after a successful write, by its natural key, and hand back the basic
// fields as Tally now has them — the same "read your own write" check a
// human would do by reopening the voucher/ledger in Tally's UI.

// Every field these read back is one create_ledger actually sends (see
// create-ledger.xml.njk) — the point is a 1:1 comparison against what was
// written, not just a spot-check of name/balance.
// Tally reports an "opening balance" as at the start of whatever period is on
// screen, so mid-year it differs from the opening actually stored on the
// master. Reads it as at the start of the books instead.
const compactDay = (ddmmyyyy: string) => ddmmyyyy.split("-").reverse().join("");

// The financial year a date is in, the last entry in the books, and the
// company's emirate or state.
async function booksPeriod(date: string): Promise<{ from: string; lastEntry: string; state: string; country: string }> {
  const rows = extractRecords(
    await tallyRequest(
      buildCollectionXml(
        "Company",
        [{ name: "STARTINGFROM", datatype: "date" }, { name: "LASTVOUCHERDATE", datatype: "date" }, { name: "STATENAME" }, { name: "COUNTRYNAME" }],
        [{ name: "OnlyCurrent", expression: "$$IsEqual:$Name:##SVCurrentCompany" }]
      )
    )
  ) as { STARTINGFROM?: unknown; LASTVOUCHERDATE?: unknown; STATENAME?: unknown; COUNTRYNAME?: unknown }[];
  const plain = (v: unknown) => String(v ?? "").replace(/-/g, "");
  const start = plain(rows[0]?.STARTINGFROM);
  const day = compactDay(date);
  return { from: financialYear(start || "00000101", day)?.from ?? day.slice(0, 4) + "0101", lastEntry: plain(rows[0]?.LASTVOUCHERDATE), state: String(rows[0]?.STATENAME ?? ""), country: String(rows[0]?.COUNTRYNAME ?? "") };
}

async function setBankDates(
  bank: string,
  entries: { voucherType: string; voucherNumber: string; date: string; bankDate: string; guid?: string }[]
): Promise<string> {
  if (entries.length > 100) throw new Error("Nothing was done: give at most 100 entries at a time.");
  const top = (extractRecords(
    await tallyRequest(buildCollectionXml("Ledger", [{ name: "NAME" }, { name: "TOPGROUP", expression: "$_PrimaryGroup" }], [{ name: "Wanted", expression: nameIs(bank) }]))
  ) as { TOPGROUP?: unknown }[])[0];
  if (!top) throw new Error(`Nothing was done: ledger '${bank}' was not found in Tally.`);
  if (!/bank/i.test(String(top.TOPGROUP))) throw new Error(`Nothing was done: '${bank}' isn't a bank account in Tally.`);
  const done: string[] = [];
  const failed: string[] = [];
  for (const e of entries) {
    const what = `${e.voucherType} ${e.voucherNumber} of ${e.date}`;
    try {
      const date = normalizeDate(e.date);
      const bankDate = e.bankDate.trim() ? normalizeDate(e.bankDate) : "";
      if (!date || bankDate === null) throw new Error("the date isn't a real date");
      await withGuid(e.guid, async () => {
        const id = await findVoucherId(e.voucherType, e.voucherNumber, date);
        const before = await fetchVoucherXml(e.voucherType, e.voucherNumber, date);
        const wanted = bankDate ? compactDay(bankDate) : "";
        const xml = render("alter-voucher-lines.xml.njk", { voucherType: e.voucherType, id, tallyDate: compactDay(date), lines: linesWithBankDate(before, bank, wanted) });
        const answer = await checkImportResult(await tallyRequest(xml));
        if (!/^Success/.test(answer)) throw new Error(answer.slice(0, 200));
        const after = await fetchVoucherXml(e.voucherType, e.voucherNumber, date);
        const gone = lostFields(before, after, /^(BANKERSDATE|BANKMANUALSTATUS|BANKRECONSTATUS|STATUS)$/);
        const now = voucherDetails(after).filter((d) => d.toLowerCase().startsWith(`bank date on ${bank.toLowerCase()}:`));
        if (wanted ? !now.some((d) => d.endsWith(wanted)) : now.length > 0) throw new Error("Tally didn't keep the bank date");
        if (gone.length > 0) throw new Error(`saved, but this is no longer on the voucher: ${gone.join("; ")}`);
      });
      done.push(`${what}: ${bankDate ? `cleared ${bankDate}` : "not cleared"}`);
    } catch (err) {
      failed.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return JSON.stringify({ bank, saved: done.length, notSaved: failed.length, savedEntries: done, problems: failed }, null, 1);
}

// Voucher numbers start again with the financial year, which isn't always the day
// the books begin.
async function yearStartDate(): Promise<string> {
  const rows = extractRecords(
    await tallyRequest(
      buildCollectionXml(
        "Company",
        [{ name: "STARTINGFROM", datatype: "date" }, { name: "BOOKSFROM", datatype: "date" }],
        [{ name: "OnlyCurrent", expression: "$$IsEqual:$Name:##SVCurrentCompany" }]
      )
    )
  ) as { STARTINGFROM?: unknown; BOOKSFROM?: unknown }[];
  return String(rows[0]?.STARTINGFROM || rows[0]?.BOOKSFROM || "").replace(/-/g, "").trim();
}

async function booksStartDate(): Promise<string> {
  const rows = extractRecords(
    await tallyRequest(
      buildCollectionXml(
        "Company",
        [{ name: "BOOKSFROM", datatype: "date" }],
        [{ name: "OnlyCurrent", expression: "$$IsEqual:$Name:##SVCurrentCompany" }]
      )
    )
  ) as { BOOKSFROM?: unknown }[];
  return String(rows[0]?.BOOKSFROM ?? "").trim();
}

async function storedOpening(type: "Ledger" | "Stock Item", name: string): Promise<unknown> {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(await booksStartDate());
  if (!iso) throw new Error("no books start date");
  const day = toTallyActionDate(`${iso[3]}-${iso[2]}-${iso[1]}`);
  const rows = extractRecords(
    await tallyRequest(
      buildCollectionXml(
        type,
        [{ name: "OPENINGBALANCE", datatype: type === "Ledger" ? "amount" : "quantity" }],
        [{ name: "FilterName", expression: nameIs(name) }],
        { fromDate: day, toDate: day }
      )
    )
  ) as { OPENINGBALANCE?: unknown }[];
  if (rows.length === 0) throw new Error("not found");
  return rows[0].OPENINGBALANCE;
}

// Swaps in the stored opening, or says plainly which one is being shown.
async function withStoredOpening(type: "Ledger" | "Stock Item", name: string, row: Record<string, unknown>) {
  try {
    return { ...row, OPENINGBALANCE: await storedOpening(type, name) };
  } catch {
    const { OPENINGBALANCE, ...rest } = row;
    return { ...rest, OPENING_FOR_CURRENT_PERIOD: OPENINGBALANCE };
  }
}

async function verifyLedgerWrite(name: string): Promise<string | null> {
  const xml = buildCollectionXml(
    "Ledger",
    [
      { name: "NAME" },
      { name: "PARENT" },
      { name: "OPENINGBALANCE", datatype: "amount" },
      { name: "CLOSINGBALANCE", datatype: "amount" },
      { name: "ISBILLWISEON", datatype: "boolean" },
      { name: "COSTCENTRESAPPLICABLE", expression: 'if $IsCostCentresOn then "Yes" else "No"' },
      { name: "VATTINNUMBER" },
      { name: "EMAIL" },
      { name: "WEBSITE" },
      { name: "LEDGERPHONE" },
      { name: "LEDGERMOBILE" },
      { name: "CONTACTPERSON", expression: 'if $$IsEmpty:$LedgerContact then "" else $LedgerContact' },
      { name: "GSTIN", expression: 'if $$IsEmpty:$PartyGSTIN then "" else $PartyGSTIN' },
      { name: "PAN", expression: "$IncomeTaxNumber" },
      { name: "GSTREGISTRATIONTYPE", expression: 'if $$IsEmpty:$GSTRegistrationType then "" else $GSTRegistrationType' },
      { name: "GSTTYPEOFSUPPLY", expression: 'if $$IsEmpty:$GSTTypeOfSupply then "" else $GSTTypeOfSupply' },
      { name: "VATDEALERTYPE", expression: 'if $$IsEmpty:$VATDealerType then "" else $VATDealerType' },
      { name: "BILLCREDITPERIOD", datatype: "number" },
      { name: "CREDITLIMIT", datatype: "amount" },
      { name: "MAILINGNAME" },
      { name: "ADDRESS", expression: 'if $$IsEmpty:$Address then "" else $$FullList:Address:$Address' },
      { name: "STATE", expression: "$LedStateName" },
      { name: "COUNTRY", expression: "$CountryName" },
      { name: "PINCODE" },
    ],
    [{ name: "FilterName", expression: nameIs(name) }]
  );
  const rows = extractRecords(await tallyRequest(xml)) as Record<string, unknown>[];
  if (rows.length === 0) return `not found in Tally under "${name}" after the write — re-check the name.`;
  return JSON.stringify(await withStoredOpening("Ledger", name, rows[0]));
}

async function verifyMasterWrite(collectionType: string, name: string, extraFields: CollectionField[] = []): Promise<string | null> {
  const xml = buildCollectionXml(
    collectionType,
    [{ name: "NAME" }, { name: "PARENT" }, ...extraFields],
    [{ name: "FilterName", expression: nameIs(name) }]
  );
  const rows = extractRecords(await tallyRequest(xml)) as Record<string, unknown>[];
  if (rows.length === 0) return `not found in Tally under "${name}" after the write — re-check the name.`;
  return JSON.stringify(rows[0]);
}

// Every field create_stock_item/update_stock_item send (see
// create-stock-item.xml.njk) — same 1:1 comparison intent as the ledger verify.
// HSN code, Taxability, Reverse Charge Applicable, and GST Ineligible ITC live
// in Tally's own date-versioned "GST Details" list on a Stock Item, not as
// flat fields — a flat $HSNCode always returns empty even when the item
// genuinely has one set (confirmed live against 1,039 real items on a real
// India GST company; the working nested shape was confirmed live too:
// $ApplicableFrom/$HSNCode/$Taxability/$IsReverseChargeApplicable/
// $GSTIneligibleITC read from inside a GSTDetails EXPLODE). GST Applicable and
// GST Type of Supply are different: both are genuinely flat Stock Item
// fields (confirmed live), but GST Applicable is Tally-computed from the
// item's own GST configuration rather than settable — writing it has no
// effect, so it's surfaced read-only elsewhere, never through this helper.
// filterExpression narrows to one item; omit it to fetch every item's GST
// Details in bulk.
function parseTallyGstDate(s: string): number {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/.exec(s.trim());
  if (!m) return 0;
  const day = parseInt(m[1], 10);
  const monthIdx = MONTH_ABBR.findIndex((abbr) => abbr.toLowerCase() === m[2].toLowerCase());
  if (monthIdx < 0) return 0;
  const year = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
  return new Date(year, monthIdx, day).getTime();
}

type StockItemGstDetails = {
  hsnCode: string;
  taxability: string;
  applicableFrom: string;
  isReverseChargeApplicable: boolean;
  gstIneligibleItc: boolean;
  gstRate?: number;
};

// The rate is held one level deeper than the report above can reach. The whole
// list is read once; for a very large company it is left out.
async function gstRates(filterExpression?: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const { name, nodes } of objectsIn(await tallyRequestText(objectQuery({ type: "Stock Item", fetch: "Name,GSTDetails", filter: filterExpression })))) {
    const latest = nodes.filter((n) => n.tag === "GSTDETAILS.LIST" && childText(n.inner, "APPLICABLEFROM")).sort((a, b) => childText(a.inner, "APPLICABLEFROM").localeCompare(childText(b.inner, "APPLICABLEFROM"))).pop();
    const heads = latest ? childNodes(latest.inner).filter((n) => n.tag === "STATEWISEDETAILS.LIST").flatMap((n) => childNodes(n.inner)) : [];
    const rate = heads.find((n) => childText(n.inner, "GSTRATEDUTYHEAD") === "IGST");
    if (rate) out.set(name, Number(childText(rate.inner, "GSTRATE")) || 0);
  }
  return out;
}

async function fetchStockItemGstDetails(filterExpression?: string): Promise<Map<string, StockItemGstDetails>> {
  const xml = render("stock-item-gst-details.xml.njk", { filterExpression });
  const rows = extractRecords(await tallyRequest(xml)) as { NAME?: string; GST?: unknown }[];
  const result = new Map<string, StockItemGstDetails>();
  for (const row of rows) {
    if (!row.NAME || !row.GST) continue;
    const entries = (Array.isArray(row.GST) ? row.GST : [row.GST]) as Record<string, unknown>[];
    let latest: Record<string, unknown> | null = null;
    for (const entry of entries) {
      const entryDate = parseTallyGstDate(String(entry.APPLICABLEFROM ?? ""));
      const latestDate = latest ? parseTallyGstDate(String(latest.APPLICABLEFROM ?? "")) : -1;
      if (entryDate >= latestDate) latest = entry;
    }
    if (latest) {
      result.set(String(row.NAME), {
        hsnCode: String(latest.HSNCODE ?? ""),
        taxability: String(latest.TAXABILITY ?? ""),
        applicableFrom: String(latest.APPLICABLEFROM ?? ""),
        // Tally's TDL boolean SET renders "Yes" for true and blank for false
        // (confirmed live) — not "No" — so presence of the string is the test.
        isReverseChargeApplicable: String(latest.ISREVERSECHARGEAPPLICABLE ?? "").trim() === "Yes",
        gstIneligibleItc: String(latest.GSTINELIGIBLEITC ?? "").trim() === "Yes",
      });
    }
  }
  if (result.size > 0 && result.size <= 5000) {
    for (const [name, rate] of await gstRates(filterExpression)) if (result.has(name)) result.get(name)!.gstRate = rate;
  }
  return result;
}

async function verifyStockItemWrite(name: string): Promise<string | null> {
  const xml = buildCollectionXml(
    "Stock Item",
    [
      { name: "NAME" },
      { name: "PARENT" },
      { name: "BASEUNITS" },
      { name: "OPENINGBALANCE", datatype: "quantity" },
      { name: "OPENINGRATE", datatype: "rate" },
      { name: "CLOSINGBALANCE", datatype: "quantity" },
      { name: "DESCRIPTION" },
      { name: "PARTNUMBER", expression: 'if $$IsEmpty:$PartNo then "" else $PartNo' },
      { name: "COSTINGMETHOD", expression: 'if $$IsEmpty:$CostingMethod then "" else $CostingMethod' },
      { name: "GSTTYPEOFSUPPLY", expression: 'if $$IsEmpty:$GSTTypeOfSupply then "" else $GSTTypeOfSupply' },
      { name: "RATEOFVAT", datatype: "rate" },
      { name: "IGNORENEGATIVESTOCK" },
    ],
    [{ name: "FilterName", expression: nameIs(name) }]
  );
  const [rows, gstDetails] = await Promise.all([
    tallyRequest(xml).then((r) => extractRecords(r) as Record<string, unknown>[]),
    fetchStockItemGstDetails(nameIs(name)),
  ]);
  if (rows.length === 0) return `not found in Tally under "${name}" after the write — re-check the name.`;
  return JSON.stringify({
    ...(await withStoredOpening("Stock Item", name, rows[0])),
    GSTDETAILS: gstDetails.get(name) ?? null,
  });
}

// delete_master takes Tally's XML tag name for the master type (e.g.
// "STOCKITEM", "VOUCHERTYPE") but a COLLECTION query needs the human-readable
// Type name ("Stock Item", "Voucher Type") — these are not the same string.
const MASTER_COLLECTION_TYPES: Record<string, string> = {
  LEDGER: "Ledger",
  GROUP: "Group",
  STOCKITEM: "Stock Item",
  STOCKGROUP: "Stock Group",
  VOUCHERTYPE: "Voucher Type",
  UNIT: "Unit",
  GODOWN: "Godown",
  COSTCATEGORY: "Cost Category",
  COSTCENTRE: "Cost Centre",
  CURRENCY: "Currency",
};
function masterCollectionType(tag: string): string {
  return MASTER_COLLECTION_TYPES[tag.toUpperCase().replace(/\s+/g, "")] ?? tag;
}

async function verifyAbsence(collectionType: string, name: string): Promise<string | null> {
  const xml = buildCollectionXml(
    collectionType,
    [{ name: "NAME" }],
    [{ name: "FilterName", expression: nameIs(name) }]
  );
  const rows = extractRecords(await tallyRequest(xml)) as Record<string, unknown>[];
  return rows.length === 0 ? `confirmed removed — "${name}" no longer exists.` : `still present — delete may not have taken effect.`;
}

// voucherNumber is optional on most create_* calls (Tally auto-numbers when
// omitted) — without it there's no reliable key to look the voucher back up
// by, so verification is skipped rather than guessing at the most recent
// voucher of that type/date.
// Reads back a voucher's full recorded shape after a write: every ledger leg
// (with amount, cost centre, bill allocation) and every inventory line
// (with qty/rate/amount/godown/batch) — not just the party+total summary —
// so a create/update can be compared field-for-field against what was sent,
// the same way create_ledger's TRN gets compared after the write.
async function verifyVoucherWrite(voucherType: string, voucherNumber: string | undefined, date: string): Promise<string | null> {
  const id = savedId();
  if (!voucherNumber && id) {
    const saved = (extractRecords(await tallyRequest(vouchersByDateXml(date))) as { MASTER_ID?: unknown; VOUCHER_NUMBER?: unknown }[]).find((r) => String(r.MASTER_ID) === id);
    if (saved?.VOUCHER_NUMBER) voucherNumber = String(saved.VOUCHER_NUMBER);
  }
  if (!voucherNumber) {
    return `skipped — no voucherNumber was given, so Tally auto-numbered it and there's no reliable key to look it back up by. Pass voucherNumber next time to verify, or check with get_ledger_vouchers/get_vouchers.`;
  }
  const tallyDate = toTallyActionDate(date);
  const [headerResult, ledgerEntryResult, itemResult] = await Promise.all([
    tallyRequest(voucherHeaders(tallyDate, tallyDate, true)),
    tallyRequest(voucherLines(tallyDate, tallyDate, true)),
    tallyRequest(voucherItems(tallyDate, tallyDate, true)),
  ]);
  const headerRows = extractRecords(headerResult) as Record<string, unknown>[];
  const ledgerEntryRows = extractRecords(ledgerEntryResult) as Record<string, unknown>[];
  const itemRows = extractRecords(itemResult) as Record<string, unknown>[];

  // Tally's XML gateway uppercases these tag names on output regardless of
  // how the template declares them (confirmed live — same reason db.ts reads
  // v.VOUCHER_TYPE, not v.voucher_type, from this same style of template).
  const matches = (rows: Record<string, unknown>[]) =>
    rows.filter(
      (r) => String(r.VOUCHER_NUMBER ?? "").trim() === String(voucherNumber).trim() && String(r.VOUCHER_TYPE ?? "") === voucherType
    );

  const header = matches(headerRows)[0];
  if (!header) {
    return `not found in Tally as ${voucherType} #${voucherNumber} on ${date} after the write — Tally may have numbered it differently than requested.`;
  }
  const ledgerEntry = matches(ledgerEntryRows).find((r) => r.VOUCHER_GUID === header.GUID);
  const itemEntry = matches(itemRows).find((r) => r.VOUCHER_GUID === header.GUID);

  return JSON.stringify({
    ...header,
    ledgerEntries: (ledgerEntry as any)?.ENTRY ?? [],
    inventoryEntries: (itemEntry as any)?.ITEM ?? [],
  });
}

async function verifyVoucherAbsent(voucherType: string, voucherNumber: string, date: string): Promise<string> {
  // Looked for by Tally's own id: after a delete, the next voucher may take over the number.
  const id = /TAGNAME="MASTER ID" TAGVALUE="(\d+)"/.exec(sentWrite() ?? "")?.[1];
  const rows = extractRecords(await tallyRequest(vouchersByDateXml(date))) as { MASTER_ID?: unknown }[];
  return id && rows.some((r) => String(r.MASTER_ID) === id)
    ? `${voucherType} #${voucherNumber} is still in Tally — the delete may not have taken effect.`
    : `confirmed removed — ${voucherType} #${voucherNumber} of ${date} is no longer in Tally.`;
}

async function keptLine(): Promise<string> {
  return (await keptText()) + notes().map((n) => `\nTELL THE USER — ${n}`).join("");
}

async function keptText(): Promise<string> {
  const lost = await notKept().catch(() => undefined);
  if (!lost) return "";
  const number = lost.find((l) => l.tag === "VOUCHERNUMBER");
  const others = lost.filter((l) => l !== number);
  const own = number ? `\nTELL THE USER — this voucher type numbers itself in Tally, so '${number.value}' was not used.` : "";
  if (others.length === 0) return own || "\nChecked: everything sent is in Tally.";
  return (
    `${own}\nTELL THE USER — Tally saved this but did not keep: ${others.map((l) => `${l.tag.toLowerCase()} '${l.value}'`).join("; ")}. ` +
    "Usually the feature is switched off in this company, or the value isn't one Tally accepts."
  );
}

export async function checkImportResult(result: unknown, verify?: () => Promise<string | null>): Promise<string> {
  const cleaned = cleanTallyResult(result) as any;
  // Confirmed live: a real Import Data response from this Tally instance
  // comes back as a bare {RESPONSE: {...}} object with no ENVELOPE wrapper
  // at all — not the {ENVELOPE: {HEADER: {...}}} / {ENVELOPE: {BODY: {DATA:
  // {...}}}} shapes this used to check exclusively. Those never matched a
  // real response here, which meant EXCEPTIONS/ERRORS were never detected
  // and every write — success or failure alike — printed a leading
  // "Success." (the real values were still visible in the raw JSON dump
  // underneath, so nothing was silently lost, but the leading word was
  // flatly wrong on a failure). Check all three shapes, RESPONSE first
  // since it's what's actually been observed.
  const node = cleaned?.RESPONSE ?? cleaned?.ENVELOPE?.HEADER ?? cleaned?.ENVELOPE?.BODY?.DATA ?? {};
  const created = node?.CREATED;
  const errors = node?.ERRORS;
  const exceptions = node?.EXCEPTIONS;
  const lineError = node?.LINEERROR;

  if (errors && Number(errors) > 0) {
    const partly = Number(node?.DELETED) > 0 && verify ? await verify().catch(() => null) : null;
    return (
      `Failed. Tally reported ${errors} error(s).` +
      (partly ? ` Some were deleted: ${partly}.` : "") +
      (lineError ? ` ${lineError}` : "") +
      ` Raw response: ${JSON.stringify(cleaned)}`
    );
  }

  const saved = ["CREATED", "ALTERED", "DELETED", "COMBINED"].map((k) => node?.[k]).filter((v) => v !== undefined);
  if (saved.length === 0) {
    return `Failed: Tally did not process the request, so nothing was saved. Its answer: ${JSON.stringify(cleaned).slice(0, 300)}`;
  }
  if (saved.every((v) => Number(v) === 0)) {
    return (
      `Failed: nothing was saved. Tally accepted the request but did not create, change or delete anything.` +
      (lineError ? ` ${lineError}` : "") +
      ` Common causes: the voucher number is already used, the thing being edited or deleted doesn't exist, or a name ` +
      `in it isn't in Tally. Tally may have kept a copy under Import Exceptions — it should be deleted there, not accepted. Raw response: ${JSON.stringify(cleaned)}`
    );
  }

  if (Number(node?.LASTVCHID) > 0) rememberSavedId(String(node.LASTVCHID));
  let verifiedLine = "";
  if (verify) {
    try {
      const verified = await verify();
      if (verified) verifiedLine = `\nVerified in Tally: ${verified}`;
    } catch (e) {
      verifiedLine = `\nVerification read-back failed: ${(e as Error).message}`;
    }
  }

  if (exceptions && Number(exceptions) > 0) {
    return (
      `TELL THE USER — Tally did not accept ${exceptions} of the entries and kept a copy under Import Exceptions. ` +
      `They are not in the books: delete them there, don't accept them. Created ${created ?? 0}.` +
      (lineError ? ` ${lineError}` : "") +
      ` Raw response: ${JSON.stringify(cleaned)}` +
      verifiedLine
    );
  }
  const did = ["CREATED", "ALTERED", "DELETED", "COMBINED", "CANCELLED"].filter((k) => Number(node?.[k]) > 0).map((k) => `${k[0]}${k.slice(1).toLowerCase()}: ${node[k]}`);
  return `Success. ${did.join(", ")}.${verifiedLine}${await keptLine()}`;
}

// ---------------------------------------------------------------------------
// preview_write / confirm_write — a generic, opt-in preview-then-confirm gate
// sitting alongside the direct create_*/update_*/delete_* tools (which still
// post immediately, unchanged, for normal single-call use). buildWriteXml
// mirrors each write case's arg-parsing and pre-check logic — deliberately
// duplicated rather than refactored into the switch below, so this stays
// fully additive and never risks the already-verified-live direct tools.
// State is in-memory/session-only, same lifetime as the SQL cache elsewhere
// in this connector — gone on restart, which is fine for a single-user setup.
// ---------------------------------------------------------------------------

type PendingWrite = {
  guid?: string;
  toolName: string;
  args: Record<string, unknown>;
  company: string;
  description: string;
  xml: string;
  // Tally's own change mark of what is to be edited, when the preview was made.
  stamp?: string;
  expiresAt: number;
};
const pendingWrites = new Map<string, PendingWrite>();
const PREVIEW_TTL_MS = 15 * 60 * 1000;

async function changeMark(toolName: string, args: Record<string, unknown>): Promise<string | undefined> {
  const a = args as any;
  const type = a.voucherType ?? UPDATES_TYPE[toolName];
  if (/^(update|delete|cancel)_/.test(toolName) && type && a.voucherNumber && a.date) {
    const date = normalizeDate(String(a.date)) ?? String(a.date);
    return childText(await fetchVoucherXml(String(type), String(a.voucherNumber), date), "ALTERID");
  }
  const master = toolName === "update_stock_item" ? (["Stock Item", a.name] as const)
    : toolName === "set_bill_of_materials" ? (["Stock Item", a.stockItem] as const)
    : toolName === "create_ledger" && a.oldName ? (["Ledger", a.oldName] as const)
    : undefined;
  return master && childText(await fetchMasterXml(master[0], String(master[1])), "ALTERID");
}

async function currentCompany(): Promise<string> {
  const rows = extractRecords(
    await tallyRequest(
      buildCollectionXml("Company", [{ name: "NAME" }], [{ name: "OnlyCurrent", expression: "$$IsEqual:$Name:##SVCurrentCompany" }])
    )
  ) as { NAME?: unknown }[];
  const name = String(rows[0]?.NAME ?? "").trim();
  if (!name) throw new Error("Could not tell which company is open in Tally — check with get_health_check.");
  return name;
}

async function verifyConfirmedWrite({ toolName, args, xml }: PendingWrite): Promise<string | null> {
  const a = args as any;
  if (toolName === "create_ledger") return verifyLedgerWrite(a.name);
  if (toolName === "create_stock_item" || toolName === "update_stock_item") return verifyStockItemWrite(a.name);
  if (toolName === "delete_voucher") return verifyVoucherAbsent(a.voucherType, a.voucherNumber, a.date);
  const type = /<VOUCHER [^>]*VCHTYPE="([^"]*)"/.exec(xml)?.[1];
  if (!type || !a.date) return null;
  return verifyVoucherWrite(unescapeXml(type), a.voucherNumber, a.date);
}

const CREATES_MASTER: Record<string, string> = {
  create_ledger: "Ledger",
  create_group: "Group",
  create_stock_item: "Stock Item",
  create_stock_group: "Stock Group",
  create_unit: "Unit",
  create_godown: "Godown",
  create_cost_category: "Cost Category",
  create_cost_centre: "Cost Centre",
  create_voucher_type: "Voucher Type",
};

// The name as Tally has it, or undefined.
async function masterExists(type: string, name: string): Promise<string | undefined> {
  const rows = extractRecords(
    await tallyRequest(
      buildCollectionXml(type, [{ name: "NAME" }], [{ name: "FilterName", expression: nameIs(name.trim()) }])
    )
  ) as { NAME?: unknown }[];
  return rows.length > 0 ? String(rows[0].NAME) : undefined;
}

// Checks made before any write goes out, direct or previewed.
// An edit that names no godown leaves the goods where they are. Only for items
// the voucher has as many lines of as the edit does: a new line needs its godown.
async function rememberWhereGoodsAre(toolName: string, a: any): Promise<void> {
  const type = a.voucherType ?? UPDATES_TYPE[toolName];
  const without = (a.items ?? []).filter((i: any) => i?.stockItem && !i.godown);
  if (!type || !a.voucherNumber || !a.date || without.length === 0 || /job_work/.test(toolName)) return;
  // Not found: the edit itself says what is wrong.
  const lines = childNodes(await fetchVoucherXml(String(type), String(a.voucherNumber), a.date).catch(() => "")).filter((n) => /^(ALL)?INVENTORYENTRIES\.LIST$/.test(n.tag));
  const same = (x: string, y: unknown) => x.trim().toLowerCase() === String(y).trim().toLowerCase();
  const there = new Map<string, string>();
  for (const i of without) {
    const old = lines.filter((n) => same(childText(n.inner, "STOCKITEMNAME"), i.stockItem));
    const godown = old.flatMap((n) => childNodes(n.inner)).map((n) => (n.tag === "BATCHALLOCATIONS.LIST" ? childText(n.inner, "GODOWNNAME") : "")).find(Boolean);
    if (godown && a.items.filter((x: any) => same(String(i.stockItem), x?.stockItem)).length <= old.length) there.set(String(i.stockItem).trim().toLowerCase(), godown);
  }
  rememberGodowns(there);
}

async function guardWrite(toolName: string, args: Record<string, unknown>): Promise<void> {
  if (toolName.startsWith("update_")) await rememberWhereGoodsAre(toolName, args);
  const a = args as any;
  // Tally treats "create" on a name it already has as an overwrite and reports
  // success — confirmed live, a ledger's opening balance went from -500 to 0.
  const type = CREATES_MASTER[toolName];
  const name = toolName === "create_unit" ? a.symbol : a.name;
  // ...and an edit of a name it doesn't have as a new master (also confirmed live).
  const edits = toolName === "update_stock_item" ? "Stock Item" : type && a.oldName ? type : undefined;
  if (edits) {
    const target = String(toolName === "update_stock_item" ? a.name : a.oldName);
    if (!(await masterExists(edits, target))) {
      throw new Error(`Nothing was saved: ${edits} '${target}' was not found in Tally — check the exact name. Nothing was created in its place.`);
    }
  }
  if (type && name && !(a.oldName && String(a.oldName).trim().toLowerCase() === String(name).trim().toLowerCase())) {
    const existing = await masterExists(type, String(name));
    if (existing) {
      const how =
        toolName === "create_stock_item" ? " To change it, use update_stock_item."
        : ["create_ledger", "create_group", "create_voucher_type"].includes(toolName) ? " To change it, pass its exact name as oldName."
        : "";
      throw new Error(
        `Nothing was saved: ${type} '${existing}' already exists in Tally, and creating it again would overwrite it ` +
          `(including any opening balance).${how}`
      );
    }
  }
  if (toolName === "delete_stock_item" || toolName === "delete_master") {
    const kind = toolName === "delete_stock_item" ? "Stock Item" : MASTER_COLLECTION_TYPES[String(a.collection).toUpperCase().replace(/\s+/g, "")];
    if (!kind) throw new Error(`Nothing was deleted: '${a.collection}' isn't a kind of master (use one of: ${[...new Set(Object.values(MASTER_COLLECTION_TYPES))].join(", ")}).`);
    const missing = kind ? await missingMasters(kind, toolName === "delete_stock_item" ? [a.name] : a.names) : [];
    if (missing.length > 0) {
      throw new Error(`Nothing was deleted: ${kind} ${missing.map((n) => `'${n}'`).join(", ")} was not found in Tally — check the exact name.`);
    }
  }
  await assertBillWise(toolName, a);
}

// A bill reference on a ledger with bill-wise details off is dropped by Tally
// without a word (confirmed live), so the invoice never shows as outstanding.
async function assertBankLedgers(a: any): Promise<void> {
  const names: string[] = (a.entries ?? []).filter((e: any) => e.bank).map((e: any) => e.ledgerName);
  if (a.bankDetails) names.push(bankSideOf(a.voucherType) === "debit" ? a.debitLedger : a.creditLedger);
  for (const name of names) {
    const rows = extractRecords(
      await tallyRequest(
        buildCollectionXml("Ledger", [{ name: "NAME" }, { name: "TOPGROUP", expression: "$_PrimaryGroup" }], [{ name: "Wanted", expression: nameIs(name) }])
      )
    ) as { TOPGROUP?: unknown }[];
    if (rows.length > 0 && !/bank/i.test(String(rows[0].TOPGROUP))) {
      throw new Error(`Nothing was posted: '${name}' isn't a bank account in Tally, so it can't hold cheque or transfer details.`);
    }
  }
}

async function assertBillWise(toolName: string, a: any): Promise<void> {
  if (!/voucher|invoice|note/.test(toolName) || /^delete_|_type$|batch$/.test(toolName)) return;
  await assertBankLedgers(a);
  const ledgers = new Set<string>();
  for (const e of a.entries ?? []) if (e.billName) ledgers.add(e.ledgerName);
  if (!a.entries?.length) {
    if (a.debitBillName && a.debitLedger) ledgers.add(a.debitLedger);
    if (a.creditBillName && a.creditLedger) ledgers.add(a.creditLedger);
  }
  if (a.billName && a.partyLedger) ledgers.add(a.partyLedger);
  for (const ledger of ledgers) {
    const rows = extractRecords(
      await tallyRequest(
        buildCollectionXml(
          "Ledger",
          [{ name: "NAME" }, { name: "BILLWISE", expression: 'if $IsBillWiseOn then "Yes" else "No"' }],
          [{ name: "FilterName", expression: nameIs(ledger) }]
        )
      )
    ) as { BILLWISE?: unknown }[];
    if (rows.length > 0 && String(rows[0].BILLWISE).trim() === "No") {
      throw new Error(
        `Nothing was posted: '${ledger}' has bill-by-bill balances turned off, so Tally would silently drop the bill ` +
          `reference. Ask the user whether to turn it on (create_ledger with oldName and maintainBillWise: true), or post ` +
          `without a bill reference.`
      );
    }
  }
}

async function numberNewVoucher(toolName: string, args: Record<string, unknown>, xml: string): Promise<string> {
  const made = /<VOUCHER [^>]*ACTION="Create"[^>]*>([^]*?)<\/VOUCHER>/.exec(xml);
  if (!made || !toolName.startsWith("create_")) return xml;
  const type = childText(made[1], "VOUCHERTYPENAME");
  const date = childText(made[1], "DATE");
  if (!type || !/^\d{8}$/.test(date)) return xml;
  if (childText(made[1], "VOUCHERNUMBER")) {
    await warnOfRenumbering(type, date);
    return xml;
  }
  await assertNotRepeated(type, date, made[1], args.allowRepeat);
  // Numbers given to previews that are still waiting are taken too.
  const waiting = [...pendingWrites.values()].filter((p) => p.company === requestCompany() && p.expiresAt > Date.now() && childText(/<VOUCHER [^>]*>([^]*?)<\/VOUCHER>/.exec(p.xml)?.[1] ?? "", "VOUCHERTYPENAME") === type);
  const number = await nextNumber(type, date, await yearStartDate(), new Set(waiting.map((p) => String(p.args.voucherNumber ?? "")).filter(Boolean)));
  if (!number) {
    await warnOfRenumbering(type, date);
    return xml;
  }
  args.voucherNumber = number;
  const text = number.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return xml.replace(/<\/DATE>/, () => `</DATE><VOUCHERNUMBER>${text}</VOUCHERNUMBER>`);
}

// Tally keeps an automatically numbered series in date order: a voucher added or
// removed in the middle gives every later one a new number (seen live).
async function warnOfRenumbering(type: string, date: string): Promise<void> {
  const later = await laterInSeries(type, date, await yearStartDate());
  if (later > 0) {
    addNote(
      `${later} later ${type} voucher${later > 1 ? "s" : ""} in this year may have a new number now, because Tally numbers this type by date. ` +
        "If any of them has been issued to someone, check its number."
    );
  }
}

async function assertNotRepeated(type: string, date: string, inner: string, allowed: unknown): Promise<void> {
  if (allowed === true) return;
  const twin = await alreadyPosted(type, date, inner);
  if (twin) {
    throw new Error(
      `Nothing was sent to Tally: ${type} ${twin} on this date already has the same ledgers, amounts and narration, so this looks ` +
        `like the same voucher posted twice. If it really is a second one, ask the user and pass allowRepeat: true.`
    );
  }
}

function markOptional(xml: string, optional: unknown): string {
  if (typeof optional !== "boolean") return xml;
  return xml.replace(/(<VOUCHER [^>]*>)/, (tag) => `${tag}<ISOPTIONAL>${optional ? "Yes" : "No"}</ISOPTIONAL>`);
}

// The last step before any write is sent (or previewed).
async function finalizeWriteXml(toolName: string, args: Record<string, unknown>, xml: string): Promise<string> {
  const whole = Array.isArray(args.items) ? (args as { currency?: string; exchangeRate?: number }) : undefined;
  const numbered = await numberNewVoucher(toolName, args, await inCurrency(xml, whole));
  if (toolName === "delete_voucher") await warnOfRenumbering(String(args.voucherType), compactDay(String(args.date)));
  const ready = markOptional(await keepUnmentioned(toolName, args, numbered), args.optional);
  await precheckWrite(ready, await booksStartDate(), await yearStartDate());
  return targetById(ready, args.voucherNumber);
}

// Puts back what an edit didn't mention, from the voucher/master as it is now.
async function keepUnmentioned(toolName: string, args: Record<string, unknown>, xml: string): Promise<string> {
  const a = args as any;
  if (toolName === "create_ledger" && a.oldName && xml.includes("<LEDMAILINGDETAILS.LIST>")) {
    return keepDatedVersions(xml, await fetchMasterXml("Ledger", a.oldName), "LEDMAILINGDETAILS.LIST", !!a.addressApplicableFrom);
  }
  if (toolName === "update_stock_item" && xml.includes("<GSTDETAILS.LIST>")) {
    const now = await fetchMasterXml("Stock Item", a.name);
    // A new rate that says nothing about cess keeps the cess the item has.
    const details = childNodes(now).filter((n) => n.tag === "GSTDETAILS.LIST").sort((p, q) => childText(p.inner, "APPLICABLEFROM").localeCompare(childText(q.inner, "APPLICABLEFROM"))).pop();
    const cess = a.gstRate !== undefined && a.gstCess === undefined && details
      ? childNodes(details.inner).filter((n) => n.tag === "STATEWISEDETAILS.LIST").flatMap((n) => childNodes(n.inner)).filter((n) => /Cess/.test(childText(n.inner, "GSTRATEDUTYHEAD")) && Number(childText(n.inner, "GSTRATE")) > 0).map((n) => n.full).join("")
      : "";
    return keepDatedVersions(cess ? xml.replace("</STATEWISEDETAILS.LIST>", () => `${cess}</STATEWISEDETAILS.LIST>`) : xml, now, "GSTDETAILS.LIST", !!a.gstDetailsApplicableFrom);
  }
  if (toolName === "set_bill_of_materials") {
    return keepNamedLists(xml, await fetchMasterXml("Stock Item", a.stockItem), "MULTICOMPONENTLIST.LIST", "COMPONENTLISTNAME");
  }
  if (toolName === "create_voucher_type" && a.oldName) {
    return keepNamedLists(xml, await fetchMasterXml("Voucher Type", a.oldName), "VOUCHERNUMBERSERIES.LIST", "NAME");
  }
  if (!toolName.startsWith("update_")) return xml;
  const type = /<VOUCHER [^>]*VCHTYPE="([^"]*)"/.exec(xml)?.[1];
  if (!type) return xml;
  if (!/(LEDGERENTRIES|INVENTORYENTRIES(IN|OUT)?)\.LIST>/.test(xml)) {
    const lines = linesToKeep(await fetchVoucherXml(unescapeXml(type), String(a.voucherNumber), a.date));
    return lines ? xml.replace(/<\/VOUCHER>/, () => `${lines}</VOUCHER>`) : xml;
  }
  const cleared = new Set<string>();
  const note = (name: unknown, key: string, value: unknown) => {
    if (name && (value === "" || (Array.isArray(value) && value.length === 0))) cleared.add(`${String(name).toLowerCase()}|${key}`);
  };
  for (const e of a.entries ?? []) {
    note(e.ledgerName, "costCentre", e.costCentre);
    note(e.ledgerName, "billName", e.billName);
    note(e.ledgerName, "description", e.description);
    if (e.billType === "On Account" && !e.billName) note(e.ledgerName, "billName", "");
  }
  for (const side of ["debit", "credit"]) {
    note(a[`${side}Ledger`], "costCentre", a[`${side}CostCentre`]);
    note(a[`${side}Ledger`], "description", a[`${side}Description`]);
    note(a[`${side}Ledger`], "billName", a[`${side}BillType`] === "On Account" ? a[`${side}BillName`] ?? "" : a[`${side}BillName`]);
  }
  note(a.partyLedger, "billName", a.billType === "On Account" ? a.billName ?? "" : a.billName);
  for (const i of a.items ?? []) note(i.stockItem, "description", i.description);
  const typed = [
    ...(a.entries ?? []).filter((e: any) => e.billType).map((e: any) => e.ledgerName),
    a.debitBillType && a.debitLedger, a.creditBillType && a.creditLedger, a.billType && a.partyLedger,
  ];
  const schema = JSON.stringify(tools.find((t) => t.name === toolName)?.inputSchema ?? {});
  const existing = await fetchVoucherXml(unescapeXml(type), String(a.voucherNumber), a.date);
  // "Tax Filing Fees" is income, not a tax.
  const taxNamed = a.vatLedger !== undefined || (a.items ?? []).some((i: any) => i?.vatLedger)
    ? [...new Set(childNodes(existing).filter((n) => /LEDGERENTRIES\.LIST$/.test(n.tag)).map((n) => childText(n.inner, "LEDGERNAME")).filter(looksLikeTax))]
    : [];
  const notTax = taxNamed.length ? await listObjects("Ledger", "Name", `$IsRevenue AND (${taxNamed.map(nameIs).join(" OR ")})`) : [];
  const kept = keepVoucherDetails(xml, existing, {
    notTax: new Set(notTax.map((l) => l.name.toLowerCase())),
    cleared,
    canSetDiscount: schema.includes('"discountPercent"'),
    items: Object.values(args).filter(Array.isArray).flat().filter((i) => i?.stockItem),
    billTypeGiven: new Set(typed.filter(Boolean).map((l) => String(l).toLowerCase())),
    taxRemoved: a.vatLedger === "",
    isItemTool: toolName !== "update_voucher",
  });
  const was = childText(existing, "PARTYLEDGERNAME");
  const now = childText(/<VOUCHER [^>]*>([^]*)<\/VOUCHER>/.exec(xml)?.[1] ?? "", "PARTYLEDGERNAME");
  if (!was || !now || was.toLowerCase() === now.toLowerCase()) return kept;
  addNote(`The party was changed from '${was}' to '${now}', so its name, address and tax number now come from the new ledger. Check the place of supply too.`);
  const party = await resolvePartyDetails("Accounting Invoice", now);
  return newPartyHeader(kept, existing, party!, /purchase|debit_note|receipt_note|rejections_out|work_out/.test(toolName));
}

function prunePendingWrites(): void {
  const now = Date.now();
  for (const [id, entry] of pendingWrites) {
    if (entry.expiresAt < now) pendingWrites.delete(id);
  }
}

// Ranks how well a rough/partial name matches a real ledger name — for
// get_ledgers' optional query param, so "ACME" or "acme tech" finds "ACME
// Technology" without needing the exact spelling. Higher is a better match;
// 0 means no match at all. Dependency-free by design, matching this
// project's other small self-contained helpers.
function fuzzyScore(query: string, candidate: unknown): number {
  // Confirmed live: a purely-numeric ledger name (e.g. a phone number used
  // as the ledger name) comes back from Tally's XML gateway as a JS number,
  // not a string, since fast-xml-parser coerces all-digit text content —
  // String() here, not a string-typed parameter, so a real ledger with a
  // number for a name doesn't crash the search instead of just not matching.
  const q = query.trim().toLowerCase();
  const c = String(candidate).trim().toLowerCase();
  if (!q || !c) return 0;
  if (c === q) return 100;
  if (c.startsWith(q)) return 90;
  if (c.includes(q)) return 75;
  const qTokens = q.split(/\s+/).filter(Boolean);
  if (qTokens.length > 1 && qTokens.every((t) => c.includes(t))) return 65;
  // Subsequence match: every character of the query appears in candidate, in
  // order (not necessarily adjacent) — catches abbreviations/typos loose
  // substring matching misses, e.g. "acmetech" against "ACME Technology".
  let qi = 0;
  for (let ci = 0; ci < c.length && qi < q.length; ci++) {
    if (c[ci] === q[qi]) qi++;
  }
  if (qi === q.length) {
    return Math.max(30, Math.round(55 * (q.length / c.length)));
  }
  return 0;
}

function describeWrite(toolName: string, args: Record<string, unknown>): string {
  const a = args as Record<string, any>;
  const bits: string[] = [toolName];
  if (typeof a.name === "string") bits.push(`'${a.name}'`);
  if (typeof a.voucherType === "string") bits.push(a.voucherType);
  if (typeof a.voucherNumber === "string") bits.push(`#${a.voucherNumber}`);
  if (typeof a.date === "string") bits.push(`dated ${a.date}`);
  if (typeof a.partyLedger === "string") bits.push(`for ${a.partyLedger}`);
  return bits.join(" ");
}

async function createCurrencyXml(args: Record<string, unknown>): Promise<string> {
  const a = args as { code?: string; name?: string; symbol?: string; decimalPlaces?: number; decimalName?: string; symbolAfterAmount?: boolean };
  const world = a.code ? worldCurrency(a.code) : undefined;
  if (a.code && !world) throw new Error(`Nothing was saved: '${a.code}' isn't a three-letter currency code. Give name and symbol instead.`);
  const name = a.name?.trim() || world?.name;
  const symbol = a.symbol?.trim() || world?.symbol;
  const decimalPlaces = a.decimalPlaces ?? world?.decimals ?? 2;
  if (!name || !symbol) throw new Error("Nothing was saved: give a currency code, or both name and symbol.");
  if (!Number.isInteger(decimalPlaces) || decimalPlaces < 0 || decimalPlaces > 4) throw new Error("Nothing was saved: decimalPlaces must be 0 to 4.");
  if (/[\d@=/<>"-]/.test(symbol)) throw new Error("Nothing was saved: a currency symbol can't contain digits or any of @ = / - < > \".");
  const { all } = await companyCurrencies();
  const there = all.find((c) => [c.symbol, c.name].some((x) => x.toLowerCase() === symbol.toLowerCase() || x.toLowerCase() === name.toLowerCase()));
  if (there) throw new Error(`Nothing was saved: ${label(there)} is already set up in this company.${there.symbol === symbol && there.name.toLowerCase() !== name.toLowerCase() ? " For a different currency with the same symbol, pass another symbol, e.g. its code." : ""}`);
  return render("create-currency.xml.njk", { name, symbol, decimalPlaces, decimalName: a.decimalName, symbolAfterAmount: a.symbolAfterAmount });
}

async function buildWriteXml(toolName: string, args: Record<string, unknown>): Promise<string> {
  const a = args as any;
  switch (toolName) {
    case "create_ledger": {
      const {
        name: ledgerName, oldName, parent, openingBalance, maintainBillWise, costCentresApplicable, trn, email, website, phone,
        mobile, contactPerson, gstin, pan, gstRegistrationType, gstTypeOfSupply, vatDealerType, billCreditPeriod,
        creditLimit, address, state, country, pincode, mailingName, addressApplicableFrom, extraFields,
      } = a;
      return createLedgerXml({
        name: ledgerName, parent, openingBalance, oldName, maintainBillWise, costCentresApplicable, trn, email,
        website, phone, mobile, contactPerson, gstin, pan, gstRegistrationType, gstTypeOfSupply, vatDealerType,
        billCreditPeriod, creditLimit, address, state, country, pincode, mailingName, addressApplicableFrom, extraFields,
      });
    }
    case "delete_master":
      return deleteMasterXml(String(a.collection).toUpperCase(), a.names);
    case "create_voucher":
      return createVoucherXml({ ...(await applyVoucherCostCentre(a)), partyDetails: await resolvePartyDetails(a.mode, a.partyLedger) });
    case "create_sales_invoice":
      return createSalesInvoiceXml(a);
    case "update_sales_invoice":
      await findVoucherId(a.voucherType ?? "Sales", a.voucherNumber, a.date);
      return updateSalesInvoiceXml(a);
    case "create_purchase_invoice":
      return createPurchaseInvoiceXml(a);
    case "update_purchase_invoice":
      await findVoucherId(a.voucherType ?? "Purchase", a.voucherNumber, a.date);
      return updatePurchaseInvoiceXml(a);
    case "create_credit_note":
      return createCreditNoteXml(a);
    case "update_credit_note":
      await findVoucherId(a.voucherType ?? "Credit Note", a.voucherNumber, a.date);
      return updateCreditNoteXml(a);
    case "create_debit_note":
      return createDebitNoteXml(a);
    case "update_debit_note":
      await findVoucherId(a.voucherType ?? "Debit Note", a.voucherNumber, a.date);
      return updateDebitNoteXml(a);
    case "create_delivery_note":
      return createDeliveryNoteXml(a);
    case "update_delivery_note":
      await findVoucherId("Delivery Note", a.voucherNumber, a.date);
      return updateDeliveryNoteXml(a);
    case "create_receipt_note":
      return createReceiptNoteXml(a);
    case "update_receipt_note":
      await findVoucherId("Receipt Note", a.voucherNumber, a.date);
      return updateReceiptNoteXml(a);
    case "create_sales_order":
      return createSalesOrderXml(a);
    case "update_sales_order":
      await findVoucherId("Sales Order", a.voucherNumber, a.date);
      return updateSalesOrderXml(a);
    case "create_purchase_order":
      return createPurchaseOrderXml(a);
    case "update_purchase_order":
      await findVoucherId("Purchase Order", a.voucherNumber, a.date);
      return updatePurchaseOrderXml(a);
    case "create_job_work_in_order":
      return createJobWorkInOrderXml(a);
    case "update_job_work_in_order":
      await findVoucherId("Job Work In Order", a.voucherNumber, a.date);
      return updateJobWorkInOrderXml(a);
    case "create_job_work_out_order":
      return createJobWorkOutOrderXml(a);
    case "update_job_work_out_order":
      await findVoucherId("Job Work Out Order", a.voucherNumber, a.date);
      return updateJobWorkOutOrderXml(a);
    case "create_sales_quotation":
      return createSalesQuotationXml(a);
    case "update_sales_quotation":
      await findVoucherId("Sales Quotation", a.voucherNumber, a.date);
      return updateSalesQuotationXml(a);
    case "create_stock_journal":
      return createStockJournalXml(a);
    case "update_stock_journal":
      await findVoucherId(a.voucherType ?? "Stock Journal", a.voucherNumber, a.date);
      return updateStockJournalXml(a);
    case "create_material_in":
      return createMaterialInXml(a);
    case "update_material_in":
      await findVoucherId("Material In", a.voucherNumber, a.date);
      return updateMaterialInXml(a);
    case "create_material_out":
      return createMaterialOutXml(a);
    case "update_material_out":
      await findVoucherId("Material Out", a.voucherNumber, a.date);
      return updateMaterialOutXml(a);
    case "create_rejections_in":
      return createRejectionsInXml(a);
    case "update_rejections_in":
      await findVoucherId("Rejections In", a.voucherNumber, a.date);
      return updateRejectionsInXml(a);
    case "create_rejections_out":
      return createRejectionsOutXml(a);
    case "update_rejections_out":
      await findVoucherId("Rejections Out", a.voucherNumber, a.date);
      return updateRejectionsOutXml(a);
    case "create_physical_stock":
      return createPhysicalStockXml(a);
    case "update_physical_stock":
      await findVoucherId("Physical Stock", a.voucherNumber, a.date);
      return updatePhysicalStockXml(a);
    case "create_group":
      return createGroupXml(a.name, a.parent, a.oldName);
    case "create_stock_group":
      return createStockGroupXml(a.name, a.parent);
    case "create_unit":
      return createUnitXml(a);
    case "create_currency":
      return createCurrencyXml(a);
    case "create_godown":
      return createGodownXml(a.name, a.parent);
    case "create_cost_category":
      return createCostCategoryXml(a);
    case "create_cost_centre":
      return createCostCentreXml(a);
    case "create_voucher_type":
      return createVoucherTypeXml(a);
    case "create_stock_item":
      return createStockItemXml({
        name: a.name, group: a.group, unit: a.unit, openingBalance: a.openingBalance ?? 0,
        openingRate: a.openingRate ?? 0, description: a.description, partNumber: a.partNumber,
        costingMethod: a.costingMethod, hsnCode: a.hsnCode, taxability: a.taxability, gstRate: a.gstRate, gstCess: a.gstCess,
        gstDetailsApplicableFrom: a.gstDetailsApplicableFrom, gstTypeOfSupply: a.gstTypeOfSupply,
        isReverseChargeApplicable: a.isReverseChargeApplicable, gstIneligibleItc: a.gstIneligibleItc,
        rateOfVat: a.rateOfVat, ignoreNegativeStock: a.ignoreNegativeStock, extraFields: a.extraFields,
      });
    case "update_stock_item":
      return updateStockItemXml(a);
    case "delete_stock_item":
      return deleteStockItemXml(a.name);
    case "set_bill_of_materials":
      return setBillOfMaterialsXml(a);
    case "update_voucher":
      await findVoucherId(a.voucherType, a.voucherNumber, a.date);
      return updateVoucherXml(await prepareVoucherUpdate(a));
    case "delete_voucher":
      await findVoucherId(a.voucherType, a.voucherNumber, a.date);
      return deleteVoucherXml(a.voucherType, a.voucherNumber, a.date);
    default:
      throw new Error(
        `'${toolName}' isn't a previewable write tool. preview_write only accepts create_*/update_*/delete_* ` +
          `tools and set_bill_of_materials — read tools, context-switching, SQL sync, and audit tools have ` +
          `nothing to preview.`
      );
  }
}

// The company's name exactly as Tally has it. Tally silently answers from the
// active company when asked for one that isn't open (seen live), so a name is
// never used without this check.
async function openCompany(name: string): Promise<string> {
  const wanted = name.trim();
  const pick = (names: string[]) => names.find((n) => n === wanted) ?? names.find((n) => n.toLowerCase() === wanted.toLowerCase());
  let open: string[] = [];
  const asked = tallyAddress();
  try {
    const rows = extractRecords(await tallyRequest(buildCollectionXml("Company", [{ name: "NAME" }]))) as { NAME: unknown }[];
    open = rows.map((r) => String(r.NAME));
    const here = pick(open);
    // It may have been in another window before: this one has it now.
    if (here && tallyAddress() === asked) seenAt(here, asked);
    else open = [];
  } catch (err) {
    if (!(err instanceof TallyConnectionError)) throw err;
    open = (await locateTally()).flatMap((f) => f.companies);
    if (open.length === 0) throw err;
  }
  // It may be open in another Tally window, on another port.
  if (!pick(open)) open = [...new Set([...open, ...(await locateTally()).flatMap((f) => f.companies)])];
  const match = pick(open);
  if (!match) {
    throw new Error(
      `Nothing was done: company '${wanted}' isn't open in Tally. Open now: ${open.map((n) => `'${n}'`).join(", ") || "none"}. ` +
        `Open it in Tally, or pick one of these with set_company.`
    );
  }
  return match;
}

// Settles which company a call is for before it starts, and keeps it there to
// the end even if someone switches company on Tally's screen meanwhile.
export async function handleTool(name: string, given: Record<string, unknown>): Promise<string> {
  const schemaOf = (toolName: unknown) => tools.find((t) => t.name === toolName)?.inputSchema;
  if (name === "confirm_write" && typeof given.company === "string") {
    const { company, ...rest } = given;
    const meant = pendingWrites.get(String(given.previewId))?.company;
    if (meant && meant.toLowerCase() !== company.trim().toLowerCase()) throw new Error(`Nothing was posted: this preview was made for '${meant}', not '${company}'.`);
    given = rest;
  }
  const own = schemaOf(name);
  const input = own ? validateArgs(name, own, given) : given;
  if (name === "preview_write" && schemaOf(input.toolName)) {
    input.args = validateArgs(String(input.toolName), schemaOf(input.toolName), (input.args ?? {}) as Record<string, unknown>);
  }
  if (["set_company", "set_period", "get_audit_log"].includes(name)) return runTool(name, input);
  const { company: asked, ...args } = input;
  const inner = args.args as Record<string, unknown> | undefined;
  if (name === "preview_write" && inner && typeof inner === "object") {
    const { company: innerCompany, ...rest } = inner;
    return handleFor(name, { ...args, args: rest }, asked ?? innerCompany);
  }
  if (name === "confirm_write") {
    prunePendingWrites();
    return handleFor(name, args, pendingWrites.get(String(args.previewId))?.company);
  }
  return handleFor(name, args, asked);
}

// Reports that hold money come with a line saying which currency it is.
const MONEY_REPORTS = /^(get_(ledgers|vouchers|ledger_vouchers|profit_and_loss|balance_sheet|trial_balance|stock_summary|bills_receivable|bills_payable|bill_ageing|cash_flow|funds_flow|ratio_analysis|sales_register|purchase_register|journal_register|payment_register|receipts_and_payments|vat_liability_summary|gst_liability_summary|uae_vat_return|bank_reconciliation)|check_books|query_sql|search_vouchers|match_bank_statement|get_statement_of_account|get_profit_breakdown|get_gst_return)$/;

export async function reportWithCurrency(name: string, args: Record<string, unknown>): Promise<{ text: string; note?: string }> {
  if (!MONEY_REPORTS.test(name)) return { text: await handleTool(name, args) };
  let note: string | undefined;
  try {
    const wanted = typeof args.company === "string" && args.company.trim() ? args.company : sessionCompany();
    note = await runForCompany(wanted ? await openCompany(wanted) : await companyOnScreen(name), undefined, currencyNote);
  } catch {
    // The report itself says what is wrong, if anything is.
  }
  return { text: await handleTool(name, args), note };
}

const WRITES = /^(match_|create_|update_|delete_|cancel_|edit_|undo_|settle_|assign_|confirm_write|set_(bank|cost|bill))/;

// No company was named: the one active in Tally. If Tally isn't where the settings
// say, it is looked for, but a posting then has to say which company it is for.
async function companyOnScreen(tool: string): Promise<string> {
  try {
    if (!(hasMoved() && WRITES.test(tool))) {
      const asked = tallyAddress();
      const name = await currentCompany();
      if (tallyAddress() === asked) seenAt(name, asked);
      return name;
    }
    throw new TallyConnectionError("Tally isn't at the address in the settings.");
  } catch (err) {
    if (!(err instanceof TallyConnectionError)) throw err;
    const found = await locateTally();
    const all = found.flatMap((f) => f.companies);
    if (all.length === 0) throw err;
    if (all.length === 1 && !WRITES.test(tool)) return all[0];
    const where = found.map((f) => `${f.companies.map((c) => `'${c}'`).join(", ")} on port ${new URL(f.url).port}`).join("; ");
    throw new Error(
      `Nothing was done: Tally isn't at ${TALLY_URL}, but it was found with ${where}. Ask the user which company is meant and pass it as 'company'. ` +
        "To make this permanent, change the Tally address in the extension's settings."
    );
  }
}

// One change at a time, from its checks to its saving. Two together would both
// find the same number free, or both find that the voucher isn't there yet.
let lastChange: Promise<unknown> = Promise.resolve();
function handleFor(name: string, args: Record<string, unknown>, asked: unknown): Promise<string> {
  if (!WRITES.test(name) && name !== "preview_write") return handleNow(name, args, asked);
  if (isShared() && !(typeof asked === "string" && asked.trim())) {
    if (name === "confirm_write") return handleNow(name, args, asked);
    throw new Error("Nothing was done: this server can be used by several people, so say which company this is for in 'company'.");
  }
  const mine = lastChange.then(() => handleNow(name, args, asked));
  lastChange = mine.catch(() => undefined);
  return mine;
}

async function handleNow(name: string, args: Record<string, unknown>, asked: unknown): Promise<string> {
  const wanted = typeof asked === "string" && asked.trim() ? asked : sessionCompany();
  try {
    const company = wanted ? await openCompany(wanted) : await companyOnScreen(name);
    const period = await defaultPeriod(company);
    setActiveCompany(company);
    const { guid, ...rest } = args;
    const exact = guid ?? pendingWrites.get(String(args.previewId))?.guid ?? (args.args as { guid?: unknown } | undefined)?.guid;
    return await runForCompany(company, period, () => runChecked(name, rest), exact ? String(exact) : undefined, addressOf(company));
  } catch (err) {
    // The health check is there to explain exactly this kind of failure.
    if (name === "get_health_check") return runTool(name, args);
    throw err;
  }
}

// An edit is compared with what the voucher held before it. Anything gone that
// the edit didn't ask for is named, so it can be put back while it is known.
async function runChecked(name: string, args: Record<string, unknown>): Promise<string> {
  const pending = name === "confirm_write" ? pendingWrites.get(String(args.previewId)) : undefined;
  const a = (pending?.args ?? args) as any;
  const tool = pending?.toolName ?? name;
  if (!/^update_/.test(tool) || !a.voucherNumber || !a.date) return runTool(name, args);
  const type = String(a.voucherType ?? (UPDATES_TYPE[tool] || ""));
  if (!type) return runTool(name, args);
  const read = () => fetchVoucherXml(type, String(a.voucherNumber), a.date).then((x) => ({ details: voucherDetails(x), figures: voucherFigures(x) }), () => null);
  const before = await read();
  const text = await runTool(name, args);
  if (!before || /^Failed/.test(text)) return text;
  const after = await read();
  if (!after) return text;
  const left = [...after.details];
  // What the edit itself was asked to change isn't a loss.
  const asked = Object.entries({
    narration: a.narration, reference: a.reference, "reference date": a.referenceDate, "buyer name": a.buyerName,
    "buyer TRN": a.buyerTrn, "place of supply": a.placeOfSupplyEmirate, "cost centre box": a.voucherCostCentre,
  }).filter(([, value]) => value !== undefined).map(([what]) => `${what}: `);
  const gone = before.details.filter((d) => !asked.some((what) => d.startsWith(what))).filter((d) => {
    const at = left.indexOf(d);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  // Two identical lines are two: one of them may be the one that changed.
  const only = (x: string[], y: string[]) => {
    const rest = [...y];
    return x.filter((f) => !rest.includes(f) || !rest.splice(rest.indexOf(f), 1));
  };
  const [out, came] = [only(before.figures, after.figures), only(after.figures, before.figures)];
  const figures = out.length + came.length > 0 ? `\nLines that changed: ${out.join("; ") || "none"}. Now: ${came.join("; ") || "removed"}.` : "";
  if (gone.length === 0 && figures) return `${text}${figures}\nChecked: its other details are still there. Confirm with the user that these line changes are what they asked for.`;
  if (gone.length === 0) return `${text}\nChecked: every detail the voucher had before this edit is still there${asked.length ? ", apart from what was changed" : ""}.`;
  return (
    `${text}${figures}\nCHECK THIS WITH THE USER — on the voucher before this edit, not there now: ${gone.join("; ")}.` +
    (left.length ? ` New: ${left.join("; ")}.` : "")
  );
}

const UPDATES_TYPE: Record<string, string> = {
  update_sales_invoice: "Sales",
  update_purchase_invoice: "Purchase",
  update_credit_note: "Credit Note",
  update_debit_note: "Debit Note",
  update_delivery_note: "Delivery Note",
  update_receipt_note: "Receipt Note",
  update_sales_order: "Sales Order",
  update_purchase_order: "Purchase Order",
  update_job_work_in_order: "Job Work In Order",
  update_job_work_out_order: "Job Work Out Order",
  update_sales_quotation: "Sales Quotation",
  update_stock_journal: "Stock Journal",
  update_material_in: "Material In",
  update_material_out: "Material Out",
  update_rejections_in: "Rejections In",
  update_rejections_out: "Rejections Out",
  update_physical_stock: "Physical Stock",
};

async function defaultPeriod(company: string) {
  const rows = extractRecords(
    await tallyRequest(
      buildCollectionXml(
        "Company",
        [{ name: "STARTINGFROM", datatype: "date" }, { name: "LASTVOUCHERDATE", datatype: "date" }],
        [{ name: "Wanted", expression: nameIs(company) }]
      )
    )
  ) as { STARTINGFROM?: unknown; LASTVOUCHERDATE?: unknown }[];
  const compact = (v: unknown) => String(v ?? "").replace(/-/g, "");
  return financialYear(compact(rows[0]?.STARTINGFROM), compact(rows[0]?.LASTVOUCHERDATE));
}

async function runTool(
  name: string,
  args: Record<string, unknown>
): Promise<string> {
  const tool = tools.find((t) => t.name === name);
  if (tool) args = normalizeDateArgs(tool.inputSchema as Parameters<typeof normalizeDateArgs>[0], args);
  // preview_write carries another tool's arguments inside `args` — fix those against that tool's own schema.
  if (name === "preview_write" && args.args && typeof args.toolName === "string") {
    const inner = tools.find((t) => t.name === args.toolName);
    if (inner) {
      args = {
        ...args,
        args: normalizeDateArgs(inner.inputSchema as Parameters<typeof normalizeDateArgs>[0], args.args),
      };
    }
  }
  if (/^(create|update|delete)_/.test(name)) await guardWrite(name, args);
  switch (name) {
    case "get_ledgers": {
      const { query } = args as { query?: string };
      const xml = buildCollectionXml("Ledger", [
        { name: "NAME" },
        {
          name: "PARENT",
          expression: 'if $$IsEqual:$Parent:$$SysName:Primary then "Reserves & Surplus" else $Parent',
        },
        { name: "CLOSINGBALANCE", datatype: "amount" },
        { name: "FOREIGNBALANCE", expression: "$ClosingBalance", datatype: "foreign" },
        { name: "VATTINNUMBER" },
        { name: "STATE", expression: "$LedStateName" },
        { name: "COUNTRY", expression: "$CountryName" },
        { name: "GSTIN", expression: 'if $$IsEmpty:$PartyGSTIN then "" else $PartyGSTIN' },
        { name: "PAN", expression: "$IncomeTaxNumber" },
        { name: "GSTREGISTRATIONTYPE", expression: 'if $$IsEmpty:$GSTRegistrationType then "" else $GSTRegistrationType' },
        { name: "GSTTYPEOFSUPPLY", expression: 'if $$IsEmpty:$GSTTypeOfSupply then "" else $GSTTypeOfSupply' },
        { name: "VATDEALERTYPE", expression: 'if $$IsEmpty:$VATDealerType then "" else $VATDealerType' },
        { name: "CONTACTPERSON", expression: 'if $$IsEmpty:$LedgerContact then "" else $LedgerContact' },
        { name: "COSTCENTRESAPPLICABLE", expression: 'if $IsCostCentresOn then "Yes" else "No"' },
      ]);
      const result = await tallyRequest(xml);
      if (!query) return asText({ rows: extractRecords(result) });
      // NAME is typed loosely (not just string) because a purely-numeric ledger
      // name comes back from Tally as a JS number after XML parsing — confirmed
      // live (see fuzzyScore).
      const rows = extractRecords(result) as { NAME: string | number; PARENT: string; CLOSINGBALANCE: number; VATTINNUMBER?: string }[];
      const ranked = rows
        .map((row) => ({ row, score: fuzzyScore(query, row.NAME) }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 20)
        .map((r) => r.row);
      return asText({ rows: ranked });
    }

    case "get_stock_items": {
      const xml = buildCollectionXml("Stock Item", [
        { name: "NAME" },
        { name: "PARENT" },
        { name: "CLOSINGBALANCE", datatype: "quantity" },
        { name: "DESCRIPTION", expression: 'if $$IsEmpty:$Description then "" else $Description' },
        { name: "PARTNUMBER", expression: 'if $$IsEmpty:$PartNo then "" else $PartNo' },
        { name: "COSTINGMETHOD", expression: 'if $$IsEmpty:$CostingMethod then "" else $CostingMethod' },
        { name: "GSTTYPEOFSUPPLY", expression: 'if $$IsEmpty:$GSTTypeOfSupply then "" else $GSTTypeOfSupply' },
        // Read-only: Tally computes this from the item's own GST configuration
        // rather than accepting it as a direct write (confirmed live — writing
        // it via create/update_stock_item has no effect), so it's exposed here
        // for visibility only, never as a settable field.
        { name: "GSTAPPLICABLE", expression: 'if $$IsEmpty:$GSTApplicable then "" else $GSTApplicable' },
      ]);
      const [rows, gstDetails] = await Promise.all([
        tallyRequest(xml).then((r) => extractRecords(r) as Record<string, unknown>[]),
        fetchStockItemGstDetails(),
      ]);
      const merged = rows.map((row) => ({ ...row, GSTDETAILS: gstDetails.get(String(row.NAME)) ?? null }));
      return asText({ rows: merged });
    }

    case "get_vouchers": {
      // Was built on Tally's canned "Day Book" REPORTNAME — confirmed live
      // that it silently ignores SVFROMDATE/SVTODATE entirely, always
      // returning the same fixed set regardless of the requested range (even
      // a date a year before the company's books start returned the same
      // count as the full financial year). Rebuilt on the same style of
      // Voucher collection query sync_vouchers_to_sql already uses and
      // trusts, which does respect the date range (confirmed live) — same
      // field set (date, voucher_type, voucher_number, party_ledger,
      // amount, narration), a flat row list instead of Tally's raw nested
      // voucher XML dump. Order-class vouchers are included: this tool's job is
      // to show every voucher in the range.
      const { from, to, includeOptional } = args as { from: string; to: string; includeOptional?: boolean };
      const xml = voucherHeaders(toTallyActionDate(from), toTallyActionDate(to), !!includeOptional);
      const result = await tallyRequest(xml);
      const rows = extractRecords(result) as Record<string, unknown>[];
      return asText({ rows });
    }

    case "get_company_info": {
      // "Company" is a UI form in Tally's TDL, not an exportable report —
      // requesting it via REPORTNAME throws "Error in TDL. 'Form:Company'
      // No 'PARTS'!". The company object is fetched as a COLLECTION instead.
      // Filtered to the current company only — confirmed live that with more
      // than one Tally company open simultaneously, an unfiltered Company
      // collection query returns ALL open companies as an array, not just
      // the active one, which silently broke this tool's single-object shape.
      const xml = buildCollectionXml(
        "Company",
        [
          { name: "NAME" },
          { name: "ADDRESS", expression: 'if $$IsEmpty:$Address then "" else $$FullList:Address:$Address' },
          { name: "STATENAME" },
          { name: "COUNTRYNAME" },
          { name: "PINCODE" },
          { name: "PHONENUMBER" },
          { name: "EMAIL" },
          { name: "BOOKSFROM", datatype: "date" },
        ],
        [{ name: "OnlyCurrent", expression: "$$IsEqual:$Name:##SVCurrentCompany" }]
      );
      const company = extractRecords(await tallyRequest(xml))[0] as Record<string, unknown>;
      const { base, all } = await companyCurrencies();
      return asText({ ...company, CURRENCY: label(base), CURRENCIES: all.map((c) => ({ symbol: c.symbol, name: c.name, decimals: c.decimals })) });
    }

    case "get_profit_and_loss": {
      // TallyPrime does not expose a canned "Profit and Loss A/c" REPORTNAME
      // over the XML gateway (confirmed live: "Unknown Request, cannot be
      // processed") — the statement is built from the Ledger collection
      // (filtered to revenue/expense ledgers via $IsRevenue) plus the
      // Stock-in-Hand group's opening/closing value, mirroring how Tally's
      // own P&L UI report is composed internally.
      const { from, to } = args as { from: string; to: string };
      const dateRange = { fromDate: toTallyActionDate(from), toDate: toTallyActionDate(to) };

      const ledgerXml = buildCollectionXml(
        "Ledger",
        [
          { name: "NAME" },
          { name: "PARENT" },
          { name: "CLOSINGBALANCE", datatype: "amount" },
        ],
        [{ name: "PLGroup", expression: "$IsRevenue" }],
        dateRange
      );
      const ledgerRows = extractRecords(await tallyRequest(ledgerXml)) as {
        NAME: string;
        PARENT: string;
        CLOSINGBALANCE: number;
      }[];

      const stockXml = buildCollectionXml(
        "Group",
        [
          { name: "NAME" },
          { name: "OPENINGBALANCE", datatype: "amount" },
          { name: "CLOSINGBALANCE", datatype: "amount" },
        ],
        [{ name: "StockGroup", expression: '$$IsEqual:$Name:"Stock-in-Hand"' }],
        dateRange
      );
      const stockRows = extractRecords(await tallyRequest(stockXml)) as {
        NAME: string;
        OPENINGBALANCE: number;
        CLOSINGBALANCE: number;
      }[];

      const rows = ledgerRows.map((r) => ({
        ledgerName: r.NAME,
        groupName: r.PARENT,
        closingBalance: r.CLOSINGBALANCE,
      }));
      if (stockRows.length > 0) {
        rows.push(
          { ledgerName: "Opening Stock", groupName: "Stock-in-Hand", closingBalance: stockRows[0].OPENINGBALANCE },
          { ledgerName: "Closing Stock", groupName: "Stock-in-Hand", closingBalance: -stockRows[0].CLOSINGBALANCE }
        );
      }
      try {
        await cacheProfitAndLoss(rows, from, to);
      } catch {
        // Caching is a convenience layer for later SQL queries — never let it
        // block returning the actual P&L result.
      }
      const netProfit = Math.round(rows.reduce((sum, r) => sum + Number(r.closingBalance || 0), 0) * 10000) / 10000;
      return asText({
        rows: rows.filter((r) => r.closingBalance), netProfit,
        note: "Income is positive and expenses negative; closing stock counts as income and opening stock as an expense. A negative netProfit is a loss.",
      });
    }

    case "get_balance_sheet": {
      const { asOf } = args as { asOf: string };
      const sheet = balanceSheet(cleanTallyResult(await tallyRequest(reportXml("Balance Sheet", { SVFROMDATE: asOf, SVTODATE: asOf }))));
      // Kept for query_sql; never lets a caching problem hide the report.
      await cacheBalanceSheet(sheet.rows.map((r: { group: string; debit?: number; credit?: number }) => ({ groupName: r.group, amount: r.credit ?? -(r.debit ?? 0) })), asOf).catch(() => undefined);
      return asText(sheet);
    }

    case "get_trial_balance": {
      const { from, to } = args as { from: string; to: string };
      const balance = trialBalance(cleanTallyResult(await tallyRequest(reportXml("Trial Balance", { SVFROMDATE: from, SVTODATE: to }))));
      await cacheTrialBalance(balance.rows.map((r) => ({ name: r.group, debitAmount: r.debit, creditAmount: r.credit })), from, to).catch(() => undefined);
      return asText(balance);
    }

    case "get_groups": {
      const xml = buildCollectionXml("Group", [
        { name: "NAME" },
        { name: "PARENT", expression: 'if $$IsEqual:$Parent:$$SysName:Primary then "" else $Parent' },
      ]);
      return asText({ rows: extractRecords(await tallyRequest(xml)) });
    }

    case "get_voucher_types": {
      const xml = buildCollectionXml("Voucher Type", [{ name: "NAME" }, { name: "PARENT" }]);
      return asText({ rows: extractRecords(await tallyRequest(xml)) });
    }

    case "get_cost_centres": {
      const xml = buildCollectionXml("Cost Centre", [{ name: "NAME" }, { name: "PARENT" }]);
      return asText({ rows: extractRecords(await tallyRequest(xml)) });
    }

    case "get_stock_summary": {
      // Same issue as get_profit_and_loss: "Stock Summary" is not a valid
      // REPORTNAME over the gateway (confirmed live: "Unknown Request").
      // Built from the StockItem collection instead, following the same
      // as-of convention already used by get_balance_sheet/get_bills_payable
      // (SVFROMDATE == SVTODATE == the given date).
      const { asOf } = args as { asOf: string };
      // Opening is as at the start of that financial year.
      const { from: yearStart } = await booksPeriod(asOf);
      const dateRange = { fromDate: yearStart, toDate: compactDay(asOf) };
      const xml = buildCollectionXml(
        "Stock Item",
        [
          { name: "NAME" },
          { name: "PARENT", expression: 'if $$IsEqual:$Parent:$$SysName:Primary then "" else $Parent' },
          { name: "OPENINGBALANCE", datatype: "quantity" },
          { name: "CLOSINGBALANCE", datatype: "quantity" },
          { name: "OPENINGVALUE", datatype: "amount" },
          { name: "CLOSINGVALUE", datatype: "amount" },
        ],
        [],
        dateRange
      );
      const rows = extractRecords(await tallyRequest(xml)) as Record<string, unknown>[];
      try {
        await cacheStockSummary(rows, asOf);
      } catch {
        // Caching is a convenience layer for later SQL queries — never let it
        // block returning the actual Stock Summary result.
      }
      const inUse = rows.filter((r) => ["OPENINGBALANCE", "CLOSINGBALANCE", "OPENINGVALUE", "CLOSINGVALUE"].some((k) => Number(r[k])));
      const value = (k: string) => Math.round(rows.reduce((sum, r) => sum - Number(r[k] || 0), 0) * 10000) / 10000;
      return asText({
        yearStart: iso(yearStart), asOf: iso(compactDay(asOf)),
        rows: inUse.map((r) => ({ item: r.NAME, group: r.PARENT, openingQty: r.OPENINGBALANCE, closingQty: r.CLOSINGBALANCE, openingValue: -Number(r.OPENINGVALUE || 0) || 0, closingValue: -Number(r.CLOSINGVALUE || 0) || 0 })),
        totalOpeningValue: value("OPENINGVALUE"), totalClosingValue: value("CLOSINGVALUE"), itemsWithNoStockLeftOut: rows.length - inUse.length,
      });
    }

    case "get_bills_receivable": {
      const { asOf } = args as { asOf: string };
      const xml = reportXml("Bills Receivable", { SVFROMDATE: asOf, SVTODATE: asOf });
      return asText(bills(cleanTallyResult(await tallyRequest(xml)), "receivable"));
    }

    case "get_bills_payable": {
      const { asOf } = args as { asOf: string };
      const xml = reportXml("Bills Payable", { SVFROMDATE: asOf, SVTODATE: asOf });
      return asText(bills(cleanTallyResult(await tallyRequest(xml)), "payable"));
    }

    case "get_cash_flow": {
      const { from, to } = args as { from: string; to: string };
      const xml = reportXml("Cash Flow", { SVFROMDATE: from, SVTODATE: to });
      return asText(monthly(cleanTallyResult(await tallyRequest(xml)), "cash flow"));
    }

    case "get_funds_flow": {
      const { from, to } = args as { from: string; to: string };
      const xml = reportXml("Funds Flow", { SVFROMDATE: from, SVTODATE: to });
      return asText(monthly(cleanTallyResult(await tallyRequest(xml)), "funds flow"));
    }

    case "get_ratio_analysis": {
      const { from, to } = args as { from: string; to: string };
      const xml = reportXml("Ratio Analysis", { SVFROMDATE: from, SVTODATE: to });
      return asText(ratios(cleanTallyResult(await tallyRequest(xml))));
    }

    case "get_sales_register": {
      const { from, to } = args as { from: string; to: string };
      const xml = reportXml("Sales Register", { SVFROMDATE: from, SVTODATE: to });
      return asText(monthly(cleanTallyResult(await tallyRequest(xml)), "amounts"));
    }

    case "get_purchase_register": {
      const { from, to } = args as { from: string; to: string };
      const xml = reportXml("Purchase Register", { SVFROMDATE: from, SVTODATE: to });
      return asText(monthly(cleanTallyResult(await tallyRequest(xml)), "amounts"));
    }

    case "get_journal_register": {
      const { from, to } = args as { from: string; to: string };
      const xml = reportXml("Journal Register", { SVFROMDATE: from, SVTODATE: to });
      return asText(monthly(cleanTallyResult(await tallyRequest(xml)), "count"));
    }

    case "get_payment_register": {
      const { from, to } = args as { from: string; to: string };
      const xml = reportXml("Payment Register", { SVFROMDATE: from, SVTODATE: to });
      return asText(monthly(cleanTallyResult(await tallyRequest(xml)), "count"));
    }

    case "get_receipts_and_payments": {
      const { from, to } = args as { from: string; to: string };
      const xml = reportXml("Receipts and Payments", { SVFROMDATE: from, SVTODATE: to });
      return asText(receiptsAndPayments(cleanTallyResult(await tallyRequest(xml))));
    }

    case "get_reorder_status": {
      // Tally returns every stock item here, not just reorder-configured
      // ones — confirmed live on a 10,770-item company with zero reorder
      // levels set up: the raw response was a ~1.4MB dump of all-null rows.
      // Tally itself doesn't filter server-side, so this does it client-side
      // to only the rows that actually have a reorder level configured
      // (ROSORDLVL non-null) — that's the only subset this report can
      // usefully answer anything about.
      const { from, to } = args as { from: string; to: string };
      const xml = reportXml("Reorder Status", { SVFROMDATE: from, SVTODATE: to });
      const result = await tallyRequest(xml);
      const cleaned = cleanTallyResult(result) as any;
      const e = cleaned?.ENVELOPE;
      if (e && Array.isArray(e.ROSNAME) && Array.isArray(e.ROSORDLVL)) {
        const rows = e.ROSNAME.map((name: string, i: number) => ({
          stockItem: name,
          closingStock: e.ROSCLSTOCK?.[i] ?? null,
          onPurchaseOrder: e.ROSONPURCORDER?.[i] ?? null,
          onSaleOrder: e.ROSONSALEORDER?.[i] ?? null,
          reorderLevel: e.ROSORDLVL?.[i] ?? null,
          shortfall: e.ROSSHORTFALL?.[i] ?? null,
          minimumQty: e.ROSMINQTY?.[i] ?? null,
          requiredQty: e.ROSREQDQTY?.[i] ?? null,
        })).filter((r: any) => r.reorderLevel !== null);
        return JSON.stringify(
          {
            rows,
            note:
              rows.length === 0
                ? "No stock items have a reorder level configured in Tally for this company — this is a " +
                  "genuinely empty result, not an error. Set a reorder level on a stock item in Tally " +
                  "(Alter Stock Item → Reorder Level) for it to appear here."
                : undefined,
          },
          null,
          2
        );
      }
      return JSON.stringify(cleaned, null, 2);
    }

    case "get_vat_liability_summary": {
      // Input/Output can appear before or after the tax name (confirmed
      // live: "Input VAT 5%" and, on another real company, "VAT INPUT"
      // style naming) — match either ordering, not just a prefix.
      const namePatterns = [
        /\binput\b.*vat|vat.*\binput\b/i,
        /\boutput\b.*vat|vat.*\boutput\b/i,
        /vat\s*payable/i,
        /vat\s*receivable/i,
      ];
      const result = await buildTaxLiabilitySummary(args as { from: string; to: string }, "VAT", namePatterns);
      if (result.rows.length === 0) {
        return JSON.stringify(
          {
            rows: [],
            netTotal: null,
            note:
              "No ledgers found tagged Tally's own Type-of-duty/tax as VAT, and none matching Input/Output/" +
              "Payable/Receivable VAT naming. This likely means this company isn't VAT-registered in Tally, or " +
              "uses a genuinely unrecognizable naming convention — it does not mean the VAT liability is zero. " +
              "Check get_groups/get_ledgers for this company's actual tax ledger setup.",
          },
          null,
          2
        );
      }
      try {
        await cacheVatSummary(result.rows, result.from, result.to);
      } catch {
        // Caching is a convenience layer — never let it block returning the actual result.
      }
      return taxSummaryText(result);
    }

    case "get_gst_liability_summary": {
      // Same either-ordering reasoning as VAT — confirmed live on a real
      // company that uses "CGST INPUT"/"CGST OUTPUT" (suffix style) rather
      // than "Input CGST" (prefix style).
      const namePatterns = [
        /\binput\b.*[cis]gst|[cis]gst.*\binput\b/i,
        /\boutput\b.*[cis]gst|[cis]gst.*\boutput\b/i,
        /gst\s*payable/i,
        /gst\s*receivable/i,
        /gst\s*on\s*rcm/i,
      ];
      const result = await buildTaxLiabilitySummary(args as { from: string; to: string }, "GST", namePatterns);
      if (result.rows.length === 0) {
        return JSON.stringify(
          {
            rows: [],
            netTotal: null,
            note:
              "No ledgers found tagged Tally's own Type-of-duty/tax as GST, and none matching Input/Output " +
              "CGST/SGST/IGST or GST Payable/Receivable naming. This likely means this company isn't " +
              "GST-registered in Tally, or uses a genuinely unrecognizable naming convention — it does not mean " +
              "the GST liability is zero. Check get_groups/get_ledgers for this company's actual tax ledger " +
              "setup. Note: generic expense ledgers that merely mention GST in their name (e.g. a freight " +
              "ledger like 'Transport GST 18%', or 'GST Expenses'/'GST Ineligible' write-off ledgers) are " +
              "deliberately excluded — check those manually if this company has real GST activity elsewhere.",
          },
          null,
          2
        );
      }
      try {
        await cacheGstSummary(result.rows, result.from, result.to);
      } catch {
        // Caching is a convenience layer — never let it block returning the actual result.
      }
      return taxSummaryText(result);
    }

    case "get_ledger_vouchers": {
      const { ledgerName, from, to } = args as { ledgerName: string; from: string; to: string };
      const [start, end] = [toTallyActionDate(from), toTallyActionDate(to)];
      const opening = extractRecords(
        await tallyRequest(
          buildCollectionXml(
            "Ledger",
            [{ name: "NAME" }, { name: "OPENINGBALANCE", datatype: "amount" }],
            [{ name: "Wanted", expression: nameIs(ledgerName) }],
            { fromDate: start, toDate: end }
          )
        )
      ) as { NAME: unknown; OPENINGBALANCE: number }[];
      if (opening.length === 0) throw new Error(`Ledger '${ledgerName}' was not found in Tally — check the exact name with get_ledgers.`);
      const movements = extractRecords(await tallyRequest(ledgerMovements(String(opening[0].NAME), start, end)));
      const total = (movements as { AMOUNT: number }[]).reduce((sum, m) => sum + Number(m.AMOUNT), Number(opening[0].OPENINGBALANCE));
      return asText({
        ledger: String(opening[0].NAME), openingBalance: opening[0].OPENINGBALANCE, rows: movements, closingBalance: Math.round(total * 10000) / 10000,
        note: "Debit is negative, credit positive.",
      });
    }

    case "create_ledger": {
      const {
        name: ledgerName,
        oldName,
        parent,
        openingBalance,
        maintainBillWise,
        costCentresApplicable,
        trn,
        email,
        website,
        phone,
        mobile,
        contactPerson,
        gstin,
        pan,
        gstRegistrationType,
        gstTypeOfSupply,
        vatDealerType,
        billCreditPeriod,
        creditLimit,
        address,
        state,
        country,
        pincode,
        mailingName,
        addressApplicableFrom,
        extraFields,
      } = args as {
        name: string;
        oldName?: string;
        parent: string;
        openingBalance?: number;
        maintainBillWise?: boolean;
        costCentresApplicable?: boolean;
        trn?: string;
        email?: string;
        website?: string;
        phone?: string;
        mobile?: string;
        contactPerson?: string;
        gstin?: string;
        pan?: string;
        gstRegistrationType?: string;
        gstTypeOfSupply?: string;
        vatDealerType?: string;
        billCreditPeriod?: number;
        creditLimit?: number;
        address?: string[];
        state?: string;
        country?: string;
        pincode?: string;
        mailingName?: string;
        addressApplicableFrom?: string;
        extraFields?: Record<string, string>;
      };
      const xml = createLedgerXml({
        name: ledgerName,
        parent,
        openingBalance,
        oldName,
        maintainBillWise,
        costCentresApplicable,
        trn,
        email,
        website,
        phone,
        mobile,
        contactPerson,
        gstin,
        pan,
        gstRegistrationType,
        gstTypeOfSupply,
        vatDealerType,
        billCreditPeriod,
        creditLimit,
        address,
        state,
        country,
        pincode,
        mailingName,
        addressApplicableFrom,
        extraFields,
      });
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyLedgerWrite(ledgerName));
    }

    case "delete_master": {
      const { collection, names } = args as { collection: string; names: string[] };
      const xml = deleteMasterXml(collection.toUpperCase().replace(/\s+/g, ""), names);
      const result = await tallyRequest(xml);
      const collectionType = masterCollectionType(collection);
      const results = await Promise.all(names.map((n) => verifyAbsence(collectionType, n)));
      return checkImportResult(result, async () => results.map((r, i) => `${names[i]}: ${r}`).join("; "));
    }

    case "set_company": {
      const company = await openCompany(String((args as { companyName: string }).companyName));
      chooseCompany(company);
      await clearCache();
      setKnownCompany(company);
      return JSON.stringify("OK");
    }

    case "set_period": {
      const { from, to } = args as { from: string; to: string };
      const compact = (d: string) => d.split("-").reverse().join("");
      choosePeriod({ from: compact(from), to: compact(to) });
      return JSON.stringify("OK");
    }

    case "create_voucher": {
      const voucherArgs = args as {
        voucherType: string;
        date: string;
        voucherNumber?: string;
        reference?: string;
        referenceDate?: string;
        narration?: string;
        debitLedger?: string;
        creditLedger?: string;
        amount?: number;
        debitBillName?: string;
        debitBillType?: string;
        creditBillName?: string;
        creditBillType?: string;
        debitCostCentre?: string;
        creditCostCentre?: string;
        debitDescription?: string[];
        creditDescription?: string[];
        costCategory?: string;
        entries?: VoucherEntryInput[];
        buyerName?: string;
        buyerTrn?: string;
        buyerState?: string;
        buyerCountry?: string;
        placeOfSupplyEmirate?: string;
        placeOfSupplyCountry?: string;
        mode?: string;
        voucherCostCentre?: string;
        partyLedger?: string;
      };
      const xml = createVoucherXml({
        ...(await applyVoucherCostCentre(voucherArgs)),
        partyDetails: await resolvePartyDetails(voucherArgs.mode, voucherArgs.partyLedger),
      });
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () =>
        verifyVoucherWrite(voucherArgs.voucherType, voucherArgs.voucherNumber, voucherArgs.date)
      );
    }

    case "create_vouchers_batch": {
      const { vouchers, chunkSize } = args as { vouchers: VoucherBatchItem[]; chunkSize?: number };
      const size = Math.max(1, Math.min(chunkSize ?? 10, 50));

      // Validate/shape every voucher up front — one bad entry (e.g. a
      // double-entry imbalance from buildVoucherEntries, or a blank
      // narration) is excluded and reported, not allowed to take down XML
      // generation for its whole chunk.
      let valid: { item: VoucherBatchItem; entry: ReturnType<typeof buildVoucherBatchEntry> }[] = [];
      const invalid: { item: VoucherBatchItem; reason: string }[] = [];
      // Each Accounting Invoice party is looked up once, however many vouchers use it.
      const partyCache = new Map<string, Promise<PartyDetails | undefined>>();
      const costCentreCache: CostCentreFlagCache = new Map();
      const booksFrom = await booksStartDate();
      const yearStart = await yearStartDate();
      const batchNumbers = new Set<string>();
      const givenNumbers = new Map<string, Set<string>>();
      for (const v of vouchers) {
        if (v.voucherNumber) givenNumbers.set(v.voucherType, (givenNumbers.get(v.voucherType) ?? new Set()).add(String(v.voucherNumber)));
      }
      for (const item of vouchers) {
        try {
          await assertBillWise("create_voucher", item);
          const shaped = await applyVoucherCostCentre(item, costCentreCache);
          let partyDetails: PartyDetails | undefined;
          if (item.mode === "Accounting Invoice" && item.partyLedger) {
            if (!partyCache.has(item.partyLedger)) {
              partyCache.set(item.partyLedger, resolvePartyDetails(item.mode, item.partyLedger));
            }
            partyDetails = await partyCache.get(item.partyLedger)!;
          }
          const entry = buildVoucherBatchEntry({ ...shaped, partyDetails });
          if (!entry.voucherNumber) {
            const inner = /<VOUCHER [^>]*>([^]*?)<\/VOUCHER>/.exec(await createVouchersBatchXml([entry]))?.[1] ?? "";
            await assertNotRepeated(item.voucherType, entry.tallyDate, inner, item.allowRepeat);
            const taken = givenNumbers.get(item.voucherType) ?? new Set<string>();
            givenNumbers.set(item.voucherType, taken);
            entry.voucherNumber = await nextNumber(item.voucherType, entry.tallyDate, yearStart, taken);
          }
          await precheckWrite(await createVouchersBatchXml([entry]), booksFrom, yearStart);
          const key = `${item.voucherType}|${item.voucherNumber}`.toLowerCase();
          if (item.voucherNumber && batchNumbers.has(key)) {
            throw new Error(`Nothing was sent for this one: ${item.voucherType} number '${item.voucherNumber}' is given twice in this batch.`);
          }
          batchNumbers.add(key);
          valid.push({ item, entry });
        } catch (err) {
          invalid.push({ item, reason: err instanceof Error ? err.message : String(err) });
        }
      }

      // Bulk verification matches by (voucherType, narration) — see
      // verifyVouchersBatchBulk — so two vouchers sharing both can't be
      // told apart afterward. Pulled out here (across the whole batch, not
      // just within one chunk) rather than left to surface as a confusing
      // "not confirmed" for vouchers that may have posted just fine.
      const narrationKeyCounts = new Map<string, number>();
      for (const v of valid) {
        const key = `${v.item.voucherType}|${v.item.narration}`;
        narrationKeyCounts.set(key, (narrationKeyCounts.get(key) ?? 0) + 1);
      }
      const dupeKeys = new Set([...narrationKeyCounts.entries()].filter(([, count]) => count > 1).map(([key]) => key));
      if (dupeKeys.size > 0) {
        const stillValid: typeof valid = [];
        for (const v of valid) {
          const key = `${v.item.voucherType}|${v.item.narration}`;
          if (dupeKeys.has(key)) {
            invalid.push({
              item: v.item,
              reason: `narration "${v.item.narration}" is not unique for voucherType "${v.item.voucherType}" within this batch — bulk verification can't tell these apart afterward. Make each voucher's narration distinguishable (e.g. embed a row/reference id).`,
            });
          } else {
            stillValid.push(v);
          }
        }
        valid = stillValid;
      }

      const chunks: (typeof valid)[] = [];
      for (let i = 0; i < valid.length; i += size) chunks.push(valid.slice(i, i + size));

      const confirmed = new Map<string, string>();
      const before = new Set(valid.length ? (await headersBetween(...datesOf(valid.map((v) => v.item)))).map((r) => String(r.GUID)) : []);
      const ignored: { narration?: string; notSaved: string }[] = [];
      const chunkReports: { chunkIndex: number; requested: number; postError: string | null; confirmedCount: number; checkError?: string }[] = [];
      const unsure = new Set<unknown>();
      let stopped = -1;

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        let postError: string | null = null;
        try {
          const xml = await createVouchersBatchXml(chunk.map((c) => c.entry));
          const said = await checkImportResult(await tallyRequest(xml));
          if (/^Failed/.test(said)) postError = said.slice(0, 400);
        } catch (err) {
          // Deliberately not rethrown — a client-side error/timeout here does
          // not prove Tally didn't still create some or all of these
          // server-side (confirmed pattern throughout this codebase: never
          // trust a request's client-side outcome as Tally's true state).
          // The bulk verify below is what actually decides what landed.
          postError = err instanceof Error ? err.message : String(err);
        }

        let bulkConfirmed = new Map<string, string>();
        try {
          bulkConfirmed = await verifyVouchersBatchBulk(
            chunk.map((c) => ({ voucherType: c.item.voucherType, narration: c.item.narration!, date: c.item.date })),
            before
          );
        } catch (err) {
          // Sent, but not known whether it was saved: nothing more goes out after it.
          for (const c of chunk) unsure.add(c);
          stopped = i;
          chunkReports.push({ chunkIndex: i, requested: chunk.length, postError, confirmedCount: 0, checkError: err instanceof Error ? err.message : String(err) });
          break;
        }
        for (const [key, guid] of bulkConfirmed) confirmed.set(key, guid);
        const posted = [];
        for (const c of chunk) {
          const guid = confirmed.get(`${c.item.voucherType}|${c.item.narration}|${c.item.date}`);
          const inner = /<VOUCHER [^>]*>([^]*?)<\/VOUCHER>/.exec(await createVouchersBatchXml([c.entry]))?.[1] ?? "";
          if (guid) posted.push({ id: parseInt(guid.split("-").pop()!, 16), date: c.entry.tallyDate, inner, narration: c.item.narration });
        }
        let checkError: string | undefined;
        try {
          ignored.push(...(await notKeptIn(posted)));
        } catch (err) {
          checkError = `Saved, but whether Tally kept every value could not be checked: ${err instanceof Error ? err.message : String(err)}`;
        }
        chunkReports.push({ chunkIndex: i, requested: chunk.length, postError, confirmedCount: bulkConfirmed.size, ...(checkError ? { checkError } : {}) });
      }

      const notConfirmed = valid
        .filter((v) => !confirmed.has(`${v.item.voucherType}|${v.item.narration}|${v.item.date}`))
        .map((v) => ({
          voucherType: v.item.voucherType, voucherNumber: v.item.voucherNumber, narration: v.item.narration, date: v.item.date,
          ...(stopped < 0 ? {} : { status: unsure.has(v) ? "sent, not known whether it was saved" : valid.indexOf(v) >= (stopped + 1) * size ? "not sent" : "sent, not found in Tally" }),
        }));

      return JSON.stringify(
        {
          requested: vouchers.length,
          confirmed: confirmed.size,
          notConfirmed: notConfirmed.length,
          invalid: invalid.length,
          chunks: chunkReports,
          ...(stopped < 0 ? {} : { stopped: "Tally stopped answering, so nothing more was sent. Before sending any of the rest again, look for the ones marked 'not known' with search_vouchers." }),
          ...(ignored.length ? { savedWithoutSomething: ignored, tellTheUser: "These vouchers were saved, but Tally ignored the values listed." } : {}),
          notConfirmedVouchers: notConfirmed,
          invalidVouchers: invalid,
        },
        null,
        2
      );
    }

    case "create_sales_invoice": {
      const invoiceArgs = args as Parameters<typeof createSalesInvoiceXml>[0];
      const xml = await createSalesInvoiceXml(invoiceArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite(invoiceArgs.voucherType ?? "Sales", invoiceArgs.voucherNumber, invoiceArgs.date));
    }

    case "update_sales_invoice": {
      const invoiceArgs = args as Parameters<typeof updateSalesInvoiceXml>[0];
      await findVoucherId(invoiceArgs.voucherType ?? "Sales", invoiceArgs.voucherNumber, invoiceArgs.date);
      const xml = await updateSalesInvoiceXml(invoiceArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite(invoiceArgs.voucherType ?? "Sales", invoiceArgs.voucherNumber, invoiceArgs.date));
    }

    case "create_purchase_invoice": {
      const invoiceArgs = args as Parameters<typeof createPurchaseInvoiceXml>[0];
      const xml = await createPurchaseInvoiceXml(invoiceArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite(invoiceArgs.voucherType ?? "Purchase", invoiceArgs.voucherNumber, invoiceArgs.date));
    }

    case "update_purchase_invoice": {
      const invoiceArgs = args as Parameters<typeof updatePurchaseInvoiceXml>[0];
      await findVoucherId(invoiceArgs.voucherType ?? "Purchase", invoiceArgs.voucherNumber, invoiceArgs.date);
      const xml = await updatePurchaseInvoiceXml(invoiceArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite(invoiceArgs.voucherType ?? "Purchase", invoiceArgs.voucherNumber, invoiceArgs.date));
    }

    case "create_credit_note": {
      const noteArgs = args as Parameters<typeof createCreditNoteXml>[0];
      const xml = await createCreditNoteXml(noteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite(noteArgs.voucherType ?? "Credit Note", noteArgs.voucherNumber, noteArgs.date));
    }

    case "update_credit_note": {
      const noteArgs = args as Parameters<typeof updateCreditNoteXml>[0];
      await findVoucherId(noteArgs.voucherType ?? "Credit Note", noteArgs.voucherNumber, noteArgs.date);
      const xml = await updateCreditNoteXml(noteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite(noteArgs.voucherType ?? "Credit Note", noteArgs.voucherNumber, noteArgs.date));
    }

    case "create_debit_note": {
      const noteArgs = args as Parameters<typeof createDebitNoteXml>[0];
      const xml = await createDebitNoteXml(noteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite(noteArgs.voucherType ?? "Debit Note", noteArgs.voucherNumber, noteArgs.date));
    }

    case "update_debit_note": {
      const noteArgs = args as Parameters<typeof updateDebitNoteXml>[0];
      await findVoucherId(noteArgs.voucherType ?? "Debit Note", noteArgs.voucherNumber, noteArgs.date);
      const xml = await updateDebitNoteXml(noteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite(noteArgs.voucherType ?? "Debit Note", noteArgs.voucherNumber, noteArgs.date));
    }

    case "create_delivery_note": {
      const noteArgs = args as Parameters<typeof createDeliveryNoteXml>[0];
      const xml = await createDeliveryNoteXml(noteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Delivery Note", noteArgs.voucherNumber, noteArgs.date));
    }

    case "update_delivery_note": {
      const noteArgs = args as Parameters<typeof updateDeliveryNoteXml>[0];
      await findVoucherId("Delivery Note", noteArgs.voucherNumber, noteArgs.date);
      const xml = await updateDeliveryNoteXml(noteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Delivery Note", noteArgs.voucherNumber, noteArgs.date));
    }

    case "create_receipt_note": {
      const noteArgs = args as Parameters<typeof createReceiptNoteXml>[0];
      const xml = await createReceiptNoteXml(noteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Receipt Note", noteArgs.voucherNumber, noteArgs.date));
    }

    case "update_receipt_note": {
      const noteArgs = args as Parameters<typeof updateReceiptNoteXml>[0];
      await findVoucherId("Receipt Note", noteArgs.voucherNumber, noteArgs.date);
      const xml = await updateReceiptNoteXml(noteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Receipt Note", noteArgs.voucherNumber, noteArgs.date));
    }

    case "create_sales_order": {
      const orderArgs = args as Parameters<typeof createSalesOrderXml>[0];
      const xml = await createSalesOrderXml(orderArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Sales Order", orderArgs.voucherNumber, orderArgs.date));
    }

    case "update_sales_order": {
      const orderArgs = args as Parameters<typeof updateSalesOrderXml>[0];
      await findVoucherId("Sales Order", orderArgs.voucherNumber, orderArgs.date);
      const xml = await updateSalesOrderXml(orderArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Sales Order", orderArgs.voucherNumber, orderArgs.date));
    }

    case "create_purchase_order": {
      const orderArgs = args as Parameters<typeof createPurchaseOrderXml>[0];
      const xml = await createPurchaseOrderXml(orderArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Purchase Order", orderArgs.voucherNumber, orderArgs.date));
    }

    case "update_purchase_order": {
      const orderArgs = args as Parameters<typeof updatePurchaseOrderXml>[0];
      await findVoucherId("Purchase Order", orderArgs.voucherNumber, orderArgs.date);
      const xml = await updatePurchaseOrderXml(orderArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Purchase Order", orderArgs.voucherNumber, orderArgs.date));
    }

    case "create_job_work_in_order": {
      const jwArgs = args as Parameters<typeof createJobWorkInOrderXml>[0];
      const xml = await createJobWorkInOrderXml(jwArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Job Work In Order", jwArgs.voucherNumber, jwArgs.date));
    }

    case "update_job_work_in_order": {
      const jwArgs = args as Parameters<typeof updateJobWorkInOrderXml>[0];
      await findVoucherId("Job Work In Order", jwArgs.voucherNumber, jwArgs.date);
      const xml = await updateJobWorkInOrderXml(jwArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Job Work In Order", jwArgs.voucherNumber, jwArgs.date));
    }

    case "create_job_work_out_order": {
      const jwArgs = args as Parameters<typeof createJobWorkOutOrderXml>[0];
      const xml = await createJobWorkOutOrderXml(jwArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Job Work Out Order", jwArgs.voucherNumber, jwArgs.date));
    }

    case "update_job_work_out_order": {
      const jwArgs = args as Parameters<typeof updateJobWorkOutOrderXml>[0];
      await findVoucherId("Job Work Out Order", jwArgs.voucherNumber, jwArgs.date);
      const xml = await updateJobWorkOutOrderXml(jwArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Job Work Out Order", jwArgs.voucherNumber, jwArgs.date));
    }

    case "create_sales_quotation": {
      const quoteArgs = args as Parameters<typeof createSalesQuotationXml>[0];
      const xml = await createSalesQuotationXml(quoteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Sales Quotation", quoteArgs.voucherNumber, quoteArgs.date));
    }

    case "update_sales_quotation": {
      const quoteArgs = args as Parameters<typeof updateSalesQuotationXml>[0];
      await findVoucherId("Sales Quotation", quoteArgs.voucherNumber, quoteArgs.date);
      const xml = await updateSalesQuotationXml(quoteArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Sales Quotation", quoteArgs.voucherNumber, quoteArgs.date));
    }

    case "create_stock_journal": {
      const stockJournalArgs = args as Parameters<typeof createStockJournalXml>[0];
      const xml = await createStockJournalXml(stockJournalArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () =>
        verifyVoucherWrite(stockJournalArgs.voucherType ?? "Stock Journal", stockJournalArgs.voucherNumber, stockJournalArgs.date)
      );
    }

    case "update_stock_journal": {
      const stockJournalArgs = args as Parameters<typeof updateStockJournalXml>[0];
      await findVoucherId(
        stockJournalArgs.voucherType ?? "Stock Journal",
        stockJournalArgs.voucherNumber,
        stockJournalArgs.date
      );
      const xml = await updateStockJournalXml(stockJournalArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () =>
        verifyVoucherWrite(stockJournalArgs.voucherType ?? "Stock Journal", stockJournalArgs.voucherNumber, stockJournalArgs.date)
      );
    }

    case "create_material_in": {
      const materialArgs = args as Parameters<typeof createMaterialInXml>[0];
      const xml = await createMaterialInXml(materialArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Material In", materialArgs.voucherNumber, materialArgs.date));
    }

    case "update_material_in": {
      const materialArgs = args as Parameters<typeof updateMaterialInXml>[0];
      await findVoucherId("Material In", materialArgs.voucherNumber, materialArgs.date);
      const xml = await updateMaterialInXml(materialArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Material In", materialArgs.voucherNumber, materialArgs.date));
    }

    case "create_material_out": {
      const materialArgs = args as Parameters<typeof createMaterialOutXml>[0];
      const xml = await createMaterialOutXml(materialArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Material Out", materialArgs.voucherNumber, materialArgs.date));
    }

    case "update_material_out": {
      const materialArgs = args as Parameters<typeof updateMaterialOutXml>[0];
      await findVoucherId("Material Out", materialArgs.voucherNumber, materialArgs.date);
      const xml = await updateMaterialOutXml(materialArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Material Out", materialArgs.voucherNumber, materialArgs.date));
    }

    case "create_rejections_in": {
      const rejArgs = args as Parameters<typeof createRejectionsInXml>[0];
      const xml = await createRejectionsInXml(rejArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Rejections In", rejArgs.voucherNumber, rejArgs.date));
    }

    case "update_rejections_in": {
      const rejArgs = args as Parameters<typeof updateRejectionsInXml>[0];
      await findVoucherId("Rejections In", rejArgs.voucherNumber, rejArgs.date);
      const xml = await updateRejectionsInXml(rejArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Rejections In", rejArgs.voucherNumber, rejArgs.date));
    }

    case "create_rejections_out": {
      const rejArgs = args as Parameters<typeof createRejectionsOutXml>[0];
      const xml = await createRejectionsOutXml(rejArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Rejections Out", rejArgs.voucherNumber, rejArgs.date));
    }

    case "update_rejections_out": {
      const rejArgs = args as Parameters<typeof updateRejectionsOutXml>[0];
      await findVoucherId("Rejections Out", rejArgs.voucherNumber, rejArgs.date);
      const xml = await updateRejectionsOutXml(rejArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherWrite("Rejections Out", rejArgs.voucherNumber, rejArgs.date));
    }

    case "create_physical_stock": {
      const physicalStockArgs = args as Parameters<typeof createPhysicalStockXml>[0];
      const xml = await createPhysicalStockXml(physicalStockArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () =>
        verifyVoucherWrite("Physical Stock", physicalStockArgs.voucherNumber, physicalStockArgs.date)
      );
    }

    case "update_physical_stock": {
      const physicalStockArgs = args as Parameters<typeof updatePhysicalStockXml>[0];
      await findVoucherId("Physical Stock", physicalStockArgs.voucherNumber, physicalStockArgs.date);
      const xml = await updatePhysicalStockXml(physicalStockArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () =>
        verifyVoucherWrite("Physical Stock", physicalStockArgs.voucherNumber, physicalStockArgs.date)
      );
    }

    case "create_group": {
      const { name: groupName, oldName, parent } = args as { name: string; oldName?: string; parent: string };
      const xml = createGroupXml(groupName, parent, oldName);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyMasterWrite("Group", groupName));
    }

    case "create_stock_group": {
      const { name: stockGroupName, parent } = args as { name: string; parent: string };
      const xml = createStockGroupXml(stockGroupName, parent);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyMasterWrite("Stock Group", stockGroupName));
    }

    case "create_unit": {
      const unitArgs = args as Parameters<typeof createUnitXml>[0];
      const xml = createUnitXml(unitArgs);
      // Tally names a compound unit itself.
      const unitName = unitArgs.baseUnit ? `${unitArgs.baseUnit} of ${unitArgs.conversion} ${unitArgs.additionalUnit}` : unitArgs.symbol;
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () =>
        verifyMasterWrite("Unit", unitName, [
          { name: "ISSIMPLEUNIT" },
          { name: "ORIGINALNAME" },
          { name: "DECIMALPLACES", datatype: "number" },
          { name: "ADDITIONALUNITS" },
          { name: "CONVERSION", datatype: "number" },
        ])
      );
    }

    case "create_currency": {
      const xml = await createCurrencyXml(args);
      const wanted = childText(xml, "ENVELOPE") ? unescapeXml(/<MAILINGNAME>([^<]*)</.exec(xml)![1]) : "";
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, async () => {
        const made = (await companyCurrencies()).all.find((c) => c.name.toLowerCase() === wanted.toLowerCase());
        return made ? `confirmed — ${wanted} is in Tally with the symbol '${made.symbol}' and ${made.decimals} decimals. Use that symbol in vouchers.` : null;
      });
    }

    case "create_godown": {
      const { name: godownName, parent } = args as { name: string; parent?: string };
      const xml = createGodownXml(godownName, parent);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyMasterWrite("Godown", godownName));
    }

    case "create_cost_category": {
      const costCategoryArgs = args as Parameters<typeof createCostCategoryXml>[0];
      const xml = createCostCategoryXml(costCategoryArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () =>
        verifyMasterWrite("Cost Category", costCategoryArgs.name, [
          { name: "ALLOCATEREVENUE", datatype: "boolean" },
          { name: "ALLOCATENONREVENUE", datatype: "boolean" },
        ])
      );
    }

    case "create_cost_centre": {
      const costCentreArgs = args as Parameters<typeof createCostCentreXml>[0];
      const xml = createCostCentreXml(costCentreArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyMasterWrite("Cost Centre", costCentreArgs.name, [{ name: "CATEGORY" }]));
    }

    case "create_voucher_type": {
      const voucherTypeArgs = args as Parameters<typeof createVoucherTypeXml>[0];
      const xml = createVoucherTypeXml(voucherTypeArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () =>
        verifyMasterWrite("Voucher Type", voucherTypeArgs.name, [
          { name: "NUMBERINGMETHOD" },
          { name: "MAILINGNAME" },
          { name: "PREVENTDUPLICATES", datatype: "boolean" },
          { name: "ASMFGJRNL", datatype: "boolean" },
        ])
      );
    }

    case "create_stock_item": {
      const {
        name: itemName,
        group,
        unit,
        openingBalance,
        openingRate,
        description,
        partNumber,
        costingMethod,
        hsnCode,
        taxability,
        gstDetailsApplicableFrom,
        gstTypeOfSupply,
        isReverseChargeApplicable,
        gstIneligibleItc,
        rateOfVat,
        ignoreNegativeStock,
        extraFields,
      } = args as {
        name: string;
        group: string;
        unit: string;
        openingBalance?: number;
        openingRate?: number;
        description?: string;
        partNumber?: string;
        costingMethod?: string;
        hsnCode?: string;
        taxability?: string;
        gstRate?: number;
        gstCess?: number;
        gstDetailsApplicableFrom?: string;
        gstTypeOfSupply?: string;
        isReverseChargeApplicable?: boolean;
        gstIneligibleItc?: boolean;
        rateOfVat?: number;
        ignoreNegativeStock?: boolean;
        extraFields?: Record<string, string>;
      };
      const xml = createStockItemXml({
        name: itemName,
        group,
        unit,
        openingBalance: openingBalance ?? 0,
        openingRate: openingRate ?? 0,
        description,
        partNumber,
        costingMethod,
        hsnCode,
        taxability,
        gstRate: args.gstRate as number | undefined,
        gstCess: args.gstCess as number | undefined,
        gstDetailsApplicableFrom,
        gstTypeOfSupply,
        isReverseChargeApplicable,
        gstIneligibleItc,
        rateOfVat,
        ignoreNegativeStock,
        extraFields,
      });
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyStockItemWrite(itemName));
    }

    case "update_stock_item": {
      const updateItemArgs = args as {
        name: string;
        group?: string;
        unit?: string;
        description?: string;
        partNumber?: string;
        costingMethod?: string;
        hsnCode?: string;
        taxability?: string;
        gstRate?: number;
        gstCess?: number;
        gstDetailsApplicableFrom?: string;
        gstTypeOfSupply?: string;
        isReverseChargeApplicable?: boolean;
        gstIneligibleItc?: boolean;
        rateOfVat?: number;
        ignoreNegativeStock?: boolean;
        extraFields?: Record<string, string>;
      };
      const xml = updateStockItemXml(updateItemArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyStockItemWrite(updateItemArgs.name));
    }

    case "delete_stock_item": {
      const { name: itemName } = args as { name: string };
      const xml = deleteStockItemXml(itemName);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyAbsence("Stock Item", itemName));
    }

    case "set_bill_of_materials": {
      const bomArgs = args as Parameters<typeof setBillOfMaterialsXml>[0];
      const xml = setBillOfMaterialsXml(bomArgs);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyStockItemWrite(bomArgs.stockItem));
    }

    case "update_voucher": {
      const voucherArgs = args as {
        voucherType: string;
        voucherNumber: string;
        date: string;
        reference?: string;
        referenceDate?: string;
        narration?: string;
        debitLedger?: string;
        creditLedger?: string;
        amount?: number;
        debitCostCentre?: string;
        creditCostCentre?: string;
        debitDescription?: string[];
        creditDescription?: string[];
        costCategory?: string;
        entries?: VoucherEntryInput[];
        buyerName?: string;
        buyerTrn?: string;
        buyerState?: string;
        buyerCountry?: string;
        placeOfSupplyEmirate?: string;
        placeOfSupplyCountry?: string;
        mode?: string;
        voucherCostCentre?: string;
        partyLedger?: string;
      };
      await findVoucherId(voucherArgs.voucherType, voucherArgs.voucherNumber, voucherArgs.date);
      const xml = updateVoucherXml(await prepareVoucherUpdate(voucherArgs));
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () =>
        verifyVoucherWrite(voucherArgs.voucherType, voucherArgs.voucherNumber, voucherArgs.date)
      );
    }

    case "delete_voucher": {
      const { voucherType, voucherNumber, date } = args as {
        voucherType: string;
        voucherNumber: string;
        date: string;
      };
      await findVoucherId(voucherType, voucherNumber, date);
      const xml = deleteVoucherXml(voucherType, voucherNumber, date);
      const result = await tallyRequest(await finalizeWriteXml(name, args, xml));
      return checkImportResult(result, () => verifyVoucherAbsent(voucherType, voucherNumber, date));
    }

    case "preview_write": {
      const { toolName, args: innerArgs } = args as { toolName: string; args: Record<string, unknown> };
      prunePendingWrites();
      const company = await currentCompany();
      await guardWrite(toolName, innerArgs ?? {});
      const stamp = await changeMark(toolName, innerArgs ?? {});
      const xml = await finalizeWriteXml(toolName, innerArgs ?? {}, await buildWriteXml(toolName, innerArgs ?? {}));
      const description = `${describeWrite(toolName, innerArgs ?? {})} in ${company}`;
      const previewId = randomBytes(12).toString("hex");
      pendingWrites.set(previewId, { guid: wantedGuid(), toolName, args: innerArgs ?? {}, company, description, xml, stamp, expiresAt: Date.now() + PREVIEW_TTL_MS });
      return JSON.stringify({ previewId, toolName, company, description, xml }, null, 2);
    }

    case "confirm_write": {
      const { previewId } = args as { previewId: string };
      prunePendingWrites();
      const entry = pendingWrites.get(previewId);
      if (!entry) {
        throw new Error(
          `No pending write found for previewId '${previewId}' — it was never issued by preview_write, has ` +
            `already been confirmed (each preview is single-use), or expired (previews last 15 minutes). ` +
            `Call preview_write again to get a fresh one.`
        );
      }
      // Confirming a preview must not get round a tool that is switched off.
      const denied = checkPermission(entry.toolName, false);
      if (denied) throw new Error(denied);
      const company = await currentCompany();
      if (company !== entry.company) {
        throw new Error(
          `Nothing was posted: this preview was made for '${entry.company}', but Tally answered for '${company}'. ` +
            `Check that '${entry.company}' is still open in Tally.`
        );
      }
      if (entry.stamp && (await changeMark(entry.toolName, entry.args)) !== entry.stamp) {
        pendingWrites.delete(previewId);
        throw new Error("Nothing was posted: this entry was changed in Tally after the preview was made, and posting the preview would undo that. Call preview_write again.");
      }
      // Something may have been posted since the preview was made.
      await precheckWrite(entry.xml, await booksStartDate(), await yearStartDate());
      await targetById(entry.xml, entry.args.voucherNumber);
      pendingWrites.delete(previewId);
      const result = await tallyRequest(entry.xml);
      return `Confirmed ${entry.toolName} — ${entry.description}\n${await checkImportResult(result, () => verifyConfirmedWrite(entry))}`;
    }

    case "sync_to_sql": {
      return await syncAll();
    }

    case "sync_vouchers_to_sql": {
      const { from, to } = args as { from: string; to: string };
      return await syncVouchers(from, to);
    }

    case "sync_voucher_items_to_sql": {
      const { from, to } = args as { from: string; to: string };
      return await syncVoucherItems(from, to);
    }

    case "sync_voucher_ledger_entries_to_sql": {
      const { from, to } = args as { from: string; to: string };
      return await syncVoucherLedgerEntries(from, to);
    }

    case "query_sql": {
      const { sql } = args as { sql: string };
      return await runSql(sql);
    }

    case "get_bill_ageing": {
      const a = args as { side: "receivable" | "payable"; asOf: string; party?: string; agedFrom?: "bill date" | "due date"; buckets?: number[] };
      const books = await booksPeriod(a.asOf);
      return asText(await billAgeing({ side: a.side, asOf: compactDay(a.asOf), party: a.party, from: a.agedFrom ?? "bill date", buckets: a.buckets?.length ? a.buckets : [30, 60, 90], yearFrom: books.from, lastEntry: books.lastEntry }));
    }

    case "get_bank_reconciliation": {
      const a = args as { bankLedger: string; asOf: string; from?: string };
      const books = await booksPeriod(a.asOf);
      return asText(await bankReconciliation({ bank: a.bankLedger, asOf: compactDay(a.asOf), from: a.from ? compactDay(a.from) : books.from, yearFrom: books.from }));
    }

    case "get_uae_vat_return": {
      const a = args as { from: string; to: string; emirateBy?: "place of supply" | "company" };
      const books = await booksPeriod(a.to);
      if (books.country && !/^(uae|u\.a\.e\.?|united arab emirates)$/i.test(books.country.trim())) {
        throw new Error(`This is the UAE VAT return, and the company's country in Tally is ${books.country}. For India, use get_gst_return.`);
      }
      return asText(await vatReturn({ from: compactDay(a.from), to: compactDay(a.to), yearFrom: books.from, companyEmirate: books.state, emirateBy: a.emirateBy ?? "place of supply" }));
    }

    case "check_books": {
      const a = args as { from: string; to: string };
      return asText(await checkBooks({ from: compactDay(a.from), to: compactDay(a.to), yearFrom: (await booksPeriod(a.to)).from }));
    }

    case "set_bank_dates": {
      const a = args as { bankLedger: string; entries: { voucherType: string; voucherNumber: string; date: string; bankDate: string; guid?: string }[] };
      return setBankDates(a.bankLedger, a.entries);
    }

    case "search_vouchers": {
      const a = args as { from?: string; to?: string };
      const year = requestPeriod();
      return asText(await searchVouchers({ ...a, from: a.from ? compactDay(a.from) : year?.from ?? "", to: a.to ? compactDay(a.to) : year?.to ?? "" }));
    }

    case "edit_vouchers": {
      const a = args as Parameters<typeof editVouchers>[0];
      return asText(await editVouchers({ ...a, from: compactDay(a.from), to: compactDay(a.to) }, fetchVoucherXml, async (xml) => checkImportResult(await tallyRequest(xml))));
    }

    case "match_bank_statement": {
      const a = args as { bankLedger: string; lines: StatementLine[]; daysApart?: number; apply?: boolean };
      const lines = a.lines.map((l) => {
        const date = normalizeDate(l.date);
        if (!date) throw new Error(`Nothing was done: '${l.date}' isn't a real date.`);
        return { ...l, date: compactDay(date) };
      });
      const books = await booksPeriod(a.lines[0] ? normalizeDate(a.lines[0].date)! : "");
      return asText(
        await matchStatement({ ...a, lines, yearFrom: books.from }, async (entries) => {
          const r = JSON.parse(await setBankDates(a.bankLedger, entries)) as { saved: number; problems: string[] };
          return { saved: r.saved, problems: r.problems };
        })
      );
    }

    case "settle_bills": {
      const a = args as { party: string; from: string; to: string; settle?: Settlement[]; apply?: boolean };
      const books = await booksPeriod(a.to);
      return asText(
        await settleBills({ ...a, from: compactDay(a.from), to: compactDay(a.to), yearFrom: books.from, lastEntry: books.lastEntry }, fetchVoucherXml, async (xml) => checkImportResult(await tallyRequest(xml)))
      );
    }

    case "get_statement_of_account": {
      const a = args as { party: string; from: string; to: string };
      const books = await booksPeriod(a.to);
      return asText(await statementOfAccount({ party: a.party, from: compactDay(a.from), to: compactDay(a.to), yearFrom: books.from, lastEntry: books.lastEntry }));
    }

    case "get_gst_return": {
      const a = args as { from: string; to: string; invoices?: boolean };
      const { country } = await booksPeriod(a.to);
      if (country && !/^(india|bharat)$/i.test(country.trim())) throw new Error(`This is India's GST return, and the company's country in Tally is ${country}. For the UAE, use get_uae_vat_return.`);
      return asText(await gstReturn({ from: compactDay(a.from), to: compactDay(a.to), invoices: a.invoices }));
    }

    case "get_profit_breakdown": {
      const a = args as { from: string; to: string; by: "month" | "cost centre"; ledgerDetail?: boolean };
      return asText(await profitBreakdown({ ...a, from: compactDay(a.from), to: compactDay(a.to) }));
    }

    case "list_changes":
      return asText(listChanges(requestCompany()!, (args as { limit?: number }).limit));

    case "undo_changes": {
      const { ids, overwriteLaterEdits } = args as { ids: string[]; overwriteLaterEdits?: boolean };
      return asText(
        await undoChanges(
          ids, requestCompany()!, tallyRequestText,
          async (xml) => {
            const answer = await checkImportResult(await tallyRequest(xml));
            return `${answer}<<${savedId() ?? ""}>>`;
          },
          async (c) => {
            const denied = checkPermission("delete_voucher", false);
            if (denied) throw new Error(denied);
            const xml = deleteVoucherXml(c.type, c.number, `${c.date.slice(6)}-${c.date.slice(4, 6)}-${c.date.slice(0, 4)}`);
            const exact = xml.replace(/TAGNAME="[^"]*" TAGVALUE="[^"]*"/, `TAGNAME="MASTER ID" TAGVALUE="${c.masterId}"`);
            return checkImportResult(await tallyRequest(exact));
          },
          overwriteLaterEdits,
          async (type, number, date, exceptId) =>
            (await listObjects("Voucher", "MasterID", `$VoucherNumber = ${tdlText(number)} AND $VoucherTypeName = ${tdlText(type)}`, yearOf(date, (await yearStartDate()) ?? "")))
              .some((v) => Number(childText(v.inner, "MASTERID")) !== exceptId)
        )
      );
    }

    case "set_cost_centres_on":
      return asText(await setCostCentresOn(args as Parameters<typeof setCostCentresOn>[0]));

    case "assign_cost_centres": {
      const a = args as { assignments: Assignment[]; from: string; to: string; apply?: boolean };
      return asText(
        await assignCostCentres({ ...a, from: compactDay(a.from), to: compactDay(a.to) }, fetchVoucherXml, async (xml) => checkImportResult(await tallyRequest(xml)))
      );
    }

    case "cancel_voucher": {
      const a = args as { voucherType: string; voucherNumber: string; date: string; narration?: string };
      const id = await findVoucherId(a.voucherType, a.voucherNumber, a.date);
      const result = await tallyRequest(render("cancel-voucher.xml.njk", { ...a, id, tallyDate: compactDay(a.date) }));
      return checkImportResult(result, async () => {
        const rows = extractRecords(await tallyRequest(vouchersByDateXml(a.date))) as { MASTER_ID?: unknown; IS_CANCELLED?: string; VOUCHER_NUMBER?: unknown }[];
        const now = rows.find((r) => String(r.MASTER_ID) === id);
        return now?.IS_CANCELLED === "Yes" ? `cancelled — ${a.voucherType} #${now.VOUCHER_NUMBER} keeps its number and no longer affects the books.` : "NOT cancelled — check this voucher in Tally.";
      });
    }

    case "get_audit_log": {
      const { limit, toolFilter, writesOnly, fromDate, toDate, company, format } = args as {
        limit?: number;
        toolFilter?: string;
        writesOnly?: boolean;
        fromDate?: string;
        toDate?: string;
        company?: string;
        format?: "json" | "summary";
      };
      const entries = readAuditLog({ limit, toolFilter, writesOnly, fromDate, toDate, company });
      return format === "summary" ? summarizeAuditLog(entries) : JSON.stringify(entries, null, 2);
    }

    case "get_health_check": {
      const permissionStatus = getPermissionStatus();
      let gatewayReachable = false;
      let companyOpen: string | null = null;
      let connectionError: string | null = null;
      try {
        // Filtered to the current company — see get_company_info for why an
        // unfiltered query breaks with more than one Tally company open.
        const xml = buildCollectionXml(
          "Company",
          [{ name: "NAME" }],
          [{ name: "OnlyCurrent", expression: "$$IsEqual:$Name:##SVCurrentCompany" }]
        );
        const result = await tallyRequest(xml);
        const cleaned = cleanTallyResult(result) as any;
        // Confirmed live: something else can be listening on the configured port and
        // still answer with HTTP 200 — e.g. Tally's own license server (port 9999 by
        // default) responds with an HTML status page, not XML. That parses to an
        // "html" wrapper key here instead of the Company collection's expected shape,
        // so treat it as "wrong service at this address", not a reachable gateway.
        if (cleaned && typeof cleaned === "object" && "html" in cleaned) {
          connectionError =
            `Something responded at ${TALLY_URL}, but it isn't TallyPrime's XML gateway (got an HTML page ` +
            `instead — this can happen if the port belongs to a different service, e.g. Tally's license server).`;
        } else {
          gatewayReachable = true;
          const name = cleaned?.DATA?.ROW?.NAME;
          companyOpen = typeof name === "string" && name.length > 0 ? name : null;
        }
      } catch (err) {
        connectionError = err instanceof TallyConnectionError ? err.message : String(err);
      }
      return JSON.stringify(
        {
          tallyUrl: tallyAddress(),
          addressInSettings: TALLY_URL,
          openInTally: (await locateTally()).map((f) => ({ address: f.url, companies: f.companies })),
          gatewayReachable,
          companyOpen,
          reportingPeriod: requestPeriod() ?? null,
          connectionError,
          readOnlyMode: permissionStatus.readOnly,
          disabledTools: permissionStatus.disabledTools,
          auditLogPath: auditLogPath(),
        },
        null,
        2
      );
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
