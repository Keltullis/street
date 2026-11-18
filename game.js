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

app.use(express.static(__dirname));
app.use(express.static(path.join(__dirname, 'client')));
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

const rooms = new Map();

const WORLD_W = 1200;
const PLAYER_W = 120;
const TICK_MS = 1000 / 30;

const SIMPLE_HIT_TICKS = 15;
const KNOCKDOWN_TICKS = 52;
const WAKEUP_INVULN_TICKS = 36;
const COMBO_LIMIT_FOR_KD = 3;
const COMBO_WINDOW_TICKS = 75;
const DEFAULT_ULT_TICKS = 95;

const WALK_SPEED = 7.5;
const JUMP_VY = 15;
const GRAVITY = 1.15;
const FRICTION = 0.84;

const ATTACKS = {
  punch:          { total: 14, activeStart: 3, activeEnd: 10, range: 125, damage: 6,  knockbackX: 6,  knockbackY: 0,  meterGain: 10, cooldown: 8,  forceKnockdown: false },
  punch2:         { total: 16, activeStart: 3, activeEnd: 12, range: 135, damage: 8,  knockbackX: 9,  knockbackY: 0,  meterGain: 14, cooldown: 10, forceKnockdown: false },
  punch3:         { total: 24, activeStart: 4, activeEnd: 20, range: 150, damage: 15, knockbackX: 22, knockbackY: 10, meterGain: 24, cooldown: 18, forceKnockdown: true  },
  punch_combo:    { total: 28, activeStart: 4, activeEnd: 24, range: 150, damage: 16, knockbackX: 22, knockbackY: 10, meterGain: 25, cooldown: 20, forceKnockdown: true  },
  kick:           { total: 17, activeStart: 4, activeEnd: 13, range: 150, damage: 10, knockbackX: 10, knockbackY: 0,  meterGain: 14, cooldown: 12, forceKnockdown: false },
  kick_combo:     { total: 32, activeStart: 5, activeEnd: 28, range: 165, damage: 20, knockbackX: 26, knockbackY: 12, meterGain: 28, cooldown: 22, forceKnockdown: true  },
  jump_kick:      { total: 18, activeStart: 3, activeEnd: 14, range: 145, damage: 11, knockbackX: 12, knockbackY: 0,  meterGain: 15, cooldown: 10, forceKnockdown: false },
  jump_combo:     { total: 30, activeStart: 4, activeEnd: 26, range: 160, damage: 22, knockbackX: 28, knockbackY: 14, meterGain: 30, cooldown: 20, forceKnockdown: true  },
  under_punch:    { total: 16, activeStart: 4, activeEnd: 12, range: 135, damage: 9,  knockbackX: 9,  knockbackY: 0,  meterGain: 14, cooldown: 13, forceKnockdown: false },
  under_punch_up: { total: 20, activeStart: 4, activeEnd: 16, range: 145, damage: 14, knockbackX: 15, knockbackY: 11, meterGain: 20, cooldown: 18, forceKnockdown: false },
  under_kick:     { total: 17, activeStart: 4, activeEnd: 13, range: 150, damage: 11, knockbackX: 13, knockbackY: 0,  meterGain: 16, cooldown: 15, forceKnockdown: false },
  upper_punch:    { total: 20, activeStart: 3, activeEnd: 16, range: 140, damage: 14, knockbackX: 14, knockbackY: 11, meterGain: 20, cooldown: 20, forceKnockdown: false },
  upper_kick:     { total: 22, activeStart: 4, activeEnd: 17, range: 150, damage: 15, knockbackX: 16, knockbackY: 12, meterGain: 22, cooldown: 20, forceKnockdown: false },
  super:          { total: DEFAULT_ULT_TICKS, range: 460, damage: 35, knockbackX: 44, knockbackY: 18, meterGain: 0, cooldown: 20, forceKnockdown: true },
};

function genRoomId() {
  let id = '';
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 6; i++) id += chars.charAt(Math.floor(Math.random() * chars.length));
  return id;
}

