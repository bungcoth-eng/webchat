'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const HISTORY_LIMIT = 100;
const MAX_TEXT_LENGTH = 2000;

// ---------------------------------------------------------------------------
// Static configuration
// ---------------------------------------------------------------------------
const GOOGLE_TRANSLATE_URL = 'https://translate.googleapis.com/translate_a/single';
const GOOGLE_TTS_URL = 'https://translate.google.com/translate_tts';
const TTS_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// ---------------------------------------------------------------------------
// In-memory per-room message history (last 100 messages)
// ---------------------------------------------------------------------------
const roomHistory = new Map();

// Per-room participant nick registry, used to protect user names from being
// translated as common words.
const roomNicks = new Map();

// In-memory image store: id -> { buf, ct, expires }
const imageStore = new Map();
const IMAGE_TTL_MS = 60 * 60 * 1000; // 1 hour

function getRoomNicks(room) {
  const set = roomNicks.get(room);
  return set ? Array.from(set) : [];
}

function addRoomNick(room, nick) {
  let set = roomNicks.get(room);
  if (!set) {
    set = new Set();
    roomNicks.set(room, set);
  }
  set.add(nick);
}

function removeRoomNick(room, nick) {
  const set = roomNicks.get(room);
  if (set) {
    set.delete(nick);
    if (set.size === 0) roomNicks.delete(room);
  }
}

// Live room members: room -> Map(socketId -> nick)
const roomMembers = new Map();

function addMember(room, id, nick) {
  let m = roomMembers.get(room);
  if (!m) {
    m = new Map();
    roomMembers.set(room, m);
  }
  m.set(id, nick);
}

function removeMember(room, id) {
  const m = roomMembers.get(room);
  if (m) {
    m.delete(id);
    if (m.size === 0) roomMembers.delete(room);
  }
}

function memberList(room) {
  const m = roomMembers.get(room);
  if (!m) return [];
  return Array.from(m.entries()).map(([id, nick]) => ({ id, nick }));
}

function appendHistory(room, msg) {
  let list = roomHistory.get(room);
  if (!list) {
    list = [];
    roomHistory.set(room, list);
  }
  list.push(msg);
  while (list.length > HISTORY_LIMIT) {
    list.shift();
  }
}

function getHistory(room) {
  const list = roomHistory.get(room);
  return list ? list.slice() : [];
}

// ---------------------------------------------------------------------------
// Language detection + mapping
// Thai script range: U+0E00 - U+0E7F. Anything else => Vietnamese.
// ---------------------------------------------------------------------------
const THAI_RE = /[\u0E00-\u0E7F]/;

function detectLanguage(text) {
  return THAI_RE.test(text) ? 'th' : 'vi';
}

function targetLanguage(source) {
  return source === 'th' ? 'vi' : 'th';
}

function languageName(code) {
  return code === 'th' ? 'TH' : 'VN';
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function buildTranslateUrl(q, tl) {
  const params = new URLSearchParams({
    client: 'gtx',
    sl: 'auto',
    tl: tl,
    dt: 't',
    q: q,
  });
  return `${GOOGLE_TRANSLATE_URL}?${params.toString()}`;
}

function parseTranslateJson(body) {
  // Body is a JSON array. Translated text is the concatenation of
  // result[0][i][0] for each sentence i.
  const parsed = JSON.parse(body);
  if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) {
    throw new Error('Unexpected translate response shape');
  }
  let out = '';
  for (const segment of parsed[0]) {
    if (Array.isArray(segment) && typeof segment[0] === 'string') {
      out += segment[0];
    }
  }
  return out;
}

function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

