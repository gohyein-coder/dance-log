/* DanceLog — Google 캘린더 연동 댄스 레슨 로그 (PWA, 서버 불필요)
 *
 * 데이터 흐름
 *  - 수업(세션)  : Google 캘린더 일정에서 읽어옴. 제목 규칙 "[장르] 수업명"
 *  - 기록/계획   : localStorage 캐시 + Google Drive appDataFolder(dancelog.json)로 PC↔모바일 동기화
 *  - 종료 알림   : ① 앱이 열려 있으면 브라우저 알림 + 인앱 시트
 *                  ② (옵션) 캘린더에 수업 종료 시각 "📝 수업 기록" 알림 일정을 자동 생성
 *                     → 앱이 꺼져 있어도 휴대폰 캘린더 앱이 알림을 띄우고, 링크로 기록 화면 진입
 */
'use strict';

const CFG = window.DANCELOG_CONFIG || {};
const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/drive.appdata',
].join(' ');
const CAL_API = 'https://www.googleapis.com/calendar/v3';
const DRIVE_FILE = 'dancelog.json';
const MIN = 60e3, DAY = 864e5;
const PLAN_START = '──── 💃 DanceLog 수업 계획 ────';
const PLAN_END = '──── /DanceLog ────';

/* ───────────── utils ───────────── */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nl2br = (s) => esc(s).replace(/\n/g, '<br>');
const lines = (s) => String(s || '').split('\n').map((x) => x.trim()).filter(Boolean);
// ?demo 링크: 구경용. 실제 기록과 완전히 분리된 저장 공간을 쓰고, 항상 데모 데이터로 시작
const DEMO_LINK = new URLSearchParams(location.search).has('demo');
const LSP = DEMO_LINK ? 'dldemo.' : 'dl.';
const LS = {
  get(k, d) { try { const v = localStorage.getItem(LSP + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem(LSP + k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem(LSP + k); },
};
if (DEMO_LINK) { localStorage.setItem(LSP + 'mode', '"demo"'); localStorage.setItem(LSP + 'wasDemo', 'true'); }
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return +d; };
const fmtDate = (t, opt = {}) => { const d = new Date(t); return `${d.getMonth() + 1}월 ${d.getDate()}일 ${WD[d.getDay()]}`; };
const fmtTime = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
const fmtRange = (s) => `${fmtTime(s.start)}–${fmtTime(s.end)}`;
const relDay = (t) => {
  const diff = Math.round((startOfDay(t) - startOfDay(Date.now())) / DAY);
  return { 0: '오늘', 1: '내일', 2: '모레', '-1': '어제' }[diff] ?? (diff > 0 ? `${diff}일 후` : `${-diff}일 전`);
};
const hue = (g) => { let h = 7; for (const c of String(g || '?')) h = (h * 31 + c.codePointAt(0)) % 360; return h; };
const gvar = (g) => `--gh:${hue(g)}`;
// 포스트잇 파스텔 (노랑 먼저) — 보관함 인덱스 순서대로, 그 밖은 이름으로 고정 배정
const POSTIT = ['#fff1a6', '#ffd9e3', '#d4f3dc', '#d6e9fb', '#e6defa', '#ffe0c4'];
function postit(x) {
  const g = x && x.genre !== '직접 작성' ? (typeof tabGenreOf === 'function' ? tabGenreOf(x) : '') || x.genre || '' : '';
  if (!g) return `--pi:${POSTIT[0]}`;
  const ord = (state.db.order?.binderGenreTabs?.keys || []).map((k) => String(k).replace(/^g:/, ''));
  const i = ord.indexOf(g);
  return `--pi:${POSTIT[(i >= 0 ? i : hue(g)) % POSTIT.length]}`;
}
const stars = (n) => (n ? '★'.repeat(n) + '☆'.repeat(5 - n) : '–');
const appUrl = (hash = '') => (CFG.APP_URL || location.origin + location.pathname) + hash;

/* ───────────── state ───────────── */
const DEFAULT_SETTINGS = {
  calendarIds: ['primary'], // 수업을 읽어올 캘린더들 (내 캘린더 + 공유받은 캘린더)
  allCals: [],              // 모든 일정을 수업으로 볼 캘린더 (댄스 전용 캘린더)
  genreWords: '걸스힙합, 힙합, 왁킹, 팝핀, 락킹, 하우스, 브레이킹, 크럼프, 보깅, 코레오, 안무, 재즈펑크, 재즈, 걸리시, 힐댄스, K-POP, 케이팝, 방송댄스, 현대무용, 발레, 스트릿, 텃팅, 살사, 바차타, 스윙, 라틴',
  notifyWindowMin: 240,     // 종료 후 몇 분까지 알림 대상으로 볼지
  reminderEvents: false,    // 캘린더에 종료 알림 일정 자동 생성
  planToCalendar: true,     // 다음 수업 일정 설명에 계획 기록
  rangeDays: 60,
};
const state = {
  mode: LS.get('mode', 'none'), // none | demo | google
  settings: { ...DEFAULT_SETTINGS, ...LS.get('settings', {}) },
  token: LS.get('token', null),
  db: { contacts: {}, orgNotes: {}, ideas: {}, practices: {}, order: {}, ...LS.get('db', { version: 1, records: {}, classPlans: {} }) },
  lessons: [], lessonMap: new Map(), reminders: [], calendars: LS.get('calendars', []),
  driveGranted: LS.get('driveGranted', true), account: null, driveSyncedAt: 0, driveError: null,
  loading: false, lastSync: 0, error: null, driveId: null, driveOk: null,
};
const saveSettings = () => LS.set('settings', state.settings);
// PC·휴대폰이 같이 쓰는 설정 (Drive로 동기화)
const SHARED_KEYS = ['calendarIds', 'allCals', 'genreWords', 'planToCalendar', 'reminderEvents', 'notifyWindowMin'];
const pickShared = () => Object.fromEntries(SHARED_KEYS.map((k) => [k, state.settings[k]]));
function saveSharedSettings() {
  saveSettings();
  const at = Date.now();
  LS.set('settingsAt', at);
  state.db.settings = { data: pickShared(), updatedAt: at };
  saveDb();
}
// 처음 동기화할 때: 기본값 그대로인 기기보다 설정을 바꿔둔 기기가 우선
function ensureLocalSettings() {
  if (state.db.settings) return;
  const defaults = Object.fromEntries(SHARED_KEYS.map((k) => [k, DEFAULT_SETTINGS[k]]));
  const custom = JSON.stringify(pickShared()) !== JSON.stringify(defaults);
  const at = LS.get('settingsAt', 0) || (custom ? 2 : 1);
  LS.set('settingsAt', at);
  state.db.settings = { data: pickShared(), updatedAt: at };
}
// Drive에서 받은 설정이 이 기기 설정보다 최신이면 적용
function applyRemoteSettings() {
  const r = state.db.settings;
  if (!r) return false;
  if ((r.updatedAt || 0) <= LS.get('settingsAt', 0)) return false;
  Object.assign(state.settings, r.data);
  saveSettings();
  LS.set('settingsAt', r.updatedAt);
  return true;
}
// 예전 버전(캘린더 1개) 설정 이전
if (state.settings.calendarId) {
  if (!LS.get('settings', {}).calendarIds) state.settings.calendarIds = [state.settings.calendarId];
  delete state.settings.calendarId;
  saveSettings();
}
if (state.settings.detect) { // 예전 전역 설정 → 캘린더별 설정
  if (state.settings.detect === 'all') state.settings.allCals = [...state.settings.calendarIds];
  delete state.settings.detect;
  saveSettings();
}
const calName = (id) => {
  const c = state.calendars.find((x) => (x.primary ? 'primary' : x.id) === id || x.id === id);
  if (c) return c.primary ? '내 캘린더' : (c.summaryOverride || c.summary || '');
  if (id === 'primary') return '내 캘린더';
  return /@group\.calendar\.google\.com$|@import\.calendar/.test(id) ? '' : String(id).split('@')[0];
};

/* ───────────── title parsing ───────────── */
function stripPlanBlock(d) {
  d = String(d || '');
  const i = d.indexOf(PLAN_START);
  if (i < 0) return d.trim();
  const j = d.indexOf(PLAN_END, i);
  return (d.slice(0, i) + (j < 0 ? '' : d.slice(j + PLAN_END.length))).trim();
}
function parseTitle(summary, description) {
  const title = String(summary || '').trim();
  let m = title.match(/^[\[【(]\s*([^\]】)]+?)\s*[\]】)]\s*(.*)$/);
  if (m) return { genre: m[1], name: m[2] || m[1] };
  m = title.match(/#([^\s#]+)/);
  if (m) return { genre: m[1], name: title.replace(m[0], '').replace(/\s+/g, ' ').trim() || m[1] };
  m = stripPlanBlock(description).replace(/<[^>]+>/g, '\n').match(/장르\s*[:：]\s*([^\n]+)/);
  if (m) return { genre: m[1].trim(), name: title };
  // 제목에 장르 단어가 들어 있으면 자동 인식 (긴 단어 우선: 걸스힙합 > 힙합)
  const words = String(state.settings.genreWords || '').split(',').map((w) => w.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  const low = title.toLowerCase();
  const w = words.find((x) => low.includes(x.toLowerCase()));
  if (w) return { genre: w, name: title };
  return { genre: null, name: title };
}
function normEvent(e) {
  const allDay = !e.start?.dateTime;
  const { genre, name } = parseTitle(e.summary, e.description);
  const g = genre || '미분류';
  return {
    id: e.id,
    title: e.summary || '(제목 없음)',
    name: name || '(제목 없음)',
    genre: g,
    hasTag: !!genre,
    classKey: `${g}::${(name || '').toLowerCase().replace(/\s+/g, ' ')}`,
    start: +new Date(e.start?.dateTime || e.start?.date),
    end: +new Date(e.end?.dateTime || e.end?.date),
    location: e.location || '',
    allDay,
    status: e.status,
    htmlLink: e.htmlLink || '',
    reminderFor: e.extendedProperties?.private?.danceLogFor || null,
    calId: e._cal || 'primary',
  };
}
const ATT = ['출강', '휴강', '보강', '대강'];
const attOf = (log) => (ATT.includes(log?.att) ? log.att : log?.attended === false ? '휴강' : '출강');
const isOff = (log) => attOf(log) === '휴강';
const attBadge = (log) => { const a = attOf(log); return a === '출강' ? '' : `<span class="status att-${a === '휴강' ? 'off' : 'extra'}">${a}</span>`; };
const metaOf = (s) => ({ title: s.title, name: s.name, genre: s.genre, classKey: s.classKey, start: s.start, end: s.end, location: s.location || '', calId: s.calId || 'primary' });

/* ───────────── sessions & records ───────────── */
const rec = (id) => state.db.records[id] || {};
const hasLog = (s) => !!rec(s.id).log;
function sessionById(id) {
  if (state.lessonMap.has(id)) return state.lessonMap.get(id);
  const m = rec(id).meta;
  return m ? { ...m, id } : null;
}
function statusOf(s) {
  const now = Date.now();
  if (hasLog(s)) return 'done';
  if (now < s.start) return 'upcoming';
  if (now < s.end) return 'live';
  return 'pending';
}
const STATUS_LABEL = { done: '기록 완료', upcoming: '예정', live: '진행 중', pending: '기록 대기' };
function findNext(s) {
  return state.lessons.find((l) => l.classKey === s.classKey && l.start > s.start) || null;
}
function findPrevLogged(s) {
  let best = null;
  for (const [id, r] of Object.entries(state.db.records)) {
    if (!r.log || !r.meta || r.meta.classKey !== s.classKey || r.meta.start >= s.start) continue;
    if (!best || r.meta.start > best.start) best = { ...r.meta, id };
  }
  return best;
}
function pendingSessions() {
  const now = Date.now();
  return state.lessons.filter((l) => l.end <= now && now - l.end < 14 * DAY && !hasLog(l)).sort((a, b) => b.end - a.end);
}
function touch(id, patch) {
  const r = (state.db.records[id] ||= {});
  Object.assign(r, patch, { updatedAt: Date.now() });
  saveDb();
}

function processEvents(raw) {
  const all = raw.filter((e) => e.status !== 'cancelled').map(normEvent);
  state.reminders = all.filter((e) => e.reminderFor);
  state.lessons = all
    .filter((e) => !e.reminderFor && !e.allDay && (e.hasTag || state.mode === 'demo' || state.settings.allCals.includes(e.calId)))
    .filter((e) => state.mode === 'demo' || state.settings.calendarIds.includes(e.calId))
    .sort((a, b) => a.start - b.start);
  state.lessonMap = new Map(state.lessons.map((l) => [l.id, l]));
  let dirty = false;
  // 기록이 있는 수업은 제목/시간 변경을 스냅샷에 반영
  for (const l of state.lessons) {
    const r = state.db.records[l.id];
    if (r && JSON.stringify(r.meta) !== JSON.stringify(metaOf(l))) { r.meta = metaOf(l); dirty = true; }
  }
  // 다음 수업이 아직 캘린더에 없을 때 저장해둔 계획 → 다음 수업이 생기면 연결
  for (const [key, plan] of Object.entries(state.db.classPlans || {})) {
    if (!plan) continue;
    const from = rec(plan.fromEventId).meta?.start ?? plan.updatedAt ?? 0;
    const next = state.lessons.find((l) => l.classKey === key && l.start > from);
    if (next && !rec(next.id).plan) {
      touch(next.id, { meta: metaOf(next), plan });
      state.db.classPlans[key] = null;
      dirty = true;
    }
  }
  if (dirty) saveDb();
}

/* ───────────── persistence (local + Drive) ───────────── */
let saveTimer;
function saveDb() {
  LS.set('db', state.db);
  if (state.mode === 'google' && !state.offline) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => syncDrive(), 1200);
  }
}
function mergeDb(a, b) {
  const out = { version: 1, records: { ...(a.records || {}) }, classPlans: { ...(a.classPlans || {}) }, contacts: { ...(a.contacts || {}) }, orgNotes: { ...(a.orgNotes || {}) } };
  for (const k of ['ideas', 'practices']) out[k] = { ...(a[k] || {}) };
  out.order = { ...(a.order || {}) };
  for (const [name, o] of Object.entries(b.order || {})) {
    if (!out.order[name] || (o.updatedAt || 0) > (out.order[name].updatedAt || 0)) out.order[name] = o;
  }
  for (const k of ['contacts', 'orgNotes', 'ideas', 'practices']) {
    for (const [id, c] of Object.entries(b[k] || {})) {
      if (!out[k][id] || (c.updatedAt || 0) > (out[k][id].updatedAt || 0)) out[k][id] = c;
    }
  }
  for (const [id, r] of Object.entries(b.records || {})) {
    if (!out.records[id] || (r.updatedAt || 0) > (out.records[id].updatedAt || 0)) out.records[id] = r;
  }
  // 트래킹 연습: 항목은 최신 것, 날짜별 체크는 날짜마다 최신 것
  out.trackers = { ...(a.trackers || {}) };
  for (const [id, t] of Object.entries(b.trackers || {})) {
    const c = out.trackers[id];
    if (!c) { out.trackers[id] = t; continue; }
    const base = (t.updatedAt || 0) > (c.updatedAt || 0) ? t : c;
    const days = { ...(c.days || {}) };
    for (const [k, v] of Object.entries(t.days || {})) if (!days[k] || (v?.at || 0) > (days[k]?.at || 0)) days[k] = v;
    out.trackers[id] = { ...base, days, updatedAt: Math.max(t.updatedAt || 0, c.updatedAt || 0) };
  }
  // 수업료 (수업별 최신 값)
  out.fees = { ...(a.fees || {}) };
  for (const [k, f] of Object.entries(b.fees || {})) if (!out.fees[k] || (f.updatedAt || 0) > (out.fees[k].updatedAt || 0)) out.fees[k] = f;
  // 기록철 표지(꾸밈) · 인덱스 색
  const ca = a.cover, cb = b.cover;
  out.cover = !ca ? cb : !cb ? ca : (cb.updatedAt || 0) > (ca.updatedAt || 0) ? cb : ca;
  if (!out.cover) delete out.cover;
  out.tabColors = { ...(a.tabColors || {}) };
  for (const [k, c] of Object.entries(b.tabColors || {})) {
    if (!out.tabColors[k] || (c.updatedAt || 0) > (out.tabColors[k].updatedAt || 0)) out.tabColors[k] = c;
  }
  const sa = a.settings, sb = b.settings;
  out.settings = !sa ? sb : !sb ? sa : (sb.updatedAt || 0) > (sa.updatedAt || 0) ? sb : sa;
  if (!out.settings) delete out.settings;
  for (const [k, p] of Object.entries(b.classPlans || {})) {
    const cur = out.classPlans[k];
    if (!cur || (p && (p.updatedAt || 0) > (cur.updatedAt || 0))) out.classPlans[k] = p;
  }
  return out;
}
async function driveFindId() {
  if (state.driveId) return state.driveId;
  const q = encodeURIComponent(`name='${DRIVE_FILE}'`);
  const r = await gfetch(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id)`);
  state.driveId = r.files?.[0]?.id || null;
  return state.driveId;
}
async function pullDrive() {
  const id = await driveFindId();
  if (!id) return null;
  const r = await gfetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
  return typeof r === 'string' ? JSON.parse(r || '{}') : r;
}
async function pushDrive() {
  const id = await driveFindId();
  const body = JSON.stringify(state.db);
  if (id) {
    await gfetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body,
    });
  } else {
    const b = 'dl' + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name: DRIVE_FILE, parents: ['appDataFolder'], mimeType: 'application/json' });
    const mp = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${b}--`;
    const r = await gfetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
      method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body: mp,
    });
    state.driveId = r.id;
  }
  state.driveOk = true;
}
// Drive 동기화: 항상 "받아서 → 합치고 → 올리기" (다른 기기 기록을 덮어쓰지 않도록)
let syncing = null, syncAgain = false;
async function syncDrive({ quiet = true } = {}) {
  if (state.mode !== 'google') return false;
  if (syncing) { syncAgain = true; return syncing; }
  syncing = (async () => {
    let changed = false;
    try {
      if (!state.account) {
        const a = await gfetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)').catch(() => null);
        state.account = a?.user?.emailAddress || null;
        if (state.account) LS.set('account', state.account);
      }
      ensureLocalSettings();
      const remote = await pullDrive();
      const before = JSON.stringify(state.db);
      if (remote) state.db = mergeDb(state.db, remote);
      if (applyRemoteSettings()) changed = true;
      changed = changed || JSON.stringify(state.db) !== before;
      LS.set('db', state.db);
      await pushDrive();
      state.driveOk = true;
      state.driveError = null;
      state.driveSyncedAt = Date.now();
    } catch (e) {
      console.warn(e);
      const first = state.driveOk !== false;
      state.driveOk = false;
      state.driveError = e.message;
      if (first || !quiet) toast('Drive 동기화 실패 — 이 기기에 먼저 저장해두고 다시 시도할게요. (' + e.message + ')', 'err');
    }
    return changed;
  })();
  try { return await syncing; } finally {
    syncing = null;
    if (syncAgain) { syncAgain = false; syncDrive(); }
  }
}

