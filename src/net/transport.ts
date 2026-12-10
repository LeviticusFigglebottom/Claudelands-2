// Co-op wire layer. Two interchangeable transports behind one interface:
//
//  - PeerTransport: real play. WebRTC data channels brokered by the free
//    public PeerJS cloud — no dedicated game server anywhere; once the
//    handshake completes, traffic is browser-to-browser. Star topology:
//    everyone connects to the host, the host relays.
//  - LocalTransport: a BroadcastChannel loopback for same-browser parties
//    (two tabs) and the headless test suite. Identical semantics.
//
// The transport moves opaque JSON and reports peers by ADDRESS (a transport
// detail). Player identity (pid, name, class) lives one layer up in coop.ts.

export interface TransportEvents {
  /** Ready: host is listening / client's pipe to the host is open. */
  onOpen: () => void;
  /** Host only: a new client pipe opened. */
  onPeerConnect: (addr: string) => void;
  onPeerDisconnect: (addr: string) => void;
  onMessage: (addr: string, msg: unknown) => void;
  onError: (err: string) => void;
}

export interface Transport {
  readonly isHost: boolean;
  /** Host → one client. */
  send(addr: string, msg: unknown): void;
  /** Client → host. */
  sendHost(msg: unknown): void;
  close(): void;
}

