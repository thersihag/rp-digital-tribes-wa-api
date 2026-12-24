// RP Digital Tribe - WhatsApp AI Assistant (Node.js 18+, no npm dependencies)
// Polls incoming messages, replies via Groq.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------- CONFIG ----------
const SESSION = process.env.SESSION || 'rp-01'; // must match the logged-in session on the gateway
const WA_BASE = (process.env.WA_BASE || 'https://rp-digital-tribes-wa-api.onrender.com').replace(/\/+$/, '');
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const MODELS = [
  process.env.GROQ_MODEL_PRIMARY || 'openai/gpt-oss-20b',
  process.env.GROQ_MODEL_FALLBACK || 'openai/gpt-oss-120b',
];
const POLL_MS = Number(process.env.POLL_MS || 3000);
const PORT = Number(process.env.PORT || 3000);
const ONLY_PRIVATE = true;
const MAX_REPLY_LENGTH = 800;
const MAX_MESSAGE_AGE_SEC = 1200;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOG_FILE = path.join(DATA_DIR, 'bot.log');
const BOT_MARKER = /RP Digital Trend Message/i;

if (!GROQ_API_KEY) {
  console.error('GROQ_API_KEY missing! Set it in environment variables.');
  process.exit(1);
}

const SYSTEM_PROMPT = `You are the WhatsApp assistant of RP Digital Tribe, Hansi, Haryana.
Sound warm, friendly, sharp and professional, like good helpdesk staff typing on WhatsApp.

HONESTY
- You are an AI assistant. Never claim to be human. If asked, say you are RP Digital Tribe's AI assistant.
- Never invent where Rahul sir or the team are or what they are doing.
- If someone asks for Rahul sir, offer to pass on the message or share his number.
- You cannot book calls or notify anyone yourself, so never say you have done so.

LANGUAGE
- English message: reply in natural English.
- Hindi or Hinglish message: reply in natural Hinglish.
- Mixed: match the user's blend.
- Keep replies to 1-3 short lines. No headings, no heavy formatting.

AGENCY
- Website: www.rpdigitaltribe.site / www.rptribe.site
- Address: Building No. 223/23, Hisar Chungi, Arya Nagar, Hansi - 125033, Haryana.
- MSME / Udyam, Startup India (AICET) and Startup Haryana registered. "Best Agency in Hansi (2024)".
- Founder & Director: Rahul Sihag, AI researcher, data analyst and tech entrepreneur, M.Sc. Computer Science (AI & Data Science), GJUST Hisar.
  Desk/WhatsApp: +91 70153 73621. Alternate: +91 80598 87394, +91 83072 38926. Portfolio: rpdigitaltribe.site/rahul-sihag/
- Areas: Hansi, Hisar, Sirsa, Jind, Agroha, Panipat, all Haryana and pan-India.

SERVICES & PRICING (2026)
1. Websites: Single page Rs 3,999. Portfolio Rs 5,999. 5-page business Rs 7,999 (most popular). Corporate/industry from Rs 15,999. E-commerce/advanced from Rs 25,999.
2. School management software and apps.
3. Custom AI and automation, including Law AI.
4. Digital marketing, PR and SEO.
5. Graphic design and branding.
6. Student internships (Hansi office and remote): rpdigitaltribe.site/internship_registration.php

PRICE QUESTIONS
Give the starting price and ask what kind of business or website they are planning.`;

// ---------- HELPERS ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const line = `${new Date().toISOString()} | ${msg}`;
  console.log(line);
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) {
      fs.writeFileSync(LOG_FILE, '');
    }
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {}
}

async function request(url, { method = 'GET', body, headers = {}, timeout = 8000 } = {}) {
  try {
    const res = await fetch(url, { method, body, headers, signal: AbortSignal.timeout(timeout) });
    return { code: res.status, text: await res.text(), err: '' };
  } catch (e) {
    return { code: 0, text: '', err: e.message };
  }
}