/* ───────────── Google auth & fetch ───────────── */
let gisPromise, tokenClient, tokenWaiters = [];
function loadGIS() {
  return (gisPromise ||= new Promise((res, rej) => {
    if (window.google?.accounts?.oauth2) return res();
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => res();
    s.onerror = () => { gisPromise = null; rej(new Error('Google 로그인 스크립트를 불러오지 못했어요.')); };
    document.head.appendChild(s);
  }));
}
async function requestToken(prompt = '') {
  if (!CFG.GOOGLE_CLIENT_ID) throw new Error('config.js 에 GOOGLE_CLIENT_ID 가 설정되지 않았어요.');
  await loadGIS();
  tokenClient ||= google.accounts.oauth2.initTokenClient({
    client_id: CFG.GOOGLE_CLIENT_ID,
    scope: SCOPES,
    login_hint: LS.get('account', '') || undefined,
    callback: (resp) => {
      const ws = tokenWaiters.splice(0);
      if (resp.error) return ws.forEach((w) => w.rej(new Error(resp.error_description || resp.error)));
      state.token = { access_token: resp.access_token, exp: Date.now() + (resp.expires_in - 60) * 1000 };
      state.driveGranted = google.accounts.oauth2.hasGrantedAllScopes(resp, 'https://www.googleapis.com/auth/drive.appdata');
      LS.set('driveGranted', state.driveGranted);
      LS.set('token', state.token);
      ws.forEach((w) => w.res(resp.access_token));
    },
    error_callback: (err) => {
      tokenWaiters.splice(0).forEach((w) => w.rej(new Error(err.type === 'popup_closed' ? '로그인 창이 닫혔어요.' : (err.message || err.type))));
    },
  });
  return new Promise((res, rej) => {
    tokenWaiters.push({ res, rej });
    const hint = LS.get('account', '');
    tokenClient.requestAccessToken(hint ? { prompt, login_hint: hint } : { prompt });
  });
}
async function ensureToken() {
  if (state.token && state.token.exp > Date.now()) return state.token.access_token;
  // 사용자가 누르지 않았는데 로그인 창을 띄우면 막히거나 화면을 가로채므로, 저장된 데이터로 계속 사용
  if (navigator.userActivation && !navigator.userActivation.isActive) { state.offline = true; throw new Error('로그인이 만료돼 저장된 일정으로 보여주고 있어요.'); }
  return requestToken('');
}
async function gfetch(url, opts = {}, retry = true) {
  const tok = await ensureToken();
  const headers = { Authorization: 'Bearer ' + tok, ...(opts.headers || {}) };
  let body = opts.body;
  if (opts.json !== undefined) { body = JSON.stringify(opts.json); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(url, { method: opts.method || 'GET', headers, body });
  if (res.status === 401 && retry) { state.token = null; LS.del('token'); return gfetch(url, opts, false); }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error?.message || msg; } catch {}
    throw new Error(`${res.status} ${msg}`);
  }
  if (res.status === 204) return null;
  return (res.headers.get('content-type') || '').includes('json') ? res.json() : res.text();
}

async function fetchCalendars() {
  const r = await gfetch(`${CAL_API}/users/me/calendarList?minAccessRole=reader&fields=items(id,summary,summaryOverride,primary,backgroundColor,accessRole)`);
  state.calendars = r.items || [];
  state.calendarsAt = Date.now();
  LS.set('calendars', state.calendars.map(({ id, summary, summaryOverride, primary, backgroundColor, accessRole }) => ({ id, summary, summaryOverride, primary, backgroundColor, accessRole })));
}
async function fetchGoogleEvents() {
  const s = state.settings, now = Date.now();
  const params = new URLSearchParams({
    singleEvents: 'true', orderBy: 'startTime', maxResults: '2500',
    timeMin: new Date(now - s.rangeDays * DAY).toISOString(),
    timeMax: new Date(now + s.rangeDays * DAY).toISOString(),
    fields: 'nextPageToken,items(id,status,summary,description,location,start,end,htmlLink,extendedProperties)',
  });
  // 선택한 캘린더들 + 알림 일정이 들어가는 내 기본 캘린더
  const ids = [...new Set([...s.calendarIds, 'primary'])];
  const items = [], seen = new Set(), failed = [];
  for (const cal of ids) {
    try {
      let pageToken;
      const p = new URLSearchParams(params);
      do {
        if (pageToken) p.set('pageToken', pageToken);
        const r = await gfetch(`${CAL_API}/calendars/${encodeURIComponent(cal)}/events?${p}`);
        for (const e of r.items || []) {
          if (seen.has(e.id)) continue; // 두 캘린더에 같이 초대된 일정은 한 번만
          seen.add(e.id);
          items.push({ ...e, _cal: cal });
        }
        pageToken = r.nextPageToken;
      } while (pageToken);
    } catch (e) {
      if (/^401/.test(e.message)) throw e;
      failed.push(calName(cal));
      console.warn(cal, e);
    }
  }
  if (failed.length) toast(`캘린더를 읽지 못했어요: ${failed.join(', ')} (공유가 해제됐는지 확인해주세요)`, 'err');
  return items;
}

/* 수업 종료 시각에 "📝 수업 기록" 일정을 만들어 휴대폰 캘린더 앱이 알림을 띄우게 함 */
function reminderBody(l) {
  return {
    summary: `📝 수업 기록 · ${l.title}`,
    description: `수업이 끝났어요! 아래 링크에서 바로 종료 기록을 남겨주세요.\n${appUrl('#/log/' + encodeURIComponent(l.id))}\n\n(DanceLog가 자동으로 만든 알림 일정입니다)`,
    start: { dateTime: new Date(l.end).toISOString() },
    end: { dateTime: new Date(l.end + 5 * MIN).toISOString() },
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] },
    transparency: 'transparent',
    colorId: '8',
    extendedProperties: { private: { danceLogFor: l.id } },
  };
}
async function syncReminderEvents() {
  if (state.mode !== 'google' || !state.settings.reminderEvents) return 0;
  const now = Date.now(), horizon = now + 14 * DAY;
  // 알림 일정은 항상 '내 기본 캘린더'에 만든다 (공유받은 캘린더에 만들면 알림이 상대 계정으로 감)
  const cal = `${CAL_API}/calendars/primary/events`;
  const evUrl = (r) => `${CAL_API}/calendars/${encodeURIComponent(r.calId)}/events/${encodeURIComponent(r.id)}`;
  const byTarget = new Map(state.reminders.map((r) => [r.reminderFor, r]));
  let n = 0;
  for (const l of state.lessons) {
    if (l.end < now || l.start > horizon) { byTarget.delete(l.id); continue; }
    const ex = byTarget.get(l.id);
    byTarget.delete(l.id);
    const body = reminderBody(l);
    if (!ex) { await gfetch(cal, { method: 'POST', json: body }); n++; }
    else if (ex.start !== l.end || ex.title !== body.summary) {
      await gfetch(evUrl(ex), { method: 'PATCH', json: { start: body.start, end: body.end, summary: body.summary } });
      n++;
    }
  }
  // 대상 수업이 사라진(삭제/태그 제거) 미래 알림 일정 정리
  for (const r of byTarget.values()) {
    if (r.start > now) { await gfetch(evUrl(r), { method: 'DELETE' }); n++; }
  }
  return n;
}
async function removeAllReminderEvents() {
  const now = Date.now();
  let n = 0;
  for (const r of state.reminders) if (r.start > now) { await gfetch(`${CAL_API}/calendars/${encodeURIComponent(r.calId)}/events/${encodeURIComponent(r.id)}`, { method: 'DELETE' }); n++; }
  return n;
}
async function writePlanToCalendar(s, plan) {
  const calId = state.lessonMap.get(s.id)?.calId || s.calId || 'primary';
  const url = `${CAL_API}/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(s.id)}`;
  const ev = await gfetch(url + '?fields=description');
  const base = stripPlanBlock(ev.description);
  const body = [PLAN_START];
  if (plan.place) body.push('📍 장소: ' + plan.place, '');
  if (plan.goals?.length) body.push('🎯 목표', ...plan.goals.map((g) => '☐ ' + g));
  if (plan.tasks) body.push('', '🏠 수업 전 연습', plan.tasks);
  if (plan.prep) body.push('', '🎒 준비물·메모', plan.prep);
  body.push('', `기록하기: ${appUrl('#/log/' + encodeURIComponent(s.id))}`, PLAN_END);
  await gfetch(url, { method: 'PATCH', json: { description: (base ? base + '\n\n' : '') + body.join('\n') } });
}

/* ───────────── demo data ───────────── */
function demoEvents() {
  let anchor = LS.get('demoAnchor', 0);
  if (!anchor || Date.now() - anchor > 6 * 3600e3) { anchor = Date.now(); LS.set('demoAnchor', anchor); }
  const today = startOfDay(anchor);
  const classes = [
    { t: '[힙합] 기초 그루브', dow: 1, h: 19, m: 0, dur: 90, loc: '무브 스튜디오 A홀' },
    { t: '[왁킹] 루틴 클래스', dow: 3, h: 20, m: 0, dur: 80, loc: '무브 스튜디오 B홀' },
    { t: '[걸스힙합] K-POP 안무', dow: 5, h: 19, m: 30, dur: 90, loc: '스텝업 댄스' },
    { t: '[코레오] 주말 코레오', dow: 6, h: 14, m: 0, dur: 120, loc: '스텝업 댄스' },
  ];
  const ev = (id, t, start, dur, loc) => ({
    id, summary: t, location: loc,
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(start + dur * MIN).toISOString() },
  });
  const out = [];
  for (let d = -35; d <= 35; d++) {
    const day = today + d * DAY;
    if (d === 0) continue;
    const date = new Date(day);
    classes.forEach((c, i) => {
      if (date.getDay() === c.dow) out.push(ev(`demo${i}_${date.toISOString().slice(0, 10)}`, c.t, day + (c.h * 60 + c.m) * MIN, c.dur, c.loc));
    });
  }
  // 오늘: 방금 끝난 수업 1개 + 이따 저녁 수업 1개
  const endedAt = Math.floor((anchor - 12 * MIN) / MIN) * MIN;
  out.push(ev('demo0_today', classes[0].t, endedAt - 90 * MIN, 90, classes[0].loc));
  out.push(ev('demo2_today', classes[2].t, Math.max(anchor + 3 * 3600e3, today + 20 * 3600e3), 90, classes[2].loc));
  return out;
}
function seedDemoLogs() {
  if (LS.get('demoSeeded', false)) return;
  const samples = [
    { learned: '바운스 다운/업 기본기, 롤링 응용', good: '다운 바운스 박자감이 안정됨', hard: '롤링할 때 상체가 따로 놀아요', feedback: '초보자용 바운스·롤링 원데이 클래스 기획', condition: 4, satisfaction: 4, tags: ['바운스', '롤링'] },
    { learned: '러닝맨, 크리스크로스 스텝', good: '스텝 순서 다 외움', hard: '빠른 템포에서 발이 꼬임', feedback: '스텝 튜토리얼 숏폼 시리즈 (주 1회)', condition: 3, satisfaction: 4, tags: ['스텝'] },
    { learned: '암 롤 / 포즈 연결, 8카운트 루틴', good: '팔 각도가 깔끔해졌다는 피드백', hard: '포즈 후 다음 동작 연결이 끊김', feedback: '왁킹 포즈 사진 촬영 이벤트 + 프로필 촬영 패키지', condition: 5, satisfaction: 5, tags: ['암롤', '포즈'] },
    { learned: '후렴 안무 1~2절 (32카운트)', good: '표정 연기 연습 시작', hard: '웨이브 구간 템포를 못 따라감', feedback: '직장인 저녁 K-POP 4주 완성반', condition: 3, satisfaction: 3, tags: ['안무'] },
  ];
  let k = 0;
  for (const l of state.lessons) {
    if (l.end > Date.now() - DAY || l.id.endsWith('_today')) continue;
    if (l.classKey.startsWith('코레오')) continue; // 코레오는 기록 대기 상태로 남겨둠
    const s = samples[k++ % samples.length];
    state.db.records[l.id] = { meta: metaOf(l), log: { ...s, attended: true, links: '', writtenAt: l.end + 30 * MIN }, updatedAt: l.end + 30 * MIN };
  }
  // 오늘 수업에 대한 "지난 시간 작성한 계획" 예시
  const today = state.lessonMap.get('demo0_today');
  if (today) state.db.records[today.id] = { ...(state.db.records[today.id] || {}), meta: metaOf(today), plan: { goals: ['롤링할 때 골반→가슴 순서 의식하기', '바운스 유지하면서 팔 동작 얹기'], tasks: '거울 앞에서 롤링 10분', prep: '편한 운동화', updatedAt: Date.now() }, updatedAt: Date.now() };
  LS.set('db', state.db);
  LS.set('demoSeeded', true);
}

/* ───────────── refresh loop ───────────── */
async function refresh({ quiet = false } = {}) {
  if (state.mode === 'none' || state.loading || state.offline) return;
  state.loading = true;
  if (!quiet) renderSyncIndicator();
  try {
    if (state.mode === 'google') await syncDrive();
    const raw = state.mode === 'demo' ? demoEvents() : await fetchGoogleEvents();
    if (state.mode === 'google') { try { LS.set('events', raw); } catch {} }
    processEvents(raw);
    if (state.mode === 'demo') seedDemoLogs();
    if (state.mode === 'google' && state.settings.reminderEvents) {
      const n = await syncReminderEvents();
      if (n) processEvents(await fetchGoogleEvents());
    }
    state.error = null;
    state.lastSync = Date.now();
  } catch (e) {
    console.error(e);
    if (state.offline) { state.loading = false; render({ soft: true }); return; }
    state.error = e.message;
    if (!quiet) toast('캘린더를 불러오지 못했어요: ' + e.message, 'err');
  } finally {
    state.loading = false;
  }
  render({ soft: true });
  checkEnded();
}

/* ───────────── notifications ───────────── */
async function registerSW() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  try {
    const hadCtl = !!navigator.serviceWorker.controller;
    const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    // 새 버전이 설치되면 한 번 자동 새로고침 (예전 화면이 남지 않도록)
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadCtl || reloaded) return; reloaded = true;
      // 작성 중인 폼이 있으면 다른 화면으로 이동할 때 새로고침
      if (document.querySelector('form[data-form]')) window.addEventListener('hashchange', () => location.reload(), { once: true });
      else location.reload();
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'nav' && e.data.url) location.hash = new URL(e.data.url, location.href).hash || '#/today';
    });
  } catch (e) { console.warn('SW 등록 실패', e); }
}
async function showSystemNotification(title, body, url, tag) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  const opts = { body, tag, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', data: { url }, requireInteraction: true };
  const reg = await navigator.serviceWorker?.getRegistration?.();
  if (reg) await reg.showNotification(title, opts);
  else new Notification(title, opts).onclick = () => { window.focus(); location.href = url; };
  return true;
}
function checkEnded() {
  const now = Date.now(), win = state.settings.notifyWindowMin * MIN;
  const notified = new Set(LS.get('notified', []));
  const fresh = state.lessons.filter((l) => l.end <= now && now - l.end < win && !hasLog(l) && !notified.has(l.id));
  for (const l of fresh) {
    notified.add(l.id);
    showSystemNotification(`💃 ${l.name} 수업 끝!`, `${fmtRange(l)} · 지금 종료 기록을 남겨볼까요?`, appUrl('#/log/' + encodeURIComponent(l.id)), 'dl-' + l.id);
  }
  if (fresh.length && !location.hash.startsWith('#/log/')) openEndSheet(fresh[fresh.length - 1]);
  LS.set('notified', [...notified].slice(-300));
  updateBadge();
}
function updateBadge() {
  const n = pendingSessions().length;
  const b = $('#pendingBadge');
  b.hidden = !n;
  b.textContent = n;
  navigator.setAppBadge?.(n).catch?.(() => {});
}
function openEndSheet(l) {
  const el = $('#sheet');
  el.innerHTML = `
    <div class="sheet" role="dialog" aria-modal="true">
      <div class="big">🎉</div>
      <h2 style="margin:6px 0 4px">${esc(l.name)} 수업이 끝났어요</h2>
      <div style="margin:10px 0">${whenLine(l, 'lg')}</div>
      <div class="stack" style="margin-top:16px">
        <a class="btn primary block" href="#/log/${encodeURIComponent(l.id)}" data-act="closeSheet">✍️ 지금 종료 기록 작성</a>
        <button class="btn ghost block" data-act="closeSheet">나중에</button>
      </div>
    </div>`;
  el.hidden = false;
}

