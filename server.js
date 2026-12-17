'use strict';
// تحدي تثبيت الثواني — سيرفر HTTP + WebSocket
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC = path.join(__dirname, 'public');

const COUNTDOWN_MS = 3000;      // 3-2-1 ثم إشارة البدء
const LEAD_MS = 600;            // هامش قبل بداية العد عشان الرسالة توصل للكل
const MAX_PLAYERS = 30;
const OFFLINE_GRACE_MS = 5000;  // مهلة قبل ما نعتبر اللاعب المنقطع «مش هيضغط»
const ROOM_IDLE_MS = 3 * 60 * 60 * 1000;
const ROOM_EMPTY_MS = 30 * 60 * 1000;

// ---------------- HTTP (ملفات ثابتة) ----------------
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
  }
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // أي مسار غير معروف يرجّع الصفحة الرئيسية (روابط الدخول المباشر)
      return fs.readFile(path.join(PUBLIC, 'index.html'), (e2, b2) => {
        if (e2) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-cache' });
        res.end(b2);
      });
    }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(buf);
  });
});

// ---------------- الرومات ----------------
/** @type {Map<string, any>} */
const rooms = new Map();

const token = () => crypto.randomBytes(16).toString('hex');
const pid = () => crypto.randomBytes(5).toString('hex');
const r2 = (x) => Math.round(x * 100) / 100;

function newCode() {
  for (let i = 0; i < 1000; i++) {
    const c = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    if (!rooms.has(c)) return c;
  }
  throw new Error('no codes');
}

function createRoom() {
  const room = {
    code: newCode(),
    hostToken: token(),
    hostSockets: new Set(),
    players: new Map(), // id -> player
    banned: new Set(),
    phase: 'lobby', // lobby | countdown | running | results
    target: 3,
    round: 0,
    goAt: 0,
    endsAt: 0,
    participants: new Set(),
    presses: new Map(), // id -> seconds
    lastResults: null,
    history: [],
    timers: [],
    lastActivity: Date.now(),
    emptySince: null,
  };
  rooms.set(room.code, room);
  return room;
}

function clearTimers(room) {
  room.timers.forEach(clearTimeout);
  room.timers = [];
}

function isValidTarget(t) {
  return typeof t === 'number' && isFinite(t) && t >= 1 && t <= 30 && Math.abs(t * 2 - Math.round(t * 2)) < 1e-9;
}

function publicPlayers(room, viewerId) {
  return [...room.players.values()]
    .sort((a, b) => a.joinedAt - b.joinedAt)
    .map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      online: p.sockets.size > 0,
      inRound: room.participants.has(p.id),
      pressed: room.presses.has(p.id),
      wins: p.wins,
      best: p.best,
      you: p.id === viewerId,
    }));
}

