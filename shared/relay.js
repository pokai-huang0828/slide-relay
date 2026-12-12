// Shared settings + RSRelay: talks to two public relay servers at once, so one going down doesn't stop the talk.
(function (root) {
  const RSConfig = {
    brokers: ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'],
    // Topics for one session id (sid). Each role has its own key, so an audience member can't flip slides.
    //   'hp' computer->presenter, 'hc' computer->co-presenters, 'ha' computer->audience
    //   'p' presenter->computer, 'c' co-presenter->computer, 'a' audience->computer
    topic: (sid, part) => `relayslides/v1/${sid}/${part}`,
  };
  const KEEP_MS = 6 * 60000, KEEP_MAX = 5000;

  class RSRelay {
    constructor({ onMessage, onStatus } = {}) {
      this.onMessage = onMessage || (() => {}); this.onStatus = onStatus || (() => {});
      this.seen = new Map(); this.state = 'connecting';
      this.clients = [];
      this.clients = RSConfig.brokers.map((url) => new root.MiniMqtt(url, { onMessage: (t, p) => this.got(t, p), onStatus: () => this.status() }));
    }
    // The same message arrives once per server: keep the first copy (keyed by its random 12-byte IV).
    got(topic, payload) {
      if (payload.length < 28) return; // shorter than IV + tag: not ours
      const k = topic + '|' + Array.from(payload.subarray(0, 12)).join('.');
      if (this.seen.has(k)) return;
      const now = Date.now();
      this.seen.set(k, now);
      // Oldest entries come first in a Map: drop from the front until the rest is fresh and small enough.
      for (const [kk, t] of this.seen) {
        if (now - t < KEEP_MS && this.seen.size <= KEEP_MAX) break;
        this.seen.delete(kk);
      }
      this.onMessage(topic, payload);
    }
    status() {
      const s = this.clients.some((c) => c.ready) ? 'online' : 'connecting';
      const changed = s !== this.state; this.state = s;
      this.onStatus(s, changed);
    }
    get online() { return this.state === 'online'; }
    subscribe(topic) { this.clients.forEach((c) => c.subscribe(topic)); }
    publish(topic, payload) { let ok = false; this.clients.forEach((c) => { ok = c.publish(topic, payload) || ok; }); return ok; }
    // Big things (slide pictures) go through one server only: the connected one with the least data waiting.
    publishOne(topic, payload) { const c = this.best(); return !!c && c.publish(topic, payload); }
    best() { let b = null; for (const c of this.clients) if (c.backlog !== Infinity && (!b || c.backlog < b.backlog)) b = c; return b; }
    backlog() { const c = this.best(); return c ? c.backlog : Infinity; }
    kick() { this.clients.forEach((c) => c.kick()); }
    close() { this.clients.forEach((c) => c.close()); }
  }
  root.RSConfig = RSConfig; root.RSRelay = RSRelay;
})(typeof self !== 'undefined' ? self : globalThis);
