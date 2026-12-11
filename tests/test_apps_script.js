// ทดสอบ apps-script/Code.gs ใน Node โดยจำลองบริการของ Google (ไม่แตะ Sheets จริง)
// รัน: node tests/test_apps_script.js apps-script/Code.gs
const assert = require('assert');
const { createGas } = require('./gas_mock');

const codePath = process.argv[2];

function makeEnv({ pin } = {}) {
  const gas = createGas(codePath, {
    pin,
    sheets: {
      Products: [['barcode', 'name', 'img', 'qty', 'price', 'desc'], ['111', 'นม', '', 5, 20, ''], [222, 'น้ำ', '', 1, 10, '']],
      Transactions: [],
    },
  });
  const post = (obj) => JSON.parse(gas.postRaw(typeof obj === 'string' ? obj : JSON.stringify(obj)));
  return { env: gas.env, sheets: gas.state.sheets, post, formats: gas.state.formats, cache: gas.state.cache };
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('GET ถูกปฏิเสธ (บังคับใช้ POST)', () => {
  const { env } = makeEnv({ pin: '246810' });
  assert.deepStrictEqual(JSON.parse(env.doGet({}).body), { ok: false, error: 'use_post' });
});
test('ยังไม่ตั้ง POS_PIN -> ปฏิเสธทุกคำขอ', () => {
  const { post } = makeEnv({});
  assert.strictEqual(post({ action: 'getData', pin: '' }).error, 'pin_not_set');
});
test('JSON เสีย -> bad_request', () => {
  const { post } = makeEnv({ pin: '246810' });
  assert.strictEqual(post('{oops').error, 'bad_request');
});
test('PIN ผิด -> bad_pin, ผิดครบ 5 ครั้ง -> locked แม้ใส่ถูกก็ยังล็อก', () => {
  const { post } = makeEnv({ pin: '246810' });
  for (let i = 1; i <= 4; i++) assert.strictEqual(post({ action: 'checkPin', pin: '0' }).error, 'bad_pin');
  assert.strictEqual(post({ action: 'checkPin', pin: '0' }).error, 'locked');
  assert.strictEqual(post({ action: 'checkPin', pin: '246810' }).error, 'locked');
});
test('PIN ถูก -> ล้างตัวนับครั้งที่ผิด', () => {
  const { post } = makeEnv({ pin: '246810' });
  for (let i = 0; i < 4; i++) post({ action: 'checkPin', pin: '0' });
  assert.strictEqual(post({ action: 'checkPin', pin: '246810' }).ok, true);
  assert.strictEqual(post({ action: 'checkPin', pin: '0' }).error, 'bad_pin'); // นับใหม่ ไม่ล็อกทันที
});
test('ไม่มี pin ในคำขอ -> bad_pin', () => {
  const { post } = makeEnv({ pin: '246810' });
  assert.strictEqual(post({ action: 'getData' }).error, 'bad_pin');
});
test('getData คืนสินค้าและบิล (items แปลงจาก JSON กลับเป็น array)', () => {
  const { post, sheets } = makeEnv({ pin: '246810' });
  sheets.Transactions = [['date', 'method', 'itemCount', 'total', 'items'], ['2026-12-07T00:00:00Z', 'เงินสด', 1, 20, '[{"barcode":"111"}]']];
  const r = post({ action: 'getData', pin: '246810' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.products[0].name, 'นม');
  assert.deepStrictEqual(r.transactions[0].items, [{ barcode: '111' }]);
});
const PIN = '246810';
const sale = (extra) => ({ action: 'sell', pin: PIN, date: 'd', method: 'QR Code', itemCount: 1, total: 40, items: [{ barcode: '111', cartQty: 2, name: 'นม', price: 20 }], ...extra });
const qtyOf = (sheets, b) => sheets.Products.find((r) => String(r[0]) === b)[3];

test('sell: ตัดสต็อกเฉพาะแถวที่ขาย + เพิ่มบิล (ใส่หัวตารางเมื่อชีตว่าง)', () => {
  const { post, sheets } = makeEnv({ pin: PIN });
  const r = post(sale());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(qtyOf(sheets, '111'), 3);
  assert.strictEqual(qtyOf(sheets, '222'), 1);
  assert.strictEqual(sheets.Transactions.length, 2);
  assert.strictEqual(sheets.Transactions[0].join(), 'date,method,itemCount,total,items');
  assert.strictEqual(r.products.find((p) => p.barcode === '111').qty, 3);
});
test('sell: สองเครื่องขายต่อกัน สต็อกลดสะสม ไม่เขียนทับกัน', () => {
  const { post, sheets } = makeEnv({ pin: PIN });
  post(sale({ saleId: 'A' }));   // เครื่อง A ขาย 2
  post(sale({ saleId: 'B' }));   // เครื่อง B ขาย 2 (เห็นสต็อกเก่า 5 ก็ไม่เป็นไร)
  assert.strictEqual(qtyOf(sheets, '111'), 1);
  assert.strictEqual(sheets.Transactions.length, 3);
});
test('sell: สต็อกไม่พอ -> out_of_stock, ไม่ตัดสต็อก ไม่บันทึกบิล', () => {
  const { post, sheets } = makeEnv({ pin: PIN });
  const r = post(sale({ items: [{ barcode: '111', cartQty: 1 }, { barcode: '222', cartQty: 2 }] }));
  assert.strictEqual(r.error, 'out_of_stock');
  assert.strictEqual(JSON.stringify(r.shortages), JSON.stringify([{ barcode: '222', name: 'น้ำ', available: 1, wanted: 2 }]));
  assert.strictEqual(qtyOf(sheets, '111'), 5);
  assert.strictEqual(sheets.Transactions.length, 0);
  assert.ok(Array.isArray(r.products));
});
test('sell: barcode เดียวกันหลายบรรทัดรวมกันก่อนเช็กสต็อก', () => {
  const { post } = makeEnv({ pin: PIN });
  const r = post(sale({ items: [{ barcode: '111', cartQty: 3 }, { barcode: '111', cartQty: 3 }] }));
  assert.strictEqual(r.error, 'out_of_stock');
});
test('sell: saleId ซ้ำ (กดลองใหม่หลังเน็ตหลุด) -> ไม่บันทึกซ้ำ', () => {
  const { post, sheets } = makeEnv({ pin: PIN });
  post(sale({ saleId: 'X1' }));
  const r = post(sale({ saleId: 'X1' }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.duplicate, true);
  assert.strictEqual(qtyOf(sheets, '111'), 3);
  assert.strictEqual(sheets.Transactions.length, 2);
});
test('sell: จำนวนติดลบ/ทศนิยม/ไม่มีสินค้า -> bad_request', () => {
  const { post, sheets } = makeEnv({ pin: PIN });
  assert.strictEqual(post(sale({ items: [{ barcode: '111', cartQty: -1 }] })).error, 'bad_request');
  assert.strictEqual(post(sale({ items: [{ barcode: '111', cartQty: 1.5 }] })).error, 'bad_request');
  assert.strictEqual(post(sale({ items: [] })).error, 'bad_request');
  assert.strictEqual(qtyOf(sheets, '111'), 5);
});
test('sell: barcode ที่ Sheets เก็บเป็นตัวเลขก็ตัดสต็อกได้', () => {
  const { post, sheets } = makeEnv({ pin: PIN });
  assert.strictEqual(post(sale({ items: [{ barcode: '222', cartQty: 1 }] })).ok, true);
  assert.strictEqual(qtyOf(sheets, '222'), 0);
});
test('upsertProducts: แก้แถวเดิม + เพิ่มแถวใหม่ ไม่แตะแถวอื่น และกันสูตร', () => {
  const { post, sheets, formats } = makeEnv({ pin: PIN });
  const r = post({ action: 'upsertProducts', pin: PIN, products: [
    { barcode: '111', name: 'นมสด', img: '', qty: 9, price: 25, desc: '' },
    { barcode: '0099', name: '=IMPORTXML("x")', img: '', qty: '3', price: '10', desc: '@x' },
  ] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(JSON.stringify(sheets.Products), JSON.stringify([
    ['barcode', 'name', 'img', 'qty', 'price', 'desc'],
    ['111', 'นมสด', '', 9, 25, ''],
    [222, 'น้ำ', '', 1, 10, ''],
    ['0099', "'=IMPORTXML(\"x\")", '', 3, 10, "'@x"],
  ]));
  assert.strictEqual(formats['Products!A:A'], '@');
  assert.strictEqual(r.products.length, 3);
});
test('upsertProducts: แถวไม่มี barcode หรือชื่อ ถูกข้าม', () => {
  const { post, sheets } = makeEnv({ pin: PIN });
  post({ action: 'upsertProducts', pin: PIN, products: [{ barcode: '', name: 'x' }, { barcode: '5', name: '' }] });
  assert.strictEqual(sheets.Products.length, 3);
});
test('deleteProduct: ลบเฉพาะ barcode นั้น, ไม่พบก็ไม่ error', () => {
  const { post, sheets } = makeEnv({ pin: PIN });
  assert.strictEqual(post({ action: 'deleteProduct', pin: PIN, barcode: '222' }).ok, true);
  assert.strictEqual(sheets.Products.length, 2);
  assert.strictEqual(post({ action: 'deleteProduct', pin: PIN, barcode: 'nope' }).ok, true);
  assert.strictEqual(sheets.Products.length, 2);
});
test('action เก่า updateProducts / addTransaction ถูกปิด (กันหน้าเว็บเก่าเขียนทับสต็อก)', () => {
  const { post, sheets } = makeEnv({ pin: PIN });
  assert.strictEqual(post({ action: 'updateProducts', pin: PIN, products: [] }).error, 'unknown_action');
  assert.strictEqual(post({ action: 'addTransaction', pin: PIN }).error, 'unknown_action');
  assert.strictEqual(sheets.Products.length, 3);
});
test('action ที่ไม่รู้จัก -> unknown_action', () => {
  const { post } = makeEnv({ pin: '246810' });
  assert.strictEqual(post({ action: 'dropAll', pin: '246810' }).error, 'unknown_action');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n  ' + e.message); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
