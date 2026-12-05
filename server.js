const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
};

// Large binary assets (audio, icons) rarely change and are the main bandwidth
// drain when re-fetched on every visit, so they get a long cache lifetime.
// sw.js must always be re-checked so PWA updates propagate; index.html short
// so deploys are picked up promptly.
function cacheControlFor(filePath) {
  const base = path.basename(filePath);
  if (base === 'sw.js') return 'no-cache';
  if (base === 'index.html') return 'no-cache';
  const ext = path.extname(filePath);
  if (ext === '.mp3' || ext === '.png' || ext === '.svg') return 'public, max-age=2592000';
  return 'public, max-age=3600';
}

const SHIP_SIZES = [4, 3, 3, 2, 2, 2, 1, 1, 1, 1];
const BOARD_SIZE = 10;

// Resolves a request URL to a file inside public/, or null if it points anywhere
// else. Query strings are dropped (so cache-busting URLs like /app.js?v=2 work)
// and traversal like /../server.js can no longer escape the public directory.
function resolvePublicFile(requestUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(requestUrl, 'http://localhost').pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0')) return null;
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) return null;
  return filePath;
}

const server = http.createServer((req, res) => {
  const filePath = resolvePublicFile(req.url);
  if (!filePath) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  const ext = path.extname(filePath);

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'text/plain', 'Cache-Control': cacheControlFor(filePath) });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

// rooms: code -> {
//   mode, seatsA, seatsB (human seat counts; 0 means that side is the computer),
//   seats: { A: [ws|null, ...], B: [ws|null, ...] },
//   ships: { A, B }, hits: { A: Set, B: Set }, ready: { A, B }, aiSide: 'A'|'B'|null,
//   turn: 'A'|'B', started: bool,
// }
const rooms = new Map();

function makeRoomCode() {
  let code;
  do {
    code = Math.random().toString(36).substring(2, 6).toUpperCase();
  } while (rooms.has(code));
  return code;
}

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function broadcastRoom(room, msg) {
  [...room.seats.A, ...room.seats.B].forEach(ws => send(ws, msg));
}

function broadcastSide(room, side, msg) {
  room.seats[side].forEach(ws => send(ws, msg));
}

function seatsConfigForMode(mode) {
  if (mode === '1v1') return { seatsA: 1, seatsB: 1, aiSide: null };
  if (mode === '1vai') return { seatsA: 1, seatsB: 0, aiSide: 'B' };
  if (mode === '2v2') return { seatsA: 2, seatsB: 2, aiSide: null };
  if (mode === '2vai') return { seatsA: 2, seatsB: 0, aiSide: 'B' };
  return { seatsA: 1, seatsB: 1, aiSide: null };
}

function validateShips(ships) {
  if (!Array.isArray(ships) || ships.length !== SHIP_SIZES.length) return false;
  const occupied = new Set();
  const sizesUsed = ships.map(s => s.cells.length).sort((a, b) => b - a);
  const expected = [...SHIP_SIZES].sort((a, b) => b - a);
  if (JSON.stringify(sizesUsed) !== JSON.stringify(expected)) return false;

  for (const ship of ships) {
    for (const [x, y] of ship.cells) {
      if (x < 0 || x >= BOARD_SIZE || y < 0 || y >= BOARD_SIZE) return false;
      const key = `${x},${y}`;
      if (occupied.has(key)) return false;
      occupied.add(key);
    }
  }
  return true;
}

