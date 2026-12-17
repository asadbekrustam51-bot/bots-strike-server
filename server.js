import express from "express";
import cors from "cors";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { randomBytes } from "node:crypto";

const app = express();
app.use(cors({ origin: process.env.ALLOWED_ORIGIN?.split(",") ?? "*" }));
app.get("/", (_req, res) => res.json({ ok: true, service: "Bots Strike online", version: 1 }));
app.get("/health", (_req, res) => res.status(200).send("ok"));

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: process.env.ALLOWED_ORIGIN?.split(",") ?? "*", methods: ["GET", "POST"] },
  transports: ["websocket", "polling"],
  maxHttpBufferSize: 64 * 1024
});

const rooms = new Map();
const MAX_PLAYERS = 8;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function makeCode() {
  for (let attempt = 0; attempt < 30; attempt++) {
    let code = "";
    const bytes = randomBytes(5);
    for (const b of bytes) code += CODE_CHARS[b % CODE_CHARS.length];
    if (!rooms.has(code)) return code;
  }
  throw new Error("Could not allocate room");
}
function safeName(value) {
  return String(value ?? "Игрок").replace(/[<>]/g, "").trim().slice(0, 18) || "Игрок";
}
function roomInfo(room) {
  return { code: room.code, players: [...room.players.values()].map(p => ({ id: p.id, name: p.name })), maxPlayers: MAX_PLAYERS };
}
function leaveRoom(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.data.roomCode = null;
  if (!room) return;
  room.players.delete(socket.id);
  socket.leave(code);
  if (room.hostId === socket.id) {
    io.to(code).emit("room:closed", { reason: "host_left" });
    for (const id of room.players.keys()) {
      const s = io.sockets.sockets.get(id);
      if (s) s.data.roomCode = null;
    }
    rooms.delete(code);
  } else {
    io.to(code).emit("room:players", roomInfo(room));
    if (room.players.size === 0) rooms.delete(code);
  }
}

io.on("connection", socket => {
  socket.data.roomCode = null;
  socket.data.lastGameMsg = 0;

  socket.on("room:create", ({ name } = {}, ack = () => {}) => {
    leaveRoom(socket);
    const code = makeCode();
    const room = { code, hostId: socket.id, players: new Map() };
    room.players.set(socket.id, { id: socket.id, name: safeName(name) });
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    ack({ ok: true, ...roomInfo(room), isHost: true });
  });

  socket.on("room:join", ({ code, name } = {}, ack = () => {}) => {
    leaveRoom(socket);
    code = String(code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
    const room = rooms.get(code);
    if (!room) return ack({ ok: false, error: "ROOM_NOT_FOUND" });
    if (room.players.size >= MAX_PLAYERS) return ack({ ok: false, error: "ROOM_FULL" });
    room.players.set(socket.id, { id: socket.id, name: safeName(name) });
    socket.join(code);
    socket.data.roomCode = code;
    ack({ ok: true, ...roomInfo(room), isHost: false });
    io.to(code).emit("room:players", roomInfo(room));
    socket.to(code).emit("room:player_joined", { id: socket.id, name: safeName(name) });
  });

  // Game packets retain the existing compact Bots Strike message format.
  // The room host remains simulation authority in this first migration stage.
  socket.on("game:message", packet => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !packet || typeof packet !== "object") return;
    const now = Date.now();
    if (now - socket.data.lastGameMsg < 12) return;
    socket.data.lastGameMsg = now;
    const payload = JSON.stringify(packet);
    if (payload.length > 12000) return;
    socket.to(code).emit("game:message", packet);
  });

  socket.on("room:leave", () => leaveRoom(socket));
  socket.on("disconnect", () => leaveRoom(socket));
});

const port = Number(process.env.PORT || 3000);
httpServer.listen(port, "0.0.0.0", () => {
  console.log(`Bots Strike server listening on ${port}`);
});
