// Tiny MQTT 3.1.1 client over WebSocket (QoS 0 only). Works in browsers and Node 24+.
// Used as a "message relay": everyone in a session subscribes to the same random topics.
// It notices dead connections (unanswered ping, no CONNACK) and reconnects by itself.
(function (root) {
  const enc = new TextEncoder(), dec = new TextDecoder();
  const MAX_IN = 1100000; // the public brokers refuse bigger packets anyway; ignore anything larger
  const MAX_QUEUE = 1000000; // don't pile up more than ~1 MB of unsent data in the browser

  function str(s) { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; }
  function remLen(n) { const out = []; do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; out.push(d); } while (n > 0); return out; }
  function packet(type, body) {
    const b = body instanceof Uint8Array ? body : Uint8Array.from(body);
    const h = Uint8Array.from([type, ...remLen(b.length)]);
    const p = new Uint8Array(h.length + b.length); p.set(h); p.set(b, h.length); return p;
  }

  class MiniMqtt {
    // url: wss://host:port/path ; onMessage(topic, Uint8Array) ; onStatus('connecting' | 'online' | 'offline')
    constructor(url, { onMessage, onStatus, clientId, keepalive = 60 } = {}) {
      this.url = url; this.onMessage = onMessage || (() => {}); this.onStatus = onStatus || (() => {});
      this.clientId = clientId || 'r' + Math.random().toString(36).slice(2, 12);
      this.keepalive = keepalive;
      this.subs = new Set(); this.pid = 1; this.retry = 0; this.closed = false; this.ready = false;
      this.ws = null; this.buf = new Uint8Array(0); this.skip = 0; this.lastRx = 0; this.pingAt = 0;
      this.connect();
    }
    connect() {
      if (this.closed) return;
      this.drop();
      clearTimeout(this.retryT);
      let ws;
      try { ws = new WebSocket(this.url, ['mqtt']); } catch (e) { this.later(); return; }
      ws.binaryType = 'arraybuffer';
      this.ws = ws; this.buf = new Uint8Array(0); this.skip = 0;
      this.ackT = setTimeout(() => this.fail(), 10000); // no CONNACK within 10 s: try again
      ws.onopen = () => ws.send(packet(0x10, [...str('MQTT'), 4, 0x02, this.keepalive >> 8, this.keepalive & 255, ...str(this.clientId)]));
      ws.onmessage = (ev) => { if (ws !== this.ws) return; this.lastRx = Date.now(); this.feed(new Uint8Array(ev.data)); };
      ws.onclose = () => { if (ws === this.ws) this.fail(); };
      ws.onerror = () => {}; // onclose follows
      this.onStatus('connecting');
    }
    // Forget the current socket without triggering its handlers.
    drop() {
      const ws = this.ws; this.ws = null;
      clearTimeout(this.ackT); clearInterval(this.ping); clearTimeout(this.probeT);
      this.ready = false;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try { if (ws.readyState === 1) ws.send(Uint8Array.from([0xe0, 0])); } catch (e) {}
        try { ws.close(); } catch (e) {}
      }
    }
    fail() { if (this.closed) return; this.drop(); this.onStatus('offline'); this.later(); }
    later() {
      if (this.closed) return;
      clearTimeout(this.retryT);
      const wait = Math.min(10000, 500 * 2 ** this.retry++);
      this.retryT = setTimeout(() => this.connect(), wait);
    }
    // Phone woke up / network came back: reconnect now if down, or check that the connection still answers.
    kick() {
      if (this.closed) return;
      if (!this.ready) { this.retry = 0; this.connect(); return; }
      this.probe(4000);
    }
    probe(wait) {
      if (!this.ready) return;
      const sentAt = Date.now();
      try { this.ws.send(Uint8Array.from([0xc0, 0])); } catch (e) { this.fail(); return; }
      clearTimeout(this.probeT);
      this.probeT = setTimeout(() => { if (this.lastRx < sentAt) this.fail(); }, wait);
    }
    feed(chunk) {
      if (this.skip) { const n = Math.min(this.skip, chunk.length); this.skip -= n; chunk = chunk.subarray(n); if (!chunk.length) return; }
      const all = new Uint8Array(this.buf.length + chunk.length); all.set(this.buf); all.set(chunk, this.buf.length); this.buf = all;
      for (;;) {
        if (this.buf.length < 2) return;
        let len = 0, mul = 1, i = 1, byte;
        do {
          if (i >= this.buf.length) return;
          if (i > 4) { this.fail(); return; } // malformed length
          byte = this.buf[i++]; len += (byte & 127) * mul; mul *= 128;
        } while (byte & 128);
        if (len > MAX_IN + 1000) { // too big for us: throw it away as it arrives, keep the connection
          if (this.buf.length >= i + len) { this.buf = this.buf.slice(i + len); continue; }
          this.skip = i + len - this.buf.length; this.buf = new Uint8Array(0); return;
        }
        if (this.buf.length < i + len) return;
        const first = this.buf[0], body = this.buf.slice(i, i + len);
        this.buf = this.buf.slice(i + len);
        this.handle(first, body);
        if (!this.ws) return;
      }
    }
    handle(first, body) {
      if (this.closed) return;
      const type = first >> 4;
      if (type === 2) { // CONNACK
        clearTimeout(this.ackT);
        if (body[1] !== 0) { this.fail(); return; }
        this.ready = true; this.retry = 0; this.pingAt = 0;
        for (const t of this.subs) this.sendSub(t);
        clearInterval(this.ping);
        this.ping = setInterval(() => {
          // the previous ping was never answered: the connection is dead even if the browser hasn't noticed
          if (this.pingAt && this.lastRx < this.pingAt) { this.fail(); return; }
          this.pingAt = Date.now();
          try { this.ws.send(Uint8Array.from([0xc0, 0])); } catch (e) { this.fail(); }
        }, 20000);
        this.onStatus('online');
      } else if (type === 3) { // PUBLISH
        // We never publish "retained" messages, so one that the server kept from earlier was planted by someone else.
        if (first & 1 || body.length > MAX_IN) return;
        const qos = (first >> 1) & 3;
        const tl = (body[0] << 8) | body[1];
        const topic = dec.decode(body.subarray(2, 2 + tl));
        const start = 2 + tl + (qos > 0 ? 2 : 0);
        if (qos === 1) { const id = body.subarray(2 + tl, 4 + tl); try { this.ws.send(Uint8Array.from([0x40, 2, id[0], id[1]])); } catch (e) {} }
        this.onMessage(topic, body.slice(start));
      }
      // SUBACK (9) and PINGRESP (13) need nothing: any incoming data already counts as "alive".
    }
    sendSub(topic) {
      const id = (this.pid++ & 0xffff) || 1;
      try { this.ws.send(packet(0x82, [id >> 8, id & 255, ...str(topic), 0])); } catch (e) {}
    }
    // Bytes handed to the socket but not sent yet (Infinity while not connected).
    get backlog() { return this.ready && this.ws && this.ws.readyState === 1 ? this.ws.bufferedAmount : Infinity; }
    subscribe(topic) { this.subs.add(topic); if (this.ready) this.sendSub(topic); }
    publish(topic, payload) {
      if (!this.ready || !this.ws || this.ws.readyState !== 1) return false;
      if (this.ws.bufferedAmount > MAX_QUEUE) return false;
      const p = typeof payload === 'string' ? enc.encode(payload) : payload;
      const t = str(topic); const body = new Uint8Array(t.length + p.length); body.set(t); body.set(p, t.length);
      try { this.ws.send(packet(0x30, body)); } catch (e) { return false; }
      return true;
    }
    close() { this.closed = true; clearTimeout(this.retryT); this.drop(); }
  }
  root.MiniMqtt = MiniMqtt;
})(typeof self !== 'undefined' ? self : globalThis);
