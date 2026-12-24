/**
 * =========================================================================
 * SHREEJI INTERNATIONAL — INVENTORY MANAGEMENT SYSTEM (Web App Backend)
 * Database sheet ID: 1sgYygeETGFWumtFVuDu0TOF5MKtr467l1DZdfS_vM4A
 *
 * FIRST TIME ONLY:
 *   1. Run setupDatabase() once from the Apps Script editor.
 *   2. Run testExternalSheets() once to authorise the Purchase FMS and PI sheets.
 *   3. Deploy > Manage deployments > Edit > New version.
 *
 * Sheets in this database
 *   Inventory        Item master (headers in row 2, items from row 3)
 *   Stock_Logs       Every stock movement
 *   Customers        Customer master
 *   Vendors          Vendor master (name, contact person, phone, email, GST, address, city)
 *   Vendor_Items     Vendor ↔ item map (created by the Vendors tab on first use)
 *   Customer_Orders  Customer order master (linked to customer)
 *   Vendor_POs       Vendor PO master (linked to vendor)
 *   Locations        Units / godowns
 *
 * External sheets (read only)
 *   Purchase FMS   Vendor purchase orders. Drives Inward.
 *   PI sheet (FMS) Customer proforma invoices. Drives Outward.
 *
 * Item name
 *   The canonical item name is the SKU / product code. Customer and vendor
 *   item descriptions are stored alongside it and used for display only.
 *   Inward entries against a PO use the PO description as the item name.
 *
 * Pending
 *   Inward:  "Pending QTY" (column AL) of the Purchase FMS sheet.
 *            Receiving more than pending is allowed.
 *   Outward: PI qty − Outward recorded against the same PI no. and item.
 *            Dispatching more than pending is refused.
 *
 * Stock
 *   Opening Stock (Inventory) + Inward − Outward recorded in Stock_Logs.
 *   The app never writes quantities into the Inventory sheet.
 * =========================================================================
 */

const IMS_SPREADSHEET_ID = '1sgYygeETGFWumtFVuDu0TOF5MKtr467l1DZdfS_vM4A';
const COMPANY_NAME   = 'Shreeji International';
const VOUCHER_PREFIX = 'SI';
const TZ             = 'Asia/Kolkata';

const SH = {
  INV:  'Inventory',
  LOGS: 'Stock_Logs',
  CUST: 'Customers',
  VEND: 'Vendors',
  CORD: 'Customer_Orders',
  VPO:  'Vendor_POs',
  LOC:  'Locations'
};

const INV_HEADER_ROW = 2;
const INV_FIRST_ROW  = 3;

// Inventory columns are located by their header text in row 2
const INV_HEADERS = {
  sku:       ['sku code', 'sku', 'item code', 'product code'],
  custName:  ['customer item name'],
  vendName:  ['vendor item name'],
  category:  ['category'],
  maxLevel:  ['max level'],
  opening:   ['opening stock'],
  supplier:  ['vendor name'],
  available: ['total available']
};
const INV_REQUIRED = ['custName', 'vendName'];

// Stock_Logs columns (exact order)
const LOG_HEADERS = [
  'Timestamp', 'Voucher No', 'From Unit / Location', 'To Unit', 'Transaction Type',
  'Customer Name', 'Vendor Name', 'Item Name', 'Customer Order No', 'Vendor PO No',
  'Quantity', 'Remarks'
];
const LOG_COLS = LOG_HEADERS.length;

// true = Outward is refused when it is more than available stock (Inventory column M)
const BLOCK_NEGATIVE_STOCK = true;

const DEFAULT_LOCATIONS = [
  'Unit 1 – Raw Material',
  'Unit 2 – Processing',
  'Unit 3 – Packing – Vikas',
  'Central Godown',
  'Finished Goods Store'
];

const TX_TYPES = ['INWARD', 'OUTWARD', 'REJECTION', 'TRANSFER', 'PACKED'];

// Required fields per transaction type (manual entry)
const REQUIRED_FIELDS_LINKED = {
  INWARD:  ['vendorName', 'vendorPONo'],
  OUTWARD: ['customerName', 'customerOrderNo'],
  PACKED:  ['customerName', 'customerOrderNo', 'vendorPONo']
};

const REQUIRED_FIELDS = {
  INWARD:    ['customerName', 'customerOrderNo', 'vendorName', 'vendorPONo'],
  OUTWARD:   ['customerName', 'customerOrderNo'],
  REJECTION: ['customerName', 'vendorName', 'vendorPONo'],
  // Transfer is through customer: no order no. (it stays the same), vendor is recorded
  TRANSFER:  ['fromUnit', 'toUnit', 'customerName', 'vendorName'],
  PACKED:    ['customerName', 'customerOrderNo']
};

/* ================================================================== */
/*  EXTERNAL SHEETS                                                    */
/* ================================================================== */

/**
 * sheet:     Tab name. '' uses the first tab.
 * headerRow: 0 detects the header row automatically (first 20 rows).
 * cols:      Column letters for each field.
 */
const EXT = {
  PI: {
    id: '1Kx2x5ARhEfvrnLl1uUgUmlSBmBqrSWfYns78ym4DE7w',
    sheet: 'FMS',
    headerRow: 0,
    // A When | B Invoice No | C Date | D PO No | E Product No | F Customer | ... | Q Description | ... | U Qty | ... | Y UID | ... | AL Vendor Name
    cols: { orderNo: 'B', date: 'C', custPO: 'D', item: 'E', customer: 'F', desc: 'Q', qty: 'U', uid: 'Y', vendor: 'AL' }
  },
  PO: {
    id: '1oXHHd9mhnC-MpdktUVbeHWbY-OuMyFuni5VQuv1BjuE',
    sheet: 'Purchase FMS',
    headerRow: 0,
    // B Po Number | C PI Number | D Vendor name | E Customer Name | F Date | H Product No | I Item & Description
    // K Qty | S UID | AK Received Qty | AL Pending QTY
    cols: {
      poNo: 'B', orderNo: 'C', vendor: 'D', customer: 'E', date: 'F', item: 'H', desc: 'I', qty: 'K',
      uid: 'S', received: 'AK', pending: 'AL'
    }
  }
};

// Fields that can be detected from header names
const DETECT_FIELDS = ['orderNo', 'customer', 'vendor', 'item', 'qty', 'date'];
// All fields that can be read (extra fields only through column letters)
const EXT_FIELDS = ['orderNo', 'customer', 'vendor', 'item', 'qty', 'date', 'custPO', 'desc', 'uid', 'poNo', 'received', 'pending'];

const EXT_ALIASES = {
  orderNo: ['pi no', 'pi number', 'invoice no', 'proforma invoice no', 'proforma no', 'customer order no', 'order no', 'order number', 'so no', 'pi'],
  customer: ['customer name', 'customer', 'party name', 'party', 'client name', 'client', 'buyer name', 'buyer'],
  vendor: ['vendor name', 'vendor', 'supplier name', 'supplier'],
  item: ['product no', 'item code', 'product code', 'item name', 'product name', 'item', 'product'],
  date: ['pi date', 'order date', 'date', 'timestamp']
};

const QTY_ALIASES = {
  PI: ['pi qty', 'order qty', 'ordered qty', 'qty', 'quantity'],
  PO: ['po qty', 'order qty', 'qty', 'quantity']
};

// Header words that disqualify a column as the quantity column
const NEG_QTY = {
  PI: ['pending', 'balance', 'dispatch', 'dispatched', 'remaining', 'received', 'short', 'delivered', 'packed'],
  PO: ['pending', 'balance', 'remaining', 'received']
};

/* ================================================================== */
/*  ONE-TIME SETUP  (run this from the editor)                         */
/* ================================================================== */

function setupDatabase() {
  const ss = getDatabase_();
  const report = [];

  ensureMasterSheets_(ss, report);
  ensureInventorySheet_(ss, report);

  let logs = ss.getSheetByName(SH.LOGS);
  if (logs) {
    const cur = logs.getLastColumn() >= LOG_COLS
      ? logs.getRange(1, 1, 1, LOG_COLS).getDisplayValues()[0] : [];
    const same = LOG_HEADERS.every(function (h, i) { return String(cur[i] || '').trim() === h; });
    if (same) {
      report.push('Stock_Logs: already has the correct headers (kept as it is).');
    } else {
      const backup = 'Stock_Logs_OLD_' + Utilities.formatDate(new Date(), TZ, 'yyMMdd_HHmm');
      logs.setName(backup);
      report.push('Stock_Logs: old layout renamed to "' + backup + '".');
      logs = null;
    }
  }
  if (!ss.getSheetByName(SH.LOGS)) {
    createLogsSheet_(ss);
    report.push('Stock_Logs: created with the new layout.');
  }

  Logger.log('SETUP COMPLETE\n' + report.join('\n'));
  return report;
}

