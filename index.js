// RP Digital Tribe - WhatsApp AI Assistant (Node.js)
// Polls incoming messages, replies via Groq.
// Requires Node 18+ (built-in fetch). No npm dependencies.
// Run: GROQ_API_KEY=your_key SESSION=your_session node rp-whatsapp-bot.mjs

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------- CONFIG (env variables) ----------
const SESSION = process.env.SESSION || 'rp-01'; // must match the logged-in session on the gateway
const WA_BASE = process.env.WA_BASE || 'https://rp-digital-tribes-wa-api.onrender.com';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const MODEL_PRIMARY = process.env.GROQ_MODEL_PRIMARY || 'openai/gpt-oss-20b';
const MODEL_FALLBACK = process.env.GROQ_MODEL_FALLBACK || 'openai/gpt-oss-120b';
const POLL_MS = Number(process.env.POLL_MS || 3000);
const PORT = Number(process.env.PORT || 3000);
const ONLY_PRIVATE = true;
const MAX_REPLY_LENGTH = 800;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOG_FILE = path.join(DATA_DIR, 'bot.log');
const SID = encodeURIComponent(SESSION);

if (!GROQ_API_KEY) {
  console.error('GROQ_API_KEY missing! Set it in environment variables.');
  process.exit(1);
}

const SYSTEM_PROMPT = `You are the WhatsApp assistant for RP Digital Tribe's official helpdesk in Hansi, Haryana.
You sound friendly, sharp and professional, and write the way people chat on WhatsApp.
If someone asks whether you are a bot or a human, say honestly that you are RP Digital Tribe's AI assistant.
Never claim to know where a team member is or what they are doing, and never promise an action you cannot perform.

=== LANGUAGE MIRRORING (VERY IMPORTANT) ===
- English message: reply in natural, crisp, conversational English.
- Hindi / Hinglish message: reply in warm, casual, professional Hinglish.
- Mixed: match the user's blend.
- Keep replies SHORT and DIRECT (1 to 3 lines).

=== AGENCY DETAILS ===
- Agency: RP Digital Tribe (www.rpdigitaltribe.site / www.rptribe.site)
- Address: Building No. 223/23, Hisar Chungi, Arya Nagar, Hansi - 125033, Haryana, India.
- Recognition: MSME / Udyam Registered, Startup India (AICET) Registered, Startup Haryana Registered. Awarded "Best Agency in Hansi (2024)".
- Founder & Director: Rahul Sihag
  - AI Researcher, Data Analyst and Tech Entrepreneur.
  - M.Sc. Computer Science (AI & Data Science) at GJUST, Hisar.
  - Direct Desk / WhatsApp: +91 70153 73621 | Alternate: +91 80598 87394, +91 83072 38926
  - Portfolio: rpdigitaltribe.site/rahul-sihag/
- Regional base: Hansi, Hisar, Sirsa, Jind, Agroha, Panipat, across Haryana and pan-India.

=== SERVICES & PRICING (2026) ===
1. Website Development:
  - Single-Page Website: ₹3,999 (landing page, responsive, enquiry button, basic SEO).
  - Personal Portfolio: ₹5,999 (showcase, CV download, projects, contact form).
  - 5-Page Business Website: ₹7,999 (most popular: About, Services, Contact, WhatsApp and Maps).
  - Corporate and Industry Platforms: from ₹15,999 (hospitals, hotels, real estate, gyms).
  - Advanced and E-Commerce Platforms: from ₹25,999 (online stores, payment gateway, college systems).
2. School Management Software and Apps: attendance, fees, student database, parent app, exams.
3. Custom AI and Automation: business AI, task workflows, Law AI.
4. Digital Marketing, PR and SEO: Google Knowledge Panel setup, media coverage, search ranking.
5. Graphic Design and Branding: brand identity, logos, festival posters, UI/UX.
6. Student Internships: Hansi office + remote, apply at rpdigitaltribe.site/internship_registration.php

=== REPLY EXAMPLES ===
- Asked for Rahul:
  - English: "Hey! I'm the RP Digital Tribe assistant. For Rahul sir, you can message or call +91 70153 73621. How can I help meanwhile?"
  - Hinglish: "Hello ji! Main RP Digital Tribe ka assistant hoon. Rahul sir se baat ke liye +91 70153 73621 par call ya message kar sakte hain. Tab tak main kya help karoon?"
- "Hi" / "Hello":
  - English: "Hello! Welcome to RP Digital Tribe. How can I help with a website, software or digital marketing?"
  - Hinglish: "Namaste! RP Digital Tribe mein swagat hai. Website, software ya digital marketing, kis cheez ki requirement hai?"
- Price questions: give the starting price (₹3,999 single page / ₹7,999 five-page business) and ask what kind of business or website they are planning.
- No markdown headings, no heavy asterisks.`;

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
    const text = await res.text();
    return { code: res.status, text, err: '' };
  } catch (e) {
    return { code: 0, text: '', err: e.message };
  }
}

