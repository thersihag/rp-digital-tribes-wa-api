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
  Browsers,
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
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({ dest: UPLOADS_DIR });
const sessions = new Map();

const cleanName = (n) =>
  String(n || 'default').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'default';

function addLog(sessionName, message, type = 'info') {
  const s = sessions.get(sessionName);
  const entry = {
    time: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true }),
    message,
    type,
  };
  console.log('[' + sessionName + '] ' + message);
  if (s) {
    s.logs.unshift(entry);
    if (s.logs.length > 100) s.logs.pop();
  }
}

async function resolveTargetJid(sock, rawNumber, sessionName) {
  const digits = String(rawNumber || '').replace(/\D/g, '');
  if (!digits || digits.length < 10) return null;
  const number = digits.length === 10 ? '91' + digits : digits;
  let jid = number + '@s.whatsapp.net';

  try {
    const results = await sock.onWhatsApp(number);
    const exists = Array.isArray(results) ? results[0] : null;
    if (exists && exists.exists && exists.jid) {
      jid = exists.jid;
    } else if (exists && !exists.exists) {
      return { error: 'Number ' + number + ' is not on WhatsApp', number };
    }
  } catch (chkErr) {
    addLog(sessionName, 'onWhatsApp check skipped: ' + chkErr.message, 'info');
  }

  return { jid, number };
}

async function getOrInitSession(rawName) {
  const name = cleanName(rawName);
  if (sessions.has(name)) return sessions.get(name);

  const sessionDir = path.join(SESSIONS_DIR, name);
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  const s = {
    name,
    status: 'INITIALIZING',
    qr: null,        // raw QR string from Baileys
    qrDataUrl: null, // base64 PNG data URL for frontend <img>
    phoneNumber: null,
    sock: null,
    logs: [],
    wa: null,
  };
  sessions.set(name, s);

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
    addLog(name, 'Using WA Web version ' + version.join('.'), 'info');
  } catch (e) {
    addLog(name, 'Could not fetch latest WA version, using default: ' + e.message, 'info');
  }

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
    defaultQueryTimeoutMs: 60000,
  });
  s.sock = sock;

  // Attach wa-store listeners
  waStore.attach(name, sock, s);

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      s.qr = qr;
      s.status = 'QR_READY';
      try {
        s.qrDataUrl = await qrcode.toDataURL(qr, { width: 320, margin: 2 });
      } catch (e) {
        s.qrDataUrl = null;
      }
      addLog(name, 'QR Code generated! Waiting for scan...', 'info');
    }

    if (connection === 'open') {
      s.status = 'CONNECTED';
      s.qr = null;
      s.qrDataUrl = null;
      s.phoneNumber = sock.user && sock.user.id ? sock.user.id.split(':')[0] : null;
      addLog(name, 'Connected as +' + (s.phoneNumber || 'unknown'), 'success');
    }

    if (connection === 'close') {
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode
        : undefined;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      s.status = 'DISCONNECTED';
      s.qr = null;
      s.qrDataUrl = null;
      addLog(name, 'Disconnected (code ' + (code || 'unknown') + ')', 'error');

      if (shouldReconnect) {
        setTimeout(() => {
          sessions.delete(name);
          getOrInitSession(name).catch((e) => console.error('[' + name + '] Reconnect error:', e.message));
        }, 3000);
      } else {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        sessions.delete(name);
      }
    }
  });

  return s;
}

// Mount wa-store routes (/api/sessions, /api/wa/:s/*, /api/incoming/:s*, /api/agent/:s/*)
waStore.routes(app, {
  sessions,
  getOrInitSession,
  upload,
  sessionsDir: SESSIONS_DIR,
  addLog,
});