// ---------------------------------------------------------------------------
// Name preservation: protect user-registered proper nouns from translation.
// Names are replaced with PUA (Private Use Area) tokens before sending to
// Google, then restored after translation so they survive verbatim.
// ---------------------------------------------------------------------------
const NAME_TOKEN_PREFIX = 'ZXQNAME';
const NAME_TOKEN_SUFFIX = 'QZX';

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function protectNames(text, names) {
  const list = (names || [])
    .map((n) => String(n).trim().slice(0, 32))
    .filter((n) => n.length > 0);
  if (!list.length) return { text, map: {} };

  const map = {};
  let replaced = text;
  let idx = 0;
  for (const name of list) {
    const re = new RegExp(escapeRegExp(name), 'gi');
    replaced = replaced.replace(re, () => {
      idx += 1;
      const token = NAME_TOKEN_PREFIX + idx + NAME_TOKEN_SUFFIX;
      map[token] = name;
      return token;
    });
  }
  return { text: replaced, map };
}

function restoreNames(text, map) {
  if (!Object.keys(map).length) return text;
  let out = text;
  for (const [token, name] of Object.entries(map)) {
    out = out.split(token).join(name);
  }
  return out;
}

async function translateProtected(q, tl, names) {
  const protectedResult = protectNames(q, names);
  const resp = await fetchWithTimeout(
    buildTranslateUrl(protectedResult.text, tl),
    { redirect: 'follow' },
    15000
  );
  if (!resp.ok) {
    throw new Error('Upstream translate status ' + resp.status);
  }
  const translated = parseTranslateJson(await resp.text());
  return restoreNames(translated, protectedResult.map);
}

async function proxyTranslate(req, res) {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const tlRaw = typeof req.query.tl === 'string' ? req.query.tl : '';
  const tl = tlRaw === 'th' || tlRaw === 'vi' ? tlRaw : 'vi';

  if (!q.trim()) {
    return res.status(400).json({ error: 'Missing q parameter' });
  }
  if (q.length > MAX_TEXT_LENGTH) {
    return res.status(400).json({ error: 'q too long' });
  }

  try {
    const resp = await fetchWithTimeout(
      buildTranslateUrl(q, tl),
      { redirect: 'follow' },
      15000
    );
    if (!resp.ok) {
      return res.status(resp.status).json({ error: 'Upstream translate error' });
    }
    const text = await resp.text();
    const translated = parseTranslateJson(text);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.json({ translated, sl: 'auto', tl });
  } catch (err) {
    console.error('[translate] failed:', err.message);
    res.status(502).json({ error: 'Translation service unavailable' });
  }
}

async function proxyTts(req, res) {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const tlRaw = typeof req.query.tl === 'string' ? req.query.tl : '';
  const tl = tlRaw === 'th' || tlRaw === 'vi' ? tlRaw : 'vi';

  if (!q.trim()) {
    return res.status(400).json({ error: 'Missing q parameter' });
  }
  if (q.length > MAX_TEXT_LENGTH) {
    return res.status(400).json({ error: 'q too long' });
  }

  try {
    const params = new URLSearchParams({
      ie: 'UTF-8',
      q: q,
      tl: tl,
      client: 'tw-ob',
    });
    const resp = await fetchWithTimeout(
      `${GOOGLE_TTS_URL}?${params.toString()}`,
      {
        redirect: 'follow',
        headers: { 'User-Agent': TTS_USER_AGENT },
      },
      20000
    );
    if (!resp.ok) {
      return res.status(resp.status).json({ error: 'Upstream TTS error' });
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length === 0) {
      return res.status(502).json({ error: 'Empty audio response' });
    }
    const audioType = resp.headers.get('content-type') || 'audio/mpeg';
    res.setHeader('Content-Type', audioType);
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(buf);
  } catch (err) {
    console.error('[tts] failed:', err.message);
    res.status(502).json({ error: 'TTS service unavailable' });
  }
}

// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/translate', proxyTranslate);
app.get('/tts', proxyTts);

// --- Image store (chat photo uploads) ---
const IMAGE_MAX_BYTES = 8 * 1024 * 1024; // 8 MB
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

