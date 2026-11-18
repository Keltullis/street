import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, '../client')));
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

const rooms = new Map();

// ---- Мир и константы ----
const WORLD_W = 1200;
const WORLD_H = 700;
const PLAYER_W = 120;
const PLAYER_H = 220;
const WALK_SPEED = 6;
const JUMP_VY = 22;
const GRAVITY = 1.5;
const TICK_MS = 1000 / 30;

const ATTACKS = {
  attack1: { total: 14, activeStart: 4,  activeEnd: 8,  range: 100, damage: 8,  knockback: 6,  meterGain: 10, cooldown: 18 },
  attack2: { total: 24, activeStart: 8,  activeEnd: 15, range: 120, damage: 15, knockback: 12, meterGain: 15, cooldown: 28 },
  super:   { total: 40, activeStart: 12, activeEnd: 28, range: 180, damage: 30, knockback: 25, meterGain: 0,  cooldown: 50 },
};

function genRoomId() {
  let id = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (let i = 0; i < 6; i++) id += chars.charAt(Math.floor(Math.random() * chars.length));
  return id;
}

function createPlayer(id, name, side) {
  return {
    id, name, side,
    x: side === 'left' ? 300 : 900,
    y: 0, vx: 0, vy: 0,
    facing: side === 'left' ? 1 : -1,
    hp: 100,
    meter: 0,
    state: 'idle',
    stateTimer: 0,
    attackHit: false,
    cooldown: 0,
    hitstun: 0,
    blocking: false,
    onGround: true,
    keys: new Set(),
  };
}

function startAttack(p, action) {
  if (!ATTACKS[action]) return;
  if (action === 'super' && p.meter < 100) return;
  const atk = ATTACKS[action];
  p.state = action;
  p.stateTimer = atk.total;
  p.attackHit = false;
  p.cooldown = atk.cooldown;
  if (action === 'super') p.meter -= 100;
}

function updatePlayer(room, p) {
  if (p.state === 'dead' || p.hp <= 0) return;

  if (p.cooldown > 0) p.cooldown--;

  if (p.hitstun > 0) {
    p.hitstun--;
    p.state = 'hit';
    if (!p.onGround) {
      p.vy -= GRAVITY;
      p.y += p.vy;
      if (p.y <= 0) { p.y = 0; p.vy = 0; p.onGround = true; }
    }
    return;
  }

  if (p.state === 'attack1' || p.state === 'attack2' || p.state === 'super') {
    p.stateTimer--;
    if (!p.onGround) {
      p.vy -= GRAVITY;
      p.y += p.vy;
      if (p.y <= 0) { p.y = 0; p.vy = 0; p.onGround = true; }
    }
    if (p.stateTimer <= 0) {
      p.state = p.onGround ? 'idle' : 'jump';
    }
    return;
  }

  if (!p.onGround) {
    p.vy -= GRAVITY;
    p.y += p.vy;
    if (p.y <= 0) { p.y = 0; p.vy = 0; p.onGround = true; }
  }

  p.blocking = p.keys.has('s') && p.onGround;

  let moving = false;
  if (!p.blocking && p.onGround) {
    if (p.keys.has('a')) { p.x -= WALK_SPEED; moving = true; }
    if (p.keys.has('d')) { p.x += WALK_SPEED; moving = true; }
  }

  if (p.keys.has('w') && p.onGround && !p.blocking) {
    p.vy = JUMP_VY;
    p.onGround = false;
    p.y = 0.1;
  }

  p.x = Math.max(PLAYER_W / 2, Math.min(WORLD_W - PLAYER_W / 2, p.x));

  const opponent = Object.values(room.players).find(o => o.id !== p.id);
  if (opponent) p.facing = opponent.x >= p.x ? 1 : -1;

  if (!p.onGround) p.state = 'jump';
  else if (p.blocking) p.state = 'block';
  else if (moving) p.state = 'walk';
  else p.state = 'idle';
}

