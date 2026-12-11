// เซิร์ฟเวอร์จำลอง Apps Script: รัน apps-script/Code.gs ตัวจริงกับ Sheets ในหน่วยความจำ
// ใช้โดย test_pos.py เท่านั้น (ไม่ต่อ Google จริง)
//   node tests/gas_server.js apps-script/Code.gs <port>
//   POST /exec      -> doPost(body)          GET /exec -> doGet
//   POST /__reset   -> {pin, sheets} ตั้งข้อมูลเริ่มต้นใหม่
//   GET  /__state   -> ดูข้อมูลในชีตตอนนี้
const http = require('http');
const { createGas } = require('./gas_mock');

const [codePath, port] = process.argv.slice(2);
let gas = createGas(codePath, {});

const readBody = (req) => new Promise((resolve) => {
  let s = '';
  req.setEncoding('utf8');
  req.on('data', (c) => { s += c; });
  req.on('end', () => resolve(s));
});

http.createServer(async (req, res) => {
  const send = (body) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(body); };
  try {
    if (req.url === '/__reset') {
      const { pin, sheets } = JSON.parse(await readBody(req));
      gas = createGas(codePath, { pin, sheets });
      return send('{"ok":true}');
    }
    if (req.url === '/__state') return send(JSON.stringify(gas.state.sheets));
    if (req.method === 'GET') return send(gas.getRaw());
    return send(gas.postRaw(await readBody(req)));
  } catch (e) {
    res.writeHead(500); res.end(String(e));
  }
}).listen(Number(port), '127.0.0.1', () => console.log('ready'));
