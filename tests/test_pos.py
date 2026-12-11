"""ทดสอบ POS System ในเบราว์เซอร์ (Chrome) กับ apps-script/Code.gs ตัวจริงที่รันใน Node + Sheets จำลอง

ไม่ยิง Google Sheets จริง: ทุกคำขอไป script.google.com ถูกดักแล้วส่งต่อให้ tests/gas_server.js
รัน:  python tests/test_pos.py .        (ต้องมี node และ playwright)
ทดสอบนำเข้า Excel ด้วย ถ้าตั้ง XLSX_JS=<path ของ xlsx.full.min.js>  (npm i xlsx@0.18.5)
"""
import json, os, socket, subprocess, sys, tempfile, threading, functools, http.server, socketserver, urllib.request
from datetime import datetime, timezone
from playwright.sync_api import sync_playwright

SITE = os.path.abspath(sys.argv[1])
HERE = os.path.dirname(os.path.abspath(__file__))
CODE_GS = os.path.join(SITE, "apps-script", "Code.gs")
XLSX_JS = os.environ.get("XLSX_JS")

# --- เว็บไซต์ (ไฟล์ในโฟลเดอร์) ---
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=SITE)
handler.log_message = lambda *a: None
httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
threading.Thread(target=httpd.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{httpd.server_address[1]}"

# --- Apps Script จำลอง (Code.gs ตัวจริง) ---
with socket.socket() as s:
    s.bind(("127.0.0.1", 0)); GAS_PORT = s.getsockname()[1]
gas_proc = subprocess.Popen(["node", os.path.join(HERE, "gas_server.js"), CODE_GS, str(GAS_PORT)],
                            stdout=subprocess.PIPE, text=True)
assert gas_proc.stdout.readline().strip() == "ready"
GAS = f"http://127.0.0.1:{GAS_PORT}"

def gas(path, body=None):
    req = urllib.request.Request(GAS + path, data=None if body is None else body.encode(), method="GET" if body is None else "POST")
    with urllib.request.urlopen(req) as r:
        return r.read().decode()

PIN = "246810"  # PIN สมมติสำหรับทดสอบเท่านั้น
XSS = '<img src=x onerror="window.__xss=1">'
HEAD_P = ["barcode", "name", "img", "qty", "price", "desc"]
HEAD_T = ["date", "method", "itemCount", "total", "items"]

def reset(products=(), transactions=(), pin=PIN):
    sheets = {
        "Products": [HEAD_P] + [[p.get(k, "") for k in HEAD_P] for p in products],
        "Transactions": ([HEAD_T] + [[t.get(k, "") for k in HEAD_T] for t in transactions]) if transactions else [],
    }
    gas("/__reset", json.dumps({"pin": pin, "sheets": sheets}))

def sheet_state():
    return json.loads(gas("/__state"))

def stock(barcode):
    return next(r[3] for r in sheet_state()["Products"][1:] if str(r[0]) == barcode)

def bills():
    t = sheet_state()["Transactions"]
    return max(0, len(t) - 1)

def default_products():
    return [
        {"barcode": "111", "name": XSS, "img": "", "qty": 5, "price": "20", "desc": ""},
        {"barcode": "222", "name": "น้ำดื่ม", "img": "", "qty": 1, "price": 10, "desc": "ขวดเล็ก"},
    ]

results = []
def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))