/** Authorises the external sheets and logs what is read. */
function testExternalSheets() {
  const po = readExternal_(EXT.PO, QTY_ALIASES.PO, NEG_QTY.PO);
  const pi = readExternal_(EXT.PI, QTY_ALIASES.PI, NEG_QTY.PI);
  [['Purchase FMS sheet', po], ['PI sheet', pi]].forEach(function (x) {
    const r = x[1];
    Logger.log('==== ' + x[0] + ': ' + (r.ok ? 'OK' : 'ERROR: ' + r.error));
    Logger.log('Tab: ' + r.sheet + ' | Header row: ' + r.headerRow + ' | Lines: ' + r.rows.length + ' | Duplicate UIDs skipped: ' + r.dupes);
    EXT_FIELDS.forEach(function (f) { if (r.columns[f]) Logger.log('  ' + f + ' -> ' + r.columns[f]); });
    r.rows.slice(0, 3).forEach(function (row) { Logger.log('  Sample: ' + JSON.stringify(row)); });
  });
}

function ensureMasterSheets_(ss, report) {
  const defs = [
    { name: SH.LOC,  headers: ['Location Name'], seed: DEFAULT_LOCATIONS.map(function (l) { return [l]; }) },
    { name: SH.CUST, headers: ['Customer Name', 'Added On'], seed: [] },
    { name: SH.VEND, headers: ['Vendor Name', 'Added On'], seed: [] },
    { name: SH.CORD, headers: ['Customer Order No', 'Customer Name', 'Added On'], seed: [] },
    { name: SH.VPO,  headers: ['Vendor PO No', 'Vendor Name', 'Added On'], seed: [] }
  ];
  defs.forEach(function (d) {
    let sh = ss.getSheetByName(d.name);
    if (sh) { report.push(d.name + ': already exists (kept).'); return; }
    sh = ss.insertSheet(d.name);
    styleHeader_(sh.getRange(1, 1, 1, d.headers.length).setValues([d.headers]));
    sh.setFrozenRows(1);
    if (d.seed.length) sh.getRange(2, 1, d.seed.length, d.seed[0].length).setValues(d.seed);
    sh.setColumnWidth(1, 260);
    report.push(d.name + ': created.');
  });
}

function ensureInventorySheet_(ss, report) {
  if (ss.getSheetByName(SH.INV)) { report.push('Inventory: already exists (kept).'); return; }
  const sh = ss.insertSheet(SH.INV);
  const h = ['SKU Code', 'Customer Item Name', 'Vendor Item Name', 'Category', 'Safety Factor',
    'Max Level', 'Opening Stock', 'Total Available Quantity', 'Available in %', 'MOQ',
    'Inward Total', 'Outward Total'];
  sh.getRange(1, 1).setValue(COMPANY_NAME + ' — Inventory Master').setFontWeight('bold').setFontSize(12);
  styleHeader_(sh.getRange(INV_HEADER_ROW, 1, 1, h.length).setValues([h]));
  sh.setFrozenRows(INV_HEADER_ROW);
  sh.setColumnWidth(2, 260);
  sh.setColumnWidth(3, 260);
  report.push('Inventory: created (headers on row 2, items from row 3).');
}

function createLogsSheet_(ss) {
  const sh = ss.insertSheet(SH.LOGS);
  styleHeader_(sh.getRange(1, 1, 1, LOG_COLS).setValues([LOG_HEADERS]));
  sh.setFrozenRows(1);
  sh.setColumnWidth(1, 140);
  sh.setColumnWidth(8, 260);
  return sh;
}

function styleHeader_(range) {
  return range.setBackground('#1e3a5f').setFontColor('#ffffff').setFontWeight('bold');
}

/** Web app calls this on load: creates missing sheets, never archives anything. */
function ensureSetup_(ss) {
  const missing = Object.keys(SH).filter(function (k) { return !ss.getSheetByName(SH[k]); });
  if (missing.length) {
    const report = [];
    ensureMasterSheets_(ss, report);
    ensureInventorySheet_(ss, report);
    if (!ss.getSheetByName(SH.LOGS)) createLogsSheet_(ss);
  }
  const logs = ss.getSheetByName(SH.LOGS);
  const cur = logs.getLastColumn() >= LOG_COLS
    ? logs.getRange(1, 1, 1, LOG_COLS).getDisplayValues()[0] : [];
  const ok = LOG_HEADERS.every(function (h, i) { return String(cur[i] || '').trim() === h; });
  if (!ok) throw new Error('Stock_Logs headers do not match the new layout. Run setupDatabase() once from the Apps Script editor.');
}

/* ================================================================== */
/*  WEB APP ENTRY                                                      */
/* ================================================================== */
function doGet() {
  return HtmlService.createHtmlOutputFromFile('IMS_App')
    .setTitle(COMPANY_NAME + ' — Inventory Management')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function getDatabase_() {
  try {
    return SpreadsheetApp.openById(IMS_SPREADSHEET_ID);
  } catch (err) {
    throw new Error('Unable to open the Google Sheet. Check that this account has edit access. (' + err.message + ')');
  }
}

/* ================================================================== */
/*  READ                                                               */
/* ================================================================== */
function getIMSBootstrapData() {
  const ss = getDatabase_();
  ensureSetup_(ss);

  const locations = readColumn_(ss, SH.LOC, 1);
  const logs = readLogs_(ss);
  const items = readInventoryItems_(ss, logs);

  let orders;
  try {
    orders = buildOrders_(items, logs, '', readClosedPOs_(ss));
  } catch (err) {
    orders = { poOrders: [], piOrders: [], poRows: [], piRows: [], ext: { error: err.message } };
  }

  const customers = mergeNames_(
    readColumn_(ss, SH.CUST, 1),
    orders.poRows.map(function (r) { return r.customer; }),
    orders.piRows.map(function (r) { return r.customer; })
  );
  const vendors = mergeNames_(
    readColumn_(ss, SH.VEND, 1),
    orders.poRows.map(function (r) { return r.vendor; })
  );

  const customerOrders = readPairs_(ss, SH.CORD, 'no', 'customer');
  addPairs_(customerOrders, orders.piRows, 'orderNo', 'customer', 'no', 'customer');

  const vendorPOs = readPairs_(ss, SH.VPO, 'no', 'vendor');
  addPairs_(vendorPOs, orders.poRows, 'poNo', 'vendor', 'no', 'vendor');

  return {
    locations: locations.length ? locations : DEFAULT_LOCATIONS,
    items: items,
    logs: logs,
    customers: customers,
    vendors: vendors,
    customerOrders: customerOrders,
    vendorPOs: vendorPOs,
    poOrders: orders.poOrders,
    piOrders: orders.piOrders,
    ext: orders.ext
  };
}

function addPairs_(target, rows, srcA, srcB, aKey, bKey) {
  const seen = {};
  target.forEach(function (o) { seen[String(o[aKey]).toLowerCase() + '|' + String(o[bKey]).toLowerCase()] = true; });
  rows.forEach(function (r) {
    const a = String(r[srcA] || '').trim();
    const b = String(r[srcB] || '').trim();
    if (!a) return;
    const k = a.toLowerCase() + '|' + b.toLowerCase();
    if (seen[k]) return;
    seen[k] = true;
    const o = {};
    o[aKey] = a;
    o[bKey] = b;
    target.push(o);
  });
}

function readColumn_(ss, sheetName, col) {
  const sh = ss.getSheetByName(sheetName);
  if (!sh || sh.getLastRow() < 2) return [];
  const seen = {}, out = [];
  sh.getRange(2, col, sh.getLastRow() - 1, 1).getValues().forEach(function (r) {
    const v = String(r[0] || '').trim();
    if (v && !seen[v.toLowerCase()]) { seen[v.toLowerCase()] = true; out.push(v); }
  });
  return out;
}

function readPairs_(ss, sheetName, aKey, bKey) {
  const sh = ss.getSheetByName(sheetName);
  if (!sh || sh.getLastRow() < 2) return [];
  const out = [];
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) {
    const a = String(r[0] || '').trim();
    if (!a) return;
    const o = {};
    o[aKey] = a;
    o[bKey] = String(r[1] || '').trim();
    out.push(o);
  });
  return out;
}

