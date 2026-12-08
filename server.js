const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const fs = require('fs');
const ALL = require('./questions');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));

const GRACE = Number(process.env.GRACE_MS) || 60000;
const TIME = Number(process.env.QUESTION_MS) || 15000;
const PAUSE = Number(process.env.PAUSE_MS) || 4000;
const ROUNDS = [5, 10, 15, 20], SECONDS = [10, 15, 20, 30], MAX = 10;
const rooms = new Map();

const shuffle = (a, rnd = Math.random) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const board = r => [...r.players.values()].map(p => ({ out: !!(r.elim && p.out), name: p.name, av: p.av, score: p.score, last: p.gain, streak: p.streak || 0, team: r.teams ? p.team : null, badges: p.badges || [] })).sort((a, b) => a.out - b.out || b.score - a.score);
const lobby = r => io.to(r.code).emit('lobby', { code: r.code, host: r.host, max: r.max, teams: !!r.teams, elim: !!r.elim, players: [...r.players.values()].map(p => ({ name: p.name, av: p.av, team: p.team })) });

// дневен предизвик: датумот е „семе“, па сите добиваат исти прашања
function seeded() {
  let h = [...new Date().toLocaleDateString('sv', { timeZone: 'Europe/Skopje' })].reduce((n, c) => Math.imul(n, 31) + c.charCodeAt(0) | 0, 7);
  return () => (h = Math.imul(h ^ (h >>> 15), 2246822519) + 1013904223 | 0, (h >>> 0) / 4294967296);
}

// значки на крајот од играта
function award(list) {
  list.forEach(p => p.badges = []);
  const best = (f, label) => { const top = Math.max(...list.map(f)); if (top > -Infinity) list.filter(p => f(p) === top).forEach(p => p.badges.push(label)); };
  if (list.length > 1) {
    best(p => p.right ? -p.ms / p.right : -Infinity, '⚡ Најбрз');
    best(p => p.top >= 3 ? p.top : -Infinity, '🔥 Серијаш');
  }
  const half = [...list].sort((a, b) => b.score - a.score).slice(0, Math.floor(list.length / 2));
  list.forEach(p => {
    if (p.asked >= 3 && p.right === p.asked) p.badges.push('🎯 Непогрешлив');
    if (list.length > 2 && p.low && half.includes(p)) p.badges.push('🚀 Враќање од дното');
  });
}

function answer(r, p, choice) {
  p.answer = choice;
  if (choice === r.qs[r.i][2]) {
    p.gain = [10, 8, 6][r.rank++] || 5;
    if (++p.streak >= 3) p.gain += 3;
    p.right++; p.ms += Date.now() - r.start; p.top = Math.max(p.top, p.streak);
  } else { p.gain = -5; p.streak = 0; }
  if (p.double) p.gain *= 2;
  if (!r.elim && r.i === r.qs.length - 1) p.gain *= 2;
  p.score += p.gain;
  if (allAnswered(r)) reveal(r);
}
const fresh = p => Object.assign(p, { score: 0, streak: 0, used: {}, out: false, right: 0, asked: 0, ms: 0, top: 0, low: false, badges: [] });

function ask(r) {
  if (r.i >= r.qs.length) { award([...r.players.values()]); record(r, [...r.players.values()]); r.state = 'lobby'; io.to(r.code).emit('end', board(r)); if (r.day) io.to(r.code).emit('day'); return; }
  r.state = 'question';
  r.start = Date.now();
  r.rank = 0;
  r.players.forEach(p => { p.answer = null; p.gain = 0; p.double = false; });
  const [text, options, , cat, pic] = r.qs[r.i];
  io.to(r.code).emit('question', { n: r.i + 1, total: r.qs.length, cat, text, options, pic, time: r.time, gold: !r.elim && r.i === r.qs.length - 1 });
  r.timer = setTimeout(() => reveal(r), r.time);
  const start = r.start, correct = r.qs[r.i][2];
  r.players.forEach(p => p.bot && setTimeout(() => {
    if (!rooms.has(r.code) || r.state !== 'question' || r.start !== start || p.out) return;
    answer(r, p, Math.random() < .6 ? correct : shuffle([0, 1, 2, 3].filter(i => i !== correct))[0]);
  }, 2000 + Math.random() * (r.time * .6)));
}

