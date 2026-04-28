/**
 * =============================================================================
 * SHOPIFY SESSIONS → GOOGLE SHEETS  |  Google Apps Script
 * =============================================================================
 * 
 * This script automates the retrieval of Shopify Session/Traffic data using 
 * ShopifyQL. It's designed for stores that need detailed traffic analytics 
 * (UTMs, Referrers, Channels) directly in Google Sheets for custom attribution 
 * modeling or BI dashboards.
 * 
 * KEY FEATURES:
 * - Smart Backfilling: Resumes from where it left off if it hits a timeout.
 * - Bot Filtering: Automatically excludes Headless Chrome/Bot traffic.
 * - Attribution Mapping: Combines Shopify's medium and source into a cleaner 'combined_medium'.
 * - Deduplication: Uses an upsert logic to ensure data stays clean and unique.
 * 
 * =============================================================================
 */

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 1: CONFIGURATION
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Edit the values below to connect your store.
 */
var CONFIG = {
  // Your Shopify subdomain (e.g., "my-store" for my-store.myshopify.com)
  SHOP:           "tonewear",
  
  // Your Shopify Admin API token (Requires 'read_reports' scope)
  ACCESS_TOKEN:   "shp09be24",
  
  // Shopify API Version (2024-04 or later recommended for ShopifyQL)
  API_VERSION:    "2026-01",
  
  // Your store's local timezone
  TIMEZONE:       "America/New_York",
  
  // Destination sheet and log tab names
  SHEET_NAME:     "Sessions",
  LOG_SHEET_NAME: "Sessions_Log",
  
  // Backfill Settings
  BACKFILL_START: "2022-01-01", // Start date for the very first run
  CHUNK_DAYS:     7,            // How many days to pull in one go (keep under 31)
  
  // Performance & API Limits
  PAGE_SIZE:      500,          // Max rows per API page (max 1000)
  ROWS_PER_FLUSH: 500,          // Batch size for sheet writes
  MAX_RETRIES:    8,            // Retries for failed network requests
  RETRY_BASE_MS:  2000,         // Wait time between retries
};

// Internal API endpoint construction
CONFIG.ENDPOINT = "https://" + CONFIG.SHOP + ".myshopify.com/admin/api/" + CONFIG.API_VERSION + "/graphql.json";