app.post('/image', (req, res) => {
  const ctRaw = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ct = IMAGE_TYPES.has(ctRaw) ? ctRaw : null;
  if (!ct) {
    return res.status(415).json({ error: 'Unsupported image type' });
  }
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > IMAGE_MAX_BYTES) {
      res.status(413).json({ error: 'Image too large' });
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (size === 0) {
      return res.status(400).json({ error: 'Empty image' });
    }
    const id = require('crypto').randomBytes(16).toString('hex');
    imageStore.set(id, { buf: Buffer.concat(chunks), ct, expires: Date.now() + IMAGE_TTL_MS });
    const now = Date.now();
    for (const [k, v] of imageStore) {
      if (v.expires < now) imageStore.delete(k);
    }
    res.json({ id });
  });
  req.on('error', () => res.status(400).json({ error: 'Bad request' }));
});

app.get('/image/:id', (req, res) => {
  const entry = imageStore.get(req.params.id);
  if (!entry || entry.expires < Date.now()) {
    imageStore.delete(req.params.id);
    return res.status(404).json({ error: 'Image not found or expired' });
  }
  res.setHeader('Content-Type', entry.ct);
  res.setHeader('Content-Length', entry.buf.length);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.end(entry.buf);
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 3 * 1024 * 1024,
  pingInterval: 10000,
  pingTimeout: 20000,
});