/* ───────────── toast ───────────── */
function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), kind === 'err' ? 5000 : 2600);
}

/* ───────────── place (장소) ───────────── */
const placeOf = (s) => { const r = rec(s.id); return r.log?.place || r.plan?.place || ''; };
function lastPlaceFor(classKey) {
  let best = null;
  for (const r of Object.values(state.db.records)) {
    if (r.meta?.classKey !== classKey) continue;
    const p = r.log?.place || r.plan?.place;
    if (p && (!best || r.meta.start > best.t)) best = { t: r.meta.start, p };
  }
  return best?.p || '';
}
// 이 수업에 입력된 장소 → 같은 수업에 마지막으로 입력한 장소 → 캘린더 일정의 위치
const suggestPlace = (s) => placeOf(s) || lastPlaceFor(s.classKey) || s.location || '';
function placeDatalist() {
  const set = new Set();
  for (const r of Object.values(state.db.records)) { if (r.log?.place) set.add(r.log.place); if (r.plan?.place) set.add(r.plan.place); }
  for (const l of state.lessons) if (l.location) set.add(l.location);
  return `<datalist id="places">${[...set].map((x) => `<option value="${esc(x)}">`).join('')}</datalist>`;
}
const placeField = (name, value, label = '장소') =>
  `<label class="field"><span>📍 ${label} <em>같은 수업은 마지막에 입력한 장소가 자동으로 들어가요 · 수정 가능</em></span><input type="text" name="${name}" list="places" value="${esc(value)}" placeholder="예) 무브 스튜디오 A홀"></label>`;

/* ───────────── date / time display ───────────── */
const WD = ['일', '월', '화', '수', '목', '금', '토'];
const dayDiff = (t) => Math.round((startOfDay(t) - startOfDay(Date.now())) / DAY);
const fmtLong = (t) => { const d = new Date(t); return `${d.getMonth() + 1}월 ${d.getDate()}일 ${WD[d.getDay()]}`; };
const fmtShort = (t) => { const d = new Date(t); const y = d.getFullYear() !== new Date().getFullYear() ? `${String(d.getFullYear()).slice(2)}.` : ''; return `${y}${d.getMonth() + 1}.${String(d.getDate()).padStart(2, '0')} (${WD[d.getDay()]})`; };
const fmtDur = (s) => { const m = Math.round((s.end - s.start) / MIN); const h = Math.floor(m / 60); return h ? `${h}시간${m % 60 ? ' ' + (m % 60) + '분' : ''}` : `${m}분`; };
// 한 줄 날짜 표시:  D-3 · 12.09 · 수 · 20:00–21:20
const dLabel = (t) => { const n = dayDiff(t); return n === 0 ? 'D-DAY' : n > 0 ? `D-${n}` : `D+${-n}`; };
function dateParts(t, { noD = false } = {}) {
  const d = new Date(t), w = d.getDay(), n = dayDiff(t);
  const y = d.getFullYear() !== new Date().getFullYear() ? `${String(d.getFullYear()).slice(2)}.` : '';
  return `${noD ? '' : `<span class="dl ${n === 0 ? 'now' : n > 0 && n <= 3 ? 'soon' : n < 0 ? 'past' : ''}">${dLabel(t)}</span>`}`
    + `<span class="dt">${y}${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}</span>`
    + `<span class="wd ${w === 0 ? 'sun' : w === 6 ? 'sat' : ''}">${WD[w]}</span>`;
}
const whenLine = (s, cls = '', opt = {}) =>
  `<div class="when-line ${cls}">${dateParts(s.start, opt)}<span class="tm">${fmtTime(s.start)}–${fmtTime(s.end)}</span></div>`;
function weekLabel(t) {
  const monday = (x) => { const d = new Date(startOfDay(x)); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return +d; };
  const w = Math.round((monday(t) - monday(Date.now())) / (7 * DAY));
  const m = monday(t), e = m + 6 * DAY, f = (x) => `${new Date(x).getMonth() + 1}.${new Date(x).getDate()}`;
  return `${w === 0 ? '이번 주' : w === 1 ? '다음 주' : w === -1 ? '지난 주' : `${new Date(m).getMonth() + 1}월 ${new Date(m).getDate()}일 주`} <span class="range">${f(m)} – ${f(e)}</span>`;
}

