'use strict';

/**
 * Beach World VR Co-Op — Production WebSocket Signaling & Multiplayer Relay Server
 *
 * Compatible with `src/vr/vrMultiplayer.ts` (`BeachCoopMultiplayer`).
 * Handles:
 *  - Secure WSS termination (behind Render / Railway / Fly.io / Caddy / Nginx TLS proxy)
 *  - Authoritative lobby registration & join-code validation (`room_register`, `room_registered`, `room_query`, `room_info`)
 *  - Host & guest tracking (`room_join`, `room_joined_ack`, `room_leave`, `room_shutdown`, `host_migrate`)
 *  - WebRTC SDP/ICE signaling (`rtc_offer`, `rtc_answer`, `rtc_ice`) + reliable WebSocket game-state relay
 *  - Heartbeats & server acknowledgments (`heartbeat`, `heartbeat_ack`)
 *  - Automatic disconnect cleanup, host migration, and stale room expiration
 */

const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS || 2 * 60 * 60 * 1000); // 2 hours
const STALE_ROOM_IDLE_MS = Number(process.env.STALE_ROOM_IDLE_MS || 15 * 60 * 1000); // 15 min without any activity
const WS_KEEPALIVE_MS = Number(process.env.WS_KEEPALIVE_MS || 25000);
const MAX_PAYLOAD_BYTES = 256 * 1024; // 256 KB safety limit

/** @type {Map<string, { roomCode: string; hostId: string; meta: any; clients: Map<WebSocket, string>; createdAt: number; lastActivity: number; expiresAt: number }>} */
const rooms = new Map();

/** @type {Map<WebSocket, { playerId: string | null; roomCode: string | null; isAlive: boolean; lastSeen: number }>} */
const clientMeta = new Map();

/** @type {Map<string, WebSocket>} */
const playerSockets = new Map();

const startedAt = Date.now();

function normalizeRoomCode(code) {
  return String(code ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function safeSend(ws, obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function broadcastToRoom(roomCode, obj, excludeWs = null) {
  const room = rooms.get(roomCode);
  if (!room) return;
  const payload = JSON.stringify(obj);
  for (const sock of room.clients.keys()) {
    if (sock !== excludeWs && sock.readyState === WebSocket.OPEN) {
      try {
        sock.send(payload);
      } catch {
        // ignore broken socket; keepalive/close handler will clean up
      }
    }
  }
}

function sendToPlayerOrRoom(roomCode, toId, obj, excludeWs = null) {
  if (toId) {
    const targetSock = playerSockets.get(toId);
    if (targetSock && targetSock !== excludeWs && targetSock.readyState === WebSocket.OPEN) {
      safeSend(targetSock, obj);
      return;
    }
  }
  if (roomCode) {
    broadcastToRoom(roomCode, obj, excludeWs);
  }
}

function pruneStalePlayerSockets(room, playerId, keepWs) {
  if (!room || !playerId) return;
  for (const [sock, pid] of room.clients.entries()) {
    if (pid === playerId && sock !== keepWs) {
      room.clients.delete(sock);
      const oldMeta = clientMeta.get(sock);
      if (oldMeta && oldMeta.roomCode === room.roomCode) {
        oldMeta.roomCode = null;
      }
    }
  }
}

function removeClientFromRoom(ws, explicitLeave = false) {
  const meta = clientMeta.get(ws);
  if (!meta || !meta.roomCode) return;

  const code = meta.roomCode;
  const playerId = meta.playerId;
  meta.roomCode = null;

  const room = rooms.get(code);
  if (!room) return;

  room.clients.delete(ws);

  if (playerId && Array.isArray(room.meta.players)) {
    room.meta.players = room.meta.players.filter((p) => p.id !== playerId);
  }

  if (room.clients.size === 0) {
    rooms.delete(code);
    return;
  }

  // Notify remaining peers if client disconnected unexpectedly
  if (!explicitLeave && playerId) {
    broadcastToRoom(code, {
      type: 'room_leave',
      roomCode: code,
      playerId,
    });
  }

  // Migrate host if the host disconnected
  if (playerId && room.hostId === playerId) {
    const remainingPlayers = Array.isArray(room.meta.players) ? room.meta.players : [];
    const nextHost = remainingPlayers.sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0))[0];
    if (nextHost) {
      room.hostId = nextHost.id;
      room.meta.hostId = nextHost.id;
      room.meta.hostName = nextHost.name || room.meta.hostName;
      nextHost.isHost = true;
      nextHost.status = 'host';
      broadcastToRoom(code, {
        type: 'host_migrate',
        roomCode: code,
        newHostId: nextHost.id,
      });
    } else {
      rooms.delete(code);
    }
  }
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  if (url === '/' || url === '/health') {
    const body = JSON.stringify({
      status: 'ok',
      service: 'beach-world-vr-relay',
      protocol: 'beach-world-coop-v1',
      activeRooms: rooms.size,
      connectedClients: clientMeta.size,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    });
    res.writeHead(200, {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }

  res.writeHead(404, {
    ...corsHeaders,
    'Content-Type': 'application/json; charset=utf-8',
  });
  res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ error: 'Not found' }));
});

