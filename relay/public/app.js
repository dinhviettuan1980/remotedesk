'use strict';
// RemoteDesk viewer: device list + remote session (WebCodecs H.264 → canvas).

const $ = (id) => document.getElementById(id);

// Android app (viewer-android/): the WebView exposes RDAndroid; wrap it like
// the other apps' rdNative. The window resizes for the keyboard there (as in
// Chrome), and the app says when it is up (rdKeyboardOpen).
if (!window.rdNative && window.RDAndroid) {
  window.rdNative = {
    platform: 'android', autoKeyboard: true, kbEvents: false,
    showKeyboard: () => window.RDAndroid.showKeyboard(),
    saveStart: (name, mime) => window.RDAndroid.saveStart(name, mime),
    saveChunk: (b64) => window.RDAndroid.saveChunk(b64),
    saveEnd: () => window.RDAndroid.saveEnd(),
  };
  if (typeof window.RDAndroid.orientation === 'function') window.rdNative.orientation = (o) => window.RDAndroid.orientation(o); // app 0.2.0+
}
// iOS app 0.2+: window.webkit.messageHandlers.rd
if (window.rdNative && window.rdNative.platform === 'ios' && !window.rdNative.orientation && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rd) {
  window.rdNative.orientation = (o) => window.webkit.messageHandlers.rd.postMessage({ orientation: o });
}
// Phone apps: portrait by default; ⋯ → ⟳ Xoay ngang locks landscape for that
// machine (remembered), back to free rotation when the session ends.
function nativeOrientation(o) {
  if (window.rdNative && window.rdNative.orientation) try { window.rdNative.orientation(o); } catch { /* old app */ }
}
function wantLandscape() { return !!(S && S.agent && prefs.get(`land:${S.agent.id}`, false)); }
function renderRotate() {
  const b = $('btn-rotate'), on = wantLandscape();
  b.hidden = !(window.rdNative && window.rdNative.orientation) || !S || !S.agent;
  b.classList.toggle('on', on);
  b.querySelector('.menu-label').textContent = on ? ' Xoay dọc' : ' Xoay ngang';
  b.title = on ? 'Trở lại màn hình dọc' : 'Xoay ngang màn hình điện thoại';
}
$('btn-rotate').onclick = () => {
  if (!S || !S.agent) return;
  const on = !wantLandscape();
  prefs.set(`land:${S.agent.id}`, on);
  nativeOrientation(on ? 'landscape' : 'auto');
  renderRotate();
};

const QUALITY = {
  eco: { fps: 24, maxw: 1280, kbps: 1500 },
  balanced: { fps: 30, maxw: 1920, kbps: 3500 },
  sharp: { fps: 60, maxw: 1920, kbps: 8000 },
  max: { fps: 60, maxw: 3840, kbps: 16000 },
  // "Tự động" on a weak link: same bitrate as eco, but full resolution at a
  // lower frame rate. Text stays sharp; 720p scaled up to the window blurs it.
  text: { fps: 15, maxw: 1920, kbps: 1500 },
};
// "Tự động" moves between these as the network allows (autoQuality).
const AUTO_LEVELS = ['text', 'balanced'];
// Fallback; the relay's hello carries STUN + TURN (coturn on the VPS).
const ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
const P2P_SUPPORTED = 'RTCPeerConnection' in window && 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
const IS_MAC_VIEWER = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
// Phone-sized window: the less used toolbar items move into the ⋯ menu (style.css).
const COMPACT = matchMedia('(max-width: 900px), (max-height: 500px)');

// Remote sound needs WebCodecs Opus decoding (relay path) and Web Audio.
const AudioCtx = window.AudioContext || window.webkitAudioContext;
let audioOk = false;
if ('AudioDecoder' in window && AudioCtx) {
  AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 })
    .then((r) => { audioOk = !!r.supported; updateAudioButton(); })
    .catch(() => {});
}

// "0.2.10" ≥ "0.2.6"
function verAtLeast(v, min) {
  const a = String(v || '').split('.').map(Number), b = min.split('.').map(Number);
  for (let i = 0; i < b.length; i++) {
    const x = a[i] || 0;
    if (x !== b[i]) return x > b[i];
  }
  return true;
}

// ---------------------------------------------------------------- prefs (per browser)

const prefs = (() => {
  let data = {};
  try { data = JSON.parse(localStorage.getItem('rd_prefs') || '{}'); } catch { /* private mode */ }
  return {
    get: (k, d) => (k in data ? data[k] : d),
    set: (k, v) => { data[k] = v; try { localStorage.setItem('rd_prefs', JSON.stringify(data)); } catch { /* ignore */ } },
  };
})();

function show(name) {
  for (const s of ['login', 'devices', 'admin', 'session', 'pi']) $(s).hidden = s !== name;
}

// ---------------------------------------------------------------- login

$('login-eye').onclick = () => {
  const inp = $('login-token'), show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  $('login-eye').textContent = show ? '🙈' : '👁';
  $('login-eye').title = show ? 'Ẩn mã' : 'Hiện mã';
  inp.focus();
};

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: $('login-token').value }),
  });
  if (r.ok) { $('login-token').value = ''; route(); return; }
  $('login-error').hidden = false;
  $('login-error').textContent = r.status === 429 ? 'Sai quá nhiều lần, thử lại sau 15 phút.' : 'Mã không đúng.';
});

// ---------------------------------------------------------------- devices

let devicesTimer = null;
const updating = new Map(); // agent id → time "Cập nhật" was clicked (the list re-renders every 3 s)

async function showDevices() {
  show('devices');
  loadMe();
  $('unsupported').hidden = 'VideoDecoder' in window;
  if (window.rdNative && window.rdNative.platform === 'android') {
    $('unsupported').textContent = 'WebView của điện thoại này quá cũ (cần bản 94 trở lên). Vào Google Play cập nhật “Android System WebView” và Chrome, rồi mở lại app.';
  }
  await refreshDevices();
  loadInstall();
  clearInterval(devicesTimer);
  devicesTimer = setInterval(refreshDevices, 3000);
}

async function refreshDevices() {
  let list;
  try {
    const r = await fetch('/api/agents', { cache: 'no-store' });
    if (r.status === 401) { clearInterval(devicesTimer); show('login'); return; }
    list = await r.json();
  } catch { return; }
  // Tabs: computers (screen sharing), phones (Android app: screen sharing too)
  // and Raspberry Pis (linux agents, pi.js).
  const isPi = (a) => a.os === 'linux';
  const tab = devTab();
  for (const k of ['pc', 'phone', 'pi']) {
    const n = list.filter((a) => devKind(a) === k).length;
    $('dev-tabs').querySelector(`[data-tab="${k}"] .count`).textContent = n ? `(${n})` : '';
  }
  list = list.filter((a) => devKind(a) === tab);
  const ul = $('device-list');
  ul.replaceChildren(...list.map((a) => {
    const li = document.createElement('li');
    li.className = 'device';
    li.innerHTML = `<span class="os"></span><span class="meta"><div class="title"></div><div class="sub"></div></span><span class="dot"></span>`;
    li.querySelector('.os').textContent = a.os === 'darwin' ? '' : a.os === 'windows' ? '⊞' : isPi(a) ? '🍓' : a.os === 'android' ? '📱' : '🖥';
    li.querySelector('.title').textContent = a.name;
    const osName = a.os === 'darwin' ? 'macOS' : a.os === 'windows' ? 'Windows' : isPi(a) ? 'Pi' : a.os === 'android' ? 'Android' : a.os;
    li.querySelector('.sub').textContent = `${osName} · ${a.os === 'android' ? 'app' : 'agent'} ${a.ver}${a.latest ? ` · có bản ${a.latest}` : ''}${a.watching ? ` · ${a.watching} người đang ${isPi(a) ? 'mở' : 'xem'}` : ''}`;
    li.querySelector('.dot').classList.toggle('busy', a.busy);
    li.onclick = () => { location.hash = `#/${isPi(a) ? 'pi' : 'd'}/${encodeURIComponent(a.id)}`; };
    if (!a.latest) updating.delete(a.id);
    if (a.canUpdate) li.querySelector('.meta').after(updateButton(a));
    if (a.canShutdown) li.querySelector('.dot').before(shutdownButton(a));
    return li;
  }));
  $('device-empty').hidden = tab !== 'pc' || list.length > 0;
  $('pi-empty').hidden = tab !== 'pi' || list.length > 0;
  $('phone-empty').hidden = tab !== 'phone' || list.length > 0;
  $('install').hidden = tab !== 'pc';
  $('pi-add').hidden = tab !== 'pi';
  $('phone-add').hidden = tab !== 'phone';
  if (!list.length) $({ pc: 'install', pi: 'pi-add', phone: 'phone-add' }[tab]).open = true;
}

const devKind = (a) => (a.os === 'linux' ? 'pi' : a.os === 'android' ? 'phone' : 'pc');
const devTab = () => { const t = prefs.get('devtab', 'pc'); return ['pc', 'phone', 'pi'].includes(t) ? t : 'pc'; };
for (const b of $('dev-tabs').querySelectorAll('button')) {
  b.onclick = () => { prefs.set('devtab', b.dataset.tab); renderDevTabs(); refreshDevices(); };
}
function renderDevTabs() {
  for (const b of $('dev-tabs').querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === devTab());
}
renderDevTabs();

// "Cập nhật" next to an outdated machine: the agent downloads the current
// installer and restarts (Windows 0.2.1+, macOS 0.2.3+), no session needed.
function updateButton(a) {
  const b = document.createElement('button');
  b.className = 'dev-update';
  const busy = updating.has(a.id) && Date.now() - updating.get(a.id) < 120_000;
  b.textContent = busy ? 'Đang cập nhật…' : 'Cập nhật';
  b.disabled = busy;
  b.title = `Cập nhật agent lên ${a.latest}. Máy sẽ offline khoảng 10–30 giây.`;
  b.onclick = async (e) => {
    e.stopPropagation();
    if (!confirm(`Cập nhật agent trên "${a.name}" lên ${a.latest}? Máy sẽ offline khoảng 10–30 giây rồi tự nối lại.`)) return;
    b.disabled = true;
    b.textContent = 'Đang cập nhật…';
    try {
      const r = await fetch('/api/agents/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: a.id }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      updating.set(a.id, Date.now());
    } catch (err) {
      alert(`Không gửi được lệnh cập nhật: ${err.message}`);
      b.disabled = false;
      b.textContent = 'Cập nhật';
    }
  };
  return b;
}

// ⏻ next to a Windows / Mac machine (agent 0.3.8+): shut it down, no session needed.
const shuttingDown = new Map(); // agent id → time ⏻ was clicked
function shutdownButton(a) {
  const b = document.createElement('button');
  b.className = 'dev-power';
  const busy = shuttingDown.has(a.id) && Date.now() - shuttingDown.get(a.id) < 120_000;
  b.textContent = busy ? 'Đang tắt…' : '⏻';
  b.disabled = busy;
  b.title = `Tắt máy "${a.name}"`;
  b.onclick = async (e) => {
    e.stopPropagation();
    const who = a.watching ? `\n\n${a.watching} người đang xem máy này.` : '';
    if (!confirm(`Tắt máy "${a.name}"? Ứng dụng đang mở có thể hỏi lưu. Sau khi tắt, RemoteDesk không bật lại được: cần bật máy tại chỗ.${who}`)) return;
    b.disabled = true;
    b.textContent = 'Đang tắt…';
    try {
      const r = await fetch('/api/agents/shutdown', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: a.id }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      shuttingDown.set(a.id, Date.now());
    } catch (err) {
      alert(`Không gửi được lệnh tắt máy: ${err.message}`);
      b.disabled = false;
      b.textContent = '⏻';
    }
  };
  return b;
}

// Access history (relay: data/audit.jsonl), loaded when the section is opened.
$('audit').addEventListener('toggle', async () => {
  if (!$('audit').open) return;
  let list = [];
  try { const r = await fetch('/api/audit', { cache: 'no-store' }); if (r.ok) list = await r.json(); } catch { /* offline */ }
  const fmt = (t) => new Date(t).toLocaleString('vi-VN', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const dur = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? '< 1 phút' : m < 60 ? `${m} phút` : `${Math.floor(m / 60)} giờ ${m % 60} phút`; };
  $('audit-list').replaceChildren(...(list.length ? list : [null]).map((e) => {
    const li = document.createElement('li');
    li.className = 'small';
    li.textContent = e ? `${fmt(e.start)} · ${e.name} · ${dur(e.end - e.start)} · ${e.device} · ${e.ip}` : 'Chưa có phiên nào.';
    return li;
  }));
});

async function loadInstall() {
  try {
    const r = await fetch('/api/install', { cache: 'no-store' });
    if (!r.ok) return;
    const i = await r.json();
    $('cmd-win-full').textContent = i.full.windowsPs;
    $('cmd-win-agent').textContent = i.agent.windowsPs;
    $('cmd-mac-full').textContent = i.full.mac;
    $('cmd-mac-agent').textContent = i.agent.mac;
    $('cmd-pi').textContent = i.pi;
    if (i.android) $('dl-android').href = i.android;
    $('cmd-pi-ask').textContent = `curl -fsSL "${location.origin}/install-pi.sh" | sudo bash`;
  } catch { /* offline */ }
}

for (const b of document.querySelectorAll('[data-copy]')) {
  b.addEventListener('click', async () => {
    const text = $(b.dataset.copy).textContent;
    try { await navigator.clipboard.writeText(text); b.textContent = 'Đã copy'; } catch { b.textContent = 'Lỗi'; }
    setTimeout(() => { b.textContent = 'Copy'; }, 1500);
  });
}

// ---------------------------------------------------------------- session

let S = null; // active session state

function annexBCodec(bytes) {
  // Find the SPS (NAL type 7) and build an avc1.PPCCLL codec string from it.
  for (let i = 0; i + 4 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      const n = i + 3;
      if ((bytes[n] & 0x1f) === 7 && n + 3 < bytes.length) {
        const hex = (v) => v.toString(16).padStart(2, '0').toUpperCase();
        return `avc1.${hex(bytes[n + 1])}${hex(bytes[n + 2])}${hex(bytes[n + 3])}`;
      }
      i = n;
    }
  }
  return null;
}

