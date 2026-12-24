// RP Digital Trend - Permanent Cloud WhatsApp Gateway (index.js)
// Works directly with your dashboard.html (No AI / No GROQ_API_KEY required)
// Dependencies: express, cors, multer, qrcode, pino, @whiskeysockets/baileys

import express from 'express';
import cors from 'cors';
import multer from 'multer';
import qrcode from 'qrcode';
import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const SESSIONS_DIR = path.join(__dirname, 'sessions');

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

// In-memory store for sessions
// sessions.get(name) => { sock, status, qr, chats: Map, messages: Map, sseClients: Set }
const sessions = new Map();

function getSessionObj(name) {
  const clean = String(name || 'rp').replace(/[^a-zA-Z0-9_-]/g, '') || 'rp';
  if (!sessions.has(clean)) {
    sessions.set(clean, {
      name: clean,
      sock: null,
      status: 'DISCONNECTED',
      qr: null,
      chats: new Map(),
      messages: new Map(), // jid -> Array of msg objects
      sseClients: new Set(),
      starting: false,
    });
  }
  return sessions.get(clean);
}

function broadcast(sessionObj, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sessionObj.sseClients) {
    try {
      res.write(payload);
    } catch {
      sessionObj.sseClients.delete(res);
    }
  }
}

function normalizeJid(input) {
  const raw = String(input || '').trim();
  if (raw.includes('@')) return raw;
  let d = raw.replace(/\D/g, '');
  if (d.length === 10) d = '91' + d;
  return `${d}@s.whatsapp.net`;
}

function extractText(m) {
  const msg = m?.message;
  if (!msg) return '';
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    ''
  );
}

function extractKind(m) {
  const msg = m?.message;
  if (!msg) return 'other';
  if (msg.imageMessage) return 'image';
  if (msg.videoMessage) return 'video';
  if (msg.audioMessage) return 'audio';
  if (msg.stickerMessage) return 'sticker';
  if (msg.documentMessage) return 'document';
  if (msg.locationMessage) return 'location';
  if (msg.contactMessage) return 'contact';
  if (msg.conversation || msg.extendedTextMessage) return 'text';
  return 'other';
}

function upsertMessage(sessionObj, rawMsg, fromMeOverride) {
  const jid = rawMsg?.key?.remoteJid;
  if (!jid || jid === 'status@broadcast') return null;

  const id = rawMsg.key.id || String(Date.now());
  const fromMe = fromMeOverride ?? !!rawMsg.key.fromMe;
  const tsRaw = Number(rawMsg.messageTimestamp || Math.floor(Date.now() / 1000));
  const ts = tsRaw > 1e12 ? Math.floor(tsRaw / 1000) : tsRaw;
  const isGroup = jid.endsWith('@g.us');
  const number = jid.split('@')[0];

  const msgObj = {
    id,
    jid,
    fromMe,
    ts,
    kind: extractKind(rawMsg),
    text: extractText(rawMsg),
    sender: isGroup && !fromMe ? rawMsg.pushName || '' : '',
    fileName: rawMsg?.message?.documentMessage?.fileName || '',
    status: rawMsg.status || (fromMe ? 2 : null),
  };

  if (!sessionObj.messages.has(jid)) sessionObj.messages.set(jid, []);
  const list = sessionObj.messages.get(jid);
  if (!list.some((x) => x.id === id)) {
    list.push(msgObj);
    if (list.length > 300) list.shift();
  }

  const existingChat = sessionObj.chats.get(jid) || {
    jid,
    name: rawMsg.pushName || (isGroup ? 'Group' : `+${number}`),
    number,
    phone: isGroup ? '' : `+${number}`,
    isGroup,
    unread: 0,
    ts: 0,
    last: null,
    aiOff: true,
  };

  existingChat.ts = Math.max(existingChat.ts || 0, ts);
  existingChat.last = { fromMe, kind: msgObj.kind, text: msgObj.text };
  if (!fromMe) existingChat.unread = (existingChat.unread || 0) + 1;
  if (!fromMe && rawMsg.pushName && existingChat.name.startsWith('+')) {
    existingChat.name = rawMsg.pushName;
  }

  sessionObj.chats.set(jid, existingChat);
  return { msg: msgObj, chat: existingChat };
}

async function startSession(name) {
  const s = getSessionObj(name);
  if (s.starting || s.status === 'CONNECTED') return s;
  s.starting = true;
  s.status = 'CONNECTING';

  try {
    const authPath = path.join(SESSIONS_DIR, s.name);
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

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        s.qr = qr;
        s.status = 'QR_READY';
      }
      if (connection === 'open') {
        s.status = 'CONNECTED';
        s.qr = null;
        s.starting = false;
        console.log(`[${s.name}] WhatsApp Connected!`);
      }
      if (connection === 'close') {
        s.starting = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        s.status = loggedOut ? 'LOGGED_OUT' : 'DISCONNECTED';
        s.qr = null;
        console.log(`[${s.name}] Connection closed (code: ${code}, loggedOut: ${loggedOut})`);
        if (!loggedOut) {
          setTimeout(() => startSession(s.name), 3000);
        }
      }
    });

    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages || []) {
        const res = upsertMessage(s, m);
        if (res) broadcast(s, 'message', res);
      }
    });
  } catch (err) {
    s.starting = false;
    s.status = 'ERROR';
    console.error(`[${s.name}] Start error:`, err.message);
  }

  return s;
}

// ---------- ROUTES ----------