/* ───────────── view helpers ───────────── */
const multiCal = () => state.mode === 'google' && state.settings.calendarIds.length > 1;
const genreChip = (g) => `<span class="chip" style="${gvar(g)}">${esc(g)}</span>`;
const statusBadge = (s) => { const st = statusOf(s); return `<span class="status ${st}">${STATUS_LABEL[st]}</span>`; };
const empty = (msg) => `<div class="empty">${msg}</div>`;
function planPreview(plan, title = '🎯 이번 수업 계획') {
  if (!plan || !(plan.goals?.length || plan.tasks || plan.prep)) return '';
  return `<div class="plan-preview"><b>${title}</b>
    ${plan.goals?.length ? `<ul>${plan.goals.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>` : ''}
    ${plan.tasks ? `<div class="tiny" style="margin-top:4px">🏠 ${esc(plan.tasks)}</div>` : ''}</div>`;
}
function sessionCard(s, { band = '' } = {}) {
  const st = statusOf(s);
  const id = encodeURIComponent(s.id);
  const plan = rec(s.id).plan;
  const action = {
    pending: `<a class="btn primary sm" href="#/log/${id}">✍️ 종료 기록 작성</a>`,
    live: `<a class="btn sm" href="#/plan/${id}">계획 보기</a>`,
    upcoming: `<a class="btn sm" href="#/plan/${id}">${plan ? '계획 수정' : '+ 수업 계획'}</a>`,
    done: `<a class="btn sm" href="#/session/${id}">기록 보기</a>`,
  }[st];
  const pl = suggestPlace(s);
  return `<article class="card session postit ${band ? 'band-' + band : ''}" style="${gvar(s.genre)};${postit(s)}">
    <div class="grow">
      ${whenLine(s)}
      <div class="title">${esc(s.name)}</div>
      <div class="meta-row">${genreChip(s.genre)} ${statusBadge(s)}${pl ? `<span class="tiny">📍 ${esc(pl)}</span>` : ''}${multiCal() && calName(s.calId) ? `<span class="tiny">📅 ${esc(calName(s.calId))}</span>` : ''}</div>
      ${st !== 'done' ? planPreview(plan) : ''}
      <div class="row wrap" style="margin-top:10px">${action}</div>
    </div>
  </article>`;
}
function ratingField(name, label, val, icons) {
  return `<fieldset class="rating"><legend>${label}</legend><div class="opts">${[1, 2, 3, 4, 5].map((n) =>
    `<label title="${n}"><input type="radio" name="${name}" value="${n}" ${+val === n ? 'checked' : ''}><span>${icons[n - 1]}</span></label>`).join('')}</div></fieldset>`;
}

/* ───────────── views ───────────── */
function viewWelcome() {
  const hasId = !!CFG.GOOGLE_CLIENT_ID;
  return `<section class="welcome">
    <div class="logo">💃</div>
    <h1>DanceLog</h1>
    <p class="muted">구글 캘린더 수업 일정을 기반으로<br>레슨이 끝나면 바로 기록하고, 다음 수업을 계획해요.</p>
    <div class="btns">
      <button class="btn primary block" data-act="connect" ${hasId ? '' : 'disabled'}>Google 캘린더 연결하기</button>
      <button class="btn block" data-act="demo">데모 데이터로 둘러보기</button>
      ${hasId ? '' : `<p class="tiny">Google 연결은 <code>config.js</code> 에 OAuth 클라이언트 ID를 넣은 뒤 사용할 수 있어요. (README 참고)</p>`}
    </div>
    <div class="feature-list small">
      <div><span>📅</span><span>캘린더에 <b>[힙합] 기초반</b>처럼 장르 태그를 붙여 수업을 만들면 자동으로 불러와요.</span></div>
      <div><span>🔔</span><span>수업이 끝나는 시각에 알림이 뜨고, 바로 종료 기록을 작성할 수 있어요.</span></div>
      <div><span>🎯</span><span>종료 기록에서 쓴 다음 계획은 같은 수업의 다음 일정에 자동 연결돼요.</span></div>
      <div><span>🗂️</span><span>장르별 · 수업별로 기록이 분리 보관되고, PC와 휴대폰에서 동기화돼요.</span></div>
    </div>
  </section>`;
}

function viewToday() {
  const now = Date.now();
  const on = (n) => state.lessons.filter((l) => dayDiff(l.start) === n);
  const planned = state.lessons.filter((l) => dayDiff(l.start) > 2);
  const pastPending = pendingSessions().filter((l) => dayDiff(l.start) < 0);
  const section = (band, title, list, emptyMsg, limit) => {
    // 오늘 수업 중 기록을 마친 건 카드 대신 옅은 멘트만
    const doneToday = band === 'today' ? list.filter((x) => statusOf(x) === 'done') : [];
    const rest = band === 'today' ? list.filter((x) => statusOf(x) !== 'done') : list;
    const shown = limit ? rest.slice(0, limit) : rest;
    return `<section class="day-section">
      <h2 class="band band-${band}"><span>${title}</span><small>${list.length ? list.length + '개' : ''}</small></h2>
      ${shown.length ? `<div class="session-grid">${shown.map((x) => sessionCard(x, { band })).join('')}</div>` : doneToday.length ? '' : `<div class="empty slim">${emptyMsg}</div>`}
      ${doneToday.length ? `<p class="done-note">${rest.length ? doneToday.map((x) => esc(x.name)).join(', ') + ' · ' : ''}금일 기록을 마쳤습니다</p>` : ''}
      ${limit && list.length > limit ? `<a class="btn ghost sm" href="#/plan">계획된 일정 ${list.length - limit}개 더 보기 →</a>` : ''}
    </section>`;
  };
  return `
    <section class="hero row between">
      <h1 class="today-date">${fmtLong(now)}</h1>
      <button class="btn ghost sm" data-act="refresh" id="syncBtn">${state.loading ? '<span class="spinner"></span>' : '↻'} 새로고침</button>
    </section>
    ${state.offline ? `<div class="card small offline-note">📴 저장된 일정으로 보는 중이에요. 기록은 이 기기에 저장되고, 연결하면 자동으로 동기화돼요. <button class="btn sm" data-act="reconnect">동기화</button></div>` : state.error ? `<div class="card warn small">⚠️ ${esc(state.error)} <button class="btn sm" data-act="reconnect">다시 연결</button></div>` : ''}
    ${state.mode === 'demo' ? (DEMO_LINK ? `<div class="card accent small">구경용 데모예요. 직접 쓰려면 <a href="${location.pathname}">이 주소</a>에서 시작하세요.</div>` : `<div class="card accent small">데모 모드예요. 실제 캘린더와 연결하려면 <a href="#/settings">설정</a>에서 Google 계정을 연결하세요.</div>`) : ''}
    ${section('today', '오늘', on(0), '오늘은 수업이 없어요 🛋️')}
    ${section('tomorrow', '내일', on(1), '내일은 수업이 없어요')}
    ${section('dayafter', '모레', on(2), '모레는 수업이 없어요')}
    ${section('planned', '계획된 일정', planned, '예정된 수업이 없어요. 구글 캘린더에 수업 일정을 만들어 보세요.', 6)}
    ${pastPending.length ? `<details class="past-pending"><summary>지난 수업 중 기록 안 한 수업 ${pastPending.length}개</summary>
      <div class="session-grid">${pastPending.map((x) => sessionCard(x)).join('')}</div></details>` : ''}
  `;
}

function viewLog(id, q) {
  const s = sessionById(id);
  if (!s) return viewNotFound();
  const r = rec(id), log = r.log || {}, plan = r.plan;
  const next = findNext(s);
  const nextPlan = next ? rec(next.id).plan : state.db.classPlans?.[s.classKey];
  const prev = findPrevLogged(s);
  const isGoogle = state.mode === 'google';
  return `
    <a class="btn ghost sm" href="#/today">← 돌아가기</a>
    <section class="hero" style="margin-top:8px">
      <div class="row wrap" style="gap:6px">${genreChip(s.genre)} ${statusBadge(s)}</div>
      <h1 style="margin-top:6px">${esc(s.name)}</h1>
      ${whenLine(s, 'lg')}
    </section>
    <form data-form="log" data-id="${esc(id)}">${placeDatalist()}
      ${plan?.goals?.length ? `
        <div class="section-title">🎯 이번 수업 계획 점검</div>
        <div class="card flat">
          ${plan.goals.map((g, i) => `<label class="check"><input type="checkbox" name="goal_${i}" ${log.goalResults?.[i] ? 'checked' : ''}><span>${esc(g)}</span></label>`).join('')}
          ${plan.tasks ? `<div class="tiny">🏠 수업 전 연습: ${esc(plan.tasks)}</div>` : ''}
        </div>` : ''}
      ${prev && !plan && rec(prev.id).log.hard ? `<div class="card flat small"><b>지난 수업(${fmtDate(prev.start)}) 보완할 점</b><br><span class="muted">${nl2br(rec(prev.id).log.hard)}</span></div>` : ''}

      <div class="section-title">📝 오늘의 종료 기록</div>
      <fieldset class="att-pick"><legend>수업 구분</legend>
        <div class="att-main">${['출강', '휴강'].map((a) => `<label><input type="radio" name="att" value="${a}" ${attOf(log) === a ? 'checked' : ''}><span>${a}</span></label>`).join('')}</div>
        <div class="att-extra">${['보강', '대강'].map((a) => `<label><input type="radio" name="att" value="${a}" ${attOf(log) === a ? 'checked' : ''}><span>${a}</span></label>`).join('')}</div>
      </fieldset>
      ${placeField('place', log.place || suggestPlace(s))}
      <label class="field"><span>수업 내용 <em>곡 · 안무 · 동작 · 테크닉</em></span><textarea name="learned" placeholder="예) 바운스 다운/업, 롤링 응용 8카운트">${esc(log.learned)}</textarea></label>
      <label class="field"><span>잘된 점</span><textarea name="good" rows="2">${esc(log.good)}</textarea></label>
      <label class="field"><span>어려웠던 점 · 보완할 점</span><textarea name="hard" rows="2">${esc(log.hard)}</textarea></label>
      <label class="field"><span>💡 비즈니스 아이디어 <em>'아이디어' 탭에 카드로 모여요</em></span><textarea name="feedback" rows="2" placeholder="예) 초보자용 원데이 클래스 기획">${esc(log.feedback)}</textarea></label>
      ${ratingField('condition', '컨디션', log.condition, ['😫', '😕', '😐', '🙂', '🔥'])}
      ${ratingField('satisfaction', '만족도', log.satisfaction, ['1', '2', '3', '4', '5'])}
      <label class="field"><span>영상 · 참고 링크 <em>한 줄에 하나</em></span><textarea name="links" rows="2" placeholder="https://...">${esc(log.links)}</textarea></label>
      <label class="field"><span>키워드 <em>쉼표로 구분</em></span><input type="text" name="tags" value="${esc((log.tags || []).join(', '))}" placeholder="바운스, 롤링"></label>

      <div class="section-title">➡️ 다음 수업 계획</div>
      <div class="card accent small">
        ${next ? `<div class="tiny">연동될 다음 수업</div>${whenLine(next)}`
               : `캘린더에 아직 다음 <b>${esc(s.name)}</b> 수업이 없어요. 계획은 저장해두었다가 다음 일정이 생기면 자동으로 연결돼요.`}
      </div>
      ${placeField('nPlace', nextPlan?.place || log.place || suggestPlace(s), '다음 수업 장소')}
      <label class="field"><span>다음 수업 목표 <em>한 줄에 하나 · 다음 기록 때 체크리스트로 나와요</em></span><textarea name="nGoals" placeholder="예) 롤링할 때 골반부터 시작하기">${esc((nextPlan?.goals || []).join('\n'))}</textarea></label>
      <label class="field"><span>🏠 수업 전까지 연습할 것 <em>'연습' 탭에 카드로 모여요</em></span><textarea name="nTasks" rows="2">${esc(nextPlan?.tasks)}</textarea></label>
      <label class="field"><span>준비물 · 메모</span><input type="text" name="nPrep" value="${esc(nextPlan?.prep)}"></label>
      ${isGoogle && next ? `<label class="check"><input type="checkbox" name="toCal" ${state.settings.planToCalendar ? 'checked' : ''}><span>구글 캘린더의 다음 수업 일정 설명에도 계획 적기</span></label>` : ''}

      <div class="sticky-actions">
        <button class="btn primary grow" type="submit">저장하고 다음 수업 계획 보기 →</button>
      </div>
    </form>`;
}

function viewPlanList() {
  const now = Date.now();
  const upcoming = state.lessons.filter((l) => l.end > now && l.start < now + 30 * DAY);
  const groups = new Map();
  for (const l of upcoming) {
    const k = weekLabel(l.start);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(l);
  }
  return `
    <section class="hero"><h1>🎯 수업 계획</h1></section>
    ${[...groups.entries()].map(([w, ls]) => `<h2 class="week">${w}</h2><div class="session-grid">${ls.map((s) => sessionCard(s)).join('')}</div>`).join('')
      || empty('앞으로 30일 동안 예정된 수업이 없어요.')}`;
}

function viewPlanEdit(id, q) {
  const s = sessionById(id);
  if (!s) return viewNotFound();
  const plan = rec(id).plan || {};
  const prev = findPrevLogged(s);
  const pl = prev ? rec(prev.id).log : null;
  const fromLog = q.get('from') === 'log';
  return `
    <a class="btn ghost sm" href="#/plan">← 수업 계획</a>
    ${fromLog ? `<div class="card accent small" style="margin-top:10px">✅ 종료 기록이 저장됐고, 아래 다음 수업 계획에 연동됐어요.</div>` : ''}
    <section class="hero" style="margin-top:8px">
      <div class="row wrap" style="gap:6px">${genreChip(s.genre)} ${statusBadge(s)}</div>
      <h1 style="margin-top:6px">${esc(s.name)}</h1>
      ${whenLine(s, 'lg')}
    </section>
    ${pl ? `
      <div class="section-title">⏪ 지난 수업 기록 <span class="tiny" style="font-weight:400">${fmtDate(prev.start)}</span></div>
      <div class="card flat small">
        ${pl.place ? `<dl class="kv"><dt>장소</dt><dd>${esc(pl.place)}</dd></dl>` : ''}
        ${pl.learned ? `<dl class="kv"><dt>수업 내용</dt><dd>${esc(pl.learned)}</dd></dl>` : ''}
        ${pl.hard ? `<dl class="kv"><dt>어려웠던 점</dt><dd>${esc(pl.hard)}</dd></dl>` : ''}
        ${pl.feedback ? `<dl class="kv"><dt>비즈니스 아이디어</dt><dd>${esc(pl.feedback)}</dd></dl>` : ''}
        <a class="btn sm" href="#/session/${encodeURIComponent(prev.id)}">전체 기록 보기</a>
      </div>` : ''}
    <form data-form="plan" data-id="${esc(id)}">${placeDatalist()}
      <div class="section-title">🎯 이 수업의 계획</div>
      ${placeField('nPlace', plan.place || suggestPlace(s))}
      <label class="field"><span>목표 <em>한 줄에 하나</em></span><textarea name="nGoals">${esc((plan.goals || []).join('\n'))}</textarea></label>
      <label class="field"><span>🏠 수업 전까지 연습할 것 <em>'연습' 탭에 카드로 모여요</em></span><textarea name="nTasks" rows="2">${esc(plan.tasks)}</textarea></label>
      <label class="field"><span>준비물 · 메모</span><input type="text" name="nPrep" value="${esc(plan.prep)}"></label>
      ${state.mode === 'google' ? `<label class="check"><input type="checkbox" name="toCal" ${state.settings.planToCalendar ? 'checked' : ''}><span>구글 캘린더 일정 설명에도 계획 적기</span></label>` : ''}
      <div class="sticky-actions">
        <button class="btn primary grow" type="submit">계획 저장</button>
        ${statusOf(s) !== 'upcoming' ? `<a class="btn" href="#/log/${encodeURIComponent(id)}">종료 기록</a>` : ''}
      </div>
    </form>`;
}

function archiveEntries() {
  return Object.entries(state.db.records)
    .filter(([, r]) => r.log && r.meta)
    .map(([id, r]) => ({ id, ...r.meta, log: r.log, plan: r.plan }));
}
const ymKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const ymLabel = (k) => `${k.slice(2, 4)}년 ${+k.slice(5)}월`;
function archiveBrief(e) {
  const log = e.log, kv = (k, v) => (v ? `<dl class="kv"><dt>${k}</dt><dd>${esc(v)}</dd></dl>` : '');
  const place = log.place || e.location;
  const more = [place ? `<div class="tiny" style="margin-bottom:10px">📍 ${esc(place)}</div>` : '', lines(log.learned).length > 2 ? kv('수업 내용 전체', log.learned) : '', kv('잘된 점', log.good), kv('어려웠던 점 · 보완할 점', log.hard), kv('💡 비즈니스 아이디어', log.feedback),
    isOff(log) ? '' : `<div class="row small" style="gap:18px"><span>컨디션 <span class="stars">${stars(log.condition)}</span></span><span>만족도 <span class="stars">${stars(log.satisfaction)}</span></span></div>`,
    log.tags?.length ? `<div class="tiny" style="margin-top:6px">${log.tags.map((t) => '#' + esc(t)).join(' ')}</div>` : ''].join('');
  return `<details class="binder-entry brief">
    <summary>
      <div class="entry-head">${whenLine(e, 'sm', { noD: true })}<span class="more-ico" aria-hidden="true">▾</span></div>
      <div class="brief-learned">${attBadge(log)}${attBadge(log) ? ' ' : ''}${esc(lines(log.learned || log.good).slice(0, 2).join('\n') || '—')}</div>
    </summary>
    <div class="brief-more">${more}<a class="tiny" href="#/log/${encodeURIComponent(e.id)}">기록 수정 ›</a></div>
  </details>`;
}
function archiveRecord(e, { withName = false, noChip = false } = {}) {
  const log = e.log, kv = (k, v) => (v ? `<dl class="kv"><dt>${k}</dt><dd>${esc(v)}</dd></dl>` : '');
  return `<article class="binder-entry">
    ${withName ? `<div class="row" style="gap:6px;margin-bottom:6px">${noChip ? '' : genreChip(e.genre)}<b>${esc(e.name)}</b></div>` : ''}
    <div class="entry-head">${whenLine(e, 'sm', { noD: true })}<a class="tiny" href="#/log/${encodeURIComponent(e.id)}">수정</a></div>
    ${attBadge(log) ? `<p>${attBadge(log)}</p>` : ''}
    ${log.place ? `<div class="tiny" style="margin:2px 0 8px">📍 ${esc(log.place)}</div>` : ''}
    ${kv('수업 내용', log.learned)}${kv('잘된 점', log.good)}${kv('어려웠던 점 · 보완할 점', log.hard)}${kv('💡 비즈니스 아이디어', log.feedback)}
    ${isOff(log) ? '' : `<div class="row small" style="gap:18px">
      <span>컨디션 <span class="stars">${stars(log.condition)}</span></span><span>만족도 <span class="stars">${stars(log.satisfaction)}</span></span></div>`}
    ${log.tags?.length ? `<div class="tiny" style="margin-top:6px">${log.tags.map((t) => '#' + esc(t)).join(' ')}</div>` : ''}
  </article>`;
}
/* 인덱스 색: 기본은 장르 색, 사용자가 고르면 그 색 */
const TAB_COLORS = ['#f87171', '#fb923c', '#facc15', '#a3e635', '#34d399', '#22d3ee', '#60a5fa', '#a78bfa', '#f472b6', '#94a3b8'];
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mixRgb = (a, b, t) => `rgb(${a.map((x, i) => Math.round(x + (b[i] - x) * t)).join(',')})`;
function tabVars(key, genre) {
  const hex = state.db.tabColors?.[key]?.color;
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return gvar(genre);
  const c = hexRgb(hex), W = [255, 255, 255], K = [0, 0, 0];
  return `--tc:${hex};--tc-bg:${mixRgb(c, W, 0.72)};--tc-bd:${mixRgb(c, W, 0.4)};--tc-ink:${mixRgb(c, K, 0.55)}`;
}
/* 인덱스 = 설정의 장르 단어만. 그 장르의 첫 기록이 생기면 자동으로 생김 */
const genreWordList = () => String(state.settings.genreWords || '').split(',').map((w) => w.trim()).filter(Boolean);
function tabGenreOf(x) {
  const words = genreWordList(), byLen = [...words].sort((p, q) => q.length - p.length);
  const g = String(x.genre || '').toLowerCase();
  const exact = words.find((w) => w.toLowerCase() === g);
  if (exact) return exact;
  for (const src of [g, String(x.name || '').toLowerCase(), String(x.title || '').toLowerCase()]) {
    const w = byLen.find((w) => src.includes(w.toLowerCase()));
    if (w) return w;
  }
  return null;
}
function binderGenres(list) {
  const m = new Map();
  const add = (g) => { const key = 'g:' + g; if (!m.has(key)) m.set(key, { key, name: g, genre: g, items: [] }); return m.get(key); };
  const etc = [];
  for (const e of list) { const g = tabGenreOf(e); g ? add(g).items.push(e) : etc.push(e); }
  const out = [...m.values()];
  for (const c of out) c.items.sort((x, y) => y.start - x.start);
  // 설정 장르에 해당하지 않는 '기록'은 숨기지 않고 맨 아래 '기타'에 모음 (기록이 있을 때만)
  if (etc.length) out.etc = { key: 'g:__etc', name: '기타', genre: '기타', items: etc.sort((x, y) => y.start - x.start) };
  return out;
}
/* ── 💰 수업료 → 월 수입: 수업별 1회 수업료 × 그 달 수업 횟수 (휴강 제외) ── */
function paySessions() {
  const m = new Map();
  for (const [id, r] of Object.entries(state.db.records)) if (r.meta?.classKey) m.set(id, { id, ...r.meta, log: r.log || null });
  for (const l of state.lessons) m.set(l.id, { ...(m.get(l.id) || {}), ...metaOf(l), id: l.id, log: rec(l.id).log || null });
  return [...m.values()];
}
const won = (n) => '₩' + Math.round(n).toLocaleString('ko-KR');
// 수입 계산 방식: per(회당 × 횟수) · manual(그 달 금액 직접 입력) · off(제외, 예: 수강)
const payConf = (key, name) => {
  const f = state.db.fees?.[key] || {};
  return { mode: f.mode || (/수강/.test(name) ? 'off' : 'per'), fee: +f.fee || 0, manual: f.manual || {}, term: f.term || {} };
};
// 분기 정산(문화센터 계절 학기): 봄 3~5 · 여름 6~8 · 가을 9~11 · 겨울 12~2, 학기 끝난 다음 달 입금
const ymAdd = (ym, n) => { const d = new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1 + n, 1); return ymKey(d); };
function termOf(ym) {
  const y = +ym.slice(0, 4), mo = +ym.slice(5, 7);
  const [name, sy, first] = mo >= 3 && mo <= 5 ? ['봄', y, 3] : mo >= 6 && mo <= 8 ? ['여름', y, 6] : mo >= 9 && mo <= 11 ? ['가을', y, 9] : ['겨울', mo === 12 ? y : y - 1, 12];
  const start = `${sy}-${String(first).padStart(2, '0')}`, end = ymAdd(start, 2), pay = ymAdd(start, 3);
  return { key: `${sy}-${name}`, label: `${String(sy).slice(2)}년 ${name}학기`, range: `${first}~${+end.slice(5)}월`, start, end, pay };
}
const termPaidIn = (ym) => { const t = termOf(ymAdd(ym, -1)); return t.pay === ym ? t : null; };
function setPay(key, patch) {
  const cur = state.db.fees?.[key] || {};
  (state.db.fees ||= {})[key] = { ...cur, ...patch, updatedAt: Date.now() };
  saveDb();
}
function viewPay(q) {
  const all = paySessions(), now = Date.now();
  const months = [...new Set([ymKey(now), ymAdd(ymKey(now), 1), ymAdd(ymKey(now), 2), ymAdd(ymKey(now), 3), ...all.map((e) => ymKey(e.start))])].sort().reverse();
  const m = q.get('m') || ymKey(now);
  // 보관함 인덱스 탭(설정 장르 중 기록이 있는 것)만, 보관함과 같은 순서
  const tabs = ordered(binderGenres(archiveEntries()), 'binderGenreTabs');
  const inMonth = all.filter((e) => ymKey(e.start) === m);
  const rows = tabs.map((t) => {
    const ss = inMonth.filter((e) => tabGenreOf(e) === t.genre);
    const n = { 출강: 0, 보강: 0, 대강: 0, 휴강: 0, 예정: 0 };
    for (const e of ss) { if (e.start > now && !e.log) n.예정++; else n[attOf(e.log)]++; }
    const c = payConf(t.key, t.name), done = n.출강 + n.보강 + n.대강;
    const paid = termPaidIn(m), curT = termOf(m), tT = paid || curT; // 입금 달이면 지난 학기, 아니면 지금 학기
    const sum = c.mode === 'per' ? c.fee * done : c.mode === 'manual' ? +c.manual[m] || 0 : c.mode === 'term' && paid ? +c.term[paid.key] || 0 : 0;
    const plan = c.mode === 'per' ? c.fee * n.예정 : 0;
    return { ...t, n, c, done, sum, plan, has: ss.length > 0, paid, tT };
  });
  const tot = rows.reduce((t, r) => ({ done: t.done + r.sum, plan: t.plan + r.plan }), { done: 0, plan: 0 });
  const fmt = (v) => (v ? Number(v).toLocaleString('ko-KR') : '');
  const row = (r) => {
    const k = esc(r.key);
    const input = r.c.mode === 'per'
      ? `<label class="pay-fee"><span>₩</span><input type="text" inputmode="numeric" data-act-change="fee" data-k="${k}" value="${fmt(r.c.fee)}" placeholder="0"></label>`
      : r.c.mode === 'manual'
        ? `<label class="pay-fee"><span>${+m.slice(5)}월 ₩</span><input type="text" inputmode="numeric" data-act-change="feeManual" data-k="${k}" data-m="${m}" value="${fmt(r.c.manual[m])}" placeholder="0"></label>`
        : r.c.mode === 'term'
          ? `<label class="pay-fee"><span>${r.tT.label.slice(4)} ₩</span><input type="text" inputmode="numeric" data-act-change="feeTerm" data-k="${k}" data-t="${r.tT.key}" value="${fmt(r.c.term[r.tT.key])}" placeholder="정산액"></label>`
          : '<span class="tiny">수익에 넣지 않아요</span>';
    const termNote = r.c.mode === 'term' ? (r.paid ? `${r.paid.label}(${r.paid.range}) 정산 · 이번 달 입금` : `${r.tT.label}(${r.tT.range}) · ${+r.tT.pay.slice(5)}월 입금${+r.c.term[r.tT.key] ? ' 예정 ' + won(r.c.term[r.tT.key]) : ''}`) : '';
    return `<div class="pay-row ${r.c.mode === 'off' ? 'idle' : ''}" style="${tabVars(r.key, r.genre)}">
      <div class="pay-top">
        <div class="pay-name"><b class="ellipsis">${esc(r.name)}</b>
          <span class="tiny">${r.has ? ['출강', '보강', '대강', '휴강', '예정'].filter((x) => r.n[x]).map((x) => `${x} ${r.n[x]}`).join(' · ') : '이 달 수업 없음'}</span>${termNote ? `<span class="tiny term-note">${termNote}</span>` : ''}</div>
        <div class="pay-sum">${r.c.mode === 'off' || (r.c.mode === 'term' && !r.paid) ? '–' : won(r.sum)}${r.plan ? `<span class="tiny">+예정 ${won(r.plan)}</span>` : ''}</div>
      </div>
      <div class="pay-ctl">
        <select class="pay-mode" data-act-change="feeMode" data-k="${k}">
          <option value="per" ${r.c.mode === 'per' ? 'selected' : ''}>회당</option>
          <option value="manual" ${r.c.mode === 'manual' ? 'selected' : ''}>직접 입력</option>
          <option value="term" ${r.c.mode === 'term' ? 'selected' : ''}>분기 정산</option>
          <option value="off" ${r.c.mode === 'off' ? 'selected' : ''}>제외</option>
        </select>${input}
      </div>
    </div>`;
  };
  return `
    <section class="hero row between page-head">
      <h1>💰 월 수입</h1>
      <select class="month-select" data-act-change="payMonth">${months.map((k) => `<option value="${k}" ${k === m ? 'selected' : ''}>${ymLabel(k)}</option>`).join('')}</select>
    </section>
    <div class="card pay-total">
      <div><span class="tiny">지금까지</span><b>${won(tot.done)}</b></div>
      ${tot.plan ? `<div><span class="tiny">예정 포함</span><b>${won(tot.done + tot.plan)}</b></div>` : ''}
    </div>
    <div class="card pay-list">${rows.map(row).join('') || '<span class="tiny">보관함에 탭이 생기면 여기에 나와요.</span>'}</div>`;
}
function viewArchive(q) {
  const ck = q.get('c') || '';
  const term = (q.get('q') || '').trim().toLowerCase();
  const showSearch = !!term || q.get('s') === '1';
  const all = archiveEntries();
  const list = term ? all.filter((e) => JSON.stringify([e.name, e.genre, e.log]).toLowerCase().includes(term)) : all;
  const bg = binderGenres(list);
  let classes = term ? bg.filter((c) => c.items.length) : bg;
  classes = ordered(classes, 'binderGenreTabs');
  if (bg.etc) classes.push(bg.etc);
  const cur = classes.find((c) => c.key === ck);
  const href = (c, m) => `#/archive?${new URLSearchParams({ ...(c ? { c } : {}), ...(m ? { m } : {}), ...(term ? { q: term } : {}) })}`;
  // 세로쓰기 인덱스: 한 줄에 최대 7칸, 넘치면 2열·3열로 (스크롤 없이 한 화면에)
  const n = classes.length + 1, cols = Math.max(1, Math.ceil(n / 7)), rows = Math.ceil(n / cols);
  const tabs = classes.map((c) => `<a class="binder-tab ${c.key === ck ? 'on' : ''}" href="${href(c.key)}" ${c.key === 'g:__etc' ? '' : `data-okey="${esc(c.key)}"`} style="${tabVars(c.key, c.genre)}"><span class="t-name">${esc(c.name)}</span></a>`).join('');
  let page;
  if (!cur) {
    // 표지: 수첩 겉면처럼 한 문장 (가운데, 위에서 1/3 지점)
    const cv = state.db.cover || {};
    page = `<div class="cover-face">
        <textarea class="cover-line hand" data-cover-text rows="2" maxlength="80" placeholder="눌러서 한 문장을 적어보세요">${esc(cv.text || '')}</textarea>
        <div class="cover-label">DANCE LOG</div>
      </div>`;
  } else {
    const months = [...new Set(cur.items.map((e) => ymKey(e.start)))];
    const m = q.get('m') || months[0] || 'all';
    const items = m === 'all' ? cur.items : cur.items.filter((e) => ymKey(e.start) === m);
    const cnt = {}; for (const e of items) { const a = attOf(e.log); cnt[a] = (cnt[a] || 0) + 1; }
    const sats = items.filter((e) => !isOff(e.log)).map((e) => e.log.satisfaction).filter(Boolean);
    const avg = sats.length ? (sats.reduce((x, y) => x + y, 0) / sats.length).toFixed(1) : '–';
    const curHex = state.db.tabColors?.[cur.key]?.color || '';
    page = `<div class="binder-head">
        <h2 class="ellipsis">${esc(cur.name)}</h2>
        ${months.length ? `<select class="month-select" data-act-change="archiveMonth" data-c="${esc(ck)}" data-q="${esc(term)}">
          ${months.map((k) => `<option value="${k}" ${k === m ? 'selected' : ''}>${ymLabel(k)}</option>`).join('')}
          <option value="all" ${m === 'all' ? 'selected' : ''}>전체 기간</option>
        </select>` : ''}
      </div>
      ${months.length ? `<div class="tiny binder-stats">${ATT.filter((a) => cnt[a]).map((a) => `${a} ${cnt[a]}`).join(' · ') || '기록 없음'} · 만족도 ${avg}</div>` : ''}
      ${items.map(archiveBrief).join('') || empty(months.length ? '이 달에는 기록이 없어요.' : '아직 이 장르의 기록이 없어요.')}
      <details class="tab-palette" ${state.paletteOpen ? 'open' : ''}>
        <summary>🎨 인덱스 색 바꾸기</summary>
        <div class="swatches">
          ${TAB_COLORS.map((h) => `<button type="button" class="swatch ${h === curHex ? 'on' : ''}" style="background:${h}" data-act="tabColor" data-c="${esc(cur.key)}" data-color="${h}" aria-label="${h}"></button>`).join('')}
          <label class="swatch custom" title="직접 고르기"><input type="color" value="${curHex || '#a78bfa'}" data-act-change="tabColorPick" data-c="${esc(cur.key)}">＋</label>
          <button type="button" class="deco-btn" data-act="tabColor" data-c="${esc(cur.key)}" data-color="">기본색</button>
        </div>
      </details>`;
  }
  return `
    <section class="arch-top">
      <h1>기록 보관함</h1>
      <div class="row" style="gap:6px">
        <a class="icon-btn" href="#/archive?${new URLSearchParams({ ...(ck ? { c: ck } : {}), ...(showSearch ? {} : { s: '1' }) })}" aria-label="검색">🔍</a>
        <a class="icon-btn" href="#/pay" aria-label="월 수입">💰</a>
        <button class="btn sm" data-act="exportCsv">CSV</button><button class="btn sm" data-act="exportJson">백업</button>
      </div>
    </section>
    ${showSearch ? `<form data-form="search" style="margin:8px 0 10px"><input type="search" name="q" value="${esc(term)}" placeholder="🔍 수업 내용, 아이디어, 장소, 키워드 검색" data-c="${esc(ck)}"></form>` : ''}
    <div class="binder ${cur ? '' : 'on-cover'}" style="--tab-cols:${cols}">
      <div class="binder-page ${cur ? '' : 'cover'}" style="${cur ? tabVars(cur.key, cur.genre) : ''}">${page}</div>
      <nav class="binder-tabs">
        <div class="tab-grid" style="--rows:${rows}">
          <a class="binder-tab home ${cur ? '' : 'on'}" href="${href('')}"><span class="t-name">표지</span></a>
          <div class="tab-list" data-sortable-tabs>${tabs}</div>
        </div>
      </nav>
    </div>`;
}