function startSession(id) {
  stopSession();
  clearInterval(devicesTimer);
  show('session');
  $('btn-lock').hidden = true;
  const canvas = $('screen');
  S = {
    id,
    ws: null,
    closed: false,
    agent: null,
    decoder: null,
    codec: null,
    waitingKey: true,
    latest: null,
    rafPending: false,
    vw: 0,
    vh: 0,
    ctx: canvas.getContext('2d', { alpha: false, desynchronized: true }),
    bytes: 0,
    frames: 0,
    pressed: new Map(), // physical e.code → code sent to the remote
    gate: Promise.resolve(),
    lastClip: '',
    lastKfReq: 0,
    retry: null,
    statsTimer: setInterval(updateStats, 1000),
    control: false, // every session starts view-only
    tp: { x: 0.5, y: 0.5 }, // touchpad pointer, 0..1 of the remote screen
    tpUsed: false,
    // Direct path (WebRTC): video arrives as an RTP track, input leaves over a
    // data channel. Until the first P2P frame shows, the relay stream is used.
    pc: null,
    dc: null,
    video: null,
    p2pLive: false,
    p2pTimer: null,
    p2pRetry: null,
    p2pFails: 0,
    pendingCands: [],
    p2pStats: null, // { bytes, lost, recv, freezes, at } of the last getStats sample
    rxFrames: 0, // relay frames received this second (for auto quality)
    // "Tự động": index into AUTO_LEVELS, seconds bad / good in a row, last change.
    aq: { level: 1, bad: 0, good: 0, changed: 0 },
    // P2P only when the path is direct. Through TURN the media crosses the
    // same VPS as the relay, so it gains nothing, and on 4G / behind a VPN it
    // took 20–90 s to set up after every reconnect and froze while still
    // "connected" (2026-12-05). The relay (WebSocket) is the steady path.
    noTurn: true,
    p2pAudio: null, // <audio> playing the P2P Opus track
    // Displays of the remote machine (agent 0.2.6+, from "info").
    screens: null,
    screen: 0,
    screenSynced: false, // the remembered choice was applied for this connection
    // Remote sound: off until 🔇 is clicked; relay packets are decoded into
    // Web Audio (S.audio), the P2P track plays in S.p2pAudio.
    agentAudio: false,
    audioOn: false,
    audio: null,
  };
  $('chk-p2p').checked = prefs.get('p2p', true);
  $('chk-p2p').parentElement.hidden = !P2P_SUPPORTED;
  renderScreens();
  updateAudioButton();
  updateMode();
  $('android-nav').hidden = true; // until "hello" says what the agent is
  $('sel-quality').value = prefs.get('quality', 'auto');
  $('sess-name').textContent = id;
  setOverlay('Đang kết nối…');
  connect();
  $('stage').focus();
}

function stopSession() {
  if (!S) return;
  nativeOrientation('auto');
  S.closed = true;
  clearTimeout(S.retry);
  $('kb-offer').hidden = true;
  $('input-warn').hidden = true;
  stopFling();
  clearInterval(S.statsTimer);
  stopP2P(null);
  filesReset();
  closeAudio();
  try { S.ws && S.ws.close(); } catch { /* ignore */ }
  closeDecoder();
  if (S.latest) S.latest.close();
  S = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (nativeFs) window.rdNative.fullscreen();
  nativeKeys();
}

// Agent 0.3.9+: input reaches nothing on the remote machine right now.
const INPUT_WARN = {
  noaccess: () => '⚠ Máy Mac chưa cho RemoteDesk quyền Trợ năng (Accessibility): chỉ xem được, chuột và phím không có tác dụng. Tại máy đó: System Settings → Privacy & Security → Accessibility → bật remote-agent, rồi Phím… → Khởi động lại agent.',
  secure: () => '⚠ Máy kia đang ở màn hình khoá / đăng nhập hoặc hộp thoại quản trị (UAC). Agent ở máy này không chạy chế độ hệ thống nên không điều khiển được màn hình đó. Cài lại agent bằng bộ cài mới để điều khiển được cả ở đây.',
  elevated: (app) => `⚠ Cửa sổ đang ở trên cùng${app ? ` (${app})` : ''} chạy quyền quản trị cao hơn agent: Windows chặn chuột và phím vào cửa sổ đó. Bấm sang cửa sổ khác thì điều khiển lại được.`,
};

function renderInputWarn() {
  const st = S && S.inputState, f = st && INPUT_WARN[st.s];
  const key = st ? `${st.s}|${st.app}` : '';
  const on = !!(f && S.control && S.inputWarnHidden !== key);
  $('input-warn').hidden = !on;
  if (on) $('input-warn-text').textContent = f(st.app);
}
$('input-warn-x').onclick = () => {
  if (S && S.inputState) S.inputWarnHidden = `${S.inputState.s}|${S.inputState.app}`;
  renderInputWarn();
  stage.focus();
};

function setOverlay(text) {
  const o = $('overlay');
  o.hidden = !text;
  o.textContent = text || '';
}