// Shared timezone cache to avoid redundant spreadsheet calls
var _ssTimezone = null;
function _getSheetTimezone() {
  if (!_ssTimezone) {
    _ssTimezone = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  }
  return _ssTimezone;
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 2: DATA STRUCTURE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Defines the columns saved to the sheet.
 */
var COLUMNS = [
  "date",
  "sessions",
  "traffic_type",
  "referring_channel",
  "combined_medium",
  "referrer_domain",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "last_updated",
];

/**
 * These columns are used to determine if a row is a duplicate.
 * If these match, we update the existing row's session count.
 */
var KEY_COLS = [
  "date", "traffic_type", "referring_channel", "combined_medium",
  "referrer_domain", "utm_source", "utm_medium", "utm_campaign",
  "utm_term", "utm_content",
];

// =============================================================================
// SECTION 3: VALIDATION
// =============================================================================

/**
 * Basic sanity check for the CONFIG block.
 */
function _validateConfig() {
  if (!CONFIG.SHOP || CONFIG.SHOP.trim() === "") {
    throw new Error("Missing SHOP subdomain.");
  }
  if (!CONFIG.ACCESS_TOKEN || CONFIG.ACCESS_TOKEN.length < 15) {
    throw new Error("Invalid or missing ACCESS_TOKEN. Needs 'read_reports' scope.");
  }
}

// =============================================================================
// SECTION 4: MAIN RUNNERS
// =============================================================================

/**
 * The main backfill function. It handles historical data in chunks and
 * saves its progress (cursor) so it can resume after timeouts.
 */
function runBackfill() {
  try { _validateConfig(); } catch(e) {
    Logger.log("Config error: " + e.message);
    try { SpreadsheetApp.getUi().alert("Configuration error:\n\n" + e.message); } catch(ui) {}
    return;
  }

  var t0       = Date.now();
  var ss       = SpreadsheetApp.getActiveSpreadsheet();
  var sheet    = _getOrCreateSheet(ss, CONFIG.SHEET_NAME);
  var logSheet = _getOrCreateLogSheet(ss, CONFIG.LOG_SHEET_NAME);
  var props    = PropertiesService.getScriptProperties();

  // Pick up where we left off, or start from the beginning
  var cursorStr = props.getProperty("SESSIONS_CURSOR") ||
                  props.getProperty("SESSIONS_LAST_COMPLETED") ||
                  CONFIG.BACKFILL_START;
  
  var endDate   = _addDays(_today(), -1); // Usually sync up to yesterday
  var endStr    = _fmt(endDate);

  if (_parseDate(cursorStr) > endDate) {
    _log(logSheet, "BACKFILL", "SKIP", "Already up to date.");
    try { SpreadsheetApp.getUi().alert("Already up to date through " + endStr + "."); } catch(ui) {}
    return;
  }

  _log(logSheet, "BACKFILL", "START", "cursor=" + cursorStr + "  end=" + endStr);

  // Divide the date range into manageable chunks
  var chunks = _buildChunks(_parseDate(cursorStr), endDate);

  // For small runs, we can just append. For large runs, we use an index for fast upserts.
  var isSingleChunk = chunks.length === 1;
  var sheetIndex    = isSingleChunk ? null : _buildSheetIndex(sheet);

  var totalWritten = 0;

  for (var i = 0; i < chunks.length; i++) {
    // Safety check: Pause if we're close to the 6-minute Apps Script limit
    if (Date.now() - t0 > 4.5 * 60 * 1000) {
      var nextCursor = _fmt(chunks[i].from);
      props.setProperty("SESSIONS_CURSOR", nextCursor);
      _log(logSheet, "BACKFILL", "PAUSED", "Progress saved at " + nextCursor);
      try {
        SpreadsheetApp.getUi().alert("Paused for timeout. Rows written: " + totalWritten + ". Run again to continue.");
      } catch(ui) {}
      return;
    }

    var chunk = chunks[i];
    var label = _fmt(chunk.from) + " → " + _fmt(chunk.to);

    try {
      _log(logSheet, "BACKFILL", "CHUNK", "[" + (i + 1) + "/" + chunks.length + "] " + label);

      var rows = _fetchChunk(chunk.from, chunk.to, logSheet);

      if (rows.length > 0) {
        var result;
        if (isSingleChunk) {
          result = _appendRows(sheet, rows);
        } else {
          result = _upsertRows(sheet, rows, sheetIndex);
          sheetIndex = result.index; // Update our local index for the next chunk
        }
        totalWritten += result.count;
      }

      // Move the cursor forward after a successful chunk
      props.setProperty("SESSIONS_CURSOR", _fmt(_addDays(chunk.to, 1)));

    } catch (e) {
      _log(logSheet, "BACKFILL", "ERROR", label + " | " + e.message);
      throw e;
    }

    Utilities.sleep(300); // Breathe between chunks
  }

  // Cleanup after successful completion
  props.setProperty("SESSIONS_LAST_COMPLETED", _fmt(_addDays(endDate, 1)));
  props.deleteProperty("SESSIONS_CURSOR");
  _log(logSheet, "BACKFILL", "COMPLETE", "Total: " + totalWritten);
  
  try { SpreadsheetApp.getUi().alert("✅ Backfill Complete!"); } catch(ui) {}
}

/**
 * Resets the sync pointer. Use this if you want to re-run the entire history.
 */
function resetBackfillCursor() {
  var props = PropertiesService.getScriptProperties();
  props.deleteProperty("SESSIONS_CURSOR");
  props.deleteProperty("SESSIONS_LAST_COMPLETED");
  try {
    SpreadsheetApp.getUi().alert("Cursor cleared. Next run will start from " + CONFIG.BACKFILL_START);
  } catch(ui) {}
}

/**
 * Sets up the daily automation to run at 5 AM.
 */
function createDailyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === "runBackfill") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("runBackfill")
    .timeBased().everyDays(1).atHour(5)
    .inTimezone(CONFIG.TIMEZONE).create();
  try {
    SpreadsheetApp.getUi().alert("✅ Daily 5 AM trigger active.");
  } catch(ui) {}
}