function viewSession(id) {
  const s = sessionById(id);
  if (!s) return viewNotFound();
  const r = rec(id), log = r.log, plan = r.plan;
  const next = findNext(s);
  const kv = (k, v) => (v ? `<dl class="kv"><dt>${k}</dt><dd>${esc(v)}</dd></dl>` : '');
  return `
    <a class="btn ghost sm" href="javascript:history.back()">← 뒤로</a>
    <section class="hero" style="margin-top:8px">
      <div class="row wrap" style="gap:6px">${genreChip(s.genre)} ${statusBadge(s)}</div>
      <h1 style="margin-top:6px">${esc(s.name)}</h1>
      ${whenLine(s, 'lg')}${suggestPlace(s) ? `<div class="tiny" style="margin-top:4px">📍 ${esc(suggestPlace(s))}</div>` : ''}
    </section>
    ${plan?.tasks ? `<div class="section-title">🏠 수업 전 연습</div><div class="card flat small" style="white-space:pre-wrap">${plan.tasksDone ? '✅ ' : ''}${esc(plan.tasks)}</div>` : ''}
    ${plan?.goals?.length ? `<div class="section-title">🎯 수업 계획 점검</div><div class="card flat">
      ${plan.goals.map((g, i) => `<div class="check">${log?.goalResults?.[i] ? '✅' : '⬜️'} <span>${esc(g)}</span></div>`).join('')}</div>` : ''}
    ${log ? `
      <div class="section-title">📝 종료 기록</div>
      <div class="card">
        ${attBadge(log) ? `<p>${attBadge(log)}</p>` : ''}
        ${kv('장소', log.place)}${kv('수업 내용', log.learned)}${kv('잘된 점', log.good)}${kv('어려웠던 점 · 보완할 점', log.hard)}${kv('💡 비즈니스 아이디어', log.feedback)}
        <div class="row" style="gap:24px">
          <dl class="kv"><dt>컨디션</dt><dd class="stars">${stars(log.condition)}</dd></dl>
          <dl class="kv"><dt>만족도</dt><dd class="stars">${stars(log.satisfaction)}</dd></dl>
        </div>
        ${log.links ? `<dl class="kv"><dt>링크</dt><dd>${lines(log.links).map((u) => /^https?:\/\//.test(u) ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a>` : esc(u)).join('<br>')}</dd></dl>` : ''}
        ${log.tags?.length ? `<div class="tiny">${log.tags.map((t) => '#' + esc(t)).join(' ')}</div>` : ''}
      </div>` : empty('아직 종료 기록이 없어요.')}
    <div class="row wrap" style="margin-top:14px">
      <a class="btn primary" href="#/log/${encodeURIComponent(id)}">${log ? '기록 수정' : '종료 기록 작성'}</a>
      ${next ? `<a class="btn" href="#/plan/${encodeURIComponent(next.id)}">다음 수업 계획 (${fmtDate(next.start)})</a>` : ''}
      ${s.htmlLink ? `<a class="btn ghost" href="${esc(s.htmlLink)}" target="_blank" rel="noopener">캘린더에서 열기 ↗</a>` : ''}
      ${log ? `<button class="btn ghost danger" data-act="deleteLog" data-id="${esc(id)}">기록 삭제</button>` : ''}
    </div>`;
}

let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; if (location.hash.startsWith('#/settings')) render(); });
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function viewSettings() {
  const s = state.settings;
  const notifPerm = 'Notification' in window ? Notification.permission : 'unsupported';
  const sw = (key, title, desc, disabled = false) => `<div class="switch-row"><div><b>${title}</b><div class="tiny">${desc}</div></div>
    <label class="switch"><input type="checkbox" data-setting="${key}" ${s[key] ? 'checked' : ''} ${disabled ? 'disabled' : ''}><i></i></label></div>`;
  const isG = state.mode === 'google';
  return `
    <section class="hero"><h1>설정</h1></section>

    ${!isStandalone() ? `<div class="section-title">📲 앱으로 설치</div>
    <div class="card small">홈 화면에 앱으로 설치하면 최근 앱 목록에 남고, 화면 캡처도 되고, 주소창 없이 바로 열려요.
      ${installEvt ? `<div style="margin-top:8px"><button class="btn sm primary" data-act="install">앱으로 설치</button></div>` : `<div class="tiny" style="margin-top:6px">Chrome 메뉴(⋮) → <b>홈 화면에 추가</b> → <b>설치</b>. iPhone은 Safari 공유 → 홈 화면에 추가.</div>`}
    </div>` : ''}
    <div class="section-title">🔗 Google 계정</div>
    <div class="card">
      ${isG ? `<p>✅ Google 캘린더에 연결됨${state.account ? ` <span class="tiny">· ${esc(state.account)}</span>` : ''}</p>
        <div class="sync-box ${state.driveOk === false || !state.driveGranted ? 'bad' : ''}">
          ${!state.driveGranted ? `<b>⚠️ Drive 권한이 없어 기록이 이 기기에만 저장되고 있어요.</b><div class="tiny">다시 연결할 때 권한 화면에서 <b>Google Drive</b> 항목을 꼭 체크해주세요.</div>
            <button class="btn sm primary" data-act="regrant" style="margin-top:8px">Drive 권한 다시 허용</button>`
          : state.driveOk === false ? `<b>⚠️ 기록 동기화 실패 — 이 기기에 먼저 저장 중</b><div class="tiny">${esc(state.driveError || '')}</div>`
          : `<b>☁️ 기록 동기화: Google Drive</b><div class="tiny">${state.driveSyncedAt ? `마지막 동기화 ${fmtTime(state.driveSyncedAt)}` : '동기화 대기 중'} · 이 기기에 기록 ${Object.values(state.db.records).filter((r) => r.log).length}개 · 관계인 ${contactsList().length}명</div>`}
          <div class="tiny" style="margin-top:6px">PC와 휴대폰이 <b>같은 Google 계정</b>으로 연결돼 있으면 기록과 설정(캘린더 선택, 장르 단어 등)이 함께 맞춰져요.</div>
        </div>
        <div class="field"><span>수업을 불러올 캘린더 <em>여러 개 선택 가능</em></span>
          ${(state.calendars.length ? state.calendars : [{ id: 'primary', summary: '내 캘린더', primary: true }]).map((c) => {
            const v = c.primary ? 'primary' : c.id;
            return `<label class="check"><input type="checkbox" data-cal="${esc(v)}" ${s.calendarIds.includes(v) || s.calendarIds.includes(c.id) ? 'checked' : ''}>
              <span><span style="color:${esc(c.backgroundColor || '#999')}">●</span> ${esc(c.primary ? c.summary + ' (내 기본 캘린더)' : c.summary)}
              ${c.accessRole === 'reader' || c.accessRole === 'freeBusyReader' ? '<span class="tiny"> · 보기 전용(계획을 일정에 적을 수 없음)</span>' : ''}</span></label>
              ${s.calendarIds.includes(v) ? `<label class="check tiny" style="padding:0 0 8px 28px"><input type="checkbox" data-allcal="${esc(v)}" ${s.allCals.includes(v) ? 'checked' : ''}><span>이 캘린더의 <b>모든 일정</b>을 수업으로 보기 <span class="muted">(댄스 전용 캘린더일 때)</span></span></label>` : ''}`;
          }).join('')}
          <div class="tiny">다른 Google 계정의 수업도 보려면, 그 계정의 구글 캘린더에서 이 계정으로 캘린더를 공유하세요. 공유받은 캘린더가 여기에 나타나요.</div>
        </div>
        <div class="row wrap"><button class="btn sm" data-act="reloadCals">캘린더 목록 새로고침</button><button class="btn sm" data-act="syncNow">지금 동기화</button><button class="btn sm danger" data-act="disconnect">연결 해제</button></div>`
      : `<p class="muted small">${state.mode === 'demo' ? '현재 데모 모드입니다.' : '연결되지 않음'}</p>
        <div class="row wrap"><button class="btn primary sm" data-act="connect" ${CFG.GOOGLE_CLIENT_ID ? '' : 'disabled'}>Google 캘린더 연결</button>
        ${state.mode === 'demo' ? '<button class="btn sm" data-act="exitDemo">데모 종료</button>' : '<button class="btn sm" data-act="demo">데모 모드</button>'}</div>
        ${CFG.GOOGLE_CLIENT_ID ? '' : '<p class="tiny" style="margin-top:8px">config.js 에 GOOGLE_CLIENT_ID 를 먼저 설정하세요.</p>'}`}
    </div>

    <div class="section-title">📅 수업 인식 규칙</div>
    <div class="card">
      <div class="tiny" style="margin-bottom:12px">아래 중 하나에 해당하면 수업으로 불러와요.<br>
        · 위에서 <b>모든 일정을 수업으로</b> 체크한 캘린더의 일정<br>
        · 제목에 장르 단어가 들어간 일정: <code>왁킹 루틴 클래스</code><br>
        · 제목 앞 대괄호: <code>[힙합] 기초 그루브</code> · 해시태그: <code>기초 그루브 #힙합</code> · 설명에 <code>장르: 힙합</code><br>
        장르를 못 찾은 일정은 <b>미분류</b>로 들어가요.</div>
      <label class="field"><span>장르 단어 <em>쉼표로 구분 · 제목에 이 단어가 있으면 그 장르로 인식</em></span>
        <textarea data-setting="genreWords" rows="2">${esc(s.genreWords)}</textarea></label>
      <div class="tiny">        같은 장르 + 같은 수업명이면 같은 수업으로 묶여 기록과 계획이 연결돼요.</div>
    </div>

    <div class="section-title">🔔 수업 종료 알림</div>
    <div class="card">
      <div class="switch-row"><div><b>브라우저 알림</b><div class="tiny">앱이 열려 있거나 백그라운드에 있을 때 수업 종료 즉시 알림 · 상태: ${{ granted: '허용됨', denied: '차단됨(브라우저 설정에서 허용)', default: '미설정', unsupported: '미지원 브라우저' }[notifPerm]}</div></div>
        ${notifPerm === 'granted' ? '<button class="btn sm" data-act="testNotif">테스트</button>' : `<button class="btn sm primary" data-act="askNotif" ${notifPerm === 'default' ? '' : 'disabled'}>허용</button>`}</div>
      ${sw('reminderEvents', '캘린더 알림 일정 자동 생성 <span class="tiny">추천</span>', '수업 종료 시각에 "📝 수업 기록" 일정(알림 0분)을 캘린더에 자동 생성해요. 앱이 꺼져 있어도 휴대폰 캘린더 앱이 알림을 띄우고, 일정 속 링크로 바로 기록 화면이 열려요. (향후 14일)', !isG)}
      <label class="field" style="margin-top:12px"><span>종료 후 알림 대상 시간</span>
        <select data-setting="notifyWindowMin">${[60, 120, 240, 720].map((m) => `<option value="${m}" ${+s.notifyWindowMin === m ? 'selected' : ''}>종료 후 ${m / 60}시간 이내</option>`).join('')}</select></label>
    </div>

    <div class="section-title">🎯 계획 연동</div>
    <div class="card">${sw('planToCalendar', '다음 수업 일정에 계획 적기 (기본값)', '저장한 계획을 다음 수업의 구글 캘린더 일정 설명에도 적어 캘린더 앱에서 바로 볼 수 있어요.', !isG)}</div>

    <div class="section-title">💾 데이터</div>
    <div class="card row wrap">
      <button class="btn sm" data-act="exportJson">JSON 백업</button>
      <button class="btn sm" data-act="exportCsv">CSV 내보내기</button>
      <label class="btn sm">JSON 가져오기<input type="file" accept="application/json" data-act-change="importJson" hidden></label>
    </div>
    <p class="tiny" style="text-align:center;margin-top:20px">DanceLog · 기록은 이 기기와 본인 Google Drive(앱 전용 숨김 폴더)에만 저장됩니다.</p>`;
}
/* ── 💡 비즈니스 아이디어 / 🏠 연습할 것: 카드 모아보기 ── */
function noteMeta(e) {
  return `<div class="note-meta">${genreChip(e.genre)}<span class="ellipsis">${esc(e.name)}</span></div>`;
}
const noteDate = (t, extra = '') => `<div class="note-date when-line sm">${dateParts(t)}${extra}</div>`;
function searchBtn(base, q) {
  const open = q.get('s') === '1' || !!q.get('q');
  const p = new URLSearchParams(q); p.delete('s'); p.delete('q'); if (!open) p.set('s', '1');
  return `<a class="icon-btn ${open ? 'on' : ''}" href="#/${base}?${p}" aria-label="검색">🔍</a>`;
}
function filterBar(base, all, g, term, placeholder, open = true) {
  const counts = {};
  for (const e of all) counts[e.genre] = (counts[e.genre] || 0) + 1;
  const href = (x) => `#/${base}?${new URLSearchParams({ ...(x ? { g: x } : {}), ...(term ? { q: term } : {}) })}`;
  return `${open ? `<form data-form="filter" data-base="${base}" style="margin:10px 0"><input type="search" name="q" value="${esc(term)}" placeholder="${placeholder}" data-g="${esc(g)}" data-autofocus></form>` : ''}
    ${Object.keys(counts).length > 1 ? `<nav class="chips"><a href="${href('')}" class="${g ? '' : 'on'}">전체<small>${all.length}</small></a>
      ${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([x, n]) => `<a href="${href(x)}" class="${g === x ? 'on' : ''}">${esc(x)}<small>${n}</small></a>`).join('')}</nav>` : ''}`;
}
const applyFilter = (list, g, term, text) => list.filter((e) => (!g || e.genre === g) && (!term || text(e).toLowerCase().includes(term)));