function connect() {
  const q = currentQuality();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws/view?id=${encodeURIComponent(S.id)}&fps=${q.fps}&maxw=${q.maxw}&kbps=${q.kbps}`);
  ws.binaryType = 'arraybuffer';
  S.ws = ws;
  S.waitingKey = true;
  ws.onmessage = (ev) => {
    if (!S || S.ws !== ws) return;
    if (typeof ev.data === 'string') { onControl(JSON.parse(ev.data)); return; }
    const type = new Uint8Array(ev.data, 0, 1)[0];
    if (type === 2) onFileData(ev.data); // files.js
    else if (type === 3) onAudio(ev.data);
    else onVideo(ev.data);
  };
  ws.onclose = (ev) => {
    if (!S || S.ws !== ws || S.closed) return;
    stopP2P(null); // signaling is gone; renegotiate after reconnecting
    S.p2pFails = 0;
    filesReset();
    closeDecoder();
    setOverlay(ev.code === 4404 ? 'Máy đang offline — đang chờ kết nối lại…' : 'Mất kết nối — đang thử lại…');
    S.retry = setTimeout(connect, 2000);
  };
}

function sendNow(obj) {
  if (S && S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(obj));
}

// Input (and the clipboard text that must precede a paste) takes the P2P data
// channel when it is open, the relay otherwise.
function sendInput(obj) {
  if (S && S.dc && S.dc.readyState === 'open') S.dc.send(JSON.stringify(obj));
  else sendNow(obj);
}

// All input goes through one promise chain so a clipboard read can hold back
// the following keystrokes (paste must arrive after the clipboard text).
function send(obj) {
  if (!S || !S.control) return; // view-only: nothing reaches the remote machine
  S.gate = S.gate.then(() => sendInput(obj));
}

function onControl(m) {
  switch (m.t) {
    case 'hello': {
      S.agent = m.agent;
      S.ice = m.ice || ICE_SERVERS;
      $('sess-name').textContent = m.agent.name;
      updateLockButton();
      nativeOrientation(wantLandscape() ? 'landscape' : 'auto');
      renderRotate();
      document.title = `${m.agent.name} — RemoteDesk`;
      const key = `swap:${m.agent.id}`;
      const def = IS_MAC_VIEWER !== (m.agent.os === 'darwin'); // swap by default across OSes
      $('chk-swap').checked = prefs.get(key, def);
      // A portrait phone screen fits best whole; a desktop one by height on a phone.
      S.zoom = prefs.get(`zoom:${m.agent.id}`, IS_PHONE && m.agent.os !== 'android' ? 'height' : 'fit');
      syncZoomSelect();
      fitCanvas();
      $('key-meta').textContent = m.agent.os === 'darwin' ? '⌘' : 'Win';
      S.inputState = null; // the agent (re)connected: it reports again
      renderInputWarn();
      renderKeyRow();
      setOverlay('Đang chờ hình ảnh…');
      renderAndroid();
      S.screenSynced = false; // the agent may have restarted on its default display
      if (S.audioOn) sendNow({ t: 'audio', on: true }); // a new relay connection starts silent
      startP2P();
      break;
    }
    case 'rtc':
      onRtc(m);
      break;
    case 'inputstate': // agent 0.3.9+: why input does nothing (or "" once it works again)
      S.inputState = m.s ? { s: m.s, app: m.app || '' } : null;
      renderInputWarn();
      break;
    case 'edit': // agent 0.2.4+: the focus is (not) a text field after a click / while typing
      onEdit(m);
      break;
    case 'fls': case 'fmeta': case 'fack': case 'fdone': case 'ferr': case 'fclip': case 'clipfiles':
      if (m.t === 'clipfiles') S.lastClip = ''; // remote clipboard is no longer that text
      onFileMsg(m); // files.js
      break;
    case 'rtc-reset': // the agent reconnected: its peer connections are gone
      stopP2P(null);
      S.p2pFails = 0;
      S.p2pRetry = setTimeout(startP2P, 1000);
      break;
    case 'info':
      $('sess-stats').dataset.enc = m.enc || '';
      onInfo(m);
      break;
    case 'clip':
      S.lastClip = m.text;
      if (navigator.clipboard && document.hasFocus()) navigator.clipboard.writeText(m.text).catch(() => {});
      break;
    case 'clipimg': // agent 0.3.0+: an image was copied on the remote machine
      // The text last sent is no longer on the remote clipboard: pasting it
      // again must send it again, or the remote pastes this image instead.
      S.lastClip = '';
      if (navigator.clipboard && window.ClipboardItem && document.hasFocus()) {
        const bin = atob(m.png), bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]).catch(() => {});
      }
      break;
    case 'clipimg-ok':
      if (S.clipImgWait) S.clipImgWait();
      break;
    case 'agentcfg':
      S.agentNotify = !!m.notify;
      renderAgentMenu();
      break;
    case 'error':
      setOverlay(m.msg);
      break;
    case 'deny': // agent 0.3.3+ with "confirm": nobody at the machine allowed the session
      S.closed = true; // no automatic reconnect: it would ask them again
      clearTimeout(S.retry);
      try { S.ws.close(); } catch { /* ignore */ }
      closeDecoder();
      setOverlay(`${m.msg || 'Người ở máy kia không cho phép.'} Bấm ← để quay lại, rồi mở lại máy này để hỏi lần nữa.`);
      break;
    case 'notice': { // short status from the agent (e.g. update progress)
      setOverlay(m.msg);
      const msg = m.msg;
      setTimeout(() => { if ($('overlay').textContent === msg) setOverlay(''); }, 6000);
      break;
    }
  }
}

function setupDecoder(codec) {
  closeDecoder();
  const dec = new VideoDecoder({
    output: onFrame,
    error: (e) => { console.warn('decoder error', e); if (S && S.decoder === dec) requestKeyframe(); },
  });
  dec.configure({ codec, optimizeForLatency: true });
  S.decoder = dec;
  S.codec = codec;
}

function closeDecoder() {
  if (S && S.decoder) {
    try { if (S.decoder.state !== 'closed') S.decoder.close(); } catch { /* ignore */ }
    S.decoder = null;
    S.codec = null;
  }
}

function requestKeyframe() {
  closeDecoder();
  S.waitingKey = true;
  const now = performance.now();
  if (now - S.lastKfReq > 1000) { S.lastKfReq = now; sendNow({ t: 'kf' }); }
}

function onVideo(buf) {
  if (S.p2pLive) return; // stray relay frames sent before it saw our switch
  S.bytes += buf.byteLength;
  S.rxFrames++;
  const dv = new DataView(buf);
  if (dv.getUint8(0) !== 1) return;
  const key = (dv.getUint8(1) & 1) === 1;
  const ts = dv.getUint32(2);
  const data = new Uint8Array(buf, 6);
  if (key) {
    const codec = annexBCodec(data) || S.codec || 'avc1.640028';
    if (!S.decoder || S.decoder.state === 'closed' || codec !== S.codec) setupDecoder(codec);
    S.waitingKey = false;
  }
  if (S.waitingKey || !S.decoder) return;
  // Joining mid-stream replays up to one GOP (~90 frames) at once; only a much
  // bigger backlog means we truly can't keep up.
  if (S.decoder.decodeQueueSize > 240) { requestKeyframe(); return; }
  try {
    S.decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ts * 1000, data }));
  } catch (e) {
    console.warn('decode failed', e);
    requestKeyframe();
  }
}

function onFrame(frame) {
  if (!S) { frame.close(); return; }
  if (S.latest) S.latest.close(); // only ever paint the newest frame
  S.latest = frame;
  if (!S.rafPending) { S.rafPending = true; requestAnimationFrame(paint); }
}

function paint() {
  if (!S) return;
  S.rafPending = false;
  const f = S.latest;
  S.latest = null;
  if (!f) return;
  draw(f, f.displayWidth, f.displayHeight);
  f.close();
}

// draw puts one picture (a decoded VideoFrame, or the P2P <video>) on the canvas.
function draw(src, w, h) {
  const canvas = $('screen');
  if (w !== S.vw || h !== S.vh) {
    S.vw = canvas.width = w;
    S.vh = canvas.height = h;
    fitCanvas();
    // Fit to height (phones): start on the middle of the remote screen.
    if (S.zoom === 'height') stage.scrollLeft = (stage.scrollWidth - stage.clientWidth) / 2;
  }
  S.ctx.drawImage(src, 0, 0);
  if (S.frames === 0) setOverlay('');
  S.frames++;
}

// ---------------------------------------------------------------- P2P (WebRTC)

function p2pWanted() {
  return P2P_SUPPORTED && prefs.get('p2p', true);
}

async function startP2P() {
  if (!S || S.pc || !p2pWanted() || !S.ws || S.ws.readyState !== WebSocket.OPEN) return;
  if (isAndroid()) return; // the Android app streams over the relay only
  clearTimeout(S.p2pRetry);
  let ice = S.ice || ICE_SERVERS;
  if (S.noTurn) ice = ice.map((s) => ({ urls: [].concat(s.urls).filter((u) => !/^turns?:/.test(u)) })).filter((s) => s.urls.length);
  const pc = new RTCPeerConnection({ iceServers: ice, bundlePolicy: 'max-bundle' });
  S.pc = pc;
  S.pendingCands = [];
  const dc = pc.createDataChannel('input', { ordered: true });
  dc.onopen = () => { if (S && S.pc === pc) S.dc = dc; };
  dc.onclose = () => { if (S && S.dc === dc) S.dc = null; };
  pc.addTransceiver('video', { direction: 'recvonly' });
  // Agents before 0.2.6 have no audio; an offer without it keeps them simple.
  if (S.agent && verAtLeast(S.agent.ver, '0.2.6')) pc.addTransceiver('audio', { direction: 'recvonly' });

  // The <video> only decodes; frames are copied onto the canvas so zoom,
  // pointer mapping and touch handling stay the same as on the relay path.
  const video = document.createElement('video');
  video.className = 'p2p-video';
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  $('stage').appendChild(video);
  S.video = video;
  const onVideoFrame = () => {
    if (!S || S.video !== video) return;
    if (video.videoWidth) {
      if (!S.p2pLive) goLive();
      S.p2pFrameAt = performance.now();
      draw(video, video.videoWidth, video.videoHeight);
    }
    video.requestVideoFrameCallback(onVideoFrame);
  };
  video.requestVideoFrameCallback(onVideoFrame);

  pc.ontrack = (e) => {
    if (e.track.kind === 'audio') {
      const el = new Audio();
      el.autoplay = false;
      el.srcObject = new MediaStream([e.track]);
      S.p2pAudio = el;
      syncP2PAudio();
      return;
    }
    // Render as soon as a frame decodes; sound is not lip-synced to it.
    try { e.receiver.jitterBufferTarget = 0; } catch { /* older browsers */ }
    try { e.receiver.playoutDelayHint = 0; } catch { /* non-Chrome */ }
    video.srcObject = new MediaStream([e.track]);
    video.play().catch(() => {});
  };
  pc.onicecandidate = (e) => {
    if (e.candidate && S && S.pc === pc) sendNow({ t: 'rtc', cand: e.candidate.toJSON() });
  };
  let dropTimer = null;
  pc.onconnectionstatechange = () => {
    if (!S || S.pc !== pc) return;
    const st = pc.connectionState;
    clearTimeout(dropTimer);
    if (st === 'failed') stopP2P('kết nối thất bại');
    // A brief blip can recover, but don't leave a frozen picture for long.
    else if (st === 'disconnected') dropTimer = setTimeout(() => { if (S && S.pc === pc) stopP2P('mất kết nối'); }, 3000);
  };
  // The agent encodes a constant 30/15 fps, so a live P2P path that stops
  // delivering frames is frozen even while WebRTC still says "connected"
  // (seen on 4G: taps reached the Mac but the phone kept an old picture).
  // Hidden pages pause frame callbacks, so only judge while visible.
  clearInterval(S.p2pWatch);
  S.p2pWatch = setInterval(() => {
    if (!S || S.pc !== pc) return;
    if (document.visibilityState !== 'visible') { S.p2pFrameAt = performance.now(); return; }
    if (S.p2pLive && performance.now() - (S.p2pFrameAt || 0) > 3000) stopP2P('đứng hình');
  }, 1000);
  // No picture within this time (blocked UDP, symmetric NAT…): stay on the relay.
  S.p2pTimer = setTimeout(() => { if (S && S.pc === pc && !S.p2pLive) stopP2P('quá thời gian'); }, 15000);

  try {
    await pc.setLocalDescription(await pc.createOffer());
    if (S && S.pc === pc) sendNow({ t: 'rtc', sdp: pc.localDescription.toJSON() });
  } catch (e) {
    stopP2P(String(e));
  }
}

async function onRtc(m) {
  const pc = S.pc;
  if (!pc) return;
  if (m.err) { stopP2P(m.err); return; }
  try {
    if (m.sdp) {
      await pc.setRemoteDescription(m.sdp);
      for (const c of S.pendingCands) await pc.addIceCandidate(c);
      S.pendingCands = [];
    } else if (m.cand) {
      // The agent's first candidates can overtake its answer.
      if (pc.remoteDescription) await pc.addIceCandidate(m.cand);
      else S.pendingCands.push(m.cand);
    }
  } catch (e) {
    console.warn('p2p signaling', e);
  }
}

function goLive() {
  S.p2pLive = true;
  S.p2pFails = 0;
  clearTimeout(S.p2pTimer);
  sendNow({ t: 'p2p', on: true });
  closeDecoder();
  if (S.latest) { S.latest.close(); S.latest = null; }
  syncP2PAudio();
  console.info('P2P: video now direct');
}

// stopP2P tears the direct path down. With a reason it is a failure: fall back
// to the relay stream and try again later (backing off).
function stopP2P(reason) {
  if (!S) return;
  clearTimeout(S.p2pTimer);
  clearTimeout(S.p2pRetry);
  clearInterval(S.p2pWatch);
  const wasLive = S.p2pLive;
  S.p2pLive = false;
  S.dc = null;
  S.p2pStats = null;
  if (S.pc) { try { S.pc.close(); } catch { /* ignore */ } S.pc = null; }
  if (S.video) { S.video.srcObject = null; S.video.remove(); S.video = null; }
  if (S.p2pAudio) { S.p2pAudio.pause(); S.p2pAudio.srcObject = null; S.p2pAudio = null; }
  if (wasLive) {
    S.waitingKey = true;
    sendNow({ t: 'p2p', on: false }); // relay resends a keyframe
  }
  if (reason == null) return;
  console.info(`P2P: ${reason} — using relay`);
  S.p2pFails++;
  if (S.p2pFails <= 5) S.p2pRetry = setTimeout(startP2P, Math.min(60000, 3000 * 2 ** S.p2pFails));
}

async function p2pStats() {
  let bytes = 0, rtt = null, kind = '', lost = 0, recv = 0, freezes = 0;
  const report = await S.pc.getStats();
  const pairs = new Map();
  report.forEach((r) => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') {
      bytes = r.bytesReceived;
      lost = r.packetsLost || 0;
      recv = r.packetsReceived || 0;
      freezes = r.freezeCount || 0;
    }
    if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pairs.set(r.localCandidateId, r);
  });
  for (const [localId, pair] of pairs) {
    rtt = pair.currentRoundTripTime;
    const local = report.get(localId);
    const remote = report.get(pair.remoteCandidateId);
    if (local && remote && local.candidateType === 'host' && remote.candidateType === 'host') kind = 'LAN';
    else if (local && remote && (local.candidateType === 'relay' || remote.candidateType === 'relay')) kind = 'TURN';
    else kind = '';
  }
  const now = performance.now();
  const prev = S.p2pStats;
  S.p2pStats = { bytes, lost, recv, freezes, at: now };
  const kbps = prev ? Math.round(((bytes - prev.bytes) * 8) / (now - prev.at)) : 0;
  const dLost = prev ? Math.max(0, lost - prev.lost) : 0, dRecv = prev ? Math.max(0, recv - prev.recv) : 0;
  const loss = dLost + dRecv > 0 ? dLost / (dLost + dRecv) : 0;
  return { kbps, rtt, kind, loss, froze: !!prev && freezes > prev.freezes };
}

function currentQuality() {
  const q = prefs.get('quality', 'auto');
  if (q === 'auto') return QUALITY[AUTO_LEVELS[S ? S.aq.level : 1]];
  return QUALITY[q] || QUALITY.balanced;
}

// "Tự động": called once a second with how the last second went. Three bad
// seconds in a row step the quality down (the agent restarts its encoder at
// the new bitrate); a minute without trouble steps it back up. Already at the
// lowest level and the P2P path is TURN: give TURN up for this session —
// direct P2P if the network allows, the relay (TCP) otherwise.
function autoQuality(bad, path) {
  const aq = S.aq, now = performance.now();
  if (bad) { aq.bad++; aq.good = 0; } else { aq.good++; aq.bad = 0; }
  if (prefs.get('quality', 'auto') !== 'auto' || now - aq.changed < 10000) return;
  if (aq.bad >= 3) {
    if (aq.level > 0) {
      aq.level--;
      aq.changed = now;
      aq.bad = 0;
      console.info(`auto quality: down to ${AUTO_LEVELS[aq.level]}`);
      sendNow({ t: 'cfg', ...currentQuality() });
    } else if (path === 'TURN' && aq.bad >= 10) {
      S.noTurn = true;
      aq.changed = now;
      aq.bad = 0;
      stopP2P('TURN mất gói nhiều');
    }
  } else if (aq.good >= 60 && aq.level < AUTO_LEVELS.length - 1) {
    aq.level++;
    aq.changed = now;
    aq.good = 0;
    console.info(`auto quality: up to ${AUTO_LEVELS[aq.level]}`);
    sendNow({ t: 'cfg', ...currentQuality() });
  }
}

// ---------------------------------------------------------------- displays (agent 0.2.6+)

function onInfo(m) {
  S.agentAudio = !!m.audio;
  updateAudioButton();
  S.agentCmds = !!m.reboot; // agent 0.3.0+
  S.agentNotify = !!m.notify;
  S.agentClipImg = !!m.clipimg;
  S.agentLock = !!m.lock; // agent 0.3.7+
  S.agentShutdown = !!m.shutdown; // agent 0.3.8+
  S.agentSystem = !!m.system; // Windows service mode: streams the lock screen too
  S.agentAuthUser = m.authrestart || ''; // agent 0.3.5+ Mac with FileVault: user whose password unlocks it on restart
  renderAgentMenu();
  updateLockButton();
  if (!Array.isArray(m.screens)) return; // older agent: one display, no choice
  const switched = S.switching != null && m.screen === S.switching;
  S.screens = m.screens;
  S.screen = m.screen | 0;
  renderScreens();
  if (switched) { S.switching = null; setOverlay(''); }
  if (S.screenSynced || !S.agent) return;
  S.screenSynced = true;
  // Back to the display chosen last time on this machine (matched by name:
  // the order can change when monitors are plugged in or out).
  const want = prefs.get(`screen:${S.agent.id}`, null);
  if (!want || S.screens.length < 2) return;
  let i = S.screens[want.i] && S.screens[want.i].name === want.name ? want.i : S.screens.findIndex((d) => d.name === want.name);
  if (i < 0 && want.i < S.screens.length) i = want.i;
  if (i >= 0 && i !== S.screen) chooseScreen(i, false);
}

// Mac with FileVault (agent 0.3.5+): restart with the login password so the
// disk unlocks by itself and the agent comes back; without it the Mac waits
// at the FileVault screen, which from here looks like it shut down.
const rebootDlg = $('reboot-dlg');
function openRebootDialog() {
  $('reboot-title').textContent = `Khởi động lại "${S.agent ? S.agent.name : 'Mac'}"`;
  $('reboot-user').textContent = S.agentAuthUser;
  $('reboot-pw').value = '';
  rebootDlg.hidden = false;
  if (document.activeElement === vkb) vkb.blur();
  $('reboot-pw').focus();
}
function closeRebootDialog() {
  $('reboot-pw').value = '';
  rebootDlg.hidden = true;
  stage.focus();
}
// Typing here is for this page only: never forward it to the remote machine.
for (const ev of ['keydown', 'keyup', 'keypress', 'paste']) rebootDlg.addEventListener(ev, (e) => {
  e.stopPropagation();
  if (ev === 'keydown' && e.key === 'Escape') closeRebootDialog();
});
for (const ev of ['pointerdown', 'touchstart', 'mousedown', 'wheel']) rebootDlg.addEventListener(ev, (e) => e.stopPropagation());
rebootDlg.onsubmit = (e) => {
  e.preventDefault();
  const pw = $('reboot-pw').value;
  if (!pw) { $('reboot-pw').focus(); return; }
  closeRebootDialog();
  if (S) sendNow({ t: 'reboot', pw });
};
$('reboot-cancel').onclick = closeRebootDialog;
$('reboot-plain').onclick = () => {
  closeRebootDialog();
  if (S && confirm('Khởi động lại không có mật khẩu? Mac bật FileVault sẽ dừng ở màn hình mở khoá cho tới khi có người nhập mật khẩu tại máy.')) sendNow({ t: 'reboot' });
};

// "Phím…" entries that only agent 0.3.0+ understands.
function renderAgentMenu() {
  const sel = $('sel-keys');
  for (const o of [...sel.querySelectorAll('.agent-cmd')]) o.remove();
  if (!S || !S.agentCmds) return;
  const add = (value, text) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = text;
    o.className = 'agent-cmd';
    sel.append(o);
  };
  add('toggle-notify', S.agentNotify ? 'Thông báo trên máy kia khi có người xem: đang bật' : 'Thông báo trên máy kia khi có người xem: đang tắt');
  add('reboot-machine', 'Khởi động lại máy kia');
  if (S.agentShutdown) add('shutdown-machine', 'Tắt máy kia');
  if (agentTypesText()) add('type-clip', 'Gõ nội dung clipboard (cho ô không cho dán)');
}

// Types the viewer's clipboard text key by key instead of pasting it: login
// screens, VM consoles and some password fields refuse a paste.
const TYPE_MAX = 20000;
async function typeClipboard() {
  let text = null;
  try { text = await navigator.clipboard.readText(); } catch { /* no permission: ask */ }
  if (text == null) text = prompt('Dán nội dung cần gõ vào đây:');
  if (!text) return;
  if (text.length > TYPE_MAX) { flashNotice(`Dài quá (${text.length} ký tự, tối đa ${TYPE_MAX}).`); return; }
  if (text.length > 2000 && !confirm(`Gõ ${text.length} ký tự sang máy kia? Có thể mất một lúc.`)) return;
  let run = [];
  const flush = () => { if (run.length) { send({ t: 'txt', text: run.join('') }); run = []; } };
  for (const ch of text.replace(/\r\n?/g, '\n')) {
    if (ch === '\n' || ch === '\t') { flush(); tapKey(ch === '\n' ? 'Enter' : 'Tab'); continue; }
    run.push(ch);
    if (run.length === 16) flush(); // ≤ 64 bytes of UTF-8: the agent's limit per message
  }
  flush();
}

// A pasted screenshot (not a copied file): browsers call it "image.png".
function pastedImage(dt) {
  if (!dt || !S.agentClipImg || dt.getData('text/plain')) return null;
  const files = [...(dt.files || [])];
  return files.length === 1 && /^image\//.test(files[0].type) && files[0].name === 'image.png' && files[0].size <= 8 << 20 ? files[0] : null;
}

// Puts the image on the remote clipboard and waits for the agent's ack, so
// the paste keys sent next find it there.
async function sendClipImage(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  sendNow({ t: 'clipimg', png: btoa(bin) }); // relay: too big for the P2P data channel
  await new Promise((res) => { S.clipImgWait = res; setTimeout(res, 5000); });
  if (S) S.clipImgWait = null;
}

function renderScreens() {
  const sel = $('sel-screen');
  const list = S && S.screens;
  sel.hidden = !list || list.length < 2;
  if (sel.hidden) return;
  sel.replaceChildren(...list.map((d, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = `🖥 ${i + 1}. ${d.name} · ${d.w}×${d.h}${d.primary ? ' (chính)' : ''}`;
    return o;
  }));
  sel.value = String(S.screen);
}

function chooseScreen(i, remember) {
  if (!S || !S.screens || !S.screens[i]) return;
  if (remember && S.agent) prefs.set(`screen:${S.agent.id}`, { i, name: S.screens[i].name });
  if (i === S.screen) return;
  S.switching = i;
  setOverlay(`Đang chuyển sang màn hình ${i + 1}…`);
  sendNow({ t: 'screen', i });
  // An agent that cannot switch would leave the overlay up: give up quietly.
  setTimeout(() => { if (S && S.switching === i) { S.switching = null; setOverlay(''); renderScreens(); } }, 8000);
}

$('sel-screen').onchange = (e) => {
  chooseScreen(Number(e.target.value), true);
  stage.focus();
};

// ---------------------------------------------------------------- remote sound (agent 0.2.6+)
// Relay path: Opus packets (binary type 3) → WebCodecs AudioDecoder → short
// AudioBuffers scheduled back to back on a Web Audio clock. P2P path: the
// Opus track of the peer connection plays in an <audio> element.

function updateAudioButton() {
  const b = $('btn-audio');
  b.hidden = !(S && audioOk && S.agentAudio);
  const on = !!(S && S.audioOn);
  b.querySelector('.ico').textContent = on ? '🔊' : '🔇';
  b.querySelector('.menu-label').textContent = on ? ' Âm thanh: bật' : ' Âm thanh: tắt';
  b.title = on ? 'Tắt âm thanh của máy kia' : 'Nghe âm thanh của máy kia';
  b.classList.toggle('on', on);
}

function setAudio(on) {
  if (!S) return;
  if (on && !S.audio) {
    let ctx;
    try { ctx = new AudioCtx({ latencyHint: 'interactive', sampleRate: 48000 }); } catch { ctx = new AudioCtx(); }
    ctx.resume().catch(() => {}); // inside the click: allowed to start
    const a = { ctx, dec: null, playhead: 0, trim: 0, minAhead: undefined, winEnd: 0 };
    a.dec = new AudioDecoder({
      output: (d) => playAudio(a, d),
      error: (e) => console.warn('audio decoder', e),
    });
    a.dec.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
    S.audio = a;
  } else if (!on) {
    closeAudio();
  }
  S.audioOn = on;
  sendNow({ t: 'audio', on });
  syncP2PAudio();
  updateAudioButton();
}

function closeAudio() {
  const a = S && S.audio;
  if (!a) return;
  S.audio = null;
  try { if (a.dec.state !== 'closed') a.dec.close(); } catch { /* ignore */ }
  a.ctx.close().catch(() => {});
}

function onAudio(buf) {
  const a = S.audio;
  if (!a || !S.audioOn || a.dec.state !== 'configured' || buf.byteLength <= 6) return;
  if (S.p2pLive && S.p2pAudio) return; // stray relay packets after the switch to P2P
  const ts = new DataView(buf).getUint32(2);
  try {
    a.dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: ts * 1000, data: new Uint8Array(buf, 6) }));
  } catch (e) {
    console.warn('audio decode', e);
  }
}

// Each 20 ms plays right after the previous one, ~60 ms behind real time
// (room for network jitter). Running dry restarts that margin. A queue that
// stayed above 100 ms for a whole second (the burst at start, a connection
// catching up after a stall) is trimmed back by dropping packets.
function playAudio(a, d) {
  if (!S || S.audio !== a) { d.close(); return; }
  const ctx = a.ctx;
  const now = ctx.currentTime;
  const ahead = a.playhead - now;
  if (ahead > 0) a.minAhead = Math.min(a.minAhead ?? ahead, ahead);
  if (!a.winEnd || now >= a.winEnd) {
    if (a.minAhead > 0.1) a.trim = Math.round((a.minAhead - 0.06) / 0.02);
    a.minAhead = undefined;
    a.winEnd = now + 1;
  }
  if ((a.trim > 0 && ahead > 0.04) || ahead > 0.3) { a.trim--; d.close(); return; }
  const n = d.numberOfFrames, ch = d.numberOfChannels;
  const buf = ctx.createBuffer(ch, n, d.sampleRate);
  try {
    for (let c = 0; c < ch; c++) {
      const plane = new Float32Array(n);
      d.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
      buf.copyToChannel(plane, c);
    }
  } catch (e) {
    console.warn('audio copy', e);
    d.close();
    return;
  }
  d.close();
  if (ahead < 0.01) a.playhead = now + 0.06;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start(a.playhead);
  a.playhead += buf.duration;
}

// The P2P track is audible only while video also comes P2P (the relay stops
// sending sound to this viewer then) and sound is on.
function syncP2PAudio() {
  const el = S && S.p2pAudio;
  if (!el) return;
  const on = S.audioOn && S.p2pLive;
  el.muted = !on;
  if (on) el.play().catch((e) => console.warn('p2p audio', e));
  else el.pause();
}

$('btn-audio').onclick = () => {
  setAudio(!(S && S.audioOn));
  stage.focus();
};

// Zoom: 'fit' (whole screen visible), 'width' (fill horizontally, scroll
// vertically) or a fixed factor where 1 = one remote pixel per CSS pixel.
function fitCanvas() {
  if (!S || !S.vw) return;
  const st = $('stage');
  const z = S.zoom || 'fit';
  let scale;
  if (z === 'fit') scale = Math.min(st.clientWidth / S.vw, st.clientHeight / S.vh);
  else if (z === 'width') scale = st.clientWidth / S.vw;
  else if (z === 'height') scale = st.clientHeight / S.vh;
  else scale = Number(z) || 1;
  const c = $('screen');
  c.style.width = `${Math.floor(S.vw * scale)}px`;
  c.style.height = `${Math.floor(S.vh * scale)}px`;
  st.classList.toggle('zoomed', z !== 'fit');
  placeCursor();
}

// Pinch zoom gives factors the menu does not list: show them as an extra entry.
function syncZoomSelect() {
  const sel = $('sel-zoom'), custom = $('zoom-custom'), z = String(S.zoom || 'fit');
  const known = [...sel.options].some((o) => o !== custom && o.value === z);
  custom.hidden = known;
  if (!known) { custom.value = z; custom.textContent = `🔍 ${Math.round(Number(z) * 100)}%`; }
  sel.value = z;
}

function setZoom(z) {
  if (!S) return;
  // Keep the point at the centre of the view in place while zooming.
  const st = $('stage');
  const cx = (st.scrollLeft + st.clientWidth / 2) / Math.max(1, st.scrollWidth);
  const cy = (st.scrollTop + st.clientHeight / 2) / Math.max(1, st.scrollHeight);
  S.zoom = z;
  if (S.agent) prefs.set(`zoom:${S.agent.id}`, z);
  syncZoomSelect();
  fitCanvas();
  st.scrollLeft = cx * st.scrollWidth - st.clientWidth / 2;
  st.scrollTop = cy * st.scrollHeight - st.clientHeight / 2;
}
window.addEventListener('resize', fitCanvas);
// The stage also changes size when the toolbar hides or the phone keyboard opens.
if (window.ResizeObserver) new ResizeObserver(() => fitCanvas()).observe($('stage'));
document.addEventListener('fullscreenchange', () => {
  setTimeout(fitCanvas, 50);
  if (!document.fullscreenElement && navigator.keyboard && navigator.keyboard.unlock) navigator.keyboard.unlock();
});

async function updateStats() {
  if (!S) return;
  const s = S;
  let kbps = Math.round((s.bytes * 8) / 1000);
  const fps = s.frames;
  s.bytes = 0;
  s.frames = 0;
  let path = 'relay';
  const rx = s.rxFrames;
  s.rxFrames = 0;
  if (s.p2pLive && s.pc) {
    try {
      const st = await p2pStats();
      kbps = st.kbps;
      path = `P2P${st.kind ? ' ' + st.kind : ''}${st.rtt != null ? ` ${Math.round(st.rtt * 1000)} ms` : ''}`;
      if (S === s && st.kind === 'TURN' && s.noTurn) {
        // The agent's own TURN candidate can still pair with ours: leave P2P
        // for good this connection and stay on the relay.
        s.p2pFails = 99;
        stopP2P('chỉ đi qua TURN');
        return;
      }
      if (S === s) autoQuality(st.loss > 0.03 || st.froze, st.kind);
    } catch { path = 'P2P'; }
    if (S !== s) return;
  } else if (s.vw && !document.hidden) {
    // Relay: the relay drops frames for a viewer that can't keep up, so
    // receiving well under the frame rate means the link is too slow.
    autoQuality(rx < currentQuality().fps * 0.4, 'relay');
  }
  if (prefs.get('quality', 'auto') === 'auto') path += ` · tự động ${AUTO_LEVELS[s.aq.level] === 'text' ? '1080p 15 fps' : '1080p'}`;
  const enc = $('sess-stats').dataset.enc;
  $('sess-stats').textContent = s.vw ? `${s.vw}×${s.vh} · ${fps} fps · ${kbps} kbps · ${path}${enc ? ' · ' + enc : ''}` : '';
  $('menu-stats').textContent = $('sess-stats').textContent;
}

// ---------------------------------------------------------------- mouse

const canvas = $('screen');
const stage = $('stage');
let pendingMove = null;
let wheelAcc = { dx: 0, dy: 0, scheduled: false };

function norm(e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
    y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
  };
}

function flushMove() {
  if (pendingMove) { send({ t: 'mm', ...pendingMove }); pendingMove = null; }
}

function edgePan(e) {
  if (!S || !S.zoom || S.zoom === 'fit') return;
  const st = $('stage');
  const r = st.getBoundingClientRect();
  const m = 40, step = 24;
  if (e.clientX > r.right - m) st.scrollLeft += step;
  else if (e.clientX < r.left + m) st.scrollLeft -= step;
  if (e.clientY > r.bottom - m) st.scrollTop += step;
  else if (e.clientY < r.top + m) st.scrollTop -= step;
}

canvas.addEventListener('pointermove', (e) => {
  if (!S || !S.control || e.pointerType === 'touch') return;
  edgePan(e);
  syncModifiers(e);
  const first = !pendingMove;
  pendingMove = norm(e);
  if (first) requestAnimationFrame(flushMove); // coalesce to one move per display frame
});
canvas.addEventListener('pointerdown', (e) => {
  if (!S || e.pointerType === 'touch') return;
  if (!S.control) { nudgeMode(); return; }
  syncModifiers(e);
  e.preventDefault();
  stage.focus();
  canvas.setPointerCapture(e.pointerId);
  pendingMove = norm(e);
  S.clickAt = pendingMove; // until the agent reports a caret there
  S.editAt = null;
  S.tapAt = null; // a mouse click: trust the agent's caret
  flushMove();
  send({ t: 'md', b: e.button });
});
canvas.addEventListener('pointerup', (e) => {
  if (!S || !S.control || e.pointerType === 'touch') return;
  e.preventDefault();
  pendingMove = norm(e);
  flushMove();
  send({ t: 'mu', b: e.button });
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
// Back/forward mouse buttons would otherwise navigate the viewer page.
for (const ev of ['mouseup', 'auxclick']) canvas.addEventListener(ev, (e) => { if (e.button > 2) e.preventDefault(); });

// Windows: many programs (Win32, Qt, Zalo…) ignore a wheel message smaller
// than one notch (WHEEL_DELTA 120), so small touch/trackpad deltas never
// scrolled them. Send whole notches only: the agent maps 100px to 120.
let wheelRest = { dx: 0, dy: 0 };
function sendWheel(dx, dy) {
  if (!isWinAgent()) { send({ t: 'wh', dx: Math.round(dx), dy: Math.round(dy) }); return; }
  wheelRest.dx += dx;
  wheelRest.dy += dy;
  const nx = Math.trunc(wheelRest.dx / 100), ny = Math.trunc(wheelRest.dy / 100);
  if (!nx && !ny) return;
  wheelRest.dx -= nx * 100;
  wheelRest.dy -= ny * 100;
  send({ t: 'wh', dx: nx * 100, dy: ny * 100 });
}

stage.addEventListener('wheel', (e) => {
  if (!S || !S.control) return;
  e.preventDefault();
  syncModifiers(e);
  const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
  wheelAcc.dx += e.deltaX * k;
  wheelAcc.dy += e.deltaY * k;
  if (!wheelAcc.scheduled) {
    wheelAcc.scheduled = true;
    requestAnimationFrame(() => {
      sendWheel(wheelAcc.dx, wheelAcc.dy);
      wheelAcc = { dx: 0, dy: 0, scheduled: false };
    });
  }
}, { passive: false });


// ---------------------------------------------------------------- touch (phone / tablet)
// Two ways to use touch (⋯ → ☝):
//  touchpad (default): the screen works like a laptop touchpad. Drag = move the
//    pointer (faster swipes go further), tap = click, double tap = double click,
//    two-finger tap or long press = right click, long press then drag = drag.
//  direct (default on phones): like view-only plus clicks. Drag = pan the
//    zoomed view, tap = click where you tap, long press = right click, long
//    press then drag = mouse drag (select text, move windows). No switching
//    to view-only just to move around.
// Both: two-finger drag = scroll, pinch = zoom and pan the view. View-only:
// drag pans the view, pinch zooms.

const IS_TOUCH = navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches;
// Phones open a session fitted to height: "fit" in portrait leaves the remote
// screen a thin strip with unreadable text; one-finger moves pan sideways.
const IS_PHONE = IS_TOUCH && Math.min(screen.width, screen.height) < 600;
const tpCursor = $('tp-cursor');
let touch = null;

// Android phones are driven by touch where you touch, like holding them.
const isAndroid = () => !!(S && S.agent && S.agent.os === 'android');
const TOUCH_DEFAULT = IS_PHONE ? 'direct' : 'trackpad';
const isTrackpad = () => !isAndroid() && prefs.get('touch', TOUCH_DEFAULT) === 'trackpad';
const pt = (t) => ({ clientX: t.clientX, clientY: t.clientY });

function sendMoveTo(t) {
  pendingMove = norm(t);
  flushMove();
}

// Direct touch: show where a tap / scroll landed, so a miss is visible.
function ripple(t, kind) {
  const ses = $('session'), sr = ses.getBoundingClientRect();
  const d = document.createElement('div');
  d.className = `touch-ripple${kind ? ` ${kind}` : ''}`;
  d.style.left = `${t.clientX - sr.left}px`;
  d.style.top = `${t.clientY - sr.top}px`;
  ses.append(d);
  setTimeout(() => d.remove(), 700);
}

// Two-finger scroll keeps going after a quick flick, slowing down, like
// scrolling on the phone itself. Any new touch stops it.
let fling = null;
function stopFling() {
  if (fling) cancelAnimationFrame(fling.raf);
  fling = null;
}
function startFling(vx, vy) {
  stopFling();
  if (Math.hypot(vx, vy) < 0.35) return; // px per ms: a slow lift just stops
  const f = { vx, vy, t: performance.now(), t0: performance.now(), raf: 0 };
  const step = (now) => {
    if (fling !== f || !S || !S.control) return;
    const dt = Math.min(50, now - f.t);
    f.t = now;
    sendWheel(f.vx * dt * 2, f.vy * dt * 2);
    const k = Math.pow(0.94, dt / 16);
    f.vx *= k; f.vy *= k;
    if (Math.hypot(f.vx, f.vy) < 0.04 || now - f.t0 > 3000) { fling = null; return; }
    f.raf = requestAnimationFrame(step);
  };
  fling = f;
  f.raf = requestAnimationFrame(step);
}

function clickAt(t, b) {
  if (!isTrackpad()) ripple(t, b === 2 ? 'right' : '');
  sendMoveTo(t);
  send({ t: 'md', b });
  send({ t: 'mu', b });
}

function clickCursor(b) {
  pendingMove = { x: S.tp.x, y: S.tp.y };
  flushMove();
  send({ t: 'md', b });
  send({ t: 'mu', b });
}

function touchCenter(list) {
  let x = 0, y = 0;
  for (const t of list) { x += t.clientX; y += t.clientY; }
  return { clientX: x / list.length, clientY: y / list.length };
}

function touchDist(list) {
  return Math.hypot(list[0].clientX - list[1].clientX, list[0].clientY - list[1].clientY);
}

// The local pointer drawn in touchpad mode: the one in the video lags behind.
// It sits outside the scrolling stage so it never makes the stage scroll further.
function placeCursor() {
  const on = !!(S && S.control && S.tpUsed && S.vw && isTrackpad());
  tpCursor.hidden = !on;
  if (!on) return;
  const r = canvas.getBoundingClientRect(), sr = $('session').getBoundingClientRect();
  tpCursor.style.transform = `translate(${r.left - sr.left + S.tp.x * r.width}px, ${r.top - sr.top + S.tp.y * r.height}px)`;
}
stage.addEventListener('scroll', placeCursor);

// Zoomed in: scroll the view so the pointer stays away from the edges.
function followCursor() {
  if (!S.zoom || S.zoom === 'fit') return;
  const px = canvas.offsetLeft + S.tp.x * canvas.offsetWidth;
  const py = canvas.offsetTop + S.tp.y * canvas.offsetHeight;
  const w = stage.clientWidth, h = stage.clientHeight, m = 0.18;
  if (px < stage.scrollLeft + w * m) stage.scrollLeft = px - w * m;
  else if (px > stage.scrollLeft + w * (1 - m)) stage.scrollLeft = px - w * (1 - m);
  if (py < stage.scrollTop + h * m) stage.scrollTop = py - h * m;
  else if (py > stage.scrollTop + h * (1 - m)) stage.scrollTop = py - h * (1 - m);
}

function moveTrackpad(dx, dy, dt) {
  const v = Math.hypot(dx, dy) / Math.max(dt, 8); // CSS px per ms
  const gain = 1 + 1.6 * Math.min(v, 1.5);
  S.tp.x = Math.min(1, Math.max(0, S.tp.x + (dx * gain) / canvas.offsetWidth));
  S.tp.y = Math.min(1, Math.max(0, S.tp.y + (dy * gain) / canvas.offsetHeight));
  const first = !pendingMove;
  pendingMove = { x: S.tp.x, y: S.tp.y };
  if (first) requestAnimationFrame(flushMove);
  followCursor();
  placeCursor();
}

// Pinch keeps the remote point first touched under the fingers' centre, so
// moving both fingers also pans.
function startPinch(list) {
  const c = touchCenter(list);
  const r = canvas.getBoundingClientRect();
  touch = {
    mode: 'two', t0: performance.now(), c0: c, last: c, d0: Math.max(1, touchDist(list)),
    scale0: canvas.offsetWidth / S.vw, ax: (c.clientX - r.left) / r.width, ay: (c.clientY - r.top) / r.height,
  };
}

function doPinch(list) {
  const c = touchCenter(list);
  const fit = Math.min(stage.clientWidth / S.vw, stage.clientHeight / S.vh);
  const s = Math.min(Math.max(touch.scale0 * touchDist(list) / touch.d0, fit), Math.max(3, fit));
  S.zoom = s <= fit * 1.03 ? 'fit' : String(+s.toFixed(3));
  fitCanvas();
  const sr = stage.getBoundingClientRect();
  stage.scrollLeft = canvas.offsetLeft + touch.ax * canvas.offsetWidth - (c.clientX - sr.left);
  stage.scrollTop = canvas.offsetTop + touch.ay * canvas.offsetHeight - (c.clientY - sr.top);
  placeCursor();
}

function endPinch() {
  if (S.agent) prefs.set(`zoom:${S.agent.id}`, S.zoom);
  syncZoomSelect();
}

const onStage = (e) => e.target === canvas || e.target === stage;

stage.addEventListener('touchstart', (e) => {
  if (!S || !onStage(e)) return;
  e.preventDefault();
  stopFling();
  if ($('session').classList.contains('tb-show')) hideToolbar();
  if (touch && touch.timer) clearTimeout(touch.timer);
  if (e.touches.length >= 2) {
    if (touch && touch.mode === 'drag') { flushMove(); send({ t: 'mu', b: 0 }); }
    if (S.vw) startPinch(e.touches);
    return;
  }
  if (S.control && isTrackpad() && !S.tpUsed) { S.tpUsed = true; placeCursor(); }
  const t = e.touches[0];
  touch = {
    mode: 'pending', start: pt(t), last: pt(t), lastT: e.timeStamp,
    timer: setTimeout(() => {
      if (!touch || touch.mode !== 'pending' || !S || !S.control) return;
      if (navigator.vibrate) navigator.vibrate(15);
      if (isTrackpad()) { touch.mode = 'hold'; return; } // right click on release, drag on move
      if (isAndroid()) { // finger stays down: the phone sees a long press (then a drag)
        touch.mode = 'drag';
        sendMoveTo(touch.start);
        send({ t: 'md', b: 0 });
        return;
      }
      touch.mode = 'hold'; // direct: right click on release, mouse drag on move
    }, 500),
  };
}, { passive: false });

stage.addEventListener('touchmove', (e) => {
  if (!S || !touch) return;
  e.preventDefault();
  if (e.touches.length >= 2) {
    if (touch.mode === 'two') {
      const c = touchCenter(e.touches);
      const moved = Math.hypot(c.clientX - touch.c0.clientX, c.clientY - touch.c0.clientY);
      const spread = Math.abs(touchDist(e.touches) - touch.d0);
      if (spread > 24 || (!S.control && (spread > 4 || moved > 4))) touch.mode = 'pinch';
      else if (moved > 12) {
        touch.mode = 'scroll';
        wheelRest = { dx: 0, dy: 0 };
        // Direct touch: scroll what is under the fingers. The wheel goes to the
        // window under the pointer, which was still where the last tap was (e.g.
        // Zalo's message pane, so its chat list never scrolled).
        if (S.control && !isTrackpad()) { sendMoveTo(touch.c0); ripple(touch.c0, 'scroll'); }
        touch.vx = touch.vy = 0;
        touch.lastT = e.timeStamp;
      }
    }
    if (touch.mode === 'pinch') doPinch(e.touches);
    else if (touch.mode === 'scroll') {
      const c = touchCenter(e.touches);
      // Fingers move up → content scrolls down (positive dy), like a trackpad.
      const dx = touch.last.clientX - c.clientX, dy = touch.last.clientY - c.clientY;
      sendWheel(dx * 2, dy * 2);
      const dt = Math.max(1, e.timeStamp - touch.lastT);
      touch.vx = 0.6 * (dx / dt) + 0.4 * touch.vx; // px per ms, smoothed
      touch.vy = 0.6 * (dy / dt) + 0.4 * touch.vy;
      touch.lastT = e.timeStamp;
      touch.last = c;
    }
    return;
  }
  const t = pt(e.touches[0]);
  const far = Math.hypot(t.clientX - touch.start.clientX, t.clientY - touch.start.clientY) >= 8;
  const dx = t.clientX - touch.last.clientX, dy = t.clientY - touch.last.clientY, dt = e.timeStamp - touch.lastT;
  touch.last = t;
  touch.lastT = e.timeStamp;
  if (!S.control) { // view-only: pan
    if (touch.mode === 'pending' && far) { clearTimeout(touch.timer); touch.mode = 'pan'; }
    if (touch.mode === 'pan') { stage.scrollLeft -= dx; stage.scrollTop -= dy; }
    return;
  }
  if (isTrackpad()) {
    if (touch.mode === 'pending' && far) { clearTimeout(touch.timer); touch.mode = 'move'; }
    else if (touch.mode === 'hold' && far) { touch.mode = 'drag'; clickCursorDown(); }
    if (touch.mode === 'move' || touch.mode === 'drag') moveTrackpad(dx, dy, dt);
    return;
  }
  // Direct: a drag pans the view; a drag after a long press drags the mouse.
  // Android: a swipe is a swipe on the phone, as before.
  if (touch.mode === 'pending' && far) { clearTimeout(touch.timer); touch.mode = isAndroid() ? 'hold' : 'pan'; }
  if (touch.mode === 'pan') { stage.scrollLeft -= dx; stage.scrollTop -= dy; return; }
  if (touch.mode === 'hold' && far) {
    touch.mode = 'drag';
    sendMoveTo(touch.start);
    send({ t: 'md', b: 0 });
  }
  if (touch.mode === 'drag') {
    const first = !pendingMove;
    pendingMove = norm(t);
    if (first) requestAnimationFrame(flushMove);
  }
}, { passive: false });

function clickCursorDown() {
  pendingMove = { x: S.tp.x, y: S.tp.y };
  flushMove();
  send({ t: 'md', b: 0 });
}

stage.addEventListener('touchend', (e) => {
  if (!S || !touch) return;
  e.preventDefault();
  if (touch.timer) clearTimeout(touch.timer);
  if (touch.mode === 'scroll') { // lifted while moving: keep scrolling a little
    if (S.control && e.timeStamp - touch.lastT < 80) startFling(touch.vx, touch.vy);
    touch.mode = 'done';
  }
  if (touch.mode === 'two') { // two-finger tap = right click
    if (S.control && performance.now() - touch.t0 < 350) { if (isTrackpad()) clickCursor(2); else clickAt(touch.c0, 2); }
    touch.mode = 'done';
  }
  if (e.touches.length > 0) return;
  if (touch.mode === 'pending') {
    if (!S.control) nudgeMode();
    else if (isTrackpad()) { clickCursor(0); S.editAt = { ...S.tp }; }
    else { clickAt(touch.start, 0); S.editAt = norm(touch.start); }
    if (S.control) { S.tapAt = { ...S.editAt }; S.caretOk = null; setPreview(''); } // another field: a new line
  } else if (touch.mode === 'hold') { if (isTrackpad()) clickCursor(2); else clickAt(touch.start, 2); }
  else if (touch.mode === 'drag') { flushMove(); send({ t: 'mu', b: 0 }); }
  else if (touch.mode === 'pinch') endPinch();
  touch = null;
}, { passive: false });

stage.addEventListener('touchcancel', () => {
  if (!touch) return;
  if (touch.mode === 'drag') send({ t: 'mu', b: 0 });
  if (touch.mode === 'pinch') endPinch();
  if (touch.timer) clearTimeout(touch.timer);
  touch = null;
});

// Android phones (the RemoteDesk app): ◁ ○ ▢ and shortcuts under the screen.
// A button there is a deliberate action, so it also turns control on.
function renderAndroid() {
  const on = isAndroid();
  $('android-nav').hidden = !on;
  $('sel-touch').hidden = !IS_TOUCH || on;
  fitCanvas();
}

for (const b of $('android-nav').querySelectorAll('button')) {
  b.onclick = () => {
    if (!S) return;
    if (!S.control) setControl(true);
    if (b.dataset.nav) send({ t: 'nav', k: b.dataset.nav });
    else if (b.dataset.pkg) send({ t: 'launch', pkg: b.dataset.pkg });
    $('stage').focus();
  };
}

// One-time help for the touch gestures (also ⋯ → ❔).
const HINTS = {
  trackpad: 'Kéo 1 ngón: di chuột\nChạm: click · Chạm 2 lần: double-click\nChạm 2 ngón hoặc giữ: click phải\nGiữ rồi kéo: kéo thả\n2 ngón kéo: cuộn\nChụm / mở 2 ngón: zoom',
  direct: 'Kéo 1 ngón: di chuyển màn hình\nChạm: click tại chỗ chạm (ô chữ → bàn phím)\nGiữ: click phải · Giữ rồi kéo: kéo thả / bôi đen\n2 ngón kéo: cuộn (vuốt nhanh rồi thả: cuộn trôi tiếp)\nChụm / mở 2 ngón: zoom\n⌘ / Ctrl trên thanh công cụ: hàng phím tắt (Chép, Dán, Esc, mũi tên…)\nBấm nút nhỏ: zoom to ra, hoặc Touchpad (⋯ → ☝).',
  android: 'Chạm, giữ, vuốt như cầm điện thoại\n2 ngón kéo: cuộn\nChụm / mở 2 ngón: zoom\n◁ ○ ▢ dưới màn hình: Back, Home, ứng dụng gần đây',
};

function showTouchHint() {
  const mode = isAndroid() ? 'android' : isTrackpad() ? 'trackpad' : 'direct';
  $('touch-hint-body').textContent = HINTS[mode];
  $('touch-hint').hidden = false;
  prefs.set(`hint:${mode}`, true);
}

function maybeTouchHint() {
  if (IS_TOUCH && S && S.control && !prefs.get(`hint:${isAndroid() ? 'android' : isTrackpad() ? 'trackpad' : 'direct'}`, false)) showTouchHint();
}

$('touch-hint-ok').onclick = () => { $('touch-hint').hidden = true; stage.focus(); };
$('btn-help').onclick = showTouchHint;

$('sel-touch').hidden = !IS_TOUCH;
$('btn-help').hidden = !IS_TOUCH;
$('sel-touch').value = prefs.get('touch', TOUCH_DEFAULT);
$('sel-touch').onchange = (e) => {
  prefs.set('touch', e.target.value);
  placeCursor();
  maybeTouchHint();
  stage.focus();
};

// On-screen keyboard: a hidden textarea brings up the phone keyboard. Typed
// characters become physical key presses (US layout), so the remote IME
// (Telex/Unikey) still works; anything not on a US keyboard (e.g. "ệ" from the
// phone's Vietnamese keyboard) is pasted through the clipboard instead.
const US_KEYS = (() => {
  const m = {};
  for (const c of 'abcdefghijklmnopqrstuvwxyz') { m[c] = ['Key' + c.toUpperCase()]; m[c.toUpperCase()] = ['Key' + c.toUpperCase(), 1]; }
  '1234567890'.split('').forEach((d, i) => { m[d] = ['Digit' + d]; m['!@#$%^&*()'[i]] = ['Digit' + d, 1]; });
  const pairs = { '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash',
    ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '`': 'Backquote' };
  const shifted = { '_': 'Minus', '+': 'Equal', '{': 'BracketLeft', '}': 'BracketRight', '|': 'Backslash',
    ':': 'Semicolon', '"': 'Quote', '<': 'Comma', '>': 'Period', '?': 'Slash', '~': 'Backquote' };
  for (const [c, k] of Object.entries(pairs)) m[c] = [k];
  for (const [c, k] of Object.entries(shifted)) m[c] = [k, 1];
  Object.assign(m, { ' ': ['Space'], '\n': ['Enter'], '’': ['Quote'], '‘': ['Quote'], '“': ['Quote', 1], '”': ['Quote', 1] });
  return m;
})();

