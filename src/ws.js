'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 1024 * 1024; // 1 MiB

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * 单个 RFC 6455 WebSocket 连接封装（无第三方依赖）。
 * 支持掩码解码、16/64 位长度、分片文本重组、Ping/Pong 心跳与 Close 握手。
 */
class WsConnection extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.closed = false;
    this.alive = true;
    this._buf = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragLen = 0;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._cleanup());
    socket.on('error', () => this._cleanup());

    if (head && head.length) this._onData(head);
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
    } catch {
      this._cleanup();
    }
  }

  sendJson(obj) {
    this.sendText(JSON.stringify(obj));
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(0x9, Buffer.alloc(0)));
    } catch {
      this._cleanup();
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    if (!this.socket.destroyed) {
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.socket.end(encodeFrame(0x8, payload));
      } catch {
        this.socket.destroy();
      }
    }
    this.emit('close');
  }

  _cleanup() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.socket.destroyed) this.socket.destroy();
    } catch {
      /* 忽略 */
    }
    this.emit('close');
  }

  _onData(chunk) {
    if (this.closed || !chunk || !chunk.length) return;
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;

    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (len === 126) {
        if (this._buf.length < off + 2) return;
        len = this._buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (this._buf.length < off + 8) return;
        const big = this._buf.readBigUInt64BE(off);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, 'Message too big');
          return;
        }
        len = Number(big);
        off += 8;
      }

      if (len > MAX_FRAME_BYTES) {
        this.close(1009, 'Message too big');
        return;
      }

      // RFC 6455: 客户端发往服务端的帧必须带掩码
      if (!masked) {
        this.close(1002, 'Protocol error');
        return;
      }

      const need = off + 4 + len;
      if (this._buf.length < need) return;

      const mask = this._buf.subarray(off, off + 4);
      off += 4;
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) {
        payload[i] = this._buf[off + i] ^ mask[i & 3];
      }
      this._buf = this._buf.subarray(need);

      if (!this._handleFrame(fin, opcode, payload)) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    this.alive = true;

    // 控制帧（可穿插在分片之间）
    if (opcode === 0x8) {
      this.close(1000);
      return false;
    }
    if (opcode === 0x9) {
      if (!this.socket.destroyed) {
        try {
          this.socket.write(encodeFrame(0xA, payload));
        } catch {
          this._cleanup();
          return false;
        }
      }
      return true;
    }
    if (opcode === 0xA) {
      return true;
    }

    // 数据帧
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this._fragOpcode = null;
        this._fragChunks = [];
        this._fragLen = 0;
        if (opcode === 0x1) this.emit('message', payload.toString('utf8'));
        return true;
      }
      this._fragOpcode = opcode;
      this._fragChunks = [payload];
      this._fragLen = payload.length;
      return true;
    }

    if (opcode === 0x0 && this._fragOpcode !== null) {
      this._fragLen += payload.length;
      if (this._fragLen > MAX_FRAME_BYTES) {
        this.close(1009, 'Message too big');
        return false;
      }
      this._fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragChunks);
        const op = this._fragOpcode;
        this._fragOpcode = null;
        this._fragChunks = [];
        this._fragLen = 0;
        if (op === 0x1) this.emit('message', full.toString('utf8'));
      }
      return true;
    }

    this.close(1002, 'Unsupported frame');
    return false;
  }
}

/**
 * 校验并完成 HTTP → WebSocket 握手；失败时返回 null 并关闭 socket。
 */
function acceptWebSocket(req, socket, head) {
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const key = req.headers['sec-websocket-key'];
  if (upgrade !== 'websocket' || !key || typeof key !== 'string') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(key.trim() + WS_GUID).digest('base64');
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ];
  socket.setNoDelay(true);
  socket.write(headers.join('\r\n'));
  return new WsConnection(socket, head);
}

module.exports = { acceptWebSocket, WsConnection };
