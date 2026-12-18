import { createHash, timingSafeEqual } from "node:crypto";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 32 * 1024 * 1024; // 32 MiB

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function isAllowedExtensionOrigin(origin) {
  if (!origin) return true; // Non-browser local tests
  return /^(?:chrome-extension|moz-extension|extension):\/\/[a-z0-9_-]+$/i.test(String(origin).trim());
}

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

export function upgradeWebSocket(req, socket) {
  const origin = req.headers.origin;
  if (!isAllowedExtensionOrigin(origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return null;
  }
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade || "").toLowerCase() !== "websocket") {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return null;
  }
  const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  let buf = Buffer.alloc(0);
  let closed = false;
  let fragOpcode = 0;
  let fragChunks = [];
  let fragBytes = 0;
  const messageListeners = [];
  const pongListeners = [];
  const closeListeners = [];

  function emitClose(code, reason) {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) {
      try { fn(code, reason); } catch {}
    }
  }

  function sendRaw(opcode, payload) {
    if (closed || socket.destroyed) return false;
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ""), "utf8");
    try {
      socket.write(encodeFrame(opcode, data));
      return true;
    } catch {
      emitClose(1006, "write error");
      return false;
    }
  }

  function close(code = 1000, reason = "") {
    if (closed) return;
    const reasonBuf = Buffer.from(String(reason || "").slice(0, 120), "utf8");
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    sendRaw(0x8, payload);
    emitClose(code, reason);
    try { socket.end(); } catch {}
  }

  function processFrames() {
    while (!closed && buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) { close(1009, "frame too large"); return; }
        payloadLen = Number(big);
        offset = 10;
      }
      if (payloadLen > MAX_FRAME_BYTES) { close(1009, "frame too large"); return; }

      const maskLen = masked ? 4 : 0;
      const total = offset + maskLen + payloadLen;
      if (buf.length < total) return;

      let payload = buf.subarray(offset + maskLen, total);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      buf = buf.subarray(total);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        sendRaw(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        for (const fn of pongListeners) { try { fn(); } catch {} }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          const text = payload.toString("utf8");
          for (const fn of messageListeners) { try { fn(text); } catch {} }
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
      } else if (opcode === 0x0) {
        if (!fragOpcode) { close(1002, "unexpected continuation"); return; }
        fragBytes += payload.length;
        if (fragBytes > MAX_FRAME_BYTES) { close(1009, "message too large"); return; }
        fragChunks.push(payload);
        if (fin) {
          const text = Buffer.concat(fragChunks).toString("utf8");
          fragOpcode = 0;
          fragChunks = [];
          fragBytes = 0;
          for (const fn of messageListeners) { try { fn(text); } catch {} }
        }
      }
    }
  }

  socket.on("data", (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    processFrames();
  });
  socket.on("error", () => emitClose(1006, "socket error"));
  socket.on("close", () => emitClose(1006, "socket closed"));

  return {
    origin: origin || "",
    get closed() { return closed; },
    send(obj) { return sendRaw(0x1, JSON.stringify(obj)); },
    ping() { return sendRaw(0x9, Buffer.alloc(0)); },
    close,
    onMessage(fn) { messageListeners.push(fn); },
    onPong(fn) { pongListeners.push(fn); },
    onClose(fn) { closeListeners.push(fn); },
  };
}
