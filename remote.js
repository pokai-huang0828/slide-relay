// Phone / laptop remote. Role 'p' = the main presenter (timer, questions, people), 'c' = a co-presenter.
(async function () {
  const $ = (id) => document.getElementById(id);
  // A new link opened in this same tab only changes the part after '#': load the page again so it is used.
  window.addEventListener('hashchange', () => location.reload());
  const P = new URLSearchParams(location.hash.slice(1));
  const sid = P.get('s'), role = P.get('r') === 'p' ? 'p' : 'c';
  const fail = (t) => { $('status').textContent = t; $('dot').className = 'dot off'; };
  if (!sid || !P.get('k') || !P.get('v')) return fail('連結不完整，請重新掃描 QR code');
  if (!window.crypto || !crypto.subtle) return fail('這個網頁需要 https 才能加密');
  let key, vkey;
  try { key = await RSCrypto.importKey(P.get('k')); vkey = await RSCrypto.importVerifier(P.get('v')); }
  catch (e) { return fail('連結不完整，請重新掃描 QR code'); }

  const idKey = 'rs-id-' + role; // one id per role, so presenter + co-presenter links on one device don't mix
  const myId = localStorage.getItem(idKey) || RSCrypto.randomId(9);
  localStorage.setItem(idKey, myId);
  let myName = role === 'p' ? '主講人' : localStorage.getItem('rs-name') || '';

  // ---------- state ----------
  let st = null, qaMsg = null, bye = false, byeGone = false; // last state / Q&A list; the computer stopped; this link was replaced
  let lastHost = 0, hostMark = null, online = false; // when we last heard from the computer; its newest message (boot, seq, ts)
  let noAnswer = 0, kickAt = 0;                  // when a command of ours went unanswered; when we last checked our connection
  const skews = []; let skew = 0, lastOutTs = 0; // computer clock minus phone clock; our last command time
  let pendingFlip = 0, helloT = null, shownPage, stateAt = 0;
  const pending = new Map();                     // time stamp of a command we sent -> { c, at }
  const imgs = new Map(), imgMark = new Map(), needAt = new Map(); // pageId -> picture / its (boot, seq, ts); when we last asked for a missing one
  const tiny = new Map(); let gridAskAt = 0, gridSig = '';          // small pictures for the page list
  let notesSize = Number(localStorage.getItem('rs-notes-size')) || 20;

  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  // 1 when version a is newer than b, -1 when older, 0 when the same ('' = unknown = oldest)
  const cmpVer = (a, b) => { const x = (a || '0').split('.').map(Number), y = (b || '0').split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1; return 0; };
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  // Only take messages newer than what we have: same computer session -> its counter, otherwise its clock.
  const newer = (m, old) => !old || (m.boot === old.boot ? m.seq > old.seq : m.ts > old.ts);
  function cleanState(m) {
    const s = {
      boot: str(m.boot, 20), seq: m.seq, ts: m.ts, live: !!m.live, n: num(m.n), total: num(m.total),
      page: str(m.page, 200) || null, next: str(m.next, 200) || null, black: !!m.black,
      notes: str(m.notes, 20000), nextNotes: str(m.nextNotes, 20000), notesState: str(m.notesState, 20), locked: !!m.locked,
      paused: Array.isArray(m.paused) ? m.paused.filter((x) => typeof x === 'string') : [],
      ver: str(m.ver, 20), // the computer's version of 簡報接力 (older ones don't send it)
      newHost: Array.isArray(m.pages), // older versions of the extension send no page list (and can't end the show)
      pages: (Array.isArray(m.pages) ? m.pages : []).slice(0, 400).map((x) => (typeof x === 'string' ? x.slice(0, 200) : null)),
      skip: (Array.isArray(m.skip) ? m.skip : []).filter((x) => Number.isInteger(x)).slice(0, 400),
    };
    if (role === 'p') {
      const t = m.timer || {};
      s.timer = { run: !!t.run, acc: num(t.acc), since: num(t.since) };
      s.overlay = !!m.overlay;
      s.people = (Array.isArray(m.people) ? m.people : []).filter((p) => p && typeof p.id === 'string').slice(0, 100)
        .map((p) => ({ id: p.id, name: str(p.name, 24), role: p.role === 'p' ? 'p' : 'c', paused: !!p.paused, online: !!p.online }));
    }
    return s;
  }
  const cleanQ = (q) => ({ id: str(q.id, 20), text: str(q.text, 300), name: str(q.name, 24), votes: num(q.votes), done: !!q.done, ts: num(q.ts) });
  // The computer's clock, learned from its messages. A message that waited somewhere only makes the
  // difference look smaller, so the biggest value of the last minute is the best guess.
  function learnSkew(ts) {
    const now = Date.now();
    skews.push({ at: now, v: ts - now });
    while (skews.length > 1 && (now - skews[0].at > 60000 || skews.length > 60)) skews.shift();
    skew = Math.max(...skews.map((x) => x.v));
  }
  // Only a fresh message counts as "the computer is there" and teaches us its clock. A newer message of the same
  // computer run is fresh even if the computer's clock was set back; other messages are judged by their time.
  function heard(m) {
    const same = hostMark && m.boot === hostMark.boot;
    const newest = !hostMark || (same ? m.seq > hostMark.seq : m.ts > hostMark.ts);
    if (!newest && m.ts <= hostMark.ts - 30000) return; // an old copy that waited somewhere
    if (newest && same && m.ts < hostMark.ts - 8000) resetClock(m.ts); // the computer's clock was set back
    else learnSkew(m.ts);
    lastHost = Date.now();
    if (newest) hostMark = { boot: m.boot, seq: m.seq, ts: m.ts };
  }
  // After a clock jump (ours or the computer's): forget the old guesses and learn its clock again.
  function resetClock(ts) { skews.length = 0; learnSkew(ts); }

  // ---------- relay ----------
  const mq = new RSRelay({
    sid,
    onStatus: (s, changed) => { online = s === 'online'; if (online && changed) hello(); render(); },
    onMessage: async (_topic, bytes) => {
      const m = await RSCrypto.openSigned(key, vkey, bytes); // only the computer can make these
      if (!m || typeof m !== 'object' || typeof m.ts !== 'number' || !isFinite(m.ts) || typeof m.seq !== 'number' || typeof m.boot !== 'string') return;
      if (byeGone) return; // this link was replaced: nothing valid can come for it any more
      if (m.t === 'img') { // a picture may be an old copy, so it doesn't count as "the computer is there"
        if (typeof m.page !== 'string' || typeof m.d !== 'string' || !m.d.startsWith('data:image/jpeg;base64,')) return;
        const mk = (m.small ? 's:' : '') + m.page, box = m.small ? tiny : imgs; // small = for the page list
        if (!newer(m, imgMark.get(mk))) return; // an older copy of a picture we already have
        imgMark.set(mk, { boot: m.boot, seq: m.seq, ts: m.ts });
        while (imgMark.size > 900) imgMark.delete(imgMark.keys().next().value);
        box.set(m.page, m.d);
        while (box.size > (m.small ? 400 : 80)) box.delete(box.keys().next().value);
        render(); return;
      }
      if (m.t === 'state') {
        if (!newer(m, st)) return;
        const restarted = st && st.boot !== m.boot;
        st = cleanState(m); stateAt = Date.now(); bye = false; byeGone = false; pendingFlip = 0;
        if (restarted) hello(); // the computer started again: tell it we're here
      } else if (m.t === 'qa') {
        if (role !== 'p' || !Array.isArray(m.list) || !newer(m, qaMsg)) return;
        qaMsg = { boot: m.boot, seq: m.seq, ts: m.ts, list: m.list.slice(0, 300).filter((q) => q && typeof q.id === 'string').map(cleanQ) };
      } else if (m.t === 'bye') {
        if (st && !newer(m, st) && !m.gone) return;
        st = cleanState(Object.assign({}, st || {}, { boot: m.boot, seq: m.seq, ts: m.ts, live: false }));
        bye = true; byeGone = !!m.gone;
      } else if (m.t === 'ack') {
        if (m.to !== myId || !pending.has(m.cts)) return; // someone else's, too late, or a recorded copy
        onAck(m);
      } else return;
      heard(m);
      render();
    },
  });
  mq.subscribe(RSConfig.topic(sid, role === 'p' ? 'hp' : 'hc'));

  // Commands are stamped in the computer's time and always increase, but never more than 7 s ahead of it (it takes
  // up to 8 s; after a clock jump the last one it took may be ahead of its clock). Other messages don't move the
  // counter (a hello sent before we knew the computer's clock can't block taps).
  async function send(obj) {
    if (role === 'c' && !myName) return 0;
    let ts = Math.round(Date.now() + skew);
    if (obj.t === 'cmd') { ts = Math.min(Math.max(lastOutTs + 1, ts), ts + 7000); lastOutTs = ts; }
    const ok = mq.publish(RSConfig.topic(sid, role), await RSCrypto.seal(key, Object.assign({ id: myId, name: myName, ts }, obj)));
    return ok ? ts : 0;
  }
  // Say hello when we connect; if the computer doesn't answer within 3 s, say it once more.
  function hello() {
    const at = Date.now();
    send({ t: 'hello' });
    clearTimeout(helloT);
    helloT = setTimeout(() => { if (lastHost < at) send({ t: 'hello' }); }, 3000);
  }
  setInterval(() => send({ t: 'hi' }), 15000);
  setInterval(render, 1000);

  function toast(t) { const el = $('toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 3000); }
  async function cmd(c, extra) {
    const ts = await send(Object.assign({ t: 'cmd', c }, extra));
    if (!ts) { toast('沒有送出：手機還沒連上'); return; }
    pending.set(ts, { c, at: Date.now() });
    if (navigator.vibrate) navigator.vibrate(15);
    if (['next', 'prev', 'first', 'last', 'goto'].includes(c)) { pendingFlip = Date.now(); render(); }
  }
  // The computer answers every command. If it says no, tell the person why.
  const WHY = {
    old: '網路太慢，剛才那一下沒有執行，請再按一次', stale: '剛才那一下太晚送到，沒有執行（避免一次翻好幾頁）',
    paused: '主講人暫停了你的翻頁權限', locked: '主講人鎖定了，只有主講人能翻頁', 'not-live': '電腦目前沒有在投影播放',
    unknown: '電腦上的「簡報接力」是舊版：請在擴充功能頁按 🔄，再重新整理 Google 簡報分頁',
  };
  function onAck(m) {
    pending.delete(m.cts);
    if (m.ok) return;
    if (m.why === 'old' && m.cts - m.ts > 8000) resetClock(m.ts); // our guess of its clock was too far ahead
    toast(WHY[m.why] || '電腦沒有執行剛才的指令');
    if (m.why === 'old' || m.why === 'stale') hello(); // get a fresh state (and clock) right away
  }
  setInterval(() => { // no answer within 4 s: say so (the buttons stay usable), and check that our connection still works
    const now = Date.now();
    let lost = false;
    for (const [ts, p] of pending) if (now - p.at >= 4000) { pending.delete(ts); lost = true; }
    if (!lost) return;
    noAnswer = now;
    if (now - kickAt >= 5000) { kickAt = now; mq.kick(); } // let each 4 s check finish
    toast('電腦沒有回應。請確認電腦上的簡報分頁還開著、有網路。'); render();
  }, 500);
  // A picture that hasn't arrived 2.5 s after the slide changed: ask for it again (at most every 5 s).
  setInterval(() => {
    if (!st || !st.live || !online || bye || Date.now() - stateAt < 2500) return;
    const now = Date.now();
    for (const page of [st.page, st.next]) {
      if (!page || imgs.has(page) || now - (needAt.get(page) || 0) < 5000) continue;
      needAt.set(page, now); if (needAt.size > 100) needAt.clear();
      send({ t: 'need', page });
    }
    askGrid(false); // get the small pictures for the page list ahead of time (asks again every 8 s while some are missing)
  }, 1000);

  // ---------- keep the screen on while in use, reconnect quickly after the phone wakes up ----------
  let wakeLock = null, waking = false, lastTouch = Date.now();
  const IDLE_MS = role === 'p' ? 20 * 60000 : 5 * 60000; // untouched this long: let the screen sleep again
  async function keepAwake() {
    if (!('wakeLock' in navigator) || wakeLock || waking || document.visibilityState !== 'visible' || Date.now() - lastTouch > IDLE_MS) return;
    waking = true;
    try { const w = await navigator.wakeLock.request('screen'); wakeLock = w; w.addEventListener('release', () => { if (wakeLock === w) wakeLock = null; }); } catch (e) {}
    waking = false;
  }
  setInterval(() => { if (wakeLock && Date.now() - lastTouch > IDLE_MS) { const w = wakeLock; wakeLock = null; w.release().catch(() => {}); } }, 30000);
  function wake() { keepAwake(); mq.kick(); if (online) hello(); render(); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', (e) => { if (e.persisted) wake(); });
  document.addEventListener('pointerdown', () => { lastTouch = Date.now(); keepAwake(); }, true);
  keepAwake();

  // Android's "back" swipe from the screen edge could close the remote mid-talk: keep one extra history step.
  // (Not on iPhone: there the edge swipe would just eat the slide swipe, and Safari never closes the tab.)
  const android = /Android/i.test(navigator.userAgent);
  let guarded = false;
  function armBack() { if (!android || guarded) return; try { history.pushState({ rs: 1 }, ''); guarded = true; } catch (e) {} }
  window.addEventListener('popstate', (e) => {
    if (e.state && e.state.rs) { guarded = true; return; } // moved forward onto our extra step
    guarded = false;
    const open = document.querySelector('.sheet.show');
    if (open && open.id !== 'nameSheet') { open.classList.remove('show'); return; } // Back closes the open box
    if (android) toast('再按一次「返回」就會離開遙控器');
  });
  document.addEventListener('click', armBack, true);
  // iOS only shows the pressed look of buttons when the page listens to touches.
  document.addEventListener('touchstart', () => {}, { passive: true });

  // ---------- name (co-presenters only) ----------
  if (role === 'c' && !myName) { $('nameSheet').classList.add('show'); $('nameInput').focus(); }
  $('nameOk').onclick = () => {
    const v = $('nameInput').value.trim();
    if (!v) return;
    myName = v.slice(0, 24); localStorage.setItem('rs-name', myName);
    $('nameSheet').classList.remove('show');
    hello();
  };
  $('nameInput').onkeydown = (e) => { if (e.key === 'Enter') $('nameOk').click(); };

  // ---------- buttons ----------
  // next/prev say which slide we were looking at, so a tap that arrives late after a stall can be skipped
  const here = () => ({ at: st && st.page });
  $('nextBtn').onclick = () => cmd('next', here());
  $('prevBtn').onclick = () => cmd('prev', here());
  $('firstBtn').onclick = () => cmd('first');
  $('blackBtn').onclick = () => cmd('black', { v: !(st && st.black) });
  $('startBtn').onclick = () => cmd('start');
  $('endBtn').onclick = () => { if (confirm('停止播放？電腦會離開投影播放畫面。')) cmd('stop'); };
  // Jump: a list of every slide with its picture; tap one to go there.
  const gridOpen = () => $('gotoSheet').classList.contains('show');
  const closeGrid = () => $('gotoSheet').classList.remove('show');
  $('gotoBtn').onclick = () => {
    gridSig = ''; drawGrid();
    $('gotoSheet').classList.add('show');
    const now = $('gotoGrid').querySelector('.now');
    if (now) now.scrollIntoView({ block: 'center' });
    askGrid(true);
  };
  $('gotoCancel').onclick = closeGrid;
  $('gotoSheet').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeGrid(); }); // tap outside the box
  const picOf = (page) => page && (imgs.get(page) || tiny.get(page));
  function askGrid(force) {
    if (!st || !st.live || !online || (!force && Date.now() - gridAskAt < 8000)) return;
    const need = st.pages.filter((p, j) => p && !st.skip.includes(j) && !picOf(p));
    if (!need.length) return;
    gridAskAt = Date.now(); send({ t: 'grid', need });
  }
  function drawGrid() {
    if (!st) return;
    const box = $('gotoGrid'), total = Math.max(st.total, st.pages.length);
    const sig = JSON.stringify([total, st.pages, st.skip]);
    if (sig !== gridSig) {
      gridSig = sig; box.textContent = '';
      for (let j = 0; j < total; j++) {
        const skip = st.skip.includes(j), t = el('button', 'tile');
        t.dataset.n = j + 1; t.dataset.page = st.pages[j] || '';
        t.append(el('div', 'shot'), el('span', '', (j + 1) + (skip ? '・跳過' : '')));
        t.disabled = skip; // a skipped slide isn't shown in the slideshow
        t.onclick = () => { closeGrid(); if (st && j + 1 !== st.n) cmd('goto', { n: j + 1 }); };
        box.appendChild(t);
      }
    }
    for (const t of box.children) { t.classList.toggle('now', Number(t.dataset.n) === st.n); shot(t.firstChild, t.dataset.page, ''); }
    const note = !st.newHost ? '電腦上的「簡報接力」是舊版，所以沒有小圖。請在擴充功能頁按 🔄，再重新整理 Google 簡報分頁。'
      : !st.pages.length ? '小圖還沒準備好（電腦讀完講稿之後才有），還是可以點頁碼跳頁。' : '';
    $('gridNote').textContent = note; $('gridNote').classList.toggle('hidden', !note);
  }
  $('fontUp').onclick = () => setSize(notesSize + 2);
  $('fontDown').onclick = () => setSize(notesSize - 2);
  function setSize(v) { notesSize = Math.max(12, Math.min(44, v)); localStorage.setItem('rs-notes-size', notesSize); document.documentElement.style.setProperty('--notes-size', notesSize + 'px'); }
  setSize(notesSize);

  // swipe left = next, swipe right = previous (one finger only: a two-finger zoom is not a swipe;
  // and not while zoomed in: then a sideways drag moves the view)
  const zoomed = () => !!(window.visualViewport && visualViewport.scale > 1.05);
  if (window.visualViewport) visualViewport.addEventListener('resize', () => document.body.classList.toggle('zoomed', zoomed()));
  let sx = null, sy = null;
  const area = $('tab-slides');
  area.addEventListener('touchstart', (e) => { if (e.touches.length !== 1) { sx = null; return; } sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  area.addEventListener('touchmove', (e) => { if (e.touches.length > 1) sx = null; }, { passive: true });
  area.addEventListener('touchcancel', () => { sx = null; }, { passive: true });
  area.addEventListener('touchend', (e) => {
    if (sx === null || e.touches.length) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
    if (zoomed()) return;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && !$('nextBtn').disabled) { armBack(); cmd(dx < 0 ? 'next' : 'prev', here()); }
  });
  document.addEventListener('keydown', (e) => {
    lastTouch = Date.now(); keepAwake(); // a clicker or keyboard counts as use too
    if (e.repeat || e.target.tagName === 'INPUT' || $('nextBtn').disabled) return; // a held-down key flips once
    if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); cmd('next', here()); }
    if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); cmd('prev', here()); }
  });

  // presenter-only parts
  const seenQa = new Set();
  let qaTouched = 0;
  if (role === 'p') {
    $('tabs').classList.remove('hidden');
    $('timer').classList.remove('hidden');
    document.querySelectorAll('#tabs button').forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
        ['slides', 'qa', 'people'].forEach((t) => $('tab-' + t).classList.toggle('hidden', t !== b.dataset.tab));
        render();
      };
    });
    // timer: tap = start/pause, long press = back to 00:00
    let pressT = null, long = false;
    const tm = $('timer');
    tm.addEventListener('pointerdown', () => { long = false; clearTimeout(pressT); pressT = setTimeout(() => { long = true; cmd('timer', { a: 'reset' }); }, 700); });
    tm.addEventListener('pointercancel', () => { clearTimeout(pressT); long = true; });
    tm.addEventListener('pointerleave', () => clearTimeout(pressT));
    tm.addEventListener('click', () => { clearTimeout(pressT); if (!long) cmd('timer', { a: st && st.timer && st.timer.run ? 'pause' : 'start' }); long = false; });
    tm.addEventListener('contextmenu', (e) => e.preventDefault());
    $('lockBtn').onclick = () => cmd('lock', { v: !(st && st.locked) });
    $('overlayBtn').onclick = () => cmd('overlay', { v: !(st && st.overlay) });
    $('qaClearBtn').onclick = () => { if (qaMsg && qaMsg.list.length && confirm('清除全部問題？觀眾的畫面也會一起清空。')) cmd('qa-clear'); };
    // while a finger is on the question list (or it is scrolling), rows must not move
    ['pointerdown', 'touchstart', 'wheel', 'scroll'].forEach((ev) => $('tab-qa').addEventListener(ev, () => { qaTouched = Date.now(); }, { passive: true, capture: true }));
    setInterval(drawTimer, 250);
  }

  // ---------- drawing ----------
  function shot(el, page, fallback) {
    const src = picOf(page); // the big picture, or the small one until the big one comes
    const img = el.querySelector('img');
    if (src) {
      if (!img) { el.textContent = ''; const i = document.createElement('img'); i.alt = ''; i.src = src; el.appendChild(i); }
      else if (img.src !== src) img.src = src;
    } else if (img || el.textContent !== fallback) el.textContent = fallback;
  }
  const fmt = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0'); };
  function drawTimer() {
    if (!st || !st.timer) return;
    const t = st.timer;
    $('timer').textContent = fmt(t.acc + (t.run ? Date.now() + skew - t.since : 0));
    $('timer').classList.toggle('run', t.run);
  }

  function render() {
    const now = Date.now();
    const hostAlive = !!lastHost && now - lastHost < 30000;
    const quiet = noAnswer > lastHost; // a command went unanswered and nothing came since
    $('dot').className = 'dot ' + (online && hostAlive && !bye && !quiet ? 'on' : online ? '' : 'off');
    $('status').textContent = !online ? '連線中斷，重新連線中…' : bye ? (byeGone ? '這個連結已經換新' : '電腦端已經停止') : !lastHost ? '等待電腦回應…' : !hostAlive ? '收不到電腦的訊息' : quiet ? '電腦沒有回應' : role === 'p' ? '主講人遙控器' : myName + '・共同簡報者';

    const paused = !!(st && role === 'c' && (st.locked || st.paused.includes(myId)));
    let warn = '';
    if (bye && byeGone) warn = role === 'p' ? '主講人連結已經換新，這個不能再用了。請掃描電腦上「簡報接力」的新 QR code。' : '邀請連結已經換新，這個不能再用了。請向主講人要新的邀請連結。';
    else if (bye) warn = role === 'p' ? '電腦上的「簡報接力」已經停止。重新按「開始」之後，請掃描新的 QR code。' : '主講人的電腦已經停止遙控。重新開始之後，這個畫面會自動恢復。';
    else if (online && lastHost && !hostAlive) warn = '收不到電腦的訊息。請確認電腦上的 Google 簡報分頁還開著、電腦有網路。';
    else if (online && !lastHost) warn = '等待電腦回應。請確認電腦上的「簡報接力」已經按「開始」。';
    else if (st && cmpVer(st.ver, RSConfig.version) < 0) warn = `電腦上的「簡報接力」是舊版（${st.ver ? 'v' + st.ver : '0.3.0 或更早'}），有些按鈕不能用。請在電腦的擴充功能頁按 🔄，再重新整理 Google 簡報分頁。`;
    else if (st && !st.live) warn = '目前沒有在投影播放。' + (role === 'p' ? '可以按「開始播放」，或在電腦上按「投影播放」。' : '請等主講人開始播放。');
    $('bannerWarn').textContent = warn; $('bannerWarn').classList.toggle('show', !!warn);
    const bad = paused && !bye ? (st.locked ? '主講人暫時鎖定了，只有主講人能翻頁。' : '主講人暫停了你的翻頁權限。') : '';
    $('bannerBad').textContent = bad; $('bannerBad').classList.toggle('show', !!bad);

    const can = !!(online && hostAlive && !bye && st && st.live && !paused);
    ['nextBtn', 'prevBtn', 'firstBtn', 'gotoBtn', 'blackBtn'].forEach((id) => { $(id).disabled = !can; });
    $('startBtn').classList.toggle('hidden', !(role === 'p' && st && !st.live && !bye));
    $('endBtn').classList.toggle('hidden', !(role === 'p' && st && st.live && !bye));
    $('endBtn').disabled = !can;
    $('startBtn').disabled = !(online && hostAlive && !bye);
    $('blackBtn').textContent = st && st.black ? '恢復畫面' : '黑畫面';
    $('blackBtn').classList.toggle('on', !!(st && st.black));
    $('counter').classList.toggle('pending', !!pendingFlip && now - pendingFlip < 3000);
    if (!st) return;

    $('counter').textContent = (st.n || '–') + ' / ' + (st.total || '–');
    const hostOld = cmpVer(st.ver, RSConfig.version) < 0, phoneOld = cmpVer(st.ver, RSConfig.version) > 0;
    $('verLine').textContent = `版本：電腦 ${st.ver ? 'v' + st.ver : '舊版（0.3.0 或更早）'}・手機 v${RSConfig.version}` + (phoneOld ? '（手機網頁是舊的，請重新整理這一頁）' : '');
    $('verLine').classList.toggle('old', hostOld || phoneOld);
    if (st.page !== shownPage) { shownPage = st.page; $('tab-slides').scrollTop = 0; }
    shot($('shotNow'), st.page, st.live ? '畫面讀取中…' : '還沒有畫面');
    shot($('shotNext'), st.next, st.next ? '讀取中…' : st.live ? '最後一頁' : '—');
    const notes = st.notes.trim();
    $('notes').textContent = notes || (st.notesState === 'loading' || st.notesState === 'refresh' ? '講稿讀取中…' : st.notesState === 'error' ? '講稿讀取失敗（可以在電腦上的「簡報接力」按「講稿」重試）' : st.notesState === 'missing' ? '這一頁是新加的，講稿還讀不到（可以在電腦上的「簡報接力」按「講稿」重試）' : '這一頁沒有講稿');
    $('notes').classList.toggle('empty', !notes);
    const nw = st.notesState === 'refresh' ? '這一頁是剛加上的，講稿更新中…' : st.notesState === 'error' && notes ? '講稿重新讀取失敗，下面可能是舊的版本' : '';
    $('notesWarn').textContent = nw; $('notesWarn').classList.toggle('hidden', !nw);
    const nn = st.nextNotes.trim();
    $('nextNotes').textContent = nn ? '下一頁：' + nn : '';
    $('nextNotes').classList.toggle('hidden', !nn);
    if (gridOpen()) drawGrid();

    if (role === 'p') {
      drawTimer();
      $('lockBtn').textContent = '只有我能翻頁：' + (st.locked ? '開' : '關');
      $('lockBtn').classList.toggle('on', st.locked);
      $('overlayBtn').textContent = st.overlay ? '收起投影片上的提問 QR code' : '在投影片上顯示提問 QR code';
      $('overlayBtn').classList.toggle('on', st.overlay);
      const list = qaMsg ? qaMsg.list : [];
      drawQa(list);
      drawPeople(st.people, st.locked);
      if (!$('tab-qa').classList.contains('hidden')) list.forEach((q) => seenQa.add(q.id));
      const fresh = list.filter((q) => !q.done && !seenQa.has(q.id)).length;
      $('qaBadge').textContent = fresh; $('qaBadge').classList.toggle('hidden', fresh <= 0);
      $('qaClearBtn').disabled = !list.length;
    }
  }

  const drawn = {};
  function changed(name, data) { const sig = JSON.stringify(data); if (drawn[name] === sig) return false; drawn[name] = sig; return true; }
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  const sortQa = (list) => [...list].sort((a, b) => (a.done - b.done) || (b.votes - a.votes) || (a.ts - b.ts));
  function fillQa(it, q) {
    it.q = q;
    it.className = 'item' + (q.done ? ' done' : '');
    it.querySelector('.votes').textContent = '▲ ' + q.votes;
    it.querySelector('.name').textContent = q.text;
    it.querySelector('.sub').textContent = (q.name || '匿名') + (q.done ? '・已回答' : '');
    const b = it.querySelector('.done-btn');
    b.className = 'pill done-btn ' + (q.done ? 'stop' : 'go'); b.textContent = q.done ? '改回未回答' : '標記已回答';
  }
  function makeQa(q) {
    const it = el('div', 'item'); it.dataset.id = q.id;
    it.appendChild(el('div', 'votes'));
    const g = el('div', 'grow'); g.append(el('div', 'name'), el('div', 'sub')); it.appendChild(g);
    const pills = el('div', 'pills'), b = el('button', 'pill done-btn'), d = el('button', 'pill del', '刪除');
    const busy = () => { it.classList.add('busy'); setTimeout(() => it.classList.remove('busy'), 5000); }; // shows the tap worked
    b.onclick = () => { busy(); cmd('qa-done', { q: it.q.id, v: !it.q.done }); };
    d.onclick = () => { if (confirm('刪除這個問題？觀眾那邊也會看不到。')) { busy(); cmd('qa-del', { q: it.q.id }); } };
    pills.append(b, d); it.appendChild(pills);
    fillQa(it, q);
    return it;
  }
  function drawQa(list) {
    const box = $('qaList');
    if (Date.now() - qaTouched < 3000 && box.querySelector('.item')) {
      // a finger is on the list: update the numbers in place and add new questions at the end, without moving rows
      const byId = new Map(list.map((q) => [q.id, q]));
      for (const it of box.querySelectorAll('.item')) { const q = byId.get(it.dataset.id); if (q) { fillQa(it, q); byId.delete(q.id); } else it.classList.add('gone'); }
      for (const q of byId.values()) box.appendChild(makeQa(q));
      drawn.qa = ''; // sort properly once the finger is gone
      return;
    }
    const sorted = sortQa(list);
    if (!changed('qa', sorted)) return;
    box.textContent = '';
    if (!sorted.length) { box.appendChild(el('div', 'empty-note', '還沒有人提問。觀眾掃描提問 QR code 就能發問。')); return; }
    sorted.forEach((q) => box.appendChild(makeQa(q)));
  }
  function drawPeople(list, isLocked) {
    if (!changed('people', [list, isLocked])) return;
    const box = $('peopleList'); box.textContent = '';
    const pres = list.filter((p) => p.role === 'p' && p.online).length;
    box.appendChild(el('div', 'section-note', `主講人裝置：${pres} 台在線（包含這支手機）。` + (pres > 1 ? '如果比你自己的裝置多，請在電腦上按「換新主講人連結」。' : '')));
    const co = list.filter((p) => p.role === 'c');
    if (!co.length) { box.appendChild(el('div', 'empty-note', '還沒有共同簡報者加入。在電腦上的擴充功能裡複製「邀請連結」傳給同事。')); return; }
    co.forEach((p) => {
      const it = el('div', 'item');
      it.appendChild(el('span', 'dot ' + (p.online ? 'on' : 'off')));
      const g = el('div', 'grow'); g.appendChild(el('div', 'name', p.name));
      g.appendChild(el('div', 'sub', isLocked ? '已鎖定（只有你能翻頁）' : p.paused ? '已暫停' : p.online ? '可以翻頁' : '離線'));
      it.appendChild(g);
      const b = el('button', 'pill ' + (p.paused ? 'go' : 'stop'), p.paused ? '恢復' : '暫停');
      b.onclick = () => cmd('pause', { target: p.id, v: !p.paused });
      it.appendChild(b); box.appendChild(it);
    });
  }
  render();
})();