// =============================================================================
// SECTION 5: PAGINATION ENGINE
// =============================================================================

/**
 * Fetches all pages for a specific date range.
 */
function _fetchChunk(fromDate, toDate, logSheet) {
  var allRows   = [];
  var offset    = 0;

  while (true) {
    var result = _fetchPage(_fmt(fromDate), _fmt(toDate), offset);
    
    if (result.rawCount === 0) break;
    
    allRows = allRows.concat(result.transformed);
    
    // Shopify returns PAGE_SIZE rows if there's potentially more data
    if (result.rawCount < CONFIG.PAGE_SIZE) break;
    
    _log(logSheet, "PAGINATE", "INFO", "Offset " + offset + " reached. Fetching next page...");
    
    offset += CONFIG.PAGE_SIZE;
    Utilities.sleep(500);
  }

  // Merge duplicates found across different pages of the same chunk
  return _mergeByKey(allRows);
}

// =============================================================================
// SECTION 6: API HANDLER
// =============================================================================

/**
 * Executes a single ShopifyQL Query.
 */
function _fetchPage(sinceStr, untilStr, offset) {
  // We group by almost everything to ensure granular data
  var shopifyQL =
    "FROM sessions " +
    "SHOW sessions, traffic_type, referring_channel, referring_medium, " +
    "referrer_source, referrer_domain, utm_source, utm_medium, " +
    "utm_campaign, utm_term, utm_content, session_device_browser " +
    "GROUP BY day, traffic_type, referring_channel, referring_medium, " +
    "referrer_source, referrer_domain, utm_source, utm_medium, " +
    "utm_campaign, utm_term, utm_content, session_device_browser " +
    "SINCE " + sinceStr + " " +
    "UNTIL " + untilStr + " " +
    "ORDER BY day ASC " +
    "LIMIT " + CONFIG.PAGE_SIZE +
    (offset > 0 ? " OFFSET " + offset : "");

  var graphQL =
    "{ shopifyqlQuery(query: " + JSON.stringify(shopifyQL) + ") {" +
    "  tableData { columns { name } rows }" +
    "  parseErrors" +
    "} }";

  var data = _apiCall(JSON.stringify({ query: graphQL }));
  
  if (!data || !data.shopifyqlQuery) throw new Error("API Failure.");

  var sqr = data.shopifyqlQuery;
  if (sqr.parseErrors && String(sqr.parseErrors).trim() !== "[]") {
    throw new Error("ShopifyQL Error: " + sqr.parseErrors);
  }
  
  if (!sqr.tableData || !sqr.tableData.rows || sqr.tableData.rows.length === 0) {
    return { rawCount: 0, transformed: [] };
  }

  return {
    rawCount: sqr.tableData.rows.length,
    transformed: _transform(sqr.tableData.rows)
  };
}

/**
 * Standard fetch wrapper with retries and throttling logic.
 */
function _apiCall(payload) {
  var options = {
    method:             "post",
    contentType:        "application/json",
    headers:            { "X-Shopify-Access-Token": CONFIG.ACCESS_TOKEN },
    payload:            payload,
    muteHttpExceptions: true,
  };

  var lastError;
  var throttleCount = 0;

  for (var attempt = 1; attempt <= CONFIG.MAX_RETRIES; attempt++) {
    var response;
    try {
      response = UrlFetchApp.fetch(CONFIG.ENDPOINT, options);
    } catch (fetchErr) {
      lastError = fetchErr;
      Utilities.sleep(CONFIG.RETRY_BASE_MS * attempt);
      continue;
    }

    var code = response.getResponseCode();
    var body = response.getContentText();

    if (code === 200) {
      var parsed = JSON.parse(body);
      if (parsed.errors) {
        // Handle Throttling Extensions
        var throttled = parsed.errors.some(function(e) { return e.extensions && e.extensions.code === "THROTTLED"; });
        if (throttled) {
          throttleCount++;
          Utilities.sleep(15000);
          attempt--;
          continue;
        }
        throw new Error("GraphQL Error: " + JSON.stringify(parsed.errors));
      }
      return parsed.data;
    }

    if (code === 429) {
      Utilities.sleep(10000);
      continue;
    }
    
    Utilities.sleep(CONFIG.RETRY_BASE_MS * attempt);
  }
  throw lastError || new Error("Sync failed after multiple retries.");
}