/** Party codes: five glyphs, no ambiguous characters. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function makePartyCode(): string {
  let code = '';
  for (let i = 0; i < 5; i++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return code;
}

// ---------------------------------------------------------------------------
// LOCAL: BroadcastChannel party line with addressed envelopes.

interface LocalEnvelope {
  to: string;            // uid | 'host' | uid of a client
  from: string;
  body: unknown;
}

export class LocalTransport implements Transport {
  readonly isHost: boolean;
  private chan: BroadcastChannel;
  private uid = 'u' + Math.random().toString(36).slice(2, 10);
  private ev: TransportEvents;
  private known = new Set<string>();
  private closed = false;

  constructor(code: string, isHost: boolean, ev: TransportEvents) {
    this.isHost = isHost;
    this.ev = ev;
    this.chan = new BroadcastChannel('cl2-coop-' + code.toUpperCase());
    this.chan.onmessage = (e) => this.receive(e.data as LocalEnvelope);
    // both roles are "connected" the instant the channel exists — the coop
    // layer's hello/welcome handshake is the real liveness check
    setTimeout(() => { if (!this.closed) ev.onOpen(); }, 0);
  }

  private receive(env: LocalEnvelope): void {
    if (this.closed || env.from === this.uid) return;
    if (this.isHost) {
      if (env.to !== 'host') return;
      if (!this.known.has(env.from)) {
        this.known.add(env.from);
        this.ev.onPeerConnect(env.from);
      }
      if ((env.body as { __bye?: boolean }).__bye) {
        this.known.delete(env.from);
        this.ev.onPeerDisconnect(env.from);
        return;
      }
      this.ev.onMessage(env.from, env.body);
    } else {
      if (env.to !== this.uid) return;
      this.ev.onMessage('host', env.body);
    }
  }

  send(addr: string, msg: unknown): void {
    if (this.closed) return;
    this.chan.postMessage({ to: addr, from: this.uid, body: msg } satisfies LocalEnvelope);
  }

  sendHost(msg: unknown): void {
    if (this.closed) return;
    this.chan.postMessage({ to: 'host', from: this.uid, body: msg } satisfies LocalEnvelope);
  }

  close(): void {
    if (this.closed) return;
    if (!this.isHost) this.sendHost({ __bye: true });
    this.closed = true;
    this.chan.close();
  }
}

// ---------------------------------------------------------------------------
// PEER: WebRTC data channels via the public PeerJS broker. Loaded lazily so
// the netcode never weighs down a solo boot.

type PeerConn = {
  peer: string;
  open: boolean;
  send: (d: unknown) => void;
  close: () => void;
  on: (ev: string, fn: (arg?: unknown) => void) => void;
};
type PeerLike = {
  on: (ev: string, fn: (arg?: unknown) => void) => void;
  connect: (id: string, opts?: Record<string, unknown>) => PeerConn;
  destroy: () => void;
};

function brokerId(code: string): string {
  return 'claudelands2-party-' + code.toUpperCase();
}

export class PeerTransport implements Transport {
  readonly isHost: boolean;
  private peer: PeerLike | null = null;
  private conns = new Map<string, PeerConn>();   // host: addr → conn
  private hostConn: PeerConn | null = null;      // client: the one pipe
  private ev: TransportEvents;
  private closed = false;

  private constructor(isHost: boolean, ev: TransportEvents) {
    this.isHost = isHost;
    this.ev = ev;
  }

  static async create(code: string, isHost: boolean, ev: TransportEvents): Promise<PeerTransport> {
    const t = new PeerTransport(isHost, ev);
    const { Peer } = await import('peerjs');
    const peer = (isHost ? new Peer(brokerId(code)) : new Peer()) as unknown as PeerLike;
    t.peer = peer;
    peer.on('error', (err) => {
      const e = err as { type?: string; message?: string };
      if (t.closed) return;
      if (e.type === 'unavailable-id') ev.onError('That party code is already hosting. Roll a new one.');
      else if (e.type === 'peer-unavailable') ev.onError('No party found on that code. Check it with the host.');
      else ev.onError(`Signal broker trouble (${e.type ?? 'unknown'}) — try LOCAL PARTY or a fresh code.`);
    });
    if (isHost) {
      peer.on('open', () => { if (!t.closed) ev.onOpen(); });
      peer.on('connection', (c) => {
        const conn = c as PeerConn;
        conn.on('open', () => {
          if (t.closed) { conn.close(); return; }
          t.conns.set(conn.peer, conn);
          ev.onPeerConnect(conn.peer);
        });
        conn.on('data', (d) => { if (!t.closed) ev.onMessage(conn.peer, d); });
        conn.on('close', () => {
          if (t.conns.delete(conn.peer) && !t.closed) ev.onPeerDisconnect(conn.peer);
        });
      });
    } else {
      peer.on('open', () => {
        if (t.closed) return;
        const conn = peer.connect(brokerId(code), { reliable: true });
        t.hostConn = conn;
        conn.on('open', () => { if (!t.closed) ev.onOpen(); });
        conn.on('data', (d) => { if (!t.closed) ev.onMessage('host', d); });
        conn.on('close', () => { if (!t.closed) ev.onPeerDisconnect('host'); });
      });
    }
    return t;
  }

  send(addr: string, msg: unknown): void {
    const c = this.conns.get(addr);
    if (c?.open) c.send(msg);
  }

  sendHost(msg: unknown): void {
    if (this.hostConn?.open) this.hostConn.send(msg);
  }

  close(): void {
    this.closed = true;
    for (const c of this.conns.values()) c.close();
    this.hostConn?.close();
    this.peer?.destroy();
  }
}

// ---------------------------------------------------------------------------
// ROOM: the artifact host's live "room" channel. When the game runs as a
// claude.ai artifact, WebRTC and outside sockets are blocked, so the party
// line rides the platform's broadcast room instead. Each party is a named
// room ("cl2-<code>"); every message is a broadcast envelope addressed by the
// platform's unforgeable per-tab `peer` label, so the host/relay semantics
// are identical to LocalTransport.
//
// Platform limits shape the wire: ~40 emits/s per sender and 4 KiB per emit.
// So identical bodies sent to several clients in one tick go out ONCE with a
// list of recipients, and anything over ~3.5 KB is deflated and, if still
// large, split into chunks that the receiver reassembles.

type RoomMsg = { peer: string; sameTab: boolean; data?: unknown };
type RoomPeer = { peer: string; sameTab: boolean; presence: Readonly<Record<string, unknown>> };
type NamedRoom = {
  emit: (topic: string, data?: unknown) => Promise<void>;
  on: (topic: string, fn: (m: RoomMsg) => void, onErr?: (e: { code: string; message: string }) => void) => () => void;
  presence: (patch: Record<string, unknown>) => Promise<void>;
  peers: () => readonly RoomPeer[];
  onPeers: (fn: (c: { peers: readonly RoomPeer[]; left: readonly RoomPeer[] }) => void) => () => void;
  leave: () => Promise<void>;
};
type RoomNs = { join: (name: string) => Promise<NamedRoom> };

// Resolve the capability once, as early as possible (it can take a while).
let roomNsP: Promise<RoomNs | null> | null = null;
export function artifactRoom(): Promise<RoomNs | null> {
  if (!roomNsP) {
    const c = (globalThis as { claude?: { use?: (n: string) => Promise<unknown> } }).claude;
    roomNsP = c?.use ? (c.use('room') as Promise<RoomNs | null>).catch(() => null) : Promise.resolve(null);
  }
  return roomNsP;
}
/** True when running inside an artifact viewer (the room may still be null). */
export function inArtifact(): boolean {
  return !!(globalThis as { claude?: { use?: unknown } }).claude?.use;
}
artifactRoom();

