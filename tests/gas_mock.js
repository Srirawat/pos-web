// จำลองบริการของ Google (Sheets, Properties, Cache, Lock, Content) เพื่อรัน apps-script/Code.gs ใน Node
// ใช้ร่วมกันโดย test_apps_script.js (unit test) และ gas_server.js (ให้เบราว์เซอร์ทดสอบเรียก)
const fs = require('fs');
const vm = require('vm');

function createGas(codePath, { pin, sheets } = {}) {
  const state = {
    sheets: sheets || {
      Products: [['barcode', 'name', 'img', 'qty', 'price', 'desc']],
      Transactions: [],
    },
    formats: {},
    cache: {},
  };
  const mkSheet = (name) => ({
    getLastRow: () => state.sheets[name].length,
    getDataRange: () => ({ getValues: () => state.sheets[name].map((r) => r.slice()) }),
    clearContents: () => { state.sheets[name] = []; },
    appendRow: (row) => { state.sheets[name].push(row.slice()); },
    deleteRow: (r) => { state.sheets[name].splice(r - 1, 1); },
    getRange: (r, c) => {
      if (typeof r === 'string') return { setNumberFormat: (f) => { state.formats[name + '!' + r] = f; } };
      return {
        setValue: (v) => { state.sheets[name][r - 1][c - 1] = v; },
        setValues: (rows) => { rows.forEach((row, i) => { state.sheets[name][r - 1 + i] = row.slice(); }); },
      };
    },
  });
  const env = {
    console,
    JSON,
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: (n) => (state.sheets[n] ? mkSheet(n) : null) }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k === 'POS_PIN' ? pin ?? null : null) }) },
    CacheService: { getScriptCache: () => ({
      get: (k) => state.cache[k] ?? null,
      put: (k, v) => { state.cache[k] = v; },
      remove: (k) => { delete state.cache[k]; },
    }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (s) => ({ body: s, setMimeType() { return this; } }) },
  };
  vm.createContext(env);
  vm.runInContext(fs.readFileSync(codePath, 'utf8'), env);

  // ส่ง body (string) เข้า doPost แล้วคืนข้อความ JSON ที่ Apps Script ตอบ
  const postRaw = (body) => env.doPost({ postData: { contents: body } }).body;
  const getRaw = () => env.doGet({}).body;
  return { state, env, postRaw, getRaw };
}

module.exports = { createGas };