def make_page(browser, now=None, pin=PIN):
    """เปิดแท็บใหม่ (เหมือนอีกเครื่อง) คำขอไป Apps Script ถูกส่งต่อไป gas_server
    st["fail"]  = set ของ action ที่ให้ตอบ server_error
    st["force"] = รหัส error ที่ตอบทุกคำขอ (เช่น locked)
    st["drop"]  = set ของ action ที่ให้ Apps Script ทำงานจริง แต่ตัดการเชื่อมต่อก่อนตอบ (จำลองเน็ตหลุด)
    st["delay"] = หน่วงเวลา (ms) ก่อนตอบ action ที่ไม่ใช่ getData"""
    ctx = browser.new_context(timezone_id="Asia/Bangkok", locale="th-TH")
    page = ctx.new_page()
    st = {"posts": [], "alerts": [], "gets": 0, "fail": set(), "force": None, "drop": set(), "delay": 0}
    if now:
        page.clock.set_fixed_time(now)
    if pin is not None:
        page.add_init_script(f"sessionStorage.setItem('pos_pin', {json.dumps(pin)})")

    def reply(route, text):
        route.fulfill(status=200, content_type="application/json", body=text)

    def apps_script(route, request):
        if request.method == "GET":
            st["gets"] += 1
            return reply(route, gas("/exec"))
        body = json.loads(request.post_data)
        action = body.get("action")
        st["posts"].append(body)
        if st["delay"] and action != "getData":
            page.wait_for_timeout(st["delay"])
        if st["force"]:
            return reply(route, json.dumps({"ok": False, "error": st["force"]}))
        if action in st["fail"]:
            return reply(route, json.dumps({"ok": False, "error": "server_error"}))
        result = gas("/exec", request.post_data)
        if action in st["drop"]:
            return route.abort("connectionreset")
        return reply(route, result)

    page.route("https://script.google.com/**", apps_script)
    page.route("https://upload.wikimedia.org/**", lambda r, q: r.fulfill(status=200, body=""))
    page.route("https://www.gstatic.com/**", lambda r, q: r.fulfill(status=200, body=""))
    if XLSX_JS:
        page.route("https://cdnjs.cloudflare.com/**", lambda r, q: r.fulfill(status=200, path=XLSX_JS, content_type="application/javascript"))
    else:
        page.route("https://cdnjs.cloudflare.com/**", lambda r, q: r.fulfill(status=200, body=""))

    def on_dialog(d):
        st["alerts"].append(d.message)
        d.accept()
    page.on("dialog", on_dialog)
    return ctx, page, st

def wait_loaded(page):
    page.wait_for_selector("#loading", state="detached")

def scan(page, *codes):
    for c in codes:
        page.fill("#barcodeInput", c); page.press("#barcodeInput", "Enter")

def pay_qr(page):
    page.check("input[value=qr]")
    page.click(".btn-confirm")
    page.wait_for_function("document.querySelector('.btn-confirm').disabled === false")

def actions(st):
    return [b["action"] for b in st["posts"] if b["action"] != "getData"]