/** Returns 1-based column numbers of the Inventory sheet, found by header text in row 2. */
function invColumns_(sheet) {
  const lastCol = sheet.getLastColumn();
  const head = sheet.getRange(INV_HEADER_ROW, 1, 1, lastCol).getDisplayValues()[0].map(hnorm_);
  const cols = { lastCol: lastCol };
  const used = {};
  Object.keys(INV_HEADERS).forEach(function (k) {
    const aliases = INV_HEADERS[k].map(hnorm_);
    for (let a = 0; a < aliases.length && !cols[k]; a++) {
      for (let i = 0; i < head.length; i++) {
        if (used[i] || !head[i]) continue;
        if (head[i] === aliases[a] || (' ' + head[i] + ' ').indexOf(' ' + aliases[a] + ' ') > -1) {
          cols[k] = i + 1;
          used[i] = true;
          break;
        }
      }
    }
  });
  const missing = INV_REQUIRED.filter(function (k) { return !cols[k]; });
  if (missing.length) {
    throw new Error('Inventory sheet: header not found in row ' + INV_HEADER_ROW + ' for ' +
      missing.map(function (k) { return INV_HEADERS[k][0]; }).join(', ') + '.');
  }
  return cols;
}

/**
 * Reads the Inventory item master.
 * displayName (the canonical item name) = SKU code, falling back to the
 * customer item name, then the vendor item name.
 * When logs are given, stock = Opening Stock + Inward − Outward from Stock_Logs.
 */
function readInventoryItems_(ss, logs) {
  const sheet = ss.getSheetByName(SH.INV);
  const c = invColumns_(sheet);
  const last = sheet.getLastRow();
  if (last < INV_FIRST_ROW) return [];

  const data = sheet.getRange(INV_FIRST_ROW, 1, last - INV_FIRST_ROW + 1, c.lastCol).getValues();
  const at = function (row, k) { return c[k] ? row[c[k] - 1] : ''; };
  const items = [];
  data.forEach(function (row, i) {
    const sku = String(at(row, 'sku') || '').trim();
    const cName = String(at(row, 'custName') || '').trim();
    const vName = String(at(row, 'vendName') || '').trim();
    if (!sku && !cName && !vName) return;
    items.push({
      rowIndex: INV_FIRST_ROW + i,
      sku: sku,
      customerItemName: cName,
      vendorItemName: vName,
      displayName: sku || cName || vName,
      category: String(at(row, 'category') || 'GENERAL').trim(),
      maxLevel: num_(at(row, 'maxLevel')),
      openingStock: num_(at(row, 'opening')),
      availableStock: num_(at(row, 'opening')),
      inwardTotal: 0,
      outwardTotal: 0
    });
  });
  if (logs) applyStock_(items, logs);
  return items;
}

function applyStock_(items, logs) {
  const match = makeInvMatcher_(items);
  logs.forEach(function (l) {
    if (l.type !== 'INWARD' && l.type !== 'OUTWARD') return;
    const it = match(l.product, '');
    if (!it) return;
    if (l.type === 'INWARD') it.inwardTotal += l.qty;
    else it.outwardTotal += l.qty;
  });
  items.forEach(function (it) {
    it.inwardTotal = r2_(it.inwardTotal);
    it.outwardTotal = r2_(it.outwardTotal);
    it.availableStock = r2_(it.openingStock + it.inwardTotal - it.outwardTotal);
  });
}

function readLogs_(ss) {
  const sheet = ss.getSheetByName(SH.LOGS);
  const last = sheet.getLastRow();
  if (last <= 1) return [];
  const data = sheet.getRange(2, 1, last - 1, LOG_COLS).getValues();
  const out = [];
  data.forEach(function (r) {
    if (!r[1] && !r[4] && !r[7]) return; // blank row
    const t = tsInfo_(r[0]);
    out.push({
      ts: t.text,
      dateKey: t.key,
      voucher: String(r[1] || ''),
      location: String(r[2] || ''),
      toUnit: String(r[3] || ''),
      type: String(r[4] || '').toUpperCase(),
      customer: String(r[5] || '').trim(),
      vendor: String(r[6] || '').trim(),
      product: String(r[7] || ''),
      custOrder: String(r[8] || '').trim(),
      vendorPO: String(r[9] || '').trim(),
      qty: num_(r[10]),
      remarks: String(r[11] || '')
    });
  });
  return out;
}

/* ================================================================== */
/*  PO / PI ORDERS WITH PENDING                                        */
/* ================================================================== */

/**
 * Reads the PO sheet (Inward) and the PI sheet (Outward) and returns orders
 * grouped by order no., each with item lines and pending quantity.
 * only: 'PO', 'PI' or '' for both.
 *
 * Customer fallback: if a PO row has no customer, the customer of the PI
 * with the same PI number (PO sheet column C) is used.
 */
function buildOrders_(items, logs, only, closedMap) {
  const match = makeInvMatcher_(items);
  const canon = function (code, desc) {
    const it = match(code, desc);
    return it ? it.displayName : String(code || '').trim();
  };
  const result = { poOrders: [], piOrders: [], poRows: [], piRows: [], ext: { po: null, pi: null, error: '' } };

  // PI is read first: its customers are needed for the PO fallback
  let pi = null;
  if (only !== 'PO') {
    pi = readExternal_(EXT.PI, QTY_ALIASES.PI, NEG_QTY.PI);
    result.ext.pi = extSummary_(pi);
    result.piRows = pi.rows;
    const done = doneMap_(logs, 'OUTWARD', 'custOrder', canon);
    result.piOrders = groupOrders_(pi.rows, 'orderNo', match, done, function (r) {
      return { customer: r.customer, custPO: r.custPO };
    });
  }

  if (only !== 'PI') {
    const po = readExternal_(EXT.PO, QTY_ALIASES.PO, NEG_QTY.PO);
    result.ext.po = extSummary_(po);

    // PI number -> customer, from the PI sheet
    const piCustomer = {};
    if (pi && pi.ok) {
      pi.rows.forEach(function (r) {
        const k = lower_(r.orderNo);
        if (k && r.customer && !piCustomer[k]) piCustomer[k] = r.customer;
      });
    }
    // Fill blank PO customers from the matching PI
    po.rows.forEach(function (r) {
      if (!r.customer) r.customer = piCustomer[lower_(r.orderNo)] || '';
    });

    result.poRows = po.rows;
    result.poOrders = groupOrders_(po.rows, 'poNo', match, null, function (r) {
      return { vendor: r.vendor, customer: r.customer, piNo: r.orderNo };
    });
    // Received qty = higher of the FMS sheet (column AK) and what the app has recorded as Inward.
    // Pending = PO qty - received, so receiving through the app updates the PO straight away.
    const poDone = doneMap_(logs, 'INWARD', 'vendorPO', canon);
    // Packed qty already recorded against each PO line (max for Packed = PO qty − packed)
    const poPacked = doneMap_(logs, 'PACKED', 'vendorPO', canon);
    result.poOrders.forEach(function (o) {
      o.items.forEach(function (line) {
        const k = lower_(o.no) + '|' + lower_(line.item);
        const logDone = poDone[k] || 0;
        line.done = r2_(Math.max(line.done, logDone));
        line.pending = r2_(Math.max(0, line.qty - line.done));
        line.packed = r2_(poPacked[k] || 0);
      });
      o.openItems = o.items.filter(function (l) { return l.pending > 0; }).length;
    });
    // A PO closed by the user is treated as fully received: it leaves the open list
    result.poOrders.forEach(function (o) {
      if (closedMap && closedMap[lower_(o.no)]) {
        o.closed = true;
        o.openItems = 0;
      }
    });
  }

  return result;
}

function extSummary_(r) {
  return { ok: r.ok, sheet: r.sheet, headerRow: r.headerRow, rows: r.rows.length, dupes: r.dupes, error: r.error };
}

/** Quantity already recorded in Stock_Logs, keyed by order no. + item. */
function doneMap_(logs, type, field, canon) {
  const map = {};
  logs.forEach(function (l) {
    if (l.type !== type || !l[field]) return;
    const k = lower_(l[field]) + '|' + lower_(canon(l.product, ''));
    map[k] = (map[k] || 0) + l.qty;
  });
  return map;
}