io.on('connection', (socket) => {
  let currentRoom = null;
  let currentNick = null;

  socket.on('join', (payload) => {
    const room = String(payload && payload.room || '').trim().slice(0, 64) || 'lobby';
    const nick = String(payload && payload.nick || '').trim().slice(0, 32) || 'anonymous';

    // Leave any previously joined room.
    if (currentRoom) {
      socket.leave(currentRoom);
      if (currentNick) removeRoomNick(currentRoom, currentNick);
      removeMember(currentRoom, socket.id);
      io.to(currentRoom).emit('members', memberList(currentRoom));
      socket.to(currentRoom).emit('sys', {
        room: currentRoom,
        text: `${currentNick} left the room`,
      });
    }

    currentRoom = room;
    currentNick = nick;
    socket.join(room);
    addRoomNick(room, nick);
    addMember(room, socket.id, nick);

    console.log(`[join] ${nick} joined room "${room}" (socket ${socket.id})`);
    socket.emit('sys', { room, text: `You joined room "${room}"` });
    socket.to(room).emit('sys', { room, text: `${nick} joined the room` });
    io.to(room).emit('members', memberList(room));

    // Send stored history to the joining socket only.
    socket.emit('history', { room, messages: getHistory(room) });
  });

  socket.on('msg', (payload) => handleMessage(socket, payload, false));
  socket.on('voice', (payload) => handleMessage(socket, payload, true));

  // --- WebRTC call signaling (pure relay, room-scoped) ---
  function emitToRoom(eventName, payload) {
    const room = currentRoom || 'lobby';
    if (!socket.rooms.has(room)) return;
    io.to(room).emit(eventName, Object.assign({ from: currentNick || 'anonymous' }, payload));
  }

  socket.on('call-offer', (payload) => emitToRoom('call-offer', { sdp: payload && payload.sdp }));
  socket.on('call-answer', (payload) => emitToRoom('call-answer', { sdp: payload && payload.sdp }));
  socket.on('ice', (payload) => emitToRoom('ice', { candidate: payload && payload.candidate }));
  socket.on('call-end', () => emitToRoom('call-end', {}));
  socket.on('call-decline', () => emitToRoom('call-decline', {}));

  // --- Screen share signaling (WebRTC) ---
  socket.on('share-start', () => emitToRoom('share-start', {}));
  socket.on('share-offer', (payload) => emitToRoom('share-offer', { sdp: payload && payload.sdp }));
  socket.on('share-answer', (payload) => emitToRoom('share-answer', { sdp: payload && payload.sdp }));
  socket.on('share-ice', (payload) => emitToRoom('share-ice', { candidate: payload && payload.candidate }));
  socket.on('share-stop', () => emitToRoom('share-stop', {}));
  socket.on('share-restart-request', () => emitToRoom('share-restart', {}));

  // --- Frame-relay screen share (works through any NAT; no WebRTC needed) ---
  socket.on('frame-start', () => {
    const room = currentRoom || 'lobby';
    if (!socket.rooms.has(room)) return;
    socket.to(room).emit('frame-start', { from: currentNick || 'anonymous' });
  });
  socket.on('frame', (payload) => {
    const room = currentRoom || 'lobby';
    if (!socket.rooms.has(room)) return;
    const data = payload && payload.data;
    if (typeof data !== 'string' || data.length < 40) return;
    socket.to(room).emit('frame', { from: currentNick || 'anonymous', data });
  });
  socket.on('frame-stop', () => {
    const room = currentRoom || 'lobby';
    if (!socket.rooms.has(room)) return;
    socket.to(room).emit('frame-stop', { from: currentNick || 'anonymous' });
  });
  // A viewer joined while someone shares: ask the sharer to stream frames.
  socket.on('join', () => {
    socket.to(currentRoom || 'lobby').emit('viewer-joined', { from: currentNick });
  });

  // Relay an uploaded image id to the room (verified to exist).
  socket.on('image', (payload) => {
    const id = String(payload && payload.id || '').trim().slice(0, 64);
    if (!id || !imageStore.has(id)) return;
    emitToRoom('image', { id });
  });

  // Typing indicator relay (sender excluded).
  socket.on('typing', (payload) => {
    const room = currentRoom || 'lobby';
    if (!socket.rooms.has(room)) return;
    socket.to(room).emit('typing', {
      from: currentNick || 'anonymous',
      typing: !!(payload && payload.typing),
    });
  });

  async function handleMessage(socket, payload, isVoice) {
    const room = currentRoom || String(payload && payload.room || '').trim().slice(0, 64) || 'lobby';
    const from = currentNick || String(payload && payload.from || '').trim().slice(0, 32) || 'anonymous';
    const text = String(payload && payload.text || '').trim().slice(0, MAX_TEXT_LENGTH);

    if (!text) {
      return;
    }

    // Prefer the sender-declared language (they know what they are typing or
    // speaking). Only fall back to heuristic detection when it is absent.
    const declared = payload && (payload.lang === 'th' || payload.lang === 'vi') ? payload.lang : null;
    const lang = declared || detectLanguage(text);
    const tl = targetLanguage(lang);
    const ts = Date.now();
    const msg = { from, text, translated: '', tl, lang, ts, voice: isVoice };

    // Translate with retries (free endpoint occasionally returns 5xx/empty).
    // Registered room nicknames are protected so names like "Kid" stay names.
    const names = getRoomNicks(room);
    let translated = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const t = await translateProtected(text, tl, names);
        if (typeof t === 'string' && t.length > 0) {
          translated = t;
          break;
        }
      } catch (err) {
        console.error(`[translate] failed for "${text}":`, err.message);
      }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
    }
    if (translated) msg.translated = translated;

    appendHistory(room, msg);
    io.to(room).emit('msg', msg);
    console.log(`[${isVoice ? 'voice' : 'msg'}] ${from} @${room} (${languageName(lang)} -> ${languageName(tl)}): "${text}"${msg.translated ? ' => "' + msg.translated + '"' : ''}`);
  }

  socket.on('disconnect', () => {
    if (currentRoom) {
      if (currentNick) removeRoomNick(currentRoom, currentNick);
      removeMember(currentRoom, socket.id);
      io.to(currentRoom).emit('members', memberList(currentRoom));
      console.log(`[leave] ${currentNick} left room "${currentRoom}" (socket ${socket.id})`);
      socket.to(currentRoom).emit('sys', {
        room: currentRoom,
        text: `${currentNick} left the room`,
      });
    }
  });
});

server.listen(PORT, () => {
  console.log(`webchat server running at http://localhost:${PORT}`);
  console.log(`- /translate proxy: http://localhost:${PORT}/translate?q=<text>&sl=auto&tl=vi|th`);
  console.log(`- /tts proxy:      http://localhost:${PORT}/tts?q=<text>&tl=vi|th`);
});