// --- Бот для соло-режима ---
function botUpdate(room) {
  if (!room.isSolo || !room.botId) return;
  const bot = room.players[room.botId];
  const target = Object.values(room.players).find(p => p.id !== room.botId);
  if (!bot || !target || bot.hp <= 0 || target.hp <= 0) return;
  if (bot.hitstun > 0) return;
  if (bot.state === 'attack1' || bot.state === 'attack2' || bot.state === 'super') return;

  const dx = target.x - bot.x;
  const dist = Math.abs(dx);
  const dir = dx >= 0 ? 1 : -1;
  bot.facing = dir;

  if (dist > 140) {
    bot.keys.add(dir === 1 ? 'd' : 'a');
    bot.keys.delete(dir === 1 ? 'a' : 'd');
  } else {
    bot.keys.delete('a');
    bot.keys.delete('d');
    if (bot.cooldown <= 0 && Math.random() < 0.12) {
      startAttack(bot, Math.random() < 0.65 ? 'attack1' : 'attack2');
    }
  }
}

function checkHits(room) {
  const list = Object.values(room.players);
  if (list.length !== 2) return;
  const [p1, p2] = list;

  for (const attacker of list) {
    const defender = attacker === p1 ? p2 : p1;

    if (attacker.state !== 'attack1' && attacker.state !== 'attack2' && attacker.state !== 'super') continue;
    if (attacker.attackHit) continue;

    const atk = ATTACKS[attacker.state];
    const elapsed = atk.total - attacker.stateTimer;
    if (elapsed < atk.activeStart || elapsed > atk.activeEnd) continue;

    const hitX = attacker.x + attacker.facing * (PLAYER_W / 2 + atk.range / 2);
    const hitY = attacker.y + PLAYER_H / 2;

    const hurtX = defender.x;
    const hurtY = defender.y + PLAYER_H / 2;
    const hurtW = PLAYER_W * 0.6;
    const hurtH = PLAYER_H * 0.9;

    if (Math.abs(hitX - hurtX) < (atk.range + hurtW) / 2 &&
        Math.abs(hitY - hurtY) < (PLAYER_H + hurtH) / 2) {

      attacker.attackHit = true;

      const blocked = defender.blocking;
      const dmg = blocked ? Math.ceil(atk.damage * 0.15) : atk.damage;
      defender.hp = Math.max(0, defender.hp - dmg);

      attacker.meter = Math.min(100, attacker.meter + atk.meterGain);
      defender.meter = Math.min(100, defender.meter + Math.ceil(atk.meterGain * 0.5));

      if (!blocked) {
        const stun = atk.damage >= 25 ? 30 : atk.damage >= 12 ? 18 : 12;
        defender.hitstun = stun;
        defender.state = 'hit';
        defender.x += attacker.facing * atk.knockback;
        defender.x = Math.max(PLAYER_W / 2, Math.min(WORLD_W - PLAYER_W / 2, defender.x));
      }
    }
  }
}

function broadcastState(room) {
  const state = {
    players: Object.fromEntries(
      Object.values(room.players).map(p => [p.id, {
        id: p.id, name: p.name, side: p.side,
        x: p.x, y: p.y, facing: p.facing,
        hp: p.hp, meter: p.meter,
        state: p.state, blocking: p.blocking,
      }])
    ),
  };
  io.to(room.id).emit('state', state);
}

function tick(room) {
  if (!room.started) return;

  botUpdate(room);

  for (const p of Object.values(room.players)) updatePlayer(room, p);
  checkHits(room);

  const players = Object.values(room.players);
  const dead = players.filter(p => p.hp <= 0);

  if (dead.length > 0) {
    room.started = false;
    if (room.tickInterval) clearInterval(room.tickInterval);
    room.tickInterval = null;

    dead.forEach(p => { p.state = 'dead'; p.stateTimer = 999; });
    broadcastState(room);

    setTimeout(() => {
      const alive = players.filter(p => p.hp > 0);
      const winner = alive.length === 1 ? alive[0] : null;
      io.to(room.id).emit('gameOver', {
        winnerId: winner?.id || null,
        winnerName: winner?.name || 'Ничья',
      });
    }, 800);
    return;
  }

  broadcastState(room);
}

