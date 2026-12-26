// RP Digital Trend - WhatsApp Gateway (index.js) - Baileys 7
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const qrcode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const waStore = require('./wa-store');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, 'sessions');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({ dest: UPLOADS_DIR });
const sessions = new Map();
const sentCache = new Map(); // message id -> content, needed when WhatsApp asks for a resend
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanName = (n) =>
  String(n || 'default').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'default';

function addLog(sessionName, message, type = 'info') {
  console.log(`[${sessionName}] ${message}`);
  const s = sessions.get(sessionName);
  if (!s) return;
  s.logs.unshift({
    time: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true }),
    message,
    type,
  });
  if (s.logs.length > 100) s.logs.pop();
}

function remember(sent) {
  if (!sent?.key?.id || !sent.message) return;
  sentCache.set(sent.key.id, sent.message);
  if (sentCache.size > 1000) sentCache.delete(sentCache.keys().next().value);
}

async function connect(s) {
  const baileys = await import('@whiskeysockets/baileys');
  const makeWASocket = baileys.makeWASocket || baileys.default;
  const { useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestWaWebVersion } = baileys;

  const sessionDir = path.join(SESSIONS_DIR, s.name);
  fs.mkdirSync(sessionDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

  // An outdated WhatsApp Web version is rejected with 405 and no QR appears
  const { version, isLatest } = await fetchLatestWaWebVersion();
  addLog(s.name, `WA Web version ${version.join('.')} (live: ${isLatest})`);
  if (sessions.get(s.name) !== s) return; // reset while we were loading

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    defaultQueryTimeoutMs: 60000,
    getMessage: async (key) => sentCache.get(key.id),
  });
  s.sock = sock;
  waStore.attach(s.name, sock, s);
  sock.ev.on('creds.update', saveCreds);

  // Shows why a message was refused after it was "sent"
  sock.ev.on('messages.update', (updates) => {
    for (const { key, update } of updates) {
      if (key.fromMe && update.status === 0) {
        addLog(s.name, `WhatsApp REJECTED message to ${key.remoteJid}: ${(update.messageStubParameters || []).join(' ')}`, 'error');
      }
    }
  });

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (sessions.get(s.name) !== s) return; // old socket
    if (qr) {
      s.qr = qr;
      s.status = 'QR_READY';
      s.qrDataUrl = await qrcode.toDataURL(qr, { width: 320, margin: 2 }).catch(() => null);
      addLog(s.name, 'QR code generated, waiting for scan');
    }
    if (connection === 'open') {
      s.status = 'CONNECTED';
      s.qr = s.qrDataUrl = null;
      s.phoneNumber = sock.user?.id?.split(':')[0] || null;
      addLog(s.name, `Connected as +${s.phoneNumber}`, 'success');
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      s.status = 'DISCONNECTED';
      s.qr = s.qrDataUrl = null;
      addLog(s.name, `Disconnected (code ${code || 'unknown'}: ${lastDisconnect?.error?.message})`, 'error');

      if (code === DisconnectReason.loggedOut) {
        sessions.delete(s.name);
        fs.rmSync(sessionDir, { recursive: true, force: true });
      } else {
        setTimeout(() => start(s), 3000); // same object, so logs and chats are kept
      }
    }
  });
}

function start(s) {
  if (sessions.get(s.name) !== s) return;
  connect(s).catch((e) => {
    addLog(s.name, `Connect error: ${e.message}`, 'error');
    setTimeout(() => start(s), 10000);
  });
}

async function getOrInitSession(rawName) {
  const name = cleanName(rawName);
  if (sessions.has(name)) return sessions.get(name);
  const s = { name, status: 'INITIALIZING', qr: null, qrDataUrl: null, phoneNumber: null, sock: null, logs: [], wa: null };
  sessions.set(name, s);
  start(s);
  return s;
}

// Gives a waking server time to reconnect a saved session
async function waitConnected(s, ms = 20000) {
  const end = Date.now() + ms;
  while (s.status !== 'CONNECTED' && s.status !== 'QR_READY' && Date.now() < end) await sleep(500);
  return s.status === 'CONNECTED';
}

// Returns the real WhatsApp JID, or null if the number is not on WhatsApp
async function findJid(s, number) {
  const result = await s.sock.onWhatsApp(number);
  return result?.[0]?.exists ? result[0].jid : null;
}

const fixNumber = (n) => {
  const d = String(n || '').replace(/\D/g, '');
  return d.length === 10 ? '91' + d : d;
};

waStore.routes(app, { sessions, getOrInitSession, upload, sessionsDir: SESSIONS_DIR, addLog });

// ---------- STATUS & QR ----------
app.get('/api/status/:session', async (req, res) => {
  const s = await getOrInitSession(req.params.session);
  res.json({
    success: true, session: s.name, status: s.status, connected: s.status === 'CONNECTED',
    number: s.phoneNumber, qr: s.qrDataUrl, qrImage: s.qrDataUrl, qrCode: s.qrDataUrl,
    rawQr: s.qr, logs: s.logs,
  });
});

