import {
  FRAME_ACK,
  FRAME_DATA,
  FRAME_HS,
  MAX_FRAME_BYTES,
  RELAY_PROTOCOL_VERSION,
  decodeControl,
  decodeFrame,
  encodeControl,
  equal,
  toB64Url,
  type Session,
  type SessionState,
} from '../protocol/index.ts';
import type { Transport, TransportConn } from './transport.ts';

export type Logger = {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
};

// relaySecrets lists the invite and the paired secret, the one the relay most likely holds first.
export type RelayClientOptions = {
  transport: Transport;
  relayUrl: string;
  pairingId: Uint8Array;
  relaySecrets(): Uint8Array[];
  session: Session;
  persist(state: SessionState): void;
  log: Logger;
  onPacket(plaintext: Uint8Array): void;
  // The tags of frames the bridge acknowledged by their own epoch and seq.
  onAcked?(tags: string[]): void;
  onChange?(): void;
  onSession?(): void;
  onFatal?(code: string, message: string): void;
  reconnect?: { minMs: number; maxMs: number };
  heartbeat?: { everyMs: number; timeoutMs: number };
};

export type RelayClientState = 'stopped' | 'connecting' | 'open' | 'ready';

type Pending = { epoch: Uint8Array; seq: bigint; bytes: Uint8Array; tag?: string };

const MAX_OUTBOX_FRAMES = 256;
const MAX_OUTBOX_BYTES = 64 * 1024 * 1024;
// Received frames only move the replay window, so their state reaches disk this much later, in one write.
const PERSIST_DELAY_MS = 1000;
// A quiet socket is pinged this often, and one that answers nothing in the timeout is dead.
const HEARTBEAT = { everyMs: 25_000, timeoutMs: 10_000 };

// Wizzle side of one pairing: hello, reconnects, handshakes, sealing, and resend until acked.
export class RelayClient {
  private readonly opts: RelayClientOptions;
  private conn: TransportConn | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private beatTimer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private heartbeats = false;
  private attempts = 0;
  private outbox: Pending[] = [];
  private outboxBytes = 0;
  private secretIndex = 0;
  private authRetry = false;
  private pushToken: string | null = null;
  state: RelayClientState = 'stopped';
  peerOnline = false;
  handshaking = false;

  constructor(opts: RelayClientOptions) {
    this.opts = opts;
  }

  get session(): Session {
    return this.opts.session;
  }

  get pending(): number {
    return this.outbox.length;
  }

  start(): void {
    if (this.state !== 'stopped') return;
    this.connect();
  }

  // Tells the relay to forget the pairing, which also cuts off the bridge, then stops.
  revoke(): void {
    if (this.state === 'ready') this.conn?.sendText(encodeControl({ t: 'revoke' }));
    this.stop();
  }

  // Closes the socket and stops reconnecting; session and outbox stay, so start() resumes where it left off.
  stop(): void {
    this.state = 'stopped';
    this.peerOnline = false;
    this.handshaking = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.quiet();
    const conn = this.conn;
    this.conn = null;
    conn?.close();
    if (this.persistTimer !== null) this.persistNow();
    this.opts.onChange?.();
  }

  // The send counter must be on disk before its frame leaves, so a crash never reuses a nonce.
  private persistNow(): void {
    if (this.persistTimer !== null) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    this.opts.persist(this.opts.session.exportState());
  }

  private persistSoon(): void {
    if (this.persistTimer === null) this.persistTimer = setTimeout(() => this.persistNow(), PERSIST_DELAY_MS);
  }

  // The relay keeps the token per pairing; it goes out at once when attached and after every welcome.
  setPushToken(token: string | null): void {
    if (token === this.pushToken) return;
    this.pushToken = token;
    if (this.state === 'ready') this.sendPushToken();
  }

  private sendPushToken(): void {
    if (this.pushToken) this.conn?.sendText(encodeControl({ t: 'push', platform: 'ios', token: this.pushToken }));
  }

