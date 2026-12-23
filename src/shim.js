/* Ponte entre o sistema DUON e o Firebase.
   O sistema foi escrito para a API window.claude.use(...). Este arquivo oferece a mesma API
   usando Firebase Auth (login), Firestore (dados) e Storage (arquivos). */
import { initializeApp } from 'firebase/app';
import { getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, sendEmailVerification, sendPasswordResetEmail, signOut, reload,
  reauthenticateWithPopup, linkWithPopup, signInWithRedirect, getRedirectResult,
  reauthenticateWithRedirect, linkWithRedirect } from 'firebase/auth';
import { getFirestore, doc, collection, onSnapshot, getDoc, setDoc, updateDoc, deleteDoc, query, where, FieldPath } from 'firebase/firestore';
import { getStorage, ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { firebaseConfig, OWNERS } from './config.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
auth.languageCode = 'pt';
const fs = getFirestore(app);
let storage = null;
try { storage = getStorage(app); } catch (e) { storage = null; }

const S = { user: null, email: '', role: null, nome: '' }; // role: 'dono' | 'equipe' | 'cliente'
let resolveReady; const ready = new Promise(r => (resolveReady = r));

/* ---------- conversão de dados (o Firestore não aceita undefined nem lista dentro de lista) ---------- */
function enc(v) {
  if (v === undefined || typeof v === 'function') return undefined;
  if (v === null || typeof v !== 'object') return (typeof v === 'number' && !isFinite(v)) ? null : v;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(x => Array.isArray(x) ? { __a: enc(x) } : (enc(x) === undefined ? null : enc(x)));
  const o = {}; for (const k in v) { const e = enc(v[k]); if (e !== undefined) o[k] = e; } return o;
}
function dec(v) {
  if (v === null || typeof v !== 'object') return v;
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  if (Array.isArray(v)) return v.map(dec);
  const ks = Object.keys(v); if (ks.length === 1 && ks[0] === '__a' && Array.isArray(v.__a)) return v.__a.map(dec);
  const o = {}; for (const k of ks) o[k] = dec(v[k]); return o;
}
const wrapDoc = s => ({ id: s.id, exists: s.exists(), data: () => (s.exists() ? dec(s.data()) : undefined), metadata: { fromCache: s.metadata.fromCache } });
const autoId = () => doc(collection(fs, '_')).id;

/* Coleções que só a dona vê inteiras. Os outros veem só o que é deles (campo pessoa). */
const PESSOAIS = ['fin', 'folha', 'ganhos', 'uber'];
const CONFIG_EQUIPE = ['geral'];

function mkDoc(p) {
  return {
    id: p.split('/').pop(), path: p,
    async get() { return wrapDoc(await getDoc(doc(fs, p))); },
    async set(d) { await setDoc(doc(fs, p), enc(d) || {}); },
    // update mescla campos aninhados (como a versão anterior): {etapas:{x:{s:1}}} altera só etapas.x.s
    async update(d) {
      const pares = [];
      const walk = (o, cam) => { for (const k in o) { const v = o[k]; if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) walk(v, [...cam, k]); else pares.push(new FieldPath(...cam, k), v); } };
      walk(enc(d) || {}, []);
      if (pares.length) await updateDoc(doc(fs, p), ...pares);
    },
    async delete() { await deleteDoc(doc(fs, p)); },
    onSnapshot(next, err) { return onSnapshot(doc(fs, p), s => next(wrapDoc(s)), err || (e => console.warn('[duon]', p, e.code || e))); },
    collection: c => mkCol(p + '/' + c)
  };
}
function mkCol(p) {
  return {
    path: p,
    doc: id => mkDoc(p + '/' + (id || autoId())),
    onSnapshot(next, err) {
      const onErr = err || (e => console.warn('[duon]', p, e.code || e));
      if (S.role !== 'dono' && p === 'config') {
        // a equipe só lê configurações gerais (nunca o financeiro)
        const docs = {}; const emit = () => next({ docs: Object.values(docs), metadata: { fromCache: false } });
        const uns = CONFIG_EQUIPE.map(id => onSnapshot(doc(fs, 'config/' + id), s => { if (s.exists()) docs[id] = wrapDoc(s); else delete docs[id]; emit(); }, onErr));
        return () => uns.forEach(u => u());
      }
      let q = collection(fs, p);
      if (S.role !== 'dono' && PESSOAIS.includes(p)) q = query(q, where('pessoa', '==', S.nome || '-'));
      return onSnapshot(q, s => next({ docs: s.docs.map(wrapDoc), metadata: { fromCache: s.metadata.fromCache } }), onErr);
    }
  };
}
const dbApi = { doc: mkDoc, collection: mkCol };