/* 카드 순서 (드래그로 정한 우선순위, Drive 동기화) */
function ordered(list, name) {
  const pos = new Map((state.db.order?.[name]?.keys || []).map((k, i) => [k, i]));
  const fresh = list.filter((e) => !pos.has(e.key));            // 새로 생긴 카드는 맨 앞
  const known = list.filter((e) => pos.has(e.key)).sort((x, y) => pos.get(x.key) - pos.get(y.key));
  return [...fresh, ...known];
}
function saveOrder(name, domKeys) {
  const set = new Set(domKeys);
  const old = state.db.order?.[name]?.keys || [];
  (state.db.order ||= {})[name] = { keys: [...domKeys, ...old.filter((k) => !set.has(k))], updatedAt: Date.now() };
  saveDb();
}
const dragHandle = `<span class="drag-handle" title="끌어서 순서 바꾸기" aria-label="끌어서 순서 바꾸기">⠿</span>`;
const FREE = '직접 작성';

/* ── 💡 비즈니스 아이디어 ── */
function ideaEntries() {
  const fromLogs = archiveEntries().filter((e) => e.log.feedback)
    .map((e) => ({ key: 'r:' + e.id, sid: e.id, text: e.log.feedback, genre: e.genre, name: e.name, start: e.start, at: e.start }));
  const free = Object.entries(state.db.ideas || {}).filter(([, i]) => !i.deleted)
    .map(([id, i]) => ({ key: 'i:' + id, fid: id, text: i.text, genre: FREE, name: '', start: i.createdAt, at: i.createdAt, free: true }));
  return [...fromLogs, ...free].sort((x, y) => y.at - x.at);
}
function ideaCard(e) {
  const href = e.free ? `#/idea/${encodeURIComponent(e.fid)}` : `#/session/${encodeURIComponent(e.sid)}`;
  return `<div class="card note-card postit" data-okey="${esc(e.key)}" style="${gvar(e.genre)};${postit(e)}">
    <div class="note-head">${e.free ? `<div class="note-date when-line sm">${dateParts(e.start, { noD: true })}<span>작성</span></div>` : noteDate(e.start)}${dragHandle}</div>
    <a class="note-body" href="${href}">${esc(e.text)}</a>
    <div class="note-meta">${e.free ? `<span class="chip">✏️ 직접 작성</span><a class="tiny" href="${href}">수정 ›</a>` : `${genreChip(e.genre)}<span class="ellipsis">${esc(e.name)}</span>`}</div>
  </div>`;
}
function viewIdeas(q) {
  const g = q.get('g') || '', term = (q.get('q') || '').trim().toLowerCase();
  const all = ideaEntries();
  const list = ordered(applyFilter(all, g, term, (e) => [e.text, e.name, e.genre].join(' ')), 'ideas');
  return `
    <section class="hero row between page-head">
      <h1>💡 아이디어</h1>
      <div class="head-acts">${searchBtn('ideas', q)}<a class="btn primary sm" href="#/idea/new">+ 추가</a></div>
    </section>
    ${filterBar('ideas', all, g, term, '아이디어 검색', q.get('s') === '1' || !!term)}
    <div class="cards" data-sortable="ideas">${list.map(ideaCard).join('')}</div>
    ${list.length ? '' : empty(term || g ? '조건에 맞는 아이디어가 없어요.' : '아직 아이디어가 없어요.')}`;
}
function viewIdeaEdit(id) {
  const isNew = id === 'new';
  const it = isNew ? {} : state.db.ideas?.[id];
  if (!it || it.deleted) return `<a class="btn ghost sm" href="#/ideas">← 아이디어</a>${empty('아이디어를 찾을 수 없어요.')}`;
  return `
    <a class="btn ghost sm" href="#/ideas">← 아이디어</a>
    <section class="hero" style="margin-top:8px"><h1>💡 ${isNew ? '아이디어 추가' : '아이디어 수정'}</h1>
      ${isNew ? '' : `<div class="when-line sm" style="margin-top:6px">${dateParts(it.createdAt, { noD: true })}<span>작성</span></div>`}</section>
    <form data-form="idea" data-id="${esc(id)}" style="margin-top:16px">
      <label class="field"><span>아이디어 <em>첫 줄이 제목처럼 보여요</em></span><textarea name="text" rows="6" placeholder="예) 직장인 대상 4주 완성 K-POP 클래스" required>${esc(it.text)}</textarea></label>
      <div class="sticky-actions">
        <button class="btn primary grow" type="submit">저장</button>
        ${isNew ? '' : `<button class="btn danger" type="button" data-act="deleteIdea" data-id="${esc(id)}">삭제</button>`}
      </div>
    </form>`;
}

/* ── 🏠 연습할 것 ── */
function practiceEntries() {
  const out = [];
  for (const [id, r] of Object.entries(state.db.records)) {
    if (!r.plan?.tasks || !r.meta) continue;
    out.push({ key: id, id, ...r.meta, ...(state.lessonMap.get(id) || {}), tasks: r.plan.tasks, done: !!r.plan.tasksDone, scheduled: true });
  }
  for (const [k, p] of Object.entries(state.db.classPlans || {})) {
    if (!p?.tasks) continue;
    const from = rec(p.fromEventId).meta || {};
    out.push({ key: 'cp:' + k, id: null, genre: from.genre || k.split('::')[0], name: from.name || k.split('::')[1], start: from.start || p.updatedAt, tasks: p.tasks, done: !!p.tasksDone, scheduled: false });
  }
  return out;
}
const freePractices = () => Object.entries(state.db.practices || {}).filter(([, x]) => !x.deleted)
  .map(([id, x]) => ({ key: 'p:' + id, fid: id, tasks: x.text, done: !!x.done, genre: FREE, name: '', start: x.createdAt, free: true }))
  .sort((a, b) => b.start - a.start); // 새로 추가한 연습이 맨 위
function freeDrillRow(e) {
  return `<div class="card note-card postit free-row ${e.done ? 'done' : ''}" data-okey="${esc(e.key)}" style="${postit(null)}">
    <label class="check grow" style="padding:0">
      <input type="checkbox" data-act-change="togglePractice" data-key="${esc(e.key)}" ${e.done ? 'checked' : ''}>
      <div class="note-body grow">${esc(e.tasks)}</div>
    </label>
    <a class="row-edit" href="#/drill/${encodeURIComponent(e.fid)}" aria-label="수정">✎</a><button type="button" class="row-edit" data-act="deleteDrill" data-id="${esc(e.fid)}" aria-label="삭제">🗑</button>${dragHandle}
  </div>`;
}
function practiceCard(e, { sortable = false, timeOnly = false } = {}) {
  if (e.free) return freeDrillRow(e);
  const head = timeOnly ? (e.scheduled ? `<div class="when-line"><span class="tm">${fmtTime(e.start)}</span></div>` : '<div class="note-date"><b>다음 일정 미정</b></div>') : e.scheduled ? noteDate(e.start, e.end ? `<span class="tm">${fmtTime(e.start)}</span>` : '') : '<div class="note-date"><b>다음 일정 미정</b></div>';
  return `<div class="card note-card postit ${e.done ? 'done' : ''} ${e.free ? 'free' : ''}" data-okey="${esc(e.key)}" style="${gvar(e.genre)};${postit(e)}">
    <div class="note-head">${head}${sortable ? dragHandle : ''}</div>
    <label class="check" style="padding:0">
      <input type="checkbox" data-act-change="togglePractice" data-key="${esc(e.key)}" ${e.done ? 'checked' : ''}>
      <div class="note-body grow">${esc(e.tasks)}</div>
    </label>
    <div class="note-meta">${e.free ? `<a class="tiny" href="#/drill/${encodeURIComponent(e.fid)}">수정 ›</a>`
      : `${genreChip(e.genre)}<span class="ellipsis">${esc(e.name)}</span>${e.id ? `<a class="tiny" href="#/plan/${encodeURIComponent(e.id)}">계획 ›</a>` : ''}`}</div>
  </div>`;
}
/* ── 🔁 트래킹 연습: 매일 체크, 다음 날 자동으로 미완료, 실행한 날짜가 쌓임 ── */
const ymdOf = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const ymdTime = (k) => +new Date(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10));
const trackers = () => Object.entries(state.db.trackers || {}).filter(([, t]) => !t.deleted).map(([id, t]) => ({ id, key: 't:' + id, ...t }));
const doneDays = (t) => Object.entries(t.days || {}).filter(([, v]) => v?.v).map(([k]) => k).sort();
function trackRow(t) {
  const today = ymdOf(), done = !!t.days?.[today]?.v;
  const mon = today.slice(0, 7), n = doneDays(t).filter((k) => k.startsWith(mon)).length;
  return `<div class="card note-card postit free-row track-row ${done ? 'hatched' : ''}" data-okey="${esc(t.key)}" style="${postit(null)}">
    <label class="check grow" style="padding:0">
      <input type="checkbox" data-act-change="toggleTrack" data-id="${esc(t.id)}" ${done ? 'checked' : ''}>
      <div class="grow" style="min-width:0"><div class="note-body">${esc(t.text)}</div><div class="tiny">이번 달 ${n}일${done ? ' · 오늘 완료' : ''}</div></div>
    </label>
    <a class="row-edit" href="#/track/${encodeURIComponent(t.id)}" aria-label="트래킹 조회">📅</a>
    <a class="row-edit" href="#/trackedit/${encodeURIComponent(t.id)}" aria-label="수정">✎</a>${dragHandle}
  </div>`;
}
function viewTrack(id, q) {
  const t = state.db.trackers?.[id];
  if (!t || t.deleted) return `<a class="btn ghost sm" href="#/practice">← 연습할 것</a>${empty('트래킹 항목을 찾을 수 없어요.')}`;
  const days = doneDays(t);
  const months = [...new Set([ymdOf().slice(0, 7), ...days.map((k) => k.slice(0, 7))])].sort().reverse();
  const m = q.get('m') || months[0];
  const y = +m.slice(0, 4), mo = +m.slice(5, 7) - 1;
  const first = new Date(y, mo, 1), last = new Date(y, mo + 1, 0).getDate();
  const lead = (first.getDay() + 6) % 7; // 월요일 시작
  const set = new Set(days), today = ymdOf();
  const inMonth = days.filter((k) => k.startsWith(m));
  const cells = [...Array(lead).fill('<span></span>'), ...Array.from({ length: last }, (_, i) => {
    const k = `${m}-${String(i + 1).padStart(2, '0')}`;
    return `<span class="cal-day ${set.has(k) ? 'on' : ''} ${k === today ? 'today' : ''}">${i + 1}</span>`;
  })].join('');
  return `
    <a class="btn ghost sm" href="#/practice">← 연습할 것</a>
    <section class="hero row between" style="margin-top:8px;align-items:flex-start">
      <div class="grow"><h1 style="font-size:20px">${esc(t.text)}</h1>
        <p class="tiny" style="margin-top:4px">전체 ${days.length}일 실행 · 시작 ${fmtShort(t.createdAt)}</p></div>
      <select class="month-select" data-act-change="trackMonth" data-id="${esc(id)}">${months.map((k) => `<option value="${k}" ${k === m ? 'selected' : ''}>${ymLabel(k)}</option>`).join('')}</select>
    </section>
    <div class="card">
      <div class="row between"><b>${+m.slice(5)}월 · ${inMonth.length}일 실행</b><span class="tiny">빗금 = 실행한 날</span></div>
      <div class="cal-grid">${['월', '화', '수', '목', '금', '토', '일'].map((w) => `<b>${w}</b>`).join('')}${cells}</div>
    </div>
    <div class="section-title">실행한 날짜</div>
    <div class="card">${inMonth.length ? `<div class="day-chips">${inMonth.slice().reverse().map((k) => `<span class="chip">${fmtShort(ymdTime(k))}</span>`).join('')}</div>` : '<span class="tiny">이 달에는 실행 기록이 없어요.</span>'}</div>`;
}
function viewTrackEdit(id) {
  const isNew = id === 'new';
  const t = isNew ? {} : state.db.trackers?.[id];
  if (!t || t.deleted) return `<a class="btn ghost sm" href="#/practice">← 연습할 것</a>${empty('트래킹 항목을 찾을 수 없어요.')}`;
  return `
    <a class="btn ghost sm" href="#/practice">← 연습할 것</a>
    <section class="hero" style="margin-top:8px"><h1>🔁 ${isNew ? '트래킹 연습 추가' : '트래킹 연습 수정'}</h1></section>
    <form data-form="track" data-id="${esc(id)}">
      <label class="field"><span>연습 내용</span><textarea name="text" rows="2" placeholder="예) 아이솔레이션 10분">${esc(t.text)}</textarea></label>
      <div class="row wrap" style="margin-top:10px">
        <button class="btn primary" type="submit">저장</button>
        ${isNew ? '' : `<button class="btn danger" type="button" data-act="deleteTrack" data-id="${esc(id)}">삭제</button>`}
      </div>
    </form>`;
}
function viewPractice(q) {
  const g = q.get('g') || '', term = (q.get('q') || '').trim().toLowerCase();
  const t0 = startOfDay(Date.now());
  const free = freePractices();
  const all = [...practiceEntries(), ...free];
  const list = applyFilter(all, g, term, (e) => [e.tasks, e.name, e.genre].join(' '));
  // 직접 추가한 연습: 우선순위 순서 유지, 다 한 건 뒤로 → 위에 최대 3개
  const fr = ordered(list.filter((e) => e.free), 'practiceFree');
  const freeSorted = [...fr.filter((e) => !e.done), ...fr.filter((e) => e.done)];
  const showAll = q.get('all') === '1';
  const tracks = ordered(trackers().filter((t) => !term || t.text.toLowerCase().includes(term)), 'tracks');
  const plan = list.filter((e) => !e.free);
  // 다가오는 수업: 날짜순, 같은 날은 시간순 (다 한 건 그날 안에서 뒤로)
  const upcoming = plan.filter((e) => !e.scheduled || e.start >= t0)
    .sort((a, b) => (!a.scheduled - !b.scheduled) || (startOfDay(a.start) - startOfDay(b.start)) || (a.done - b.done) || (a.start - b.start));
  const groups = [];
  for (const e of upcoming) {
    const k = e.scheduled ? startOfDay(e.start) : 'none';
    let last = groups[groups.length - 1];
    if (!last || last.k !== k) groups.push(last = { k, items: [] });
    last.items.push(e);
  }
  const groupHead = (gp) => {
    if (gp.k === 'none') return `<h2 class="band band-planned">다음 일정 미정 <small>${gp.items.length}개</small></h2>`;
    const n = dayDiff(gp.k), cls = ['band-today', 'band-tomorrow', 'band-dayafter'][n] || 'band-planned';
    const title = ['오늘', '내일', '모레'][n] || `${fmtShort(gp.k)}`;
    return `<h2 class="band ${cls}">${title} <small>${n > 2 ? dLabel(gp.k) + ' · ' : n <= 2 ? fmtShort(gp.k) + ' · ' : ''}${gp.items.length}개</small></h2>`;
  };
  const past = plan.filter((e) => e.scheduled && e.start < t0).sort((a, b) => b.start - a.start);
  const allHref = `#/practice?${new URLSearchParams({ ...(g ? { g } : {}), ...(term ? { q: term } : {}), ...(showAll ? {} : { all: '1' }) })}`;
  return `
    <section class="hero row between page-head">
      <h1>🏠 연습할 것</h1>
      <div class="head-acts">${searchBtn('practice', q)}<a class="btn primary sm" href="#/drill/new">+ 연습</a><a class="btn primary sm" href="#/trackedit/new">+ 트래킹</a></div>
    </section>
    ${filterBar('practice', all, g, term, '연습 내용 검색', q.get('s') === '1' || !!term)}
    ${tracks.length ? '<h2>🔁 트래킹 연습</h2>' : ''}
    ${tracks.length ? `<div class="cards free-list" data-sortable="tracks">${tracks.map(trackRow).join('')}</div>` : ''}
    ${freeSorted.length ? `
      <h2>📌 직접 추가한 연습 <span class="tiny" style="font-weight:600">${freeSorted.length > 3 && !showAll ? `상위 3개 / 전체 ${freeSorted.length}개` : `${freeSorted.length}개`}</span></h2>
      <div class="cards free-list ${showAll ? '' : 'top3'}" data-sortable="practiceFree">${freeSorted.map((e) => practiceCard(e, { sortable: true })).join('')}</div>
      ${freeSorted.length > 3 ? `<a class="btn ghost sm" href="${allHref}" style="margin-top:8px">${showAll ? '상위 3개만 보기' : `나머지 ${freeSorted.length - 3}개 더 보기`}</a>` : ''}` : ''}
    <h2>다가오는 수업</h2>
    ${groups.map((gp) => `${groupHead(gp)}<div class="cards">${gp.items.map((e) => practiceCard(e, { timeOnly: true })).join('')}</div>`).join('')}
    ${upcoming.length ? '' : empty('다가오는 수업에 연습할 것이 없어요.')}
    ${past.length ? `<details style="margin-top:22px"><summary class="section-title" style="cursor:pointer">지난 연습 ${past.length}개</summary>
      <div class="cards">${past.map((e) => practiceCard(e)).join('')}</div></details>` : ''}`;
}
function viewDrillEdit(id) {
  const isNew = id === 'new';
  const it = isNew ? {} : state.db.practices?.[id];
  if (!it || it.deleted) return `<a class="btn ghost sm" href="#/practice">← 연습할 것</a>${empty('연습을 찾을 수 없어요.')}`;
  return `
    <a class="btn ghost sm" href="#/practice">← 연습할 것</a>
    <section class="hero" style="margin-top:8px"><h1>🏠 ${isNew ? '연습 추가' : '연습 수정'}</h1></section>
    <form data-form="drill" data-id="${esc(id)}" style="margin-top:16px">
      <label class="field"><span>연습할 것</span><textarea name="text" rows="4" placeholder="예) 매일 아이솔레이션 10분" required>${esc(it.text)}</textarea></label>
      ${isNew ? '' : `<label class="check"><input type="checkbox" name="done" ${it.done ? 'checked' : ''}><span>다 했어요</span></label>`}
      <div class="sticky-actions">
        <button class="btn primary grow" type="submit">저장</button>
        ${isNew ? '' : `<button class="btn danger" type="button" data-act="deleteDrill" data-id="${esc(id)}">삭제</button>`}
      </div>
    </form>`;
}

