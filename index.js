// Simple WhatsApp Message Sender (Node.js)
// No AI, No Groq API Key needed, No dependencies.
// Exposes simple GET/POST endpoints to send WhatsApp messages via your WA API.

import http from 'node:http';

// ---------- CONFIG ----------
const SESSION = process.env.SESSION || 'rp';
const WA_BASE = (process.env.WA_BASE || 'https://rp-digital-tribes-wa-api.onrender.com').replace(/\/+$/, '');
const PORT = Number(process.env.PORT || 3000);
const MAX_LENGTH = 1000;

// ---------- SEND FUNCTION ----------
async function sendWhatsApp(number, text, sessionName = SESSION) {
  const cleanNumber = String(number || '').replace(/\D/g, '');
  const cleanText = String(text || '').trim().slice(0, MAX_LENGTH);

  if (cleanNumber.length < 10 || !cleanText) {
    return { ok: false, status: 400, error: 'Valid number (10+ digits) and text are required.' };
  }

  // If user passed 10-digit Indian number, prepend 91
  const finalNumber = cleanNumber.length === 10 ? `91${cleanNumber}` : cleanNumber;
  const jid = `${finalNumber}@s.whatsapp.net`;

  try {
    // Method 1: Exact dashboard endpoint using FormData (POST /api/wa/:session/send)
    const fd = new FormData();
    fd.append('jid', jid);
    fd.append('text', cleanText);

    const res1 = await fetch(`${WA_BASE}/api/wa/${encodeURIComponent(sessionName)}/send`, {
      method: 'POST',
      body: fd,
      signal: AbortSignal.timeout(15000),
    });

    if (res1.ok) {
      const data = await res1.text();
      return { ok: true, status: 200, method: 'formdata', response: data };
    }

    // Method 2: Fallback to /api/send JSON POST
    const res2 = await fetch(`${WA_BASE}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        session: sessionName,
        number: finalNumber,
        text: cleanText,
      }),
      signal: AbortSignal.timeout(15000),
    });

    const data2 = await res2.text();
    if (res2.ok) {
      return { ok: true, status: 200, method: 'json', response: data2 };
    }

    return {
      ok: false,
      status: res2.status || 500,
      error: `WA API rejected request (${res1.status} / ${res2.status})`,
      details: data2,
    };
  } catch (err) {
    return { ok: false, status: 500, error: err.message };
  }
}

// ---------- HELPER: READ JSON BODY ----------
function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

// ---------- HTTP SERVER ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Health check
  if (url.pathname === '/' || url.pathname === '/health') {
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true, message: 'Simple WhatsApp Sender is running', session: SESSION }));
    return;
  }

  // Send endpoint (supports both GET and POST)
  // GET:  /send?number=919812012646&text=Hello&session=rp
  // POST: /send with JSON { "number": "919812012646", "text": "Hello", "session": "rp" }
  if (url.pathname === '/send') {
    let number = url.searchParams.get('number') || '';
    let text = url.searchParams.get('text') || url.searchParams.get('message') || '';
    let session = url.searchParams.get('session') || SESSION;

    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      number = body.number || number;
      text = body.text || body.message || text;
      session = body.session || session;
    }

    const result = await sendWhatsApp(number, text, session);
    res.writeHead(result.status);
    res.end(JSON.stringify(result));
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ ok: false, error: 'Route not found. Use /send' }));
});

server.listen(PORT, () => {
  console.log(`Simple WhatsApp Sender running on port ${PORT} (session: "${SESSION}")`);
});

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));