// =============================================================================
// SECTION 7: TRANSFORMATION & CLEANING
// =============================================================================

/**
 * Cleans raw ShopifyQL data, filters bots, and maps fields.
 */
function _transform(rawRows) {
  var now = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, "yyyy-MM-dd HH:mm:ss");

  var records = rawRows.map(function(row) {
    var r = {};
    for (var k in row) { r[k.toLowerCase()] = String(row[k] || ""); }
    if ("day" in r) r["date"] = r["day"];
    return r;
  });

  // 1. Bot Filtering: Exclude Headless Chrome and common automation signatures
  records = records.filter(function(r) {
    var browser = (r["session_device_browser"] || "").toLowerCase().replace(/\s+/g, "");
    return browser !== "headlesschrome";
  });

  // 2. Medium Mapping: Combine Medium and Source into a unified field
  records.forEach(function(r) {
    var med = (r["referring_medium"] || "").trim();
    var src = (r["referrer_source"]  || "").trim();
    r["combined_medium"] = med !== "" ? med : (src !== "" ? src : "unknown");
  });

  // 3. Grouping: Aggregate sessions by our unique key
  var map = {};
  records.forEach(function(r) {
    var key = KEY_COLS.map(function(k) { return (r[k] || "").trim().toLowerCase(); }).join("|||");
    if (!map[key]) {
      map[key] = {};
      KEY_COLS.forEach(function(k) { map[key][k] = r[k] || ""; });
      map[key].sessions = 0;
    }
    map[key].sessions += (Number(r.sessions) || 0);
  });

  return Object.keys(map).map(function(k) {
    var r = map[k];
    r.last_updated = now;
    return COLUMNS.map(function(col) {
      return col === "sessions" ? (r[col] || 0) : (r[col] || "");
    });
  });
}

/**
 * Merges rows with the same key together.
 */
function _mergeByKey(rows) {
  var sessIdx = COLUMNS.indexOf("sessions");
  var keyMap  = {};
  var out     = [];
  rows.forEach(function(row) {
    var key = _makeKey(row);
    if (keyMap[key] !== undefined) {
      out[keyMap[key]][sessIdx] = (Number(out[keyMap[key]][sessIdx]) || 0) + (Number(row[sessIdx]) || 0);
    } else {
      keyMap[key] = out.length;
      out.push(row.slice());
    }
  });
  return out;
}

// =============================================================================
// SECTION 8: WRITING TO SHEETS
// =============================================================================

function _appendRows(sheet, newRows) {
  if (!newRows.length) return { count: 0 };
  var nextRow = sheet.getLastRow() + 1;
  sheet.getRange(nextRow, 1, newRows.length, COLUMNS.length).setValues(newRows);
  return { count: newRows.length };
}

/**
 * High-performance upsert logic. Updates sessions for existing keys 
 * and appends new keys.
 */
function _upsertRows(sheet, newRows, index) {
  if (!newRows.length) return { count: 0, index: index };
  if (!index) index = _buildSheetIndex(sheet);

  var updates = [];
  var inserts = [];

  newRows.forEach(function(row) {
    var key = _makeKey(row);
    if (index[key]) updates.push({ n: index[key], d: row });
    else inserts.push(row);
  });

  // Batch Update
  if (updates.length > 0) {
    updates.sort(function(a, b) { return a.n - b.n; });
    var gStart = updates[0].n, gRows = [updates[0].d];
    for (var i = 1; i < updates.length; i++) {
      if (updates[i].n === updates[i - 1].n + 1) gRows.push(updates[i].d);
      else {
        sheet.getRange(gStart, 1, gRows.length, COLUMNS.length).setValues(gRows);
        gStart = updates[i].n; gRows = [updates[i].d];
      }
    }
    sheet.getRange(gStart, 1, gRows.length, COLUMNS.length).setValues(gRows);
  }

  // Batch Insert
  if (inserts.length > 0) {
    var nextRow = sheet.getLastRow() + 1;
    sheet.getRange(nextRow, 1, inserts.length, COLUMNS.length).setValues(inserts);
    inserts.forEach(function(r, idx) { index[_makeKey(r)] = nextRow + idx; });
  }

  return { count: updates.length + inserts.length, index: index };
}

