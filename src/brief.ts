// The text assistants read. Every tool's text is loaded into every conversation,
// so it is kept short here, in one place; the reasoning behind each tool stays
// as comments and descriptions next to its code in tools.ts.

const EDITS = "Pass voucherNumber and date to say which one. Details you don't mention stay (batches, order links, other ledger lines); the item lines you pass replace the old ones. If an amount changes, pass the tax again.";

const TOOLS: Record<string, string> = {
  get_ledgers:
    "Ledgers with group, balance, TRN/GSTIN, VAT/GST registration, emirate/state, country and whether they accept a cost centre. Pass query for the 20 closest names (typos and part names work); use it to get Tally's exact spelling before posting or creating a ledger.",
  get_stock_items:
    "All stock items: group, closing quantity, description, part number, costing method and, for India, the latest GST details.",
  get_vouchers:
    "Day Book: every voucher in a date range with type, number, party, amount, narration, buyer TRN, emirate, place of supply, cost centre box and GUID. For the lines inside vouchers use get_ledger_vouchers or sync_voucher_ledger_entries_to_sql.",
  get_receipts_and_payments: "Tally's Receipts and Payments report for a date range. For one cash or bank ledger's own entries use get_ledger_vouchers.",
  get_reorder_status: "Stock items that have a reorder level, against what is in hand and on order. An empty list means no item has a reorder level set.",
  get_vat_liability_summary:
    "UAE VAT ledgers and their balances for a period, sorted into input, output, reverse charge and other, with the net. For the VAT 201 boxes use get_uae_vat_return.",
  get_gst_liability_summary: "India GST ledgers and their balances for a period, sorted into input, output, reverse charge and other, with the net. Books only, not a return.",
  get_bills_receivable: "Tally's Bills Receivable report as of a date. For ages and totals per customer use get_bill_ageing.",
  get_bills_payable: "Tally's Bills Payable report as of a date. For ages and totals per supplier use get_bill_ageing.",
  get_sales_register: "Month-by-month sales totals. For single vouchers use get_vouchers.",
  get_purchase_register: "Month-by-month purchase totals. For single vouchers use get_vouchers.",
  get_ledger_vouchers: "One ledger's movements in a date range, with its opening balance.",
  create_ledger:
    "Create a ledger, or change one by passing its exact name as oldName (anything you leave out stays as it is). Creating a name that already exists is refused.",
  delete_master:
    "Delete ledgers, groups, stock items or other masters by exact name. Delete the vouchers that use them first. 'Cannot be deleted!' with no vouchers left usually means a rejected entry under Tally's Import Exceptions still names it.",
  create_voucher:
    "Post a voucher: Payment, Receipt, Journal, Contra, or an invoice without stock items (mode 'Accounting Invoice' with partyLedger). Give debitLedger, creditLedger and amount, or 'entries' for more than two lines. For stock items use create_sales_invoice and the like.",
  create_vouchers_batch:
    "Post many vouchers at once (same fields as create_voucher; narration is required and must differ between them). Each is checked first; wrong ones are listed and not sent. Try 2 or 3 before a large batch, and show the user what will be posted, as this doesn't go through preview_write.",
  update_voucher:
    "Change a voucher. Anything not passed stays: narration, reference, buyer details and each line's cost centre, bill, description, cheque and bank date (\"\" or [] removes one). Leave the lines out to change only the narration or header; if you pass lines, pass all of them.",
  delete_voucher: "Delete a voucher for good. For an issued invoice, cancel_voucher keeps the number.",
  create_sales_invoice: "Sales invoice with stock items; works out VAT/GST from the rate given. voucherType can be the company's own type, e.g. 'Tax Invoice'.",
  create_purchase_invoice: "Purchase invoice with stock items; works out VAT/GST from the rate given.",
  create_credit_note: "Credit note with stock items (sales return): stock comes back in and the customer is credited.",
  create_debit_note: "Debit note with stock items (purchase return): stock goes out and the supplier is debited.",
  create_delivery_note: "Delivery Note: goods sent out before or without an invoice. The voucher type must be active in Tally.",
  create_receipt_note: "Receipt Note: goods received before or without a purchase invoice. The voucher type must be active in Tally.",
  create_sales_order: "Sales Order. orderNumber and each item's dueDate are required. No effect on stock or accounts.",
  create_purchase_order: "Purchase Order. orderNumber and each item's dueDate are required. No effect on stock or accounts.",
  create_sales_quotation: "Sales Quotation. orderNumber and each item's dueDate are required. No effect on stock or accounts.",
  create_job_work_in_order: "Job Work In Order: we do the work for a principal. Needs job work turned on in Tally. components lists the materials.",
  create_job_work_out_order: "Job Work Out Order: a subcontractor does the work for us. Needs job work turned on in Tally. components lists the materials.",
  create_material_in: "Material In: goods received from a job worker or principal.",
  create_material_out: "Material Out: goods sent to a job worker or principal.",
  create_rejections_in: "Rejections In: goods returned by a customer, stock only.",
  create_rejections_out: "Rejections Out: goods returned to a supplier, stock only.",
  create_stock_journal:
    "Move or convert stock: sources go out, destinations come in (a transfer between godowns, or manufacturing). To add labour or freight to what is produced, include it in the destination's rate.",
  create_physical_stock: "Record a physical count: Tally sets the item's quantity to actualQty on that date.",
  update_sales_invoice: `Change a sales invoice with stock items. ${EDITS}`,
  update_purchase_invoice: `Change a purchase invoice with stock items. ${EDITS}`,
  update_credit_note: `Change a credit note with stock items. ${EDITS}`,
  update_debit_note: `Change a debit note with stock items. ${EDITS}`,
  update_delivery_note: `Change a Delivery Note. ${EDITS}`,
  update_receipt_note: `Change a Receipt Note. ${EDITS}`,
  update_sales_order: `Change a Sales Order. ${EDITS}`,
  update_purchase_order: `Change a Purchase Order. ${EDITS}`,
  update_sales_quotation: `Change a Sales Quotation. ${EDITS}`,
  update_job_work_in_order: `Change a Job Work In Order. ${EDITS}`,
  update_job_work_out_order: `Change a Job Work Out Order. ${EDITS}`,
  update_material_in: `Change a Material In voucher. ${EDITS}`,
  update_material_out: `Change a Material Out voucher. ${EDITS}`,
  update_rejections_in: `Change a Rejections In voucher. ${EDITS}`,
  update_rejections_out: `Change a Rejections Out voucher. ${EDITS}`,
  update_stock_journal: `Change a Stock Journal. ${EDITS}`,
  update_physical_stock: `Change a physical count. ${EDITS}`,
  create_stock_item: "Create a stock item. A name that already exists is refused; use update_stock_item to change one.",
  update_stock_item: "Change a stock item. Anything not passed stays as it is.",
  set_bill_of_materials: "Set what a finished stock item is made of (its Bill of Materials), used by manufacturing journals.",
  create_voucher_type: "Create a voucher type under a standard one (e.g. 'Tax Invoice' under Sales), or rename/change one with oldName.",
  get_company_info: "The open company: name, address, country, start of books, its own currency and the others set up in it.",
  create_unit: "Create a unit of measure, simple (Nos) or compound (Box of 10 Nos).",
  preview_write:
    "Show exactly what a create, update or delete tool would post, without sending it; all its checks run. Use it before anything important so the user can approve. Returns a previewId, valid for 15 minutes; confirm_write posts it.",
  confirm_write: "Post a preview, once, after the user has approved it. It goes to the company it was previewed for.",
  sync_to_sql: "Load ledgers, groups and stock items into the SQL tables for query_sql.",
  sync_vouchers_to_sql: "Load voucher headers for a date range into the 'vouchers' SQL table. Load busy companies a month or quarter at a time.",
  sync_voucher_items_to_sql:
    "Load stock lines for a date range into 'voucher_items' (item, qty, rate, amount, godown, batch; one row per line). Use query_sql on it for stock movement, godown or batch questions.",
  sync_voucher_ledger_entries_to_sql:
    "Load every ledger line for a date range into 'voucher_ledger_entries' (ledger, amount, cost centre, bill, description). Amounts are signed: debit negative, credit positive.",
  query_sql:
    "Run one SELECT over the loaded tables (load them first with the sync tools): ledgers(name, parent, closing_balance, trn, state, country), groups(name, parent), stock_items(name, parent, closing_balance), vouchers(guid, date, voucher_type, voucher_number, party_ledger, amount, narration), voucher_items(voucher_guid, date, voucher_type, voucher_number, stock_item, qty, rate, amount, is_deemed_positive, godown, batch), voucher_ledger_entries(voucher_guid, date, voucher_type, voucher_number, ledger, amount, is_deemed_positive, cost_centre, bill_name, bill_type, description). Filled by the report tools' last result: profit_and_loss(ledger_name, group_name, closing_balance, period_from, period_to), stock_summary(name, parent, opening_qty, closing_qty, opening_value, closing_value, as_of_date), balance_sheet(group_name, amount, as_of_date), trial_balance(name, debit_amount, credit_amount, period_from, period_to), vat_summary and gst_summary(ledger_name, category, closing_balance, period_from, period_to).",
  get_health_check: "Is Tally reachable, which company is active, the default period, and whether read-only mode is on. Start here.",
  get_audit_log: "What this connector has done: every call with its result, newest last. Filter by tool, date, company or writes only.",
};

