"""ทดสอบหน้า /guest (โหมดเดโม) ในเบราว์เซอร์
- ต้องไม่มีหน้าใส่ PIN และต้องไม่มีคำขอใดไป Apps Script จริงเลย
- ใช้ script.js ตัวจริงกับ guest/demo-backend.js
รัน:  python tests/test_guest.py .    (ตั้ง XLSX_JS ได้เหมือน test_pos.py แต่ไม่จำเป็น)
"""
import os, sys, threading, functools, http.server, socketserver
from playwright.sync_api import sync_playwright

SITE = os.path.abspath(sys.argv[1])
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=SITE)
handler.log_message = lambda *a: None
httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
threading.Thread(target=httpd.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{httpd.server_address[1]}"

results = []
def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))

def make_context(browser):
    ctx = browser.new_context(timezone_id="Asia/Bangkok", locale="th-TH")
    st = {"google": [], "alerts": []}
    def block_google(route, request):
        st["google"].append(request.method + " " + request.url)
        route.abort()
    ctx.route("https://script.google.com/**", block_google)
    ctx.route("https://upload.wikimedia.org/**", lambda r, q: r.fulfill(status=200, body=""))
    ctx.route("https://cdnjs.cloudflare.com/**", lambda r, q: r.fulfill(status=200, body=""))
    return ctx, st

def new_page(ctx, st):
    page = ctx.new_page()
    def on_dialog(d):
        st["alerts"].append(d.message)
        d.accept()
    page.on("dialog", on_dialog)
    return page

def demo_db(page):
    return page.evaluate("JSON.parse(localStorage.getItem('pos_demo_data_v1'))")

def stock(page, barcode):
    return next(p["qty"] for p in demo_db(page)["products"] if p["barcode"] == barcode)

def wait_loaded(page):
    page.wait_for_selector("#loading", state="detached")

try:
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, st = make_context(browser)
        page = new_page(ctx, st)

        # 1) เปิดหน้าขายเดโม
        page.goto(BASE + "/guest/index.html"); wait_loaded(page)
        check("เดโม: ไม่มีหน้าใส่ PIN", page.locator("#pinScreen").count() == 0)
        check("เดโม: มีแถบโหมดเดโม + ปุ่มบาร์โค้ดตัวอย่าง 10 ปุ่ม",
              page.locator(".demo-banner").is_visible() and page.locator(".demo-chip").count() == 10)
        check("เดโม: ใช้ script.js ตัวจริง (มีเมนูออกจากระบบที่ script.js ใส่ให้)", page.locator("#logoutLink").count() == 1)

        # 2) ขายด้วยปุ่มตัวอย่าง
        page.click(".demo-chip >> nth=0"); page.click(".demo-chip >> nth=0"); page.click(".demo-chip >> nth=2")
        check("เดโม: ยอดรวมถูกต้อง (7×2 + 12 = 26)", page.inner_text("#totalPriceDisplay") == "26.00 บาท", page.inner_text("#totalPriceDisplay"))
        page.check("input[value=qr]"); page.click(".btn-confirm")
        page.wait_for_function("document.querySelector('.btn-confirm').disabled === false && document.querySelector('#cartTableBody').children.length === 0")
        check("เดโม: ขายสำเร็จ และตัดสต็อกในข้อมูลเดโม (1001: 48→46, 1003: 24→23)",
              "สำเร็จ" in st["alerts"][-1] and stock(page, "1001") == 46 and stock(page, "1003") == 23, st["alerts"][-1:])

        # 3) สินค้าหมด
        page.click(".demo-chip >> nth=9")
        check("เดโม: สินค้าที่หมด (1010) แจ้งหมดสต็อก", "หมดสต็อก" in st["alerts"][-1], st["alerts"][-1:])

        # 4) สรุปยอดขาย (บิลตัวอย่างวันนี้ 30+12+35 = 77 + บิลทดสอบ 26 = 103)
        page.goto(BASE + "/guest/sales.html"); wait_loaded(page)
        check("เดโม: สรุปยอดวันนี้รวมบิลที่เพิ่งขาย (103)", page.inner_text("#salesDaily") == "103.00 บาท", page.inner_text("#salesDaily"))
        check("เดโม: ประวัติการขายมี 6 บิล", page.locator("#historyTableBody tr").count() == 6)

        # 5) คลังสินค้า: เพิ่ม + อยู่หลังรีโหลด + ลบ
        page.goto(BASE + "/guest/inventory.html"); wait_loaded(page)
        for sel, v in [("#invBarcode", "2001"), ("#invName", "สินค้าทดสอบ"), ("#invQty", "3"), ("#invPrice", "9")]:
            page.fill(sel, v)
        page.click("text=บันทึกข้อมูลสินค้าลง Google Sheets")
        page.wait_for_function("document.querySelectorAll('#inventoryTableBody tr').length === 11")
        page.reload(); wait_loaded(page)
        check("เดโม: เพิ่มสินค้าแล้วยังอยู่หลังรีโหลด", page.locator("#inventoryTableBody tr").count() == 11)
        page.locator("#inventoryTableBody tr", has_text="2001").locator(".btn-delete").click()
        page.wait_for_function("document.querySelectorAll('#inventoryTableBody tr').length === 10")
        check("เดโม: ลบสินค้าได้", all(p_["barcode"] != "2001" for p_ in demo_db(page)["products"]))

        # 6) ออกจากระบบในเดโม -> ยังเข้าได้โดยไม่ต้องใส่ PIN
        page.goto(BASE + "/guest/index.html"); wait_loaded(page)
        page.click("#logoutLink"); page.wait_for_load_state("load"); wait_loaded(page)
        check("เดโม: กดออกจากระบบแล้วไม่ถูกถาม PIN", page.locator("#pinScreen").count() == 0)

        # 7) รีเซ็ตข้อมูลเดโม
        page.click(".demo-reset"); page.wait_for_load_state("load"); wait_loaded(page)
        check("เดโม: รีเซ็ตแล้วสต็อกกลับเป็นค่าตัวอย่าง (1001 = 48)", stock(page, "1001") == 48)

        # 8) หน้าคำนวณไทยช่วยไทย
        page.goto(BASE + "/guest/calc_thai.html")
        page.fill("#calcTotal", "1000"); page.click("text=คำนวณยอดเงิน")
        check("เดโม: ไทยช่วยไทยทำงาน", page.input_value("#calcGov") == "600")

        # 9) เว็บหลักในแท็บเดียวกันต้องยังถาม PIN และไม่ส่ง PIN ปลอม
        page.goto(BASE + "/index.html"); page.wait_for_selector("#pinScreen")
        check("เว็บหลัก: หลังเปิดเดโม ยังขึ้นหน้าใส่ PIN (ไม่มี PIN ปลอมค้าง)",
              page.evaluate("sessionStorage.getItem('pos_pin')") is None)
        google_before_main = [u for u in st["google"]]
        check("เดโม: ไม่มีคำขอไป Apps Script จริงเลยตลอดการใช้เดโม", google_before_main == [], google_before_main)

        ctx.close()
        browser.close()
finally:
    httpd.shutdown()

failed = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(failed)}/{len(results)} passed")
sys.exit(1 if failed else 0)