interface RoomEnvelope {
  to: string[] | 'host';
  z?: 1;                          // body is deflated base64
  c?: { id: string; k: number; n: number }; // chunk k of n
  b: string;                      // body (JSON text, or base64 when z)
}

const MAX_EMIT = 3500;            // bytes of envelope text we allow per emit

async function deflate(s: string): Promise<string> {
  const buf = await new Response(new Blob([s]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer();
  let bin = '';
  const a = new Uint8Array(buf);
  for (let i = 0; i < a.length; i += 0x8000) bin += String.fromCharCode(...a.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function inflate(b64: string): Promise<string> {
  const bin = atob(b64);
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return new Response(new Blob([a]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
}

export class RoomTransport implements Transport {
  readonly isHost: boolean;
  private room: NamedRoom | null = null;
  private ev: TransportEvents;
  private closed = false;
  private hostPeer: string | null = null;      // client: the host's peer label
  private known = new Set<string>();          // host: connected client peers
  private offs: (() => void)[] = [];
  // outgoing: body object -> recipients, flushed once per microtask so a
  // sendToAll loop becomes one emit
  private pending = new Map<unknown, Set<string> | 'host'>();
  private flushQueued = false;
  private sendChain: Promise<void> = Promise.resolve();
  private inChain: Promise<void> = Promise.resolve();
  private chunks = new Map<string, { parts: string[]; got: number; z: boolean; t: number }>();
  private seq = 0;

  private constructor(isHost: boolean, ev: TransportEvents) {
    this.isHost = isHost;
    this.ev = ev;
  }

  static async create(code: string, isHost: boolean, ev: TransportEvents): Promise<RoomTransport> {
    const t = new RoomTransport(isHost, ev);
    const ns = await artifactRoom();
    if (!ns) throw new Error('no room');
    let room: NamedRoom;
    try {
      room = await ns.join('cl2-' + code.toLowerCase());
    } catch (e) {
      const c = (e as { code?: string }).code;
      ev.onError(c === 'not_permitted'
        ? 'This viewer can\'t open a party line here. Ask the owner to share the game with you as a Contributor or Editor.'
        : 'Couldn\'t reach the party line. Try again in a moment.');
      return t;
    }
    t.room = room;
    t.offs.push(room.on('net', (m) => t.receive(m), (e) => {
      if (!t.closed) ev.onError(e.code === 'not_permitted' || e.code === 'not_granted'
        ? 'This viewer can\'t send on the party line. Ask the owner to share the game with you as a Contributor or Editor.'
        : 'The party line dropped. Leave and rejoin the party.');
    }));
    t.offs.push(room.onPeers((c) => t.onPeers(c.peers, c.left)));

    // give the room a moment to tell us who is already here
    await new Promise((r) => setTimeout(r, 1500));
    if (t.closed) return t;
    const otherHost = () => room.peers().find((p) => !p.sameTab && p.presence.role === 'host');
    if (isHost) {
      if (otherHost()) { ev.onError('That party code is already hosting. Roll a new one.'); return t; }
      await room.presence({ role: 'host' });
      ev.onOpen();
    } else {
      // wait up to ~8 s for the host's presence to arrive
      for (let i = 0; i < 16 && !t.closed && !otherHost(); i++) await new Promise((r) => setTimeout(r, 500));
      const h = otherHost();
      if (!h) { ev.onError('No party found on that code. Check it with the host.'); return t; }
      t.hostPeer = h.peer;
      await room.presence({ role: 'client' });
      ev.onOpen();
    }
    return t;
  }

  private onPeers(peers: readonly RoomPeer[], left: readonly RoomPeer[]): void {
    if (this.closed) return;
    for (const p of left) {
      if (this.isHost && this.known.delete(p.peer)) this.ev.onPeerDisconnect(p.peer);
      if (!this.isHost && p.peer === this.hostPeer) { this.hostPeer = null; this.ev.onPeerDisconnect('host'); }
    }
    if (!this.isHost && this.hostPeer && !peers.some((p) => p.peer === this.hostPeer)) {
      this.hostPeer = null;
      this.ev.onPeerDisconnect('host');
    }
  }

  private receive(m: RoomMsg): void {
    if (this.closed || m.sameTab) return;
    const env = m.data as RoomEnvelope | undefined;
    if (!env || typeof env.b !== 'string') return;
    if (this.isHost) {
      if (env.to !== 'host') return;
    } else {
      if (m.peer !== this.hostPeer || !Array.isArray(env.to)) return;
      // clients are addressed by their own peer label, learnt from the room
      const me = this.room?.peers().find((p) => p.sameTab)?.peer;
      if (!me || !env.to.includes(me)) return;
    }
    const from = m.peer;
    // reassemble chunks, then decode in arrival order
    let whole: { b: string; z: boolean } | null = null;
    if (env.c) {
      const now = Date.now();
      for (const [k, v] of this.chunks) if (now - v.t > 10000) this.chunks.delete(k);
      const key = from + ':' + env.c.id;
      let slot = this.chunks.get(key);
      if (!slot) { slot = { parts: new Array(env.c.n), got: 0, z: !!env.z, t: now }; this.chunks.set(key, slot); }
      if (slot.parts[env.c.k] === undefined) { slot.parts[env.c.k] = env.b; slot.got++; }
      if (slot.got < env.c.n) return;
      this.chunks.delete(key);
      whole = { b: slot.parts.join(''), z: slot.z };
    } else {
      whole = { b: env.b, z: !!env.z };
    }
    const w = whole;
    this.inChain = this.inChain.then(async () => {
      try {
        const body = JSON.parse(w.z ? await inflate(w.b) : w.b);
        if (this.closed) return;
        if (this.isHost) {
          if (!this.known.has(from)) { this.known.add(from); this.ev.onPeerConnect(from); }
          if ((body as { __bye?: boolean }).__bye) {
            this.known.delete(from);
            this.ev.onPeerDisconnect(from);
            return;
          }
          this.ev.onMessage(from, body);
        } else {
          this.ev.onMessage('host', body);
        }
      } catch { /* a corrupt or partial message is dropped, like a lost packet */ }
    });
  }

  private queue(body: unknown, to: string | 'host'): void {
    if (this.closed || !this.room) return;
    if (to === 'host') this.pending.set(body, 'host');
    else {
      const cur = this.pending.get(body);
      if (cur instanceof Set) cur.add(to); else this.pending.set(body, new Set([to]));
    }
    if (!this.flushQueued) {
      this.flushQueued = true;
      queueMicrotask(() => this.flush());
    }
  }

  private flush(): void {
    this.flushQueued = false;
    const batch = [...this.pending];
    this.pending.clear();
    for (const [body, rcpt] of batch) {
      const to: string[] | 'host' = rcpt === 'host' ? 'host' : [...rcpt];
      let text: string;
      try { text = JSON.stringify(body); } catch { continue; }
      this.sendChain = this.sendChain.then(() => this.emitText(text, to)).catch(() => {});
    }
  }

  private async emitText(text: string, to: string[] | 'host'): Promise<void> {
    const room = this.room;
    if (!room || this.closed) return;
    const overhead = JSON.stringify(to).length + 80;
    let b = text, z = false;
    if (new Blob([b]).size + overhead > MAX_EMIT) { b = await deflate(text); z = true; }
    const room2 = MAX_EMIT - overhead;
    if (b.length + overhead <= MAX_EMIT) {
      void room.emit('net', z ? { to, z: 1, b } : { to, b }).catch(() => {});
      return;
    }
    // still too big: split (base64 is ASCII, so length == bytes)
    const n = Math.ceil(b.length / room2);
    const id = (this.seq++).toString(36);
    for (let k = 0; k < n; k++) {
      void room.emit('net', { to, z: 1, c: { id, k, n }, b: b.slice(k * room2, (k + 1) * room2) }).catch(() => {});
    }
  }

  send(addr: string, msg: unknown): void {
    if (this.known.has(addr)) this.queue(msg, addr);
  }

  sendHost(msg: unknown): void {
    if (this.hostPeer) this.queue(msg, 'host');
  }

  close(): void {
    if (this.closed) return;
    if (!this.isHost && this.hostPeer && this.room) {
      void this.room.emit('net', { to: 'host', b: JSON.stringify({ __bye: true }) }).catch(() => {});
    }
    this.closed = true;
    for (const off of this.offs) off();
    const r = this.room;
    this.room = null;
    if (r) setTimeout(() => { void r.leave().catch(() => {}); }, 300);
  }
}