/**
 * Groups sheet rows by order no. and item.
 * done = null: received and pending come from the sheet (Purchase FMS columns AK / AL).
 * done = map:  pending = qty − quantity already recorded in Stock_Logs.
 */
function groupOrders_(rows, noField, match, done, headOf) {
  const byNo = {};
  const list = [];

  rows.forEach(function (r) {
    const no = r[noField];
    if (!no) return;
    const key = lower_(no);
    let o = byNo[key];
    const head = headOf(r);
    if (!o) {
      o = { no: no, dateKey: r.dateKey, dateText: r.dateText, items: [], idx: {} };
      Object.keys(head).forEach(function (k) { o[k] = head[k]; });
      byNo[key] = o;
      list.push(o);
    } else {
      Object.keys(head).forEach(function (k) { if (!o[k] && head[k]) o[k] = head[k]; });
    }

    const it = match(r.item, r.desc);
    const name = it ? it.displayName : r.item;
    const ik = lower_(name);
    let line = o.idx[ik];
    if (!line) {
      line = { item: name, code: r.item, desc: r.desc, inInv: !!it, qty: 0, done: 0, pending: 0 };
      o.idx[ik] = line;
      o.items.push(line);
    }
    if (!line.desc && r.desc) line.desc = r.desc;
    line.qty += r.qty;

    if (!done) {
      const received = r.received === null ? 0 : r.received;
      const pending = r.pending !== null ? r.pending : Math.max(0, r.qty - received);
      line.done += received;
      line.pending += Math.max(0, pending);
    }
  });

  list.forEach(function (o) {
    let open = 0;
    o.items.forEach(function (line) {
      line.qty = r2_(line.qty);
      if (done) {
        line.done = r2_(done[lower_(o.no) + '|' + lower_(line.item)] || 0);
        line.pending = r2_(Math.max(0, line.qty - line.done));
      } else {
        line.done = r2_(line.done);
        line.pending = r2_(line.pending);
      }
      if (line.pending > 0) open++;
    });
    o.openItems = open;
    delete o.idx;
  });

  return list;
}

/**
 * Validates entered quantities against PO / PI pending.
 * Inward (PO): quantities are NOT limited by pending; only the order must exist
 *              and, for order-linked entries, the items must be on it.
 * Outward (PI): quantities must not exceed pending.
 * A line matches when the entered name equals the PO/PI product code, the
 * product description, or the Inventory SKU / item name for that line.
 * Returns an error message, or '' when valid.
 */
function checkOrderPending_(ss, txType, linkMode, orderNo, aggList, remarks) {
  if (!orderNo || (txType !== 'INWARD' && txType !== 'OUTWARD')) return '';
  const isIn = txType === 'INWARD';
  const linked = linkMode === (isIn ? 'PO' : 'PI');
  const sheetName = isIn ? 'Purchase FMS sheet' : 'PI sheet';

  const data = buildOrders_(readInventoryItems_(ss), readLogs_(ss), isIn ? 'PO' : 'PI', readClosedPOs_(ss));
  const info = isIn ? data.ext.po : data.ext.pi;
  if (!info || !info.ok) {
    return linked ? 'Could not verify pending quantity. The ' + sheetName + ' could not be read: ' + (info ? info.error : 'unknown error') : '';
  }

  const orders = isIn ? data.poOrders : data.piOrders;
  let order = null;
  for (let i = 0; i < orders.length; i++) {
    if (lower_(orders[i].no) === lower_(orderNo)) { order = orders[i]; break; }
  }
  if (!order) return linked ? orderNo + ' was not found in the ' + sheetName + '.' : '';
  if (isIn && order.closed) {
    return orderNo + ' is closed. Untick "Close this PO" before receiving more against it.';
  }

  const problems = [];
  const overReceipt = [];
  aggList.forEach(function (a) {
    const n = lower_(a.name);
    const sku = lower_(a.sku);
    let line = null;
    for (let i = 0; i < order.items.length; i++) {
      const L = order.items[i];
      if (lower_(L.item) === n || lower_(L.code) === n || lower_(L.desc) === n ||
          (sku && lower_(L.code) === sku) || (sku && lower_(L.item) === sku)) {
        line = L;
        break;
      }
    }
    if (!line) {
      if (linked) problems.push(a.name + ' is not on ' + orderNo);
      return;
    }
    if (!isIn && a.qty > line.pending + 0.0001) {
      problems.push(a.name + ' (entered ' + fmtNum_(a.qty) + ', pending ' + fmtNum_(line.pending) + ')');
    }
    if (isIn && linked && a.qty > line.pending + 0.0001) {
      overReceipt.push(a.name + ' (received ' + fmtNum_(a.qty) + ', pending ' + fmtNum_(line.pending) + ')');
    }
  });
  if (overReceipt.length && !String(remarks || '').trim()) {
    return 'Remarks are required when received qty is more than pending: ' + overReceipt.join('; ');
  }
  return problems.length ? 'Quantity exceeds pending on ' + orderNo + ': ' + problems.join('; ') : '';
}

/**
 * Outward: checks that a PO in the Purchase FMS sheet carries the given PI number
 * (PO sheet column C). Returns an error message, or '' when valid.
 */
function checkPoOnPi_(poNo, piNo) {
  const po = readExternal_(EXT.PO, QTY_ALIASES.PO, NEG_QTY.PO);
  if (!po.ok) return 'Could not verify the PO. The Purchase FMS sheet could not be read: ' + po.error;
  const rows = po.rows.filter(function (r) { return lower_(r.poNo) === lower_(poNo); });
  if (!rows.length) return poNo + ' was not found in the Purchase FMS sheet.';
  const linked = rows.some(function (r) { return lower_(r.orderNo) === lower_(piNo); });
  return linked ? '' : poNo + ' is not linked to PI ' + piNo + '.';
}

/**
 * Packed against PI: the PO must be raised against the PI, every item must be
 * on the PO, and packed qty must not exceed PO qty − qty already packed on that PO.
 * Returns an error message, or '' when valid.
 */
function checkPackedAgainstPo_(ss, piNo, poNo, aggList) {
  const data = buildOrders_(readInventoryItems_(ss), readLogs_(ss), 'PO', readClosedPOs_(ss));
  const info = data.ext.po;
  if (!info || !info.ok) return 'Could not verify the PO. The Purchase FMS sheet could not be read: ' + (info ? info.error : 'unknown error');

  const rows = data.poRows.filter(function (r) { return lower_(r.poNo) === lower_(poNo); });
  if (!rows.length) return poNo + ' was not found in the Purchase FMS sheet.';
  if (!rows.some(function (r) { return lower_(r.orderNo) === lower_(piNo); })) return poNo + ' is not linked to PI ' + piNo + '.';

  let po = null;
  for (let i = 0; i < data.poOrders.length; i++) {
    if (lower_(data.poOrders[i].no) === lower_(poNo)) { po = data.poOrders[i]; break; }
  }
  if (!po) return poNo + ' was not found in the Purchase FMS sheet.';

  const problems = [];
  aggList.forEach(function (a) {
    const n = lower_(a.name), sku = lower_(a.sku);
    let line = null;
    for (let i = 0; i < po.items.length; i++) {
      const L = po.items[i];
      if (lower_(L.item) === n || lower_(L.code) === n || lower_(L.desc) === n ||
          (sku && lower_(L.code) === sku) || (sku && lower_(L.item) === sku)) { line = L; break; }
    }
    if (!line) { problems.push(a.name + ' is not on ' + poNo); return; }
    const max = r2_(Math.max(0, line.qty - line.packed));
    if (a.qty > max + 0.0001) problems.push(a.name + ' (entered ' + fmtNum_(a.qty) + ', max ' + fmtNum_(max) + ')');
  });
  return problems.length ? 'Packed quantity exceeds the PO max on ' + poNo + ': ' + problems.join('; ') : '';
}

/**
 * Finds the Inventory item for a Product No (e.g. "C192").
 * Match order: exact name in Inventory column A or B, exact description,
 * then an Inventory name that starts with the code (e.g. "C192 - Steel Bowl").
 */