/* ── 👥 관계인 정보 ── */
const contactsList = () => Object.entries(state.db.contacts || {}).filter(([, c]) => !c.deleted).map(([id, c]) => ({ id, ...c }));
function viewContacts(q) {
  const term = (q.get('q') || '').trim().toLowerCase();
  let list = contactsList();
  if (term) list = list.filter((c) => [c.org, c.name, c.phone, c.email, c.note, state.db.orgNotes?.[c.org]?.note].join(' ').toLowerCase().includes(term));
  const groups = new Map();
  for (const c of list.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ko'))) {
    const k = c.org || '';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const orgs = [...groups.keys()].sort((a, b) => (!a) - (!b) || a.localeCompare(b, 'ko'));
  return `
    <section class="hero row between page-head">
      <h1>👥 관계인</h1>
      <div class="head-acts">${searchBtn('contacts', q)}<a class="btn primary sm" href="#/contacts/new">+ 추가</a></div>
    </section>
    ${q.get('s') === '1' || term ? `<form data-form="filter" data-base="contacts" style="margin:10px 0"><input type="search" name="q" value="${esc(term)}" placeholder="기관, 이름, 연락처, 메모 검색" data-autofocus></form>` : ''}
    ${orgs.map((org) => {
      const on = state.db.orgNotes?.[org]?.note;
      return `<section class="card org-group">
        <div class="row between">
          <h3>${org ? '🏢 ' + esc(org) : '기관 미지정'} <span class="tiny">${groups.get(org).length}명</span></h3>
          ${org ? `<a class="btn ghost sm" href="#/org/${encodeURIComponent(org)}">${on ? '기관 메모 수정' : '+ 기관 메모'}</a>` : ''}
        </div>
        ${on ? `<div class="org-note">${esc(on)}</div>` : ''}
        ${groups.get(org).map((c) => `
          <div class="contact">
            <a class="contact-main" href="#/contacts/${encodeURIComponent(c.id)}">
              <b>${esc(c.name || '(이름 없음)')}</b>${c.role ? ` <span class="tiny">${esc(c.role)}</span>` : ''}
              ${c.note ? `<div class="tiny contact-note">${esc(c.note)}</div>` : ''}
            </a>
            <div class="contact-links">
              ${c.phone ? `<a href="tel:${esc(c.phone.replace(/[^\d+]/g, ''))}">📞 ${esc(c.phone)}</a>` : ''}
              ${c.email ? `<a href="mailto:${esc(c.email)}">✉️ ${esc(c.email)}</a>` : ''}
            </div>
          </div>`).join('')}
      </section>`;
    }).join('')}
    ${list.length ? '' : empty(term ? '검색 결과가 없어요.' : '아직 등록한 관계인이 없어요. <b>+ 관계인 추가</b>를 눌러 시작하세요.')}`;
}
function viewContactEdit(id) {
  const isNew = id === 'new';
  const c = isNew ? {} : state.db.contacts?.[id];
  if (!c || c.deleted) return `<a class="btn ghost sm" href="#/contacts">← 관계인 정보</a>${empty('관계인을 찾을 수 없어요.')}`;
  const orgs = [...new Set(contactsList().map((x) => x.org).filter(Boolean))];
  return `
    <a class="btn ghost sm" href="#/contacts">← 관계인 정보</a>
    <section class="hero" style="margin-top:8px"><h1>${isNew ? '관계인 추가' : esc(c.name || c.org || '관계인')}</h1></section>
    <form data-form="contact" data-id="${esc(id)}" style="margin-top:16px">
      <datalist id="orgs">${orgs.map((o) => `<option value="${esc(o)}">`).join('')}</datalist>
      <label class="field"><span>🏢 기관</span><input type="text" name="org" list="orgs" value="${esc(c.org)}" placeholder="예) ○○문화재단"></label>
      <label class="field"><span>👤 담당자 이름</span><input type="text" name="name" value="${esc(c.name)}" placeholder="예) 홍길동"></label>
      <label class="field"><span>직함 · 부서 <em>선택</em></span><input type="text" name="role" value="${esc(c.role)}" placeholder="예) 교육팀 과장"></label>
      <label class="field"><span>📞 연락처</span><input type="tel" name="phone" value="${esc(c.phone)}" placeholder="010-0000-0000"></label>
      <label class="field"><span>✉️ 메일주소</span><input type="email" name="email" value="${esc(c.email)}" placeholder="name@example.com"></label>
      <label class="field"><span>📝 비고 <em>이 담당자에 대한 메모</em></span><textarea name="note" rows="4">${esc(c.note)}</textarea></label>
      <div class="sticky-actions">
        <button class="btn primary grow" type="submit">저장</button>
        ${isNew ? '' : `<button class="btn danger" type="button" data-act="deleteContact" data-id="${esc(id)}">삭제</button>`}
      </div>
    </form>`;
}
function viewOrgNote(org) {
  const n = state.db.orgNotes?.[org]?.note || '';
  const people = contactsList().filter((c) => c.org === org);
  return `
    <a class="btn ghost sm" href="#/contacts">← 관계인 정보</a>
    <section class="hero" style="margin-top:8px"><h1>🏢 ${esc(org)}</h1>
      <p class="muted small">담당자 ${people.length}명: ${people.map((p) => esc(p.name)).join(', ') || '-'}</p></section>
    <form data-form="orgNote" data-org="${esc(org)}" style="margin-top:16px">
      <label class="field"><span>📝 비고 <em>기관에 대한 메모 (협업 이력, 계약 조건, 특이사항 등)</em></span><textarea name="note" rows="8">${esc(n)}</textarea></label>
      <div class="sticky-actions"><button class="btn primary grow" type="submit">저장</button></div>
    </form>`;
}

const viewNotFound = () => `<a class="btn ghost sm" href="#/today">← 오늘</a>${empty('수업을 찾을 수 없어요. 캘린더에서 삭제되었거나 조회 범위 밖일 수 있어요.<br><br><button class="btn sm" data-act="refresh">새로고침</button>')}`;

/* ───────────── router & render ───────────── */
function route() {
  const h = location.hash.slice(1) || '/today';
  const [path, qs] = h.split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { parts, q: new URLSearchParams(qs || '') };
}
const isEditor = (parts) => ['log', 'plan', 'contacts', 'org', 'idea', 'drill', 'trackedit'].includes(parts[0]) && parts[1];
let lastRouteKey = '';
let lastDraftRoute = '';
function render({ soft = false } = {}) {
  const { parts, q } = route();
  const key = location.hash;
  // 백그라운드 새로고침 때 작성 중인 폼을 지우지 않도록
  if (soft && key === lastRouteKey && ((isEditor(parts) && document.querySelector('#app form')) || state.dragging || document.activeElement?.matches?.('[data-cover-text], [data-act-change=fee], [data-act-change=feeManual], [data-act-change=feeTerm]'))) { updateBadge(); return; }
  lastRouteKey = key;
  const app = $('#app');
  const top = parts[0] || 'today';
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === ({ log: 'today', session: 'today', org: 'contacts', pay: 'archive', idea: 'ideas', drill: 'practice', track: 'practice', trackedit: 'practice' }[top] || top)));
  $('#nav').hidden = state.mode === 'none';
  $('#settingsFab').hidden = state.mode === 'none';
  if (state.mode === 'none') { app.innerHTML = viewWelcome(); return; }
  if (!state.lastSync && state.loading) { app.innerHTML = `<div class="empty"><span class="spinner"></span> 캘린더를 불러오는 중…</div>`; return; }
  const v = {
    today: () => viewToday(),
    log: () => viewLog(parts[1], q),
    plan: () => (parts[1] ? viewPlanEdit(parts[1], q) : viewPlanList()),
    archive: () => viewArchive(q),
    pay: () => viewPay(q),
    ideas: () => viewIdeas(q),
    practice: () => viewPractice(q),
    idea: () => viewIdeaEdit(parts[1]),
    drill: () => viewDrillEdit(parts[1]),
    track: () => viewTrack(parts[1], q),
    trackedit: () => viewTrackEdit(parts[1]),
    contacts: () => (parts[1] ? viewContactEdit(parts[1]) : viewContacts(q)),
    org: () => viewOrgNote(parts[1]),
    session: () => viewSession(parts[1]),
    settings: () => {
      // 설정을 열 때 캘린더 목록을 다시 불러와 새로 공유받은 캘린더를 보여줌
      if (state.mode === 'google' && Date.now() - (state.calendarsAt || 0) > 15e3) {
        state.calendarsAt = Date.now();
        fetchCalendars().then(() => location.hash.startsWith('#/settings') && render({ soft: true })).catch(() => {});
      }
      return viewSettings();
    },
  }[top] || viewToday;
  const y = soft ? window.scrollY : 0;
  app.innerHTML = v();
  if (!soft || key !== lastDraftRoute) restoreDrafts(app);
  lastDraftRoute = key;
  initSortables(); initTabSortable();
  if (!soft) { const af = app.querySelector('[data-autofocus]'); if (af && !af.value) af.focus(); }
  window.scrollTo(0, y);
  updateBadge();
}
// 카드 드래그 정렬 (손잡이 ⠿를 잡고 이동, 터치 지원)
function initSortables() {
  if (!window.Sortable) return;
  document.querySelectorAll('#app [data-sortable]').forEach((el) => {
    Sortable.create(el, {
      handle: '.drag-handle', animation: 160, ghostClass: 'drag-ghost', chosenClass: 'drag-chosen',
      forceFallback: true, fallbackOnBody: true, scrollSensitivity: 80,
      onStart: () => { state.dragging = true; document.body.classList.add("is-dragging"); },
      onEnd: () => {
        state.dragging = false; document.body.classList.remove("is-dragging");
        saveOrder(el.dataset.sortable, [...el.children].map((c) => c.dataset.okey).filter(Boolean));
      },
    });
  });
}
// 기록철 인덱스 탭: 길게 눌러(마우스는 바로) 위아래로 이동
function initTabSortable() {
  const el = document.querySelector('#app [data-sortable-tabs]');
  if (!el || !window.Sortable) return;
  Sortable.create(el, {
    animation: 160, ghostClass: 'drag-ghost', chosenClass: 'drag-chosen', forceFallback: true, fallbackOnBody: true,
    delay: 250, delayOnTouchOnly: true, touchStartThreshold: 6, direction: 'vertical',
    onStart: () => { state.dragging = true; document.body.classList.add('is-dragging'); },
    onEnd: (ev) => {
      state.dragging = false; document.body.classList.remove('is-dragging');
      if (ev.oldIndex !== ev.newIndex) { state.tabDragged = Date.now(); saveOrder('binderGenreTabs', [...el.children].map((c) => c.dataset.okey).filter(Boolean)); }
    },
  });
}
// 끌어서 옮긴 직후 생기는 클릭은 무시 (탭이 열리지 않게)
document.addEventListener('click', (e) => {
  if (state.tabDragged && Date.now() - state.tabDragged < 400 && e.target.closest?.('.binder-tab')) { e.preventDefault(); e.stopPropagation(); }
}, true);
// 표지 꾸밈 글: 입력하는 대로 저장
let coverTimer;
document.addEventListener('input', (e) => {
  const t = e.target;
  if (!t.matches?.('[data-cover-text]')) return;
  const ls = t.value.split('\n');
  if (ls.length > 2) t.value = ls.slice(0, 2).join('\n') + ' ' + ls.slice(2).join(' ');
  clearTimeout(coverTimer);
  coverTimer = setTimeout(() => { state.db.cover = { ...(state.db.cover || {}), text: t.value, updatedAt: Date.now() }; saveDb(); }, 500);
});
// 휴대폰: 손잡이(⠿)를 잡은 동안에는 화면이 스크롤되지 않게 (스크롤이 드래그를 취소하지 않도록)
document.addEventListener('touchstart', (e) => { if (e.target.closest?.('.drag-handle')) e.preventDefault(); }, { passive: false });
document.addEventListener('touchmove', (e) => { if (state.dragging) e.preventDefault(); }, { passive: false });
function renderSyncIndicator() {
  const b = $('#syncBtn');
  if (b) b.innerHTML = '<span class="spinner"></span> 동기화 중';
}

