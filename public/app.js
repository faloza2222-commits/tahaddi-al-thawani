'use strict';
{
  // ============ أدوات صغيرة ============
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };
  const fmt = (x) => (Math.round(x * 100) / 100).toFixed(2);
  const fmtT = (t) => (Number.isInteger(t) ? String(t) : String(t));
  // تخزين التاب أولًا (يرجّع نفس التاب بعد إعادة التحميل)، والتخزين العام احتياطي لو الصفحة اتقفلت
  const store = {
    get(k) {
      try { const s = sessionStorage.getItem(k); if (s !== null) return JSON.parse(s); } catch {}
      try { return JSON.parse(localStorage.getItem(k)); } catch { return null; }
    },
    set(k, v) {
      const j = JSON.stringify(v);
      try { sessionStorage.setItem(k, j); } catch {}
      try { localStorage.setItem(k, j); } catch {}
    },
    del(k) {
      try { sessionStorage.removeItem(k); } catch {}
      try { localStorage.removeItem(k); } catch {}
    },
  };
  const K_HOST = 'ts.host', K_PLAYER = 'ts.player', K_PEND = 'ts.pend', K_NAME = 'ts.name';

  let toastT;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(toastT);
    toastT = setTimeout(() => t.classList.remove('on'), 2600);
  }

  function show(view) {
    for (const v of ['v-home', 'v-host', 'v-player', 'v-msg']) $(v).hidden = v !== 'v-' + view;
    mode = view;
    window.scrollTo(0, 0);
    if (view === 'host' || view === 'player') keepAwake(); else releaseAwake();
  }

  function message(title, text) {
    $('m-title').textContent = title;
    $('m-text').textContent = text;
    show('msg');
  }

  // زر بيطلب تأكيد بضغطة تانية بدل confirm()
  function confirmBtn(btn, fn) {
    const label = btn.textContent;
    let armed = false, t;
    btn.addEventListener('click', () => {
      if (!armed) {
        armed = true;
        btn.textContent = 'متأكد؟ دوس تاني';
        t = setTimeout(() => { armed = false; btn.textContent = label; }, 3000);
        return;
      }
      clearTimeout(t);
      armed = false;
      btn.textContent = label;
      fn();
    });
  }

  // ============ الصوت والاهتزاز ============
  let actx = null;
  function unlockAudio() {
    if (actx) { if (actx.state === 'suspended') actx.resume().catch(() => {}); return; }
    try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch { actx = null; }
  }
  addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
  function beep(freq, dur = 0.12, vol = 0.18) {
    if (!actx) return;
    try {
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      const t = actx.currentTime;
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      o.connect(g).connect(actx.destination);
      o.start(t);
      o.stop(t + dur + 0.02);
    } catch {}
  }
  const buzzVibrate = () => { try { navigator.vibrate && navigator.vibrate(35); } catch {} };

  // منع قفل الشاشة أثناء اللعب
  let wake = null;
  async function keepAwake() {
    try { if ('wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } } catch {}
  }
  function releaseAwake() { try { wake && wake.release(); } catch {} wake = null; }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (mode === 'host' || mode === 'player') keepAwake();
      if (ws && ws.readyState === 1) syncBurst(); else connect();
    }
  });

  // ============ الاتصال والمزامنة ============
  let ws = null, retry = 0, retryT = null, netT = null;
  let mode = 'home';
  let S = null;              // آخر حالة من السيرفر
  let me = null;             // {id, name, token, code} للاعب
  let resuming = false;      // بنرجّع جلسة قديمة تلقائيًا
  let queued = null;         // رسالة مستنية الاتصال
  let offset = 0, samples = [];

  function wsUrl() { return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws'; }

  function connect() {
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    clearTimeout(retryT);
    try { ws = new WebSocket(wsUrl()); } catch { return scheduleRetry(); }
    ws.onopen = () => {
      retry = 0;
      clearTimeout(netT);
      $('net').hidden = true;
      syncBurst();
      resume();
      if (queued) { const q = queued; queued = null; send(q); }
    };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      onMsg(m);
    };
    ws.onclose = () => {
      if (mode === 'host' || mode === 'player') {
        clearTimeout(netT);
        netT = setTimeout(() => { $('net').hidden = false; }, 1200);
      }
      scheduleRetry();
    };
    ws.onerror = () => {};
  }
  function scheduleRetry() {
    clearTimeout(retryT);
    const d = Math.min(5000, 400 * 2 ** retry++);
    retryT = setTimeout(connect, d);
  }
  addEventListener('online', () => { retry = 0; connect(); });

  function send(m) {
    if (ws && ws.readyState === 1) { ws.send(JSON.stringify(m)); return true; }
    return false;
  }
  function sendOrQueue(m) {
    if (!send(m)) { queued = m; connect(); }
  }

  // مزامنة الساعة: نختار العينة صاحبة أقل زمن ذهاب وعودة
  function syncBurst() {
    for (let i = 0; i < 6; i++) setTimeout(() => send({ t: 'ping', c: Date.now() }), i * 120);
  }
  setInterval(() => send({ t: 'ping', c: Date.now() }), 15000);
  function onPong(m) {
    const now = Date.now();
    const rtt = now - m.c;
    if (rtt < 0 || rtt > 10000) return;
    samples.push({ rtt, off: m.s - (m.c + rtt / 2), at: now });
    samples = samples.filter((s) => now - s.at < 120000).slice(-12);
    const best = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    offset = best.off;
  }

  // الجلسة الحالية للتاب ده في الذاكرة، والتخزين بس للرجوع بعد قفل الصفحة
  let sess = { host: null, player: null };
  function resume() {
    const h = sess.host || (mode === 'home' ? store.get(K_HOST) : null);
    const p = sess.player || (mode === 'home' ? store.get(K_PLAYER) : null);
    if (mode === 'host' && h) return send({ t: 'host_resume', code: h.code, hostToken: h.hostToken });
    if (mode === 'player' && p) return send({ t: 'join', code: p.code, token: p.token });
    if (mode === 'home' && resuming) {
      if (h) return send({ t: 'host_resume', code: h.code, hostToken: h.hostToken });
      if (p) return send({ t: 'join', code: p.code, token: p.token });
    }
  }

  // ============ استقبال الرسائل ============
  function onMsg(m) {
    switch (m.t) {
      case 'pong': return onPong(m);
      case 'hosting':
        resuming = false;
        sess = { host: { code: m.code, hostToken: m.hostToken }, player: null };
        store.set(K_HOST, sess.host);
        store.del(K_PLAYER);
        if (mode !== 'host') { show('host'); initHostTarget = true; }
        return;
      case 'joined':
        resuming = false;
        me = { id: m.id, name: m.name, token: m.token, code: m.code };
        sess = { host: null, player: { code: m.code, token: m.token, name: m.name } };
        store.set(K_PLAYER, sess.player);
        store.set(K_NAME, m.name);
        store.del(K_HOST);
        $('join-err').textContent = '';
        setJoinBusy(false);
        if (mode !== 'player') show('player');
        flushPending();
        return;
      case 'state':
        S = m;
        onState();
        return;
      case 'buzz_ok': {
        const pd = store.get(K_PEND);
        if (pd && pd.round === m.round) store.del(K_PEND);
        return;
      }
      case 'error': return onError(m);
      case 'kicked':
        store.del(K_PLAYER); store.del(K_PEND); S = null; sess = { host: null, player: null };
        return message('اتطلعت من الروم', 'الحكم شالك من الروم دي.');
      case 'closed':
        store.del(K_PLAYER); store.del(K_HOST); store.del(K_PEND); S = null; sess = { host: null, player: null };
        return message('الروم اتقفلت', 'الحكم قفل الروم. شكرًا إنك لعبت!');
      case 'left':
        store.del(K_PLAYER); store.del(K_PEND); S = null; sess = { host: null, player: null };
        return show('home');
    }
  }

  function onError(m) {
    if (resuming || (m.code === 'no_room' && (mode === 'host' || mode === 'player'))) {
      // الجلسة القديمة مبقتش موجودة
      resuming = false;
      const wasHost = mode === 'host';
      store.del(K_HOST); store.del(K_PLAYER); store.del(K_PEND);
      S = null; sess = { host: null, player: null };
      show('home');
      $('join-err').textContent = m.msg || '';
      if (wasHost) toast('الروم القديمة انتهت');
      return;
    }
    if (mode === 'home') { $('join-err').textContent = m.msg; setJoinBusy(false); return; }
    if (mode === 'host') { $('h-err').textContent = m.msg; setTimeout(() => { $('h-err').textContent = ''; }, 4000); return; }
    toast(m.msg);
  }

  // ============ الرئيسية ============
  const params = new URLSearchParams(location.search);
  const urlCode = (params.get('code') || '').replace(/\D/g, '').slice(0, 6);
  $('in-name').value = store.get(K_NAME) || '';
  if (urlCode) $('in-code').value = urlCode;

  $('in-code').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });

  function setJoinBusy(b) {
    const btn = $('f-join').querySelector('button[type=submit]');
    btn.disabled = b;
    btn.textContent = b ? 'بندخلك…' : 'ادخل الروم';
  }

  $('f-join').addEventListener('submit', (e) => {
    e.preventDefault();
    unlockAudio();
    const name = $('in-name').value.replace(/\s+/g, ' ').trim();
    const code = $('in-code').value.trim();
    const err = $('join-err');
    if (!name) { err.textContent = 'اكتب اسمك الأول'; return $('in-name').focus(); }
    if (!/^\d{6}$/.test(code)) { err.textContent = 'كود الروم لازم يكون 6 أرقام'; return $('in-code').focus(); }
    err.textContent = '';
    store.set(K_NAME, name);
    // لو نفس الروم والجلسة محفوظة، نرجع بنفس الهوية والنقاط
    const old = store.get(K_PLAYER);
    const tokenForRoom = old && old.code === code && old.name === name ? old.token : undefined;
    setJoinBusy(true);
    setTimeout(() => setJoinBusy(false), 6000);
    sendOrQueue({ t: 'join', code, name, token: tokenForRoom });
  });

  $('b-create').addEventListener('click', () => {
    unlockAudio();
    store.del(K_PLAYER);
    sendOrQueue({ t: 'create' });
  });

  $('m-home').addEventListener('click', () => show('home'));

  // ============ الحكم ============
  const QUICK = [3, 5, 7, 10, 15];
  let initHostTarget = true;
  const chips = $('h-chips');
  QUICK.forEach((n) => {
    const b = el('button', 'chip');
    b.type = 'button';
    b.dataset.v = n;
    b.append(String(n), el('small', '', 'ثواني'));
    b.addEventListener('click', () => setTarget(n));
    chips.append(b);
  });

  function validTarget(t) { return isFinite(t) && t >= 1 && t <= 30 && Number.isInteger(t * 2); }
  function setTarget(t) {
    t = Math.round(Number(t) * 2) / 2;
    if (!validTarget(t)) { $('h-err').textContent = 'الهدف لازم يكون من 1 لـ 30 ثانية (مسموح بأنصاف الثواني)'; return; }
    $('h-err').textContent = '';
    $('h-custom').value = t;
    paintTarget(t);
    send({ t: 'set_target', target: t });
  }
  function paintTarget(t) {
    $('h-target').textContent = fmtT(t);
    for (const c of chips.children) c.setAttribute('aria-pressed', String(Number(c.dataset.v) === t));
    $('h-custom').value = t;
  }
  $('h-custom').addEventListener('change', (e) => setTarget(e.target.value));
  $('h-minus').addEventListener('click', () => setTarget(Math.max(1, (Number($('h-custom').value) || 3) - 0.5)));
  $('h-plus').addEventListener('click', () => setTarget(Math.min(30, (Number($('h-custom').value) || 3) + 0.5)));
  $('h-rand').addEventListener('click', () => {
    // رقم عشوائي من 2 لـ 12 بأنصاف الثواني، مختلف عن الهدف الحالي
    let t, n = 0;
    do { t = 2 + Math.floor(Math.random() * 21) / 2; } while (S && t === S.target && n++ < 10);
    setTarget(t);
  });
  $('h-start').addEventListener('click', () => {
    unlockAudio();
    const t = Math.round(Number($('h-custom').value) * 2) / 2;
    if (!validTarget(t)) { $('h-err').textContent = 'الهدف لازم يكون من 1 لـ 30 ثانية'; return; }
    if (!send({ t: 'start', target: t })) toast('مفيش اتصال بالسيرفر دلوقتي');
  });
  $('h-end').addEventListener('click', () => send({ t: 'end_round' }));
  $('h-cancel').addEventListener('click', () => send({ t: 'cancel_round' }));
  confirmBtn($('h-reset'), () => send({ t: 'reset_scores' }));
  confirmBtn($('h-close'), () => send({ t: 'close_room' }));

  function joinLink() { return S ? location.origin + '/?code=' + S.code : location.origin; }
  async function copy(text, okMsg) {
    try { await navigator.clipboard.writeText(text); toast(okMsg); }
    catch { toast(text); }
  }
  $('h-code').addEventListener('click', () => S && copy(S.code, 'الكود اتنسخ'));
  $('h-share').addEventListener('click', async () => {
    if (!S) return;
    const text = `تعالى العب «تحدي تثبيت الثواني» معايا — كود الروم: ${S.code}`;
    if (navigator.share) { try { await navigator.share({ title: 'تحدي تثبيت الثواني', text, url: joinLink() }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    copy(text + '\n' + joinLink(), 'رابط الدخول اتنسخ');
  });
  let qrLoaded = false, qrFor = '';
  $('h-qr').addEventListener('click', () => {
    const box = $('h-qrbox');
    box.hidden = !box.hidden;
    if (!box.hidden) drawQR();
  });
  function drawQR() {
    const link = joinLink();
    $('h-link').textContent = link;
    if (qrFor === link) return;
    const paint = () => {
      const host = $('h-qrimg');
      host.textContent = '';
      try { new window.QRCode(host, { text: link, width: 200, height: 200, correctLevel: window.QRCode.CorrectLevel.M }); qrFor = link; }
      catch { host.textContent = 'مقدرناش نعمل QR، استخدم الرابط'; }
    };
    if (window.QRCode) return paint();
    if (qrLoaded) return;
    qrLoaded = true;
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
    s.onload = paint;
    s.onerror = () => { qrLoaded = false; $('h-qrimg').textContent = 'الـ QR محتاج نت، استخدم الرابط'; };
    document.head.append(s);
  }

  function renderHost() {
    $('h-code').textContent = S.code;
    const players = S.players;
    const active = S.phase === 'countdown' || S.phase === 'running';
    if (initHostTarget) { paintTarget(S.target); initHostTarget = false; }
    else if (document.activeElement !== $('h-custom')) paintTarget(S.target);

    // اللاعبين
    const ul = $('h-players');
    ul.textContent = '';
    const sorted = [...players].sort((a, b) => b.score - a.score);
    for (const p of sorted) {
      const li = el('li');
      li.append(el('span', 'dot' + (p.online ? '' : ' off')));
      const nm = el('span', 'nm', p.name);
      if (p.best !== null) nm.append(el('small', '', 'أدق فرق ' + fmt(p.best)));
      li.append(nm);
      if (active && p.inRound) li.append(el('span', 'tag' + (p.pressed ? ' ok' : ''), p.pressed ? 'ضغط' : 'لسه'));
      else if (active && !p.inRound) li.append(el('span', 'tag wait', 'الجولة الجاية'));
      if (!p.online) li.append(el('span', 'tag', 'منقطع'));
      li.append(el('span', 'sc', String(p.score)));
      const k = el('button', 'kick', '×');
      k.type = 'button';
      k.title = 'اطرد ' + p.name;
      k.setAttribute('aria-label', 'اطرد ' + p.name);
      let armed = false;
      k.addEventListener('click', () => {
        if (!armed) { armed = true; k.textContent = 'اطرد؟'; k.style.width = 'auto'; setTimeout(() => { armed = false; k.textContent = '×'; k.style.width = ''; }, 3000); return; }
        send({ t: 'kick', id: p.id });
      });
      li.append(k);
      ul.append(li);
    }
    $('h-count').textContent = String(players.length);
    $('h-noplayers').hidden = players.length > 0;

    // المرحلة
    $('h-lobby').hidden = active;
    $('h-live').hidden = !active;
    $('h-results').hidden = S.phase !== 'results';
    $('h-cancel').hidden = S.phase !== 'countdown';
    $('h-round').textContent = S.round;
    $('h-live-target').textContent = fmtT(S.target);
    const inRound = players.filter((p) => p.inRound);
    $('h-pressed').textContent = `ضغط ${inRound.filter((p) => p.pressed).length} من ${inRound.length}`;
    const online = players.filter((p) => p.online).length;
    $('h-start').disabled = online === 0;
    $('h-start').textContent = S.phase === 'results' ? 'ابدأ جولة جديدة' : 'ابدأ الجولة';
    $('h-hint').textContent = online === 0 ? 'مستنيين لاعب واحد على الأقل يدخل' : online === 1 ? 'لاعب واحد متصل — تقدر تبدأ أو تستنى منافس' : `${online} لاعبين متصلين وجاهزين`;
    if (S.phase === 'results' && S.results) renderResults($('h-results'), S.results, null);

    // السجل
    $('h-histbox').hidden = S.history.length === 0;
    const hl = $('h-history');
    hl.textContent = '';
    for (const h of [...S.history].reverse()) {
      const li = el('li');
      li.append(`جولة ${h.n} (${fmtT(h.target)} ث): `);
      li.append(el('b', '', h.winners.length ? h.winners.join(' و ') : 'محدش'));
      if (h.tie) li.append(' — تعادل');
      li.value = h.n;
      hl.append(li);
    }
  }

  // ============ اللاعب ============
  let pressedRound = 0;   // رقم الجولة اللي اتضغط فيها محليًا

  function myPlayer() { return S && S.players.find((p) => p.you); }

  function renderPlayer() {
    const mp = myPlayer();
    const m = S.me;
    $('p-name').textContent = m ? m.name : (me && me.name) || '';
    $('p-code').textContent = S.code;
    $('p-score').textContent = mp ? mp.score : 0;
    $('p-target').textContent = fmtT(S.target);

    const active = S.phase === 'countdown' || S.phase === 'running';
    const inRound = !!(m && m.inRound);
    const pressed = !!(m && m.pressed) || pressedRound === S.round;
    const buzz = $('p-buzz');
    const stage = $('p-stage');
    buzz.classList.remove('done', 'armed', 'down');
    $('p-results').hidden = S.phase !== 'results';
    stage.hidden = S.phase === 'results';
    $('p-target-wrap').hidden = false;
    let msg = '', sub = '', btxt = 'استنى';
    buzz.disabled = true;

    if (!S.hostOnline) sub = 'الحكم منقطع حاليًا… هيرجع حالًا';
    if (S.phase === 'lobby') {
      msg = 'مستنيين الحكم يبدأ الجولة';
      if (!sub) sub = 'الهدف ممكن يتغير قبل البداية';
    } else if (active && !inRound) {
      msg = 'الجولة شغالة — هتلعب من الجولة الجاية';
      btxt = 'استنى';
    } else if (active && pressed) {
      msg = 'ضغطتك اتسجّلت ومتخبية لحد النتيجة';
      btxt = 'اتسجّلت';
      buzz.classList.add('done');
      const ir = S.players.filter((p) => p.inRound);
      sub = `ضغط ${ir.filter((p) => p.pressed).length} من ${ir.length}`;
    } else if (S.phase === 'countdown') {
      msg = 'استعد…';
      btxt = 'استعد';
    } else if (S.phase === 'running') {
      // التفعيل الفعلي للبازر بيحصل في حلقة الرسم عند لحظة البدء على جهازك
      msg = 'عدّ في دماغك… ودوس لما توصل';
      btxt = 'دوس';
    }
    if (S.phase === 'results' && S.results) {
      renderResults($('p-results'), S.results, S.me && S.me.id);
    }
    $('p-msg').textContent = msg;
    $('p-sub').textContent = sub;
    const bt = $('p-buzz-txt');
    const counting = active && inRound && !pressed && !round.fixed;
    if (!counting) { bt.textContent = btxt; bt.className = ''; }
    else if (!bt.textContent || bt.className !== 'num') bt.textContent = 'استعد';
    updateBuzzArm();

    // الترتيب العام
    const ul = $('p-board');
    ul.textContent = '';
    for (const p of [...S.players].sort((a, b) => b.score - a.score)) {
      const li = el('li', p.you ? 'you' : '');
      li.append(el('span', 'dot' + (p.online ? '' : ' off')));
      li.append(el('span', 'nm', p.name + (p.you ? ' (انت)' : '')));
      if (active && p.inRound) li.append(el('span', 'tag' + (p.pressed ? ' ok' : ''), p.pressed ? 'ضغط' : 'لسه'));
      li.append(el('span', 'sc', String(p.score)));
      ul.append(li);
    }
  }

  // البازر بيتفعّل بس بعد لحظة البدء المحلية
  function canBuzz() {
    if (!S || mode !== 'player' || S.phase === 'lobby' || S.phase === 'results') return false;
    if (!S.me || !S.me.inRound || S.me.pressed || pressedRound === S.round) return false;
    return round.fixed && round.n === S.round;
  }
  function updateBuzzArm() {
    const b = $('p-buzz');
    const ok = canBuzz();
    // الزرار يفضل قابل للمس طول الجولة، وdoBuzz هو اللي يقرر لو الضغطة بدري
    b.disabled = !(S && (S.phase === 'countdown' || S.phase === 'running') && S.me && S.me.inRound && !S.me.pressed && pressedRound !== S.round);
    b.classList.toggle('armed', ok);
    if (ok) $('p-buzz-txt').textContent = 'دوس';
  }

  // تثبيت لحظة البدء على ساعة الجهاز (بترجع true أول مرة بس)
  function ensureGo() {
    if (!S || round.fixed || round.n !== S.round) return false;
    if (S.phase !== 'countdown' && S.phase !== 'running') return false;
    const remain = S.goAt - offset - Date.now();
    if (remain > 0) return false;
    round.fixed = true;
    round.goPerf = performance.now() + remain; // نرجّعها للحظة البدء بالظبط
    return true;
  }

  function doBuzz(ts) {
    if (!S) return;
    if (ensureGo() && mode === 'player') $('p-buzz-txt').className = '';
    if (!canBuzz()) {
      if (S.phase === 'countdown' || (S.phase === 'running' && !round.fixed)) {
        const b = $('p-buzz');
        b.classList.remove('shake'); void b.offsetWidth; b.classList.add('shake');
        toast('استنى إشارة البدء');
      }
      return;
    }
    // الوقت = لحظة الضغطة − لحظة إشارة البدء، الاتنين على ساعة الجهاز نفسه
    const time = Math.max(0, (ts - round.goPerf) / 1000);
    pressedRound = S.round;
    buzzVibrate();
    beep(660, 0.08, 0.15);
    const pend = { code: S.code, round: S.round, time };
    store.set(K_PEND, pend);
    send({ t: 'buzz', round: pend.round, time: pend.time });
    renderPlayer();
  }
  function flushPending() {
    const pd = store.get(K_PEND);
    if (!pd || !me || pd.code !== me.code) return;
    pressedRound = pd.round;
    send({ t: 'buzz', round: pd.round, time: pd.time });
  }

  const buzzBtn = $('p-buzz');
  buzzBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const ts = e.timeStamp > 1e12 ? performance.now() : e.timeStamp;
    buzzBtn.classList.add('down');
    doBuzz(ts);
  });
  buzzBtn.addEventListener('pointerup', () => buzzBtn.classList.remove('down'));
  buzzBtn.addEventListener('pointerleave', () => buzzBtn.classList.remove('down'));
  buzzBtn.addEventListener('contextmenu', (e) => e.preventDefault());
  addEventListener('keydown', (e) => {
    if (mode !== 'player' || e.repeat) return;
    if (e.code === 'Space' || e.code === 'Enter') {
      if (document.activeElement && document.activeElement.tagName === 'BUTTON' && document.activeElement !== buzzBtn) return;
      e.preventDefault();
      doBuzz(e.timeStamp > 1e12 ? performance.now() : e.timeStamp);
    }
  });
  confirmBtn($('p-leave'), () => {
    if (!send({ t: 'leave' })) { store.del(K_PLAYER); sess = { host: null, player: null }; S = null; show('home'); }
  });

  // ============ النتائج (مشتركة) ============
  function renderResults(box, R, meId) {
    box.textContent = '';
    const head = el('div', 'res-head');
    const big = el('div', 'big');
    const winRows = R.rows.filter((r) => r.winner);
    if (!winRows.length) big.textContent = 'محدش ضغط في الجولة دي';
    else if (R.tie) { big.append('تعادل بين '); big.append(el('em', '', R.winners.join(' و '))); }
    else { big.append('الفائز: '); big.append(el('em', '', R.winners[0])); }
    head.append(big);
    let sub = `الجولة ${R.round} · الهدف ${fmtT(R.target)} ثانية`;
    if (winRows.length) sub += ` · الفرق ${fmt(winRows[0].diff)}`;
    if (R.reason === 'host') sub += ' · الحكم أنهى الجولة';
    if (R.reason === 'timeout') sub += ' · الجولة خلصت بعد الوقت الأقصى';
    head.append(el('p', 'muted sm', sub));
    if (meId) {
      const mine = R.rows.find((r) => r.id === meId);
      if (mine && mine.winner) head.append(el('p', '', R.tie ? 'تعادلت وخدت نقطة!' : 'كسبت الجولة وخدت نقطة!'));
      else if (mine && mine.pressed && mine.rank) head.append(el('p', '', `جيت المركز ${mine.rank}`));
    }
    box.append(head);

    // مسطرة الدقة: الهدف في النص، بدري شمال ومتأخر يمين
    const pts = R.rows.filter((r) => r.pressed);
    if (pts.length) {
      const maxd = Math.max(0.3, ...pts.map((r) => Math.abs(r.time - R.target)));
      const range = maxd * 1.15;
      const ruler = el('div', 'ruler');
      ruler.append(el('div', 'ax'), el('div', 'tg'), el('div', 'tgl', fmtT(R.target) + ' ث'));
      ruler.append(el('span', 'ed l', 'بدري'), el('span', 'ed r', 'متأخر'));
      pts.forEach((r, i) => {
        const x = 50 + ((r.time - R.target) / range) * 50;
        const pt = el('div', 'pt' + (r.winner ? ' w' : ''));
        pt.style.left = x + '%';
        const lb = el('div', 'pl' + (i % 2 ? ' lo' : ''), r.name);
        lb.style.left = Math.min(92, Math.max(8, x)) + '%';
        ruler.append(pt, lb);
      });
      box.append(ruler);
    }

    const ol = el('ol', 'rlist');
    for (const r of R.rows) {
      const li = el('li', (r.winner ? 'win' : '') + (r.id === meId ? ' me' : ''));
      li.append(el('span', 'rk', r.rank ? String(r.rank) : '–'));
      const nm = el('div');
      nm.append(el('div', 'rn', r.name + (r.id === meId ? ' (انت)' : '')));
      if (r.winner) nm.append(el('div', 'muted sm', R.tie ? 'تعادل · +1 نقطة' : 'فائز · +1 نقطة'));
      else if (r.pressed) nm.append(el('div', 'muted sm', r.exact ? 'بالظبط!' : r.early ? 'قبل الهدف' : 'بعد الهدف'));
      li.append(nm);
      const t = el('div', 'rt');
      if (r.pressed) {
        t.append(el('b', '', fmt(r.time) + 's'));
        t.append(el('span', 'muted', (r.early ? '−' : '+') + fmt(r.diff)));
      } else {
        t.append(el('span', 'np', 'ما ضغطش'));
      }
      li.append(t);
      ol.append(li);
    }
    box.append(ol);
  }

  // ============ حلقة الوقت (عد تنازلي + عداد الحكم) ============
  const round = { n: 0, fixed: false, goPerf: 0, lastCount: null };

  function onState() {
    if (S.round !== round.n) {
      round.n = S.round; round.fixed = false; round.goPerf = 0; round.lastCount = null;
      if (pressedRound && pressedRound !== S.round) pressedRound = 0;
    }
    if (S.role === 'host') { if (mode !== 'host') show('host'); renderHost(); }
    else { if (mode !== 'player') show('player'); renderPlayer(); }
    if ($('h-qrbox') && !$('h-qrbox').hidden) drawQR();
  }

  function frame() {
    requestAnimationFrame(frame);
    if (!S || (mode !== 'host' && mode !== 'player')) return;
    const active = S.phase === 'countdown' || S.phase === 'running';
    if (!active) return;
    const remain = S.goAt - offset - Date.now();

    if (ensureGo()) {
      if (remain > -400) beep(1046, 0.35, 0.22);
      if (mode === 'player') {
        $('p-buzz-txt').className = '';
        updateBuzzArm();
        if (canBuzz()) $('p-msg').textContent = 'ابدأ! عدّ في دماغك… ودوس لما توصل';
      }
    }

    // العد التنازلي 3-2-1
    let cnt = null;
    if (remain > 0) cnt = Math.min(3, Math.ceil(remain / 1000));
    if (cnt !== round.lastCount) {
      if (cnt !== null && round.lastCount !== undefined) beep(523, 0.12, 0.16);
      round.lastCount = cnt;
    }

    if (mode === 'host') {
      const tm = $('h-timer');
      if (remain > 0) {
        tm.textContent = String(cnt);
        tm.className = 'timer count';
        $('h-meter').style.width = '0%';
      } else {
        const el = round.fixed ? (performance.now() - round.goPerf) / 1000 : 0;
        tm.textContent = fmt(Math.max(0, el));
        tm.className = 'timer' + (el > S.target ? ' over' : '');
        $('h-meter').style.width = Math.min(100, (el / (S.target * 1.5)) * 100) + '%';
      }
    } else if (S.me && S.me.inRound && remain > 0 && pressedRound !== S.round) {
      // العد التنازلي جوه البازر نفسه عشان الزرار ما يتحركش من مكانه
      const t = $('p-buzz-txt');
      if (t.textContent !== String(cnt)) {
        t.textContent = String(cnt);
        t.className = 'num';
        t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';
      }
    }
  }
  requestAnimationFrame(frame);

  // ============ البداية ============
  if (store.get(K_HOST) && !urlCode) { resuming = true; }
  else if (store.get(K_PLAYER)) {
    const p = store.get(K_PLAYER);
    if (!urlCode || urlCode === p.code) resuming = true;
  }
  show('home');
  if (resuming) $('join-err').textContent = 'بنرجّعك للروم…';
  connect();
}
