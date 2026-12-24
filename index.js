// RP Digital Trend - Permanent Cloud WhatsApp Gateway (index.js)
// CommonJS version - Directly connected with wa-store.js (No GROQ_API_KEY needed)

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const qrcode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const waStore = require('./wa-store');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

// wa-store.js expects req.file.path, so use diskStorage
const upload = multer({ dest: UPLOADS_DIR, limits: { fileSize: 15 * 1024 * 1024 } });

const sessions = new Map();
const logs = new Map();

const cleanName = (n) =>
  String(n || 'rp')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '') || 'rp';

function addLog(name, message, type = 'info') {
  const sName = cleanName(name);
  if (!logs.has(sName)) logs.set(sName, []);
  const arr = logs.get(sName);
  arr.unshift({
    ts: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true }),
    message,
    type,
  });
  if (arr.length > 50) arr.pop();
  console.log(`[${sName}] ${message}`);
}

function getSessionObj(name) {
  const clean = cleanName(name);
  if (!sessions.has(clean)) {
    sessions.set(clean, {
      name: clean,
      sock: null,
      status: 'DISCONNECTED',
      qr: null,
      phoneNumber: null,
      starting: false,
      wa: null,
    });
  }
  return sessions.get(clean);
}

async function getOrInitSession(name) {
  const s = getSessionObj(name);
  if (!s.sock && !s.starting && s.status !== 'CONNECTED') {
    await startSession(s.name);
  }
  return s;
}

async function startSession(name) {
  const s = getSessionObj(name);
  if (s.starting || s.status === 'CONNECTED') return s;
  s.starting = true;
  s.status = 'CONNECTING';

  try {
    const authPath = path.join(SESSIONS_DIR, s.name);
    if (!fs.existsSync(authPath)) fs.mkdirSync(authPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(authPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['RP Digital Trend', 'Chrome', '1.0.0'],
    });

    s.sock = sock;

    // Attach wa-store.js listeners (chats, messages, live SSE, etc.)
    waStore.attach(s.name, sock, s);

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        s.qr = qr;
        s.status = 'QR_READY';
        addLog(s.name, 'QR Code generated! Scan to connect.', 'info');
      }
      if (connection === 'open') {
        s.status = 'CONNECTED';
        s.qr = null;
        s.starting = false;
        s.phoneNumber = sock.user?.id?.split(':')[0] || null;
        addLog(s.name, `WhatsApp Connected (${s.phoneNumber || 'online'})!`, 'success');
      }
      if (connection === 'close') {
        s.starting = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        s.status = loggedOut ? 'LOGGED_OUT' : 'DISCONNECTED';
        s.qr = null;
        s.sock = null;
        addLog(s.name, `Connection closed (code: ${code}, loggedOut: ${loggedOut})`, 'error');
        if (!loggedOut) {
          setTimeout(() => startSession(s.name), 3000);
        }
      }
    });
  } catch (err) {
    s.starting = false;
    s.status = 'ERROR';
    addLog(s.name, `Start error: ${err.message}`, 'error');
  }

  return s;
}

// Mount all wa-store.js routes (/api/sessions, /api/wa/:s/*, /api/incoming/:s, /api/agent/:s/*)
waStore.routes(app, {
  sessions,
  getOrInitSession,
  upload,
  sessionsDir: SESSIONS_DIR,
  addLog,
});

// Session status
app.get('/api/status/:session', async (req, res) => {
  const s = getSessionObj(req.params.session);
  if (!s.sock && !s.starting && s.status === 'DISCONNECTED') {
    startSession(s.name);
  }
  res.json({
    session: s.name,
    status: s.status,
    hasQR: !!s.qr,
    number: s.phoneNumber,
    logs: logs.get(s.name) || [],
  });
});

// QR Image endpoint
app.get('/api/qr-image/:session', async (req, res) => {
  const s = getSessionObj(req.params.session);
  if (!s.sock && !s.starting && s.status !== 'CONNECTED') {
    await startSession(s.name);
  }
  if (s.status === 'CONNECTED') {
    return res.status(200).send('<h3>Session is already CONNECTED!</h3>');
  }
  if (!s.qr) {
    res.setHeader('Content-Type', 'text/html');
    return res.status(200).send(`
      <html><head><meta http-equiv="refresh" content="3"></head>
      <body style="font-family:sans-serif;text-align:center;padding:40px">
        <h3>QR ready ho raha hai (${s.status})... 3 sec mein auto-refresh hoga.</h3>
        <p><a href="/api/reset/${s.name}">Agar QR nahi aa raha toh yahan click karke Reset karein</a></p>
      </body></html>
    `);
  }
  try {
    const png = await qrcode.toBuffer(s.qr, { width: 320, margin: 2 });
    res.setHeader('Content-Type', 'image/png');
    return res.send(png);
  } catch (err) {
    return res.status(500).send('QR error: ' + err.message);
  }
});

// Reset corrupt/old session to force fresh QR
app.get('/api/reset/:session', async (req, res) => {
  const name = cleanName(req.params.session);
  const s = getSessionObj(name);
  try {
    if (s.sock) s.sock.end();
  } catch {}
  s.sock = null;
  s.qr = null;
  s.starting = false;
  s.status = 'DISCONNECTED';
  const authPath = path.join(SESSIONS_DIR, name);
  if (fs.existsSync(authPath)) {
    fs.rmSync(authPath, { recursive: true, force: true });
  }
  startSession(name);
  res.redirect(`/api/qr-image/${name}`);
});

// Simple GET/POST /api/send (for OTP, PHP scripts, Bulk sender, browser test)
app.all('/api/send', async (req, res) => {
  const sessionName = req.body?.session || req.query?.session || 'rp';
  const number = req.body?.number || req.body?.to || req.query?.number || req.query?.to || '';
  const text = req.body?.text || req.body?.message || req.query?.text || req.query?.message || '';

  const s = getSessionObj(sessionName);
  if (s.status !== 'CONNECTED' || !s.sock) {
    return res.status(400).json({
      error: `Session "${s.name}" is ${s.status}. Scan QR at /api/qr-image/${s.name}`,
    });
  }

  let digits = String(number).replace(/\D/g, '');
  if (digits.length === 10) digits = '91' + digits;
  const jid = String(number).includes('@') ? String(number).trim() : `${digits}@s.whatsapp.net`;

  if (!digits || !text) {
    return res.status(400).json({ error: 'bad-request', details: 'number and text are required' });
  }

  try {
    const sent = await s.sock.sendMessage(jid, { text: String(text) });
    addLog(s.name, `API sent to +${digits}`, 'success');
    res.json({ ok: true, id: sent?.key?.id, to: jid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Health check
app.get('/health', (req, res) => res.json({ ok: true, sessions: sessions.size }));

// Serve index.html on root
app.get('/', (req, res) => {
  const pubIndex = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(pubIndex)) return res.sendFile(pubIndex);
  res.send('RP Digital Trend WA Gateway is running');
});

app.listen(PORT, () => {
  console.log(`RP Digital Trend WA Gateway running on port ${PORT}`);
  startSession('rp');
});

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));
