const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const TICK_RATE = 20;
const TICK_MS = 1000 / TICK_RATE;

// ── Seeded random for deterministic world gen ──
function mulberry32(a) {
  return function() {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const rand = (min, max, rng) => min + rng() * (max - min);

// ── World ──
const WORLD = 4000, BLOCK = 500, ROAD = 120;
const BUILDING_COLORS = ['#3a3f4b','#454b59','#4d4456','#3f4a40','#574a44'];
const CAR_COLORS = ['#0097e6','#fbc531','#9c88ff','#4cd137','#e1b12c','#dcdde1'];

function generateBuildings() {
  const buildings = [];
  for (let bx = 0; bx < WORLD; bx += BLOCK) {
    for (let by = 0; by < WORLD; by += BLOCK) {
      const rng = mulberry32(bx * 10000 + by);
      const pad = ROAD / 2 + 12;
      const x = bx + pad, y = by + pad;
      const w = BLOCK - pad * 2, h = BLOCK - pad * 2;
      const cols = rng() < 0.5 ? 1 : 2;
      const rows = rng() < 0.5 ? 1 : 2;
      const gw = w / cols, gh = h / rows;
      for (let i = 0; i < cols; i++) {
        for (let j = 0; j < rows; j++) {
          const m = 6;
          buildings.push({
            x: x + i * gw + m, y: y + j * gh + m,
            w: gw - m * 2, h: gh - m * 2,
            c: BUILDING_COLORS[Math.floor(rand(0, 5, rng))]
          });
        }
      }
    }
  }
  return buildings;
}

const buildings = generateBuildings();

function onRoad(x, y) {
  const mx = ((x % BLOCK) + BLOCK) % BLOCK;
  const my = ((y % BLOCK) + BLOCK) % BLOCK;
  return mx < ROAD || my < ROAD || mx > BLOCK - ROAD || my > BLOCK - ROAD;
}
function rectHit(px, py, r, b) {
  return px + r > b.x && px - r < b.x + b.w && py + r > b.y && py - r < b.y + b.h;
}
function hitsBuilding(x, y, r) {
  for (const b of buildings) if (rectHit(x, y, r, b)) return true;
  return false;
}
function dist(ax, ay, bx, by) { return Math.hypot(ax - bx, ay - by); }
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
const randF = (a, b) => a + Math.random() * (b - a);

// ── Game state ──
let nextId = 1;
const players = new Map();
const cars = [];
const police = [];
const bullets = [];
const peds = [];

function createCar(x, y, color, isPlayer) {
  return { x, y, angle: randF(0, Math.PI * 2), speed: 0, color,
    w: 36, h: 18, hp: 100, police: false, siren: 0, fireCd: 0, owner: isPlayer ? -1 : 0 };
}
function createPed(x, y) {
  return { x, y, angle: randF(0, Math.PI * 2), speed: randF(0.3, 0.8),
    color: ['#ffbe76','#f6e58d','#dff9fb','#ff7979','#badc58'][Math.floor(randF(0,5))],
    dead: false, panic: 0, turn: randF(60, 180), t: 0, hp: 30 };
}

// Init traffic
for (let i = 0; i < 22; i++) {
  let x, y, tries = 0;
  do { x = randF(0, WORLD); y = randF(0, WORLD); tries++; }
  while (!onRoad(x, y) && tries < 60);
  cars.push(createCar(x, y, CAR_COLORS[i % CAR_COLORS.length], false));
}
// Init peds
for (let i = 0; i < 50; i++) {
  let x, y, tries = 0;
  do { x = randF(0, WORLD); y = randF(0, WORLD); tries++; }
  while (onRoad(x, y) && tries < 30);
  peds.push(createPed(x, y));
}

// ── Player logic ──
const WEAPONS = [
  { name: 'Fists', dmg: 12, range: 26, rate: 22, spread: 0, bullet: false },
  { name: 'Pistol', dmg: 34, range: 520, rate: 16, spread: 0.05, bullet: true },
];

function createPlayer(id, name) {
  const car = createCar(BLOCK, BLOCK, CAR_COLORS[id % CAR_COLORS.length], true);
  car.owner = id;
  // Put car in traffic so other players can see it
  cars.push(car);
  return {
    id, name,
    x: BLOCK + randF(-30, 30), y: BLOCK + randF(-30, 30), angle: 0,
    inCar: true, car,
    hp: 100, armor: 0, wanted: 0,
    weapon: 0, fireCd: 0,
    dead: false, respawn: 0,
    cash: 0, wantedTimer: 0,
    mission: null, missionIdx: 0,
    keys: {}, mouse: { x: 0, y: 0, down: false }, aim: 0,
    color: ['#e84118','#4cd137','#3742fa','#f368e0','#ff9f43'][id % 5],
  };
}

function driveCar(car, accel, steer, dt) {
  const MAX = 6, ACC = 0.2, FR = 0.96;
  car.speed += accel * ACC * dt;
  car.speed *= Math.pow(FR, dt);
  car.speed = clamp(car.speed, -MAX * 0.5, MAX);
  if (Math.abs(car.speed) > 0.05) car.angle += steer * 0.045 * (car.speed / MAX) * dt;
  const nx = car.x + Math.cos(car.angle) * car.speed * dt;
  const ny = car.y + Math.sin(car.angle) * car.speed * dt;
  if (!hitsBuilding(nx, ny, 16) && nx > 0 && nx < WORLD && ny > 0 && ny < WORLD) {
    car.x = nx; car.y = ny;
  } else {
    car.speed *= -0.3;
  }
}

function damagePlayer(p, dmg) {
  if (p.armor > 0) { const abs = Math.min(p.armor, dmg); p.armor -= abs; dmg -= abs; }
  p.hp -= dmg;
  if (p.hp <= 0 && !p.dead) killPlayer(p);
}
function killPlayer(p) {
  p.dead = true; p.hp = 0;
  p.cash = Math.floor(p.cash * 0.7);
  p.respawn = 90;
  p.wanted = 0; p.wantedTimer = 0;
  if (p.inCar) p.inCar = false;
  broadcastEvent('kill', { id: p.id, name: p.name });
}
function bumpWanted(p, n) {
  const before = p.wanted;
  p.wanted = clamp(p.wanted + n, 0, 5);
  p.wantedTimer = 650;
  if (p.wanted > before) spawnPoliceFor(p);
}
function spawnPoliceFor(p) {
  const needed = p.wanted * 2 - police.filter(c => c.chasing === p.id).length;
  for (let i = 0; i < needed; i++) {
    const a = randF(0, Math.PI * 2), R = 700;
    const car = createCar(clamp(p.x + Math.cos(a) * R, 0, WORLD),
                          clamp(p.y + Math.sin(a) * R, 0, WORLD), '#1b1f27');
    car.police = true; car.w = 38; car.h = 19;
    car.chasing = p.id; police.push(car);
  }
}

function playerPublic(p) {
  return {
    i: p.id, n: p.name, x: p.x, y: p.y, a: p.angle,
    c: p.inCar ? 1 : 0,
    cx: p.inCar ? p.car.x : 0, cy: p.inCar ? p.car.y : 0,
    ca: p.inCar ? p.car.angle : 0, cs: p.inCar ? p.car.speed : 0,
    h: Math.round(p.hp), r: Math.round(p.armor),
    w: p.weapon, g: p.wanted, d: p.dead ? 1 : 0, cl: p.color,
    v: Math.round(p.cash),
  };
}

function toggleCar(p) {
  if (p.dead) return;
  if (p.inCar) {
    p.inCar = false;
    p.x = p.car.x - Math.sin(p.car.angle) * 30;
    p.y = p.car.y + Math.cos(p.car.angle) * 30;
    p.angle = p.car.angle;
    p.car.speed = 0;
    p.car.owner = 0; // release car to traffic
  } else {
    let best = null, bestD = 60;
    // Check own last car
    if (p.car && dist(p.x, p.y, p.car.x, p.car.y) < bestD && (p.car.owner === 0 || p.car.owner === p.id)) {
      best = p.car; bestD = dist(p.x, p.y, p.car.x, p.car.y);
    }
    // Check traffic (unowned cars)
    for (const c of cars) {
      if (c.owner > 0 && c.owner !== p.id) continue;
      const d = dist(p.x, p.y, c.x, c.y);
      if (d < bestD) { bestD = d; best = c; }
    }
    // Check cars owned by other players (steal them!)
    for (const [oid, op] of players) {
      if (oid === p.id || !op.car) continue;
      const d = dist(p.x, p.y, op.car.x, op.car.y);
      if (d < bestD) { bestD = d; best = op.car; }
    }
    if (best) {
      if (best.owner > 0 && best.owner !== p.id) {
        // Stealing from another player
        const victim = players.get(best.owner);
        if (victim) { victim.inCar = false; }
        bumpWanted(p, 2);
      }
      best.owner = p.id;
      best.speed = 0;
      p.car = best;
      p.inCar = true;
    }
  }
}

// ── Missions ──
function pickRoadPoint() {
  let x, y, tries = 0;
  do { x = randF(300, WORLD - 300); y = randF(300, WORLD - 300); tries++; }
  while (!onRoad(x, y) && tries < 80);
  return { x, y };
}

const MISSION_DEFS = [
  {
    title: 'Grand Theft Auto', brief: 'Steal a car and deliver it to the marker.',
    setup(m, p) { m.goal = pickRoadPoint(); m.needCar = true; },
    check(m, p) { return p.inCar && dist(p.x, p.y, m.goal.x, m.goal.y) < 60; },
    reward: 500,
  },
  {
    title: 'Rampage', brief: 'Take out 6 targets!',
    setup(m, p) { m.kills = 0; m.need = 6; m.time = 90 * 20; p.weapon = 1; },
    tick(m, p, dt) { m.time -= dt; if (m.time <= 0) failMission(p, 'Out of time!'); },
    onKill(m, p) { m.kills++; if (m.kills >= m.need) completeMission(p); },
    reward: 800,
  },
  {
    title: 'Getaway Driver', brief: 'Reach the escape point with heat on you!',
    setup(m, p) { m.goal = pickRoadPoint(); bumpWanted(p, 3); },
    check(m, p) { return dist(p.x, p.y, m.goal.x, m.goal.y) < 60; },
    reward: 700,
  },
];

function startMission(p) {
  if (p.mission) return;
  const def = MISSION_DEFS[p.missionIdx % MISSION_DEFS.length];
  p.mission = { def, goal: null };
  def.setup(p.mission, p);
  sendTo(p.id, { t: 'f', title: def.title, text: def.brief });
}
function completeMission(p) {
  if (!p.mission) return;
  p.cash += p.mission.def.reward;
  sendTo(p.id, { t: 'f', title: 'MISSION PASSED', text: '+ $' + p.mission.def.reward });
  p.mission = null; p.missionIdx++;
}
function failMission(p, reason) {
  if (!p.mission) return;
  sendTo(p.id, { t: 'f', title: 'MISSION FAILED', text: reason || '' });
  p.mission = null;
}

// ── HTTP + WebSocket server ──
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(fs.readFileSync(path.join(__dirname, 'grand-theft-claude.html')));
  } else if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

const wss = new WebSocket.Server({ server });

wss.on('connection', (ws) => {
  const id = nextId++;
  const p = createPlayer(id, 'Player ' + id);
  players.set(id, p);
  ws.playerId = id;

  console.log(`Player ${id} (${p.name}) joined. Total: ${players.size}`);

  ws.send(JSON.stringify({ t: 'w', id, b: buildings, n: p.name }));
  broadcast({ t: 'j', p: playerPublic(p) }, ws);

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (!players.has(id)) return;
      const pl = players.get(id);

      switch (msg.t) {
        case 'i':
          pl.keys = msg.k || {};
          pl.mouse = msg.m || { x: 0, y: 0, down: false };
          pl.aim = (msg.m && msg.m.a) || pl.angle;
          break;
        case 'f': toggleCar(pl); break;
        case 'w': if (!pl.inCar) pl.weapon = clamp(msg.w || 0, 0, WEAPONS.length - 1); break;
        case 'm': startMission(pl); break;
        case 'n': pl.name = (msg.v || '').slice(0, 16); break;
      }
    } catch (e) { /* ignore */ }
  });

  ws.on('close', () => {
    players.delete(id);
    console.log(`Player ${id} left. Total: ${players.size}`);
    broadcast({ t: 'l', i: id });
  });
});

