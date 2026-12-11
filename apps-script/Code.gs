/**
 * POS System API (Google Apps Script) - เวอร์ชันมีการตรวจ PIN
 *
 * วิธีตั้ง PIN (ทำครั้งเดียว):
 *   ตั้งค่าโครงการ (ไอคอนเฟือง) > คุณสมบัติสคริปต์ (Script Properties)
 *   > เพิ่ม  พร็อพเพอร์ตี้ = POS_PIN  ค่า = PIN ที่ต้องการ (แนะนำ 6 หลักขึ้นไป)
 *   PIN จะไม่ถูกเขียนไว้ในโค้ด ถ้ายังไม่ตั้ง ระบบจะปฏิเสธทุกคำขอ
 *
 * ทุกคำขอต้องเป็น POST, body เป็น JSON: { action, pin, ... }
 *   action = "getData"        -> { ok, products, transactions }
 *   action = "checkPin"       -> { ok }
 *   action = "sell"           -> บันทึกบิล + ตัดสต็อกในครั้งเดียว  { ok, products, duplicate? }
 *                                body: saleId, date, method, itemCount, total, items[{barcode, cartQty, ...}]
 *                                สต็อกไม่พอ -> { ok:false, error:"out_of_stock", shortages, products }
 *   action = "upsertProducts" -> เพิ่ม/แก้สินค้าตาม barcode (ไม่แตะแถวอื่น)  { ok, products }
 *   action = "deleteProduct"  -> ลบสินค้าตาม barcode  { ok, products }
 * ถ้าผิดพลาดจะตอบ { ok: false, error: "<รหัส>" }
 *   รหัส: bad_request, pin_not_set, bad_pin, locked, out_of_stock, unknown_action, server_error
 *
 * การตัดสต็อกทำที่นี่ภายใต้ LockService ทีละรายการ ไม่รับสินค้าทั้งชุดจากหน้าเว็บมาเขียนทับ
 * จึงใช้หลายเครื่องพร้อมกันได้โดยสต็อกไม่หาย
 */

var MAX_PIN_FAILS = 5;       // ใส่ PIN ผิดได้กี่ครั้ง
var LOCK_SECONDS = 600;      // ล็อกกี่วินาทีเมื่อผิดครบ (10 นาที)
var FAILS_KEY = "pos_pin_fails";
var SALE_ID_SECONDS = 21600; // จำรหัสบิลไว้ 6 ชั่วโมง กันบันทึกบิลซ้ำเมื่อกดลองใหม่
var PRODUCT_HEADERS = ["barcode", "name", "img", "qty", "price", "desc"];
var TRANSACTION_HEADERS = ["date", "method", "itemCount", "total", "items"];

// GET ไม่ให้ใช้แล้ว เพราะต้องส่ง PIN ไปกับ body (ไม่ใส่ PIN ใน URL)
function doGet(e) {
  return jsonOut_({ ok: false, error: "use_post" });
}

function doPost(e) {
  var data;
  try {
    data = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonOut_({ ok: false, error: "bad_request" });
  }

  var authError = checkPin_(data.pin);
  if (authError) return jsonOut_({ ok: false, error: authError });

  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    if (data.action === "checkPin") {
      return jsonOut_({ ok: true });
    }

    if (data.action === "getData") {
      return jsonOut_({
        ok: true,
        products: readSheet_(ss.getSheetByName("Products")),
        transactions: readSheet_(ss.getSheetByName("Transactions")).map(function (t) {
          if (typeof t.items === "string") {
            try { t.items = JSON.parse(t.items); } catch (err) {}
          }
          return t;
        })
      });
    }

    if (data.action === "sell") {
      return jsonOut_(withLock_(function () { return sell_(ss, data); }));
    }

    if (data.action === "upsertProducts") {
      return jsonOut_(withLock_(function () { return upsertProducts_(ss, data.products); }));
    }

    if (data.action === "deleteProduct") {
      return jsonOut_(withLock_(function () { return deleteProduct_(ss, data.barcode); }));
    }

    // updateProducts / addTransaction (เวอร์ชันเก่า) ถูกยกเลิก: หน้าเว็บเก่าจะได้ unknown_action แทนการเขียนทับสต็อก
    return jsonOut_({ ok: false, error: "unknown_action" });
  } catch (err) {
    console.error(err);
    return jsonOut_({ ok: false, error: "server_error" });
  }
}

// คืนค่า null ถ้า PIN ถูก หรือรหัส error ถ้าไม่ผ่าน
function checkPin_(pin) {
  var expected = PropertiesService.getScriptProperties().getProperty("POS_PIN");
  if (!expected) return "pin_not_set";

  var cache = CacheService.getScriptCache();
  var fails = parseInt(cache.get(FAILS_KEY) || "0", 10);
  if (fails >= MAX_PIN_FAILS) return "locked";

  if (String(pin || "") !== String(expected)) {
    cache.put(FAILS_KEY, String(fails + 1), LOCK_SECONDS);
    return fails + 1 >= MAX_PIN_FAILS ? "locked" : "bad_pin";
  }
  if (fails > 0) cache.remove(FAILS_KEY);
  return null;
}