function reveal(r) {
  clearTimeout(r.timer);
  r.state = 'reveal';
  const correct = r.qs[r.i][2];
  r.players.forEach(p => { if (p.answer === null) p.streak = 0; if (!(r.elim && p.out)) p.asked++; });
  if (!r.elim && r.i === Math.floor(r.qs.length / 2) - 1) {
    const min = Math.min(...[...r.players.values()].map(p => p.score));
    r.players.forEach(p => p.low = p.score === min);
  }
  let over = false;
  if (r.elim) {
    const alive = [...r.players.values()].filter(p => !p.out);
    // ако сите што останале згрешат, никој не испаѓа (освен последниот)
    if (alive.length === 1 || alive.some(p => p.answer === correct)) alive.forEach(p => { if (p.answer !== correct) p.out = true; });
    const left = alive.filter(p => !p.out).length;
    over = left === 0 || (left === 1 && r.players.size > 1);
  }
  r.players.forEach((p, id) => io.to(id).emit('reveal', { correct, gain: p.gain, out: !!(r.elim && p.out), board: board(r) }));
  r.i = over ? r.qs.length : r.i + 1;
  r.timer = setTimeout(() => ask(r), PAUSE);
}

const cleanAv = a => [20, 12, 17].map((n, i) => Number.isInteger(a?.[i]) && a[i] >= 0 && a[i] < n ? a[i] : 0);
const allAnswered = r => [...r.players.values()].every(p => p.off || (r.elim && p.out) || p.answer !== null);
// свој квиз: Прашање|точен|погрешен|погрешен|погрешен
const parse = t => String(t || '').slice(0, 20000).split('\n')
  .map(l => l.split('|').map(x => x.trim().slice(0, 150)))
  .filter(a => a.length === 5 && a.every(Boolean) && new Set(a.slice(1)).size === 4).slice(0, 50)
  .map(([q, ...a]) => { const m = shuffle(a); return [q, m, m.indexOf(a[0]), 'Мој квиз']; });