function broadcast(msg, exclude) {
  const raw = JSON.stringify(msg);
  wss.clients.forEach(c => {
    if (c !== exclude && c.readyState === WebSocket.OPEN) {
      try { c.send(raw); } catch (e) { /* ignore */ }
    }
  });
}
function sendTo(id, msg) {
  const raw = JSON.stringify(msg);
  wss.clients.forEach(c => {
    if (c.playerId === id && c.readyState === WebSocket.OPEN) {
      try { c.send(raw); } catch (e) { /* ignore */ }
    }
  });
}
function broadcastEvent(type, data) {
  broadcast({ t: 'e', e: type, d: data });
}

// ── Game loop ──
let tickCount = 0;
setInterval(() => {
  tickCount++;
  const dt = 1;

  for (const [id, p] of players) {
    if (p.dead) {
      p.respawn -= dt;
      if (p.respawn <= 0) {
        p.dead = false; p.hp = 100; p.armor = 0;
        p.x = BLOCK + randF(-30, 30); p.y = BLOCK + randF(-30, 30);
        p.inCar = true;
        // Give player a new car
        if (p.car) { p.car.owner = 0; }
        const newCar = createCar(p.x, p.y, CAR_COLORS[id % CAR_COLORS.length], true);
        newCar.owner = p.id; p.car = newCar; cars.push(newCar);
      }
      continue;
    }

    if (p.fireCd > 0) p.fireCd -= dt;

    if (p.inCar && p.car) {
      const accel = (p.keys.KeyW || p.keys.ArrowUp ? 1 : 0) - (p.keys.KeyS || p.keys.ArrowDown ? 1 : 0);
      const steer = (p.keys.KeyD || p.keys.ArrowRight ? 1 : 0) - (p.keys.KeyA || p.keys.ArrowLeft ? 1 : 0);
      if (p.keys.Space) p.car.speed *= Math.pow(0.85, dt);
      driveCar(p.car, accel, steer, dt);
      p.x = p.car.x; p.y = p.car.y; p.angle = p.car.angle;

      if (Math.abs(p.car.speed) > 1.5) {
        for (const pd of peds) {
          if (!pd.dead && dist(p.car.x, p.car.y, pd.x, pd.y) < 18) {
            pd.dead = true; p.cash += 50; bumpWanted(p, 1);
            if (p.mission && p.mission.def.onKill) p.mission.def.onKill(p.mission, p);
          }
        }
      }
    } else {
      let dx = (p.keys.KeyD || p.keys.ArrowRight ? 1 : 0) - (p.keys.KeyA || p.keys.ArrowLeft ? 1 : 0);
      let dy = (p.keys.KeyS || p.keys.ArrowDown ? 1 : 0) - (p.keys.KeyW || p.keys.ArrowUp ? 1 : 0);
      if (dx || dy) { const m = Math.hypot(dx, dy); dx /= m; dy /= m; p.angle = Math.atan2(dy, dx); }
      const sp = 2.3;
      const nx = p.x + dx * sp * dt, ny = p.y + dy * sp * dt;
      if (!hitsBuilding(nx, p.y, 9) && nx > 0 && nx < WORLD) p.x = nx;
      if (!hitsBuilding(p.x, ny, 9) && ny > 0 && ny < WORLD) p.y = ny;

      if (p.mouse.down && p.fireCd <= 0) {
        const wp = WEAPONS[p.weapon];
        p.fireCd = wp.rate;
        const ang = p.aim + randF(-wp.spread, wp.spread);
        if (wp.bullet) {
          bullets.push({
            x: p.x + Math.cos(ang) * 14, y: p.y + Math.sin(ang) * 14,
            vx: Math.cos(ang) * 22, vy: Math.sin(ang) * 22,
            life: wp.range / 22, dmg: wp.dmg, from: p.id,
          });
        } else {
          const tx = p.x + Math.cos(ang) * wp.range, ty = p.y + Math.sin(ang) * wp.range;
          for (const pd of peds) {
            if (!pd.dead && dist(tx, ty, pd.x, pd.y) < 20) {
              pd.hp -= wp.dmg;
              if (pd.hp <= 0) { pd.dead = true; p.cash += 50; bumpWanted(p, 1);
                if (p.mission && p.mission.def.onKill) p.mission.def.onKill(p.mission, p); }
            }
          }
        }
      }
    }

    if (p.wanted > 0) {
      p.wantedTimer -= dt;
      if (p.wantedTimer <= 0) { p.wanted--; p.wantedTimer = 400; }
    }

    if (p.mission) {
      const m = p.mission;
      if (m.def.tick) m.def.tick(m, p, dt);
      if (m.def.check && m.def.check(m, p)) completeMission(p);
    }
  }

  // Traffic AI
  for (const c of cars) {
    if (c.hp <= 0 || c.owner > 0) continue;
    c.speed = 2.4;
    const nx = c.x + Math.cos(c.angle) * c.speed * dt;
    const ny = c.y + Math.sin(c.angle) * c.speed * dt;
    if (hitsBuilding(nx, ny, 16) || nx < 0 || nx > WORLD || ny < 0 || ny > WORLD) {
      c.angle += (Math.random() < 0.5 ? 1 : -1) * (Math.PI / 2);
    } else { c.x = nx; c.y = ny; }
  }

  // Peds
  for (const pd of peds) {
    if (pd.dead) continue;
    pd.t += dt;
    let scary = false, nearestP = null;
    for (const [id, p] of players) {
      if (p.dead) continue;
      const d = dist(p.x, p.y, pd.x, pd.y);
      if (d < 130 && ((p.inCar && p.car && Math.abs(p.car.speed) > 1) || (!p.inCar && p.mouse.down))) {
        scary = true; nearestP = p; break;
      }
    }
    if (scary && nearestP) {
      pd.panic = 60; pd.angle = Math.atan2(pd.y - nearestP.y, pd.x - nearestP.x);
    }
    const sp = pd.panic > 0 ? 2.3 : pd.speed;
    if (pd.panic > 0) pd.panic -= dt;
    if (pd.t > pd.turn && pd.panic <= 0) { pd.angle += randF(-1, 1); pd.t = 0; }
    const nx = pd.x + Math.cos(pd.angle) * sp * dt;
    const ny = pd.y + Math.sin(pd.angle) * sp * dt;
    if (!hitsBuilding(nx, ny, 6) && nx > 0 && nx < WORLD && ny > 0 && ny < WORLD) {
      pd.x = nx; pd.y = ny;
    } else pd.angle += Math.PI / 2;
  }

  // Police
  for (const c of police) {
    let target = players.get(c.chasing);
    if (!target || target.dead || target.wanted <= 0) {
      let best = null, bestD = Infinity;
      for (const [id, p] of players) {
        if (p.dead || p.wanted <= 0) continue;
        const d = dist(c.x, c.y, p.x, p.y);
        if (d < bestD) { bestD = d; best = p; }
      }
      if (best) c.chasing = best.id; else continue;
    }
    target = players.get(c.chasing);
    if (!target) continue;

    const desired = Math.atan2(target.y - c.y, target.x - c.x);
    let da = desired - c.angle;
    while (da > Math.PI) da -= Math.PI * 2;
    while (da < -Math.PI) da += Math.PI * 2;
    c.angle += clamp(da, -0.06, 0.06) * dt;
    c.siren = (c.siren + dt * 0.3) % 2;
    const d = dist(c.x, c.y, target.x, target.y);
    c.speed = d > 140 ? 4.8 : 0;
    const nx = c.x + Math.cos(c.angle) * c.speed * dt;
    const ny = c.y + Math.sin(c.angle) * c.speed * dt;
    if (!hitsBuilding(nx, ny, 16) && nx > 0 && nx < WORLD && ny > 0 && ny < WORLD) {
      c.x = nx; c.y = ny;
    } else c.angle += randF(-1, 1);

    c.fireCd -= dt;
    if (target.wanted >= 2 && d < 420 && c.fireCd <= 0) {
      const ang = Math.atan2(target.y - c.y, target.x - c.x) + randF(-0.08, 0.08);
      bullets.push({
        x: c.x + Math.cos(ang) * 18, y: c.y + Math.sin(ang) * 18,
        vx: Math.cos(ang) * 20, vy: Math.sin(ang) * 20,
        life: 26, dmg: 8, from: 'cop',
      });
      c.fireCd = randF(40, 80);
    }
    if (d < 22) damagePlayer(target, 0.4 * dt);
  }

  // Bullets
  for (let i = bullets.length - 1; i >= 0; i--) {
    const b = bullets[i];
    b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
    let hit = false;
    if (hitsBuilding(b.x, b.y, 2)) hit = true;

    if (typeof b.from === 'number') {
      const shooter = players.get(b.from);
      for (const pd of peds) {
        if (!pd.dead && dist(b.x, b.y, pd.x, pd.y) < 8) {
          pd.hp -= b.dmg;
          if (pd.hp <= 0) { pd.dead = true; if (shooter) { shooter.cash += 50; bumpWanted(shooter, 1); } }
          hit = true; break;
        }
      }
      if (!hit) for (const c of police) {
        if (dist(b.x, b.y, c.x, c.y) < 14) {
          c.hp -= b.dmg;
          if (c.hp <= 0) { police.splice(police.indexOf(c), 1); if (shooter) shooter.cash += 200; }
          hit = true; break;
        }
      }
      if (!hit && shooter) for (const [oid, op] of players) {
        if (oid === b.from || op.dead) continue;
        if (dist(b.x, b.y, op.x, op.y) < 10) { damagePlayer(op, b.dmg); hit = true; break; }
      }
    } else {
      for (const [id, p] of players) {
        if (p.dead) continue;
        if (dist(b.x, b.y, p.x, p.y) < 10) { damagePlayer(p, b.dmg); hit = true; break; }
      }
    }
    if (hit || b.life <= 0) bullets.splice(i, 1);
  }

  // Broadcast state
  const ps = [];
  for (const [id, p] of players) ps.push(playerPublic(p));

  const cs = [];
  for (const c of cars) {
    if (c.owner > 0) continue;
    cs.push({
      x: Math.round(c.x), y: Math.round(c.y), a: Number(c.angle.toFixed(2)),
      c: c.color, h: c.hp,
    });
  }

  const os = police.map(c => ({
    x: Math.round(c.x), y: Math.round(c.y), a: Number(c.angle.toFixed(2)),
    s: c.siren < 1 ? 1 : 0, h: c.hp, ch: c.chasing,
  }));

  const ds = peds.filter(pd => pd.dead).map(pd => ({ x: Math.round(pd.x), y: Math.round(pd.y) }));
  const ls = bullets.map(b => ({
    x: Math.round(b.x), y: Math.round(b.y),
    v: Number(b.vx.toFixed(1)), w: Number(b.vy.toFixed(1)),
  }));

  const state = { t: 's', p: ps, c: cs, o: os, d: ds, l: ls, k: tickCount };
  const raw = JSON.stringify(state);
  wss.clients.forEach(c => {
    if (c.readyState === WebSocket.OPEN) {
      try { c.send(raw); } catch (e) { /* ignore */ }
    }
  });

}, TICK_MS);

console.log('Grand Theft Claude — Multiplayer Server');
console.log('http://localhost:' + PORT);
server.listen(PORT, '0.0.0.0');