app.get('/api/qr/:session', async (req, res) => {
  const s = await getOrInitSession(req.params.session);
  res.json({ success: !!s.qrDataUrl, session: s.name, status: s.status, qr: s.qrDataUrl, qrImage: s.qrDataUrl, rawQr: s.qr });
});

app.get('/api/qr-image/:session', async (req, res) => {
  try {
    const s = await getOrInitSession(req.params.session);
    if (s.status === 'CONNECTED') return res.send('Session already CONNECTED');
    if (!s.qr) return res.status(404).send('QR not ready yet. Refresh in 2 seconds.');
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    res.send(await qrcode.toBuffer(s.qr, { type: 'png', width: 320, margin: 2 }));
  } catch (e) {
    res.status(500).send(e.message);
  }
});

app.get('/api/logs/:session', async (req, res) => {
  const s = await getOrInitSession(req.params.session);
  res.json({ success: true, logs: s.logs });
});

app.post('/api/reset/:session', async (req, res) => {
  const name = cleanName(req.params.session);
  const s = sessions.get(name);
  sessions.delete(name);
  try { await s?.sock?.logout(); } catch {}
  fs.rmSync(path.join(SESSIONS_DIR, name), { recursive: true, force: true });
  res.json({ success: true, message: `Session ${name} reset` });
});

// ---------- SEND ----------
async function handleSend(req, res) {
  const data = req.method === 'GET' ? req.query : req.body || {};
  const name = cleanName(data.session || 'rp');
  const number = fixNumber(data.number || data.to || data.jid);
  const text = String(data.text || data.message || data.body || '').trim();
  if (!number || !text) return res.status(400).json({ error: 'number and text are required' });

  try {
    const s = await getOrInitSession(name);
    if (!(await waitConnected(s))) {
      return res.status(400).json({ error: `Session "${name}" is not connected (status: ${s.status}). Scan QR first.` });
    }
    const jid = await findJid(s, number);
    if (!jid) return res.status(400).json({ error: `Number ${number} is not on WhatsApp` });
    const sent = await s.sock.sendMessage(jid, { text });
    remember(sent);
    addLog(name, `API submitted to +${number}`, 'success');
    res.json({ success: true, id: sent?.key?.id || null, to: jid });
  } catch (e) {
    addLog(name, `API send error: ${e.message}`, 'error');
    res.status(500).json({ error: e.message, code: e?.output?.statusCode });
  }
}
for (const route of ['/api/send', '/send']) {
  app.get(route, handleSend);
  app.post(route, handleSend);
}

// ---------- BULK ----------
async function handleCampaign(req, res) {
  const b = req.body || {};
  const name = cleanName(req.params.session || b.session || req.query.session || 'rp');
  const text = String(b.text || b.message || b.caption || '').trim();
  const numbers = String(b.numbers || b.phones || b.to || '')
    .split(/[\n,;]+/).map(fixNumber).filter((n) => n.length >= 11);

  let media = null;
  if (req.file) {
    media = { buf: fs.readFileSync(req.file.path), mime: req.file.mimetype || '', name: req.file.originalname || 'file' };
    fs.unlink(req.file.path, () => {});
  }
  if (!numbers.length) return res.status(400).json({ error: 'No valid phone numbers provided' });
  if (!text && !media) return res.status(400).json({ error: 'Campaign text or image is required' });

  const s = await getOrInitSession(name);
  if (!(await waitConnected(s))) return res.status(400).json({ error: `Session "${name}" is not connected. Scan QR first.` });

  let content = { text };
  if (media) {
    if (media.mime.startsWith('image/')) content = { image: media.buf, caption: text };
    else if (media.mime.startsWith('video/')) content = { video: media.buf, caption: text };
    else content = { document: media.buf, fileName: media.name, mimetype: media.mime, caption: text };
  }

  addLog(name, `Campaign started for ${numbers.length} number(s)`);
  res.json({ success: true, total: numbers.length, message: 'Campaign started!' });

  (async () => {
    for (let i = 0; i < numbers.length; i++) {
      const tag = `[${i + 1}/${numbers.length}] +${numbers[i]}`;
      try {
        if (!(await waitConnected(s))) throw new Error('session not connected');
        const jid = await findJid(s, numbers[i]);
        if (!jid) throw new Error('not on WhatsApp');
        remember(await s.sock.sendMessage(jid, content));
        addLog(name, `${tag} submitted`, 'success');
      } catch (e) {
        addLog(name, `${tag} failed: ${e.message}`, 'error');
      }
      if (i < numbers.length - 1) await sleep(8000 + Math.random() * 7000);
    }
    addLog(name, 'Campaign completed', 'success');
  })();
}
for (const route of ['/api/campaign', '/api/bulk', '/api/send-bulk']) {
  app.post(route, upload.single('image'), handleCampaign);
  app.post(`${route}/:session`, upload.single('image'), handleCampaign);
}

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.listen(PORT, () => console.log(`RP Digital Trend Gateway running on port ${PORT}`));
