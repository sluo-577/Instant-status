'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3457;
const BASE = `http://localhost:${PORT}`;
const dataFile = path.join(os.tmpdir(), `instant-status-test-${Date.now()}.json`);
const server = spawn('node', ['server.js'], {
  cwd: __dirname,
  env: { ...process.env, PORT: String(PORT), DATA_FILE: dataFile, MOCK_GENERATION: '1', MOCK_GIPHY: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let failures = 0;
function check(name, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
}
async function api(pathname, body) {
  const r = await fetch(BASE + pathname, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {});
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  await sleep(600);
  try {
    const home = await fetch(BASE + '/');
    check('home page loads', home.status === 200 && (await home.text()).includes('allHours'));

    const charImg = await fetch(BASE + '/characters/hug.webp');
    const emojiData = await fetch(BASE + '/emoji-data.js');
    check('full emoji list loads', emojiData.status === 200 &&
      (await emojiData.text()).includes('ALL_EMOJI'));
    check('character pack image loads', charImg.status === 200);

    const a = await api('/api/rooms', { userId: 'user-aaaa-1111', avatar: 'me' });
    check('person A creates a room', a.status === 201 && !!a.data.id);
    const roomId = a.data.id;

    const b = await api(`/api/rooms/${roomId}/join`, { userId: 'user-bbbb-2222', avatar: '🐶' });
    check('person B joins with the code', b.status === 200 && b.data.members.length === 2);

    const c = await api(`/api/rooms/${roomId}/join`, { userId: 'user-cccc-3333', avatar: '🐰' });
    check('third person is rejected (2 only)', c.status === 403);

    // B listens for instant updates, then A taps "hungry"
    const sse = await fetch(`${BASE}/api/rooms/${roomId}/events?userId=user-bbbb-2222`);
    const reader = sse.body.getReader();
    const decoder = new TextDecoder();
    let received = '';
    const reading = (async () => {
      while (!received.includes('"hungry"')) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value);
      }
    })();
    await sleep(200);
    const sent = await api(`/api/rooms/${roomId}/status`, { userId: 'user-aaaa-1111', status: 'hungry' });
    check('person A taps hungry', sent.status === 200);
    await Promise.race([reading, sleep(3000)]);
    check('person B receives it instantly over SSE', received.includes('"hungry"'));
    reader.cancel().catch(() => {});

    const bad = await api(`/api/rooms/${roomId}/status`, { userId: 'user-aaaa-1111', status: 'nope' });
    check('invalid status rejected', bad.status === 400);

    const stranger = await api(`/api/rooms/${roomId}/state?userId=user-zzzz-9999`);
    check('non-member cannot read state', stranger.status === 403);

    const tinyPhoto = 'data:image/jpeg;base64,' + Buffer.from('fakejpeg').toString('base64');
    const pack = await api('/api/generate-pack', { photos: [tinyPhoto, tinyPhoto] });
    check('character pack generated from photos', pack.status === 200 && pack.data.sheets.length === 2);

    const tooMany = await api('/api/generate-pack', { photos: Array(11).fill(tinyPhoto) });
    check('more than 10 photos rejected', tooMany.status === 400);

    const custom = await api(`/api/rooms/${roomId}/custom`, { userId: 'user-aaaa-1111', mood: 'tired' });
    check('custom mood face generated', custom.status === 201 && custom.data.item.label === 'tired');

    await sleep(500);
    const sentCustom = await api(`/api/rooms/${roomId}/status`,
      { userId: 'user-aaaa-1111', status: 'custom:' + custom.data.item.id });
    check('custom face can be sent as status', sentCustom.status === 200);

    const emojiAdd = await api(`/api/rooms/${roomId}/custom-add`,
      { userId: 'user-aaaa-1111', emoji: '🥱', label: '🥱' });
    check('emoji status added free', emojiAdd.status === 201 && emojiAdd.data.item.emoji === '🥱');

    const gifAdd = await api(`/api/rooms/${roomId}/custom-add`,
      { userId: 'user-aaaa-1111', label: 'GIF', image: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' });
    check('GIF status added free', gifAdd.status === 201 && gifAdd.data.item.image.startsWith('data:image/gif'));

    await sleep(500);
    const sentEmoji = await api(`/api/rooms/${roomId}/status`,
      { userId: 'user-aaaa-1111', status: 'custom:' + emojiAdd.data.item.id });
    check('emoji status can be sent', sentEmoji.status === 200);

    const gifSearch = await fetch(BASE + '/api/gif-search?q=tired').then(r => r.json());
    check('GIF search returns results', gifSearch.results.length === 1);

    const gifUrlAdd = await api(`/api/rooms/${roomId}/custom-add`,
      { userId: 'user-aaaa-1111', label: 'tired', imageUrl: gifSearch.results[0].full });
    check('searched GIF can be added', gifUrlAdd.status === 201 && !!gifUrlAdd.data.item.imageUrl);

    const widget = await fetch(BASE + `/api/widget?room=${roomId}&user=user-bbbb-2222`).then(r => r.json());
    check('widget summary shows both people', !!widget.me && !!widget.partner && !!widget.partner.emoji);

    const restored = await api('/api/rooms/restore99/join',
      { userId: 'user-aaaa-1111', avatar: '🦄' });
    check('joining a known code recreates the space after a reset',
      restored.status === 200 && restored.data.id === 'restore99');

    const widgetHeal = await fetch(BASE + '/api/widget?room=heal1234&user=user-aaaa-1111').then(r => r.json());
    check('widget recreates its space after a reset', !!widgetHeal.me && widgetHeal.partner === null);

    const reclaim = await api(`/api/rooms/${roomId}/join`,
      { userId: 'user-aaaa-newphone', avatar: 'me' });
    check('same avatar can reclaim their seat', reclaim.status === 200);

    const leaveRoom = await api('/api/rooms/leave123/join',
      { userId: 'user-leave-1111', avatar: '🐱' });
    const left = await api('/api/rooms/leave123/leave', { userId: 'user-leave-1111' });
    const gone = await api('/api/rooms/leave123/state?userId=user-leave-1111');
    check('leave removes the member and empty space',
      left.status === 200 && gone.status === 404);

    const state = await api(`/api/rooms/${roomId}/state?userId=user-bbbb-2222`);
    const partner = state.data.members.find(m => m.id === 'user-aaaa-newphone');
    check('state shows partner custom status + face', partner.status.startsWith('custom:') && partner.custom.length === 4 && !!partner.statusAt);
  } catch (e) {
    console.error(e); failures++;
  } finally {
    server.kill();
    fs.rmSync(dataFile, { force: true });
    console.log(failures ? `\n${failures} failure(s)` : '\nAll tests passed');
    process.exit(failures ? 1 : 0);
  }
})();