// อ่านชีตเป็น array ของ object โดยใช้แถวแรกเป็นชื่อคอลัมน์
function readSheet_(sheet) {
  var result = [];
  if (!sheet || sheet.getLastRow() <= 1) return result;
  var values = sheet.getDataRange().getValues();
  var keys = values[0];
  for (var i = 1; i < values.length; i++) {
    var obj = {};
    for (var j = 0; j < keys.length; j++) obj[keys[j]] = values[i][j];
    result.push(obj);
  }
  return result;
}

// ขายสินค้า: ตรวจสต็อก -> ตัดสต็อกเฉพาะแถวที่ขาย -> เพิ่มบิล (ทั้งหมดอยู่ใน lock เดียว)
function sell_(ss, data) {
  var items = data.items;
  if (!items || !items.length) return { ok: false, error: "bad_request" };

  var prodSheet = ss.getSheetByName("Products");
  var cache = CacheService.getScriptCache();
  var saleKey = data.saleId ? "sale_" + String(data.saleId) : null;
  if (saleKey && cache.get(saleKey)) {
    // บิลนี้บันทึกไปแล้ว (เช่น เน็ตหลุดตอนรอคำตอบแล้วกดใหม่) ไม่บันทึกซ้ำ
    return { ok: true, duplicate: true, products: readSheet_(prodSheet) };
  }

  // รวมจำนวนที่ต้องการต่อ barcode
  var need = {};
  for (var i = 0; i < items.length; i++) {
    var q = Number(items[i].cartQty);
    if (!(q > 0) || Math.floor(q) !== q) return { ok: false, error: "bad_request" };
    var b = String(items[i].barcode);
    need[b] = (need[b] || 0) + q;
  }

  var table = productTable_(prodSheet);
  var shortages = [];
  Object.keys(need).forEach(function (b) {
    var r = table.rowOf[b];
    var available = r === undefined ? 0 : Number(table.values[r][table.qtyCol]) || 0;
    if (need[b] > available) {
      shortages.push({ barcode: b, name: r === undefined ? "" : table.values[r][table.nameCol], available: available, wanted: need[b] });
    }
  });
  if (shortages.length) {
    return { ok: false, error: "out_of_stock", shortages: shortages, products: readSheet_(prodSheet) };
  }

  Object.keys(need).forEach(function (b) {
    var r = table.rowOf[b];
    var newQty = (Number(table.values[r][table.qtyCol]) || 0) - need[b];
    prodSheet.getRange(r + 1, table.qtyCol + 1).setValue(newQty);
  });

  var transSheet = ss.getSheetByName("Transactions");
  if (transSheet.getLastRow() === 0) transSheet.appendRow(TRANSACTION_HEADERS);
  transSheet.appendRow([data.date, safeText_(data.method), data.itemCount, data.total, JSON.stringify(items)]);

  if (saleKey) cache.put(saleKey, "1", SALE_ID_SECONDS);
  return { ok: true, products: readSheet_(prodSheet) };
}

// เพิ่มหรือแก้สินค้าตาม barcode โดยไม่แตะแถวอื่น
function upsertProducts_(ss, list) {
  if (!list || !list.length) return { ok: false, error: "bad_request" };
  var sheet = ss.getSheetByName("Products");
  if (sheet.getLastRow() === 0) sheet.appendRow(PRODUCT_HEADERS);
  sheet.getRange("A:A").setNumberFormat("@"); // เก็บ barcode เป็นข้อความ (ไม่ตัดเลข 0 ข้างหน้า)

  var table = productTable_(sheet);
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    if (!p || p.barcode === undefined || p.barcode === "" || !p.name) continue;
    var row = table.keys.map(function (k) {
      if (k === "qty" || k === "price") return Number(p[k]) || 0;
      return safeText_(p[k]);
    });
    var r = table.rowOf[String(p.barcode)];
    if (r === undefined) {
      sheet.appendRow(row);
      table.rowOf[String(p.barcode)] = sheet.getLastRow() - 1;
    } else {
      sheet.getRange(r + 1, 1, 1, row.length).setValues([row]);
    }
  }
  return { ok: true, products: readSheet_(sheet) };
}

// ลบสินค้าตาม barcode (ไม่พบถือว่าลบแล้ว)
function deleteProduct_(ss, barcode) {
  if (barcode === undefined || barcode === null || barcode === "") return { ok: false, error: "bad_request" };
  var sheet = ss.getSheetByName("Products");
  var table = productTable_(sheet);
  var r = table.rowOf[String(barcode)];
  if (r !== undefined) sheet.deleteRow(r + 1);
  return { ok: true, products: readSheet_(sheet) };
}

// อ่านชีตสินค้า พร้อมตำแหน่งคอลัมน์และแถวของแต่ละ barcode (แถวเริ่มที่ 0 = หัวตาราง)
function productTable_(sheet) {
  var values = sheet.getLastRow() > 0 ? sheet.getDataRange().getValues() : [PRODUCT_HEADERS.slice()];
  var keys = values[0];
  var bCol = keys.indexOf("barcode");
  var rowOf = {};
  for (var i = 1; i < values.length; i++) rowOf[String(values[i][bCol])] = i;
  return { values: values, keys: keys, rowOf: rowOf, qtyCol: keys.indexOf("qty"), nameCol: keys.indexOf("name") };
}

// กันสองเครื่องเขียนชีตพร้อมกัน
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// กันข้อความที่ขึ้นต้นด้วย = + - @ ถูก Sheets ตีความเป็นสูตร (formula injection)
function safeText_(value) {
  if (value === null || value === undefined) return "";
  var s = String(value);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