try:
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # 1) ขายสำเร็จ: บิล + ตัดสต็อกในคำขอเดียว
        reset(default_products())
        ctx, page, st = make_page(browser)
        page.goto(BASE + "/index.html"); wait_loaded(page)
        scan(page, "111", "111", "222")
        check("ยอดรวมถูกต้อง (ราคาเป็นข้อความก็คำนวณได้)", page.inner_text("#totalPriceDisplay") == "50.00 บาท", page.inner_text("#totalPriceDisplay"))
        check("ชื่อสินค้าที่มี HTML แสดงเป็นข้อความ ไม่รันสคริปต์", page.evaluate("window.__xss") is None and XSS in page.inner_text("#cartTableBody"))
        scan(page, "222")
        check("กันเพิ่มเกินสต็อก", any("เกินสต็อก" in a for a in st["alerts"]))
        page.fill("#cashReceived", "100")
        check("เงินทอนถูกต้อง", page.inner_text("#changeDisplay") == "50.00")
        page.click(".btn-confirm"); page.wait_for_function("document.querySelector('.btn-confirm').disabled === false")
        check("ส่งคำขอเดียว (sell) ไม่ส่งสินค้าทั้งชุด", actions(st) == ["sell"] and "products" not in st["posts"][-1], actions(st))
        check("Sheets: ตัดสต็อกถูกต้อง (111: 5→3, 222: 1→0) และมี 1 บิล", stock("111") == 3 and stock("222") == 0 and bills() == 1)
        check("หน้าเว็บใช้สต็อกล่าสุดจาก Apps Script", page.evaluate("products.find(p=>p.barcode==='111').qty") == 3)
        check("แจ้งสำเร็จและล้างตะกร้า", "สำเร็จ" in st["alerts"][-1] and page.inner_text("#cartTableBody").strip() == "")
        ctx.close()

        # 2) บันทึกไม่สำเร็จ -> ไม่ตัดสต็อก ตะกร้ายังอยู่ -> กดใหม่ใช้รหัสบิลเดิมแล้วสำเร็จ
        reset(default_products())
        ctx, page, st = make_page(browser)
        page.goto(BASE + "/index.html"); wait_loaded(page)
        scan(page, "222")
        st["fail"].add("sell")
        pay_qr(page)
        check("ล้มเหลว: แจ้งเตือน ตะกร้ายังอยู่ และ Sheets ไม่เปลี่ยน",
              "ไม่สำเร็จ" in st["alerts"][-1] and "น้ำดื่ม" in page.inner_text("#cartTableBody") and stock("222") == 1 and bills() == 0)
        st["fail"].clear()
        pay_qr(page)
        ids = [b.get("saleId") for b in st["posts"] if b["action"] == "sell"]
        check("กดใหม่: ใช้รหัสบิลเดิม และบันทึกสำเร็จ", len(ids) == 2 and ids[0] and ids[0] == ids[1] and stock("222") == 0 and bills() == 1, ids)
        ctx.close()

        # 3) เน็ตหลุดหลัง Apps Script บันทึกแล้ว -> กดใหม่ไม่ได้บิลซ้ำ
        reset(default_products())
        ctx, page, st = make_page(browser)
        page.goto(BASE + "/index.html"); wait_loaded(page)
        scan(page, "111")
        st["drop"].add("sell")
        pay_qr(page)
        check("เน็ตหลุด: หน้าเว็บแจ้งไม่สำเร็จ (Apps Script บันทึกไปแล้ว 1 บิล)", "ไม่สำเร็จ" in st["alerts"][-1] and bills() == 1 and stock("111") == 4)
        st["drop"].clear()
        pay_qr(page)
        check("เน็ตหลุด: กดใหม่ -> ไม่บันทึกซ้ำ สต็อกไม่ถูกตัดซ้ำ", "ไม่บันทึกซ้ำ" in st["alerts"][-1] and bills() == 1 and stock("111") == 4, st["alerts"][-1:])
        check("เน็ตหลุด: ตะกร้าถูกล้างหลังยืนยันว่าบันทึกแล้ว", page.inner_text("#cartTableBody").strip() == "")
        ctx.close()

        # 4) สองเครื่องขายพร้อมกันด้วยข้อมูลเก่า -> สต็อกลดสะสม ไม่เขียนทับกัน
        reset(default_products())
        ctx_a, a, st_a = make_page(browser)
        ctx_b, b, st_b = make_page(browser)
        a.goto(BASE + "/index.html"); wait_loaded(a)
        b.goto(BASE + "/index.html"); wait_loaded(b)       # ทั้งสองเครื่องเห็น 111 = 5
        scan(a, "111", "111"); pay_qr(a)
        scan(b, "111", "111"); pay_qr(b)                    # เครื่อง B ยังเห็นสต็อกเก่า
        check("สองเครื่อง: Sheets เหลือ 111 = 1 และมี 2 บิล", stock("111") == 1 and bills() == 2, (stock("111"), bills()))
        # เครื่อง A เห็น 222 = 1, เครื่อง B ขาย 222 ไปก่อน -> A ขายไม่ได้
        scan(b, "222"); pay_qr(b)
        scan(a, "222"); pay_qr(a)
        check("สองเครื่อง: สต็อกไม่พอ -> แจ้งชื่อสินค้าและจำนวนที่เหลือ ไม่บันทึกบิล",
              "สต็อกไม่พอ" in st_a["alerts"][-1] and "น้ำดื่ม: เหลือ 0" in st_a["alerts"][-1] and bills() == 3 and stock("222") == 0, st_a["alerts"][-1:])
        check("สองเครื่อง: เครื่องที่ขายไม่ได้อัปเดตสต็อกล่าสุด ตะกร้ายังอยู่ให้แก้",
              a.evaluate("products.find(p=>p.barcode==='222').qty") == 0 and "น้ำดื่ม" in a.inner_text("#cartTableBody"))
        ctx_a.close(); ctx_b.close()

        # 5) กดยืนยันรัว ๆ ต้องได้บิลเดียว
        reset(default_products())
        ctx, page, st = make_page(browser)
        page.goto(BASE + "/index.html"); wait_loaded(page)
        scan(page, "111")
        page.check("input[value=qr]")
        st["delay"] = 300
        page.evaluate("confirmPayment(); confirmPayment(); confirmPayment();")
        page.wait_for_function("document.querySelector('.btn-confirm').disabled === false")
        check("กดซ้ำได้คำขอเดียวและบิลเดียว", actions(st) == ["sell"] and bills() == 1, actions(st))
        ctx.close()

        # 6) สรุปยอดขายตามเวลาไทย: ตอนนี้ 01:00 วันที่ 7 (เวลาไทย)
        reset([], [
            {"date": "2026-12-06T16:00:00.000Z", "method": "เงินสด", "itemCount": 1, "total": 100, "items": "[]"},  # 23:00 วันที่ 6
            {"date": "2026-12-06T17:30:00.000Z", "method": XSS, "itemCount": 1, "total": "30", "items": "[]"},       # 00:30 วันที่ 7
        ])
        ctx, page, st = make_page(browser, now=datetime(2026, 12, 6, 18, 0, tzinfo=timezone.utc))
        page.goto(BASE + "/sales.html"); wait_loaded(page)
        check("ยอดวันนี้นับตามเวลาไทย (30 ไม่ใช่ 100/130)", page.inner_text("#salesDaily") == "30.00 บาท", page.inner_text("#salesDaily"))
        check("ยอดรวมทั้งหมดถูกต้อง", page.inner_text("#salesTotal") == "130.00 บาท")
        page.fill("#filterDate", "2026-12-07"); page.dispatch_event("#filterDate", "change")
        rows = page.locator("#historyTableBody tr").count()
        check("กรองวันที่ 7 ได้ 1 บิล", rows == 1, rows)
        check("หน้าสรุปยอดไม่รันสคริปต์จากข้อมูล", page.evaluate("window.__xss") is None)
        ctx.close()

        # 7) คลังสินค้า: แก้สินค้าหนึ่งตัวไม่ทับสต็อกที่อีกเครื่องเพิ่งขาย
        reset(default_products())
        ctx_i, inv, st_i = make_page(browser)
        ctx_s, pos, st_s = make_page(browser)
        inv.goto(BASE + "/inventory.html"); wait_loaded(inv)    # หน้าคลังเห็น 111 = 5
        check("คลัง: ไม่รันสคริปต์จากชื่อสินค้า", inv.evaluate("window.__xss") is None)
        pos.goto(BASE + "/index.html"); wait_loaded(pos)
        scan(pos, "111", "111"); pay_qr(pos)                     # อีกเครื่องขาย 111 ไป 2
        for sel, v in [("#invBarcode", "333"), ("#invName", "ขนม"), ("#invQty", "4"), ("#invPrice", "15")]:
            inv.fill(sel, v)
        inv.click("text=บันทึกข้อมูลสินค้าลง Google Sheets")
        inv.wait_for_function("document.querySelectorAll('#inventoryTableBody tr').length === 3")
        last = st_i["posts"][-1]
        check("คลัง: ส่งเฉพาะสินค้าที่เพิ่ม (upsertProducts 1 รายการ)", last["action"] == "upsertProducts" and len(last["products"]) == 1)
        check("คลัง: สต็อก 111 ที่อีกเครื่องขายไม่ถูกเขียนทับ (ยังเป็น 3)", stock("111") == 3 and stock("333") == 4)
        check("คลัง: หน้าคลังแสดงสต็อกล่าสุด และแจ้งหลังบันทึกสำเร็จ",
              "เพิ่มสินค้าใหม่เรียบร้อย" == st_i["alerts"][-1] and inv.evaluate("products.find(p=>p.barcode==='111').qty") == 3)
        ctx_s.close()

        st_i["fail"].add("deleteProduct")
        inv.locator(".btn-delete").first.click(); inv.wait_for_timeout(600)
        check("คลัง: ลบไม่สำเร็จ -> ข้อมูลไม่เปลี่ยน + แจ้งเตือน",
              inv.locator("#inventoryTableBody tr").count() == 3 and "ไม่สำเร็จ" in st_i["alerts"][-1] and len(sheet_state()["Products"]) == 4)
        st_i["fail"].clear()
        inv.locator(".btn-delete").first.click()
        inv.wait_for_function("document.querySelectorAll('#inventoryTableBody tr').length === 2")
        check("คลัง: ลบสำเร็จ -> ส่ง barcode เดียว และ Sheets เหลือ 2 สินค้า",
              st_i["posts"][-1] == {**st_i["posts"][-1], "action": "deleteProduct", "barcode": "111"} and len(sheet_state()["Products"]) == 3)

        # 8) นำเข้า Excel: เพิ่ม/แก้เฉพาะแถวในไฟล์
        if XLSX_JS:
            import openpyxl
            wb = openpyxl.Workbook(); ws = wb.active
            ws.append(["barcode", "name", "qty", "price"])
            ws.append(["222", "น้ำดื่มใหญ่", 12, 15])
            ws.append(["0444", "ขนมปัง", 7, 25])
            ws.append(["", "ไม่มีบาร์โค้ด", 1, 1])
            xf = os.path.join(tempfile.mkdtemp(), "import.xlsx"); wb.save(xf)
            inv.set_input_files("#importExcel", xf)
            inv.wait_for_function("document.querySelectorAll('#inventoryTableBody tr').length === 3")
            last = st_i["posts"][-1]
            prod = {str(r[0]): r for r in sheet_state()["Products"][1:]}
            check("Excel: ส่ง upsertProducts เฉพาะ 2 แถวที่ถูกต้อง", last["action"] == "upsertProducts" and len(last["products"]) == 2)
            check("Excel: แก้ 222 + เพิ่ม 0444 (เลข 0 นำหน้าไม่หาย) สินค้าอื่นไม่ถูกแตะ",
                  prod["222"][1] == "น้ำดื่มใหญ่" and prod["222"][3] == 12 and "0444" in prod and prod["333"][3] == 4, list(prod))
            check("Excel: แจ้งจำนวนที่นำเข้า", "2 รายการ" in st_i["alerts"][-1], st_i["alerts"][-1:])
        else:
            print("SKIP Excel import (ไม่ได้ตั้ง XLSX_JS)")
        ctx_i.close()

        # 9) pos.html พาไป index.html
        reset(default_products())
        ctx, page, st = make_page(browser)
        page.goto(BASE + "/pos.html"); page.wait_for_url("**/index.html")
        check("pos.html พาไปหน้า index.html", page.url.endswith("/index.html"))
        ctx.close()

        # 10) PIN (ตรวจโดย Code.gs ตัวจริง)
        reset(default_products())
        ctx, page, st = make_page(browser, pin=None)
        page.goto(BASE + "/index.html"); page.wait_for_selector("#pinScreen")
        check("PIN: ยังไม่ใส่ PIN -> ขึ้นหน้าใส่ PIN และยังไม่ขอข้อมูล", len(st["posts"]) == 0)
        page.fill("#pinInput", "000000"); page.press("#pinInput", "Enter")
        page.wait_for_selector("#pinScreen #pinError:has-text('PIN ไม่ถูกต้อง')")
        check("PIN: ใส่ผิด -> แจ้งว่า PIN ไม่ถูกต้อง และไม่เก็บ PIN ผิดไว้", page.evaluate("sessionStorage.getItem('pos_pin')") is None)
        page.fill("#pinInput", PIN); page.press("#pinInput", "Enter")
        page.wait_for_selector("#pinScreen", state="detached"); wait_loaded(page)
        scan(page, "222")
        check("PIN: ใส่ถูก -> โหลดสินค้าได้", "น้ำดื่ม" in page.inner_text("#cartTableBody"))
        check("PIN: ส่ง PIN ไปกับทุกคำขอ ไม่ใช้ GET/URL", all(b.get("pin") for b in st["posts"][1:]) and st["gets"] == 0)
        page.click("#logoutLink"); page.wait_for_selector("#pinScreen")
        check("PIN: ออกจากระบบ -> ล้าง PIN และกลับหน้าใส่ PIN", page.evaluate("sessionStorage.getItem('pos_pin')") is None)
        ctx.close()

        ctx, page, st = make_page(browser); st["force"] = "locked"
        page.goto(BASE + "/sales.html"); page.wait_for_selector("#pinScreen")
        check("PIN: ถูกล็อก -> แจ้งล็อก 10 นาที", "ล็อก" in page.inner_text("#pinError"))
        ctx.close()

        reset(default_products(), pin=None)
        ctx, page, st = make_page(browser)
        page.goto(BASE + "/inventory.html"); page.wait_for_selector("#pinScreen")
        check("PIN: ยังไม่ตั้ง PIN ใน Apps Script -> บอกวิธีตั้ง", "POS_PIN" in page.inner_text("#pinError"))
        ctx.close()

        reset(default_products())
        ctx, page, st = make_page(browser)
        page.goto(BASE + "/index.html"); wait_loaded(page)
        scan(page, "111")
        page.evaluate("sessionStorage.setItem('pos_pin','999999')")
        page.check("input[value=qr]"); page.click(".btn-confirm"); page.wait_for_selector("#pinScreen")
        check("PIN: PIN หมดอายุกลางคัน -> ไม่ตัดสต็อก + ขอ PIN ใหม่", actions(st) == ["sell"] and stock("111") == 5 and bills() == 0)
        ctx.close()

        # 11) หน้าคำนวณไทยช่วยไทย (ไม่ต้องใส่ PIN)
        ctx, page, st = make_page(browser, pin=None)
        page.goto(BASE + "/calc_thai.html")
        check("ไทยช่วยไทย: ไม่ต้องใส่ PIN และไม่ขอข้อมูล", page.locator("#pinScreen").count() == 0 and len(st["posts"]) == 0)
        page.fill("#calcTotal", "1000"); page.click("text=คำนวณยอดเงิน")
        check("ไทยช่วยไทย: 1000 -> 600/400", page.input_value("#calcGov") == "600" and page.input_value("#calcPersonal") == "400")
        ctx.close()

        browser.close()
finally:
    gas_proc.terminate()
    httpd.shutdown()

failed = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(failed)}/{len(results)} passed")
sys.exit(1 if failed else 0)