function makeInvMatcher_(items) {
  const lower = function (s) { return String(s || '').trim().toLowerCase(); };
  const exact = {};
  const list = [];
  items.forEach(function (it) {
    const names = [lower(it.sku), lower(it.customerItemName), lower(it.vendorItemName)].filter(function (n) { return n; });
    names.forEach(function (n) { if (!exact[n]) exact[n] = it; });
    list.push({ it: it, names: names });
  });
  const cache = {};
  return function (code, desc) {
    const c = lower(code), d = lower(desc);
    const ck = c + '||' + d;
    if (cache[ck] !== undefined) return cache[ck];
    let found = (c && exact[c]) || (d && exact[d]) || null;
    if (!found && c.length >= 2) {
      for (let i = 0; i < list.length && !found; i++) {
        for (let j = 0; j < list[i].names.length; j++) {
          const n = list[i].names[j];
          if (n.length > c.length && n.indexOf(c) === 0 && /[^a-z0-9]/.test(n.charAt(c.length))) { found = list[i].it; break; }
        }
      }
    }
    cache[ck] = found;
    return found;
  };
}

/** Reads an external sheet using the configured (or detected) columns. Never throws. */
function readExternal_(cfg, qtyAliases, negQty) {
  const res = { ok: false, rows: [], sheet: '', headerRow: 0, columns: {}, dupes: 0, error: '' };
  try {
    let ss;
    try {
      ss = SpreadsheetApp.openById(cfg.id);
    } catch (e) {
      throw new Error('cannot open file ' + cfg.id + ' — give this account view access (' + e.message + ')');
    }
    const sh = cfg.sheet ? ss.getSheetByName(cfg.sheet) : ss.getSheets()[0];
    if (!sh) throw new Error('tab "' + cfg.sheet + '" not found');
    res.sheet = sh.getName();

    const values = sh.getDataRange().getValues();
    if (!values.length) throw new Error('tab "' + res.sheet + '" is empty');

    let hr, map;
    if (cfg.headerRow > 0) {
      hr = cfg.headerRow;
      map = detectColumns_(values[hr - 1] || [], qtyAliases, negQty);
    } else {
      const best = findHeaderRow_(values, qtyAliases, negQty);
      hr = best.row;
      map = best.map;
    }
    EXT_FIELDS.forEach(function (f) {
      const L = cfg.cols && cfg.cols[f];
      if (L) map[f] = colIndex_(L);
    });
    if (map.item === undefined || map.qty === undefined) {
      throw new Error('item / qty column not found in tab "' + res.sheet + '". Set them in EXT config (cols.item, cols.qty).');
    }

    const headers = values[hr - 1] || [];
    EXT_FIELDS.forEach(function (f) {
      if (map[f] !== undefined) res.columns[f] = colLetter_(map[f]) + ' (' + String(headers[map[f]] || '').trim() + ')';
    });

    const get = function (row, f) {
      if (map[f] === undefined) return '';
      const v = row[map[f]];
      return String(v === null || v === undefined ? '' : v).trim();
    };
    const seenUid = {};
    for (let r = hr; r < values.length; r++) {
      const row = values[r];
      const item = get(row, 'item');
      const qty = num_(row[map.qty]);
      if (!item || !(qty > 0)) continue;
      const uid = get(row, 'uid');
      if (uid) {
        if (seenUid[uid]) { res.dupes++; continue; }
        seenUid[uid] = true;
      }
      const d = map.date === undefined ? null : dateInfo_(row[map.date]);
      res.rows.push({
        row: r + 1,
        orderNo: get(row, 'orderNo'),
        customer: get(row, 'customer'),
        vendor: get(row, 'vendor'),
        item: item,
        qty: qty,
        custPO: get(row, 'custPO'),
        desc: get(row, 'desc'),
        poNo: get(row, 'poNo'),
        received: map.received === undefined ? null : optNum_(row[map.received]),
        pending: map.pending === undefined ? null : optNum_(row[map.pending]),
        dateKey: d ? d.key : '',
        dateText: d ? d.text : ''
      });
    }
    res.headerRow = hr;
    res.ok = true;
  } catch (err) {
    res.error = err.message;
  }
  return res;
}

function findHeaderRow_(values, qtyAliases, negQty) {
  let best = { row: 1, map: {}, score: -1 };
  const lim = Math.min(values.length, 20);
  for (let r = 0; r < lim; r++) {
    const map = detectColumns_(values[r], qtyAliases, negQty);
    if (map.item === undefined || map.qty === undefined) continue;
    const score = Object.keys(map).length;
    if (score > best.score) best = { row: r + 1, map: map, score: score };
  }
  return best;
}

function hnorm_(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

/** Exact match first (in alias priority order), then longest "contains" match. */
function detectColumns_(headerCells, qtyAliases, negQty) {
  const h = (headerCells || []).map(hnorm_);
  const pairs = [];
  DETECT_FIELDS.forEach(function (f) {
    (f === 'qty' ? qtyAliases : EXT_ALIASES[f]).forEach(function (a) { pairs.push({ f: f, a: hnorm_(a) }); });
  });
  pairs.sort(function (x, y) { return y.a.length - x.a.length; });

  const map = {}, used = {};
  // exact match: alias list order = priority (e.g. "PI Date" before "Timestamp")
  DETECT_FIELDS.forEach(function (f) {
    const list = (f === 'qty' ? qtyAliases : EXT_ALIASES[f]).map(hnorm_);
    for (let a = 0; a < list.length && map[f] === undefined; a++) {
      for (let i = 0; i < h.length; i++) {
        if (!used[i] && h[i] === list[a]) { map[f] = i; used[i] = true; break; }
      }
    }
  });
  pairs.forEach(function (p) {
    if (map[p.f] !== undefined || p.a.length < 3) return;
    for (let i = 0; i < h.length; i++) {
      if (used[i] || !h[i]) continue;
      if ((' ' + h[i] + ' ').indexOf(' ' + p.a + ' ') === -1) continue;
      if (p.f === 'qty' && (negQty || []).some(function (n) { return (' ' + h[i] + ' ').indexOf(' ' + n + ' ') > -1; })) continue;
      map[p.f] = i; used[i] = true; return;
    }
  });
  return map;
}

function colIndex_(letters) {
  let n = 0;
  String(letters).toUpperCase().replace(/[^A-Z]/g, '').split('').forEach(function (c) { n = n * 26 + (c.charCodeAt(0) - 64); });
  return n - 1;
}

function colLetter_(i) {
  let s = '', n = i + 1;
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function dateInfo_(cell) {
  const p = function (n) { return String(n).padStart(2, '0'); };
  if (cell instanceof Date && !isNaN(cell.getTime())) {
    return { key: Utilities.formatDate(cell, TZ, 'yyyy-MM-dd'), text: Utilities.formatDate(cell, TZ, 'dd-MM-yyyy') };
  }
  const s = String(cell || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})/);
  if (m) return { key: m[3] + '-' + p(m[2]) + '-' + p(m[1]), text: p(m[1]) + '-' + p(m[2]) + '-' + m[3] };
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return { key: m[0], text: m[3] + '-' + m[2] + '-' + m[1] };
  return { key: '', text: s };
}

function mergeNames_() {
  const seen = {}, out = [];
  for (let a = 0; a < arguments.length; a++) {
    (arguments[a] || []).forEach(function (v) {
      const s = String(v || '').trim();
      const k = s.toLowerCase();
      if (s && !seen[k]) { seen[k] = true; out.push(s); }
    });
  }
  return out.sort(function (x, y) { return x.localeCompare(y); });
}