function createPlayer(id, name, side, charFolder) {
  return {
    id, name, side, char: charFolder || (side === 'left' ? 'fighter1' : 'fighter2'),
    x: side === 'left' ? 320 : 880, y: 0, vx: 0, vy: 0,
    facing: side === 'left' ? 1 : -1, hp: 100, meter: 50,
    state: 'idle', jumpAnimType: 'jump', stateTimer: 0, stateMaxTimer: 0,
    animSeq: 1, attackHit: false, cooldown: 0, hitstun: 0,
    knockdownTimer: 0, invulnTimer: 0, comboHitsTaken: 0, comboResetTimer: 0,
    blocking: false, onGround: true, keys: new Set(),
  };
}

function isAttackState(state) {
  return ['punch', 'punch2', 'punch3', 'punch_combo', 'kick', 'kick_combo', 'jump_kick', 'jump_combo', 'under_punch', 'under_punch_up', 'under_kick', 'upper_punch', 'upper_kick', 'super'].includes(state);
}

function triggerAttack(room, p, action) {
  const atk = ATTACKS[action]; if (!atk) return;
  p.blocking = false; p.state = action;
  p.stateTimer = atk.total; p.stateMaxTimer = atk.total;
  p.attackHit = false; p.cooldown = Math.max(atk.cooldown, atk.total); p.animSeq++;
  
  if (action === 'upper_punch' || action === 'upper_kick') { p.vy = 10.5; p.onGround = false; p.y = Math.max(0.5, p.y); } 
  else if (action === 'jump_combo') { p.vy = Math.max(p.vy, 9.5); p.onGround = false; p.y = Math.max(2, p.y); }
  if (action === 'super') { p.meter = room.isPractice ? 100 : 0; room.superFreezeCasterId = p.id; }
}

function applyDamageAndReaction(attacker, defender, atk, isSuper) {
  if (defender.knockdownTimer > 0 || defender.invulnTimer > 0) return;
  const blocked = !isSuper && defender.blocking;
  const dmg = blocked ? Math.ceil(atk.damage * 0.15) : atk.damage;
  defender.hp = Math.max(0, defender.hp - dmg);
  attacker.meter = Math.min(100, attacker.meter + atk.meterGain);
  defender.meter = Math.min(100, defender.meter + Math.ceil(atk.meterGain * 0.5));
  
  if (blocked) { defender.vx = attacker.facing * 5; return; }
  
  defender.comboHitsTaken++; defender.comboResetTimer = COMBO_WINDOW_TICKS;
  const shouldKnockdown = isSuper || atk.forceKnockdown || defender.comboHitsTaken >= COMBO_LIMIT_FOR_KD || defender.hp <= 0;
  defender.animSeq++;
  
  if (shouldKnockdown) {
    defender.comboHitsTaken = 0; defender.knockdownTimer = KNOCKDOWN_TICKS; defender.hitstun = 0;
    defender.state = 'knockdown'; defender.vx = attacker.facing * (isSuper ? 44 : 26);
    defender.vy = isSuper ? 16 : 12; defender.onGround = false; defender.y = Math.max(1, defender.y);
  } else {
    defender.hitstun = SIMPLE_HIT_TICKS; defender.state = 'hit_simple';
    defender.vx = attacker.facing * atk.knockbackX;
    if (atk.knockbackY > 0) { defender.vy = atk.knockbackY; defender.onGround = false; defender.y = Math.max(0.5, defender.y); }
  }
}

