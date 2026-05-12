const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

// ─── 게임 풀 ───────────────────────────────────────────────
const GAME_POOL = ['tetris', 'reaction', 'quiz', 'ox', 'snake', 'whackamole', 'simon', '2048'];

// ─── 방 저장소 ─────────────────────────────────────────────
const rooms = {}; // roomId -> roomData

function createRoom(maxPlayers) {
  const roomId = uuidv4().slice(0, 6).toUpperCase();
  rooms[roomId] = {
    id: roomId,
    maxPlayers,
    players: [],       // { id, nickname, gameChoice, ready }
    status: 'waiting', // waiting | selecting | playing | finished
    games: [],         // 확정된 게임 순서
    currentGameIndex: 0,
    currentGame: null,
    scores: {},        // playerId -> score (현재 라운드)
    eliminated: [],    // { id, nickname, game, rank }
    winner: null,
    // 2인방 전용
    roundWins: {},     // playerId -> wins
  };
  return roomId;
}

function pickGames(players, maxPlayers) {
  const choices = players.map(p => p.gameChoice);
  
  if (maxPlayers === 4) {
    // 중복 제거 후 부족한 만큼 랜덤으로 채우기
    const unique = [...new Set(choices)];
    const remaining = GAME_POOL.filter(g => !unique.includes(g));
    shuffle(remaining);
    while (unique.length < 4) {
      unique.push(remaining.pop());
    }
    shuffle(unique);
    return unique.slice(0, 4);
  } else {
    // 2인방
    const [g1, g2] = choices;
    if (g1 !== g2) {
      // 서로 다른 게임: 각자 선택 + 랜덤 결정전
      const remaining = GAME_POOL.filter(g => g !== g1 && g !== g2);
      shuffle(remaining);
      return [g1, g2, remaining[0]];
    } else {
      // 중복: 중복 게임 1개 + 랜덤 2개
      const remaining = GAME_POOL.filter(g => g !== g1);
      shuffle(remaining);
      return [g1, remaining[0], remaining[1]];
    }
  }
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function getRoomPublic(room) {
  return {
    id: room.id,
    maxPlayers: room.maxPlayers,
    playerCount: room.players.length,
    status: room.status,
    players: room.players.map(p => ({
      id: p.id,
      ready: p.ready,
      // 닉네임은 게임 중 익명 처리
      nickname: (room.status === 'waiting' || room.status === 'selecting') ? p.nickname : '???',
    })),
    games: room.games,
    currentGameIndex: room.currentGameIndex,
    currentGame: room.currentGame,
    eliminated: room.eliminated,
    winner: room.winner,
    roundWins: room.roundWins,
  };
}

// ─── REST API ──────────────────────────────────────────────
app.post('/room', (req, res) => {
  const { maxPlayers } = req.body;
  if (![2, 4].includes(maxPlayers)) return res.status(400).json({ error: 'maxPlayers must be 2 or 4' });
  const roomId = createRoom(maxPlayers);
  res.json({ roomId });
});

app.get('/room/:roomId', (req, res) => {
  const room = rooms[req.params.roomId];
  if (!room) return res.status(404).json({ error: 'Room not found' });
  res.json(getRoomPublic(room));
});

// ─── 소켓 이벤트 ───────────────────────────────────────────
io.on('connection', (socket) => {
  console.log('connected:', socket.id);

  // 방 입장
  socket.on('join_room', ({ roomId, nickname }) => {
    const room = rooms[roomId];
    if (!room) return socket.emit('error', { message: '방이 존재하지 않습니다.' });
    if (room.status !== 'waiting') return socket.emit('error', { message: '이미 시작된 방입니다.' });
    if (room.players.length >= room.maxPlayers) return socket.emit('error', { message: '방이 가득 찼습니다.' });
    if (room.players.find(p => p.id === socket.id)) return;

    room.players.push({ id: socket.id, nickname, gameChoice: null, ready: false });
    room.scores[socket.id] = 0;
    if (room.maxPlayers === 2) room.roundWins[socket.id] = 0;

    socket.join(roomId);
    socket.data.roomId = roomId;

    io.to(roomId).emit('room_update', getRoomPublic(room));

    // 인원 충족 시 게임 선택 단계로
    if (room.players.length === room.maxPlayers) {
      room.status = 'selecting';
      io.to(roomId).emit('room_update', getRoomPublic(room));
      io.to(roomId).emit('start_selection');
    }
  });

  // 게임 선택
  socket.on('select_game', ({ roomId, game }) => {
    const room = rooms[roomId];
    if (!room) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;

    player.gameChoice = game;
    player.ready = true;
    io.to(roomId).emit('room_update', getRoomPublic(room));

    // 전원 선택 완료 시 게임 시작
    if (room.players.every(p => p.ready)) {
      room.games = pickGames(room.players, room.maxPlayers);
      room.status = 'playing';
      room.currentGameIndex = 0;
      room.currentGame = room.games[0];
      io.to(roomId).emit('room_update', getRoomPublic(room));
      io.to(roomId).emit('game_start', { game: room.currentGame, index: 0, total: room.games.length });
    }
  });

  // 라운드 점수 제출
  socket.on('submit_score', ({ roomId, score }) => {
    const room = rooms[roomId];
    if (!room) return;
    const activePlayers = room.players.filter(p => !room.eliminated.find(e => e.id === p.id));
    
    room.scores[socket.id] = score;

    // 모든 활성 플레이어가 점수 제출했는지 확인
    const allSubmitted = activePlayers.every(p => room.scores[p.id] !== undefined && room.scores[p.id] !== null);
    if (!allSubmitted) return;

    if (room.maxPlayers === 4) {
      handle4PlayerRoundEnd(room);
    } else {
      handle2PlayerRoundEnd(room);
    }
  });

  // 연결 끊김
  socket.on('disconnect', () => {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms[roomId]) return;
    const room = rooms[roomId];
    room.players = room.players.filter(p => p.id !== socket.id);
    if (room.players.length === 0) {
      delete rooms[roomId];
    } else {
      io.to(roomId).emit('room_update', getRoomPublic(room));
      io.to(roomId).emit('player_left', { message: '상대방이 나갔습니다.' });
    }
  });
});