// ранг-листа на сите времиња (во датотека; Render ја брише при ново поставување)
// со UPSTASH_REDIS_REST_URL и UPSTASH_REDIS_REST_TOKEN листата е трајна; без нив е во датотека
const FILE = path.join(process.env.DATA_DIR || __dirname, 'top.json'), UP = process.env.UPSTASH_REDIS_REST_URL;
const redis = cmd => fetch(UP, { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.UPSTASH_REDIS_REST_TOKEN }, body: JSON.stringify(cmd) }).then(r => r.json());
let TOP = {}, dirty = false;
if (UP) redis(['GET', 'top']).then(r => { if (r.result) TOP = { ...JSON.parse(r.result), ...TOP }; }).catch(e => console.log('Upstash:', e.message));
else try { TOP = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
const save = async () => {
  if (!dirty) return;
  dirty = false;
  try { UP ? await redis(['SET', 'top', JSON.stringify(TOP)]) : fs.writeFileSync(FILE, JSON.stringify(TOP)); } catch { dirty = true; }
};
setInterval(save, 30000);
['SIGTERM', 'SIGINT'].forEach(s => process.on(s, () => Promise.race([save(), new Promise(r => setTimeout(r, 3000))]).then(() => process.exit())));
const topList = () => Object.values(TOP).sort((a, b) => b.pts - a.pts).slice(0, 10);
function record(r, list) {
  const humans = list.filter(p => !p.bot);
  if (humans.length < 2 || r.elim || r.cat === 'my') return; // без бодови од самоиграње или свој квиз
  const win = Math.max(...humans.map(p => p.score));
  humans.forEach(p => {
    const t = TOP[p.name.toLowerCase()] ||= { name: p.name, pts: 0, wins: 0, games: 0 };
    Object.assign(t, { name: p.name, av: p.av });
    t.pts += Math.max(0, p.score); t.games++; if (p.score === win && win > 0) t.wins++;
  });
  Object.entries(TOP).sort((a, b) => b[1].pts - a[1].pts).slice(300).forEach(([k]) => delete TOP[k]);
  dirty = true;
}

const stats = () => {
  const all = [...rooms.values()];
  const active = list => list.reduce((n, r) => n + [...r.players.values()].filter(p => !p.off && !p.bot).length, 0);
  return { open: io.engine.clientsCount, inRooms: active(all), playing: active(all.filter(r => r.state !== 'lobby')), rooms: all.length };
};
app.get('/stats', (req, res) => {
  const s = stats();
  res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="5"><title>Статистика</title>
<body style="font:700 20px system-ui;background:#06251a;color:#fff;text-align:center;padding:20px">
<h1>📊 Брз квиз во живо</h1>` + [['🟢 Отворени страници', s.open], ['👥 Играчи во соби', s.inRooms], ['🎮 Играат сега', s.playing], ['🚪 Соби', s.rooms]]
    .map(([t, n]) => `<p style="background:#0d3d26;border-radius:16px;padding:16px;max-width:360px;margin:12px auto">${t}<br><span style="font-size:48px;color:#ffd23f">${n}</span></p>`).join('') + '<p>Се освежува на секои 5 секунди.</p>');
});
const online = () => io.emit('online', io.engine.clientsCount);

function remove(r, id) {
  const p = r.players.get(id);
  if (!p) return;
  clearTimeout(p.gone);
  r.players.delete(id);
  if (![...r.players.values()].some(x => !x.bot)) { clearTimeout(r.timer); rooms.delete(r.code); return; }
  if (r.host === id) r.host = [...r.players].find(([, x]) => !x.off && !x.bot)?.[0] || [...r.players].find(([, x]) => !x.bot)[0];
  if (r.state === 'lobby') lobby(r);
  else {
    io.to(r.host).emit('host');
    if (r.state === 'question' && allAnswered(r)) reveal(r);
  }
}

// враќање на играч по прекината врска
function resume(socket, r, token) {
  const found = [...r.players].find(([, p]) => p.token === token);
  if (!found) return null;
  const [old, p] = found;
  clearTimeout(p.gone);
  p.off = false;
  r.players.delete(old);
  r.players.set(socket.id, p);
  if (r.host === old) r.host = socket.id;
  return p;
}

io.on('connection', socket => {
  let room = null;
  online();

  socket.on('join', (data, reply) => {
    if (typeof reply !== 'function' || room) return;
    const name = String(data?.name || '').trim().slice(0, 16);
    let code = String(data?.code || '').trim();
    if (!name) return reply({ error: 'Внеси име.' });
    const token = String(data.token || '').slice(0, 40);
    const old = rooms.get(code);
    const back = old && token && resume(socket, old, token);
    if (back) {
      room = old;
      socket.join(code);
      reply({ ok: true, code, used: back.used || {} });
      if (old.state === 'lobby') return lobby(old);
      if (old.host === socket.id) socket.emit('host');
      if (old.state === 'question') {
        const [text, options, , cat, pic] = old.qs[old.i];
        socket.emit('question', { n: old.i + 1, total: old.qs.length, cat, text, options, time: Math.max(0, old.time - (Date.now() - old.start)), pic, gold: !old.elim && old.i === old.qs.length - 1, out: !!(old.elim && back.out), resume: true, answered: back.answer !== null });
      }
      return;
    }
    if (!code) {
      do code = String(Math.floor(1000 + Math.random() * 9000)); while (rooms.has(code));
      rooms.set(code, { code, host: socket.id, players: new Map(), state: 'lobby', max: MAX, elim: data.elim === true });
    }
    const r = rooms.get(code);
    if (!r) return reply({ error: 'Нема соба со тој код.' });
    if (r.state !== 'lobby') return reply({ error: 'Играта е во тек, почекај да заврши.' });
    const bot = [...r.players].find(([, p]) => p.bot);
    if (r.players.size >= r.max && bot) r.players.delete(bot[0]); // вистински играч го заменува ботот
    if (r.players.size >= r.max) return reply({ error: 'Собата е полна.' });
    if ([...r.players.values()].some(p => p.name.toLowerCase() === name.toLowerCase())) return reply({ error: 'Тоа име е зафатено.' });
    const team = [...r.players.values()].filter(p => p.team === 0).length * 2 > r.players.size ? 1 : 0;
    r.players.set(socket.id, fresh({ name, token, team, av: cleanAv(data.avatar), answer: null, gain: 0 }));
    room = r;
    socket.join(code);
    reply({ ok: true, code: r.code });
    lobby(r);
  });

  socket.on('max', n => {
    if (!room || room.host !== socket.id || !Number.isInteger(n)) return;
    room.max = Math.min(MAX, Math.max(n, room.players.size, 1));
    lobby(room);
  });

  socket.on('top', reply => typeof reply === 'function' && reply(topList().map(({ name, av, pts, wins }) => ({ name, av, pts, wins }))));

  socket.on('bot', () => {
    if (!room || room.host !== socket.id || room.state !== 'lobby' || room.players.size >= room.max) return;
    const name = ['🤖 Марко', '🤖 Ана', '🤖 Иво', '🤖 Лена', '🤖 Боби'].find(n => ![...room.players.values()].some(p => p.name === n));
    if (!name) return;
    room.players.set(`bot:${room.code}:${name}`, fresh({ name, bot: true, av: cleanAv([0, 1, 2].map(() => Math.floor(Math.random() * 12))), team: room.players.size % 2, answer: null, gain: 0 }));
    lobby(room);
  });

  socket.on('start', opts => {
    if (!room || room.host !== socket.id || room.state !== 'lobby') return;
    const rounds = ROUNDS.includes(opts?.rounds) ? opts.rounds : 10;
    room.time = SECONDS.includes(opts?.secs) ? opts.secs * 1000 : TIME;
    let pool = opts?.cat === 'my' ? parse(opts.custom) : ALL.filter(q => q[3] === opts?.cat);
    const diff = { easy: false, hard: true }[opts?.diff];
    if (diff !== undefined && opts?.cat !== 'my') { const f = (pool.length ? pool : ALL).filter(q => q[5] === diff); if (f.length >= 5) pool = f; else socket.emit('oops', 'Нема доволно прашања со таа тежина во темата, па играме сите.'); }
    const day = opts?.cat === 'day';
    room.cat = opts?.cat; room.day = day;
    if (!pool.length) {
      if (opts?.cat === 'my') return socket.emit('oops', 'Нема ниту едно исправно прашање во твојот квиз.');
      pool = ALL;
    }
    room.qs = shuffle(pool, day ? seeded() : Math.random).slice(0, room.elim ? pool.length : day ? 10 : rounds);
    room.i = 0;
    room.players.forEach(fresh);
    ask(room);
  });

  socket.on('mode', on => {
    if (!room || room.host !== socket.id || room.state !== 'lobby' || room.elim) return;
    room.teams = !!on;
    lobby(room);
  });
  socket.on('team', () => {
    const p = room?.players.get(socket.id);
    if (!p || room.state !== 'lobby') return;
    p.team = 1 - p.team;
    lobby(room);
  });

  socket.on('react', i => {
    const p = room?.players.get(socket.id);
    if (!p || ![0, 1, 2, 3, 4].includes(i) || Date.now() - (p.reacted || 0) < 800) return;
    p.reacted = Date.now();
    io.to(room.code).emit('react', { name: p.name, i });
  });

  socket.on('power', (type, reply) => {
    if (!room || room.state !== 'question' || !['half', 'double'].includes(type) || typeof reply !== 'function') return;
    const p = room.players.get(socket.id);
    if (!p || p.answer !== null || p.used[type] || (room.elim && (p.out || type === 'double'))) return;
    p.used[type] = true;
    if (type === 'double') { p.double = true; return reply([]); }
    const correct = room.qs[room.i][2];
    reply(shuffle([0, 1, 2, 3].filter(i => i !== correct)).slice(0, 2));
  });

  socket.on('answer', choice => {
    if (!room || room.state !== 'question' || ![0, 1, 2, 3].includes(choice)) return;
    const p = room.players.get(socket.id);
    if (!p || p.answer !== null || (room.elim && p.out)) return;
    answer(room, p, choice);
  });

  socket.on('leave', () => {
    if (!room) return;
    socket.leave(room.code);
    remove(room, socket.id);
    room = null;
  });

  socket.on('disconnect', () => {
    online();
    const r = room, p = r?.players.get(socket.id);
    if (!p) return;
    p.off = true;
    p.gone = setTimeout(() => remove(r, socket.id), GRACE);
    if (r.state === 'question' && allAnswered(r) && [...r.players.values()].some(x => !x.off && !x.bot)) reveal(r);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Квизот работи на порта ' + PORT));
