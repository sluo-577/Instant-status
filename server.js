'use strict';
/*
 * allHours — tap an emoji, your person sees it instantly.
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
const AVATARS = ['custom', 'me', '🐱', '🐶', '🐰', '🐻', '🦊', '🐼', '🐸', '🦉'];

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
    pack: m.pack || null, custom: m.custom || [],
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
function validAvatar(v) {
  // 'custom' = generated character pack, 'me' = legacy built-in pack,
  // anything else short is the person's own emoji from their keyboard.
  if (v === 'custom' || v === 'me') return v;
  if (typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= 16 &&
      !/[<>&"']/.test(v)) return v.trim();
  return '😊';
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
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
    const invite = (urlPath.match(/^\/join\/([a-z0-9]+)/i) || [])[1] || '';
    let html = fs.readFileSync(index, 'utf8').replace('__INVITE_CODE__', invite);
    if (invite) {
      // Join-only screen rendered by the server, so it is right even
      // before any script runs on the invited person's phone.
      html = html
        .replace('Tap an emoji. Your person sees it instantly.<br>No typing, no words.',
                 'Your person invited you 💛<br>Choose your emoji, then join.')
        .replace('<div id="newSpaceTitle">Create a new space</div>',
                 '<div id="newSpaceTitle">Join their space</div>')
        .replace('<button class="primary" id="createBtn">',
                 '<button class="primary hidden" id="createBtn">')
        .replace('<input id="joinCode"', '<input class="hidden" id="joinCode"')
        .replace('<button id="joinBtn">Join</button>',
                 '<button id="joinBtn" style="width:100%;padding:16px;font-size:18px">Join our space 💛</button>');
    }
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
    return res.end(html);
  }
  const ext = path.extname(file);
  if (rel === 'index.html') {
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(file, 'utf8').replace('__INVITE_CODE__', ''));
  }
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ['.html','.js','.webmanifest'].includes(ext) ? 'no-store' : 'public, max-age=86400',
  });
  res.end(fs.readFileSync(file));
}


// ---------- character generation (fal.ai, optional) ----------
// Set FAL_KEY in the hosting environment to enable. Photos are sent to
// fal.ai only to generate the character and are not stored by this server.
const PACK_KEYS = ['base', ...STATUSES];
function isDataImage(v, max = 400 * 1024) {
  return typeof v === 'string' && v.length < max && /^data:image\/(jpeg|png|webp|gif);base64,[a-zA-Z0-9+/=]+$/.test(v);
}
function isGiphyUrl(v) {
  return typeof v === 'string' && v.length < 500 &&
    /^https:\/\/media[0-9]*\.giphy\.com\//.test(v);
}
function validPack(pack) {
  if (!pack || typeof pack !== 'object') return null;
  const out = {};
  for (const k of PACK_KEYS) if (isDataImage(pack[k])) out[k] = pack[k];
  return out.base ? out : null;
}
function validCustom(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 30).filter(c => c && /^[a-z0-9-]{4,40}$/.test(c.id || '') &&
    typeof c.label === 'string' && c.label.length <= 40 &&
    (isDataImage(c.image, 2 * 1024 * 1024) || isGiphyUrl(c.imageUrl) ||
     (typeof c.emoji === 'string' && c.emoji.length >= 1 && c.emoji.length <= 16)))
    .map(c => c.image ? { id: c.id, label: c.label, image: c.image }
      : c.imageUrl ? { id: c.id, label: c.label, imageUrl: c.imageUrl }
      : { id: c.id, label: c.label, emoji: c.emoji });
}
const genCounts = new Map();
function genAllowed(key, perDay) {
  const day = new Date().toISOString().slice(0, 10);
  const k = `${day}:${key}`;
  const n = genCounts.get(k) || 0;
  const globalN = genCounts.get(`${day}:__global`) || 0;
  if (n >= perDay || globalN >= Number(process.env.GEN_DAILY_CAP || 100)) return false;
  genCounts.set(k, n + 1); genCounts.set(`${day}:__global`, globalN + 1);
  return true;
}
const STYLE = 'authentic Apple Memoji sticker style: large smooth oval head dominating the frame, ' +
  'simplified matte 3D rendering, small natural almond eyes, light blush, plain soft cream background, ' +
  'generous margin, only a little of a cosy knitted sweater and small Memoji hands visible at the bottom. ' +
  'Keep the exact same face, hairstyle and hair colour in every panel. No text, no words, no labels, no other people.';
async function generateImage(prompt, imageUrls) {
  if (process.env.MOCK_GENERATION === '1') {
    return 'data:image/webp;base64,' + ASSETS['characters/base.webp'];
  }
  const key = process.env.FAL_KEY;
  if (!key) { const e = new Error('generation not set up'); e.code = 'NO_KEY'; throw e; }
  const headers = { Authorization: `Key ${key}`, 'Content-Type': 'application/json' };
  const submit = await fetch('https://queue.fal.run/fal-ai/nano-banana/edit', {
    method: 'POST', headers,
    body: JSON.stringify({ prompt, image_urls: imageUrls, num_images: 1, aspect_ratio: '1:1', output_format: 'jpeg', sync_mode: true }),
  });
  if (!submit.ok) throw new Error(`generation failed (${submit.status})`);
  const job = await submit.json();
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const st = await (await fetch(job.status_url, { headers })).json();
    if (st.status === 'COMPLETED') break;
    if (st.status !== 'IN_QUEUE' && st.status !== 'IN_PROGRESS') throw new Error('generation failed');
    await new Promise(r => setTimeout(r, 2500));
  }
  const out = await (await fetch(job.response_url, { headers })).json();
  const img = out.images && out.images[0];
  if (!img || !img.url) throw new Error('generation returned no image');
  if (img.url.startsWith('data:')) return img.url;
  const buf = Buffer.from(await (await fetch(img.url)).arrayBuffer());
  return `data:${img.content_type || 'image/jpeg'};base64,` + buf.toString('base64');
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

    if (p === '/api/generate-pack' && req.method === 'POST') {
      const { photos } = await readBody(req, 10 * 1024 * 1024);
      if (!Array.isArray(photos) || photos.length < 1 || photos.length > 10 ||
          !photos.every(ph => isDataImage(ph, 2 * 1024 * 1024))) {
        return sendJson(res, 400, { error: 'send 1 to 10 photos' });
      }
      const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
      if (!genAllowed(`pack:${ip}`, 3)) return sendJson(res, 429, { error: 'daily generation limit reached' });
      try {
        const sheet1 = await generateImage(
          'Create a 2x2 character expression sheet of the person in the photos, ' + STYLE +
          ' Four panels in this exact order, left to right, top to bottom: ' +
          '1 base: gentle closed-lip smile looking at viewer; ' +
          '2 busy but thinking of you: focused expression with a small laptop, one tiny heart floating beside; ' +
          '3 hungry: holding a bowl of noodles with chopsticks, eager expression; ' +
          '4 miss you: arms open for a hug, small hearts around.', photos);
        const sheet2 = await generateImage(
          'Create a 3x3 character expression sheet using the exact same character as in the first image, ' + STYLE +
          ' Nine panels in this exact order, left to right, top to bottom: ' +
          '1 sleepy: heavy eyelids, small yawn, head resting on one hand, tiny crescent moon; ' +
          '2 free to chat: bright open smile, waving one hand, small speech bubble with three dots; ' +
          '3 happy: joyful closed-eye smile, both hands up in delight; ' +
          '4 sad: downturned mouth, watery eyes, one small tear; ' +
          '5 sick: tired droopy eyes, thermometer in mouth, small tissue in hand; ' +
          '6 home: relaxed cozy smile holding a tiny house-shaped cushion; ' +
          '7 need a hug: pleading puppy eyes, arms reaching toward viewer, no hearts; ' +
          '8 good morning: fresh bright smile holding a small cup of coffee, tiny sun; ' +
          '9 good night: eyes closed peacefully, head tilted, tiny stars and crescent moon.', [sheet1]);
        return sendJson(res, 200, { sheets: [sheet1, sheet2] });
      } catch (e) {
        return sendJson(res, e.code === 'NO_KEY' ? 503 : 502, { error: e.message });
      }
    }

    if (p === '/api/rooms' && req.method === 'POST') {
      const { userId, avatar, pack, custom } = await readBody(req, 8 * 1024 * 1024);
      if (!validUserId(userId)) return sendJson(res, 400, { error: 'bad user' });
      let id = newRoomId();
      while (rooms[id]) id = newRoomId();
      rooms[id] = {
        id, createdAt: Date.now(),
        members: { [userId]: { avatar: validAvatar(avatar), status: null, statusAt: null, push: null, pack: validPack(pack), custom: validCustom(custom) } },
      };
      save();
      return sendJson(res, 201, roomView(rooms[id], userId));
    }

    if (p === '/api/widget' && req.method === 'GET') {
      // Small read-only summary for a home-screen widget (Scriptable).
      const roomId = url.searchParams.get('room') || '';
      const userId = url.searchParams.get('user') || '';
      if (!/^[a-z0-9]{6,16}$/.test(roomId) || !validUserId(userId)) {
        return sendJson(res, 403, { error: 'not a member' });
      }
      let room = rooms[roomId];
      if (!room) {
        // Self-heal after a free-hosting reset: the widget script holds
        // the space key, so recreate the same space for its owner.
        room = { id: roomId, createdAt: Date.now(), members: {} };
        rooms[roomId] = room;
      }
      if (!room.members[userId]) {
        if (Object.keys(room.members).length >= 2) return sendJson(res, 403, { error: 'not a member' });
        room.members[userId] = { avatar: '💛', status: null, statusAt: null, push: null, pack: null, custom: [] };
        save();
      }
      const origin = 'https://' + (req.headers.host || 'instant-status.onrender.com');
      const summarise = (m) => {
        if (!m) return null;
        let emoji = null, imageUrl = null;
        if (m.status && STATUS_EMOJI[m.status]) {
          emoji = STATUS_EMOJI[m.status];
        } else if (m.status && m.status.startsWith('custom:')) {
          const c = (m.custom || []).find(x => x.id === m.status.slice(7));
          if (c) { emoji = c.emoji || null; imageUrl = c.imageUrl || null; }
        }
        return {
          avatar: ['me', 'custom'].includes(m.avatar) ? '💛' : m.avatar,
          avatarImageUrl: null,
          emoji, imageUrl, statusAt: m.statusAt,
        };
      };
      const partnerId = Object.keys(room.members).find(id => id !== userId);
      return sendJson(res, 200, {
        me: summarise(room.members[userId]),
        partner: partnerId ? summarise(room.members[partnerId]) : null,
      });
    }

    if (p === '/api/gif-search' && req.method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 60);
      if (!q) return sendJson(res, 400, { error: 'type something to search' });
      if (process.env.MOCK_GIPHY === '1') {
        return sendJson(res, 200, { results: [{
          id: 'mock1', title: q,
          preview: 'https://media.giphy.com/media/mock/giphy.gif',
          full: 'https://media.giphy.com/media/mock/giphy.gif',
        }] });
      }
      if (!process.env.GIPHY_KEY) return sendJson(res, 503, { error: 'gif search not set up' });
      try {
        const api = 'https://api.giphy.com/v1/gifs/search?api_key=' +
          encodeURIComponent(process.env.GIPHY_KEY) +
          '&q=' + encodeURIComponent(q) + '&limit=24&rating=pg-13&lang=en';
        const r = await fetch(api);
        if (!r.ok) return sendJson(res, 502, { error: 'GIF search failed (' + r.status + ')' });
        const data = await r.json();
        const results = (data.data || []).map(g => ({
          id: g.id, title: g.title || q,
          preview: g.images?.fixed_height_small?.url || g.images?.fixed_height?.url,
          full: g.images?.fixed_height?.url || g.images?.original?.url,
        })).filter(g => g.preview && g.full);
        return sendJson(res, 200, { results });
      } catch {
        return sendJson(res, 502, { error: 'GIF search failed' });
      }
    }

    const m = p.match(/^\/api\/rooms\/([a-z0-9]{6,16})\/(join|state|status|avatar|events|push|custom|custom-add|sync|leave)$/);
    if (m) {
      let room = rooms[m[1]];
      const action = m[2];
      if (!room && action !== 'join') return sendJson(res, 404, { error: 'room not found' });
      if (!room) {
        // Free hosting resets stored data on restart/redeploy. Joining a
        // known invite code recreates the same space, so links and the
        // widget keep working; statuses start fresh.
        room = { id: m[1], createdAt: Date.now(), members: {} };
        rooms[m[1]] = room;
      }

      if (action === 'join' && req.method === 'POST') {
        const { userId, avatar, pack, custom } = await readBody(req, 8 * 1024 * 1024);
        if (!validUserId(userId)) return sendJson(res, 400, { error: 'bad user' });
        if (!room.members[userId]) {
          if (Object.keys(room.members).length >= 2) {
            // Same person, different browser storage (Safari vs Home
            // Screen app): reclaim their seat if the avatar matches.
            const av = validAvatar(avatar);
            let oldId = Object.keys(room.members).find(id => room.members[id].avatar === av);
            // A widget placeholder (💛, never sent anything) is not a
            // real person: a real join takes that seat over.
            if (!oldId) oldId = Object.keys(room.members).find(id =>
              room.members[id].avatar === '💛' && !room.members[id].status);
            if (!oldId) return sendJson(res, 403, { error: 'room is full' });
            room.members[userId] = { ...room.members[oldId], avatar: av };
            delete room.members[oldId];
            save();
            broadcast(room.id, 'state', roomView(room, null));
            return sendJson(res, 200, roomView(room, userId));
          }
          room.members[userId] = { avatar: validAvatar(avatar), status: null, statusAt: null, push: null, pack: validPack(pack), custom: validCustom(custom) };
          save();
          broadcast(room.id, 'state', roomView(room, null));
        } else {
          if (avatar) room.members[userId].avatar = validAvatar(avatar);
          const vp = validPack(pack); if (vp) room.members[userId].pack = vp;
          const vc = validCustom(custom); if (vc.length) room.members[userId].custom = vc;
          save();
        }
        return sendJson(res, 200, roomView(room, userId));
      }

      if (action === 'leave' && req.method === 'POST') {
        const { userId } = await readBody(req);
        if (room.members[userId]) {
          delete room.members[userId];
          if (!Object.keys(room.members).length) delete rooms[room.id];
          save();
          broadcast(room.id, 'state', roomView(room, null));
        }
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'sync' && req.method === 'POST') {
        const { userId, pack, custom } = await readBody(req, 8 * 1024 * 1024);
        const member = room.members[userId];
        if (!member) return sendJson(res, 403, { error: 'not a member' });
        const vp = validPack(pack); if (vp) { member.pack = vp; member.avatar = 'custom'; }
        const vc = validCustom(custom); if (vc.length) member.custom = vc;
        save(); broadcast(room.id, 'state', roomView(room, null));
        return sendJson(res, 200, roomView(room, userId));
      }

      if (action === 'custom-add' && req.method === 'POST') {
        // Add your own emoji or GIF as a status — no AI, no cost.
        const { userId, label, image, imageUrl, emoji } = await readBody(req, 3 * 1024 * 1024);
        const member = room.members[userId];
        if (!member) return sendJson(res, 403, { error: 'not a member' });
        const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 40) : '';
        let item = null;
        if (isGiphyUrl(imageUrl)) {
          item = { id: 'c-' + crypto.randomBytes(4).toString('hex'), label: cleanLabel || 'GIF', imageUrl };
        } else if (isDataImage(image, 2 * 1024 * 1024)) {
          item = { id: 'c-' + crypto.randomBytes(4).toString('hex'), label: cleanLabel || 'GIF', image };
        } else if (typeof emoji === 'string' && emoji.trim().length >= 1 && emoji.trim().length <= 16) {
          item = { id: 'c-' + crypto.randomBytes(4).toString('hex'), label: cleanLabel || emoji.trim(), emoji: emoji.trim() };
        }
        if (!item) return sendJson(res, 400, { error: 'send an emoji or a GIF under 1.5 MB' });
        member.custom = [...(member.custom || []), item].slice(-30);
        save(); broadcast(room.id, 'state', roomView(room, null));
        return sendJson(res, 201, { item });
      }

      if (action === 'custom' && req.method === 'POST') {
        const { userId, mood } = await readBody(req);
        const member = room.members[userId];
        if (!member) return sendJson(res, 403, { error: 'not a member' });
        const label = typeof mood === 'string' ? mood.trim().slice(0, 40) : '';
        if (label.length < 2) return sendJson(res, 400, { error: 'type a mood first' });
        if (!genAllowed(`custom:${userId}`, 20)) return sendJson(res, 429, { error: 'daily generation limit reached' });
        if (!member.pack && member.avatar !== 'me') {
          return sendJson(res, 400, { error: 'create your own character first' });
        }
        const reference = (member.pack && member.pack.base) ||
          'data:image/webp;base64,' + ASSETS['characters/base.webp'];
        try {
          const image = await generateImage(
            'Create one character sticker of the exact same character as in the first image, ' + STYLE +
            ` The character is feeling: ${label}. Show it clearly through facial expression, body language and one small prop if it helps.`,
            [reference]);
          const item = { id: 'c-' + crypto.randomBytes(4).toString('hex'), label, image };
          member.custom = [...(member.custom || []), item].slice(-30);
          save(); broadcast(room.id, 'state', roomView(room, null));
          return sendJson(res, 201, { item });
        } catch (e) {
          return sendJson(res, e.code === 'NO_KEY' ? 503 : 502, { error: e.message });
        }
      }

      if (action === 'state' && req.method === 'GET') {
        const userId = url.searchParams.get('userId');
        if (!room.members[userId]) return sendJson(res, 403, { error: 'not a member' });
        return sendJson(res, 200, roomView(room, userId));
      }

      if (action === 'avatar' && req.method === 'POST') {
        const { userId, avatar } = await readBody(req);
        const member = room.members[userId];
        if (!member) return sendJson(res, 403, { error: 'not a member' });
        member.avatar = validAvatar(avatar); save();
        broadcast(room.id, 'state', roomView(room, null));
        return sendJson(res, 200, roomView(room, userId));
      }

      if (action === 'status' && req.method === 'POST') {
        const { userId, status } = await readBody(req);
        const member = room.members[userId];
        if (!member) return sendJson(res, 403, { error: 'not a member' });
        const isCustom = typeof status === 'string' && status.startsWith('custom:') &&
          (member.custom || []).some(c => c.id === status.slice(7));
        if (!STATUSES.includes(status) && !isCustom) return sendJson(res, 400, { error: 'bad status' });
        const now = Date.now();
        if (now - (lastTap.get(userId) || 0) < 400) return sendJson(res, 429, { error: 'too fast' });
        lastTap.set(userId, now);
        member.status = status; member.statusAt = now; save();
        broadcast(room.id, 'state', roomView(room, null));
        // notify the other person
        for (const [id, other] of Object.entries(room.members)) {
          if (id !== userId) {
            sendPush(other, { title: STATUS_EMOJI[status] || ((member.custom || []).find(c => 'custom:' + c.id === status) || {}).emoji || '💛', body: ['me', 'custom'].includes(member.avatar) ? '💛' : member.avatar, roomId: room.id });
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

server.listen(PORT, () => console.log(`allHours listening on http://localhost:${PORT}`));