/* ───────────── actions ───────────── */
async function connectGoogle() {
  try {
    await requestToken('consent');
    state.mode = 'google';
    LS.set('mode', 'google');
    LS.del('demoSeeded');
    if (LS.get('wasDemo', false)) { state.db = { version: 1, records: {}, classPlans: {}, contacts: {}, orgNotes: {}, ideas: {}, practices: {}, order: {} }; LS.del('wasDemo'); }
    render();
    await fetchCalendars().catch(() => {});
    await refresh(); // 캘린더 + Drive 기록 동기화
    toast('Google 캘린더에 연결됐어요');
    if ('Notification' in window && Notification.permission === 'default') setTimeout(() => toast('설정에서 알림을 허용하면 수업 종료 시 알려드려요'), 1500);
  } catch (e) {
    toast(e.message, 'err');
  }
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const actions = {
  tabColor(el) {
    (state.db.tabColors ||= {})[el.dataset.c] = { color: el.dataset.color, updatedAt: Date.now() };
    state.paletteOpen = true; saveDb(); render();
  },
  connect: () => (DEMO_LINK ? (location.href = location.pathname) : connectGoogle()),
  install: async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; render(); },
  reconnect: async () => { try { await requestToken(''); state.error = null; state.offline = false; await syncDrive(); await refresh(); } catch (e) { toast(e.message, 'err'); } },
  demo: () => { state.mode = 'demo'; LS.set('mode', 'demo'); LS.set('wasDemo', true); location.hash = '#/today'; refresh(); },
  exitDemo: () => {
    if (!confirm('데모를 종료하고 데모 기록을 지울까요?')) return;
    state.mode = 'none'; state.db = { version: 1, records: {}, classPlans: {}, contacts: {}, orgNotes: {}, ideas: {}, practices: {}, order: {} }; state.lessons = []; state.lessonMap = new Map();
    ['mode', 'db', 'demoSeeded', 'demoAnchor', 'notified', 'wasDemo'].forEach(LS.del);
    location.hash = ''; render();
  },
  disconnect: () => {
    if (!confirm('Google 연결을 해제할까요? (Drive에 저장된 기록은 유지돼요)')) return;
    if (state.token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(state.token.access_token, () => {});
    state.mode = 'none'; state.token = null; state.lessons = []; state.lessonMap = new Map();
    ['mode', 'token'].forEach(LS.del);
    location.hash = ''; render();
  },
  refresh: () => (state.offline ? actions.reconnect() : refresh()),
  syncNow: async () => { await refresh(); toast(state.driveOk === false ? '동기화 실패: ' + state.driveError : '동기화했어요'); },
  regrant: async () => {
    try { await requestToken('consent'); state.driveOk = null; await refresh(); render({ soft: true }); }
    catch (e) { toast(e.message, 'err'); }
  },
  deleteIdea: (el) => {
    if (!confirm('이 아이디어를 삭제할까요?')) return;
    state.db.ideas[el.dataset.id] = { ...state.db.ideas[el.dataset.id], deleted: true, updatedAt: Date.now() };
    saveDb(); toast('삭제했어요'); location.hash = '#/ideas';
  },
  deleteTrack: (el) => {
    if (!confirm('이 트래킹 연습을 삭제할까요? 쌓인 실행 기록도 함께 사라져요.')) return;
    state.db.trackers[el.dataset.id] = { ...state.db.trackers[el.dataset.id], deleted: true, updatedAt: Date.now() };
    saveDb(); toast('삭제했어요'); location.hash = '#/practice';
  },
  deleteDrill: (el) => {
    if (!confirm('이 연습을 삭제할까요?')) return;
    state.db.practices[el.dataset.id] = { ...state.db.practices[el.dataset.id], deleted: true, updatedAt: Date.now() };
    saveDb(); toast('삭제했어요');
    if (location.hash.startsWith('#/practice')) render(); else location.hash = '#/practice';
  },
  deleteContact: (el) => {
    if (!confirm('이 관계인 정보를 삭제할까요?')) return;
    const c = state.db.contacts[el.dataset.id];
    state.db.contacts[el.dataset.id] = { ...c, deleted: true, updatedAt: Date.now() }; // 동기화를 위해 삭제 표시만
    saveDb();
    toast('삭제했어요');
    location.hash = '#/contacts';
  },
  reloadCals: async () => {
    try { await fetchCalendars(); render({ soft: true }); toast(`캘린더 ${state.calendars.length}개를 불러왔어요`); }
    catch (e) { toast(e.message, 'err'); }
  },
  closeSheet: () => { $('#sheet').hidden = true; },
  askNotif: async () => { await Notification.requestPermission(); render(); },
  testNotif: () => showSystemNotification('💃 테스트 알림', '수업이 끝나면 이렇게 알려드려요.', appUrl('#/today'), 'dl-test'),
  deleteLog: (el) => {
    if (!confirm('이 수업의 종료 기록을 삭제할까요?')) return;
    touch(el.dataset.id, { log: null });
    toast('삭제했어요');
    history.back();
  },
  exportJson: () => download(`dancelog-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(state.db, null, 2), 'application/json'),
  exportCsv: () => {
    const cols = ['날짜', '시간', '장르', '수업', '장소', '구분', '수업 내용', '잘된 점', '어려웠던 점', '비즈니스 아이디어', '수업 전 연습', '컨디션', '만족도', '링크', '키워드'];
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = archiveEntries().sort((a, b) => a.start - b.start).map((e) => [
      new Date(e.start).toLocaleDateString('ko-KR'), fmtRange(e), e.genre, e.name, e.log.place || e.plan?.place || e.location || '', attOf(e.log),
      e.log.learned, e.log.good, e.log.hard, e.log.feedback, e.plan?.tasks || '', e.log.condition, e.log.satisfaction, e.log.links, (e.log.tags || []).join(', '),
    ].map(q).join(','));
    download(`dancelog-${new Date().toISOString().slice(0, 10)}.csv`, '﻿' + [cols.map(q).join(','), ...rows].join('\r\n'), 'text/csv');
  },
};
document.addEventListener('click', (e) => {
  if (e.target.id === 'sheet') { $('#sheet').hidden = true; return; }
  const el = e.target.closest('[data-act]');
  if (!el || !actions[el.dataset.act]) return;
  if (el.tagName === 'BUTTON') e.preventDefault();
  actions[el.dataset.act](el, e);
});
document.addEventListener('change', async (e) => {
  const el = e.target;
  if (el.dataset.actChange === 'togglePractice') {
    const k = el.dataset.key;
    if (k.startsWith('p:')) {
      const x = state.db.practices[k.slice(2)];
      if (x) { x.done = el.checked; x.updatedAt = Date.now(); saveDb(); }
      // 다 한 연습은 뒤로 보내서 상위 3개 자리를 비워줌
      setTimeout(() => render({ soft: true }), 250);
    } else if (k.startsWith('cp:')) {
      const p = state.db.classPlans[k.slice(3)];
      if (p) { p.tasksDone = el.checked; p.updatedAt = Date.now(); saveDb(); }
    } else {
      const plan = { ...rec(k).plan, tasksDone: el.checked };
      touch(k, { plan });
    }
    el.closest('.note-card')?.classList.toggle('done', el.checked);
    return;
  }
  if (el.dataset.actChange === 'toggleTrack') {
    const t = state.db.trackers?.[el.dataset.id]; if (!t) return;
    const now = Date.now();
    t.days = { ...(t.days || {}), [ymdOf()]: { v: el.checked, at: now } };
    t.updatedAt = now; saveDb();
    setTimeout(() => render({ soft: true }), 150);
    return;
  }
  if (el.dataset.actChange === 'trackMonth') { location.hash = `#/track/${encodeURIComponent(el.dataset.id)}?m=${el.value}`; return; }
  if (el.dataset.actChange === 'tabColorPick') {
    (state.db.tabColors ||= {})[el.dataset.c] = { color: el.value, updatedAt: Date.now() };
    state.paletteOpen = true; saveDb(); render();
    return;
  }
  if (el.dataset.actChange === 'payMonth') { location.hash = '#/pay?m=' + el.value; return; }
  if (['fee', 'feeManual', 'feeMode', 'feeTerm'].includes(el.dataset.actChange)) {
    const k = el.dataset.k, num = () => +String(el.value).replace(/[^0-9]/g, '') || 0;
    if (el.dataset.actChange === 'fee') setPay(k, { fee: num() });
    else if (el.dataset.actChange === 'feeMode') setPay(k, { mode: el.value });
    else if (el.dataset.actChange === 'feeTerm') setPay(k, { term: { ...(state.db.fees?.[k]?.term || {}), [el.dataset.t]: num() } });
    else setPay(k, { manual: { ...(state.db.fees?.[k]?.manual || {}), [el.dataset.m]: num() } });
    render({ soft: true });
    return;
  }
  if (el.dataset.actChange === 'archiveMonth') {
    const p = new URLSearchParams({ c: el.dataset.c, m: el.value });
    if (el.dataset.q) p.set('q', el.dataset.q);
    location.hash = '#/archive?' + p;
    return;
  }
  if (el.dataset.actChange === 'importJson') {
    try {
      const data = JSON.parse(await el.files[0].text());
      if (!data.records) throw new Error('DanceLog 백업 파일이 아니에요.');
      state.db = mergeDb(state.db, data);
      saveDb(); toast('가져오기 완료'); render();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }
  if (el.dataset.cal !== undefined) {
    const set = new Set(state.settings.calendarIds);
    el.checked ? set.add(el.dataset.cal) : set.delete(el.dataset.cal);
    if (!set.size) { el.checked = true; toast('캘린더를 하나 이상 선택해주세요', 'err'); return; }
    state.settings.calendarIds = [...set];
    saveSharedSettings();
    await fetchCalendars().catch(() => {});
    await refresh();
    return;
  }
  if (el.dataset.allcal !== undefined) {
    const set = new Set(state.settings.allCals);
    el.checked ? set.add(el.dataset.allcal) : set.delete(el.dataset.allcal);
    state.settings.allCals = [...set];
    saveSharedSettings();
    await refresh();
    return;
  }
  const key = el.dataset.setting;
  if (!key) return;
  const prev = state.settings[key];
  state.settings[key] = el.type === 'checkbox' ? el.checked : (typeof DEFAULT_SETTINGS[key] === 'number' ? +el.value : el.value);
  SHARED_KEYS.includes(key) ? saveSharedSettings() : saveSettings();
  if (key === 'reminderEvents' && !el.checked && prev) {
    if (confirm('이미 만들어진 미래의 "📝 수업 기록" 알림 일정도 캘린더에서 지울까요?')) {
      try { const n = await removeAllReminderEvents(); toast(`알림 일정 ${n}개를 지웠어요`); } catch (err) { toast(err.message, 'err'); }
    }
  }
  if (key === 'reminderEvents' && el.checked) toast('캘린더에 종료 알림 일정을 만드는 중…');
  if (['genreWords', 'reminderEvents'].includes(key)) await refresh();
  else render({ soft: true });
});

function formSessionLog(fd, s) {
  const plan = rec(s.id).plan;
  return {
    att: ATT.includes(fd.get('att')) ? fd.get('att') : '출강',
    attended: fd.get('att') !== '휴강',
    place: String(fd.get('place') || '').trim(),
    learned: fd.get('learned').trim(),
    good: fd.get('good').trim(),
    hard: fd.get('hard').trim(),
    feedback: fd.get('feedback').trim(),
    condition: +fd.get('condition') || null,
    satisfaction: +fd.get('satisfaction') || null,
    links: fd.get('links').trim(),
    tags: String(fd.get('tags') || '').split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean),
    goalResults: (plan?.goals || []).map((_, i) => !!fd.get('goal_' + i)),
    writtenAt: rec(s.id).log?.writtenAt || Date.now(),
    editedAt: Date.now(),
  };
}
function formPlan(fd, fromId) {
  const plan = { place: String(fd.get('nPlace') || '').trim(), goals: lines(fd.get('nGoals')), tasks: String(fd.get('nTasks') || '').trim(), prep: String(fd.get('nPrep') || '').trim(), fromEventId: fromId, updatedAt: Date.now() };
  return plan.place || plan.goals.length || plan.tasks || plan.prep ? plan : null;
}
async function savePlanFor(target, plan, toCal) {
  touch(target.id, { meta: metaOf(target), plan });
  if (toCal && state.mode === 'google') {
    try { await writePlanToCalendar(target, plan); } catch (e) { toast('캘린더에 계획을 적지 못했어요: ' + e.message, 'err'); }
  }
}
const forms = {
  async log(f) {
    const id = f.dataset.id, s = sessionById(id), fd = new FormData(f);
    const btn = f.querySelector('[type=submit]');
    btn.disabled = true;
    touch(id, { meta: metaOf(s), log: formSessionLog(fd, s) });
    const plan = formPlan(fd, id);
    const next = findNext(s);
    if (plan) {
      if (next) await savePlanFor(next, plan, !!fd.get('toCal'));
      else { (state.db.classPlans ||= {})[s.classKey] = plan; saveDb(); }
    }
    $('#sheet').hidden = true;
    toast('종료 기록을 저장했어요 ✨');
    location.hash = next ? `#/plan/${encodeURIComponent(next.id)}?from=log` : `#/session/${encodeURIComponent(id)}`;
  },
  async plan(f) {
    const id = f.dataset.id, s = sessionById(id), fd = new FormData(f);
    f.querySelector('[type=submit]').disabled = true;
    const old = rec(id).plan;
    const plan = formPlan(fd, old?.fromEventId || null) || { goals: [], tasks: '', prep: '', updatedAt: Date.now() };
    if (old?.tasksDone && plan.tasks === old.tasks) plan.tasksDone = true;
    await savePlanFor(s, plan, !!fd.get('toCal'));
    toast('계획을 저장했어요');
    location.hash = '#/plan';
  },
  filter(f) {
    const inp = f.querySelector('input');
    const p = new URLSearchParams();
    if (inp.dataset.g) p.set('g', inp.dataset.g);
    if (inp.value.trim()) p.set('q', inp.value.trim());
    location.hash = `#/${f.dataset.base}?${p}`;
  },
  contact(f) {
    const fd = new FormData(f);
    const c = Object.fromEntries(['org', 'name', 'role', 'phone', 'email', 'note'].map((k) => [k, String(fd.get(k) || '').trim()]));
    if (!c.org && !c.name) return toast('기관이나 담당자 이름 중 하나는 입력해주세요', 'err');
    let id = f.dataset.id;
    const now = Date.now();
    if (id === 'new') id = 'c' + now.toString(36) + Math.random().toString(36).slice(2, 6);
    state.db.contacts ||= {};
    state.db.contacts[id] = { ...(state.db.contacts[id] || { createdAt: now }), ...c, updatedAt: now };
    saveDb();
    toast('저장했어요');
    location.hash = '#/contacts';
  },
  idea(f) {
    const text = String(new FormData(f).get('text') || '').trim();
    if (!text) return toast('내용을 입력해주세요', 'err');
    let id = f.dataset.id; const now = Date.now();
    if (id === 'new') id = 'i' + now.toString(36) + Math.random().toString(36).slice(2, 6);
    state.db.ideas ||= {};
    state.db.ideas[id] = { ...(state.db.ideas[id] || { createdAt: now }), text, updatedAt: now };
    saveDb(); toast('아이디어를 저장했어요'); location.hash = '#/ideas';
  },
  track(f) {
    const text = String(new FormData(f).get('text') || '').trim();
    if (!text) return toast('내용을 입력해주세요', 'err');
    let id = f.dataset.id; const now = Date.now();
    if (id === 'new') id = 't' + now.toString(36) + Math.random().toString(36).slice(2, 6);
    const cur = state.db.trackers?.[id] || { createdAt: now, days: {} };
    (state.db.trackers ||= {})[id] = { ...cur, text, updatedAt: now };
    saveDb(); toast('트래킹 연습을 저장했어요'); location.hash = '#/practice';
  },
  drill(f) {
    const fd = new FormData(f);
    const text = String(fd.get('text') || '').trim();
    if (!text) return toast('내용을 입력해주세요', 'err');
    let id = f.dataset.id; const now = Date.now();
    const isNew = id === 'new';
    if (isNew) id = 'p' + now.toString(36) + Math.random().toString(36).slice(2, 6);
    state.db.practices ||= {};
    const cur = state.db.practices[id] || { createdAt: now, done: false };
    state.db.practices[id] = { ...cur, text, done: isNew ? false : !!fd.get('done'), updatedAt: now };
    saveDb(); toast('연습을 저장했어요'); location.hash = '#/practice';
  },
  orgNote(f) {
    (state.db.orgNotes ||= {})[f.dataset.org] = { note: String(new FormData(f).get('note') || '').trim(), updatedAt: Date.now() };
    saveDb();
    toast('기관 메모를 저장했어요');
    location.hash = '#/contacts';
  },
  search(f) {
    const inp = f.querySelector('input');
    const p = new URLSearchParams();
    if (inp.dataset.g) p.set('g', inp.dataset.g);
    if (inp.dataset.c) p.set('c', inp.dataset.c);
    if (inp.value.trim()) p.set('q', inp.value.trim());
    location.hash = '#/archive?' + p;
  },
};
// 종료 기록의 장소를 바꾸면, 직접 손대지 않은 '다음 수업 장소'도 같이 바뀌게
document.addEventListener('input', (e) => {
  const f = e.target.form;
  if (!f || f.dataset.form !== 'log') return;
  if (e.target.name === 'nPlace') e.target.dataset.touched = '1';
  if (e.target.name === 'place' && f.nPlace && !f.nPlace.dataset.touched) f.nPlace.value = e.target.value;
});
document.addEventListener('submit', (e) => {
  const f = e.target;
  if (!f.dataset.form || !forms[f.dataset.form]) return;
  e.preventDefault();
  const dk = draftKey(f);
  clearTimeout(draftTimer); draftSubmittedAt = Date.now();
  forms[f.dataset.form](f);
  if (dk) LS.del(dk); // 저장했으면 임시 저장본은 지움
});

/* ───────────── 쓰다 만 글 임시 저장 (다른 탭에 갔다 와도 그대로) ───────────── */
const DRAFT_FORMS = ['log', 'plan', 'idea', 'drill', 'track', 'contact', 'orgNote'];
let draftTimer;
function draftKey(f) {
  if (!DRAFT_FORMS.includes(f?.dataset?.form)) return '';
  return 'draft:' + f.dataset.form + ':' + (f.dataset.id || f.dataset.org || location.hash.split('?')[0]);
}
function saveDraft(f) {
  const k = draftKey(f); if (!k) return;
  const v = {};
  for (const el of f.elements) {
    if (!el.name || el.type === 'submit' || el.type === 'button' || el.type === 'file') continue;
    if (el.type === 'checkbox') (v[el.name] ||= []).push(...(el.checked ? [el.value] : []));
    else if (el.type === 'radio') { if (el.checked) v[el.name] = el.value; else v[el.name] ??= null; }
    else v[el.name] = el.value;
  }
  LS.set(k, { v, at: Date.now() });
}
function restoreDrafts(root) {
  let restored = false;
  root.querySelectorAll('form[data-form]').forEach((f) => {
    const k = draftKey(f); if (!k) return;
    const d = LS.get(k, null);
    if (!d) return;
    if (Date.now() - (d.at || 0) > 30 * DAY) { LS.del(k); return; }
    for (const el of f.elements) {
      if (!el.name || !(el.name in d.v)) continue;
      const val = d.v[el.name];
      if (el.type === 'checkbox') el.checked = Array.isArray(val) && val.includes(el.value);
      else if (el.type === 'radio') el.checked = val === el.value;
      else if (el.type !== 'file') el.value = val ?? '';
    }
    restored = true;
  });
  if (restored) toast('쓰던 내용을 불러왔어요');
}
const onDraftInput = (e) => {
  const f = e.target.closest?.('form[data-form]');
  if (!f || !draftKey(f)) return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => saveDraft(f), 250);
};
document.addEventListener('input', onDraftInput);
document.addEventListener('change', onDraftInput);
// 탭을 옮기거나 앱을 내릴 때 바로 저장
let draftSubmittedAt = 0;
window.addEventListener('hashchange', () => { clearTimeout(draftTimer); if (Date.now() - draftSubmittedAt > 1500) document.querySelectorAll('#app form[data-form]').forEach(saveDraft); }, true);
document.addEventListener('pointerdown', (e) => { if (e.target.closest?.('a[href^="#"], [data-nav]')) document.querySelectorAll('#app form[data-form]').forEach(saveDraft); }, true);
window.addEventListener('pagehide', () => document.querySelectorAll('#app form[data-form]').forEach(saveDraft));

/* ───────────── boot ───────────── */
window.addEventListener('hashchange', () => render());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (Date.now() - state.lastSync > 5 * MIN) refresh({ quiet: true }); else checkEnded();
});
setInterval(checkEnded, 20e3);                                  // 수업 종료 감지
setInterval(() => document.visibilityState === 'visible' && refresh({ quiet: true }), 10 * MIN);

(async function boot() {
  registerSW();
  render();
  if (state.mode === 'demo') return refresh();
  if (state.mode === 'google') {
    // 저장해 둔 일정으로 즉시 표시 (로그인 없이 바로 보기·기록 가능)
    const cached = LS.get('events', null);
    if (cached) { try { processEvents(cached); render(); } catch {} }
    if (!state.token || state.token.exp < Date.now()) {
      // 토큰 만료: 로그인 창을 띄우지 않고 저장된 일정으로 계속 사용, [동기화]를 누르면 연결
      state.offline = true; state.lastSync = Date.now();
      render();
      return;
    }
    fetchCalendars().catch(() => {});
    refresh(); // 캘린더 + Drive 기록 동기화
  }
})();