/* ================================================================== */
/*  WRITE                                                              */
/* ================================================================== */
function saveStockEntry(payload) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (e) {
    return { status: 'error', message: 'Server is busy. Please try again in a few seconds.' };
  }

  try {
    payload = payload || {};
    const txType = String(payload.txType || '').toUpperCase();
    if (TX_TYPES.indexOf(txType) === -1) return fail_('Unknown transaction type.');

    const s = function (k) { return String(payload[k] || '').trim(); };
    const location = s('location');
    if (!location) return fail_('Step 1: please select a location.');
    if (!s('remarks')) return fail_('Remarks are required. Enter vehicle no., challan no. or notes.');

    const linkMode = String(payload.linkMode || '').toUpperCase();
    const isLinked = (txType === 'INWARD' && linkMode === 'PO') || (txType === 'OUTWARD' && linkMode === 'PI') ||
      (txType === 'PACKED' && linkMode === 'PI');
    const required = isLinked ? REQUIRED_FIELDS_LINKED[txType] : REQUIRED_FIELDS[txType];
    const missing = required.filter(function (k) { return !s(k); });
    if (missing.length) return fail_('Missing required field(s): ' + missing.join(', '));
    if (txType === 'TRANSFER' && s('fromUnit') === s('toUnit')) {
      return fail_('Transfer: source and destination unit cannot be the same.');
    }

    const items = [];
    (payload.items || []).forEach(function (it) {
      const name = String(it.productName || '').trim();
      const qty = parseFloat(it.qty);
      if (name && qty > 0) {
        items.push({
          name: name,
          qty: qty,
          sku: String(it.sku || '').trim(),
          custName: String(it.customerItemName || '').trim(),
          vendName: String(it.vendorItemName || '').trim()
        });
      }
    });
    if (!items.length) return fail_('No valid product / quantity entered.');

    const ss = getDatabase_();
    ensureSetup_(ss);
    const inv = ss.getSheetByName(SH.INV);
    const logsSheet = ss.getSheetByName(SH.LOGS);

    const index = buildInventoryIndex_(inv);
    const agg = {};
    items.forEach(function (it) {
      const key = it.name.toLowerCase();
      if (!agg[key]) {
        agg[key] = {
          name: it.name, qty: 0, sku: it.sku, custName: it.custName, vendName: it.vendName,
          // Match by name first, then by SKU code (so a PO description still finds the right Inventory row)
          row: index.map[key] || (it.sku && index.map[it.sku.toLowerCase()]) || null
        };
      }
      agg[key].qty += it.qty;
    });
    const aggList = Object.keys(agg).map(function (k) { return agg[k]; });

    if (txType === 'OUTWARD' && BLOCK_NEGATIVE_STOCK) {
      const stockByRow = {};
      readInventoryItems_(ss, readLogs_(ss)).forEach(function (it) { stockByRow[it.rowIndex] = it.availableStock; });
      const problems = [];
      aggList.forEach(function (a) {
        const avail = a.row ? (stockByRow[a.row] || 0) : 0;
        if (a.qty > avail) problems.push(a.name + ' (requested ' + fmtNum_(a.qty) + ', available ' + fmtNum_(avail) + ')');
      });
      if (problems.length) return fail_('Not enough stock: ' + problems.join('; '));
    }

    const pendingError = checkOrderPending_(ss, txType, linkMode,
      txType === 'INWARD' ? s('vendorPONo') : s('customerOrderNo'), aggList, s('remarks'));
    if (pendingError) return fail_(pendingError);

    // Outward against PI: the PO picked in step 5 must be raised against the same PI
    if (txType === 'OUTWARD' && isLinked && s('vendorPONo')) {
      const poError = checkPoOnPi_(s('vendorPONo'), s('customerOrderNo'));
      if (poError) return fail_(poError);
    }

    // Packed against PI: PO must belong to the PI and qty must stay within the PO max
    if (txType === 'PACKED' && isLinked) {
      const packError = checkPackedAgainstPo_(ss, s('customerOrderNo'), s('vendorPONo'), aggList);
      if (packError) return fail_(packError);
    }

    const created = [];
    const warnings = [];
    const stamp = Utilities.formatDate(new Date(), TZ, 'dd-MM-yyyy HH:mm');

    if (s('customerName')) {
      if (addMasterIfNew_(ss.getSheetByName(SH.CUST), s('customerName'), [], stamp)) created.push('New customer: ' + s('customerName'));
    }
    if (s('vendorName')) {
      if (addMasterIfNew_(ss.getSheetByName(SH.VEND), s('vendorName'), [], stamp)) created.push('New vendor: ' + s('vendorName'));
    }
    if (s('customerOrderNo')) {
      if (addMasterIfNew_(ss.getSheetByName(SH.CORD), s('customerOrderNo'), [s('customerName')], stamp)) created.push('New customer order no.: ' + s('customerOrderNo'));
    }
    if (s('vendorPONo')) {
      if (addMasterIfNew_(ss.getSheetByName(SH.VPO), s('vendorPONo'), [s('vendorName')], stamp)) created.push('New vendor PO no.: ' + s('vendorPONo'));
    }
    aggList.forEach(function (a) {
      if (a.row) return;
      a.supplier = s('vendorName');
      a.row = createInventoryRow_(inv, a, index);
      created.push('New product added to Inventory: ' + a.name);
    });

    const now = new Date();
    const voucherNo = VOUCHER_PREFIX + '-' + Utilities.formatDate(now, TZ, 'yyMMdd-HHmmss');
    const fromUnit = txType === 'TRANSFER' ? s('fromUnit') : location;
    const toUnit = txType === 'TRANSFER' ? s('toUnit') : '';

    const rows = items.map(function (it) {
      const a = agg[it.name.toLowerCase()];
      // Always store the canonical item name (SKU code), never a description
      const itemName = (a && index.display[a.row]) || it.name;
      return [
        now, voucherNo, fromUnit, toUnit, txType,
        s('customerName'), s('vendorName'), itemName,
        s('customerOrderNo'), s('vendorPONo'), it.qty, s('remarks')
      ];
    });
    const startRow = logsSheet.getLastRow() + 1;
    logsSheet.getRange(startRow, 1, rows.length, LOG_COLS).setValues(rows);
    logsSheet.getRange(startRow, 1, rows.length, 1).setNumberFormat('dd-MM-yyyy HH:mm:ss');

    SpreadsheetApp.flush();

    // Inward against a PO: once everything on it is received, close the PO automatically
    // The entry is already saved at this point, so a failure here must not be reported as a failed save
    if (txType === 'INWARD' && s('vendorPONo')) {
      try {
        const poOrders = buildOrders_(readInventoryItems_(ss), readLogs_(ss), 'PO', readClosedPOs_(ss)).poOrders;
        let po = null;
        for (let i = 0; i < poOrders.length; i++) {
          if (lower_(poOrders[i].no) === lower_(s('vendorPONo'))) { po = poOrders[i]; break; }
        }
        if (po && !po.closed && po.openItems === 0) {
          writePoClosed_(ss, po.no, true);
          SpreadsheetApp.flush();
          created.push('PO closed (fully received): ' + po.no);
        }
      } catch (closeErr) {
        warnings.push('Entry saved, but the PO could not be closed automatically: ' + closeErr.message +
          '. Tick "Close this PO" manually if needed.');
      }
    }

    return {
      status: 'success',
      voucherNo: voucherNo,
      itemCount: rows.length,
      created: created,
      warnings: warnings,
      message: 'Stock movement recorded.'
    };
  } catch (err) {
    return { status: 'error', message: err.message };
  } finally {
    lock.releaseLock();
  }
}

/* ================================================================== */
/*  HELPERS                                                            */
/* ================================================================== */
function fail_(msg) { return { status: 'error', message: msg }; }

/* ================================================================== */
/*  PO CLOSE / REOPEN                                                  */
/* ================================================================== */
const PO_STATUS_SHEET = 'PO_Status';

/** Returns the PO_Status sheet, creating it (with headers) on first use. */
function getPoStatusSheet_(ss) {
  let sh = ss.getSheetByName(PO_STATUS_SHEET);
  if (!sh) {
    sh = ss.insertSheet(PO_STATUS_SHEET);
    styleHeader_(sh.getRange(1, 1, 1, 3).setValues([['PO No', 'Closed', 'Updated On']]));
    sh.setFrozenRows(1);
    sh.setColumnWidth(1, 180);
  }
  return sh;
}

/** Writes the closed flag for a PO (no locking; callers hold it). */
function writePoClosed_(ss, poNo, closed) {
  const no = String(poNo || '').trim();
  const sh = getPoStatusSheet_(ss);
  const flag = !!closed;
  const stamp = Utilities.formatDate(new Date(), TZ, 'dd-MM-yyyy HH:mm');
  let row = 0;
  const last = sh.getLastRow();
  if (last >= 2) {
    const vals = sh.getRange(2, 1, last - 1, 1).getValues();
    for (let i = 0; i < vals.length; i++) {
      if (lower_(vals[i][0]) === lower_(no)) { row = i + 2; break; }
    }
  }
  if (row) {
    sh.getRange(row, 2, 1, 2).setValues([[flag, stamp]]);
  } else {
    sh.getRange(last + 1, 1, 1, 3).setValues([[no, flag, stamp]]);
  }
}

/** PO numbers the user has closed, keyed by lowercase PO no. */
function readClosedPOs_(ss) {
  const map = {};
  const sh = ss.getSheetByName(PO_STATUS_SHEET);
  if (!sh || sh.getLastRow() < 2) return map;
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) {
    const k = lower_(r[0]);
    if (k && (r[1] === true || String(r[1]).toUpperCase() === 'TRUE')) map[k] = true;
  });
  return map;
}

