// โหมดเดโม (/guest): จำลอง Apps Script ไว้ในเบราว์เซอร์
// - ใช้ script.js ตัวจริงทุกอย่าง แต่ดักคำขอที่จะไป script.google.com แล้วตอบเองตามโปรโตคอลเดียวกับ apps-script/Code.gs
// - ข้อมูลเป็นสินค้าตัวอย่าง เก็บใน localStorage ของเบราว์เซอร์นี้เท่านั้น ไม่เชื่อมต่อ Google Sheets จริง
// - ไม่ต้องใส่ PIN
(function () {
  'use strict';
  const STORAGE_KEY = 'pos_demo_data_v1';
  const APPS_SCRIPT_PREFIX = 'https://script.google.com/';

  function sampleData() {
    const products = [
      { barcode: '1001', name: 'น้ำดื่ม 600 มล.', qty: 48, price: 7 },
      { barcode: '1002', name: 'บะหมี่กึ่งสำเร็จรูป รสต้มยำ', qty: 60, price: 7 },
      { barcode: '1003', name: 'นมจืด UHT 200 มล.', qty: 24, price: 12 },
      { barcode: '1004', name: 'ขนมปังแผ่น', qty: 10, price: 25 },
      { barcode: '1005', name: 'ไข่ไก่ (แผง 10 ฟอง)', qty: 8, price: 45 },
      { barcode: '1006', name: 'กาแฟกระป๋อง', qty: 30, price: 15 },
      { barcode: '1007', name: 'ข้าวสาร 5 กก.', qty: 5, price: 165 },
      { barcode: '1008', name: 'สบู่ก้อน', qty: 2, price: 20 },
      { barcode: '1009', name: 'ยาสีฟัน', qty: 12, price: 35 },
      { barcode: '1010', name: 'น้ำปลา 700 มล.', qty: 0, price: 29 },
    ].map(p => ({ img: '', desc: 'สินค้าตัวอย่าง', ...p }));

    // บิลตัวอย่างย้อนหลัง เพื่อให้หน้าสรุปยอดมีตัวเลข
    const now = new Date();
    const at = (daysAgo, hour, minute) => {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, minute);
      return (d > now ? new Date(now.getTime() - 60000) : d).toISOString();
    };
    const bill = (daysAgo, hour, minute, method, lines) => {
      const items = lines.map(([barcode, cartQty]) => {
        const p = products.find(x => x.barcode === barcode);
        return { barcode, name: p.name, price: p.price, cartQty };
      });
      return {
        date: at(daysAgo, hour, minute), method, itemCount: items.length,
        total: items.reduce((s, i) => s + i.price * i.cartQty, 0), items,
      };
    };
    const transactions = [
      bill(20, 10, 15, 'เงินสด', [['1007', 1], ['1001', 6]]),
      bill(5, 17, 40, 'QR Code', [['1005', 1], ['1004', 1]]),
      bill(1, 12, 5, 'เงินสด', [['1002', 5], ['1001', 2]]),
      bill(0, 8, 30, 'QR Code', [['1006', 2], ['1003', 1]]),
      bill(0, 9, 10, 'เงินสด', [['1009', 1]]),
    ];
    return { products, transactions, saleIds: [] };
  }

  function load() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) return JSON.parse(saved);
    } catch (e) { /* ใช้ข้อมูลตัวอย่างใหม่ */ }
    return sampleData();
  }

  let db = load();
  function save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(db)); } catch (e) { /* เก็บในหน่วยความจำอย่างเดียว */ }
  }
  save();

  const copy = (v) => JSON.parse(JSON.stringify(v));
  const products = () => copy(db.products);

  // ตอบคำขอแบบเดียวกับ apps-script/Code.gs (ยกเว้นไม่ตรวจ PIN)
  function handle(body) {
    switch (body.action) {
      case 'checkPin':
        return { ok: true };
      case 'getData':
        return { ok: true, products: products(), transactions: copy(db.transactions) };
      case 'sell': {
        const items = body.items || [];
        if (!items.length) return { ok: false, error: 'bad_request' };
        if (body.saleId && db.saleIds.includes(body.saleId)) return { ok: true, duplicate: true, products: products() };
        const need = {};
        for (const it of items) {
          const q = Number(it.cartQty);
          if (!(q > 0) || Math.floor(q) !== q) return { ok: false, error: 'bad_request' };
          need[String(it.barcode)] = (need[String(it.barcode)] || 0) + q;
        }
        const shortages = [];
        for (const b of Object.keys(need)) {
          const p = db.products.find(x => String(x.barcode) === b);
          const available = p ? Number(p.qty) || 0 : 0;
          if (need[b] > available) shortages.push({ barcode: b, name: p ? p.name : '', available, wanted: need[b] });
        }
        if (shortages.length) return { ok: false, error: 'out_of_stock', shortages, products: products() };
        for (const b of Object.keys(need)) {
          const p = db.products.find(x => String(x.barcode) === b);
          p.qty = (Number(p.qty) || 0) - need[b];
        }
        db.transactions.push({ date: body.date, method: body.method, itemCount: body.itemCount, total: body.total, items: copy(items) });
        if (body.saleId) db.saleIds.push(body.saleId);
        save();
        return { ok: true, products: products() };
      }
      case 'upsertProducts': {
        const list = body.products || [];
        if (!list.length) return { ok: false, error: 'bad_request' };
        for (const p of list) {
          if (!p || p.barcode === undefined || p.barcode === '' || !p.name) continue;
          const row = {
            barcode: String(p.barcode), name: String(p.name), img: p.img ? String(p.img) : '',
            qty: Number(p.qty) || 0, price: Number(p.price) || 0, desc: p.desc ? String(p.desc) : '',
          };
          const i = db.products.findIndex(x => String(x.barcode) === row.barcode);
          if (i >= 0) db.products[i] = row; else db.products.push(row);
        }
        save();
        return { ok: true, products: products() };
      }
      case 'deleteProduct': {
        if (body.barcode === undefined || body.barcode === null || body.barcode === '') return { ok: false, error: 'bad_request' };
        db.products = db.products.filter(x => String(x.barcode) !== String(body.barcode));
        save();
        return { ok: true, products: products() };
      }
      default:
        return { ok: false, error: 'unknown_action' };
    }
  }

  // ดักเฉพาะคำขอไป Apps Script; คำขออื่น (เช่น CDN) ผ่านตามปกติ
  const realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!url.startsWith(APPS_SCRIPT_PREFIX)) return realFetch(input, init);
    let result;
    if (!init || String(init.method || 'GET').toUpperCase() !== 'POST') {
      result = { ok: false, error: 'use_post' };
    } else {
      try { result = handle(JSON.parse(init.body || '{}')); } catch (e) { result = { ok: false, error: 'bad_request' }; }
    }
    // หน่วงเล็กน้อยให้เห็นสถานะ "กำลังบันทึก..." เหมือนของจริง
    return new Promise(resolve => setTimeout(() => resolve(new Response(JSON.stringify(result), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })), 250));
  };

  // โหมดเดโมไม่ต้องใส่ PIN: แทนที่ getPin/setPin ของ script.js หลังโหลดเสร็จ (DOMContentLoaded มาก่อน load)
  // ไม่เขียน sessionStorage 'pos_pin' เพราะใช้ร่วมกับเว็บหลัก (โดเมนเดียวกัน) ไม่งั้นเว็บหลักจะส่ง PIN ปลอมไป Apps Script จริง
  window.addEventListener('DOMContentLoaded', function () {
    window.getPin = function () { return 'demo'; };
    window.setPin = function () {};
  });

  window.resetDemo = function () {
    try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
    db = sampleData();
    save();
    location.reload();
  };

  // ปุ่มบาร์โค้ดตัวอย่างในแถบเดโม (เฉพาะหน้าขาย)
  window.addEventListener('DOMContentLoaded', function () {
    const box = document.getElementById('demoSamples');
    const input = document.getElementById('barcodeInput');
    if (!box || !input) return;
    box.textContent = '';
    db.products.slice(0, 10).forEach(p => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'demo-chip';
      b.textContent = p.barcode + ' ' + p.name;
      b.addEventListener('click', function () {
        input.value = p.barcode;
        if (typeof window.scanItem === 'function') window.scanItem();
      });
      box.appendChild(b);
    });
  });
})();
