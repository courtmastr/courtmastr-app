// Dev-only WebSocket endpoint (ADR-001 4.7 local runner): a minimal RFC 6455 server on the local HTTP listener at
// /ws?token=..., standing in for the API Gateway WebSocket API. `ws` is not an approved dependency (ADR-001 4.2), so
// this implements just enough of the protocol for local development and tests: the opening handshake (section 4.2),
// masked client frames with 7/16/64-bit lengths, continuation frames, text, close, ping and pong (section 5), and
// unmasked server frames. No extensions (permessage-deflate is declined by omission) and no subprotocols.
// Production never runs this file: API Gateway terminates WebSockets and the Lambda routes do the rest.
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { ConnectionRejected, GoneConnection, type PostToConnection, type RealtimeGateway } from '@courtmastr/services-realtime';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** Client messages are small JSON commands (subscribe/unsubscribe/ping). */
const MAX_MESSAGE_BYTES = 64 * 1024;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** Sec-WebSocket-Accept for a client key (RFC 6455 section 4.2.2). */
export const acceptKey = (key: string): string => createHash('sha1').update(`${key}${GUID}`).digest('base64');

/** One unmasked server frame (FIN set). */
export const encodeFrame = (opcode: number, payload: Buffer): Buffer => {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
};

export interface DecodedFrame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly payload: Buffer;
  /** Bytes consumed from the buffer. */
  readonly size: number;
}

export class ProtocolError extends Error {
  constructor(
    readonly closeCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/** Decodes one client frame from `buffer`; null when more bytes are needed. Client frames must be masked (5.1). */
export const decodeFrame = (buffer: Buffer): DecodedFrame | null => {
  if (buffer.length < 2) return null;
  const fin = (buffer[0] & 0x80) !== 0;
  if ((buffer[0] & 0x70) !== 0) throw new ProtocolError(1002, 'reserved bits set');
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  if (!masked) throw new ProtocolError(1002, 'client frames must be masked');
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(MAX_MESSAGE_BYTES)) throw new ProtocolError(1009, 'frame too large');
    length = Number(big);
    offset = 10;
  }
  if (length > MAX_MESSAGE_BYTES) throw new ProtocolError(1009, 'frame too large');
  if (opcode >= 0x8 && (length > 125 || !fin)) throw new ProtocolError(1002, 'invalid control frame');
  if (buffer.length < offset + 4 + length) return null;
  const mask = buffer.subarray(offset, offset + 4);
  const payload = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) payload[i] = buffer[offset + 4 + i] ^ mask[i % 4];
  return { fin, opcode, payload, size: offset + 4 + length };
};

const closePayload = (code: number, reason: string): Buffer => {
  const text = Buffer.from(reason.slice(0, 120), 'utf8');
  const out = Buffer.alloc(2 + text.length);
  out.writeUInt16BE(code, 0);
  text.copy(out, 2);
  return out;
};

interface LocalConnection {
  readonly id: string;
  readonly socket: Duplex;
  closed: boolean;
}

/**
 * Accepts upgrades on /ws, runs $connect / messages / $disconnect through the RealtimeGateway, and is the local
 * PostToConnection the broadcaster posts through.
 */
export class LocalWebSocketServer implements PostToConnection {
  private readonly connections = new Map<string, LocalConnection>();
  private gateway: RealtimeGateway | null = null;

  constructor(private readonly onError: (message: string, details: Record<string, unknown>) => void = () => undefined) {}

  attach(gateway: RealtimeGateway): void {
    this.gateway = gateway;
  }

  get size(): number {
    return this.connections.size;
  }

  async post(connectionId: string, data: string): Promise<void> {
    const connection = this.connections.get(connectionId);
    if (!connection || connection.closed) throw new GoneConnection(connectionId);
    connection.socket.write(encodeFrame(OP_TEXT, Buffer.from(data, 'utf8')));
  }

