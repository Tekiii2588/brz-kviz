const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const ALL = require('./questions');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));

const TIME = Number(process.env.QUESTION_MS) || 15000;
const PAUSE = Number(process.env.PAUSE_MS) || 4000;
const ROUNDS = [5, 10, 15, 20], SECONDS = [10, 15, 20, 30], MAX = 5;
const rooms = new Map();

const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const board = r => [...r.players.values()].map(p => ({ name: p.name, av: p.av, score: p.score, last: p.gain })).sort((a, b) => b.score - a.score);
const lobby = r => io.to(r.code).emit('lobby', { code: r.code, host: r.host, players: [...r.players.values()].map(p => ({ name: p.name, av: p.av })) });

function ask(r) {
  if (r.i >= r.qs.length) { r.state = 'lobby'; io.to(r.code).emit('end', board(r)); return; }
  r.state = 'question';
  r.rank = 0;
  r.players.forEach(p => { p.answer = null; p.gain = 0; });
  const [text, options, , cat] = r.qs[r.i];
  io.to(r.code).emit('question', { n: r.i + 1, total: r.qs.length, cat, text, options, time: r.time });
  r.timer = setTimeout(() => reveal(r), r.time);
}

function reveal(r) {
  clearTimeout(r.timer);
  r.state = 'reveal';
  const correct = r.qs[r.i][2];
  r.players.forEach((p, id) => io.to(id).emit('reveal', { correct, gain: p.gain, board: board(r) }));
  r.i++;
  r.timer = setTimeout(() => ask(r), PAUSE);
}

const cleanAv = a => [8, 4, 6].map((n, i) => Number.isInteger(a?.[i]) && a[i] >= 0 && a[i] < n ? a[i] : 0);
const allAnswered = r => [...r.players.values()].every(p => p.answer !== null);

io.on('connection', socket => {
  let room = null;

  socket.on('join', (data, reply) => {
    if (typeof reply !== 'function' || room) return;
    const name = String(data?.name || '').trim().slice(0, 16);
    let code = String(data?.code || '').trim();
    if (!name) return reply({ error: 'Внеси име.' });
    if (!code) {
      do code = String(Math.floor(1000 + Math.random() * 9000)); while (rooms.has(code));
      rooms.set(code, { code, host: socket.id, players: new Map(), state: 'lobby' });
    }
    const r = rooms.get(code);
    if (!r) return reply({ error: 'Нема соба со тој код.' });
    if (r.state !== 'lobby') return reply({ error: 'Играта е во тек, почекај да заврши.' });
    if (r.players.size >= MAX) return reply({ error: 'Собата е полна (најмногу 5 играчи).' });
    if ([...r.players.values()].some(p => p.name.toLowerCase() === name.toLowerCase())) return reply({ error: 'Тоа име е зафатено.' });
    r.players.set(socket.id, { name, av: cleanAv(data.avatar), score: 0, answer: null, gain: 0 });
    room = r;
    socket.join(code);
    reply({ ok: true });
    lobby(r);
  });

  socket.on('start', opts => {
    if (!room || room.host !== socket.id || room.state !== 'lobby') return;
    const rounds = ROUNDS.includes(opts?.rounds) ? opts.rounds : 10;
    room.time = SECONDS.includes(opts?.secs) ? opts.secs * 1000 : TIME;
    room.qs = shuffle(ALL).slice(0, rounds);
    room.i = 0;
    room.players.forEach(p => p.score = 0);
    ask(room);
  });

  socket.on('answer', choice => {
    if (!room || room.state !== 'question' || ![0, 1, 2, 3].includes(choice)) return;
    const p = room.players.get(socket.id);
    if (!p || p.answer !== null) return;
    p.answer = choice;
    if (choice === room.qs[room.i][2]) {
      p.gain = [10, 8, 6][room.rank++] || 5;
    } else p.gain = -5;
    p.score += p.gain;
    if (allAnswered(room)) reveal(room);
  });

  socket.on('disconnect', () => {
    if (!room) return;
    room.players.delete(socket.id);
    if (!room.players.size) { clearTimeout(room.timer); rooms.delete(room.code); return; }
    if (room.host === socket.id) room.host = room.players.keys().next().value;
    if (room.state === 'lobby') lobby(room);
    else {
      io.to(room.host).emit('host');
      if (room.state === 'question' && allAnswered(room)) reveal(room);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Квизот работи на порта ' + PORT));