const userApi = {
  canEdit: async () => S.role === 'dono' || S.role === 'equipe',
  isOwner: async () => S.role === 'dono',
  can: async () => S.role === 'dono' || S.role === 'equipe',
  id: async () => S.email,
  me: async () => ({ id: S.email, name: S.nome || (S.user && S.user.displayName) || S.email, email: S.email }),
  profiles: async ids => Object.fromEntries((ids || []).map(i => [i, { id: i, name: i }])),
  search: async q => { const e = String(q || '').trim().toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? [{ id: e, name: e }] : []; }
};

const assetsApi = {
  async upload(blob) {
    if (!storage) throw new Error('Armazenamento de arquivos ainda não ativado no Firebase.');
    const nome = (blob && blob.name ? blob.name : 'arquivo').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(-80);
    const path = `arquivos/${new Date().toISOString().slice(0, 7)}/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}-${nome}`;
    const r = ref(storage, path);
    await uploadBytes(r, blob, { contentType: blob.type || 'application/octet-stream' });
    const url = await getDownloadURL(r);
    return { id: path, url, contentType: blob.type || '' };
  }
};

/* ---------- Google Agenda (API do Google Calendar com o login Google da pessoa) ---------- */
const GCAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const TZ = 'America/Sao_Paulo';
let gTok = null, gExp = 0;
const gErr = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };
function gCached() {
  if (gTok && Date.now() < gExp - 60000) return gTok;
  try { const s = JSON.parse(sessionStorage.getItem('duon-gcal') || 'null'); if (s && s.u === S.email && s.e > Date.now() + 60000) { gTok = s.t; gExp = s.e; return gTok; } } catch (e) {}
  return null;
}
async function gConnect() {
  const p = new GoogleAuthProvider();
  p.addScope('https://www.googleapis.com/auth/calendar.events');
  p.setCustomParameters({ login_hint: S.email, prompt: 'consent' });
  const u = auth.currentUser;
  let r;
  try {
    r = u.providerData.some(x => x.providerId === 'google.com') ? await reauthenticateWithPopup(u, p) : await linkWithPopup(u, p);
  } catch (e) {
    if (e && e.code === 'auth/user-mismatch') throw gErr('conta_errada', 'Escolha a mesma conta Google usada para entrar no sistema.');
    if (e && (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request')) throw gErr('approval_required');
    if (e && (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment')) {
      try { sessionStorage.setItem('duon-gcal-redir', '1'); } catch (x) {}
      if (u.providerData.some(x => x.providerId === 'google.com')) await reauthenticateWithRedirect(u, p); else await linkWithRedirect(u, p);
      throw gErr('redirecionando');
    }
    throw e;
  }
  const c = GoogleAuthProvider.credentialFromResult(r);
  if (!c || !c.accessToken) throw gErr('approval_required');
  gTok = c.accessToken; gExp = Date.now() + 55 * 60 * 1000;
  try { sessionStorage.setItem('duon-gcal', JSON.stringify({ t: gTok, e: gExp, u: S.email })); } catch (e) {}
  refreshWatchers();
  return true;
}
async function gFetch(url, opt = {}) {
  const t = gCached(); if (!t) throw gErr('approval_required');
  const r = await fetch(url, { ...opt, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json', ...(opt.headers || {}) } });
  if (r.status === 401) { gTok = null; gExp = 0; try { sessionStorage.removeItem('duon-gcal'); } catch (e) {} throw gErr('approval_required'); }
  if (r.status === 404 || r.status === 410) throw gErr('tool_error', 'Evento não encontrado');
  if (!r.ok) {
    let j = {}; try { j = await r.json(); } catch (e) {}
    const reason = (((j.error || {}).errors || [])[0] || {}).reason || ((j.error || {}).status) || '';
    if (/accessNotConfigured|SERVICE_DISABLED/i.test(reason + JSON.stringify(j))) throw gErr('api_desativada');
    throw gErr('erro_' + r.status, (j.error && j.error.message) || ('HTTP ' + r.status));
  }
  return r.status === 204 ? {} : r.json();
}
const comFuso = v => /T\d\d:\d\d(:\d\d)?$/.test(v) ? v + '-03:00' : v;
function corpo(a) {
  const b = {};
  if (a.summary != null) b.summary = a.summary;
  if (a.description != null) b.description = a.description;
  if (a.startTime) b.start = a.allDay ? { date: String(a.startTime).slice(0, 10) } : { dateTime: a.startTime, timeZone: TZ };
  if (a.endTime) b.end = a.allDay ? { date: String(a.endTime).slice(0, 10) } : { dateTime: a.endTime, timeZone: TZ };
  if (a.allDay) { if (b.start) b.start.dateTime = null; if (b.end) b.end.dateTime = null; }
  return b;
}
const watchers = new Set();
async function runWatcher(w) {
  try {
    const a = w.args, q = new URLSearchParams({ timeMin: comFuso(a.startTime), timeMax: comFuso(a.endTime), singleEvents: 'true', orderBy: 'startTime', maxResults: String(Math.min(a.pageSize || 250, 2500)) });
    const j = await gFetch(GCAL + '?' + q.toString());
    w.cb({ type: 'data', result: { payload: { events: j.items || [] }, cache: { storedAt: Date.now() } } });
  } catch (e) { w.cb({ type: 'error', error: { code: e.code || 'erro', message: e.message } }); }
}
function refreshWatchers() { watchers.forEach(runWatcher); }
setInterval(() => { if (gCached()) refreshWatchers(); }, 5 * 60 * 1000);
const mcpApi = {
  connect: gConnect,
  conectado: () => !!gCached(),
  watchTool(server, tool, args, cb) {
    if (tool !== 'list_events') { cb({ type: 'error', error: { code: 'tool_error' } }); return () => {}; }
    const w = { args, cb }; watchers.add(w); runWatcher(w);
    return () => watchers.delete(w);
  },
  invalidate() { refreshWatchers(); },
  async callTool(server, tool, a) {
    if (!gCached()) await gConnect();
    if (tool === 'create_event') { const j = await gFetch(GCAL, { method: 'POST', body: JSON.stringify(corpo(a)) }); return { payload: j }; }
    if (tool === 'update_event') { const j = await gFetch(GCAL + '/' + encodeURIComponent(a.eventId), { method: 'PATCH', body: JSON.stringify(corpo(a)) }); return { payload: j }; }
    if (tool === 'delete_event') { await gFetch(GCAL + '/' + encodeURIComponent(a.eventId) + '?sendUpdates=none', { method: 'DELETE' }); return { payload: {} }; }
    throw gErr('tool_error');
  }
};

window.claude = {
  use: async name => {
    await ready;
    if (!S.role) return null;
    if (name === 'db') return dbApi;
    if (name === 'user') return userApi;
    if (name === 'assets') return S.role === 'cliente' ? null : assetsApi;
    if (name === 'mcp') return S.role === 'cliente' ? null : mcpApi;
    return null; // mcp (agenda), desktop etc. ainda não disponíveis nesta versão
  }
};
window.DUON_FB = { sair: () => signOut(auth).then(() => location.reload()), get nome() { return S.nome; }, get email() { return S.email; }, get papel() { return S.role; }, get espaco() { return S.espaco || ''; } };

/* ---------- tela de login ---------- */
const css = `
#dlg{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;padding:20px;background:radial-gradient(90% 90% at 50% 35%,#A51413 0%,#8E1110 40%,#660909 100%);font:15px/1.45 'Hanken Grotesk',system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0E0C0C}
#dlg .c{width:min(420px,100%);background:#F4F1F0;border-radius:24px;padding:30px 28px;box-shadow:0 30px 80px rgb(0 0 0/.35);display:grid;gap:14px}
#dlg .dlgo{--h:26px;display:flex;align-items:center;justify-content:center;gap:22px;color:#8E1110;margin-bottom:6px}#dlg .dlgo .lc,#dlg .dlgo .ls{display:inline-flex;flex-direction:column;align-items:center;line-height:1}#dlg .dlgo .lc b{display:block;font:800 calc(var(--h)/.71)/1 "Hanken Grotesk",sans-serif;letter-spacing:.02em;white-space:nowrap}#dlg .dlgo .lc b svg{height:.71em;width:auto;margin-right:.04em;display:inline}#dlg .dlgo em{display:block;font:600 calc(var(--h)*.718)/1 "Hanken Grotesk",sans-serif;font-style:normal;letter-spacing:.18em;padding-left:.18em}#dlg .dlgo .lc em{margin-top:calc(var(--h)*-.105)}#dlg .dlgo .ls{gap:calc(var(--h)*.106)}#dlg .dlgo .ls svg{height:calc(var(--h)/.884);width:auto;display:block}#dlg .dlgo .dv{width:1px;align-self:stretch;background:#E6DEDE}
#dlg h1{margin:4px 0 0;font-size:24px;font-weight:700;font-family:'Hanken Grotesk',sans-serif}#dlg p{margin:0;color:#6b5e63}
#dlg button{min-height:46px;border-radius:12px;border:1px solid #E6DEDE;background:#fff;color:#0E0C0C;font:400 15px/1 Questrial,sans-serif;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:10px;padding:0 16px}
#dlg button.p{background:#8E1110;border-color:#8E1110;color:#F4F1F0}#dlg button:hover{filter:brightness(.97)}#dlg button:disabled{opacity:.6;cursor:wait}
#dlg label{display:grid;gap:6px;font-weight:600;font-size:13px;color:#4a3d42}#dlg input{min-height:46px;border-radius:12px;border:1px solid #E6DEDE;padding:0 14px;font:inherit;outline:none}#dlg input:focus{border-color:#8E1110;box-shadow:0 0 0 3px rgb(142 17 16/.15)}
#dlg .or{display:flex;align-items:center;gap:10px;color:#9b8c91;font-size:12px}#dlg .or:before,#dlg .or:after{content:"";flex:1;height:1px;background:#eee2e5}
#dlg .lk{border:0;background:none;min-height:auto;padding:0;color:#8E1110;font-weight:600;font-size:13.5px;text-decoration:underline;justify-content:flex-start}
#dlg .row{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap}#dlg .er{color:#b3261e;font-size:13.5px;min-height:1em}#dlg .ok{color:#1f7a45;font-size:13.5px}
@media(prefers-color-scheme:dark){#dlg .c{background:#1d1115;color:#f3e9ec}#dlg p{color:#bfaeb4}#dlg button{background:#2a1a1f;color:#f3e9ec;border-color:#3d2a30}#dlg input{background:#2a1a1f;color:#f3e9ec;border-color:#3d2a30}#dlg label{color:#d9c8ce}}
`;
const G = '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
const MSG = {
  'auth/invalid-credential': 'E-mail ou senha incorretos.', 'auth/wrong-password': 'E-mail ou senha incorretos.', 'auth/user-not-found': 'Não existe conta com esse e-mail. Use “Primeiro acesso”.',
  'auth/email-already-in-use': 'Esse e-mail já tem conta. Use “Entrar” ou “Esqueci a senha”.', 'auth/weak-password': 'A senha precisa ter pelo menos 6 caracteres.',
  'auth/invalid-email': 'E-mail inválido.', 'auth/popup-closed-by-user': 'A janela do Google foi fechada antes de terminar.', 'auth/popup-blocked': 'O navegador bloqueou a janela do Google. Permita pop-ups e tente de novo.',
  'auth/too-many-requests': 'Muitas tentativas. Aguarde alguns minutos.', 'auth/network-request-failed': 'Sem conexão com a internet.', 'auth/unauthorized-domain': 'Este endereço ainda não foi autorizado no Firebase (Authentication → Configurações → Domínios autorizados).'
};
const em = e => MSG[e && e.code] || ('Não foi possível entrar (' + ((e && e.code) || 'erro') + ').');
let box = null;
function tela(html) {
  if (!box) { const st = document.createElement('style'); st.textContent = css; document.head.append(st); box = document.createElement('div'); box.id = 'dlg'; document.body.append(box); }
  box.innerHTML = `<div class="c" role="dialog" aria-labelledby="dlt"><div class="dlgo" role="img" aria-label="DUON Company e DUON Studio"><span class="lc"><b><svg viewBox="16 14 66 72" aria-hidden="true"><path fill="currentColor" d="M16 14H36V86H16Z"/><path fill="currentColor" d="M42 14H46A36 36 0 0 1 58 16.06V83.94A36 36 0 0 1 46 86H42Z"/><path fill="currentColor" d="M64 18.82A36 36 0 0 1 64 81.18Z"/></svg>UON</b><em>COMPANY</em></span><i class="dv"></i><span class="ls"><svg viewBox="0 0 323.8 95.0" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M114.19 94.38 C113.96 94.20 113.62 94.15 111.69 93.99 C108.92 93.76 107.33 93.56 105.65 93.24 C99.02 91.97 92.97 89.27 87.90 85.34 C86.57 84.31 84.04 81.83 83.06 80.60 C79.53 76.17 77.25 70.70 76.79 65.60 C76.71 64.73 76.66 56.53 76.63 38.58 L76.59 12.80 L88.79 12.80 L101.00 12.80 L101.00 28.33 C101.01 44.76 101.13 58.10 101.30 60.75 C101.44 62.97 101.55 63.90 102.01 66.60 C102.77 71.12 103.72 74.24 105.23 77.25 C107.27 81.33 110.46 84.53 114.34 86.40 C117.76 88.04 121.88 88.90 126.40 88.90 C130.35 88.90 132.64 88.23 134.37 86.57 C135.07 85.89 135.28 85.62 135.65 84.86 C136.18 83.79 136.36 82.85 136.26 81.69 C136.18 80.69 135.98 80.04 135.42 78.95 C135.02 78.16 134.79 77.88 133.66 76.74 C132.23 75.32 131.73 74.95 128.55 73.00 C123.96 70.18 122.20 68.77 120.79 66.77 C119.82 65.39 119.01 63.45 118.59 61.45 C118.27 59.93 118.21 56.45 118.16 34.07 L118.12 12.80 L130.43 12.80 L142.73 12.80 L142.67 42.43 L142.61 72.05 L142.35 73.49 C141.53 78.11 140.25 81.21 137.88 84.32 C136.25 86.46 134.88 87.74 132.53 89.30 C129.65 91.21 126.15 92.59 122.15 93.39 C120.45 93.73 119.53 93.84 116.91 94.04 C115.34 94.16 115.03 94.21 114.79 94.39 C114.46 94.64 114.51 94.64 114.19 94.38 Z M186.30 93.90 C183.78 93.73 179.92 92.92 177.39 92.04 C172.07 90.20 167.43 87.46 163.46 83.82 C162.06 82.53 159.63 80.01 158.88 79.07 C155.74 75.10 153.01 69.75 151.55 64.75 C149.27 56.87 149.27 49.36 151.55 41.45 C152.25 39.05 153.77 35.24 154.78 33.40 C159.83 24.13 167.79 17.48 177.92 14.06 C183.96 12.02 191.61 11.65 198.49 13.05 C205.20 14.42 212.34 18.21 217.47 23.13 C223.09 28.54 227.04 35.33 228.90 42.80 C229.92 46.87 230.26 49.87 230.17 53.95 C230.09 57.36 229.74 59.92 228.90 63.25 C227.18 70.03 224.12 75.78 219.45 81.01 C216.48 84.34 211.76 87.91 207.49 90.05 C203.63 92.00 198.70 93.48 195.05 93.80 C193.41 93.94 187.83 94.01 186.30 93.90 Z M0.41 71.84 C0.41 48.90 0.52 34.87 0.70 33.00 C0.92 30.72 1.90 27.39 3.05 25.05 C4.15 22.79 5.42 21.08 7.39 19.18 C9.90 16.75 12.43 15.28 16.30 14.00 C20.27 12.69 24.03 12.10 28.45 12.10 C37.64 12.10 45.74 14.96 53.06 20.77 C54.55 21.96 57.64 25.07 58.92 26.68 C63.86 32.88 66.79 39.87 67.97 48.21 C68.22 50.00 68.22 56.19 67.97 58.00 C66.30 70.01 59.98 80.24 50.20 86.77 C45.57 89.86 40.13 91.97 34.52 92.85 C32.60 93.14 29.80 93.21 15.08 93.27 L0.40 93.33 L0.41 71.84 Z M238.67 91.88 C238.63 91.09 238.60 73.01 238.60 51.69 L238.60 12.92 L239.28 12.85 C240.01 12.78 245.62 12.95 247.80 13.10 C257.86 13.84 264.72 18.00 270.77 27.05 C272.60 29.78 275.35 34.50 278.03 39.51 C278.67 40.70 279.43 42.09 279.73 42.61 C285.89 53.31 294.46 69.10 296.71 73.91 C297.21 74.98 297.73 76.00 297.86 76.17 C298.30 76.75 299.11 76.78 299.59 76.23 C299.81 75.97 299.82 75.93 299.76 74.81 C299.42 69.02 297.99 60.97 296.34 55.62 C295.46 52.79 294.23 49.79 292.86 47.14 C291.13 43.82 289.97 42.17 284.92 35.85 C280.68 30.54 278.96 27.16 277.95 22.15 C277.54 20.12 277.20 16.45 277.20 14.08 L277.20 12.80 L289.45 12.80 L301.70 12.80 L301.70 38.08 C301.70 51.98 301.67 70.07 301.63 78.28 L301.57 93.20 L301.14 93.20 L300.71 93.20 L300.65 92.62 C300.54 91.64 300.10 89.59 299.84 88.82 C298.87 85.92 296.74 83.69 293.36 82.05 C291.57 81.18 290.02 80.63 285.51 79.30 C280.21 77.74 278.51 77.13 275.95 75.91 C273.27 74.62 271.07 73.14 269.21 71.35 C267.91 70.09 266.85 68.78 265.54 66.80 C264.36 65.01 263.95 64.30 255.47 49.33 C243.56 28.32 242.41 26.32 241.98 25.92 C241.45 25.43 240.67 25.48 240.26 26.03 C240.06 26.30 240.06 26.31 240.23 28.58 C240.59 33.25 241.31 38.96 242.00 42.64 C243.78 52.10 246.27 58.38 250.65 64.50 C251.64 65.87 252.27 66.68 255.71 70.95 C259.53 75.70 260.89 78.18 261.93 82.36 C262.33 83.95 262.53 85.11 262.74 86.95 C262.91 88.39 263.10 91.42 263.10 92.56 L263.10 93.30 L250.92 93.30 L238.73 93.30 L238.67 91.88 Z M47.00 87.83 C49.50 87.24 51.54 85.18 52.43 82.34 C52.98 80.59 53.05 79.99 53.05 76.85 C53.04 74.35 53.01 73.75 52.82 72.50 C51.40 63.35 46.48 51.95 39.52 41.65 C35.67 35.95 31.46 31.01 26.95 26.89 C18.08 18.79 11.51 16.35 8.17 19.89 C7.20 20.92 7.08 21.31 7.02 23.51 C6.98 25.25 6.98 25.27 7.28 26.13 C7.72 27.40 8.13 28.03 9.30 29.20 C10.47 30.37 11.58 31.19 13.95 32.65 C18.04 35.16 19.51 36.21 20.96 37.65 C22.80 39.48 23.89 41.50 24.65 44.50 L24.90 45.49 L24.90 54.82 C24.90 59.95 24.93 66.69 24.96 69.80 L25.02 75.45 L27.29 77.71 C33.02 83.41 37.58 86.46 42.10 87.59 C44.17 88.10 45.56 88.17 47.00 87.83 Z M207.95 87.96 C210.05 87.59 211.19 87.07 212.28 86.01 C213.11 85.20 213.49 84.65 214.06 83.45 C214.93 81.61 215.16 80.00 215.07 76.20 C214.98 72.51 214.59 70.02 213.54 66.36 C211.62 59.71 207.81 51.55 203.24 44.29 C197.15 34.63 189.79 26.50 183.00 21.95 C180.66 20.39 178.45 19.31 176.30 18.68 C175.38 18.41 175.05 18.37 173.62 18.33 C172.19 18.28 171.88 18.30 171.05 18.50 C169.57 18.84 168.82 19.26 167.69 20.39 C166.64 21.45 166.14 22.28 165.67 23.75 C165.16 25.37 165.15 25.43 165.15 29.35 C165.15 32.76 165.17 33.15 165.38 34.35 C166.90 42.98 171.08 52.91 177.28 62.65 C180.69 68.00 184.22 72.48 188.40 76.74 C193.46 81.90 198.04 85.28 202.23 86.94 C203.33 87.38 206.11 88.06 206.90 88.09 C207.04 88.10 207.51 88.04 207.95 87.96 Z M313.71 16.60 C310.85 16.00 308.44 13.89 307.50 11.14 C307.18 10.22 307.05 8.70 307.18 7.51 C307.39 5.66 308.03 4.37 309.45 2.94 C310.76 1.62 312.21 0.86 314.01 0.54 C317.43 -0.06 320.90 1.78 322.50 5.02 C323.08 6.22 323.31 7.21 323.31 8.60 C323.31 10.82 322.61 12.55 321.06 14.19 C320.07 15.22 318.64 16.08 317.25 16.46 C316.55 16.65 314.37 16.74 313.71 16.60 Z M317.66 10.98 L320.11 8.55 L317.68 6.12 L315.25 3.70 L312.81 6.14 L310.36 8.59 L312.69 10.99 C313.98 12.32 315.07 13.40 315.12 13.40 C315.18 13.40 316.32 12.31 317.66 10.98 Z"/></svg><em>STUDIO</em></span></div>${html}</div>`;
  return box;
}
const $ = s => box.querySelector(s);
function telaLogin(modo, aviso) {
  const cad = modo === 'cadastro';
  tela(`<h1 id="dlt">${cad ? 'Primeiro acesso' : 'Entrar'}</h1><p>${cad ? 'Crie uma senha para o e-mail que a DUON cadastrou para você.' : 'Use o e-mail cadastrado pela DUON.'}</p>
   <button type="button" id="gg">${G} Entrar com Google</button><div class="or">ou com e-mail e senha</div>
   <form id="fm" style="display:grid;gap:12px"><label>E-mail<input id="ue" type="email" autocomplete="email" required></label>
   <label>${cad ? 'Crie uma senha (mínimo 6 caracteres)' : 'Senha'}<input id="up" type="password" autocomplete="${cad ? 'new-password' : 'current-password'}" required minlength="6"></label>
   <p class="er" id="er" role="alert"></p>${aviso ? `<p class="ok">${aviso}</p>` : ''}<button class="p" id="go">${cad ? 'Criar acesso' : 'Entrar'}</button></form>
   <p style="font-size:12.5px">Se a janela do Google não abrir, permita pop-ups para este site ou entre com e-mail e senha.</p>
   <div class="row"><button type="button" class="lk" id="sw">${cad ? 'Já tenho senha · Entrar' : 'Primeiro acesso · Criar senha'}</button>${cad ? '' : '<button type="button" class="lk" id="fg">Esqueci a senha</button>'}</div>`);
  $('#gg').onclick = async () => { $('#er').textContent = '';
    const pv = new GoogleAuthProvider(); pv.setCustomParameters({ prompt: 'select_account' });
    try { await signInWithPopup(auth, pv); }
    catch (e) {
      if (e && (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment' || e.code === 'auth/web-storage-unsupported')) {
        $('#er').textContent = 'Abrindo o Google nesta mesma aba…'; try { await signInWithRedirect(auth, pv); } catch (x) { $('#er').textContent = em(x); }
      } else $('#er').textContent = em(e);
    } };
  $('#sw').onclick = () => telaLogin(cad ? 'entrar' : 'cadastro');
  if ($('#fg')) $('#fg').onclick = async () => { const e = $('#ue').value.trim(); if (!e) { $('#er').textContent = 'Digite seu e-mail acima e clique de novo em “Esqueci a senha”.'; $('#ue').focus(); return; }
    try { await sendPasswordResetEmail(auth, e); telaLogin('entrar', 'Enviamos um link para criar uma nova senha em ' + e + '. Confira também o spam.'); } catch (x) { $('#er').textContent = em(x); } };
  $('#fm').onsubmit = async ev => { ev.preventDefault(); const b = $('#go'); b.disabled = true; $('#er').textContent = '';
    const e = $('#ue').value.trim(), p = $('#up').value;
    try { if (cad) { const c = await createUserWithEmailAndPassword(auth, e, p); await sendEmailVerification(c.user); } else await signInWithEmailAndPassword(auth, e, p); }
    catch (x) { $('#er').textContent = em(x); b.disabled = false; } };
}
function telaVerificar(u) {
  tela(`<h1 id="dlt">Confirme seu e-mail</h1><p>Enviamos um link de confirmação para <b>${u.email}</b>. Abra o e-mail (confira também o spam), clique no link e depois volte aqui.</p>
   <p class="er" id="er"></p><button class="p" id="jc">Já confirmei</button><button id="rs">Reenviar e-mail</button><button class="lk" id="sx">Usar outra conta</button>`);
  $('#jc').onclick = async () => { await reload(u); if (auth.currentUser.emailVerified) { await auth.currentUser.getIdToken(true); entrar(auth.currentUser); } else $('#er').textContent = 'Ainda não aparece como confirmado. Clique no link do e-mail e tente de novo.'; };
  $('#rs').onclick = async () => { try { await sendEmailVerification(u); $('#er').textContent = 'E-mail reenviado.'; } catch (e) { $('#er').textContent = em(e); } };
  $('#sx').onclick = () => signOut(auth);
}
function telaSemAcesso() {
  tela(`<h1 id="dlt">Acesso ainda não liberado</h1><p>Você entrou como <b>${S.email}</b>, mas esse e-mail ainda não foi liberado pela DUON. Peça para a Natasha liberar o seu acesso com este e-mail.</p>
   <button class="p" id="rt">Tentar de novo</button><button class="lk" id="sx">Usar outra conta</button>`);
  $('#rt').onclick = () => location.reload(); $('#sx').onclick = () => signOut(auth).then(() => location.reload());
}

let entrou = false;
async function entrar(u) {
  if (entrou) return;
  S.user = u; S.email = String(u.email || '').toLowerCase();
  if (OWNERS.map(x => x.toLowerCase()).includes(S.email)) { S.role = 'dono'; S.nome = 'Natasha'; }
  else {
    try { const s = await getDoc(doc(fs, 'equipe/' + S.email)); if (s.exists()) { const d = s.data(); S.role = 'equipe'; S.nome = d.nome || ''; S.espaco = d.espaco === 'studio' ? 'studio' : 'company'; } } catch (e) { console.warn('[duon] equipe', e.code || e); }
    if (!S.role) {
      try { const s = await getDoc(doc(fs, 'portal/' + S.email)); if (s.exists()) S.role = 'cliente'; } catch (e) { /* sem acesso */ }
    }
  }
  if (!S.role) { telaSemAcesso(); return; }
  entrou = true; if (box) { box.remove(); box = null; }
  resolveReady();
}
getRedirectResult(auth).then(r => {
  let veioDaAgenda = false; try { veioDaAgenda = sessionStorage.getItem('duon-gcal-redir') === '1'; sessionStorage.removeItem('duon-gcal-redir'); } catch (e) {}
  if (r && veioDaAgenda) { const c = GoogleAuthProvider.credentialFromResult(r); if (c && c.accessToken) { gTok = c.accessToken; gExp = Date.now() + 55 * 60 * 1000; try { sessionStorage.setItem('duon-gcal', JSON.stringify({ t: gTok, e: gExp, u: String(r.user.email || '').toLowerCase() })); } catch (e) {} } }
}).catch(e => { if (box && box.querySelector('#er')) box.querySelector('#er').textContent = em(e); });
onAuthStateChanged(auth, u => {
  if (!u) { if (!entrou) telaLogin('entrar'); return; }
  const google = u.providerData.some(p => p.providerId === 'google.com');
  if (!u.emailVerified && !google) { telaVerificar(u); return; }
  entrar(u);
});