function stateFor(room, viewer) {
  const base = {
    t: 'state',
    code: room.code,
    phase: room.phase,
    target: room.target,
    round: room.round,
    goAt: room.goAt,
    endsAt: room.endsAt,
    countdownMs: COUNTDOWN_MS,
    hostOnline: room.hostSockets.size > 0,
    players: publicPlayers(room, viewer.playerId),
    results: room.phase === 'results' ? room.lastResults : null,
    history: room.history.slice(-20).map((h) => ({ n: h.n, target: h.target, winners: h.winners, tie: h.tie })),
    role: viewer.role,
  };
  if (viewer.role === 'player') {
    const p = room.players.get(viewer.playerId);
    base.me = p ? { id: p.id, name: p.name, inRound: room.participants.has(p.id), pressed: room.presses.has(p.id) } : null;
  }
  return base;
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(room) {
  for (const ws of room.hostSockets) send(ws, stateFor(room, { role: 'host' }));
  for (const p of room.players.values()) {
    for (const ws of p.sockets) send(ws, stateFor(room, { role: 'player', playerId: p.id }));
  }
}

function touch(room) {
  room.lastActivity = Date.now();
}

// ---------------- منطق الجولة ----------------
function startRound(room) {
  if (room.phase === 'countdown' || room.phase === 'running') return 'فيه جولة شغالة بالفعل';
  const eligible = [...room.players.values()].filter((p) => p.sockets.size > 0);
  if (eligible.length === 0) return 'مفيش لاعبين متصلين في الروم';
  clearTimers(room);
  room.round += 1;
  room.participants = new Set(eligible.map((p) => p.id));
  room.presses = new Map();
  room.lastResults = null;
  const now = Date.now();
  room.goAt = now + LEAD_MS + COUNTDOWN_MS;
  // حد أقصى للجولة عشان ما تعلقش: ضعف الهدف + 10 ثواني
  room.endsAt = room.goAt + Math.round((room.target * 2 + 10) * 1000);
  room.phase = 'countdown';
  room.timers.push(setTimeout(() => {
    if (room.phase !== 'countdown') return;
    room.phase = 'running';
    broadcast(room);
    checkRoundDone(room);
  }, room.goAt - now));
  room.timers.push(setTimeout(() => finishRound(room, 'timeout'), room.endsAt - now));
  broadcast(room);
  return null;
}

function checkRoundDone(room) {
  if (room.phase !== 'running' && room.phase !== 'countdown') return;
  const now = Date.now();
  let waiting = 0;
  let pendingGrace = Infinity;
  for (const id of room.participants) {
    if (room.presses.has(id)) continue;
    const p = room.players.get(id);
    if (!p) continue; // اتطرد أو خرج
    if (p.sockets.size > 0) { waiting++; continue; }
    // منقطع: نستناه مهلة قصيرة، بعدها ما نوقفش اللعبة عشانه
    const left = OFFLINE_GRACE_MS - (now - (p.offlineSince || now));
    if (left > 0) { waiting++; pendingGrace = Math.min(pendingGrace, left); }
  }
  if (waiting === 0 && room.phase === 'running') return finishRound(room, 'all');
  if (pendingGrace !== Infinity) {
    room.timers.push(setTimeout(() => checkRoundDone(room), pendingGrace + 50));
  }
}

function finishRound(room, reason) {
  if (room.phase !== 'running' && room.phase !== 'countdown') return;
  clearTimers(room);
  const target = room.target;
  const rows = [];
  for (const id of room.participants) {
    const p = room.players.get(id);
    const name = p ? p.name : null;
    if (!p) continue;
    if (room.presses.has(id)) {
      const time = room.presses.get(id);
      const diff = r2(Math.abs(r2(time) - target));
      rows.push({ id, name, time: r2(time), diff, pressed: true, early: r2(time) < target, exact: diff === 0 });
    } else {
      rows.push({ id, name, time: null, diff: null, pressed: false });
    }
  }
  rows.sort((a, b) => {
    if (a.pressed !== b.pressed) return a.pressed ? -1 : 1;
    if (!a.pressed) return 0;
    return a.diff - b.diff || a.time - b.time;
  });
  const pressedRows = rows.filter((r) => r.pressed);
  let winners = [];
  if (pressedRows.length) {
    const best = pressedRows[0].diff;
    winners = pressedRows.filter((r) => r.diff === best).map((r) => r.id);
  }
  let rank = 0, prevDiff = null;
  rows.forEach((r, i) => {
    if (!r.pressed) { r.rank = null; return; }
    if (r.diff !== prevDiff) { rank = i + 1; prevDiff = r.diff; }
    r.rank = rank;
    r.winner = winners.includes(r.id);
  });
  for (const id of winners) {
    const p = room.players.get(id);
    if (p) { p.score += 1; p.wins += 1; }
  }
  for (const r of pressedRows) {
    const p = room.players.get(r.id);
    if (p && (p.best === null || r.diff < p.best)) p.best = r.diff;
  }
  const tie = winners.length > 1;
  room.lastResults = {
    round: room.round,
    target,
    rows,
    tie,
    winners: winners.map((id) => room.players.get(id)?.name).filter(Boolean),
    reason, // all | host | timeout
  };
  room.history.push({ n: room.round, target, winners: room.lastResults.winners, tie });
  room.phase = 'results';
  room.participants = new Set(room.participants);
  broadcast(room);
}

function removePlayer(room, id) {
  const p = room.players.get(id);
  if (!p) return;
  room.players.delete(id);
  room.presses.delete(id);
  room.participants.delete(id);
  checkRoundDone(room);
}

// ---------------- WebSocket ----------------
const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', (ws) => {
  ws.ctx = { room: null, role: null, playerId: null };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    try { handle(ws, m); } catch (e) { console.error(e); send(ws, { t: 'error', msg: 'حصل خطأ غير متوقع، جرّب تاني' }); }
  });

  ws.on('close', () => detach(ws));
});

