// End-to-end encryption helpers. Keys live only in the link's #fragment, never on the relay server.
// The computer also signs everything it sends (ECDSA P-256). Phones only get the public half (the 'v' part
// of the link), so someone holding a co-presenter or audience link can read and write with that link's key
// but cannot make a message that looks like it came from the computer.
(function (root) {
  const enc = new TextEncoder(), dec = new TextDecoder();
  const b64u = {
    from(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
    to(str) { const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4)); return Uint8Array.from(s, (c) => c.charCodeAt(0)); },
  };
  function randomId(n = 12) { return b64u.from(crypto.getRandomValues(new Uint8Array(n))); }
  async function importKey(raw) { return crypto.subtle.importKey('raw', typeof raw === 'string' ? b64u.to(raw) : raw, 'AES-GCM', false, ['encrypt', 'decrypt']); }
  function newKeyRaw() { return randomId(16); } // 128-bit AES key, as base64url text
  async function seal(key, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
    const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12); return out;
  }
  async function open(key, bytes) {
    try { const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12)); return JSON.parse(dec.decode(pt)); }
    catch (e) { return null; } // wrong key or garbage: ignore
  }

  // ---------- signatures ----------
  const CURVE = { name: 'ECDSA', namedCurve: 'P-256' }, SIG = { name: 'ECDSA', hash: 'SHA-256' }, SIG_LEN = 64;
  // P-256 numbers, to turn the short (33-byte, "compressed") public key in the link back into the full point.
  const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
  const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
  const toBig = (u8) => u8.reduce((a, b) => (a << 8n) | BigInt(b), 0n);
  function toBytes(n, len) { const out = new Uint8Array(len); for (let i = len - 1; i >= 0; i--) { out[i] = Number(n & 255n); n >>= 8n; } return out; }
  function modPow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
  function decompress(c) {
    if (c.length !== 33 || (c[0] !== 2 && c[0] !== 3)) throw new Error('bad public key');
    const x = toBig(c.subarray(1));
    if (x >= P) throw new Error('bad public key');
    const rhs = (((x * x % P) * x - 3n * x + B) % P + P) % P; // y^2 = x^3 - 3x + b
    let y = modPow(rhs, (P + 1n) / 4n, P);
    if (y * y % P !== rhs) throw new Error('bad public key');
    if (Number(y & 1n) !== (c[0] & 1)) y = P - y;
    const out = new Uint8Array(65); out[0] = 4; out.set(c.subarray(1), 1); out.set(toBytes(y, 32), 33);
    return out;
  }
  // New key pair: the private half stays in the extension, the 44-character public half goes into the links.
  async function newSigner() {
    const kp = await crypto.subtle.generateKey(CURVE, true, ['sign', 'verify']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)); // 0x04 | x | y
    const pub = new Uint8Array(33); pub[0] = 2 | (raw[64] & 1); pub.set(raw.subarray(1, 33), 1);
    return { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u.from(pub) };
  }
  async function importSigner(jwk) { return crypto.subtle.importKey('jwk', jwk, CURVE, false, ['sign']); }
  async function importVerifier(pub) { return crypto.subtle.importKey('raw', decompress(b64u.to(pub)), CURVE, false, ['verify']); }
  // Computer -> phones: sealed bytes followed by a 64-byte signature over them.
  async function sealSigned(key, signKey, obj) {
    const s = await seal(key, obj);
    const sig = new Uint8Array(await crypto.subtle.sign(SIG, signKey, s));
    const out = new Uint8Array(s.length + sig.length); out.set(s); out.set(sig, s.length); return out;
  }
  async function openSigned(key, verifyKey, bytes) {
    if (bytes.length < 28 + SIG_LEN) return null;
    const body = bytes.subarray(0, bytes.length - SIG_LEN);
    let ok = false;
    try { ok = await crypto.subtle.verify(SIG, verifyKey, bytes.subarray(bytes.length - SIG_LEN), body); } catch (e) {}
    return ok ? open(key, body) : null;
  }

  root.RSCrypto = { b64u, randomId, importKey, newKeyRaw, seal, open, newSigner, importSigner, importVerifier, sealSigned, openSigned };
})(typeof self !== 'undefined' ? self : globalThis);