function setupFight(room, leftId, rightId) {
  room.players[leftId]  = createPlayer(leftId,  room.names[leftId],  'left');
  room.players[rightId] = createPlayer(rightId, room.names[rightId], 'right');
  room.started = true;

  io.to(room.id).emit('gameStart', {
    roomId: room.id,
    players: {
      [leftId]:  { name: room.names[leftId],  side: 'left'  },
      [rightId]: { name: room.names[rightId], side: 'right' },
    },
  });
  broadcastState(room);
  room.tickInterval = setInterval(() => tick(room), TICK_MS);
}

io.on('connection', (socket) => {
  // --- Обычная комната ---
  socket.on('createRoom', (data) => {
    const roomId = genRoomId();
    socket.join(roomId);
    
    const newRoom = {
      id: roomId,
      order: [socket.id],
      names: { [socket.id]: data.name || 'Игрок 1' },
      players: {},
      started: false,
      isSolo: false,
      tickInterval: null,
    };
    
    rooms.set(roomId, newRoom);
    socket.data.roomId = roomId;
    socket.emit('roomCreated', { roomId });
  });

  socket.on('joinRoom', (data) => {
    const roomId = (data.roomId || '').toUpperCase();
    const room = rooms.get(roomId);
    if (!room) return socket.emit('errorMsg', 'Комната не найдена');
    if (room.order.length >= 2) return socket.emit('errorMsg', 'Комната заполнена');
    if (room.started) return socket.emit('errorMsg', 'Игра уже идёт');

    socket.join(roomId);
    room.order.push(socket.id);
    room.names[socket.id] = data.name || 'Игрок 2';
    socket.data.roomId = roomId;

    setupFight(room, room.order[0], room.order[1]);
  });

  // --- Соло-режим с ботом ---
  socket.on('soloGame', (data) => {
    const roomId = genRoomId();
    const botId = 'BOT_' + Math.random().toString(36).substring(2, 8);
    socket.join(roomId);

    const newRoom = {
      id: roomId,
      order: [socket.id, botId],
      names: { [socket.id]: data.name || 'Ты', [botId]: 'БОТ' },
      players: {},
      started: false,
      isSolo: true,
      botId,
      tickInterval: null,
    };
    
    rooms.set(roomId, newRoom);
    socket.data.roomId = roomId;

    // ИСПРАВЛЕНО: передаём newRoom, а не несуществующую room
    setupFight(newRoom, socket.id, botId);
  });

  socket.on('keyDown', ({ key }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.started) return;
    const p = room.players[socket.id];
    if (p) p.keys.add(key);
  });

  socket.on('keyUp', ({ key }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.started) return;
    const p = room.players[socket.id];
    if (p) p.keys.delete(key);
  });

  socket.on('action', ({ action }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.started) return;
    const p = room.players[socket.id];
    if (!p) return;
    if (p.hitstun > 0) return;
    if (p.state === 'attack1' || p.state === 'attack2' || p.state === 'super') return;
    if (p.state === 'dead' || p.hp <= 0) return;
    if (p.cooldown > 0) return;
    if (action === 'super' && p.meter < 100) return;
    startAttack(p, action);
  });

  socket.on('disconnect', () => {
    for (const [roomId, room] of rooms) {
      if (room.order.includes(socket.id)) {
        if (room.tickInterval) clearInterval(room.tickInterval);
        io.to(roomId).emit('opponentLeft');
        rooms.delete(roomId);
      }
    }
  });
});

const PORT = process.env.PORT || 3001;
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Сервер запущен на http://localhost:${PORT}`);
});