function pressCombo(mods, code) {
  for (const c of mods) send({ t: 'kd', c });
  send({ t: 'kd', c: code });
  send({ t: 'ku', c: code });
  for (const c of [...mods].reverse()) send({ t: 'ku', c });
}

// Typed keys pick up the Ctrl/Alt/⌘/⇧ armed on the key row.
function tapKey(code, shift) {
  const mods = takeMods();
  if (shift && !mods.includes('ShiftLeft')) mods.push('ShiftLeft');
  pressCombo(mods, code);
}

function pasteText(text) {
  if (!S || !text) return;
  const mod = S.agent && S.agent.os === 'darwin' ? 'MetaLeft' : 'ControlLeft';
  S.lastClip = text;
  send({ t: 'clip', text });
  send({ t: 'kd', c: mod }); send({ t: 'kd', c: 'KeyV' }); send({ t: 'ku', c: 'KeyV' }); send({ t: 'ku', c: mod });
}

function typeText(text) {
  let pending = '';
  for (const ch of text) {
    const k = US_KEYS[ch];
    if (!k) { pending += ch; continue; }
    if (pending) { pasteText(pending); pending = ''; }
    tapKey(k[0], !!k[1]);
  }
  if (pending) pasteText(pending);
}

// The phone keyboard types into a real (hidden) textarea and every change is
// mirrored to the remote as Backspaces + new text. The keyboard must see what
// was typed: Vietnamese Telex/VNI turns "aa" into "â" by replacing the text
// before the caret (or composes it as marked text), which an always-empty
// field cancelled. Invisible padding keeps Backspace working once the field is
// "empty": iOS sends no delete at all when there is nothing to delete.
const vkb = $('vkb');
const VKB_PAD = '\u200b'.repeat(8);
let vkbPrev = VKB_PAD, vkbComposing = false;