/**
 * Builds a unique key index from the existing sheet for fast lookups.
 */
function _buildSheetIndex(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return {};
  var data = sheet.getRange(2, 1, lastRow - 1, COLUMNS.length).getValues();
  var idx = {};
  data.forEach(function(row, i) {
    idx[_makeKey(row)] = i + 2;
  });
  return idx;
}

function _makeKey(rowArr) {
  var tz = _getSheetTimezone();
  return KEY_COLS.map(function(col) {
    var val = rowArr[COLUMNS.indexOf(col)];
    if (val instanceof Date) return Utilities.formatDate(val, tz, "yyyy-MM-dd");
    return String(val || "").toLowerCase().trim();
  }).join("|||");
}

// =============================================================================
// SECTION 9: INITIALIZATION
// =============================================================================

function _getOrCreateSheet(ss, name) {
  var s = ss.getSheetByName(name);
  if (!s) { s = ss.insertSheet(name); _initSheet(s); }
  return s;
}

function _initSheet(sheet) {
  var r = sheet.getRange(1, 1, 1, COLUMNS.length);
  r.setValues([COLUMNS]).setBackground("#1a1a2e").setFontColor("#ffffff").setFontWeight("bold");
  sheet.setFrozenRows(1);
  sheet.getRange("A2:A").setNumberFormat("@");
}

function _getOrCreateLogSheet(ss, name) {
  var s = ss.getSheetByName(name);
  if (!s) { s = ss.insertSheet(name); s.appendRow(["timestamp", "mode", "level", "message"]); }
  return s;
}

// =============================================================================
// SECTION 10: UTILS
// =============================================================================

function _today() {
  return _parseDate(Utilities.formatDate(new Date(), CONFIG.TIMEZONE, "yyyy-MM-dd"));
}
function _addDays(d, n) {
  var r = new Date(d); r.setUTCDate(r.getUTCDate() + n); return r;
}
function _parseDate(str) {
  var p = str.split("-"); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
}
function _fmt(d) {
  return d.getUTCFullYear() + "-" + _pad(d.getUTCMonth() + 1) + "-" + _pad(d.getUTCDate());
}
function _pad(n) { return n < 10 ? "0" + n : String(n); }

function _buildChunks(startDate, endDate) {
  var chunks = [], current = new Date(startDate);
  while (current <= endDate) {
    var chunkEnd = _addDays(current, CONFIG.CHUNK_DAYS - 1);
    if (chunkEnd > endDate) chunkEnd = new Date(endDate);
    chunks.push({ from: new Date(current), to: new Date(chunkEnd) });
    current = _addDays(chunkEnd, 1);
  }
  return chunks;
}

function _log(logSheet, mode, level, msg) {
  try {
    var ts = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, "yyyy-MM-dd HH:mm:ss");
    logSheet.appendRow([ts, mode, level, msg]);
    Logger.log("[" + mode + "] " + msg);
  } catch (e) {}
}

// =============================================================================
// SECTION 11: MENU
// =============================================================================

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("Shopify Sessions")
    .addItem("▶ Run Backfill (auto-resumes)",  "runBackfill")
    .addItem("✖ Reset Backfill Memory",         "resetBackfillCursor")
    .addSeparator()
    .addItem("⏰ Create Daily Trigger (5 AM)",   "createDailyTrigger")
    .addSeparator()
    .addItem("ℹ View Configuration",             "showConfig")
    .addToUi();
}

function showConfig() {
  var props = PropertiesService.getScriptProperties();
  var info = [
    "SHOP: " + CONFIG.SHOP,
    "BACKFILL START: " + CONFIG.BACKFILL_START,
    "LAST COMPLETED: " + (props.getProperty("SESSIONS_LAST_COMPLETED") || "never"),
    "ACTIVE CURSOR: " + (props.getProperty("SESSIONS_CURSOR") || "none"),
    "CHUNK: " + CONFIG.CHUNK_DAYS + " days",
    "TIMEZONE: " + CONFIG.TIMEZONE
  ];
  SpreadsheetApp.getUi().alert("Sessions Configuration\n\n" + info.join("\n"));
}
