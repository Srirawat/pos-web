// วางลิงก์ Google Apps Script ลงในช่องนี้
const SHEET_API_URL = "https://script.google.com/macros/s/AKfycbwsLdJutBiagMSYCElOcAkmuUqOdREzy2cRMTImFtDg0p6_fTS2vYGvt4QEPHVGWecjPA/exec";

let products = [];
let transactions = [];
let cart = [];

// ------------------------------------
// ฟังก์ชันช่วย (Helpers)
// ------------------------------------

// กันข้อความจากข้อมูล (ชื่อสินค้า ฯลฯ) ไม่ให้ถูกตีความเป็น HTML/สคริปต์ (กัน XSS)
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// แปลงค่าจาก Sheets ให้เป็นตัวเลขเสมอ (บางครั้ง Sheets ส่งมาเป็นข้อความ)
function toNumber(value) {
    const n = parseFloat(value);
    return isNaN(n) ? 0 : n;
}

// วันที่แบบ YYYY-MM-DD ตามเวลาเครื่อง (เวลาไทย) ไม่ใช่ UTC
function localDateStr(date) {
    const d = new Date(date);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${mm}-${dd}`;
}

// ------------------------------------
// PIN (ตรวจจริงที่ Apps Script ฝั่งเซิร์ฟเวอร์ หน้าเว็บแค่เก็บ PIN ไว้ส่งไปกับทุกคำขอ)
// เก็บใน sessionStorage: ปิดเบราว์เซอร์แล้วต้องใส่ใหม่
// ------------------------------------
const PIN_STORAGE_KEY = 'pos_pin';
const AUTH_ERRORS = {
    bad_pin: 'PIN ไม่ถูกต้อง',
    locked: 'ใส่ PIN ผิดหลายครั้ง ระบบล็อกไว้ 10 นาที',
    pin_not_set: 'ยังไม่ได้ตั้ง PIN ใน Apps Script (Script Properties ชื่อ POS_PIN)'
};

function getPin() {
    try { return sessionStorage.getItem(PIN_STORAGE_KEY) || ''; } catch (e) { return ''; }
}
function setPin(pin) {
    try { pin ? sessionStorage.setItem(PIN_STORAGE_KEY, pin) : sessionStorage.removeItem(PIN_STORAGE_KEY); } catch (e) {}
}

class AuthError extends Error {}

// แสดงหน้าใส่ PIN ทับทั้งหน้า (ใช้คลาส .center-screen / .login-box ที่มีใน style.css)
function showPinScreen(message) {
    document.getElementById('pinScreen')?.remove();
    document.body.insertAdjacentHTML('afterbegin', `
        <div id="pinScreen" class="center-screen" style="position:fixed;inset:0;z-index:10000;background:#f4f7f6;">
            <form class="login-box" id="pinForm">
                <h2 style="margin-top:0;">เข้าสู่ระบบ POS</h2>
                <input type="password" id="pinInput" inputmode="numeric" autocomplete="current-password" placeholder="ใส่ PIN" autofocus>
                <p id="pinError" style="color:#e74c3c;min-height:1.2em;margin:4px 0;">${escapeHtml(message || '')}</p>
                <button type="submit" style="width:100%;">เข้าสู่ระบบ</button>
            </form>
        </div>`);
    document.getElementById('pinForm').addEventListener('submit', (event) => {
        event.preventDefault();
        const pin = document.getElementById('pinInput').value.trim();
        if (!pin) return;
        setPin(pin);
        document.getElementById('pinScreen').remove();
        loadDataFromSheets();
    });
    document.getElementById('pinInput').focus();
}

function logout() {
    setPin('');
    location.reload();
}

// ส่งคำขอไป Apps Script พร้อม PIN และโยน error ถ้าไม่สำเร็จ
// Apps Script ตอบ HTTP 200 เสมอ จึงต้องดู { ok, error } ใน JSON ด้วย
async function postToSheet(payload) {
    const res = await fetch(SHEET_API_URL, {
        method: "POST",
        body: JSON.stringify({ ...payload, pin: getPin() })
    });
    if (!res.ok) throw new Error(`Google Sheets ตอบกลับ HTTP ${res.status}`);
    let data;
    try { data = await res.json(); } catch (e) { throw new Error('Apps Script ตอบกลับไม่ใช่ JSON (deploy เวอร์ชันใหม่แล้วหรือยัง?)'); }
    if (!data.ok) {
        if (AUTH_ERRORS[data.error]) {
            setPin('');
            throw new AuthError(AUTH_ERRORS[data.error]);
        }
        const err = new Error(`Apps Script แจ้งข้อผิดพลาด: ${data.error}`);
        err.code = data.error;   // เช่น out_of_stock
        err.data = data;         // เช่น shortages, products ล่าสุด
        throw err;
    }
    return data;
}

// ฟังก์ชันโหลดข้อมูลตอนเปิดเว็บ
async function loadDataFromSheets() {
    if (!getPin()) return showPinScreen();
    document.body.insertAdjacentHTML('afterbegin', '<div id="loading" style="position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(255,255,255,0.9);z-index:9999;display:flex;justify-content:center;align-items:center;font-size:24px;">กำลังเชื่อมต่อ Google Sheets...</div>');
    try {
        const data = await postToSheet({ action: "getData" });
        products = data.products || [];
        transactions = data.transactions || [];

        if (document.getElementById('inventoryTableBody')) renderInventory();
        if (document.getElementById('historyTableBody')) renderSalesSummary();
        if (document.getElementById('cartTableBody')) renderCart();
    } catch(e) {
        console.error("Load Error:", e);
        if (e instanceof AuthError) showPinScreen(e.message);
        else alert("โหลดข้อมูลไม่สำเร็จ โปรดตรวจสอบการเชื่อมต่อเน็ต\n(" + e.message + ")");
    }
    document.getElementById('loading')?.remove();
}

// เริ่มทำงานเมื่อโหลดหน้าเสร็จ (ใช้ addEventListener เพื่อไม่ให้สคริปต์ในหน้าอื่นเขียนทับกัน)
window.addEventListener('load', () => {
    // เพิ่มปุ่มออกจากระบบในเมนู โดยไม่ต้องแก้ HTML ทุกหน้า
    const nav = document.querySelector('nav');
    if (nav && !document.getElementById('logoutLink')) {
        nav.insertAdjacentHTML('beforeend', '<a href="#" id="logoutLink" style="float:right;margin-right:0;">ออกจากระบบ</a>');
        document.getElementById('logoutLink').addEventListener('click', (event) => { event.preventDefault(); logout(); });
    }
    // หน้าคำนวณไทยช่วยไทยไม่ใช้ข้อมูลจาก Sheets จึงไม่ต้องใส่ PIN
    const needsData = ['cartTableBody', 'inventoryTableBody', 'historyTableBody'].some(id => document.getElementById(id));
    if (needsData) loadDataFromSheets();
});

// สต็อกถูกแก้ที่ Apps Script เสมอ (ตัด/เพิ่มทีละรายการ ภายใต้ lock)
// หน้าเว็บไม่ส่งสินค้าทั้งชุดไปเขียนทับแล้ว และใช้รายการสินค้าที่ Apps Script ส่งกลับมาเป็นค่าล่าสุด
function applyProductsFromServer(data) {
    if (data && Array.isArray(data.products)) products = data.products;
    if (document.getElementById('inventoryTableBody')) renderInventory();
}

// ------------------------------------
// ระบบหน้าขาย (POS)
// ------------------------------------
function scanItem() {
    const barcodeInput = document.getElementById('barcodeInput');
    const barcode = barcodeInput.value.trim();
    if (!barcode) return;

    const product = products.find(p => String(p.barcode) === barcode);
    if (product) {
        const stock = toNumber(product.qty);
        if (stock <= 0) {
            alert('สินค้านี้หมดสต็อกแล้ว!');
        } else {
            const existingItem = cart.find(item => String(item.barcode) === barcode);
            if (existingItem) {
                if (existingItem.cartQty < stock) existingItem.cartQty += 1;
                else alert('ไม่สามารถเพิ่มได้ จำนวนเกินสต็อกที่มีในคลัง!');
            } else {
                cart.push({ ...product, cartQty: 1 });
            }
            currentSaleId = null; // ตะกร้าเปลี่ยน = บิลใหม่
            renderCart();
        }
    } else {
        alert('ไม่พบข้อมูลสินค้ารหัสนี้ในระบบ');
    }
    barcodeInput.value = '';
    barcodeInput.focus();
}

function removeCartItem(index) {
    cart.splice(index, 1);
    currentSaleId = null; // ตะกร้าเปลี่ยน = บิลใหม่
    renderCart();
}

function renderCart() {
    const tbody = document.getElementById('cartTableBody');
    if (!tbody) return;
    
    tbody.innerHTML = '';
    let totalPrice = 0;
    cart.forEach((item, index) => {
        const price = toNumber(item.price);
        const itemTotal = price * item.cartQty;
        totalPrice += itemTotal;
        tbody.innerHTML += `<tr>
            <td>${escapeHtml(item.name)}</td><td>${item.cartQty}</td><td>${price.toFixed(2)}</td>
            <td>${itemTotal.toFixed(2)}</td><td><button class="btn-delete" onclick="removeCartItem(${index})">ลบ</button></td>
        </tr>`;
    });
    document.getElementById('totalPriceDisplay').innerText = totalPrice.toFixed(2) + ' บาท';
    calculateChange();
}

function togglePaymentMethod() {
    const isCash = document.querySelector('input[name="paymentType"]:checked').value === 'cash';
    document.getElementById('cashSection').style.display = isCash ? 'block' : 'none';
    document.getElementById('qrSection').style.display = isCash ? 'none' : 'block';
    if(!isCash) document.getElementById('changeDisplay').innerText = "0.00";
    else calculateChange();
}

function calculateChange() {
    const cashInput = document.getElementById('cashReceived');
    if(!cashInput) return;
    let totalPrice = cart.reduce((sum, item) => sum + (toNumber(item.price) * item.cartQty), 0);
    let cashReceived = parseFloat(cashInput.value) || 0;
    document.getElementById('changeDisplay').innerText = (cashReceived >= totalPrice && totalPrice > 0) ? (cashReceived - totalPrice).toFixed(2) : "0.00";
}

let isSavingPayment = false; // กันกดยืนยันซ้ำระหว่างกำลังบันทึก (บิลซ้ำ)
// รหัสบิลของตะกร้าปัจจุบัน: ถ้าเน็ตหลุดแล้วกดยืนยันใหม่ จะส่งรหัสเดิม Apps Script จึงไม่บันทึกซ้ำ
let currentSaleId = null;

function newSaleId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

function resetPaymentForm() {
    cart = [];
    currentSaleId = null;
    renderCart();
    document.getElementById('cashReceived').value = '';
    document.getElementById('changeDisplay').innerText = '0.00';
    document.getElementById('barcodeInput').focus();
}

async function confirmPayment() {
    if (isSavingPayment) return;
    if (cart.length === 0) return alert('ยังไม่มีสินค้าในรายการ!');
    const totalPrice = cart.reduce((sum, item) => sum + (toNumber(item.price) * item.cartQty), 0);
    const paymentMethod = document.querySelector('input[name="paymentType"]:checked').value;

    if (paymentMethod === 'cash') {
        const cashReceived = parseFloat(document.getElementById('cashReceived').value) || 0;
        if (cashReceived < totalPrice) return alert('รับเงินมาไม่ครบจำนวน!');
    }

    // สร้างข้อมูลบิลใหม่ (รูปแบบข้อมูลในชีตเหมือนเดิม)
    if (!currentSaleId) currentSaleId = newSaleId();
    const newTrans = {
        date: new Date().toISOString(),
        method: paymentMethod === 'cash' ? 'เงินสด' : 'QR Code',
        itemCount: cart.length,
        total: totalPrice,
        items: cart
    };

    const confirmBtn = document.querySelector('.btn-confirm');
    isSavingPayment = true;
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.innerText = 'กำลังบันทึก...'; }

    try {
        // บันทึกบิล + ตัดสต็อกในคำขอเดียว: Apps Script ทำทั้งคู่ หรือไม่ทำเลย
        const data = await postToSheet({ action: "sell", saleId: currentSaleId, ...newTrans });
        applyProductsFromServer(data);
        transactions.push(newTrans);
        alert(data.duplicate
            ? 'บิลนี้บันทึกไปแล้วก่อนหน้า (ไม่บันทึกซ้ำ)'
            : 'ชำระเงินสำเร็จ บันทึกลง Google Sheets เรียบร้อย!');
        resetPaymentForm();
    } catch (error) {
        if (error.code === 'out_of_stock') {
            // อีกเครื่องอาจขายไปก่อน: ใช้สต็อกล่าสุดจาก Sheets และให้แคชเชียร์แก้ตะกร้า
            applyProductsFromServer(error.data);
            const lines = (error.data.shortages || []).map(s =>
                `- ${s.name || s.barcode}: เหลือ ${s.available} (ในตะกร้า ${s.wanted})`);
            alert("สต็อกไม่พอ ยังไม่ได้บันทึกบิล กรุณาแก้จำนวนในตะกร้า\n" + lines.join("\n"));
        } else {
            // ไม่สำเร็จ: Apps Script ไม่ได้ตัดสต็อก ตะกร้ายังอยู่ กดยืนยันใหม่ได้ (ใช้รหัสบิลเดิม ไม่บันทึกซ้ำ)
            alert("บันทึกบิลไม่สำเร็จ ยังไม่ได้ตัดสต็อก กรุณาลองใหม่\n(" + error.message + ")");
            if (error instanceof AuthError) showPinScreen(error.message);
        }
    } finally {
        isSavingPayment = false;
        if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.innerText = 'ยืนยันการชำระเงิน'; }
    }
}

// ------------------------------------
// ระบบคลังสินค้า (Inventory)
// ------------------------------------
async function addProduct() {
    const barcode = String(document.getElementById('invBarcode').value.trim());
    const name = document.getElementById('invName').value.trim();
    const img = document.getElementById('invImg').value.trim();
    const qty = parseInt(document.getElementById('invQty').value);
    const price = parseFloat(document.getElementById('invPrice').value);
    const desc = document.getElementById('invDesc').value.trim();

    if (!barcode || !name || isNaN(qty) || isNaN(price)) return alert('กรอกข้อมูลให้ครบถ้วนครับ');

    const existing = products.some(p => String(p.barcode) === barcode);
    // ส่งเฉพาะสินค้าชิ้นนี้ไปเพิ่ม/แก้ที่ Apps Script แล้วแจ้งผลหลังบันทึกจริง
    if (await saveInventoryChange({ action: "upsertProducts", products: [{ barcode, name, img, qty, price, desc }] })) {
        alert(existing ? 'อัปเดตข้อมูลสินค้าเรียบร้อย' : 'เพิ่มสินค้าใหม่เรียบร้อย');
        document.querySelectorAll('.form-grid input').forEach(i => i.value = '');
    }
}

// ส่งการเปลี่ยนแปลงคลังสินค้าไป Apps Script แล้วแสดงรายการสินค้าล่าสุดที่ได้กลับมา
// ถ้าไม่สำเร็จ ข้อมูลในหน้าไม่ถูกแตะเลย (เราไม่แก้ในหน้าก่อนบันทึก)
async function saveInventoryChange(payload) {
    try {
        applyProductsFromServer(await postToSheet(payload));
        return true;
    } catch (error) {
        alert("บันทึกลง Google Sheets ไม่สำเร็จ ข้อมูลยังไม่ถูกเปลี่ยน\n(" + error.message + ")");
        if (error instanceof AuthError) showPinScreen(error.message);
        return false;
    }
}

function renderInventory() {
    const tbody = document.getElementById('inventoryTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';
    
    if(products.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;">ยังไม่มีข้อมูลสินค้า</td></tr>';
        return;
    }
    
    products.forEach((p, index) => {
        const imgTag = p.img ? `<img src="${escapeHtml(p.img)}" class="product-img">` : 'ไม่มีรูป';
        tbody.innerHTML += `<tr>
            <td>${imgTag}</td><td>${escapeHtml(p.barcode)}</td><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.qty)}</td>
            <td>${toNumber(p.price).toFixed(2)}</td><td>${escapeHtml(p.desc)}</td>
            <td><button class="btn-delete" onclick="deleteProduct(${index})">ลบ</button></td>
        </tr>`;
    });
}

async function deleteProduct(index) {
    const product = products[index];
    if (product && confirm('ต้องการลบสินค้านี้ใช่หรือไม่?')) {
        await saveInventoryChange({ action: "deleteProduct", barcode: String(product.barcode) });
    }
}

// ------------------------------------
// นำเข้า/ส่งออก Excel
// ------------------------------------
function exportToExcel() {
    if(products.length === 0) return alert('ไม่มีข้อมูลสินค้าให้ส่งออกครับ'); 
    const worksheet = XLSX.utils.json_to_sheet(products);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Inventory");
    XLSX.writeFile(workbook, "POS_Inventory.xlsx");
}

function importFromExcel(event) {
    const file = event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async function(e) {
        const data = new Uint8Array(e.target.result);
        const workbook = XLSX.read(data, {type: 'array'});
        const jsonData = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
        
        if(jsonData.length === 0) return alert("ไม่พบข้อมูลในไฟล์ Excel");
        alert(`กำลังนำเข้าข้อมูล ${jsonData.length} รายการ...`);

        const rows = jsonData
            .filter(item => item.barcode && item.name)
            .map(item => ({
                barcode: String(item.barcode), name: String(item.name), img: item.img ? String(item.img) : "",
                qty: parseInt(item.qty)||0, price: parseFloat(item.price)||0, desc: item.desc ? String(item.desc) : ""
            }));

        document.getElementById('importExcel').value = '';
        if (rows.length === 0) return alert("ไม่พบแถวที่มีทั้ง barcode และ name");
        // ส่งเฉพาะแถวในไฟล์ไปเพิ่ม/แก้ สินค้าอื่นในชีตไม่ถูกแตะ
        if (await saveInventoryChange({ action: "upsertProducts", products: rows })) {
            alert(`นำเข้าและบันทึกลง Google Sheets เรียบร้อย ${rows.length} รายการ!`);
        }
    };
    reader.readAsArrayBuffer(file);
}

// ------------------------------------
// ระบบสรุปยอดขาย (พร้อมฟิลเตอร์วันที่)
// ------------------------------------
function renderSalesSummary() {
    if (!document.getElementById('salesDaily')) return;
    
    // ดึงค่าวันที่จากช่องค้นหา (ถ้ามี)
    const filterDateInput = document.getElementById('filterDate').value; 

    let daily = 0, weekly = 0, monthly = 0, total = 0;
    // ใช้วันที่ตามเวลาเครื่อง (ไทย) เดิมใช้ UTC ทำให้บิลช่วง 00:00-06:59 ไปนับเป็นเมื่อวาน
    const now = new Date();
    const todayStr = localDateStr(now);
    const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay()); // เริ่มสัปดาห์วันอาทิตย์ (เหมือนเดิม)
    const firstDayOfWeek = localDateStr(weekStart);
    const currentMonthStr = todayStr.substring(0, 7);

    const tbody = document.getElementById('historyTableBody');
    tbody.innerHTML = '';

    // สร้างตารางประวัติ โดยเช็คตัวกรองก่อน
    [...transactions].reverse().forEach(t => {
        const tTotal = toNumber(t.total);
        const tDate = localDateStr(t.date);
        const tMonth = tDate.substring(0, 7);

        // คำนวณสรุปการ์ดด้านบน (คำนวณจากทุกบิลเสมอ)
        total += tTotal;
        if (tDate === todayStr) daily += tTotal;
        if (tDate >= firstDayOfWeek) weekly += tTotal;
        if (tMonth === currentMonthStr) monthly += tTotal;

        // ถ้ายูสเซอร์เลือกวันที่ และบิลนั้นไม่ตรงกับวันที่เลือก ให้ข้ามไปไม่ต้องวาดตาราง
        if (filterDateInput && tDate !== filterDateInput) return; 

        const dateObj = new Date(t.date);
        const formatTime = `${dateObj.toLocaleDateString('th-TH')} ${dateObj.toLocaleTimeString('th-TH')}`;
        
        tbody.innerHTML += `<tr>
            <td>${formatTime}</td><td>${escapeHtml(t.method)}</td>
            <td>${escapeHtml(t.itemCount || 0)} รายการ</td><td>${tTotal.toFixed(2)}</td>
        </tr>`;
    });

    document.getElementById('salesDaily').innerText = daily.toFixed(2) + ' บาท';
    document.getElementById('salesWeekly').innerText = weekly.toFixed(2) + ' บาท';
    document.getElementById('salesMonthly').innerText = monthly.toFixed(2) + ' บาท';
    document.getElementById('salesTotal').innerText = total.toFixed(2) + ' บาท';
}

// ------------------------------------
// คำนวณไทยช่วยไทย
// ------------------------------------
function calculateThaiHelp() {
    let gov = parseFloat(document.getElementById('calcGov').value);
    let per = parseFloat(document.getElementById('calcPersonal').value);
    let total = parseFloat(document.getElementById('calcTotal').value);

    const formatNum = (num) => {
        let rounded = Math.round(num * 100) / 100;
        return Number.isInteger(rounded) ? rounded.toString() : rounded.toFixed(2);
    };

    if (!isNaN(gov) && !isNaN(per) && isNaN(total)) total = gov + per;
    else if (!isNaN(total)) { gov = total * 0.6; per = total * 0.4; }
    else if (!isNaN(gov)) { total = gov / 0.6; per = total - gov; }
    else if (!isNaN(per)) { total = per / 0.4; gov = total - per; }
    else return alert('กรุณากรอกตัวเลขเพื่อคำนวณครับ');

    document.getElementById('calcGov').value = formatNum(gov);
    document.getElementById('calcPersonal').value = formatNum(per);
    document.getElementById('calcTotal').value = formatNum(total);
}

function clearThaiHelp() {
    document.getElementById('calcGov').value = '';
    document.getElementById('calcPersonal').value = '';
    document.getElementById('calcTotal').value = '';
}