// Windows reports no usable caret, so the remote view cannot follow what is
// typed: show the line being typed at the top of the screen instead.
const vkbPreview = $('vkb-preview');
let previewText = '';
function setPreview(t) {
  previewText = t.length > 400 ? t.slice(-400) : t;
  const on = !!previewText && document.activeElement === vkb && isWinAgent();
  vkbPreview.hidden = !on;
  if (on) vkbPreview.textContent = previewText.length > 140 ? '…' + previewText.slice(-140) : previewText;
}


function vkbReset() {
  vkb.value = VKB_PAD;
  vkbPrev = VKB_PAD;
  try { vkb.setSelectionRange(VKB_PAD.length, VKB_PAD.length); } catch (_) {}
}

// Inserted text: plain ASCII as keys (they pick up the armed Ctrl/⌘ on the
// key row), anything else as Unicode text; agents older than 0.3.1 paste it.
function vkbType(text) {
  if (!text) return;
  if (!agentTypesText()) { typeText(text); return; }
  let run = '';
  const flush = () => { if (run) { send({ t: 'txt', text: run }); run = ''; } };
  for (const ch of text) {
    const k = US_KEYS[ch];
    if (k && ch !== '\n') { flush(); tapKey(k[0], !!k[1]); continue; }
    if (ch === '\n') { flush(); tapKey('Enter'); continue; }
    run += ch;
    if (run.length >= 60) flush(); // the agent takes at most 64 per message
  }
  flush();
}