  async close(connectionId: string, code: number, reason: string): Promise<void> {
    const connection = this.connections.get(connectionId);
    if (connection) this.terminate(connection, code, reason);
  }

  private terminate(connection: LocalConnection, code: number, reason: string): void {
    if (connection.closed) return;
    connection.closed = true;
    this.connections.delete(connection.id);
    try {
      connection.socket.write(encodeFrame(OP_CLOSE, closePayload(code, reason)));
    } finally {
      connection.socket.end();
    }
    void this.gateway?.disconnect(connection.id).catch((err: unknown) => this.onError('ws disconnect failed', { error: (err as Error).message }));
  }

  /** Closes every connection (server shutdown). */
  closeAll(): void {
    for (const connection of [...this.connections.values()]) this.terminate(connection, 1001, 'server shutting down');
  }

  /** The HTTP server's 'upgrade' listener. */
  handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    void this.upgrade(req, socket, head).catch((err: unknown) => {
      this.onError('ws upgrade failed', { error: (err as Error).message });
      socket.destroy();
    });
  };

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const key = req.headers['sec-websocket-key'];
    const refuse = (status: number, text: string): void => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (url.pathname !== '/ws' || !this.gateway) return refuse(404, 'Not Found');
    if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || typeof key !== 'string' || req.headers['sec-websocket-version'] !== '13') return refuse(400, 'Bad Request');
    const id = randomUUID().replace(/-/g, '');
    try {
      await this.gateway.connect(id, url.searchParams.get('token') ?? undefined);
    } catch (err) {
      if (err instanceof ConnectionRejected) return refuse(err.closeCode === 4429 ? 429 : err.closeCode === 4403 ? 403 : 401, err.closeCode === 4429 ? 'Too Many Requests' : 'Unauthorized');
      throw err;
    }
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${acceptKey(key)}`, '', ''].join('\r\n'));
    const connection: LocalConnection = { id, socket, closed: false };
    this.connections.set(id, connection);
    let buffered = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragments: Buffer[] = [];
    let fragmentOpcode = 0;
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      try {
        for (let frame = decodeFrame(buffered); frame; frame = decodeFrame(buffered)) {
          buffered = buffered.subarray(frame.size);
          if (frame.opcode === OP_CLOSE) {
            const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
            this.terminate(connection, code === 1005 || code === 1006 ? 1000 : code, 'closing');
            return;
          }
          if (frame.opcode === OP_PING) {
            socket.write(encodeFrame(OP_PONG, frame.payload));
            continue;
          }
          if (frame.opcode === OP_PONG) continue;
          if (frame.opcode !== OP_CONTINUATION) {
            if (frame.opcode !== OP_TEXT && frame.opcode !== OP_BINARY) throw new ProtocolError(1002, 'unknown opcode');
            fragmentOpcode = frame.opcode;
            fragments = [];
          }
          fragments.push(frame.payload);
          if (fragments.reduce((n, f) => n + f.length, 0) > MAX_MESSAGE_BYTES) throw new ProtocolError(1009, 'message too large');
          if (!frame.fin) continue;
          const message = Buffer.concat(fragments);
          fragments = [];
          if (fragmentOpcode !== OP_TEXT) throw new ProtocolError(1003, 'text messages only');
          void this.gateway?.message(id, message.toString('utf8')).catch((err: unknown) => this.onError('ws message failed', { error: (err as Error).message }));
        }
      } catch (err) {
        this.terminate(connection, err instanceof ProtocolError ? err.closeCode : 1011, (err as Error).message);
      }
    };
    socket.on('data', onData);
    socket.on('close', () => {
      if (!connection.closed) {
        connection.closed = true;
        this.connections.delete(id);
        void this.gateway?.disconnect(id).catch(() => undefined);
      }
    });
    socket.on('error', () => socket.destroy());
    if (buffered.length > 0) onData(Buffer.alloc(0));
  }
}