// ---------- STATUS & QR ROUTES ----------
app.get('/api/status/:session', async (req, res) => {
  try {
    const s = await getOrInitSession(req.params.session);
    res.json({
      success: true,
      session: s.name,
      status: s.status,
      connected: s.status === 'CONNECTED',
      number: s.phoneNumber,
      qr: s.qrDataUrl,
      qrImage: s.qrDataUrl,
      qrCode: s.qrDataUrl,
      rawQr: s.qr,
      logs: s.logs,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/qr/:session', async (req, res) => {
  try {
    const s = await getOrInitSession(req.params.session);
    res.json({
      success: !!s.qrDataUrl,
      session: s.name,
      status: s.status,
      qr: s.qrDataUrl,
      qrImage: s.qrDataUrl,
      rawQr: s.qr,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/qr-image/:session', async (req, res) => {
  try {
    const s = await getOrInitSession(req.params.session);
    if (s.status === 'CONNECTED') {
      return res.status(200).send('Session already CONNECTED');
    }
    if (!s.qr) {
      return res.status(404).send('QR not ready yet. Refresh in 2 seconds.');
    }
    const png = await qrcode.toBuffer(s.qr, { type: 'png', width: 320, margin: 2 });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(png);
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
  if (s && s.sock) {
    try { await s.sock.logout(); } catch (e) {}
  }
  sessions.delete(name);
  fs.rmSync(path.join(SESSIONS_DIR, name), { recursive: true, force: true });
  res.json({ success: true, message: 'Session ' + name + ' reset' });
});

// ---------- SIMPLE SEND API (GET & POST) ----------
async function handleSend(req, res) {
  const data = req.method === 'GET' ? req.query : (req.body || {});
  const name = cleanName(data.session || 'rp');
  const rawNumber = String(data.number || data.to || data.jid || '').replace(/\D/g, '');
  const text = String(data.text || data.message || data.body || '').trim();

  if (!rawNumber || !text) {
    return res.status(400).json({ error: 'number and text are required' });
  }

  try {
    const s = await getOrInitSession(name);
    if (!s.sock || s.status !== 'CONNECTED') {
      return res.status(400).json({
        error: 'Session "' + name + '" is not connected (status: ' + s.status + '). Scan QR first.',
      });
    }

    const resolved = await resolveTargetJid(s.sock, rawNumber, name);
    if (!resolved) {
      return res.status(400).json({ error: 'Invalid phone number' });
    }
    if (resolved.error) {
      return res.status(400).json({ error: resolved.error });
    }

    const sent = await s.sock.sendMessage(resolved.jid, { text });
    addLog(name, 'API sent to +' + resolved.number, 'success');
    res.json({ success: true, id: (sent && sent.key && sent.key.id) || null, to: resolved.jid });
  } catch (e) {
    const statusCode = (e && e.output && e.output.statusCode) || '';
    const detail = (e && e.output && e.output.payload && e.output.payload.message) || e.message || String(e);
    const extra = e && e.data ? JSON.stringify(e.data) : '';
    addLog(name, 'API send error (' + statusCode + '): ' + detail + ' ' + extra, 'error');
    res.status(500).json({
      error: detail,
      code: statusCode || undefined,
      sessionStatus: (sessions.get(name) && sessions.get(name).status) || 'UNKNOWN',
    });
  }
}

app.get('/api/send', handleSend);
app.post('/api/send', handleSend);
app.get('/send', handleSend);
app.post('/send', handleSend);

// ---------- BULK CAMPAIGN API ----------
async function handleCampaign(req, res) {
  const b = req.body || {};
  const name = cleanName(req.params.session || b.session || req.query.session || 'rp');
  const rawNumbers = String(b.numbers || b.phones || b.to || '').trim();
  const text = String(b.text || b.message || b.caption || '').trim();

  const numbers = rawNumbers
    .split(/[\n,;]+/)
    .map((n) => n.replace(/\D/g, ''))
    .filter((n) => n.length >= 10)
    .map((n) => (n.length === 10 ? '91' + n : n));

  if (!numbers.length) {
    return res.status(400).json({ error: 'No valid phone numbers provided' });
  }
  if (!text && !req.file) {
    return res.status(400).json({ error: 'Campaign text or image is required' });
  }

  let s;
  try {
    s = await getOrInitSession(name);
    if (s.status !== 'CONNECTED') {
      return res.status(400).json({ error: 'Session is not connected. Scan QR first.' });
    }
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }

  // Read uploaded image once (if any) before responding
  let mediaBuffer = null;
  let mediaMime = '';
  let mediaName = '';
  if (req.file) {
    try {
      mediaBuffer = fs.readFileSync(req.file.path);
      mediaMime = req.file.mimetype || '';
      mediaName = req.file.originalname || 'file';
      fs.unlink(req.file.path, () => {});
    } catch (e) {}
  }

  addLog(name, 'Campaign started for ' + numbers.length + ' number(s)', 'info');
  res.json({ success: true, total: numbers.length, message: 'Campaign started!' });

  // Send in background with safe delay, always using the latest active socket
  (async () => {
    for (let i = 0; i < numbers.length; i++) {
      const num = numbers[i];
      const activeSession = sessions.get(name);
      if (!activeSession || !activeSession.sock || activeSession.status !== 'CONNECTED') {
        addLog(name, '[' + (i + 1) + '/' + numbers.length + '] Stopped: session disconnected', 'error');
        break;
      }

      try {
        const resolved = await resolveTargetJid(activeSession.sock, num, name);
        if (!resolved || resolved.error) {
          addLog(
            name,
            '[' + (i + 1) + '/' + numbers.length + '] Skipped +' + num + ': ' + (resolved ? resolved.error : 'Invalid number'),
            'error'
          );
          continue;
        }

        let content;
        if (mediaBuffer) {
          if (mediaMime.startsWith('image/')) content = { image: mediaBuffer, caption: text };
          else if (mediaMime.startsWith('video/')) content = { video: mediaBuffer, caption: text };
          else content = { document: mediaBuffer, fileName: mediaName, mimetype: mediaMime, caption: text };
        } else {
          content = { text };
        }
        await activeSession.sock.sendMessage(resolved.jid, content);
        addLog(name, '[' + (i + 1) + '/' + numbers.length + '] Sent to +' + resolved.number, 'success');
      } catch (err) {
        const extra = err && err.data ? JSON.stringify(err.data) : '';
        addLog(name, '[' + (i + 1) + '/' + numbers.length + '] Failed +' + num + ': ' + err.message + ' ' + extra, 'error');
      }
      if (i < numbers.length - 1) {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    addLog(name, 'Campaign completed (' + numbers.length + ' numbers)', 'success');
  })();
}

app.post('/api/campaign', upload.single('image'), handleCampaign);
app.post('/api/campaign/:session', upload.single('image'), handleCampaign);
app.post('/api/bulk', upload.single('image'), handleCampaign);
app.post('/api/bulk/:session', upload.single('image'), handleCampaign);
app.post('/api/send-bulk', upload.single('image'), handleCampaign);
app.post('/api/send-bulk/:session', upload.single('image'), handleCampaign);

// Default root -> public/index.html
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log('RP Digital Trend Gateway running on port ' + PORT);
});