const wss = new WebSocketServer({
  server,
  maxPayload: MAX_PAYLOAD_BYTES,
});

wss.on('connection', (ws) => {
  clientMeta.set(ws, {
    playerId: null,
    roomCode: null,
    isAlive: true,
    lastSeen: Date.now(),
  });

  ws.on('pong', () => {
    const m = clientMeta.get(ws);
    if (m) {
      m.isAlive = true;
      m.lastSeen = Date.now();
    }
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

    const now = Date.now();
    const cm = clientMeta.get(ws);
    if (cm) {
      cm.isAlive = true;
      cm.lastSeen = now;
    }

    // Track playerId -> socket mapping from any message that identifies the sender
    const senderId =
      msg.info?.id ||
      msg.playerId ||
      msg.fromId ||
      msg.requesterId ||
      msg.byId ||
      msg.state?.playerId ||
      null;
    if (senderId && typeof senderId === 'string' && cm) {
      if (cm.playerId && cm.playerId !== senderId) {
        if (playerSockets.get(cm.playerId) === ws) {
          playerSockets.delete(cm.playerId);
        }
      }
      cm.playerId = senderId;
      playerSockets.set(senderId, ws);
    }

    // 1. Presence discovery broadcast
    if (msg.type === 'presence') {
      const payload = JSON.stringify(msg);
      for (const sock of clientMeta.keys()) {
        if (sock !== ws && sock.readyState === WebSocket.OPEN) {
          try {
            sock.send(payload);
          } catch {
            // ignore
          }
        }
      }
      return;
    }

    // 2. Direct player invite
    if (msg.type === 'invite') {
      sendToPlayerOrRoom(null, msg.toId, msg, ws);
      return;
    }

    // 3. Authoritative lobby registration (Host -> Server -> room_registered ACK)
    if (msg.type === 'room_register') {
      const code = normalizeRoomCode(msg.roomCode || msg.room?.roomCode);
      if (code.length < 4 || code.length > 8 || !msg.room) return;

      if (cm && cm.roomCode && cm.roomCode !== code) {
        removeClientFromRoom(ws, true);
      }

      const hostId = msg.room.hostId || cm?.playerId || '';
      if (cm && hostId) {
        cm.playerId = hostId;
        cm.roomCode = code;
        playerSockets.set(hostId, ws);
      }

      const existing = rooms.get(code);
      const roomRecord = {
        roomCode: code,
        hostId,
        meta: {
          ...msg.room,
          roomCode: code,
          lastHeartbeat: now,
          expiresAt: msg.room.expiresAt || now + ROOM_TTL_MS,
          players: Array.isArray(msg.room.players) ? msg.room.players : [],
        },
        clients: existing ? existing.clients : new Map(),
        createdAt: existing ? existing.createdAt : now,
        lastActivity: now,
        expiresAt: msg.room.expiresAt || now + ROOM_TTL_MS,
      };
      pruneStalePlayerSockets(roomRecord, hostId, ws);
      roomRecord.clients.set(ws, hostId);
      rooms.set(code, roomRecord);

      safeSend(ws, {
        type: 'room_registered',
        roomCode: code,
        serverTime: now,
      });
      return;
    }

    // 4. Join-code validation query (Guest -> Server -> room_info)
    if (msg.type === 'room_query') {
      const code = normalizeRoomCode(msg.roomCode);
      const room = rooms.get(code);
      if (!room || now > room.expiresAt || room.clients.size === 0) {
        if (room && (now > room.expiresAt || room.clients.size === 0)) {
          rooms.delete(code);
        }
        return;
      }
      room.lastActivity = now;
      safeSend(ws, {
        type: 'room_info',
        roomCode: code,
        toId: msg.requesterId,
        room: {
          ...room.meta,
          roomCode: code,
          lastHeartbeat: room.lastActivity,
        },
      });
      // Also forward to host so host can respond with freshest live state
      const hostSock = playerSockets.get(room.hostId);
      if (hostSock && hostSock !== ws && hostSock.readyState === WebSocket.OPEN) {
        safeSend(hostSock, msg);
      }
      return;
    }

    // 5. Room info relay (Host -> Guest)
    if (msg.type === 'room_info') {
      sendToPlayerOrRoom(normalizeRoomCode(msg.roomCode), msg.toId, msg, ws);
      return;
    }

    const code = normalizeRoomCode(msg.roomCode);
    if (!code) return;

    // 6. Room join (Host or Guest -> Server -> room_joined_ack + room broadcast)
    if (msg.type === 'room_join' && msg.info?.id) {
      const room = rooms.get(code);
      if (!room || now > room.expiresAt) return;

      const playerId = msg.info.id;
      const players = Array.isArray(room.meta.players) ? room.meta.players : [];
      const alreadyIn = players.some((p) => p.id === playerId);
      const maxPlayers = Number(room.meta.maxPlayers || 4);

      if (!alreadyIn && players.length >= maxPlayers) {
        safeSend(ws, {
          type: 'room_kick',
          roomCode: code,
          targetId: playerId,
          byId: room.hostId,
          reason: `Lobby "${code}" is full (${players.length}/${maxPlayers} players).`,
        });
        return;
      }

      if (cm) {
        if (cm.roomCode && cm.roomCode !== code) {
          removeClientFromRoom(ws, true);
        }
        cm.roomCode = code;
        cm.playerId = playerId;
        playerSockets.set(playerId, ws);
      }

      pruneStalePlayerSockets(room, playerId, ws);
      room.clients.set(ws, playerId);
      room.lastActivity = now;
      room.meta.lastHeartbeat = now;

      const nextPlayers = players.filter((p) => p.id !== playerId);
      nextPlayers.push({ ...msg.info, lastSeen: now });
      room.meta.players = nextPlayers;

      safeSend(ws, {
        type: 'room_joined_ack',
        roomCode: code,
        playerId,
        serverTime: now,
      });

      broadcastToRoom(code, msg, ws);
      return;
    }

    // 7. Heartbeat (Client -> Server -> heartbeat_ack + room broadcast)
    if (msg.type === 'heartbeat') {
      const room = rooms.get(code);
      if (!room) return;
      room.lastActivity = now;
      room.meta.lastHeartbeat = now;
      if (Array.isArray(room.meta.players) && msg.playerId) {
        const p = room.meta.players.find((pl) => pl.id === msg.playerId);
        if (p) p.lastSeen = now;
      }
      safeSend(ws, {
        type: 'heartbeat_ack',
        roomCode: code,
        playerId: msg.playerId || cm?.playerId || '',
        serverTime: now,
      });
      broadcastToRoom(code, msg, ws);
      return;
    }

    // 8. Leave room
    if (msg.type === 'room_leave') {
      broadcastToRoom(code, msg, ws);
      removeClientFromRoom(ws, true);
      return;
    }

    // 9. Controlled room shutdown by host
    if (msg.type === 'room_shutdown') {
      const room = rooms.get(code);
      if (room && (!room.hostId || msg.byId === room.hostId)) {
        broadcastToRoom(code, msg, ws);
        for (const sock of room.clients.keys()) {
          const m = clientMeta.get(sock);
          if (m && m.roomCode === code) m.roomCode = null;
        }
        rooms.delete(code);
      }
      return;
    }

    // 10. Host room state updates (keep authoritative server metadata in sync)
    const room = rooms.get(code);
    if (!room) return;
    room.lastActivity = now;

    if (msg.type === 'room_start' && msg.mapId) {
      if (room.hostId && msg.byId && msg.byId !== room.hostId) return;
      room.meta.mapId = msg.mapId;
      room.meta.sessionStarted = true;
    } else if (msg.type === 'room_return_lobby') {
      if (room.hostId && msg.byId && msg.byId !== room.hostId) return;
      room.meta.sessionStarted = false;
    } else if (msg.type === 'room_map_sync' && msg.mapId) {
      if (room.hostId && msg.byId && msg.byId !== room.hostId) return;
      room.meta.mapId = msg.mapId;
    } else if (msg.type === 'env_sync' && msg.env?.mapId) {
      if (!room.hostId || !msg.byId || msg.byId === room.hostId) {
        room.meta.mapId = msg.env.mapId;
      }
    } else if (msg.type === 'host_migrate' && msg.newHostId) {
      room.hostId = msg.newHostId;
      room.meta.hostId = msg.newHostId;
      if (Array.isArray(room.meta.players)) {
        for (const pl of room.meta.players) {
          pl.isHost = pl.id === msg.newHostId;
          if (pl.isHost) {
            pl.status = 'host';
            room.meta.hostName = pl.name || room.meta.hostName;
          }
        }
      }
    } else if (msg.type === 'room_player_state' && Array.isArray(room.meta.players)) {
      const p = room.meta.players.find((pl) => pl.id === msg.playerId);
      if (p) {
        p.ready = msg.ready;
        p.loading = msg.loading;
        p.characterId = msg.characterId;
        p.voiceMuted = msg.voiceMuted;
        p.lastSeen = now;
      }
    } else if (msg.type === 'room_kick' && msg.targetId) {
      if (room.hostId && msg.byId && msg.byId !== room.hostId) return;
      sendToPlayerOrRoom(code, msg.targetId, msg, ws);
      const targetSock = playerSockets.get(msg.targetId);
      if (targetSock) {
        removeClientFromRoom(targetSock, true);
      }
      return;
    }

    // 11. Directed messages (WebRTC SDP/ICE, world_snapshot, pong) vs room broadcast
    if (typeof msg.toId === 'string' && msg.toId) {
      sendToPlayerOrRoom(code, msg.toId, msg, ws);
    } else {
      broadcastToRoom(code, msg, ws);
    }
  });

  ws.on('close', () => {
    removeClientFromRoom(ws, false);
    const cm = clientMeta.get(ws);
    if (cm?.playerId && playerSockets.get(cm.playerId) === ws) {
      playerSockets.delete(cm.playerId);
    }
    clientMeta.delete(ws);
  });

  ws.on('error', () => {
    // close handler will clean up state
  });
});

// Periodic keepalive ping + stale room expiration sweep
const keepaliveInterval = setInterval(() => {
  const now = Date.now();
  for (const [ws, cm] of clientMeta.entries()) {
    if (!cm.isAlive) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      continue;
    }
    cm.isAlive = false;
    try {
      ws.ping();
    } catch {
      // ignore
    }
  }

  for (const [code, room] of rooms.entries()) {
    if (
      room.clients.size === 0 ||
      now > room.expiresAt ||
      now - room.lastActivity > STALE_ROOM_IDLE_MS
    ) {
      rooms.delete(code);
    }
  }
}, WS_KEEPALIVE_MS);

server.on('close', () => {
  clearInterval(keepaliveInterval);
});

function gracefulShutdown(signal) {
  console.log(`[beach-world-vr-relay] Received ${signal}, shutting down...`);
  clearInterval(keepaliveInterval);
  for (const ws of clientMeta.keys()) {
    try {
      ws.close(1001, 'Server restarting');
    } catch {
      // ignore
    }
  }
  wss.close(() => {
    server.close(() => {
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  console.log(`[beach-world-vr-relay] Listening on http://${HOST}:${PORT} (WS/WSS ready)`);
});