// Sessions list
app.get('/api/sessions', (req, res) => {
  const dirs = fs.existsSync(SESSIONS_DIR)
    ? fs.readdirSync(SESSIONS_DIR).filter((d) => fs.statSync(path.join(SESSIONS_DIR, d)).isDirectory())
    : [];
  const names = new Set([...dirs, ...sessions.keys()]);
  if (names.size === 0) names.add('rp');
  const list = [...names].map((n) => {
    const s = getSessionObj(n);
    return { name: n, status: s.status };
  });
  res.json(list);
});

// Session status
app.get('/api/status/:session', async (req, res) => {
  const s = getSessionObj(req.params.session);
  if (s.status === 'DISCONNECTED' && !s.starting) startSession(s.name);
  res.json({ session: s.name, status: s.status, hasQR: !!s.qr });
});

// QR Image endpoint
app.get('/api/qr-image/:session', async (req, res) => {
  const s = getSessionObj(req.params.session);
  if (s.status === 'DISCONNECTED' && !s.starting) await startSession(s.name);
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
  const png = await qrcode.toBuffer(s.qr, { width: 320, margin: 2 });
  res.setHeader('Content-Type', 'image/png');
  res.send(png);
});

// Reset corrupt/old session to force fresh QR
app.get('/api/reset/:session', async (req, res) => {
  const name = String(req.params.session || 'rp').replace(/[^a-zA-Z0-9_-]/g, '') || 'rp';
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
  res.setHeader('Content-Type', 'image/png');
  res.send(png);
});

// Chats list
app.get('/api/wa/:session/chats', (req, res) => {
  const s = getSessionObj(req.params.session);
  const list = [...s.chats.values()].sort((a, b) => (b.ts || 0) - (a.ts || 0));
  res.json(list);
});

// Messages for a chat
app.get('/api/wa/:session/messages/:jid', (req, res) => {
  const s = getSessionObj(req.params.session);
  const jid = decodeURIComponent(req.params.jid);
  const limit = Number(req.query.limit || 150);
  const all = s.messages.get(jid) || [];
  const chat = s.chats.get(jid) || {
    jid,
    name: '+' + jid.split('@')[0],
    number: jid.split('@')[0],
    phone: '+' + jid.split('@')[0],
    isGroup: jid.endsWith('@g.us'),
    unread: 0,
    ts: 0,
    aiOff: true,
  };
  res.json({ chat, messages: all.slice(-limit) });
});

// Mark chat read
app.post('/api/wa/:session/read', (req, res) => {
  const s = getSessionObj(req.params.session);
  const jid = req.body?.jid;
  const chat = s.chats.get(jid);
  if (chat) {
    chat.unread = 0;
    broadcast(s, 'chat', chat);
  }
  res.json({ ok: true });
});

// Avatar placeholder (prevents 404 console spam)
app.get('/api/wa/:session/avatar/:jid', (req, res) => {
  res.status(404).end();
});

// SSE live events
app.get('/api/wa/:session/events', (req, res) => {
  const s = getSessionObj(req.params.session);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  s.sseClients.add(res);
  req.on('close', () => s.sseClients.delete(res));
});

// Dashboard Send Endpoint (FormData: jid, text, optional file)
app.post('/api/wa/:session/send', upload.single('file'), async (req, res) => {
  const s = getSessionObj(req.params.session);
  if (s.status !== 'CONNECTED' || !s.sock) {
    return res.status(400).json({ error: `Session "${s.name}" is not connected (${s.status})` });
  }

  const jid = normalizeJid(req.body?.jid || req.body?.number || '');
  const text = String(req.body?.text || '').trim();
  const file = req.file;

  if (!jid || (!text && !file)) {
    return res.status(400).json({ error: 'jid and text or file are required' });
  }

  try {
    let sent;
    if (file) {
      if (file.mimetype.startsWith('image/')) {
        sent = await s.sock.sendMessage(jid, { image: file.buffer, caption: text });
      } else if (file.mimetype.startsWith('video/')) {
        sent = await s.sock.sendMessage(jid, { video: file.buffer, caption: text });
      } else {
        sent = await s.sock.sendMessage(jid, {
          document: file.buffer,
          mimetype: file.mimetype,
          fileName: file.originalname || 'file',
          caption: text,
        });
      }
    } else {
      sent = await s.sock.sendMessage(jid, { text });
    }

    const stored = upsertMessage(s, sent, true);
    if (stored) broadcast(s, 'message', stored);
    res.json({ ok: true, msg: stored?.msg || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Simple GET/POST /api/send (for OTP, PHP scripts, Bulk sender, browser test)
app.all('/api/send', async (req, res) => {
  const sessionName = req.body?.session || req.query?.session || 'rp';
  const number = req.body?.number || req.body?.to || req.query?.number || req.query?.to || '';
  const text = req.body?.text || req.body?.message || req.query?.text || req.query?.message || '';

  const s = getSessionObj(sessionName);
  if (s.status !== 'CONNECTED' || !s.sock) {
    return res.status(400).json({ error: `Session "${s.name}" is ${s.status}. Scan QR at /api/qr-image/${s.name}` });
  }

  const jid = normalizeJid(number);
  if (!jid || !text) {
    return res.status(400).json({ error: 'bad-request', details: 'number and text are required' });
  }

  try {
    const sent = await s.sock.sendMessage(jid, { text: String(text) });
    const stored = upsertMessage(s, sent, true);
    if (stored) broadcast(s, 'message', stored);
    res.json({ ok: true, id: sent?.key?.id, to: jid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Stub AI endpoints so dashboard buttons never crash
app.post('/api/agent/:session/config', (req, res) => res.json({ ok: true, aiOff: true }));
app.post('/api/agent/:session/suggest', (req, res) => res.json({ text: '' }));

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