// ─── 4인방 라운드 종료 ─────────────────────────────────────
function handle4PlayerRoundEnd(room) {
  const activePlayers = room.players.filter(p => !room.eliminated.find(e => e.id === p.id));
  
  // 점수 낮은 순 정렬 (꼴찌 탈락)
  const sorted = [...activePlayers].sort((a, b) => room.scores[a.id] - room.scores[b.id]);
  const loser = sorted[0];

  room.eliminated.push({
    id: loser.id,
    nickname: loser.nickname,
    game: room.currentGame,
    rank: activePlayers.length,
  });

  io.to(room.id).emit('round_end', {
    scores: activePlayers.map(p => ({ id: p.id, nickname: p.nickname, score: room.scores[p.id] })),
    eliminated: { nickname: loser.nickname, game: room.currentGame, rank: room.eliminated.length },
  });

  const remaining = activePlayers.filter(p => p.id !== loser.id);

  if (remaining.length === 1) {
    // 승자 결정
    room.winner = remaining[0].nickname;
    room.status = 'finished';
    io.to(room.id).emit('game_over', { winner: room.winner, eliminated: room.eliminated });
  } else {
    // 다음 라운드
    setTimeout(() => nextRound(room), 5000);
  }
}

// ─── 2인방 라운드 종료 ─────────────────────────────────────
function handle2PlayerRoundEnd(room) {
  const [p1, p2] = room.players;
  const s1 = room.scores[p1.id];
  const s2 = room.scores[p2.id];

  let roundWinner = null;
  if (s1 > s2) roundWinner = p1;
  else if (s2 > s1) roundWinner = p2;
  // 동점이면 승자 없음

  if (roundWinner) {
    room.roundWins[roundWinner.id] = (room.roundWins[roundWinner.id] || 0) + 1;
  }

  io.to(room.id).emit('round_end', {
    scores: room.players.map(p => ({ id: p.id, nickname: p.nickname, score: room.scores[p.id] })),
    roundWins: room.players.map(p => ({ id: p.id, nickname: p.nickname, wins: room.roundWins[p.id] || 0 })),
    roundWinner: roundWinner ? roundWinner.nickname : null,
  });

  // 2선승 확인
  const winner2 = room.players.find(p => (room.roundWins[p.id] || 0) >= 2);
  if (winner2) {
    room.winner = winner2.nickname;
    room.status = 'finished';
    io.to(room.id).emit('game_over', { winner: room.winner, eliminated: room.eliminated });
  } else if (room.currentGameIndex >= room.games.length - 1) {
    // 3판 다 했는데 승자 없으면 (1:1 동점) 판수 많은 쪽
    const [pp1, pp2] = room.players;
    const w = (room.roundWins[pp1.id] || 0) > (room.roundWins[pp2.id] || 0) ? pp1 : pp2;
    room.winner = w.nickname;
    room.status = 'finished';
    io.to(room.id).emit('game_over', { winner: room.winner, eliminated: room.eliminated });
  } else {
    setTimeout(() => nextRound(room), 5000);
  }
}

function nextRound(room) {
  room.currentGameIndex++;
  room.currentGame = room.games[room.currentGameIndex];
  // 점수 초기화
  room.players.forEach(p => { room.scores[p.id] = null; });
  io.to(room.id).emit('room_update', getRoomPublic(room));
  io.to(room.id).emit('game_start', {
    game: room.currentGame,
    index: room.currentGameIndex,
    total: room.games.length,
  });
}

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