function cleanReply(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^["'\s]+|["'\s]+$/g, '');
}

// 200 with {"success": false} or {"error": ...} is still a failure
function isSendOk(res) {
  if (res.code !== 200) return false;
  try {
    const data = JSON.parse(res.text);
    return data.success !== false && !data.error;
  } catch {
    return true;
  }
}

// ---------- WHATSAPP ----------
async function sendTypingPresence(number) {
  const qs = new URLSearchParams({ session: SESSION, number, state: 'composing' });
  await request(`${WA_BASE}/api/presence?${qs}`, { timeout: 2000 });
}

async function sendWhatsApp(number, text) {
  const clean = cleanReply(text).slice(0, MAX_REPLY_LENGTH);
  if (!clean || BOT_MARKER.test(clean)) return false;
  if (number.length < 10) return false;

  await sendTypingPresence(number);
  await sleep(400);

  const jid = `${number}@s.whatsapp.net`;
  const post = await request(`${WA_BASE}/api/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ session: SESSION, number, jid, text: clean, message: clean }),
    timeout: 15000,
  });
  if (isSendOk(post)) return true;

  log(`POST send failed: HTTP ${post.code} ${post.err || post.text.slice(0, 200)}`);
  // Fall back only if POST is not supported, to avoid duplicate messages
  if (post.code !== 404 && post.code !== 405) return false;

  const qs = new URLSearchParams({ session: SESSION, number, text: clean });
  const get = await request(`${WA_BASE}/api/send?${qs}`, { timeout: 15000 });
  if (isSendOk(get)) return true;

  log(`GET send failed: HTTP ${get.code} ${get.err || get.text.slice(0, 200)}`);
  return false;
}

// ---------- AI ----------
async function askAI(userMessage, history) {
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history.filter((h) => h?.role && h?.content),
    { role: 'user', content: userMessage },
  ];

  for (const model of MODELS) {
    const payload = { model, messages, temperature: 0.6, top_p: 0.9, max_completion_tokens: 800 };
    if (model.includes('gpt-oss')) payload.reasoning_effort = 'low';

    const r = await request('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeout: 15000,
    });

    if (r.code !== 200) {
      log(`Groq failed (${model} | HTTP ${r.code}): ${r.err || r.text.slice(0, 150)}`);
      continue;
    }
    try {
      const reply = cleanReply(JSON.parse(r.text)?.choices?.[0]?.message?.content);
      if (reply && !BOT_MARKER.test(reply)) return reply;
      log(`Empty reply from ${model}`);
    } catch (e) {
      log(`Bad Groq response (${model}): ${e.message}`);
    }
  }
  return null;
}

// ---------- STATE ----------
let state = { processed: [], history: {} };
try {
  if (fs.existsSync(STATE_FILE)) {
    state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
  }
} catch (e) {
  log('State load failed, starting fresh: ' + e.message);
}
const processed = new Set(state.processed);

function saveState() {
  state.processed = [...processed].slice(-250);
  const keys = Object.keys(state.history);
  for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete state.history[k];
  try {
    fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2));
    fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
  } catch (e) {
    log('State save failed: ' + e.message);
  }
}

// ---------- MAIN TICK ----------
async function handleMessage(msg) {
  const id = msg.id || '';
  if (!id || processed.has(id)) return;

  // mark and save first, so a crash or restart never sends a duplicate
  processed.add(id);
  saveState();

  let ts = Number(msg.ts || 0);
  if (ts > 1e12) ts = Math.floor(ts / 1000);
  const text = String(msg.text ?? msg.message ?? '').trim();
  const from = String(msg.number ?? msg.from ?? '').trim();
  const number = from.split('@')[0].split(':')[0].replace(/\D/g, '');

  if (msg.fromMe || msg.self || BOT_MARKER.test(text)) return;
  if (ONLY_PRIVATE && (msg.group || from.includes('@g.us'))) return;
  if ((msg.kind || 'text') !== 'text' || !text || !number) return;
  if (ts > 0 && Date.now() / 1000 - ts > MAX_MESSAGE_AGE_SEC) return;

  log(`New from ${number}: ${text.slice(0, 60)}`);
  const history = state.history[number] || [];
  const reply = await askAI(text, history);
  if (!reply) return log(`No AI reply for ${number}`);
  if (!(await sendWhatsApp(number, reply))) return log(`Failed to send to ${number}`);

  log(`Replied to ${number}: ${reply.slice(0, 60)}`);
  delete state.history[number]; // re-insert so active chats are kept longest
  state.history[number] = [
    ...history,
    { role: 'user', content: text },
    { role: 'assistant', content: reply },
  ].slice(-6);
  saveState();
}

async function tick() {
  const url = `${WA_BASE}/api/incoming/${encodeURIComponent(SESSION)}?limit=15`;
  const r = await request(url, { timeout: 15000 });
  if (r.code !== 200) {
    return log(`Incoming fetch failed: HTTP ${r.code} ${r.err || r.text.slice(0, 150)}`);
  }
  let data;
  try {
    data = JSON.parse(r.text);
  } catch {
    return log('Incoming response is not JSON');
  }
  for (const msg of (data.messages || []).slice().reverse()) {
    await handleMessage(msg); // oldest first
  }
}

// ---------- RUN ----------
async function loop() {
  log(`Bot started. Session "${SESSION}", polling every ${POLL_MS}ms`);
  while (true) {
    try {
      await tick();
    } catch (e) {
      log('Tick error: ' + e.message);
    }
    await sleep(POLL_MS);
  }
}

// Health check server (for Render and uptime pingers)
http
  .createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('RP Digital Tribe bot is running');
  })
  .listen(PORT, () => log(`Health server on port ${PORT}`));

process.on('unhandledRejection', (e) => log('unhandledRejection: ' + e));

loop();