vkb.addEventListener('beforeinput', (e) => {
  if (!S) return;
  if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
    e.preventDefault();
    tapKey('Enter');
    setPreview('');
    if (!vkbComposing) vkbReset();
  }
});

vkb.addEventListener('input', () => {
  if (!S) { vkbPrev = vkb.value; return; }
  const a = [...vkbPrev], b = [...vkb.value];
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  for (let i = p; i < a.length; i++) tapKey('Backspace'); // padding counts too: text typed before the reset
  const ins = b.slice(p).join('').replace(/\u200b/g, '');
  vkbType(ins);
  const kept = [...previewText];
  setPreview(kept.slice(0, Math.max(0, kept.length - (a.length - p))).join('') + ins);
  vkbPrev = vkb.value;
  if (vkbComposing) return;
  // Refill the padding once it is used up, and keep the field short.
  const text = vkb.value.replace(/\u200b/g, '');
  if (!text ? vkb.value !== VKB_PAD : vkb.value.length > 200) vkbReset();
});
vkb.addEventListener('compositionstart', () => { vkbComposing = true; });
vkb.addEventListener('compositionend', () => { vkbComposing = false; setTimeout(() => { if (!vkbComposing && vkb.value.length > 200) vkbReset(); }, 0); });
// The remote caret is at the end of what was typed: keep ours there too
// (iOS's space-bar trackpad would otherwise edit the middle of the buffer).
document.addEventListener('selectionchange', () => {
  if (document.activeElement !== vkb || vkbComposing) return;
  const n = vkb.value.length;
  if (vkb.selectionStart !== n || vkb.selectionEnd !== n) vkb.setSelectionRange(n, n);
});

// Keys that edit text go through the textarea above. Shortcuts and
// navigation keys (an iPad's hardware keyboard) go to the window listeners.
const VKB_NAV = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Escape', 'Tab', 'Home', 'End', 'PageUp', 'PageDown']);
vkb.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || VKB_NAV.has(e.key) || /^F\d+$/.test(e.key)) return;
  e.stopPropagation();
});
vkb.addEventListener('keypress', (e) => { if (!e.ctrlKey && !e.metaKey && !e.altKey) e.stopPropagation(); });
vkb.addEventListener('keyup', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || VKB_NAV.has(e.key) || /^F\d+$/.test(e.key)) return;
  if (!S || !S.pressed.has(physCode(e))) e.stopPropagation();
});

$('btn-kb').onclick = () => {
  if (!S || !S.control) { nudgeMode(); return; }
  if (keyboardShown()) { vkb.blur(); stage.focus(); } else { vkb.blur(); vkb.focus(); }
};

// Key row above the phone keyboard. A modifier tap arms it for the next key;
// a double tap locks it until tapped again. Arrows etc. repeat while held.
const keyrow = $('keyrow');
const armed = new Map(); // code → { lock, at }

function renderMods() {
  for (const b of keyrow.querySelectorAll('[data-mod]')) {
    const a = armed.get(b.dataset.mod);
    b.classList.toggle('armed', !!a && !a.lock);
    b.classList.toggle('locked', !!a && a.lock);
  }
}

function toggleMod(code) {
  const a = armed.get(code);
  if (!a) armed.set(code, { lock: false, at: performance.now() });
  else if (!a.lock && performance.now() - a.at < 400) a.lock = true;
  else armed.delete(code);
  renderMods();
}

function takeMods() {
  const list = [...armed.keys()];
  for (const [c, a] of armed) if (!a.lock) armed.delete(c);
  if (list.length) renderMods();
  return list;
}

let keyRepeat = null;
function stopKeyRepeat() {
  if (!keyRepeat) return;
  clearTimeout(keyRepeat.wait);
  clearInterval(keyRepeat.every);
  keyRepeat = null;
}

keyrow.addEventListener('pointerdown', (e) => {
  const b = e.target.closest('button');
  e.preventDefault(); // keep focus (and the phone keyboard) on the textarea
  if (!b) return;
  if (b.dataset.act === 'hide') {
    if (document.activeElement === vkb) { vkb.blur(); stage.focus(); } else setKeysPinned(false);
    return;
  }
  if (!S || !S.control) { nudgeMode(); return; }
  if (b.dataset.mod) { toggleMod(b.dataset.mod); return; }
  if (b.dataset.sc) { pressShortcut(b.dataset.sc); return; }
  const code = b.dataset.k, mods = takeMods();
  pressCombo(mods, code);
  stopKeyRepeat();
  const r = { every: null };
  r.wait = setTimeout(() => { r.every = setInterval(() => pressCombo(mods, code), 70); }, 400);
  keyRepeat = r;
});
for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) keyrow.addEventListener(ev, stopKeyRepeat);
// No focus change and no ghost click: the key already fired on pointerdown.
keyrow.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
keyrow.addEventListener('mousedown', (e) => e.preventDefault());

// The shortcut row: the same action whatever the remote OS (⌘ on a Mac, Ctrl on Windows).
const SHORTCUTS = {
  copy: 'KeyC', cut: 'KeyX', paste: 'KeyV', undo: 'KeyZ', all: 'KeyA', find: 'KeyF', close: 'KeyW', switch: 'Tab',
};
function pressShortcut(name) {
  const mac = S.agent && S.agent.os === 'darwin';
  const base = name === 'switch' ? (mac ? 'MetaLeft' : 'AltLeft') : (mac ? 'MetaLeft' : 'ControlLeft');
  const mods = takeMods().filter((c) => c !== base);
  pressCombo([base, ...mods], SHORTCUTS[name]);
}

// ⌘ in the toolbar (phones): the key rows stay under the screen without the keyboard.
function keysPinned() { return !!(S && S.control && IS_TOUCH && !isAndroid() && prefs.get('keysPinned', false)); }
function setKeysPinned(on) {
  prefs.set('keysPinned', on);
  renderKeyRow();
}
function renderKeyRow() {
  const mac = !!(S && S.agent && S.agent.os === 'darwin');
  const btn = $('btn-keys');
  btn.hidden = !IS_TOUCH || !S || !S.agent || isAndroid();
  btn.textContent = mac ? '⌘' : 'Ctrl';
  btn.classList.toggle('on', prefs.get('keysPinned', false));
  $('sc-switch').textContent = mac ? '⌘Tab' : 'Alt+Tab';
  fitToKeyboard();
}
$('btn-keys').onclick = () => {
  if (!S || !S.control) { nudgeMode(); return; }
  setKeysPinned(!prefs.get('keysPinned', false));
};

// While the phone keyboard is up, fit the session into what is left of the
// screen (visualViewport) so the keyboard does not cover the remote screen.
function fitToKeyboard() {
  const ses = $('session'), vv = window.visualViewport;
  const open = document.activeElement === vkb;
  const was = keyrow.hidden;
  keyrow.hidden = !open && !keysPinned();
  $('keyrow-sc').hidden = open; // with the keyboard up, room for one row only
  if (was !== keyrow.hidden && !open) setTimeout(fitCanvas, 0);
  if (!open || !vv) { ses.style.top = ses.style.height = ses.style.bottom = ses.style.minHeight = ses.style.paddingBottom = ''; return; }
  ses.style.minHeight = '0'; // .screen's min-height: 100% would keep it full height behind the keyboard
  ses.style.paddingBottom = '0'; // the home-indicator inset is under the keyboard now: no gap above it
  ses.style.top = `${vv.offsetTop}px`;
  // The iOS app reports the keyboard itself: there visualViewport keeps the full height.
  ses.style.height = `${Math.max(120, Math.min(vv.height, innerHeight - nativeKbHeight() - vv.offsetTop))}px`;
  ses.style.bottom = 'auto';
  setTimeout(revealEdit, 60); // once the stage has its new size
}
vkb.addEventListener('focus', () => { $('kb-offer').hidden = true; vkbComposing = false; vkbReset(); setPreview(''); fitToKeyboard(); });
vkb.addEventListener('blur', () => { setPreview(''); stopKeyRepeat(); armed.clear(); renderMods(); fitToKeyboard(); restoreKbZoom(); });

// Typing on a phone: zoom to readable text and keep the field being typed in
// (the agent's caret, else the last tap) just above the keyboard. The zoom
// from before comes back when the keyboard closes.
const KB_SCALE = 0.75; // CSS px per remote px: small UI text stays legible

function isWinAgent() { return !!(S && S.agent && S.agent.os === 'windows'); }

// That 0.75 suits a Retina Mac (2 pixels per point). A Windows screen at 100%
// has 1 pixel per point: a moderate fixed zoom, less for high-DPI screens.
function kbScale() {
  if (!isWinAgent()) return KB_SCALE;
  const d = S.screens && S.screens[S.screen];
  const px = (d && d.w) || S.vw;
  const dpi = px >= 3000 ? 2 : px >= 2400 ? 1.5 : 1;
  return 1.2 / dpi;
}


function revealEdit() {
  if (!S || !S.vw || !S.editAt || document.activeElement !== vkb) return;
  if (!S.kbSaved) S.kbSaved = { zoom: S.zoom, left: stage.scrollLeft, top: stage.scrollTop };
  const fit = Math.min(stage.clientWidth / S.vw, stage.clientHeight / S.vh);
  const want = Math.max(fit, kbScale());
  if (canvas.offsetWidth / S.vw < want * 0.98) {
    S.zoom = String(+want.toFixed(3));
    fitCanvas();
    syncZoomSelect();
  }
  // Text grows to the right: on Windows (no caret to follow) leave most of the view for it.
  stage.scrollLeft = canvas.offsetLeft + S.editAt.x * canvas.offsetWidth - stage.clientWidth * (isWinAgent() ? 0.12 : 0.3);
  stage.scrollTop = canvas.offsetTop + S.editAt.y * canvas.offsetHeight - stage.clientHeight * 0.45;
  placeCursor();
}

function restoreKbZoom() {
  const k = S && S.kbSaved;
  if (!k) return;
  S.kbSaved = null;
  S.zoom = k.zoom;
  fitCanvas();
  syncZoomSelect();
  stage.scrollLeft = k.left;
  stage.scrollTop = k.top;
  placeCursor();
}

// A click landed in a text field: open the keyboard. iOS only opens it from
// a tap, so the web page offers a button; the iOS app can open it directly.
let kbOfferTimer = null;
function onEdit(m) {
  if (S && m.x != null) { // also where desktop composition shows
    // Chrome/Edge/Electron on Windows keep a placeholder caret (often the
    // window's top-left): after a tap, a caret far from the tap is ignored
    // until the next tap, so the field tapped is what the keyboard reveals.
    const tap = S.tapAt;
    if (m.click && tap) S.caretOk = Math.abs(m.y - tap.y) < 0.12 && Math.abs(m.x - tap.x) < 0.6;
    // Windows: the caret reported while typing does not follow the text
    // (Chromium's stays at the field's start or the pointer), and following
    // it dragged the view left, away from what was typed: keep the view.
    const winTyping = !m.click && tap && isWinAgent();
    if ((!tap || S.caretOk) && !winTyping) S.editAt = { x: m.x, y: m.y };
    if (winTyping) return;
  }
  if (!IS_TOUCH || !S || !S.control) return;
  const offer = $('kb-offer');
  if (document.activeElement === vkb) { if (m.on) revealEdit(); return; }
  if (!m.click) return;
  clearTimeout(kbOfferTimer);
  if (!m.on) { offer.hidden = true; return; }
  if (window.rdNative && window.rdNative.autoKeyboard) {
    vkb.focus();
    if (window.rdNative.showKeyboard) window.rdNative.showKeyboard();
    // iOS may still refuse a keyboard that no tap asked for: then offer the button.
    setTimeout(() => { if (!keyboardShown()) showKbOffer(); }, 700);
    return;
  }
  showKbOffer();
}

// The on-screen keyboard is up when the visual viewport lost a keyboard's height.
function keyboardShown() {
  const vv = window.visualViewport;
  return document.activeElement === vkb && (nativeKbHeight() > 100 || window.rdKeyboardOpen === true
    || (!!vv && vv.height < window.innerHeight - 120));
}

function nativeKbHeight() { return (window.rdNative && window.rdNative.kbEvents && window.rdKeyboardHeight) || 0; }

function showKbOffer() {
  clearTimeout(kbOfferTimer);
  $('kb-offer').hidden = false;
  kbOfferTimer = setTimeout(() => { $('kb-offer').hidden = true; }, 6000);
}