// By field name, for fields that mean the same everywhere they appear.
const FIELDS: Record<string, string> = {
  company: "Open company for this request only.",
  currency: "Symbol or name as set up in Tally, if the amounts aren't in the company's own currency.",
  exchangeRate: "Own currency per 1 of it. Ask the user; never assume.",
  optional: "true = Optional voucher: not in the books until made regular. Tell the user.",
  allowRepeat: "true to post even though an identical voucher is there. Ask first.",
  guid: "From get_vouchers; only if two share type, number and date.",
  godown: "Needed only if the company has more than one godown.",
  batchName: "Batch or lot number, if the item uses batches.",
  unit: "The stock item's own unit.",
  narration: "",
  buyerName: "Name for the Buyer (Bill to) box on this voucher only.",
  buyerTrn: "Buyer's TRN on this voucher, if not the ledger's own.",
  buyerState: "Buyer's emirate/state on this voucher.",
  buyerCountry: "Buyer's country on this voucher.",
  placeOfSupplyEmirate: "UAE VAT place of supply: emirate.",
  placeOfSupplyCountry: "UAE VAT place of supply: country, e.g. 'UAE'.",
  billName: "Bill reference. '' removes it on an edit.",
  billType: "'New Ref' (default), 'Agst Ref' to settle an existing bill, 'Advance' or 'On Account'.",
  reference: "Reference, e.g. the supplier's bill number.",
  referenceDate: "Date of the reference, DD-MM-YYYY.",
  extraFields: "Any other Tally field, by its exact XML tag. Not checked.",
  mode: "'Accounting Invoice' (needs partyLedger) or 'As Voucher'. Leave out for payments, receipts and contra.",
  voucherCostCentre: "Fills the invoice's Cost Centre/Classes box and every line whose ledger allows it. Accounting Invoice only.",
  entries: "One per ledger line; debits and credits must match. Use this for more than two lines.",
  useAsManufacturingJournal: "true for a manufacturing journal (parent 'Stock Journal').",
  country: "e.g. 'UAE'. Use the wording this company already uses.",
  state: "Emirate or state, e.g. 'Dubai'.",
  debitBillName: "Bill reference for the debit side.",
  creditBillName: "Bill reference for the credit side.",
  debitBillType: "As billType, for the debit side.",
  creditBillType: "As billType, for the credit side.",
  debitDescription: "Extra description lines under the debit ledger. [] removes them on an edit.",
  creditDescription: "Extra description lines under the credit ledger. [] removes them on an edit.",
  description: "Description lines, one per entry.",
  toolName: "The tool to preview, e.g. 'create_sales_invoice'.",
  costCentresApplicable: "Whether this ledger accepts cost centres.",
  supplierTrn: "Supplier's TRN on this voucher, if not the ledger's own.",
  voucherType: "Voucher type name in Tally, e.g. 'Tax Invoice'.",
  gstRegistrationType: "India: 'Regular', 'Composition', 'Unregistered' or 'Consumer'.",
  gstDetailsApplicableFrom: "India GST details valid from, DD-MM-YYYY (default today).",
  addressApplicableFrom: "Address valid from, DD-MM-YYYY.",
  partyLedger: "The customer or supplier ledger.",
  format: "'json' (default) or 'summary'.",
  oldName: "Exact current name, to change or rename an existing one.",
  gstin: "India GSTIN.",
  maintainBillWise: "Bill-by-bill balances; normally true for customers and suppliers.",
  hsnCode: "India HSN/SAC code.",
  vatDealerType: "UAE: 'Regular' (registered) or 'Unregistered'.",
  numberingMethod: "'Automatic', 'Automatic (Manual Override)', 'Manual' or 'Multi User Auto'.",
  dueDate: "Delivery date, DD-MM-YYYY.",
  chunkSize: "Vouchers per request, 1 to 50 (default 10).",
  gstIneligibleItc: "India: input credit not allowed on this item.",
  isReverseChargeApplicable: "India: reverse charge applies.",
  orderNumber: "Order reference.",
  vouchers: "One per voucher.",
  costingMethod: "e.g. 'Avg. Cost' or 'FIFO', as in Tally's list.",
  taxability: "India: 'Taxable', 'Exempt' or 'Nil Rated'.",
  costCategory: "Default 'Primary Cost Category'.",
  vatLedger: "The output or input VAT/GST ledger.",
  vatRatePercent: "e.g. 5.",
  costCentre: "For this line; the ledger must accept cost centres.",
};

const numberText = (tool: string) =>
  tool.startsWith("create_") ? "Leave out to use the next free number." : "The voucher's number.";

export function toolText(name: string, original: string): string {
  return TOOLS[name] ?? original;
}

export function fieldText(tool: string, field: string, original: string | undefined): string | undefined {
  if (field === "voucherNumber") return numberText(tool);
  if (field in FIELDS && original !== undefined) return FIELDS[field] || undefined;
  if (field === "date" && original) return "DD-MM-YYYY";
  return original;
}