/** Called from the web app: closes (closed = true) or reopens (false) a vendor PO. */
function setPurchaseOrderClosed(poNo, closed) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (e) {
    return { status: 'error', message: 'Server is busy. Please try again in a few seconds.' };
  }

  try {
    const no = String(poNo || '').trim();
    if (!no) return fail_('PO no. is required.');

    const ss = getDatabase_();
    ensureSetup_(ss);
    writePoClosed_(ss, no, closed);
    SpreadsheetApp.flush();

    return { status: 'success', message: closed ? 'PO closed.' : 'PO reopened.' };
  } catch (err) {
    return { status: 'error', message: err.message };
  } finally {
    lock.releaseLock();
  }
}

/* ================================================================== */
/*  VENDORS: details, rename, delete, vendor ↔ item map               */
/* ================================================================== */

// Vendors sheet columns. Columns A–B are unchanged so new vendors added on save still fit.
const VENDOR_HEADERS = ['Vendor Name', 'Added On', 'Contact Person', 'Phone', 'Email', 'GST No', 'Address', 'City'];
const VENDOR_KEYS    = ['name', 'addedOn', 'contact', 'phone', 'email', 'gst', 'address', 'city'];
const VMAP_SHEET     = 'Vendor_Items';
const VMAP_HEADERS   = ['Vendor Name', 'Item (SKU / name)', 'Added On'];

/** Vendors sheet with the detail columns added to row 1 when missing. */
function getVendorSheet_(ss) {
  const sh = ss.getSheetByName(SH.VEND);
  const cur = sh.getRange(1, 1, 1, VENDOR_HEADERS.length).getDisplayValues()[0];
  const missing = VENDOR_HEADERS.some(function (h, i) { return !String(cur[i] || '').trim(); });
  if (missing) {
    const row = VENDOR_HEADERS.map(function (h, i) { return String(cur[i] || '').trim() || h; });
    styleHeader_(sh.getRange(1, 1, 1, row.length).setValues([row]));
  }
  return sh;
}

/** Vendor_Items sheet (vendor ↔ item map), created on first use. */
function getVendorMapSheet_(ss) {
  let sh = ss.getSheetByName(VMAP_SHEET);
  if (!sh) {
    sh = ss.insertSheet(VMAP_SHEET);
    styleHeader_(sh.getRange(1, 1, 1, VMAP_HEADERS.length).setValues([VMAP_HEADERS]));
    sh.setFrozenRows(1);
    sh.setColumnWidth(1, 260);
    sh.setColumnWidth(2, 260);
  }
  return sh;
}

function readVendorRows_(sh) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  const out = [];
  sh.getRange(2, 1, last - 1, VENDOR_HEADERS.length).getValues().forEach(function (r, i) {
    const name = String(r[0] || '').trim();
    if (!name) return;
    const v = { row: i + 2 };
    VENDOR_KEYS.forEach(function (k, j) {
      const c = r[j];
      v[k] = c instanceof Date ? Utilities.formatDate(c, TZ, 'dd-MM-yyyy HH:mm') : String(c === null || c === undefined ? '' : c).trim();
    });
    out.push(v);
  });
  return out;
}

function readVendorMap_(sh) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, 3).getValues()
    .map(function (r) { return { vendor: String(r[0] || '').trim(), item: String(r[1] || '').trim(), addedOn: r[2] }; })
    .filter(function (m) { return m.vendor && m.item; });
}

function vendorPayload_(ss) {
  return {
    vendors: readVendorRows_(getVendorSheet_(ss)).map(function (v) { delete v.row; return v; }),
    map: readVendorMap_(getVendorMapSheet_(ss)).map(function (m) { return { vendor: m.vendor, item: m.item }; })
  };
}

/** Called from the Vendors tab: vendor details and the vendor ↔ item map. */
function getVendorData() {
  try {
    const ss = getDatabase_();
    ensureSetup_(ss);
    const data = vendorPayload_(ss);
    data.status = 'success';
    return data;
  } catch (err) {
    return { status: 'error', message: err.message };
  }
}

/** Replaces `from` with `to` in one column (rows 2+). Returns the number of cells changed. */
function renameInColumn_(sh, col, from, to) {
  if (!sh || sh.getLastRow() < 2 || sh.getLastColumn() < col) return 0;
  const rng = sh.getRange(2, col, sh.getLastRow() - 1, 1);
  const vals = rng.getValues();
  let n = 0;
  vals.forEach(function (r) {
    if (lower_(r[0]) === lower_(from)) { r[0] = to; n++; }
  });
  if (n) rng.setValues(vals);
  return n;
}

/**
 * Adds or edits a vendor.
 * p: { originalName, name, contact, phone, email, gst, address, city, updateLogs }
 * On rename the vendor's item map always follows; with updateLogs the name is
 * also changed in Stock_Logs (Vendor Name) and Vendor_POs.
 */
function saveVendor(p) {
  const lock = LockService.getScriptLock();
  try { lock.waitLock(20000); } catch (e) { return fail_('Server is busy. Please try again in a few seconds.'); }
  try {
    p = p || {};
    const t = function (k) { return String(p[k] || '').trim(); };
    const name = t('name');
    const orig = t('originalName');
    if (!name) return fail_('Vendor name is required.');

    const ss = getDatabase_();
    ensureSetup_(ss);
    const sh = getVendorSheet_(ss);
    const rows = readVendorRows_(sh);
    const origRec = orig ? rows.find(function (v) { return lower_(v.name) === lower_(orig); }) : null;
    const dup = rows.find(function (v) { return lower_(v.name) === lower_(name); });
    if (dup && dup !== origRec) return fail_('A vendor named "' + dup.name + '" already exists.');

    const stamp = Utilities.formatDate(new Date(), TZ, 'dd-MM-yyyy HH:mm');
    const values = [name, origRec ? origRec.addedOn : stamp, t('contact'), t('phone'), t('email'), t('gst').toUpperCase(), t('address'), t('city')];
    if (origRec) sh.getRange(origRec.row, 1, 1, values.length).setValues([values]);
    else sh.getRange(sh.getLastRow() + 1, 1, 1, values.length).setValues([values]);

    const notes = [];
    if (orig && orig !== name) {
      const m = renameInColumn_(getVendorMapSheet_(ss), 1, orig, name);
      if (m) notes.push(m + ' item mapping(s) moved to the new name.');
      if (p.updateLogs) {
        const l = renameInColumn_(ss.getSheetByName(SH.LOGS), 7, orig, name);
        const v = renameInColumn_(ss.getSheetByName(SH.VPO), 2, orig, name);
        notes.push(l + ' ledger entr' + (l === 1 ? 'y' : 'ies') + ' and ' + v + ' vendor PO record(s) updated.');
      }
    }
    SpreadsheetApp.flush();
    const data = vendorPayload_(ss);
    return { status: 'success', message: origRec ? 'Vendor updated.' : 'Vendor added.', notes: notes, renamedLogs: !!(orig && orig !== name && p.updateLogs), data: data };
  } catch (err) {
    return fail_(err.message);
  } finally {
    lock.releaseLock();
  }
}

/** Removes a vendor and its item map. Ledger entries keep the vendor name. */
function deleteVendor(name) {
  const lock = LockService.getScriptLock();
  try { lock.waitLock(20000); } catch (e) { return fail_('Server is busy. Please try again in a few seconds.'); }
  try {
    const n = String(name || '').trim();
    if (!n) return fail_('Vendor name is required.');
    const ss = getDatabase_();
    ensureSetup_(ss);
    const sh = getVendorSheet_(ss);
    const rec = readVendorRows_(sh).find(function (v) { return lower_(v.name) === lower_(n); });
    if (!rec) return fail_('"' + n + '" is not in the Vendors master.');
    sh.deleteRow(rec.row);
    const removed = writeVendorItems_(ss, n, []);
    SpreadsheetApp.flush();
    return { status: 'success', message: 'Vendor deleted.', notes: removed ? [removed + ' item mapping(s) removed.'] : [], data: vendorPayload_(ss) };
  } catch (err) {
    return fail_(err.message);
  } finally {
    lock.releaseLock();
  }
}