  // Skips the rest of a backoff wait, for when the app returns to the foreground.
  wake(): void {
    if (this.state === 'stopped' || !this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.connect();
  }

  // Pings the relay now, for when the network changed under an open socket.
  probe(): void {
    if (this.state !== 'ready' || !this.heartbeats || this.deadline) return;
    this.conn?.sendText(encodeControl({ t: 'ping' }));
    const { timeoutMs } = this.opts.heartbeat ?? HEARTBEAT;
    this.deadline = setTimeout(() => this.lost(), timeoutMs);
  }

  // Seals and queues a packet; the tag comes back through onAcked. Returns false while no epoch exists yet.
  send(plaintext: Uint8Array, tag?: string): boolean {
    const session = this.opts.session;
    if (!session.ready) return false;
    const bytes = session.seal(plaintext);
    if (bytes.length > MAX_FRAME_BYTES) throw new Error('frame exceeds relay limit');
    this.persistNow();
    this.enqueue(bytes, tag);
    return true;
  }

  // Drops a queued frame that is being sent again in a new one.
  forget(tag: string): void {
    this.outbox = this.outbox.filter((pending) => pending.tag !== tag);
    this.outboxBytes = this.outbox.reduce((sum, pending) => sum + pending.bytes.length, 0);
  }

  private enqueue(bytes: Uint8Array, tag?: string): void {
    const frame = decodeFrame(bytes);
    this.outbox.push({ epoch: frame.epoch, seq: frame.seq, bytes, ...(tag !== undefined && { tag }) });
    this.outboxBytes += bytes.length;
    while (this.outbox.length > MAX_OUTBOX_FRAMES || this.outboxBytes > MAX_OUTBOX_BYTES) {
      const dropped = this.outbox.shift();
      if (!dropped) break;
      this.outboxBytes -= dropped.bytes.length;
      this.opts.log.warn('wizzle: outbox full, dropping oldest unacked frame', { seq: dropped.seq.toString() });
    }
    if (this.state === 'ready') this.conn?.sendBinary(bytes);
  }

  private connect(): void {
    this.state = 'connecting';
    this.peerOnline = false;
    this.opts.onChange?.();
    const secrets = this.opts.relaySecrets();
    const secret = secrets[Math.min(this.secretIndex, secrets.length - 1)] as Uint8Array;
    let conn: TransportConn | null = null;
    conn = this.opts.transport.connect(this.opts.relayUrl, {
      onOpen: () => {
        if (this.conn !== conn) return;
        this.state = 'open';
        conn?.sendText(
          encodeControl({
            t: 'hello',
            v: RELAY_PROTOCOL_VERSION,
            pairing: toB64Url(this.opts.pairingId),
            role: 'wizzle',
            secret: toB64Url(secret),
          }),
        );
        this.opts.onChange?.();
      },
      onText: (text) => {
        if (this.conn !== conn) return;
        this.heard();
        this.handleControl(text);
      },
      onBinary: (bytes) => {
        if (this.conn !== conn) return;
        this.heard();
        this.handleFrame(bytes);
      },
      onClose: (code, reason) => {
        if (this.conn !== conn) return;
        this.conn = null;
        this.peerOnline = false;
        this.handshaking = false;
        this.quiet();
        if (this.state === 'stopped') return;
        if (this.authRetry) {
          this.authRetry = false;
          this.connect();
          return;
        }
        this.secretIndex = 0;
        this.opts.log.warn('wizzle: relay connection closed', { code, reason });
        this.scheduleReconnect();
      },
    });
    this.conn = conn;
  }

  // Anything from the relay proves the socket alive, so the next ping waits a full interval again.
  private heard(): void {
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = null;
    if (this.beatTimer) clearTimeout(this.beatTimer);
    this.beatTimer = null;
    if (!this.heartbeats) return;
    const { everyMs } = this.opts.heartbeat ?? HEARTBEAT;
    this.beatTimer = setTimeout(() => {
      this.beatTimer = null;
      this.probe();
    }, everyMs);
  }

  private quiet(): void {
    if (this.beatTimer) clearTimeout(this.beatTimer);
    if (this.deadline) clearTimeout(this.deadline);
    this.beatTimer = null;
    this.deadline = null;
    this.heartbeats = false;
  }

  // The OS can take minutes to report a dead socket, so a missed pong drops it and dials again now.
  private lost(): void {
    const conn = this.conn;
    this.conn = null;
    this.peerOnline = false;
    this.handshaking = false;
    this.quiet();
    conn?.close();
    this.opts.log.warn('wizzle: relay stopped answering, reconnecting');
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const { minMs, maxMs } = this.opts.reconnect ?? { minMs: 1000, maxMs: 5000 };
    const base = Math.min(maxMs, minMs * 2 ** Math.min(this.attempts, 10));
    const delay = Math.round(base * (0.5 + Math.random() * 0.5));
    this.attempts += 1;
    this.state = 'connecting';
    this.opts.onChange?.();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.state !== 'stopped') this.connect();
    }, delay);
  }

  private resendOutbox(): void {
    for (const pending of this.outbox) this.conn?.sendBinary(pending.bytes);
  }

  // A fresh epoch every time both sides are online is the forward secrecy boundary.
  private beginHandshake(): void {
    if (this.handshaking || this.state !== 'ready') return;
    this.handshaking = true;
    this.conn?.sendBinary(this.opts.session.beginHandshake());
  }

  private handleControl(text: string): void {
    let msg;
    try {
      msg = decodeControl(text);
    } catch {
      this.opts.log.warn('wizzle: ignoring malformed relay control message');
      return;
    }
    switch (msg.t) {
      case 'welcome':
        this.state = 'ready';
        this.attempts = 0;
        this.peerOnline = msg.peer;
        this.heartbeats = msg.heartbeat === true;
        this.heard();
        this.opts.log.info('wizzle: relay ready', { peer: msg.peer, buffered: msg.buffered });
        this.sendPushToken();
        this.resendOutbox();
        if (msg.peer) this.beginHandshake();
        this.opts.onChange?.();
        return;
      case 'peer':
        this.peerOnline = msg.online;
        // The bridge drops seqs it already accepted, so resending covers frames lost on its dead socket.
        if (msg.online) {
          this.resendOutbox();
          this.beginHandshake();
        } else this.handshaking = false;
        this.opts.onChange?.();
        return;
      case 'error':
        if (msg.code === 'auth' && this.secretIndex + 1 < this.opts.relaySecrets().length) {
          this.secretIndex += 1;
          this.authRetry = true;
          this.opts.log.info('wizzle: relay refused one pairing secret, trying the other');
          return;
        }
        this.opts.log.error('wizzle: relay error', { code: msg.code, message: msg.message });
        if (msg.code === 'auth' || msg.code === 'revoked') {
          this.stop();
          this.opts.onFatal?.(msg.code, msg.message);
        }
        return;
      default:
        return;
    }
  }

  private handleFrame(bytes: Uint8Array): void {
    let frame;
    try {
      frame = decodeFrame(bytes);
    } catch {
      this.opts.log.warn('wizzle: ignoring malformed frame');
      return;
    }
    const session = this.opts.session;
    if (frame.type === FRAME_HS) {
      let confirm: Uint8Array | null;
      try {
        confirm = session.handleHandshake(frame);
      } catch (err) {
        this.opts.log.warn('wizzle: rejected handshake frame', { err });
        return;
      }
      this.persistNow();
      // The confirm rides the outbox so it is resent until the bridge acknowledges it.
      if (confirm) this.enqueue(confirm);
      this.opts.onChange?.();
      return;
    }
    if (frame.type === FRAME_ACK) {
      // Only the exact frame counts as received; one the ack passes over may never have arrived.
      const tags = this.outbox.filter((p) => p.tag !== undefined && p.seq === frame.seq && equal(p.epoch, frame.epoch)).map((p) => p.tag as string);
      this.trimOutbox(frame.epoch, frame.seq);
      if (tags.length > 0) this.opts.onAcked?.(tags);
      return;
    }
    if (frame.type !== FRAME_DATA) return;
    const result = session.open(frame);
    switch (result.kind) {
      case 'data':
        this.persistSoon();
        this.sendAck();
        this.opts.onPacket(result.plaintext);
        return;
      case 'confirm':
        this.persistNow();
        this.sendAck();
        this.handshaking = false;
        this.opts.log.info('wizzle: session established');
        this.opts.onSession?.();
        this.opts.onChange?.();
        return;
      case 'duplicate':
        this.sendAck();
        return;
      case 'unknownEpoch':
        this.opts.log.warn('wizzle: frame for unknown epoch dropped');
        return;
      case 'badTag':
        this.opts.log.warn('wizzle: frame failed authentication');
        return;
      default:
        return;
    }
  }

  private sendAck(): void {
    const ack = this.opts.session.ack();
    if (ack) this.conn?.sendBinary(ack);
  }

  private trimOutbox(epoch: Uint8Array, seq: bigint): void {
    const kept: Pending[] = [];
    let bytes = 0;
    for (const pending of this.outbox) {
      if (equal(pending.epoch, epoch) && pending.seq <= seq) continue;
      kept.push(pending);
      bytes += pending.bytes.length;
    }
    this.outbox = kept;
    this.outboxBytes = bytes;
  }
}