// Blur first: focus() on an already focused field does not bring the keyboard back.
$('kb-offer').onclick = () => {
  $('kb-offer').hidden = true; vkb.blur(); vkb.focus();
  if (window.rdNative && window.rdNative.showKeyboard) window.rdNative.showKeyboard();
};
window.addEventListener('rdkeyboard', fitToKeyboard);
if (window.visualViewport) {
  visualViewport.addEventListener('resize', fitToKeyboard);
  visualViewport.addEventListener('scroll', fitToKeyboard);
}

// ---------------------------------------------------------------- keyboard

const SWAP = { ControlLeft: 'MetaLeft', MetaLeft: 'ControlLeft', ControlRight: 'MetaRight', MetaRight: 'ControlRight' };

function mapCode(code) {
  return $('chk-swap').checked && SWAP[code] ? SWAP[code] : code;
}

// Agent 0.3.1+ types {t:'txt'} as Unicode characters.
function agentTypesText() {
  return !!(S && S.agent && (S.agent.os === 'android' || verAtLeast(S.agent.ver, '0.3.1')));
}

// Keys injected without a scancode (Unikey/EVKey's Backspaces, Shift+←) arrive
// with an empty code: recover it from the key name.
const NAMED_KEYS = new Set(['Backspace', 'Delete', 'Enter', 'Tab', 'Escape', 'Home', 'End',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
function physCode(e) {
  if (e.code) return e.code;
  if (!agentTypesText()) return ''; // older agents: as before, no text path to pair with
  if (NAMED_KEYS.has(e.key)) return e.key;
  if (e.key === 'Shift') return 'ShiftLeft';
  return '';
}

function keyTargetIsUi(e) {
  const t = e.target;
  return t && (t.tagName === 'SELECT' || t.tagName === 'INPUT' || t.tagName === 'BUTTON') && $('toolbar').contains(t);
}

function releaseAll() {
  if (!S) return;
  S.pressed.clear();
  send({ t: 'ra' });
}

// ⌘V / Ctrl+V: the keydown is not cancelled, so the browser fires "paste" with
// our clipboard. Files are uploaded and pasted on the remote side (files.js);
// text goes to the remote clipboard before the V lands. Browsers that fire no
// paste event here fall back to reading the clipboard.
function pasteViaClipboardApi() {
  const code = S.pasteKey;
  S.pasteKey = null;
  clearTimeout(S.pasteTimer);
  if (navigator.clipboard && navigator.clipboard.readText) {
    S.gate = S.gate.then(async () => {
      try {
        const text = await Promise.race([navigator.clipboard.readText(), new Promise((_, rej) => setTimeout(rej, 1500))]);
        if (text && text !== S.lastClip) { S.lastClip = text; sendInput({ t: 'clip', text }); }
      } catch { /* permission denied or timeout: paste whatever the remote has */ }
    });
  }
  S.pressed.set('KeyV', code);
  send({ t: 'kd', c: code });
}

window.addEventListener('paste', (e) => {
  if (!S || !S.control || !S.pasteKey) return;
  e.preventDefault();
  clearTimeout(S.pasteTimer);
  const code = S.pasteKey;
  S.pasteKey = null;
  const img = pastedImage(e.clipboardData);
  if (img) { // a screenshot: image clipboard on the remote machine, then the paste keys
    S.gate = S.gate.then(() => sendClipImage(img)).catch(() => {});
    S.pressed.set('KeyV', code);
    send({ t: 'kd', c: code });
    return;
  }
  if (handlePasteEvent(e)) { S.swallowKeyUp = code; return; } // files.js sends the keystroke when done
  const text = e.clipboardData && e.clipboardData.getData('text/plain');
  if (text && text !== S.lastClip) { S.lastClip = text; send({ t: 'clip', text }); }
  S.pressed.set('KeyV', code);
  send({ t: 'kd', c: code });
});

// A keyup the page never sees (focus moved, OS shortcut, swallowed by the
// browser) leaves the key held on the remote: a stuck Ctrl turns every scroll
// into Ctrl+wheel there, i.e. zoom. Every input event carries the real modifier
// state, so release whatever the browser says is no longer down.
const MOD_FLAG = {
  ControlLeft: 'ctrlKey', ControlRight: 'ctrlKey', MetaLeft: 'metaKey', MetaRight: 'metaKey',
  AltLeft: 'altKey', AltRight: 'altKey', ShiftLeft: 'shiftKey', ShiftRight: 'shiftKey',
};
function syncModifiers(e) {
  if (!S || !S.control || !S.pressed.size) return;
  for (const [phys, c] of S.pressed) {
    if (MOD_FLAG[phys] && !e[MOD_FLAG[phys]]) { S.pressed.delete(phys); send({ t: 'ku', c }); }
  }
}

window.addEventListener('keydown', (e) => {
  if (e.target === ime && (e.isComposing || e.keyCode === 229)) return; // the input method's
  const phys = physCode(e);
  if (!S || !S.control || keyTargetIsUi(e) || !phys) return;
  // A character the keyboard layout or a typing tool (EVKey/GoTiengViet on a
  // Mac post "à" on keycode 0 = A) put on this key: type it, not the key.
  // Android has no key injection: every printable character goes as text there.
  if (agentTypesText() && !e.ctrlKey && !e.metaKey && !e.altKey && [...e.key].length === 1 && (e.key > '~' || (isAndroid() && e.key >= ' '))) {
    e.preventDefault();
    send({ t: 'txt', text: e.key });
    return;
  }
  syncModifiers(e);
  const code = mapCode(phys);
  if (phys === 'KeyV' && (e.ctrlKey || e.metaKey) && !e.repeat) {
    S.pasteKey = code;
    S.pasteTimer = setTimeout(() => { if (S && S.pasteKey) pasteViaClipboardApi(); }, 50);
    return;
  }
  e.preventDefault();
  if (phys === 'CapsLock') { send({ t: 'kd', c: code }); send({ t: 'ku', c: code }); return; }
  S.pressed.set(phys, code);
  send({ t: 'kd', c: code });
});

// Characters with no physical key: Unikey/EVKey answer a Telex/VNI key with
// Backspaces (real keys, sent above) plus a Unicode character (VK_PACKET),
// whose keydown has an empty code and is skipped there. Its keypress still
// carries the character: send it as text so "ò", "ạ", ... reach the remote.
window.addEventListener('keypress', (e) => {
  if (!S || !S.control || keyTargetIsUi(e) || e.code || e.ctrlKey || e.metaKey || !agentTypesText()) return;
  if (!e.key || [...e.key].length !== 1 || e.key < ' ') return;
  e.preventDefault();
  send({ t: 'txt', text: e.key });
});

// Desktop viewers: an input method (macOS Vietnamese/Telex, Windows IME...)
// only composes in a text field, never on the stage, so the remote got raw
// "vaof". While controlling, a hidden textarea holds the focus instead of the
// stage: plain keys still go out as keys (the keydown above cancels them), and
// what the input method commits goes out as text.
const ime = document.createElement('textarea');
ime.className = 'ime';
for (const [k, v] of Object.entries({ autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', tabindex: '-1', 'aria-hidden': 'true' })) ime.setAttribute(k, v);
// Outside the stage and fixed: typing scrolls the caret's field into view,
// and inside the stage that dragged the zoomed screen back to its top-left.
document.body.appendChild(ime);

function imeWanted() {
  return !IS_TOUCH && !!S && S.control && agentTypesText();
}

stage.addEventListener('focus', () => { if (imeWanted()) ime.focus({ preventScroll: true }); });

// The word being composed (macOS Telex shows nothing remotely until it is
// committed) floats over the remote caret, else where the user last clicked.
const imeShow = document.createElement('div');
imeShow.className = 'ime-show';
imeShow.hidden = true;
stage.appendChild(imeShow);
// The hidden field follows the caret too, so the input method's own popups
// (candidates, accents) open there. Clamped: fixed, it never scrolls anything.
function placeIme() {
  const at = S && (S.editAt || S.clickAt);
  if (!at) return;
  const r = canvas.getBoundingClientRect();
  ime.style.left = `${Math.min(innerWidth - 2, Math.max(0, r.left + at.x * r.width))}px`;
  ime.style.top = `${Math.min(innerHeight - 2, Math.max(0, r.top + at.y * r.height))}px`;
}
ime.addEventListener('compositionstart', placeIme);
ime.addEventListener('compositionupdate', (e) => {
  const at = S && (S.editAt || S.clickAt);
  if (!e.data || !at) { imeShow.hidden = true; return; }
  imeShow.textContent = e.data;
  imeShow.style.left = `${canvas.offsetLeft + at.x * canvas.offsetWidth}px`;
  imeShow.style.top = `${canvas.offsetTop + at.y * canvas.offsetHeight}px`;
  imeShow.hidden = false;
});
ime.addEventListener('compositionend', (e) => {
  imeShow.hidden = true;
  if (e.data && S && S.control) send({ t: 'txt', text: e.data });
  ime.value = '';
});
ime.addEventListener('blur', () => { imeShow.hidden = true; });
ime.addEventListener('beforeinput', (e) => {
  if (e.isComposing || e.inputType === 'insertCompositionText') return; // the input method's own
  e.preventDefault();
  if (e.inputType === 'insertText' && e.data && S && S.control) send({ t: 'txt', text: e.data });
});

window.addEventListener('keyup', (e) => {
  // A key pressed on the screen and released over the toolbar still goes up.
  const phys = physCode(e);
  if (!S || !S.control || !phys || (keyTargetIsUi(e) && !S.pressed.has(phys))) return;
  // Keys the input method or the text path took never went down on the remote.
  if (e.target === ime && !S.pressed.has(phys) && phys !== 'CapsLock') return;
  e.preventDefault();
  const code = S.pressed.get(phys) || mapCode(phys); // as sent, even if ⌘/Ctrl swap changed since
  if (S.pasteKey === code) pasteViaClipboardApi(); // released before any paste event
  if (S.swallowKeyUp === code) { S.swallowKeyUp = null; return; }
  if (phys === 'CapsLock') { send({ t: 'kd', c: code }); send({ t: 'ku', c: code }); return; }
  S.pressed.delete(phys);
  send({ t: 'ku', c: code });
  // macOS browsers swallow keyup for keys released while ⌘ is held.
  if (IS_MAC_VIEWER && (e.code === 'MetaLeft' || e.code === 'MetaRight')) {
    for (const [phys, c] of [...S.pressed]) { S.pressed.delete(phys); send({ t: 'ku', c }); }
  }
});

window.addEventListener('blur', releaseAll);
document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });

// ---------------------------------------------------------------- toolbar

$('btn-back').onclick = () => { location.hash = '#/'; };

// View-only ⇄ control. Leaving control releases any held keys/buttons first.
function updateMode() {
  const on = !!(S && S.control);
  const b = $('btn-mode');
  if (COMPACT.matches) b.textContent = on ? '🖱 Điều khiển' : '👁 Xem';
  else b.textContent = on ? '🖱 Đang điều khiển' : '👁 Chỉ xem';
  b.title = on ? 'Bấm để chuyển về chỉ xem' : 'Bấm để điều khiển chuột / bàn phím';
  b.classList.toggle('on', on);
  canvas.classList.toggle('view-only', !on);
}

function setControl(on) {
  if (!S) return;
  if (!on && S.control) {
    if (touch && touch.mode === 'drag') send({ t: 'mu', b: 0 });
    releaseAll();
    touch = null;
  }
  S.control = on;
  stopFling();
  updateMode();
  renderInputWarn();
  renderKeyRow();
  nativeKeys();
  placeCursor();
  if (!on && document.activeElement === vkb) vkb.blur();
  stage.focus();
  if (on) maybeTouchHint();
}

function nudgeMode() {
  const b = $('btn-mode');
  b.classList.remove('pulse');
  void b.offsetWidth; // restart the animation
  b.classList.add('pulse');
}

$('btn-mode').onclick = () => setControl(!(S && S.control));
COMPACT.addEventListener('change', updateMode);

// ⋯ menu (phone-sized windows): closes after a choice or a tap elsewhere.
const tbExtra = $('tb-extra');
const closeMenu = () => tbExtra.classList.remove('open');
$('btn-more').onclick = () => { tbExtra.classList.toggle('open'); keepToolbar(); };
document.addEventListener('pointerdown', (e) => {
  if (tbExtra.classList.contains('open') && !tbExtra.contains(e.target) && e.target !== $('btn-more')) closeMenu();
}, true);
tbExtra.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT') closeMenu(); });
tbExtra.addEventListener('click', (e) => { if (e.target.closest('button')) closeMenu(); });

// Phone in landscape (or fullscreen on a touch screen): the toolbar slides
// away to leave the whole height to the remote screen; ▾ brings it back.
const SHORT = matchMedia('(max-height: 500px)');
let tbTimer = null;
function updateTbAuto() {
  const auto = SHORT.matches || (!!document.fullscreenElement && IS_TOUCH);
  $('session').classList.toggle('tb-auto', auto);
  $('tb-handle').hidden = !auto;
  closeMenu();
  if (!auto) $('session').classList.remove('tb-show');
}
function keepToolbar() {
  clearTimeout(tbTimer);
  tbTimer = setTimeout(hideToolbar, 5000);
}
function hideToolbar() {
  const el = document.activeElement; // a native <select> picker may still be open
  if (tbExtra.classList.contains('open') || (el && el.tagName === 'SELECT' && $('toolbar').contains(el))) { keepToolbar(); return; }
  clearTimeout(tbTimer);
  $('session').classList.remove('tb-show');
}
$('tb-handle').onclick = () => { $('session').classList.add('tb-show'); keepToolbar(); };
$('toolbar').addEventListener('pointerdown', keepToolbar);
SHORT.addEventListener('change', updateTbAuto);
document.addEventListener('fullscreenchange', updateTbAuto);
updateTbAuto();

$('sel-zoom').onchange = (e) => { setZoom(e.target.value); stage.focus(); };

$('sel-quality').onchange = (e) => {
  prefs.set('quality', e.target.value);
  if (S) { S.aq = { level: 1, bad: 0, good: 0, changed: performance.now() }; }
  sendNow({ t: 'cfg', ...currentQuality() });
  stage.focus();
};

$('chk-p2p').onchange = (e) => {
  prefs.set('p2p', e.target.checked);
  if (S) {
    S.p2pFails = 0;
    if (e.target.checked) startP2P(); else stopP2P(null);
  }
  stage.focus();
};

$('chk-swap').onchange = (e) => {
  if (S && S.agent) prefs.set(`swap:${S.agent.id}`, e.target.checked);
  stage.focus();
};

const COMBOS = {
  meta: ['MetaLeft'],
  'alt-tab': ['AltLeft', 'Tab'],
  'cmd-tab': ['MetaLeft', 'Tab'],
  'cmd-space': ['MetaLeft', 'Space'],
  'win-d': ['MetaLeft', 'KeyD'],
  'ctrl-shift-esc': ['ControlLeft', 'ShiftLeft', 'Escape'],
  esc: ['Escape'],
  tab: ['Tab'],
  enter: ['Enter'],
  del: ['Delete'],
  left: ['ArrowLeft'],
  right: ['ArrowRight'],
  up: ['ArrowUp'],
  down: ['ArrowDown'],
  'ctrl-c': ['ControlLeft', 'KeyC'],
  'ctrl-v': ['ControlLeft', 'KeyV'],
  'cmd-c': ['MetaLeft', 'KeyC'],
  'cmd-v': ['MetaLeft', 'KeyV'],
};

$('sel-keys').onchange = (e) => {
  const v = e.target.value;
  e.target.value = '';
  stage.focus();
  if (!S) return;
  const agentCmd = ['restart-agent', 'update-agent', 'toggle-notify', 'reboot-machine', 'shutdown-machine'].includes(v);
  if (!S.control && !agentCmd) {
    nudgeMode();
    flashNotice('Đang ở chế độ 👁 Chỉ xem — bấm nút đó để chuyển sang 🖱 Điều khiển rồi gửi phím.');
    return;
  }
  if (v === 'toggle-notify') {
    sendNow({ t: 'setcfg', notify: !S.agentNotify });
    return;
  }
  if (v === 'type-clip') {
    typeClipboard();
    return;
  }
  if (v === 'reboot-machine') {
    if (S.agentAuthUser) { openRebootDialog(); return; }
    const mac = S.agent && S.agent.os === 'darwin';
    const warn = mac ? ' Mac bật FileVault sẽ cần nhập mật khẩu tại máy sau khi khởi động.' : ' Agent chỉ chạy lại sau khi Windows đăng nhập (cần bật tự đăng nhập).';
    if (confirm(`Khởi động lại máy "${S.agent ? S.agent.name : ''}"? Ứng dụng đang mở có thể hỏi lưu.${warn}`)) sendNow({ t: 'reboot' });
    return;
  }
  if (v === 'shutdown-machine') {
    if (confirm(`Tắt máy "${S.agent ? S.agent.name : ''}"? Ứng dụng đang mở có thể hỏi lưu. Sau khi tắt, RemoteDesk không bật lại được: cần bật máy tại chỗ.`)) sendNow({ t: 'shutdown' });
    return;
  }
  if (v === 'restart-agent') {
    if (confirm('Khởi động lại agent trên máy kia?')) sendNow({ t: 'restart' });
    return;
  }
  if (v === 'update-agent') {
    // The agent downloads the current installer and runs it silently (no UAC: it is already elevated).
    if (confirm('Cập nhật agent trên máy kia lên bản mới nhất? Phiên sẽ ngắt khoảng 10–20 giây rồi tự nối lại.')) sendNow({ t: 'update' });
    return;
  }
  const keys = COMBOS[v];
  if (!keys) return;
  for (const c of keys) send({ t: 'kd', c });
  for (const c of [...keys].reverse()) send({ t: 'ku', c });
};

// 🔒 Lock the remote screen. Mac: Ctrl+⌘+Q works with any agent. Windows:
// Win+L can't be injected, so agent 0.3.7+ calls LockWorkStation.
function lockSupported() {
  return !!S && (S.agentLock || (S.agent && S.agent.os === 'darwin'));
}
function updateLockButton() { $('btn-lock').hidden = !lockSupported(); }
$('btn-lock').onclick = () => {
  stage.focus();
  if (!lockSupported()) return;
  const win = S.agent && S.agent.os === 'windows';
  if (win && !S.agentSystem &&
      !confirm('Khoá màn hình máy Windows này? Agent đang chạy trong phiên người dùng nên sẽ không thấy và không mở khoá được màn hình khoá từ xa: cần nhập mật khẩu tại máy (hoặc cài agent dạng dịch vụ).')) return;
  if (S.agentLock) { sendNow({ t: 'lock' }); flashNotice('Đã khoá màn hình máy kia.'); return; }
  if (!S.control) { // older Mac agent: send the shortcut as keys
    nudgeMode();
    flashNotice('Đang ở chế độ 👁 Chỉ xem — chuyển sang 🖱 Điều khiển để khoá màn hình.');
    return;
  }
  const keys = ['ControlLeft', 'MetaLeft', 'KeyQ'];
  for (const c of keys) send({ t: 'kd', c });
  for (const c of [...keys].reverse()) send({ t: 'ku', c });
  flashNotice('Đã khoá màn hình máy kia.');
};

// iPhone Safari has no Fullscreen API; the iOS app is always fullscreen.
if (window.rdNative ? !window.rdNative.fullscreen : !$('session').requestFullscreen) $('btn-fs').hidden = true;

$('btn-fs').onclick = async () => {
  if (window.rdNative) { // desktop app window
    window.rdNative.fullscreen();
    stage.focus();
    if (window.rdNative.platform === 'windows' && !window.rdNative.keys) { // app from before 2026-10-15
      const hint = $('fs-hint');
      hint.textContent = 'App RemoteDesk này là bản cũ: phím Windows / Alt+Tab chưa gửi sang máy kia.\nCài lại bản "Agent + App" từ trang chủ để cập nhật.';
      hint.hidden = false;
      clearTimeout(fsHintTimer);
      fsHintTimer = setTimeout(() => { hint.hidden = true; }, 8000);
    }
    return;
  }
  if (document.fullscreenElement) { await document.exitFullscreen(); return; }
  if (!$('session').requestFullscreen) return; // iPhone Safari: no Fullscreen API
  await $('session').requestFullscreen();
  // Chrome/Edge: capture ⌘/Win/Alt+Tab etc. while fullscreen.
  if (navigator.keyboard && navigator.keyboard.lock) navigator.keyboard.lock().catch(() => {});
  stage.focus();
};

// Windows app: fullscreen is the app's own borderless window. While it is up
// and we are controlling, the app catches Win / Alt+Tab / Ctrl+Esc etc. and
// hands them over here, so the remote machine feels like the local one.
let nativeFs = false;
let fsHintTimer = null;
function nativeKeys() {
  if (window.rdNative && window.rdNative.keys) window.rdNative.keys(!!(S && S.control));
}
window.rdNativeFsChanged = (on) => {
  nativeFs = on;
  $('session').classList.toggle('native-fs', on);
  clearTimeout(fsHintTimer);
  const hint = $('fs-hint');
  hint.hidden = !on || !S;
  if (on && S) {
    hint.textContent = (S.control ? 'Phím Windows, Alt+Tab… đang gửi sang máy kia.\n' : '')
      + 'Thoát toàn màn hình: Ctrl+Alt+Enter, hoặc đưa chuột lên mép trên → ⛶';
    fsHintTimer = setTimeout(() => { hint.hidden = true; }, 5000);
  }
  setTimeout(fitCanvas, 50);
  stage.focus();
};
window.rdNativeKey = (code, down, ctrlKey, altKey, shiftKey, metaKey) => {
  window.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { code, ctrlKey, altKey, shiftKey, metaKey, cancelable: true }));
};

window.addEventListener('beforeunload', (e) => { if (S && !window.rdNative) e.preventDefault(); });

// ---------------------------------------------------------------- install as app (PWA)

let installPrompt = null;
const IS_APP = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true || !!window.rdNative;

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  if (IS_APP) return; // show our own button instead of the browser mini-bar
  installPrompt = e;
  $('btn-install').hidden = false;
  $('install-hint').hidden = true;
});
window.addEventListener('appinstalled', () => { $('btn-install').hidden = true; installPrompt = null; });

