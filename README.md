# Beach World VR Co-Op — Production WebSocket Signaling Relay Server

Standalone Node.js WebSocket (`ws`) signaling & multiplayer relay server for cross-device **Quest 2**, **Quest 3**, and **Desktop** co-op sessions.

This folder is completely separate from the static frontend so your **Netlify Drop** workflow continues to work unchanged.

---

## Package Overview

- **Location:** `relay-server/`
- **Entry point:** `relay-server/server.js`
- **Dependencies:** `ws` (`^8.18.0`)
- **Runtime:** Node.js `>=18.0.0`
- **Health check:** `GET /health` (and `GET /`, `HEAD /health`) → HTTP `200 OK` JSON
- **Protocol:** `beach-world-coop-v1` — 100% compatible with `src/vr/vrMultiplayer.ts` (`BeachCoopMultiplayer`):
  - Lobby registration & join-code queries: `room_register` → `room_registered`, `room_query` → `room_info`
  - Membership & host controls: `room_join` → `room_joined_ack`, `room_leave`, `room_kick`, `room_shutdown`, `host_migrate`, `room_player_state`
  - Shared-world & map transitions: `room_start`, `room_map_sync`, `room_return_lobby`, `room_snapshot_request`, `world_snapshot`, `env_sync`
  - Heartbeats & liveness: `heartbeat` → `heartbeat_ack` + 25s WebSocket ping/pong keepalive + stale room cleanup
  - WebRTC signaling & game-state relay: `rtc_offer`, `rtc_answer`, `rtc_ice`, `avatar`, `prop_*`, `music_sync`, `jetski_sync`, `volleyball_sync`, `surf_sync`, `npc_sync`, `npc_dialogue`, `instrument_note`, `ping`/`pong`, `presence`, `invite`

---

## Local Development & Smoke Test

```bash
cd relay-server
npm install
npm start
```

Verify the health endpoint:
```bash
curl http://localhost:8080/health
```

---

## Option 1: Deploy to Render (Recommended)

Render provides persistent WebSocket (`wss://`) support with automatic HTTPS/TLS and zero manual certificate setup.

### Method A — Render Blueprint (`render.yaml` included at repo root)
1. Push this project (or just `relay-server/` + `render.yaml`) to a GitHub/GitLab repository.
2. In the [Render Dashboard](https://dashboard.render.com/), click **New → Blueprint**, select your repo, and click **Apply**.
3. Render automatically creates the `beach-world-vr-relay` Node Web Service using `render.yaml`.

### Method B — Render Web Service (Manual)
1. Push the project (or `relay-server/` folder) to GitHub/GitLab.
2. In Render Dashboard, click **New → Web Service** and connect your repo.
3. Configure:
   - **Root Directory:** `relay-server` (leave blank if you pushed only the `relay-server/` folder)
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
4. Click **Create Web Service**.
5. Once live, Render gives you a public URL such as:
   ```
   https://beach-world-vr-relay.onrender.com
   ```
6. Your **WSS URL** is that exact domain with `wss://`:
   ```
   wss://beach-world-vr-relay.onrender.com
   ```

> **Note on Render Free Tier:** Free Render Web Services spin down after 15 minutes of inactivity and take ~30–50 seconds to wake on the first connection. For instant always-on Quest sessions without cold starts, use Render Starter (\$7/mo) or Railway.

---

## Option 2: Deploy to Railway

`relay-server/railway.json` and `relay-server/Procfile` are pre-configured.

1. Push the project (or `relay-server/` folder) to GitHub.
2. In [Railway](https://railway.app/), click **New Project → Deploy from GitHub repo**.
3. Open the service **Settings**:
   - Set **Root Directory** to `relay-server` (if pushing the full project).
   - Railway auto-reads `railway.json` (`npm install`, `npm start`, healthcheck `/health`).
4. Under **Settings → Networking**, click **Generate Domain** to get a public hostname (e.g. `beach-world-vr-relay-production.up.railway.app`).
5. Your **WSS URL** is:
   ```
   wss://beach-world-vr-relay-production.up.railway.app
   ```

---

## Environment Variables

| Variable | Required? | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `PORT` | Injected automatically by Render/Railway | `8080` | TCP port the HTTP + WebSocket server binds to |
| `HOST` | Optional | `0.0.0.0` | Network interface to bind |
| `NODE_ENV` | Optional | `production` | Node runtime mode |
| `ROOM_TTL_MS` | Optional | `7200000` (2h) | Maximum lifetime of a lobby |
| `STALE_ROOM_IDLE_MS` | Optional | `900000` (15m) | Idle timeout before inactive rooms are cleaned up |
| `WS_KEEPALIVE_MS` | Optional | `25000` (25s) | WebSocket ping/pong keepalive interval |

No secrets, API keys, or CORS allowlists are required — WebSocket upgrades and `/health` accept connections from any Netlify Drop origin (`https://*.netlify.app`).

---

## Connect Your Netlify Drop Frontend (Auto-Connect for Both Quest 2 & Quest 3)

Once your relay is deployed and `https://<your-relay-host>/health` returns `{"status":"ok",...}`:

### Recommended for Netlify Drop (No Rebuild Required!)
1. Extract your game ZIP.
2. Open `index.html` in a text editor and find line 8:
   ```html
   <meta name="beach-coop-relay" content="">
   ```
3. Paste your real `wss://` URL into `content`:
   ```html
   <meta name="beach-coop-relay" content="wss://beach-world-vr-relay.onrender.com">
   ```
4. Save `index.html` and drag-and-drop the extracted folder onto **Netlify Drop**.
5. Both **Quest 2** and **Quest 3** will automatically connect to the exact same centralized production relay on page load — no typing URLs in VR!

### Alternative Options
- **Build-time constant:** Set `PRODUCTION_WSS_RELAY_URL = 'wss://your-relay-host'` in `src/vr/vrMultiplayer.ts` and rebuild with `pf-build`.
- **URL query override (no re-upload):** Open `https://your-game.netlify.app/?relay=wss://your-relay-host` on both headsets.
- **In-VR Network Tab:** Open **Multiplayer → NETWORK**, enter `wss://your-relay-host`, and tap **CONNECT wss:// RELAY**.

> Do **not** enter your Netlify HTTPS game URL as the WSS relay — Netlify Drop only hosts static files and cannot terminate WebSockets.

---

## How to Verify Live Server Acknowledgments & Heartbeats

1. **HTTP Health Check:** Visit `https://<your-relay-host>/health` in any browser. You should see:
   ```json
   {"status":"ok","service":"beach-world-vr-relay","protocol":"beach-world-coop-v1","activeRooms":0,"connectedClients":0,"uptimeSec":12}
   ```
2. **In-Game Multiplayer → NETWORK Diagnostics:**
   When you host a lobby on Quest 2 (or Desktop) and join from Quest 3, watch the live diagnostic progression in the **NETWORK** tab:
   - `RELAY CONNECTING` → `RELAY CONNECTED`
   - `LOBBY REGISTERED` (`room_register` sent)
   - `SERVER ACKNOWLEDGED` (`room_registered` / `room_joined_ack` received from server)
   - `HEARTBEAT RECEIVED` (`heartbeat_ack` counter incrementing every ~2s)
   - `GUEST CONNECTED` (remote headset joined with 6-character code)
   - `MULTIPLAYER SESSION ACTIVE` (host started shared world)
3. Refresh `https://<your-relay-host>/health` while the lobby is open — `activeRooms` should show `1` and `connectedClients` should show `2`.