function updatePlayer(room, p) {
  if (room.isPractice) p.meter = 100;
  if (room.superFreezeCasterId && room.superFreezeCasterId !== p.id) return;
  
  if (p.state === 'super') {
    p.stateTimer--;
    if (p.stateTimer === 1 && !p.attackHit) {
      p.attackHit = true;
      const defender = Object.values(room.players).find(o => o.id !== p.id);
      if (defender) {
        const dist = Math.abs(defender.x - p.x);
        if (dist <= ATTACKS.super.range) applyDamageAndReaction(p, defender, ATTACKS.super, true);
      }
    }
    if (p.stateTimer <= 0) { room.superFreezeCasterId = null; p.state = p.onGround ? 'idle' : p.jumpAnimType; }
    return;
  }
  
  if (p.state === 'winner') {
    if (p.stateTimer > 0) { p.stateTimer--; if (p.stateTimer <= 0 && room.isPractice) p.state = 'idle'; }
    return;
  }
  
  if (p.invulnTimer > 0) p.invulnTimer--;
  if (p.comboResetTimer > 0) { p.comboResetTimer--; if (p.comboResetTimer <= 0) p.comboHitsTaken = 0; }
  
  if (Math.abs(p.vx) > 0.2) {
    p.x += p.vx; p.vx *= p.onGround ? FRICTION : 0.94;
    if (Math.abs(p.vx) <= 0.2) p.vx = 0;
    p.x = Math.max(PLAYER_W / 2, Math.min(WORLD_W - PLAYER_W / 2, p.x));
  }
  
  if (!p.onGround) {
    const grav = p.state === 'jump_combo' ? GRAVITY * 0.45 : GRAVITY;
    p.vy -= grav; p.y += p.vy;
    if (p.hitstun <= 0 && p.knockdownTimer <= 0) {
      if (p.keys.has('a')) { p.x -= WALK_SPEED * 0.85; if (!isAttackState(p.state)) p.facing = -1; }
      if (p.keys.has('d')) { p.x += WALK_SPEED * 0.85; if (!isAttackState(p.state)) p.facing = 1; }
      p.x = Math.max(PLAYER_W / 2, Math.min(WORLD_W - PLAYER_W / 2, p.x));
    }
    if (p.y <= 0) {
      p.y = 0; p.vy = 0; p.onGround = true; p.jumpAnimType = 'jump';
      if (p.state === 'jump_kick' || p.state === 'jump_combo') { p.state = 'idle'; p.stateTimer = 0; }
    }
  }
  
  if (p.state === 'dead' || p.hp <= 0) return;
  if (p.cooldown > 0) p.cooldown--;
  
  if (p.knockdownTimer > 0) {
    p.knockdownTimer--; p.state = 'knockdown';
    if (p.knockdownTimer <= 0) { p.state = 'idle'; p.invulnTimer = WAKEUP_INVULN_TICKS; }
    return;
  }
  
  if (p.hitstun > 0) {
    p.hitstun--; p.state = 'hit_simple';
    if (p.hitstun <= 0) p.state = p.onGround ? 'idle' : p.jumpAnimType;
    return;
  }
  
  if (isAttackState(p.state)) {
    p.stateTimer--;
    if (p.stateTimer <= 0) {
      if ((p.state === 'upper_punch' || p.state === 'upper_kick') && !p.onGround) p.stateTimer = 1;
      else p.state = p.onGround ? 'idle' : p.jumpAnimType;
    }
    return;
  }
  
  const wasBlocking = p.blocking;
  p.blocking = p.keys.has('l') && p.onGround;
  if (p.blocking && !wasBlocking) p.animSeq++;
  
  let moving = false;
  if (!p.blocking) {
    if (p.keys.has('a')) { p.x -= WALK_SPEED; p.facing = -1; moving = true; } 
    else if (p.keys.has('d')) { p.x += WALK_SPEED; p.facing = 1; moving = true; }
  }
  
  if (p.keys.has('jump') && p.onGround && !p.blocking) {
    p.vy = JUMP_VY; p.onGround = false; p.y = 0.1;
    p.jumpAnimType = (moving || p.keys.has('a') || p.keys.has('d')) ? 'jump2' : 'jump'; p.animSeq++;
  }
  
  p.x = Math.max(PLAYER_W / 2, Math.min(WORLD_W - PLAYER_W / 2, p.x));
  if (!p.onGround) p.state = p.jumpAnimType;
  else if (p.blocking) p.state = 'block';
  else if (moving) p.state = 'walk';
  else p.state = 'idle';
}