$('btn-install').onclick = async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $('btn-install').hidden = true;
};

// Safari has no install prompt; tell the user where the menu item is.
if (!IS_APP && /Safari/.test(navigator.userAgent) && !/Chrome|Chromium|Edg\//.test(navigator.userAgent)) {
  $('install-hint').hidden = false;
  $('install-hint').textContent = IS_MAC_VIEWER
    ? 'Muốn dùng như app: Safari › File › Add to Dock (hoặc mở bằng Chrome/Edge để có nút “Cài app”).'
    : '';
}

// ---------------------------------------------------------------- who am I / admin

async function loadMe() {
  try {
    const r = await fetch('/api/me', { cache: 'no-store' });
    if (!r.ok) return null;
    const me = await r.json();
    $('me-name').textContent = me.admin ? '' : me.name;
    $('lnk-admin').hidden = !me.admin;
    return me;
  } catch { return null; }
}

async function adminCall(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) { show('login'); throw new Error('login'); }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

function adminError(e) {
  $('admin-error').hidden = !e;
  $('admin-error').textContent = e ? `Lỗi: ${e.message || e}` : '';
}

async function showAdmin() {
  clearInterval(devicesTimer);
  show('admin');
  const me = await loadMe();
  if (!me) { show('login'); return; }
  if (!me.admin) { location.hash = '#/'; return; }
  await refreshUsers();
  refreshPwStatus();
}

async function refreshPwStatus() {
  try {
    const r = await adminCall('GET', '/api/admin/password');
    $('pw-status').textContent = r.set ? '· đã đặt' : '· chưa đặt';
  } catch { /* shown by refreshUsers */ }
}

$('pw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('pw-msg');
  msg.hidden = false;
  if ($('pw-new').value !== $('pw-again').value) { msg.className = 'small error'; msg.textContent = 'Hai lần nhập không khớp.'; return; }
  try {
    const r = await fetch('/api/admin/password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('pw-new').value }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    msg.className = 'small muted';
    msg.textContent = 'Đã lưu. Lần sau đăng nhập bằng mật khẩu này.';
    $('pw-new').value = $('pw-again').value = '';
    refreshPwStatus();
  } catch (err) { msg.className = 'small error'; msg.textContent = `Lỗi: ${err.message}`; }
});

async function refreshUsers() {
  let list;
  try { list = await adminCall('GET', '/api/admin/users'); adminError(null); } catch (e) { adminError(e); return; }
  $('user-empty').hidden = list.length > 0;
  $('user-list').replaceChildren(...list.map(userItem));
}

// What to send the person: where to install, where to watch, their code.
function userMessage(u) {
  return [
    `RemoteDesk – hướng dẫn cho ${u.name}`,
    '',
    `Mã truy cập: ${u.token}`,
    '',
    '1) Cài lên máy cần được điều khiển, khi bộ cài hỏi thì nhập mã truy cập ở trên:',
    `   • Windows: ${location.origin}/dl/RemoteDesk-Agent-Setup.exe`,
    `   • Mac: ${location.origin}/dl/RemoteDesk-Agent-Installer.pkg`,
    '',
    `2) Xem / điều khiển từ trình duyệt hoặc điện thoại: ${location.origin} (đăng nhập bằng mã truy cập)`,
    '',
    'Giữ kín mã này: ai có mã là điều khiển được mọi máy đã cài bằng mã đó.',
  ].join('\n');
}

function copyButton(label, text) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.onclick = async () => {
    try { await navigator.clipboard.writeText(text); b.textContent = 'Đã copy'; } catch { b.textContent = 'Lỗi'; }
    setTimeout(() => { b.textContent = label; }, 1500);
  };
  return b;
}

function userItem(u) {
  const li = document.createElement('li');
  li.className = 'user' + (u.disabled ? ' disabled' : '');
  li.innerHTML = `<div class="user-head"><span class="meta"><div class="title"></div><div class="sub"></div></span><span class="user-actions"></span></div>
    <details class="user-links"><summary class="small">Link cài đặt &amp; mã truy cập</summary><div class="user-links-body"></div></details>`;
  li.querySelector('.title').textContent = u.name;
  const created = u.created ? new Date(u.created).toLocaleDateString('vi-VN') : '';
  li.querySelector('.sub').textContent = `${u.disabled ? 'Đã khoá · ' : ''}${u.online} máy online · tạo ngày ${created}`;

  const act = li.querySelector('.user-actions');
  const button = (label, fn, cls) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (cls) b.className = cls;
    b.onclick = async () => { try { await fn(); adminError(null); } catch (e) { if (e.message !== 'cancel') adminError(e); } refreshUsers(); };
    act.append(b);
  };
  const ask = (q) => { if (!confirm(q)) throw new Error('cancel'); };
  act.append(copyButton('Copy tin nhắn gửi họ', userMessage(u)));
  button('Đổi tên', async () => {
    const name = prompt('Tên mới:', u.name);
    if (!name || name.trim() === u.name) throw new Error('cancel');
    await adminCall('POST', `/api/admin/users/${u.id}/rename`, { name });
  });
  button('Đổi mã', async () => {
    ask(`Đổi mã của "${u.name}"? Máy và trình duyệt đang dùng mã cũ sẽ bị ngắt; phải cài lại máy bằng link mới.`);
    await adminCall('POST', `/api/admin/users/${u.id}/rotate`);
  });
  if (u.disabled) button('Mở khoá', () => adminCall('POST', `/api/admin/users/${u.id}/enable`));
  else button('Khoá', async () => { ask(`Khoá "${u.name}"? Mọi máy của họ sẽ offline cho tới khi mở khoá.`); await adminCall('POST', `/api/admin/users/${u.id}/disable`); });
  button('Xoá', async () => { ask(`Xoá hẳn "${u.name}"? Không hoàn tác được.`); await adminCall('DELETE', `/api/admin/users/${u.id}`); }, 'danger');

  const body = li.querySelector('.user-links-body');
  const rows = [
    ['Mã truy cập (đăng nhập trang web)', u.token],
    ['Windows · chỉ agent', u.install.agent.windowsExe],
    ['Windows · agent + app', u.install.full.windowsExe],
    ['Mac · chỉ agent', u.install.agent.macPkg],
    ['Mac · agent + app', u.install.full.macPkg],
    ['Windows · PowerShell', u.install.agent.windowsPs],
    ['Mac · Terminal', u.install.agent.mac],
  ];
  for (const [label, value] of rows) {
    const p = document.createElement('p');
    p.className = 'muted small';
    p.textContent = label;
    const row = document.createElement('div');
    row.className = 'cmd';
    const code = document.createElement('code');
    code.textContent = value;
    row.append(code, copyButton('Copy', value));
    body.append(p, row);
  }
  return li;
}

$('user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('user-name').value.trim();
  if (!name) return;
  try {
    await adminCall('POST', '/api/admin/users', { name });
    $('user-name').value = '';
    adminError(null);
  } catch (err) { adminError(err); }
  refreshUsers();
});

// ---------------------------------------------------------------- routing

async function route() {
  const pi = location.hash.match(/^#\/pi\/(.+)$/);
  if (!pi) stopPi(); // pi.js
  if (location.hash === '#/admin') { stopSession(); showAdmin(); return; }
  if (pi) { stopSession(); clearInterval(devicesTimer); startPi(decodeURIComponent(pi[1])); return; }
  const m = location.hash.match(/^#\/d\/(.+)$/);
  if (!m) { stopSession(); showDevices(); return; }
  const r = await fetch('/api/agents', { cache: 'no-store' }).catch(() => null);
  if (r && r.status === 401) { stopSession(); show('login'); return; }
  startSession(decodeURIComponent(m[1]));
}
window.addEventListener('hashchange', route);
// After every script (files.js, pi.js) has loaded: route() may call into them.
document.addEventListener('DOMContentLoaded', route);
