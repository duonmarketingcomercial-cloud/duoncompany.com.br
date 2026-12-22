/* Ponte entre o sistema DUON e o Firebase.
   O sistema foi escrito para a API window.claude.use(...). Este arquivo oferece a mesma API
   usando Firebase Auth (login), Firestore (dados) e Storage (arquivos). */
import { initializeApp } from 'firebase/app';
import { getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, sendEmailVerification, sendPasswordResetEmail, signOut, reload,
  reauthenticateWithPopup, linkWithPopup, signInWithRedirect, getRedirectResult,
  reauthenticateWithRedirect, linkWithRedirect } from 'firebase/auth';
import { getFirestore, doc, collection, onSnapshot, getDoc, setDoc, updateDoc, deleteDoc, query, where } from 'firebase/firestore';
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
    async update(d) { await updateDoc(doc(fs, p), enc(d) || {}); },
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
window.DUON_FB = { sair: () => signOut(auth).then(() => location.reload()), get nome() { return S.nome; }, get email() { return S.email; }, get papel() { return S.role; } };

/* ---------- tela de login ---------- */
const css = `
#dlg{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;padding:20px;background:radial-gradient(90% 90% at 50% 35%,#A51413 0%,#8E1110 40%,#660909 100%);font:15px/1.45 'Hanken Grotesk',system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0E0C0C}
#dlg .c{width:min(420px,100%);background:#F4F1F0;border-radius:24px;padding:30px 28px;box-shadow:0 30px 80px rgb(0 0 0/.35);display:grid;gap:14px}
#dlg .dlgo{display:flex;align-items:center;gap:12px}#dlg .dlgo .lgo{flex:none;width:52px;height:52px;color:#C80B0A;display:block}
#dlg .dlgo .lgt{display:block;font-weight:700;letter-spacing:.14em;font-size:22px;line-height:1.1;white-space:nowrap;color:#C80B0A}#dlg .dlgo small{display:block;letter-spacing:.14em;font:400 11.5px/1.5 Questrial,sans-serif;text-transform:uppercase;color:#C80B0A;white-space:nowrap}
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
  box.innerHTML = `<div class="c" role="dialog" aria-labelledby="dlt"><div class="dlgo"><svg class="lgo" viewBox="0 0 169 166" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M9.3 160.9 C0.0 139.2 0.3 115.2 10.0 94.2 C18.1 76.7 31.8 62.8 49.0 54.5 C58.3 50.1 69.0 47.2 78.7 46.6 L81.2 46.4 L81.2 43.1 L81.2 39.9 L77.1 39.4 C61.1 37.8 46.9 31.5 34.9 20.6 C29.4 15.6 24.3 9.2 20.6 2.8 C20.5 2.6 21.5 2.5 25.4 2.5 L30.4 2.5 L31.2 3.9 C34.2 8.8 39.5 14.7 44.9 19.2 C47.1 21.0 53.0 24.8 55.6 26.2 C62.6 29.7 71.8 32.4 78.9 32.9 L81.2 33.1 L81.2 27.4 L81.2 21.8 L84.6 21.8 L88.0 21.8 L88.0 27.4 L88.0 33.0 L89.1 33.0 C95.8 33.0 108.2 29.4 115.4 25.2 C124.5 20.0 131.5 13.6 137.3 5.1 L139.0 2.5 L143.9 2.5 L148.8 2.5 L148.1 3.7 C139.1 19.2 123.3 31.6 106.0 36.7 C100.8 38.2 95.3 39.3 90.3 39.6 L88.0 39.8 L88.0 43.1 L88.0 46.4 L90.6 46.6 C98.1 47.1 107.1 49.1 114.5 52.0 C134.3 59.7 150.4 74.9 159.2 94.2 C162.8 102.1 165.1 110.3 166.3 119.6 C166.8 123.5 166.7 134.4 166.2 138.4 C165.0 146.5 163.1 153.6 160.1 160.8 L158.9 163.5 L152.1 163.5 C148.3 163.5 145.2 163.4 145.2 163.4 C145.2 163.3 145.7 162.5 146.3 161.6 C148.7 157.6 151.4 151.7 153.0 146.6 C159.6 125.9 156.5 103.4 144.4 85.2 C140.7 79.6 134.5 72.9 129.2 68.7 C118.3 59.9 104.4 54.5 90.2 53.4 L88.0 53.2 L88.0 60.1 L88.0 67.0 L84.6 67.0 L81.2 67.0 L81.2 60.1 L81.3 53.2 L79.1 53.4 C64.9 54.5 51.0 59.9 40.0 68.7 C34.7 72.9 28.6 79.6 24.8 85.2 C9.7 108.1 8.9 137.8 22.9 161.4 C23.5 162.4 24.0 163.3 24.0 163.4 C24.0 163.5 20.9 163.5 17.2 163.5 L10.3 163.5 L9.3 160.9 Z"/></svg><div class="lgt">DUON<small>Marketing · Studio</small></div></div>${html}</div>`;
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
    try { const s = await getDoc(doc(fs, 'equipe/' + S.email)); if (s.exists()) { const d = s.data(); S.role = 'equipe'; S.nome = d.nome || ''; } } catch (e) { console.warn('[duon] equipe', e.code || e); }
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