function detach(ws) {
  const { room, role, playerId } = ws.ctx;
  if (!room) return;
  if (role === 'host') room.hostSockets.delete(ws);
  if (role === 'player') {
    const p = room.players.get(playerId);
    if (p) {
      p.sockets.delete(ws);
      if (p.sockets.size === 0) {
        p.offlineSince = Date.now();
        // اللي ينقطع قبل أول جولة في اللوبي يفضل في القائمة كـ«غير متصل»
        checkRoundDone(room);
      }
    }
  }
  ws.ctx = { room: null, role: null, playerId: null };
  if (isEmpty(room)) room.emptySince = Date.now();
  broadcast(room);
}

function isEmpty(room) {
  if (room.hostSockets.size) return false;
  for (const p of room.players.values()) if (p.sockets.size) return false;
  return true;
}

function attachHost(ws, room) {
  detach(ws);
  ws.ctx = { room, role: 'host', playerId: null };
  room.hostSockets.add(ws);
  room.emptySince = null;
  touch(room);
}

function handle(ws, m) {
  // مزامنة الساعة (NTP مبسط)
  if (m.t === 'ping') return send(ws, { t: 'pong', c: m.c, s: Date.now() });

  if (m.t === 'create') {
    const room = createRoom();
    attachHost(ws, room);
    send(ws, { t: 'hosting', code: room.code, hostToken: room.hostToken });
    return broadcast(room);
  }

  if (m.t === 'host_resume') {
    const room = rooms.get(String(m.code || ''));
    if (!room || room.hostToken !== m.hostToken) return send(ws, { t: 'error', code: 'no_room', msg: 'الروم دي انتهت أو مش موجودة' });
    attachHost(ws, room);
    send(ws, { t: 'hosting', code: room.code, hostToken: room.hostToken });
    return broadcast(room);
  }

  if (m.t === 'join') {
    const code = String(m.code || '').replace(/\D/g, '');
    if (code.length !== 6) return send(ws, { t: 'error', code: 'bad_code', msg: 'الكود لازم يكون 6 أرقام' });
    const room = rooms.get(code);
    if (!room) return send(ws, { t: 'error', code: 'no_room', msg: 'مفيش روم بالكود ده، اتأكد من الكود مع الحكم' });
    const tok = typeof m.token === 'string' ? m.token : '';
    if (tok && room.banned.has(tok)) return send(ws, { t: 'error', code: 'banned', msg: 'الحكم طلّعك من الروم دي' });
    let p = tok ? [...room.players.values()].find((x) => x.token === tok) : null;
    if (!p) {
      const name = String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
      if (!name) return send(ws, { t: 'error', code: 'bad_name', msg: 'اكتب اسمك الأول' });
      const taken = [...room.players.values()].some((x) => x.name.toLowerCase() === name.toLowerCase());
      if (taken) return send(ws, { t: 'error', code: 'name_taken', msg: 'الاسم ده موجود في الروم، اختار اسم تاني' });
      if (room.players.size >= MAX_PLAYERS) return send(ws, { t: 'error', code: 'full', msg: 'الروم مليانة' });
      p = { id: pid(), token: token(), name, score: 0, wins: 0, best: null, sockets: new Set(), joinedAt: Date.now(), offlineSince: null };
      room.players.set(p.id, p);
    }
    detach(ws);
    ws.ctx = { room, role: 'player', playerId: p.id };
    p.sockets.add(ws);
    p.offlineSince = null;
    room.emptySince = null;
    touch(room);
    send(ws, { t: 'joined', code: room.code, token: p.token, id: p.id, name: p.name });
    return broadcast(room);
  }

  const { room, role, playerId } = ws.ctx;
  if (!room) return send(ws, { t: 'error', code: 'no_room', msg: 'انت مش داخل روم' });
  touch(room);

  if (role === 'player') {
    if (m.t === 'buzz') {
      if (m.round !== room.round) return; // ضغطة متأخرة من جولة قديمة
      if (room.phase !== 'running' && room.phase !== 'countdown') return;
      if (!room.participants.has(playerId) || room.presses.has(playerId)) return;
      const time = Number(m.time);
      if (!isFinite(time) || time < 0 || time > 200) return;
      room.presses.set(playerId, time);
      send(ws, { t: 'buzz_ok', round: room.round });
      broadcast(room);
      return checkRoundDone(room);
    }
    if (m.t === 'leave') {
      removePlayer(room, playerId);
      ws.ctx = { room: null, role: null, playerId: null };
      send(ws, { t: 'left' });
      return broadcast(room);
    }
    return;
  }

  if (role !== 'host') return;
  switch (m.t) {
    case 'set_target': {
      const t = Number(m.target);
      if (!isValidTarget(t)) return send(ws, { t: 'error', msg: 'الهدف لازم يكون من 1 لـ 30 ثانية (مسموح بأنصاف الثواني)' });
      if (room.phase === 'countdown' || room.phase === 'running') return send(ws, { t: 'error', msg: 'مينفعش تغيّر الهدف والجولة شغالة' });
      room.target = t;
      return broadcast(room);
    }
    case 'start': {
      if (m.target !== undefined) {
        const t = Number(m.target);
        if (!isValidTarget(t)) return send(ws, { t: 'error', msg: 'الهدف لازم يكون من 1 لـ 30 ثانية (مسموح بأنصاف الثواني)' });
        if (room.phase !== 'countdown' && room.phase !== 'running') room.target = t;
      }
      const err = startRound(room);
      if (err) send(ws, { t: 'error', msg: err });
      return;
    }
    case 'end_round':
      return finishRound(room, 'host');
    case 'cancel_round': {
      if (room.phase !== 'countdown') return;
      clearTimers(room);
      // رقم الجولة يفضل زي ما هو، والجولة اللي بعدها رقمها أكبر فأي ضغطة قديمة تتجاهل
      room.phase = room.lastResults ? 'results' : 'lobby';
      room.participants = new Set();
      room.presses = new Map();
      return broadcast(room);
    }
    case 'kick': {
      const p = room.players.get(String(m.id));
      if (!p) return;
      room.banned.add(p.token);
      for (const s of p.sockets) {
        send(s, { t: 'kicked' });
        s.ctx = { room: null, role: null, playerId: null };
      }
      removePlayer(room, p.id);
      return broadcast(room);
    }
    case 'reset_scores': {
      if (room.phase === 'countdown' || room.phase === 'running') return;
      for (const p of room.players.values()) { p.score = 0; p.wins = 0; p.best = null; }
      room.history = [];
      room.lastResults = null;
      room.phase = 'lobby';
      return broadcast(room);
    }
    case 'close_room': {
      clearTimers(room);
      for (const p of room.players.values()) for (const s of p.sockets) { send(s, { t: 'closed' }); s.ctx = { room: null, role: null, playerId: null }; }
      for (const s of room.hostSockets) { send(s, { t: 'closed' }); s.ctx = { room: null, role: null, playerId: null }; }
      rooms.delete(room.code);
      return;
    }
  }
}

// نبض لاكتشاف الاتصالات الميتة + تنظيف الرومات القديمة
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
  const now = Date.now();
  for (const room of rooms.values()) {
    const idle = now - room.lastActivity > ROOM_IDLE_MS;
    const empty = room.emptySince && now - room.emptySince > ROOM_EMPTY_MS;
    if (idle || empty) { clearTimers(room); rooms.delete(room.code); }
  }
}, 15000);

server.listen(PORT, () => {
  console.log(`تحدي تثبيت الثواني شغال على http://localhost:${PORT}`);
});