function checkHits(room) {
  if (room.superFreezeCasterId || room.isPractice) return;
  const list = Object.values(room.players); if (list.length !== 2) return;
  const [p1, p2] = list;
  
  for (const attacker of list) {
    const defender = attacker === p1 ? p2 : p1;
    if (!isAttackState(attacker.state) || attacker.state === 'super' || attacker.attackHit) continue;
    const atk = ATTACKS[attacker.state], maxT = attacker.stateMaxTimer || atk.total;
    const elapsed = maxT - attacker.stateTimer;
    if (elapsed < atk.activeStart || elapsed > Math.max(atk.activeEnd, maxT - 3)) continue;
    
    const hitX = attacker.x + attacker.facing * (PLAYER_W / 2 + atk.range / 2), hitY = attacker.y + 110; // 110 = PLAYER_H/2
    const hurtX = defender.x, hurtY = defender.y + 110, hurtW = PLAYER_W * 0.72, hurtH = 220 * 0.9;
    
    if (Math.abs(hitX - hurtX) < (atk.range + hurtW) / 2 && Math.abs(hitY - hurtY) < (220 + hurtH) / 2) {
      attacker.attackHit = true; applyDamageAndReaction(attacker, defender, atk, false);
    }
  }
}

function botUpdate(room) {
  if (!room.isSolo || !room.botId || room.superFreezeCasterId) return;
  const bot = room.players[room.botId];
  const target = Object.values(room.players).find(p => p.id !== room.botId);
  if (!bot || !target || bot.hp <= 0 || target.hp <= 0 || bot.hitstun > 0 || bot.knockdownTimer > 0 || isAttackState(bot.state)) return;
  if (target.knockdownTimer > 0 || target.invulnTimer > 15) { bot.keys.delete('a'); bot.keys.delete('d'); return; }
  
  const dx = target.x - bot.x, dist = Math.abs(dx), dir = dx >= 0 ? 1 : -1;
  if (dist > 130) {
    bot.keys.add(dir === 1 ? 'd' : 'a'); bot.keys.delete(dir === 1 ? 'a' : 'd');
  } else {
    bot.keys.delete('a'); bot.keys.delete('d'); bot.facing = dir;
    if (bot.cooldown <= 0 && Math.random() < 0.08) {
      if (bot.meter >= 100 && Math.random() < 0.4) triggerAttack(room, bot, 'super');
      else {
        const moves = bot.char === 'fighter2' ? ['punch', 'kick', 'under_punch', 'upper_kick', 'punch3', 'kick_combo'] : ['punch', 'punch2', 'punch3', 'kick', 'under_kick', 'under_punch', 'under_punch_up', 'upper_punch'];
        triggerAttack(room, bot, moves[Math.floor(Math.random() * moves.length)]);
      }
    }
  }
}

function localTick(room) {
  if (!room || !room.started) return;
  if (!room.superFreezeCasterId && !room.isPractice) room.timer -= TICK_MS / 1000;
  
  botUpdate(room);
  for (const p of Object.values(room.players)) updatePlayer(room, p);
  checkHits(room);
  
  const players = Object.values(room.players);
  const dead = players.filter(p => p.hp <= 0);
  if (dead.length > 0) dead.forEach(p => { p.state = 'dead'; });
  const someoneFlyingAfterKO = dead.some(p => !p.onGround || Math.abs(p.vx) > 2);
  
  let winner = null;
  if (dead.length > 0 || room.timer <= 0) {
    if (players[0].hp !== players[1].hp) winner = players[0].hp > players[1].hp ? players[0] : players[1];
    if (winner && !someoneFlyingAfterKO && winner.onGround && winner.state !== 'winner') { winner.state = 'winner'; winner.animSeq++; }
  }
  
  const stateSnapshot = {
    timer: room.timer, superFreeze: Boolean(room.superFreezeCasterId),
    players: Object.fromEntries(players.map(p => [p.id, { 
      id: p.id, name: p.name, side: p.side, char: p.char, x: p.x, y: p.y, facing: p.facing, hp: p.hp, meter: p.meter, 
      state: p.state, jumpAnimType: p.jumpAnimType, blocking: p.blocking, invuln: p.invulnTimer > 0, animSeq: p.animSeq 
    }]))
  };
  
  io.to(room.id).emit('state', stateSnapshot);
  
  if ((dead.length > 0 && !someoneFlyingAfterKO) || room.timer <= 0) {
    room.started = false; if (room.tickInterval) clearInterval(room.tickInterval); room.tickInterval = null;
    io.to(room.id).emit('gameOver', { winnerId: winner ? winner.id : null, winnerName: winner ? winner.name : 'Ничья' });
  }
}

