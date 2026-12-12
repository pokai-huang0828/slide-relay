// Audience page: send questions and up-vote other people's questions.
(async function () {
  const $ = (id) => document.getElementById(id);
  // A new link opened in this same tab only changes the part after '#': load the page again so it is used.
  window.addEventListener('hashchange', () => location.reload());
  const P = new URLSearchParams(location.hash.slice(1));
  const sid = P.get('s');
  const fail = (t) => { $('status').textContent = t; $('dot').className = 'dot off'; $('send').disabled = true; };
  if (!sid || !P.get('k') || !P.get('v')) return fail('連結不完整，請重新掃描 QR code');
  if (!window.crypto || !crypto.subtle) return fail('這個網頁需要 https 才能加密');
  let key, vkey;
  try { key = await RSCrypto.importKey(P.get('k')); vkey = await RSCrypto.importVerifier(P.get('v')); }
  catch (e) { return fail('連結不完整，請重新掃描 QR code'); }
  const idKey = 'rs-id-a';
  const myId = localStorage.getItem(idKey) || RSCrypto.randomId(9);
  localStorage.setItem(idKey, myId);
  $('nm').value = localStorage.getItem('rs-ask-name') || '';
  const votedKey = 'rs-voted-' + sid;
  let voted;
  try { voted = new Set(JSON.parse(localStorage.getItem(votedKey) || '[]')); } catch (e) { voted = new Set(); }

  let list = [], lastQa = null, lastBeat = null, bye = false, byeGone = false; // newest list / heartbeat; speaker stopped; link replaced
  let online = false, lastHost = 0, hostMark = null, drawnSig = '', touched = 0, helloT = null;
  const skews = []; let skew = 0, lastOutTs = 0;

  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const newer = (m, old) => !old || (m.boot === old.boot ? m.seq > old.seq : m.ts > old.ts);
  const mark = (m) => ({ boot: m.boot, seq: m.seq, ts: m.ts });
  // The speaker's clock: a message that waited somewhere only makes the difference look smaller,
  // so the biggest value of the last minute is the best guess.
  function learnSkew(ts) {
    const now = Date.now();
    skews.push({ at: now, v: ts - now });
    while (skews.length > 1 && (now - skews[0].at > 60000 || skews.length > 60)) skews.shift();
    skew = Math.max(...skews.map((x) => x.v));
  }
  // Only a fresh message counts as "the speaker is there" and teaches us the speaker's clock. A newer message of the
  // same run is fresh even if the speaker's clock was set back; other messages are judged by their time.
  function heard(m) {
    const same = hostMark && m.boot === hostMark.boot;
    const newest = !hostMark || (same ? m.seq > hostMark.seq : m.ts > hostMark.ts);
    if (!newest && m.ts <= hostMark.ts - 30000) return; // an old copy that waited somewhere
    if (newest && same && m.ts < hostMark.ts - 8000) skews.length = 0; // the speaker's clock was set back: learn it again
    learnSkew(m.ts);
    lastHost = Date.now();
    if (newest) hostMark = mark(m);
  }

  const mq = new RSRelay({
    sid, room: 'a',
    onStatus: (s, changed) => { online = s === 'online'; if (online && changed) hello(); draw(); },
    onMessage: async (_t, bytes) => {
      const m = await RSCrypto.openSigned(key, vkey, bytes); // only the speaker's computer can make these
      if (!m || typeof m !== 'object' || typeof m.ts !== 'number' || !isFinite(m.ts) || typeof m.seq !== 'number' || typeof m.boot !== 'string') return;
      if (byeGone) return; // this link was replaced: nothing valid can come for it any more
      if (m.t === 'qa') { // the list and the heartbeat are ordered separately, so one can't hide the other
        if (!Array.isArray(m.list) || !newer(m, lastQa)) return;
        lastQa = mark(m); bye = false; byeGone = false;
        list = m.list.slice(0, 300).filter((q) => q && typeof q.id === 'string')
          .map((q) => ({ id: str(q.id, 20), text: str(q.text, 300), name: str(q.name, 24), votes: num(q.votes), done: !!q.done, ts: num(q.ts) }));
      } else if (m.t === 'beat') {
        if (!newer(m, lastBeat)) return;
        lastBeat = mark(m); bye = false; byeGone = false;
      } else if (m.t === 'bye') { // a list or heartbeat sent before it can't undo it
        if (!m.gone && (!newer(m, lastQa) || !newer(m, lastBeat))) return;
        lastQa = lastBeat = mark(m); bye = true; byeGone = !!m.gone;
      } else return;
      heard(m);
      draw();
    },
  });
  mq.subscribe(RSConfig.topic(sid, 'ha'));
  // Questions and votes are stamped in the speaker's computer time and always increase.
  async function send(obj) {
    let ts = Math.round(Date.now() + skew);
    if (obj.t !== 'hello') { ts = Math.min(Math.max(lastOutTs + 1, ts), ts + 270000); lastOutTs = ts; } // inside its 5-minute window
    return mq.publish(RSConfig.topic(sid, 'a'), await RSCrypto.seal(key, Object.assign({ id: myId, ts }, obj)));
  }
  function hello() {
    const at = Date.now();
    send({ t: 'hello' });
    clearTimeout(helloT);
    helloT = setTimeout(() => { if (lastHost < at) send({ t: 'hello' }); }, 3000);
  }
  function wake() { mq.kick(); if (online) hello(); draw(); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', (e) => { if (e.persisted) wake(); });
  document.addEventListener('touchstart', () => {}, { passive: true }); // iOS: show the pressed look of buttons
  setInterval(draw, 2000);

  function note(t, bad) { $('sent').textContent = t; $('sent').classList.toggle('bad', !!bad); clearTimeout(note.t); note.t = setTimeout(() => { $('sent').textContent = ''; }, 6000); }
  $('send').onclick = async () => {
    const text = $('q').value.trim(); if (!text) return;
    const name = $('nm').value.trim(); localStorage.setItem('rs-ask-name', name);
    if (bye) { note('講者已經停止提問。', true); return; }
    if (!online || !lastHost) { note('還沒連上講者，問題沒有送出。請稍等一下再按一次。', true); return; }
    if (!(await send({ t: 'ask', text, name }))) { note('沒有送出，請再按一次。', true); return; }
    $('q').value = ''; note('已送出。問題出現在下面的清單裡，就代表講者收到了。');
  };
  // while a finger is on the list (or it is scrolling), rows must not move
  ['pointerdown', 'touchstart', 'wheel'].forEach((ev) => $('list').addEventListener(ev, () => { touched = Date.now(); }, { passive: true, capture: true }));
  document.querySelector('.main').addEventListener('scroll', () => { touched = Date.now(); }, { passive: true });

  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function fill(it, q) {
    it.q = q;
    it.className = 'item' + (q.done ? ' done' : '');
    it.querySelector('.name').textContent = q.text;
    it.querySelector('.sub').textContent = (q.name || '匿名') + (q.done ? '・已回答' : '');
    const b = it.querySelector('button'), mine = voted.has(q.id);
    b.className = 'pill' + (mine ? ' go' : ''); b.textContent = '▲ ' + q.votes; b.disabled = mine || q.done;
    b.setAttribute('aria-label', (mine ? '你已經投過了' : '我也想知道') + '（目前 ' + q.votes + ' 票）');
  }
  function make(q) {
    const it = el('div', 'item'); it.dataset.id = q.id;
    const g = el('div', 'grow'); g.append(el('div', 'name'), el('div', 'sub')); it.appendChild(g);
    const b = el('button', 'pill');
    b.onclick = async () => {
      const id = it.q.id;
      if (voted.has(id)) return;
      b.disabled = true; b.className = 'pill go'; // show at once that the tap worked
      if (!(await send({ t: 'vote', q: id }))) { b.disabled = false; b.className = 'pill'; note('沒有送出，請再按一次。', true); return; }
      voted.add(id); localStorage.setItem(votedKey, JSON.stringify([...voted].slice(-500)));
      fill(it, it.q);
    };
    it.appendChild(b); fill(it, q);
    return it;
  }
  function draw() {
    const alive = lastHost && Date.now() - lastHost < 45000;
    $('dot').className = 'dot ' + (online && alive && !bye ? 'on' : online ? '' : 'off');
    $('status').textContent = !online ? '連線中…' : bye ? (byeGone ? '這個提問連結已經換新' : '講者已經停止提問') : !lastHost ? '等待講者…' : alive ? '已連線，可以提問' : '講者目前沒有回應，問題可能送不到';
    const warn = !bye ? '' : byeGone ? '提問連結已經換新，這個不能再用了。請重新掃描投影片上的 QR code。' : '講者已經停止。如果講者重新開始，請重新掃描投影片上的 QR code。';
    $('bannerWarn').textContent = warn; $('bannerWarn').classList.toggle('show', !!warn);
    $('send').disabled = bye;
    const box = $('list');
    if (Date.now() - touched < 3000 && box.querySelector('.item')) {
      // a finger is on the list: update the numbers in place and add new questions at the end, without moving rows
      const byId = new Map(list.map((q) => [q.id, q]));
      for (const it of box.querySelectorAll('.item')) { const q = byId.get(it.dataset.id); if (q) { fill(it, q); byId.delete(q.id); } else it.classList.add('gone'); }
      for (const q of byId.values()) box.appendChild(make(q));
      drawnSig = ''; // sort properly once the finger is gone
      return;
    }
    const sorted = [...list].sort((a, b) => (a.done - b.done) || (b.votes - a.votes) || (a.ts - b.ts));
    const sig = JSON.stringify([sorted, [...voted]]);
    if (sig === drawnSig) return; drawnSig = sig;
    box.textContent = '';
    if (!sorted.length) { box.appendChild(el('div', 'empty-note', '還沒有問題，你可以當第一個。')); return; }
    sorted.forEach((q) => box.appendChild(make(q)));
  }
  draw();
})();
