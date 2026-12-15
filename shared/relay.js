// Shared settings + RSRelay: talks to our own relay server (relay/ folder, on Cloudflare).
// Each talk has two rooms there: <relay>/r/<session id> (computer + presenters + co-presenters) and
// <relay>/a/<audience id> (computer + audience). If more relays are listed, it uses all of them at once.
(function (root) {
  const RSConfig = {
    // Version of 簡報接力. Raise it (and the manifest's) with every update; the popup and the phone show it.
    version: '0.3.1',
    relays: ['wss://slide-relay.slide-relay-tw.workers.dev'],
    // Topics for one session id (sid). Each role has its own key, so an audience member can't flip slides.
    //   'hp' computer->presenter, 'hc' computer->co-presenters, 'ha' computer->audience
    //   'p' presenter->computer, 'c' co-presenter->computer, 'a' audience->computer
    topic: (sid, part) => `relayslides/v1/${sid}/${part}`,
    // A room's id is made from a secret only the computer has. The computer shows the secret to the relay
    // (?h=...), which checks it against the room id and always lets it in, even when the room is full.
    roomId: async (secret) => {
      const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)));
      return btoa(String.fromCharCode(...d)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 16);
    },
  };
  const KEEP_MS = 6 * 60000, KEEP_MAX = 5000;

  class RSRelay {
    constructor({ sid, room = 'r', key, onMessage, onStatus } = {}) {
      this.onMessage = onMessage || (() => {}); this.onStatus = onStatus || (() => {});
      this.seen = new Map(); this.state = 'connecting';
      this.clients = [];
      this.clients = RSConfig.relays.map((url) => new root.MiniMqtt(`${url}/${room}/${sid}` + (key ? `?h=${key}` : ''), { onMessage: (t, p) => this.got(t, p), onStatus: () => this.status() }));
    }
    // With several relays the same message arrives once per relay: keep the first copy (keyed by its random 12-byte IV).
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
