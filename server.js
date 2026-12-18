'use strict';
/*
 * Instant Status — tap an emoji, your person sees it instantly.
 *
 * One small Node server, no framework:
 *  - serves the PWA in ./public
 *  - rooms of exactly 2 people, joined by a private invite code/link
 *  - instant updates over Server-Sent Events
 *  - optional Web Push (set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT)
 *  - state persisted to a JSON file (DATA_FILE, default ./data.json)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const ASSETS = require('./assets-data'); // embedded character/icon images
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

const STATUSES = ['busy', 'hungry', 'sleepy', 'free', 'happy', 'love', 'hug', 'sad', 'sick', 'home', 'morning', 'night'];
const STATUS_EMOJI = {
  busy: '💼', hungry: '🍜', sleepy: '😴', free: '💬', happy: '😊', love: '❤️',
  hug: '🫂', sad: '😢', sick: '🤒', home: '🏠', morning: '☀️', night: '🌙',
};
// 'me' = the personal Memoji-style character pack in public/characters/
const AVATARS = ['me', '🐱', '🐶', '🐰', '🐻', '🦊', '🐼', '🐸', '🦉'];

// ---------- state ----------
let rooms = {}; // roomId -> { id, createdAt, members: { userId: {avatar, status, statusAt, push} } }
try {
  if (fs.existsSync(DATA_FILE)) rooms = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')).rooms || {};
} catch (e) { console.error('Could not read data file, starting empty:', e.message); }

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify({ rooms }), (err) => {
      if (!err) fs.rename(tmp, DATA_FILE, () => {});
    });
  }, 150);
}

// ---------- push (optional) ----------
let webpush = null;
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  try {
    webpush = require('web-push');
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'mailto:hello@example.com',
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY,
    );
    console.log('Web Push enabled');
  } catch (e) { console.error('Web Push disabled:', e.message); }
}

async function sendPush(member, payload) {
  if (!webpush || !member.push) return;
  try {
    await webpush.sendNotification(member.push, JSON.stringify(payload));
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) { member.push = null; save(); }
  }
}

// ---------- SSE ----------
const listeners = new Map(); // roomId -> Set<res>
function broadcast(roomId, event, data) {
  const set = listeners.get(roomId);
  if (!set) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) { try { res.write(frame); } catch (_) {} }
}

// ---------- helpers ----------
function roomView(room, userId) {
  const members = Object.entries(room.members).map(([id, m]) => ({
    id, avatar: m.avatar, status: m.status, statusAt: m.statusAt, you: id === userId,
  }));
  return { id: room.id, members, full: members.length >= 2 };
}
function newRoomId() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let id = '';
  const bytes = crypto.randomBytes(10);
  for (const b of bytes) id += alphabet[b % alphabet.length];
  return id;
}
function validUserId(v) { return typeof v === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(v); }
function validAvatar(v) { return AVATARS.includes(v) ? v : AVATARS[0]; }

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 64 * 1024) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (_) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
};
function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  if (ASSETS[rel]) { // embedded character pack + icons
    res.writeHead(200, {
      'Content-Type': rel.endsWith('.webp') ? 'image/webp' : 'image/png',
      'Cache-Control': 'public, max-age=86400',
    });
    return res.end(Buffer.from(ASSETS[rel], 'base64'));
  }
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // SPA fallback for invite links etc.
    const index = path.join(PUBLIC_DIR, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    return res.end(fs.readFileSync(index));
  }
  const ext = path.extname(file);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
  });
  res.end(fs.readFileSync(file));
}

// ---------- rate limit (simple, per user) ----------
const lastTap = new Map();

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  try {
    if (p === '/api/push-key') {
      return sendJson(res, 200, { key: webpush ? process.env.VAPID_PUBLIC_KEY : null });
    }

    if (p === '/api/rooms' && req.method === 'POST') {
      const { userId, avatar } = await readBody(req);
      if (!validUserId(userId)) return sendJson(res, 400, { error: 'bad user' });
      let id = newRoomId();
      while (rooms[id]) id = newRoomId();
      rooms[id] = {
        id, createdAt: Date.now(),
        members: { [userId]: { avatar: validAvatar(avatar), status: null, statusAt: null, push: null } },
      };
      save();
      return sendJson(res, 201, roomView(rooms[id], userId));
    }

    const m = p.match(/^\/api\/rooms\/([a-z0-9]{6,16})\/(join|state|status|events|push)$/);
    if (m) {
      const room = rooms[m[1]];
      if (!room) return sendJson(res, 404, { error: 'room not found' });
      const action = m[2];

      if (action === 'join' && req.method === 'POST') {
        const { userId, avatar } = await readBody(req);
        if (!validUserId(userId)) return sendJson(res, 400, { error: 'bad user' });
        if (!room.members[userId]) {
          if (Object.keys(room.members).length >= 2) return sendJson(res, 403, { error: 'room is full' });
          room.members[userId] = { avatar: validAvatar(avatar), status: null, statusAt: null, push: null };
          save();
          broadcast(room.id, 'state', roomView(room, null));
        } else if (avatar) {
          room.members[userId].avatar = validAvatar(avatar); save();
        }
        return sendJson(res, 200, roomView(room, userId));
      }

      if (action === 'state' && req.method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!room.members[userId]) return sendJson(res, 403, { error: 'not a member' });
        return sendJson(res, 200, roomView(room, userId));
      }

      if (action === 'status' && req.method === 'POST') {
        const { userId, status } = await readBody(req);
        const member = room.members[userId];
        if (!member) return sendJson(res, 403, { error: 'not a member' });
        if (!STATUSES.includes(status)) return sendJson(res, 400, { error: 'bad status' });
        const now = Date.now();
        if (now - (lastTap.get(userId) || 0) < 400) return sendJson(res, 429, { error: 'too fast' });
        lastTap.set(userId, now);
        member.status = status; member.statusAt = now; save();
        broadcast(room.id, 'state', roomView(room, null));
        // notify the other person
        for (const [id, other] of Object.entries(room.members)) {
          if (id !== userId) {
            sendPush(other, { title: STATUS_EMOJI[status], body: member.avatar === 'me' ? '💛' : member.avatar, roomId: room.id });
          }
        }
        return sendJson(res, 200, roomView(room, userId));
      }

      if (action === 'push' && req.method === 'POST') {
        const { userId, subscription } = await readBody(req);
        const member = room.members[userId];
        if (!member) return sendJson(res, 403, { error: 'not a member' });
        member.push = subscription && subscription.endpoint ? subscription : null;
        save();
        return sendJson(res, 200, { ok: true, pushEnabled: !!webpush });
      }

      if (action === 'events' && req.method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!room.members[userId]) return sendJson(res, 403, { error: 'not a member' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
          Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
        });
        res.write(`event: state\ndata: ${JSON.stringify(roomView(room, userId))}\n\n`);
        if (!listeners.has(room.id)) listeners.set(room.id, new Set());
        listeners.get(room.id).add(res);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 25000);
        req.on('close', () => { clearInterval(ping); listeners.get(room.id)?.delete(res); });
        return;
      }
    }

    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    return serveStatic(req, res, p);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'server error' });
  }
});

server.listen(PORT, () => console.log(`Instant Status listening on http://localhost:${PORT}`));
