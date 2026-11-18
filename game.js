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

// Раздаём статику независимо от того, лежат ли файлы в корне или в папке client
app.use(express.static(__dirname));
app.use(express.static(path.join(__dirname, 'client')));
app.use(express.static(path.join(__dirname, '../client')));

app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

const rooms = new Map();

const WORLD_W = 1200;
const WORLD_H = 700;
const PLAYER_W = 120;
const PLAYER_H = 220;
const WALK_SPEED = 7;
const JUMP_VY = 22;
const GRAVITY = 1.5;
const TICK_MS = 1000 / 30;

const ATTACKS = {
  attack1: { total: 12, activeStart: 3,  activeEnd: 8,  range: 115, damage: 8,  knockback: 8,  meterGain: 15, cooldown: 15 },
  attack2: { total: 20, activeStart: 6,  activeEnd: 14, range: 145, damage: 15, knockback: 16, meterGain: 22, cooldown: 24 },
  super:   { total: 34, activeStart: 10, activeEnd: 26, range: 230, damage: 32, knockback: 35, meterGain: 0,  cooldown: 40 },
};

function genRoomId() {
  let id = '';
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 6; i++) id += chars.charAt(Math.floor(Math.random() * chars.length));
  return id;
}

function createPlayer(id, name, side, charFolder) {
  return {
    id,
    name,
    side,
    char: charFolder || (side === 'left' ? 'fighter1' : 'fighter2'),
    x: side === 'left' ? 300 : 900,
    y: 0, vx: 0, vy: 0,
    facing: side === 'left' ? 1 : -1,
    hp: 100,
    meter: 30,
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
  if (action === 'super') p.meter = 0;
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

  let moveDir = 0;
  if (!p.blocking) {
    if (p.keys.has('a')) { p.x -= WALK_SPEED; moveDir = -1; }
    if (p.keys.has('d')) { p.x += WALK_SPEED; moveDir = 1; }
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
  else if (moveDir === -1) p.state = 'walk_left';
  else if (moveDir === 1) p.state = 'walk_right';
  else p.state = 'idle';
}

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

  if (dist > 125) {
    bot.keys.add(dir === 1 ? 'd' : 'a');
    bot.keys.delete(dir === 1 ? 'a' : 'd');
  } else {
    bot.keys.delete('a');
    bot.keys.delete('d');
    if (bot.cooldown <= 0 && Math.random() < 0.14) {
      if (bot.meter >= 100 && Math.random() < 0.5) {
        startAttack(bot, 'super');
      } else {
        startAttack(bot, Math.random() < 0.6 ? 'attack1' : 'attack2');
      }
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
    const hurtW = PLAYER_W * 0.7;
    const hurtH = PLAYER_H * 0.9;

    if (Math.abs(hitX - hurtX) < (atk.range + hurtW) / 2 &&
        Math.abs(hitY - hurtY) < (PLAYER_H + hurtH) / 2) {
      attacker.attackHit = true;

      const blocked = defender.blocking && defender.facing !== attacker.facing;
      const dmg = blocked ? Math.ceil(atk.damage * 0.15) : atk.damage;
      defender.hp = Math.max(0, defender.hp - dmg);

      attacker.meter = Math.min(100, attacker.meter + atk.meterGain);
      defender.meter = Math.min(100, defender.meter + Math.ceil(atk.meterGain * 0.5));

      if (!blocked) {
        defender.hitstun = atk.damage >= 25 ? 26 : atk.damage >= 12 ? 16 : 10;
        defender.state = 'hit';
        defender.x += attacker.facing * atk.knockback;
        defender.x = Math.max(PLAYER_W / 2, Math.min(WORLD_W - PLAYER_W / 2, defender.x));
      }
    }
  }
}

function broadcastState(room) {
  const state = {
    timer: room.timer,
    players: Object.fromEntries(
      Object.values(room.players).map(p => [p.id, {
        id: p.id, name: p.name, side: p.side, char: p.char,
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

  room.timer -= TICK_MS / 1000;
  botUpdate(room);

  for (const p of Object.values(room.players)) updatePlayer(room, p);
  checkHits(room);

  const players = Object.values(room.players);
  const dead = players.filter(p => p.hp <= 0);
  const timeUp = room.timer <= 0;

  if (dead.length > 0 || timeUp) {
    room.started = false;
    if (room.tickInterval) clearInterval(room.tickInterval);
    room.tickInterval = null;

    dead.forEach(p => { p.state = 'dead'; p.stateTimer = 999; });
    broadcastState(room);

    let winner = null;
    if (players[0].hp !== players[1].hp) {
      winner = players[0].hp > players[1].hp ? players[0] : players[1];
    }

    io.to(room.id).emit('gameOver', {
      winnerId: winner?.id || null,
      winnerName: winner?.name || 'Ничья',
    });
    return;
  }

  broadcastState(room);
}

function setupFight(room, leftId, rightId) {
  room.players[leftId]  = createPlayer(leftId,  room.names[leftId],  'left',  room.chars[leftId]);
  room.players[rightId] = createPlayer(rightId, room.names[rightId], 'right', room.chars[rightId]);
  room.started = true;
  room.timer = 99;

  io.to(room.id).emit('gameStart', {
    roomId: room.id,
    players: {
      [leftId]:  { name: room.names[leftId],  side: 'left',  char: room.chars[leftId]  },
      [rightId]: { name: room.names[rightId], side: 'right', char: room.chars[rightId] },
    },
  });
  broadcastState(room);
  room.tickInterval = setInterval(() => tick(room), TICK_MS);
}

io.on('connection', (socket) => {
  socket.on('createRoom', (data) => {
    const roomId = genRoomId();
    socket.join(roomId);

    const newRoom = {
      id: roomId,
      order: [socket.id],
      names: { [socket.id]: data.name || 'Игрок 1' },
      chars: { [socket.id]: data.char || 'fighter1' },
      players: {},
      started: false,
      isSolo: false,
      timer: 99,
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
    room.chars[socket.id] = data.char || 'fighter2';
    socket.data.roomId = roomId;

    setupFight(room, room.order[0], room.order[1]);
  });

  socket.on('soloGame', (data) => {
    const roomId = genRoomId();
    const botId = 'BOT_' + Math.random().toString(36).substring(2, 8);
    const myChar = data.char || 'fighter1';
    const botChar = myChar === 'fighter1' ? 'fighter2' : 'fighter1';
    socket.join(roomId);

    const newRoom = {
      id: roomId,
      order: [socket.id, botId],
      names: { [socket.id]: data.name || 'Ты', [botId]: 'КИБЕР-БОТ' },
      chars: { [socket.id]: myChar, [botId]: botChar },
      players: {},
      started: false,
      isSolo: true,
      botId,
      timer: 99,
      tickInterval: null,
    };

    rooms.set(roomId, newRoom);
    socket.data.roomId = roomId;

    setupFight(newRoom, socket.id, botId);
  });

  socket.on('chargeUlt', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.started) return;
    const p = room.players[socket.id];
    if (p) p.meter = 100;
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
    if (!p || p.hitstun > 0 || p.hp <= 0 || p.state === 'dead' || p.cooldown > 0) return;
    if (p.state === 'attack1' || p.state === 'attack2' || p.state === 'super') return;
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