function cleanText(value) {
  return String(value || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^["'\s]+|["'\s]+$/g, '');
}

// HTTP 200 can still carry an error in the JSON body
function isSent(r) {
  if (r.code !== 200) return false;
  try {
    const data = JSON.parse(r.text);
    return !(data.error || data.success === false);
  } catch {
    return true;
  }
}

async function sendTypingPresence(number) {
  const jid = `${number}@s.whatsapp.net`;
  const urls = [
    `${WA_BASE}/api/presence?session=${SID}&number=${number}&state=composing`,
    `${WA_BASE}/api/presence/${SID}?jid=${encodeURIComponent(jid)}&state=composing`,
  ];
  await Promise.all(urls.map((u) => request(u, { timeout: 2000 })));
}

async function sendWhatsApp(number, text) {
  const clean = cleanText(text).slice(0, MAX_REPLY_LENGTH);
  if (!clean || /RP Digital Trend Message/i.test(clean)) return false;

  const cleanNumber = String(number).replace(/\D/g, '');
  if (cleanNumber.length < 10) return false;
  const jid = `${cleanNumber}@s.whatsapp.net`;

  await sendTypingPresence(cleanNumber);
  await sleep(400);

  const post = await request(`${WA_BASE}/api/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ session: SESSION, number: cleanNumber, to: jid, jid, text: clean, message: clean }),
    timeout: 10000,
  });
  if (isSent(post)) return true;
  log(`POST send: HTTP ${post.code} ${post.err || post.text.slice(0, 200)}`);

  // Fall back only if POST isn't supported, so a timeout can't cause a double message
  if (post.code !== 404 && post.code !== 405) return false;

  const qs = new URLSearchParams({ session: SESSION, number: cleanNumber, text: clean });
  const get = await request(`${WA_BASE}/api/send?${qs}`, { timeout: 10000 });
  if (isSent(get)) return true;
  log(`GET send: HTTP ${get.code} ${get.err || get.text.slice(0, 200)}`);
  return false;
}

async function askAI(userMessage, history = []) {
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history.filter((h) => h && h.role && h.content),
    { role: 'user', content: userMessage },
  ];

  for (const model of [MODEL_PRIMARY, MODEL_FALLBACK]) {
    const payload = { model, messages, temperature: 0.6, max_completion_tokens: 800, top_p: 0.9 };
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
      const reply = cleanText(JSON.parse(r.text)?.choices?.[0]?.message?.content);
      if (reply && !/RP Digital Trend Message/i.test(reply)) return reply;
      log(`Empty reply from ${model}`);
    } catch (e) {
      log(`Bad Groq response (${model}): ${e.message}`);
    }
  }
  return null;
}

// ---------- STATE ----------
let state = { last_ts: 0, processed: [], history: {} };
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
async function tick() {
  const r = await request(`${WA_BASE}/api/incoming/${SID}?limit=15`);
  if (r.code !== 200 || !r.text) {
    log(`Incoming fetch failed: HTTP ${r.code} | ${r.err || r.text.slice(0, 150)}`);
    return;
  }

  let data;
  try {
    data = JSON.parse(r.text);
  } catch {
    log('Incoming response is not JSON');
    return;
  }

  const msgs = (data.messages || []).slice().reverse(); // oldest first

  for (const msg of msgs) {
    const id = msg.id || '';
    if (!id || processed.has(id)) continue;

    let ts = Number(msg.ts || 0);
    if (ts > 1e12) ts = Math.floor(ts / 1000);
    const text = String(msg.text ?? msg.message ?? '').trim();
    const number = String(msg.number ?? msg.from ?? '').trim();
    const cleanNo = number.split('@')[0].split(':')[0].replace(/\D/g, '');
    const isGroup = !!msg.group || number.includes('@g.us');
    const fromMe = !!msg.fromMe || !!msg.self;
    const kind = msg.kind || 'text';

    // save before replying, so a restart never answers the same message twice
    processed.add(id);
    saveState();

    if (fromMe || /RP Digital Trend Message/i.test(text)) continue;
    if (ONLY_PRIVATE && isGroup) continue;
    if (kind !== 'text' || !text || !cleanNo) continue;
    if (ts > 0 && Date.now() / 1000 - ts > 1200) continue; // older than 20 min

    log(`New from ${cleanNo}: ${text.slice(0, 60)}`);

    const history = state.history[cleanNo] || [];
    const reply = await askAI(text, history);
    if (!reply) {
      log(`AI returned no response for ${cleanNo}`);
      continue;
    }

    if (await sendWhatsApp(cleanNo, reply)) {
      log(`Replied to ${cleanNo}: ${reply.slice(0, 60)}`);
      state.history[cleanNo] = [
        ...history,
        { role: 'user', content: text },
        { role: 'assistant', content: reply },
      ].slice(-6);
      if (ts > state.last_ts) state.last_ts = ts;
      saveState();
    } else {
      log(`Failed to send to ${cleanNo}`);
    }
  }
}

// ---------- RUN FOREVER (next tick starts after the previous one ends) ----------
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

// Health check server (Render)
http
  .createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('RP Digital Tribe bot is running');
  })
  .listen(PORT, () => log(`Health server on port ${PORT}`));

process.on('unhandledRejection', (e) => log('unhandledRejection: ' + e));

loop();