function setupFight(room, leftId, rightId) {
  room.players[leftId]  = createPlayer(leftId,  room.names[leftId],  'left',  room.chars[leftId]);
  room.players[rightId] = createPlayer(rightId, room.names[rightId], 'right', room.chars[rightId]);
  room.started = true; room.timer = 99;
  
  io.to(room.id).emit('gameStart', {
    roomId: room.id,
    players: {
      [leftId]:  { name: room.names[leftId],  side: 'left',  char: room.chars[leftId]  },
      [rightId]: { name: room.names[rightId], side: 'right', char: room.chars[rightId] },
    },
  });
  
  room.tickInterval = setInterval(() => localTick(room), TICK_MS);
}

io.on('connection', (socket) => {
  socket.on('createRoom', (data) => {
    const roomId = genRoomId();
    socket.join(roomId);
    const newRoom = {
      id: roomId, order: [socket.id], names: { [socket.id]: data.name || 'Игрок 1' },
      chars: { [socket.id]: data.char || 'fighter1' }, players: {}, started: false, isSolo: false, timer: 99, tickInterval: null,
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
      id: roomId, order: [socket.id, botId], names: { [socket.id]: data.name || 'Ты', [botId]: 'КИБЕР-БОТ' },
      chars: { [socket.id]: myChar, [botId]: botChar }, players: {}, started: false, isSolo: true, botId, timer: 99, tickInterval: null,
    };
    rooms.set(roomId, newRoom);
    socket.data.roomId = roomId;
    setupFight(newRoom, socket.id, botId);
  });

  socket.on('keyDown', ({ key }) => {
    const room = rooms.get(socket.data.roomId);
    if (room && room.started && room.players[socket.id]) room.players[socket.id].keys.add(key);
  });

  socket.on('keyUp', ({ key }) => {
    const room = rooms.get(socket.data.roomId);
    if (room && room.started && room.players[socket.id]) room.players[socket.id].keys.delete(key);
  });

  socket.on('action', ({ action }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.started || room.superFreezeCasterId) return;
    const p = room.players[socket.id];
    if (!p || p.hitstun > 0 || p.knockdownTimer > 0 || p.hp <= 0 || p.state === 'dead') return;
    
    let finalAction = action;
    if (action === 'punch' || action === 'punch2' || action === 'punch3') {
      if (p.keys.has('s') && p.keys.has('w')) finalAction = 'under_punch_up';
      else if (p.keys.has('w') && p.state === 'under_punch') finalAction = 'under_punch_up';
      else if (p.keys.has('w')) finalAction = 'upper_punch';
      else if (p.keys.has('s')) finalAction = 'under_punch';
    } else if (action === 'kick') {
      if (p.keys.has('w')) finalAction = 'upper_kick';
      else if (p.keys.has('s')) finalAction = 'under_kick';
    }

    const minElapsed = 6;
    const currentAtk = ATTACKS[p.state];
    const currentElapsed = currentAtk ? (p.stateMaxTimer || currentAtk.total) - p.stateTimer : 99;
    const isChain = currentElapsed >= minElapsed && (
      (finalAction === 'punch2' && p.state === 'punch') ||
      (finalAction === 'punch3' && (p.state === 'punch2' || p.state === 'punch')) ||
      (finalAction === 'under_punch_up' && p.state === 'under_punch') ||
      (finalAction === 'kick_combo' && p.state === 'kick')
    );

    if (!isChain && (isAttackState(p.state) || p.cooldown > 0)) return;
    if (finalAction === 'super' && p.meter < 100) return;
    triggerAttack(room, p, finalAction);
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
httpServer.listen(PORT, '0.0.0.0', () => console.log(`Server started on port ${PORT}`));