function validateOneShip(cells, expectedSize, alreadyPlacedCells) {
  if (!Array.isArray(cells) || cells.length !== expectedSize) return false;
  const seen = new Set();
  for (const c of cells) {
    if (!Array.isArray(c) || c.length !== 2) return false;
    const [x, y] = c;
    if (!Number.isInteger(x) || !Number.isInteger(y)) return false;
    if (x < 0 || x >= BOARD_SIZE || y < 0 || y >= BOARD_SIZE) return false;
    const key = `${x},${y}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  const occupied = new Set();
  alreadyPlacedCells.forEach(([x, y]) => occupied.add(`${x},${y}`));
  const conflicts = (x, y) => {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (occupied.has(`${x + dx},${y + dy}`)) return true;
      }
    }
    return false;
  };
  return cells.every(([x, y]) => !conflicts(x, y));
}

function randomAIShips() {
  const occupied = new Set();
  const ships = [];
  const conflicts = (x, y) => {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (occupied.has(`${x + dx},${y + dy}`)) return true;
      }
    }
    return false;
  };
  SHIP_SIZES.forEach((size) => {
    let placed = false;
    let attempts = 0;
    while (!placed && attempts < 400) {
      attempts++;
      const horizontal = Math.random() < 0.5;
      const x = Math.floor(Math.random() * BOARD_SIZE);
      const y = Math.floor(Math.random() * BOARD_SIZE);
      const cells = [];
      let ok = true;
      for (let i = 0; i < size; i++) {
        const cx = horizontal ? x + i : x;
        const cy = horizontal ? y : y + i;
        if (cx >= BOARD_SIZE || cy >= BOARD_SIZE || conflicts(cx, cy)) {
          ok = false;
          break;
        }
        cells.push([cx, cy]);
      }
      if (!ok) continue;
      cells.forEach(([cx, cy]) => occupied.add(`${cx},${cy}`));
      ships.push({ cells });
      placed = true;
    }
  });
  return ships;
}

function checkAllSunk(ships, hits) {
  return ships.every(ship => ship.cells.every(([x, y]) => hits.has(`${x},${y}`)));
}

function surroundingCells(shipCells) {
  const shipSet = new Set(shipCells.map(([x, y]) => `${x},${y}`));
  const seen = new Set();
  const result = [];
  shipCells.forEach(([x, y]) => {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const nx = x + dx, ny = y + dy;
        const k = `${nx},${ny}`;
        if (nx < 0 || nx >= BOARD_SIZE || ny < 0 || ny >= BOARD_SIZE) continue;
        if (shipSet.has(k) || seen.has(k)) continue;
        seen.add(k);
        result.push([nx, ny]);
      }
    }
  });
  return result;
}

function otherSide(s) {
  return s === 'A' ? 'B' : 'A';
}

function seatCounts(room) {
  return {
    filledA: room.seats.A.filter(Boolean).length,
    filledB: room.seats.B.filter(Boolean).length,
  };
}

// What one side's board looks like right now: every cell that has been shot at,
// plus the ships already sunk there. Only cells the shooter has uncovered are
// included, so this never leaks the position of an intact enemy ship.
function boardSnapshot(room, side) {
  const ships = room.ships[side] || [];
  const hits = room.hits[side];
  const sunkShips = ships.filter(ship => ship.cells.every(([x, y]) => hits.has(`${x},${y}`)));
  const sunkCells = new Set(sunkShips.flatMap(ship => ship.cells.map(([x, y]) => `${x},${y}`)));
  const shipCells = new Set(ships.flatMap(ship => ship.cells.map(([x, y]) => `${x},${y}`)));

  const cells = {};
  hits.forEach(key => {
    cells[key] = sunkCells.has(key) ? 'sunk' : (shipCells.has(key) ? 'hit' : 'miss');
  });
  return { cells, sunkShips };
}

// Everything a returning player needs to be put back where they left off: a room kept
// their seat open on disconnect, but until now rejoining restarted them at ship
// placement with an empty board.
function resumeState(room, side) {
  const seatsForSide = side === 'A' ? room.seatsA : room.seatsB;
  const partial = room.shipsPartial[side];
  const inProgress = room.started || room.ready[side] || partial.length > 0;
  if (!inProgress) return null;

  return {
    started: room.started,
    gameOver: room.gameOver,
    winnerSide: room.winnerSide,
    turn: room.turn,
    turnSeat: room.fireSeat[room.turn],
    ready: room.ready[side],
    ownShips: room.ready[side] ? room.ships[side] : null,
    boards: { A: boardSnapshot(room, 'A'), B: boardSnapshot(room, 'B') },
    teamPlacement: seatsForSide === 2 && !room.ready[side],
    teamShips: seatsForSide === 2 ? partial.map(ship => ({ cells: ship.cells })) : [],
    shipsPlaced: partial.length,
    totalShips: SHIP_SIZES.length,
    activeSeatIndex: room.placeTurn[side],
  };
}

const AI_SHOT_DELAY_MS = 1200;

// Applies one shot, tells the whole room about it and hands the turn over.
// Human shots and computer shots both go through here, so they obey identical rules.
function resolveShot(room, shooterSide, x, y) {
  const target = otherSide(shooterSide);
  const seatsForShooter = shooterSide === 'A' ? room.seatsA : room.seatsB;

  room.hits[target].add(`${x},${y}`);
  const targetShips = room.ships[target];
  const hitShip = targetShips.find(ship => ship.cells.some(([sx, sy]) => sx === x && sy === y));
  const isHit = !!hitShip;
  const sunk = isHit && hitShip.cells.every(([sx, sy]) => room.hits[target].has(`${sx},${sy}`));

  const allSunk = checkAllSunk(targetShips, room.hits[target]);
  if (seatsForShooter === 2) room.fireSeat[shooterSide] = 1 - room.fireSeat[shooterSide];
  if (!allSunk) room.turn = target;
  room.gameOver = allSunk;
  if (allSunk) room.winnerSide = shooterSide;

  const autoMissCells = [];
  if (sunk) {
    surroundingCells(hitShip.cells).forEach(([sx, sy]) => {
      const k = `${sx},${sy}`;
      if (!room.hits[target].has(k)) {
        room.hits[target].add(k);
        autoMissCells.push([sx, sy]);
      }
    });
  }

  broadcastRoom(room, {
    type: 'fire_result',
    shooterSide,
    x, y,
    hit: isHit,
    sunk,
    sunkCells: sunk ? hitShip.cells : null,
    autoMissCells,
    gameOver: allSunk,
    winnerSide: allSunk ? shooterSide : null,
    nextTurn: room.turn,
    nextTurnSeat: room.fireSeat[room.turn],
  });

  if (!allSunk) scheduleAIShot(room);
  return { hit: isHit, sunk, gameOver: allSunk };
}

// Hunt/target AI: chase the neighbours of a fresh hit first, otherwise shoot
// at a random cell nobody has shot at yet. Mirrors the offline computer player.
function aiPickTarget(room) {
  const target = otherSide(room.aiSide);
  const hits = room.hits[target];

  while (room.aiQueue.length > 0) {
    const [cx, cy] = room.aiQueue.shift();
    if (!hits.has(`${cx},${cy}`)) return [cx, cy];
  }

  const free = [];
  for (let y = 0; y < BOARD_SIZE; y++) {
    for (let x = 0; x < BOARD_SIZE; x++) {
      if (!hits.has(`${x},${y}`)) free.push([x, y]);
    }
  }
  if (free.length === 0) return null;
  return free[Math.floor(Math.random() * free.length)];
}

function scheduleAIShot(room) {
  if (!room.aiSide || room.aiTimer) return;
  if (!room.started || room.gameOver || room.turn !== room.aiSide) return;

  room.aiTimer = setTimeout(() => {
    room.aiTimer = null;
    // The room may have been torn down while the computer was "thinking".
    if (rooms.get(room.code) !== room) return;
    if (!room.started || room.gameOver || room.turn !== room.aiSide) return;

    const shot = aiPickTarget(room);
    if (!shot) return;
    const [x, y] = shot;
    const target = otherSide(room.aiSide);
    const result = resolveShot(room, room.aiSide, x, y);

    if (result.sunk) {
      room.aiQueue = [];
    } else if (result.hit) {
      const neighbours = [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]
        .filter(([nx, ny]) => nx >= 0 && nx < BOARD_SIZE && ny >= 0 && ny < BOARD_SIZE && !room.hits[target].has(`${nx},${ny}`));
      for (let i = neighbours.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [neighbours[i], neighbours[j]] = [neighbours[j], neighbours[i]];
      }
      room.aiQueue.push(...neighbours);
    }
  }, AI_SHOT_DELAY_MS);
}

function maybeStartGame(room) {
  if (room.started) return;
  if (!room.ready.A || !room.ready.B) return;
  room.started = true;
  room.turn = 'A';
  broadcastRoom(room, { type: 'start', turn: room.turn, turnSeat: room.fireSeat[room.turn] });
  scheduleAIShot(room);
}

const HEARTBEAT_MS = 30000;
const ROOM_IDLE_MS = 2 * 60 * 60 * 1000;

function dropRoom(code) {
  const room = rooms.get(code);
  if (!room) return;
  if (room.aiTimer) clearTimeout(room.aiTimer);
  room.aiTimer = null;
  rooms.delete(code);
}

// A phone that loses signal leaves a half-open socket: no 'close' fires, so the room
// (and its fleets) would sit in memory forever. Ping every client and drop the ones
// that stop answering, then sweep rooms nobody has touched in hours.
const heartbeat = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    ws.ping();
  });

  const now = Date.now();
  rooms.forEach((room, code) => {
    const hasPlayers = [...room.seats.A, ...room.seats.B].some(Boolean);
    if (!hasPlayers || now - room.lastActivity > ROOM_IDLE_MS) dropRoom(code);
  });
}, HEARTBEAT_MS);
heartbeat.unref();

wss.on('connection', (ws) => {
  ws.roomCode = null;
  ws.side = null;
  ws.seatIndex = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    ws.isAlive = true;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Keepalive. Ship placement sends no traffic for minutes, and idle WebSocket
    // connections get dropped by hosting proxies - which used to silently strand players.
    if (msg.type === 'ping') {
      send(ws, { type: 'pong' });
      return;
    }

    if (msg.type === 'create') {
      const { seatsA, seatsB, aiSide } = seatsConfigForMode(msg.mode);
      const code = makeRoomCode();
      const room = {
        code,
        mode: msg.mode,
        seatsA,
        seatsB,
        aiSide,
        aiQueue: [],
        aiTimer: null,
        seats: { A: new Array(seatsA).fill(null), B: new Array(seatsB).fill(null) },
        ships: { A: null, B: null },
        shipsPartial: { A: [], B: [] },
        placeTurn: { A: 0, B: 0 },
        fireSeat: { A: 0, B: 0 },
        hits: { A: new Set(), B: new Set() },
        ready: { A: aiSide === 'A', B: aiSide === 'B' },
        turn: 'A',
        started: false,
        gameOver: false,
        winnerSide: null,
        lastActivity: Date.now(),
      };
      if (aiSide) room.ships[aiSide] = randomAIShips();
      room.seats.A[0] = ws;
      ws.roomCode = code;
      ws.side = 'A';
      ws.seatIndex = 0;
      rooms.set(code, room);
      const { filledA, filledB } = seatCounts(room);
      send(ws, { type: 'created', code, mode: room.mode, side: 'A', seatIndex: 0, isLeader: true, seatsA, seatsB, filledA, filledB });
      return;
    }

    if (msg.type === 'join') {
      const room = rooms.get(msg.code);
      if (!room) {
        send(ws, { type: 'error', message: 'Nieprawidlowy kod pokoju.' });
        return;
      }
      let side = null;
      let seatIndex = -1;
      // A reconnecting player asks for the seat they had. Taking any free seat would
      // otherwise drop them onto the opposing side and hand them a foreign board.
      const wantSide = msg.wantSide === 'A' || msg.wantSide === 'B' ? msg.wantSide : null;
      const wantSeat = Number.isInteger(msg.wantSeat) ? msg.wantSeat : null;
      if (wantSide && wantSeat !== null && room.seats[wantSide][wantSeat] === null) {
        side = wantSide;
        seatIndex = wantSeat;
      } else if (room.seats.A.includes(null)) {
        side = 'A';
        seatIndex = room.seats.A.indexOf(null);
      } else if (room.seats.B.includes(null)) {
        side = 'B';
        seatIndex = room.seats.B.indexOf(null);
      }
      if (side === null) {
        send(ws, { type: 'error', message: 'Pokoj jest pelny.' });
        return;
      }
      room.seats[side][seatIndex] = ws;
      room.lastActivity = Date.now();
      ws.roomCode = msg.code;
      ws.side = side;
      ws.seatIndex = seatIndex;
      const { filledA, filledB } = seatCounts(room);
      send(ws, {
        type: 'joined',
        code: msg.code,
        mode: room.mode,
        side,
        seatIndex,
        isLeader: seatIndex === 0,
        seatsA: room.seatsA,
        seatsB: room.seatsB,
        filledA,
        filledB,
        state: resumeState(room, side),
      });
      broadcastRoom(room, { type: 'seat_update', filledA, filledB, seatsA: room.seatsA, seatsB: room.seatsB });
      return;
    }

    const room = rooms.get(ws.roomCode);
    if (!room) return;
    room.lastActivity = Date.now();
    const mySide = ws.side;

    // Bulk placement: used ONLY by sides with exactly 1 human seat (1v1, 1vAI's human side).
    // Fully independent from the 2-seat team placement below - no shared state, no turn-taking.
    if (msg.type === 'place_ships') {
      if (room.ready[mySide]) return;
      const seatsForSide = mySide === 'A' ? room.seatsA : room.seatsB;
      if (seatsForSide !== 1) return;
      if (!validateShips(msg.ships)) {
        send(ws, { type: 'error', message: 'Nieprawidlowe ustawienie statkow.' });
        return;
      }
      room.ships[mySide] = msg.ships;
      room.ready[mySide] = true;
      send(ws, { type: 'side_ships', ships: msg.ships });
      broadcastRoom(room, { type: 'side_ready', side: mySide });
      maybeStartGame(room);
      return;
    }

    // One-ship-at-a-time placement: used ONLY by sides with exactly 2 human seats (2v2, 2vai),
    // alternating who places the next ship. Never used by 1-seat sides.
    if (msg.type === 'place_ship') {
      if (room.ready[mySide]) return;
      const seatsForSide = mySide === 'A' ? room.seatsA : room.seatsB;
      if (seatsForSide !== 2) return;
      if (ws.seatIndex !== room.placeTurn[mySide]) {
        send(ws, { type: 'error', message: 'Nie twoja kolej na stawianie statku.' });
        return;
      }
      const partial = room.shipsPartial[mySide];
      const nextIndex = partial.length;
      if (nextIndex >= SHIP_SIZES.length) return;
      const alreadyPlacedCells = partial.flatMap(s => s.cells);
      if (!validateOneShip(msg.cells, SHIP_SIZES[nextIndex], alreadyPlacedCells)) {
        send(ws, { type: 'error', message: 'Nieprawidlowe ustawienie statku.' });
        return;
      }

      partial.push({ cells: msg.cells });
      room.placeTurn[mySide] = 1 - room.placeTurn[mySide];

      if (partial.length === SHIP_SIZES.length) {
        room.ships[mySide] = partial;
        room.ready[mySide] = true;
        broadcastSide(room, mySide, { type: 'side_ships', ships: partial });
        broadcastRoom(room, { type: 'side_ready', side: mySide });
        maybeStartGame(room);
      } else {
        broadcastSide(room, mySide, {
          type: 'ship_placed',
          side: mySide,
          cells: msg.cells,
          shipsPlaced: partial.length,
          totalShips: SHIP_SIZES.length,
          activeSeatIndex: room.placeTurn[mySide],
        });
      }
      return;
    }

    if (msg.type === 'fire') {
      if (!room.started || room.gameOver) return;
      if (room.turn !== mySide) return;
      const seatsForMySide = mySide === 'A' ? room.seatsA : room.seatsB;
      if (seatsForMySide === 2 && ws.seatIndex !== room.fireSeat[mySide]) return;
      const { x, y } = msg;
      if (!Number.isInteger(x) || !Number.isInteger(y)) return;
      if (x < 0 || x >= BOARD_SIZE || y < 0 || y >= BOARD_SIZE) return;
      if (room.hits[otherSide(mySide)].has(`${x},${y}`)) return;

      resolveShot(room, mySide, x, y);
      return;
    }
  });

  ws.on('close', () => {
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    if (ws.side && ws.seatIndex !== null) room.seats[ws.side][ws.seatIndex] = null;

    // Keep the room alive so one dropped phone (screen lock, app switch, flaky mobile
    // network) does not wipe out everyone else's game. The freed seat stays open, so the
    // player can rejoin with the same room code. Only drop the room once nobody is left.
    const stillConnected = [...room.seats.A, ...room.seats.B].some(Boolean);
    if (!stillConnected) {
      dropRoom(ws.roomCode);
      return;
    }
    broadcastRoom(room, { type: 'opponent_left' });
  });
});

server.listen(PORT, () => {
  console.log(`Serwer statkow dziala na porcie ${PORT}`);
});