/** Replaces a vendor's item list in Vendor_Items. Returns the number of old rows removed. */
function writeVendorItems_(ss, vendor, items) {
  const sh = getVendorMapSheet_(ss);
  const all = readVendorMap_(sh);
  const keep = all.filter(function (m) { return lower_(m.vendor) !== lower_(vendor); });
  const removed = all.length - keep.length;
  const stamp = Utilities.formatDate(new Date(), TZ, 'dd-MM-yyyy HH:mm');
  const prev = {};
  all.forEach(function (m) { if (lower_(m.vendor) === lower_(vendor)) prev[lower_(m.item)] = m.addedOn; });
  const seen = {};
  (items || []).forEach(function (it) {
    const s = String(it || '').trim();
    if (!s || seen[lower_(s)]) return;
    seen[lower_(s)] = true;
    keep.push({ vendor: vendor, item: s, addedOn: prev[lower_(s)] || stamp });
  });
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 3).clearContent();
  if (keep.length) sh.getRange(2, 1, keep.length, 3).setValues(keep.map(function (m) { return [m.vendor, m.item, m.addedOn]; }));
  return removed;
}

/** Called from the Vendors tab: saves the full item list mapped to one vendor. */
function saveVendorItems(vendor, items) {
  const lock = LockService.getScriptLock();
  try { lock.waitLock(20000); } catch (e) { return fail_('Server is busy. Please try again in a few seconds.'); }
  try {
    const v = String(vendor || '').trim();
    if (!v) return fail_('Vendor name is required.');
    const ss = getDatabase_();
    ensureSetup_(ss);
    // A vendor that only appears in the PO sheet is added to the master first
    const sh = getVendorSheet_(ss);
    const notes = [];
    if (!readVendorRows_(sh).some(function (r) { return lower_(r.name) === lower_(v); })) {
      addMasterIfNew_(sh, v, [], Utilities.formatDate(new Date(), TZ, 'dd-MM-yyyy HH:mm'));
      notes.push(v + ' added to the Vendors master.');
    }
    writeVendorItems_(ss, v, items);
    SpreadsheetApp.flush();
    return { status: 'success', message: 'Item mapping saved.', notes: notes, data: vendorPayload_(ss) };
  } catch (err) {
    return fail_(err.message);
  } finally {
    lock.releaseLock();
  }
}

function lower_(v) { return String(v || '').trim().toLowerCase(); }

/** Number from a cell, or null when the cell is blank. */
function optNum_(v) {
  if (v === '' || v === null || v === undefined) return null;
  return num_(v);
}

/** Number from a cell; handles "1,200" style text too. */
function num_(v) {
  if (typeof v === 'number') return isNaN(v) ? 0 : v;
  const n = parseFloat(String(v === null || v === undefined ? '' : v).replace(/,/g, ''));
  return isNaN(n) ? 0 : n;
}

function r2_(n) { return Math.round((Number(n) || 0) * 100) / 100; }

function fmtNum_(n) { return String(Math.round(n * 100) / 100); }

function tsInfo_(cell) {
  if (cell instanceof Date) {
    return {
      text: Utilities.formatDate(cell, TZ, 'dd-MM-yyyy HH:mm'),
      key: Utilities.formatDate(cell, TZ, 'yyyy-MM-dd')
    };
  }
  const s = String(cell || '').trim();
  let m = s.match(/^(\d{2})-(\d{2})-(\d{4})/);
  if (m) return { text: s, key: m[3] + '-' + m[2] + '-' + m[1] };
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return { text: s, key: m ? m[0] : '' };
}

function addMasterIfNew_(sheet, value, extra, stamp) {
  const key = value.toLowerCase();
  const last = sheet.getLastRow();
  if (last >= 2) {
    const vals = sheet.getRange(2, 1, last - 1, 1).getValues();
    for (let i = 0; i < vals.length; i++) {
      if (String(vals[i][0] || '').trim().toLowerCase() === key) return false;
    }
  }
  sheet.getRange(last + 1, 1, 1, 1 + extra.length + 1).setValues([[value].concat(extra).concat([stamp])]);
  return true;
}

/**
 * Maps SKU code, customer item name and vendor item name (lowercase) to the Inventory row.
 * display[row] = canonical item name = SKU code, falling back to the names.
 */
function buildInventoryIndex_(inv) {
  const cols = invColumns_(inv);
  const map = {};
  const display = {};
  let lastNamedRow = INV_FIRST_ROW - 1;
  const last = inv.getLastRow();
  if (last >= INV_FIRST_ROW) {
    const data = inv.getRange(INV_FIRST_ROW, 1, last - INV_FIRST_ROW + 1, cols.lastCol).getValues();
    data.forEach(function (r, i) {
      const row = INV_FIRST_ROW + i;
      const v = function (k) { return cols[k] ? String(r[cols[k] - 1] || '').trim() : ''; };
      const names = [v('sku'), v('custName'), v('vendName')];
      if (!names[0] && !names[1] && !names[2]) return;
      lastNamedRow = row;
      display[row] = names[0] || names[1] || names[2];
      names.forEach(function (n) {
        const k = n.toLowerCase();
        if (k && !map[k]) map[k] = row;
      });
    });
  }
  return { map: map, display: display, lastNamedRow: lastNamedRow, cols: cols };
}

/**
 * Columns filled by a single array formula (ARRAYFORMULA, FILTER, QUERY, MAP, BYROW, {...})
 * placed in the header rows or the first item row. Returns { columnNumber: true }.
 */
function arrayFormulaColumns_(sheet, lastItemRow, lastCol) {
  const cols = {};
  const re = /ARRAYFORMULA|FILTER\(|QUERY\(|SORT\(|UNIQUE\(|BYROW\(|MAP\(|SCAN\(|SEQUENCE\(|^=\s*\{/i;
  const top = sheet.getRange(1, 1, INV_FIRST_ROW, lastCol).getFormulas();
  const last = lastItemRow >= INV_FIRST_ROW
    ? sheet.getRange(lastItemRow, 1, 1, lastCol).getFormulas()[0] : [];
  top.forEach(function (row, r) {
    row.forEach(function (fx, i) {
      if (!fx || !re.test(fx)) return;
      if (r + 1 < INV_FIRST_ROW || lastItemRow === INV_FIRST_ROW || !last[i]) cols[i + 1] = true;
    });
  });
  return cols;
}

/**
 * Adds a new item row below the last item and fills SKU Code, Customer Item Name,
 * Vendor Item Name, Category, Opening Stock and Vendor Name. Formulas are copied from the previous item row.
 * a: { name, sku, custName, vendName, supplier }
 */
function createInventoryRow_(inv, a, index) {
  const c = index.cols;
  const newRow = index.lastNamedRow + 1;
  const formulaCols = {};

  // Cells filled by an array formula, or already holding a formula / value, are never written,
  // because writing there breaks the array formula with a #REF! error.
  const arrayCols = arrayFormulaColumns_(inv, index.lastNamedRow, c.lastCol);
  const target = inv.getRange(newRow, 1, 1, c.lastCol);
  const curFx = target.getFormulas()[0];
  const curVal = target.getValues()[0];
  const blocked = function (col) {
    const v = curVal[col - 1];
    return !!(arrayCols[col] || curFx[col - 1] || (v !== '' && v !== null));
  };

  if (index.lastNamedRow >= INV_FIRST_ROW) {
    const src = inv.getRange(index.lastNamedRow, 1, 1, c.lastCol).getFormulasR1C1()[0];
    src.forEach(function (fx, i) {
      const col = i + 1;
      if (!fx || String(fx).charAt(0) !== '=') return;
      formulaCols[col] = true;
      if (!blocked(col)) inv.getRange(newRow, col).setFormulaR1C1(fx);
    });
  }

  const sku = a.sku || '';
  const custName = a.custName || a.name;
  const vendName = a.vendName || '';
  const put = function (col, value) {
    if (col && !formulaCols[col] && !blocked(col)) inv.getRange(newRow, col).setValue(value);
  };
  put(c.sku, sku);
  put(c.custName, custName);
  put(c.vendName, vendName);
  put(c.category, 'GENERAL');
  put(c.opening, 0);
  put(c.supplier, a.supplier || '');

  [a.name, sku, custName, vendName].forEach(function (k) {
    k = String(k || '').trim().toLowerCase();
    if (k && !index.map[k]) index.map[k] = newRow;
  });
  // Canonical name is the SKU code when present, otherwise the name typed
  index.display[newRow] = sku || custName || vendName;
  index.lastNamedRow = newRow;
  return newRow;
}