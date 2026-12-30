// Régie vidéo : sert l'app, relaie GitHub sans exposer la clé au téléphone, lance le robot. Aucune dépendance.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, rmSync, readdirSync, mkdtempSync, appendFileSync, statSync, statfsSync, createReadStream } from 'node:fs';
import { scryptSync, timingSafeEqual, createHmac, randomBytes } from 'node:crypto';
import { creerCles, envoyer, admis } from './push.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ICI = dirname(fileURLToPath(import.meta.url));
const DATA = process.env.REGIE_DATA || '/var/lib/regie';
const PORT = Number(process.env.PORT || 8377);
const GH = process.env.GITHUB_API_URL || 'https://api.github.com';
const GIT = process.env.TEST_GIT || 'https://github.com/';
const PERIODE = Number(process.env.PERIODE_S || 120) * 1000;
const FCFG = join(DATA, 'serveur.json'), CLONE = join(DATA, 'depot'), FALERTE = join(DATA, 'alerte'), VIDEOS = join(DATA, 'videos');
const cfg = JSON.parse(readFileSync(FCFG, 'utf8')); // depot, jeton, mdp, sel, cle_session, vapid, abonnements[], secrets{}
const PERMIS = ['GOOGLE_CLIENT_SECRET', 'META_APP_SECRET', 'TIKTOK_CLIENT_SECRET', 'ZERNIO_API_KEY'];
const journal = (...x) => console.log(...x);
function sauver() { const t = FCFG + '.tmp'; writeFileSync(t, JSON.stringify(cfg, null, 2), { mode: 0o600 }); renameSync(t, FCFG); }

if (!cfg.vapid) { cfg.vapid = creerCles(); cfg.abonnements = []; delete cfg.ntfy; sauver(); }

async function alerter(texte) {
  let ok = 0, refus = 0;
  for (const a of [...cfg.abonnements]) {
    let c = 0; try { c = await envoyer(a, texte, cfg.vapid); } catch (e) { journal('Notification impossible :', e.message); }
    if (c >= 200 && c < 300) ok++; else { refus = c; journal('Notification refusée, code', c); }
    if (c === 404 || c === 410) { cfg.abonnements = cfg.abonnements.filter(x => x !== a); sauver(); }
  }
  return { ok, refus };
}

// ---------- robot ----------
const envGit = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from('x-access-token:' + cfg.jeton).toString('base64') };
const base = { PATH: process.env.PATH, HOME: DATA, LANG: 'C.UTF-8', TMPDIR: process.env.TMPDIR || '/tmp', ...envGit };
const lancer = (cmd, args, opt = {}) => new Promise((ok, ko) => {
  const p = spawn(cmd, args, { cwd: CLONE, env: base, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90 * 60000, ...opt }); let err = '';
  p.stdout.on('data', d => process.stdout.write(d)); p.stderr.on('data', d => { err = (err + d).slice(-600); });
  p.on('error', ko); p.on('close', c => c ? ko(new Error(`${cmd} ${args[0]} : ${err.trim() || 'code ' + c}`)) : ok());
});
async function synchro() {
  if (!existsSync(join(CLONE, '.git'))) {
    rmSync(CLONE, { recursive: true, force: true }); mkdirSync(CLONE, { recursive: true });
    await lancer('git', ['clone', '-q', '--depth', '1', '--single-branch', `${GIT}${cfg.depot}.git`, '.']);
  } else {
    await lancer('git', ['fetch', '-q', '--depth', '1', 'origin', 'HEAD']);
    await lancer('git', ['reset', '-q', '--hard', 'FETCH_HEAD']);
  }
}
// copie locale de chaque vidéo : pour la regarder, et la garder une fois publiée
const lireJson = f => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; } };
async function copier() {
  const dp = join(CLONE, 'posts'); if (!existsSync(dp)) return; mkdirSync(VIDEOS, { recursive: true });
  const ids = readdirSync(dp).filter(f => /^[\w-]+\.json$/.test(f)).map(f => f.slice(0, -5));
  for (const f of readdirSync(VIDEOS)) if (!ids.includes(f)) rmSync(join(VIDEOS, f), { recursive: true, force: true }); // fiche supprimée
  for (const id of ids) {
    if (existsSync(join(VIDEOS, id)) || lireJson(join(CLONE, 'statuts', id + '.json')).nettoye) continue;
    const d = statfsSync(DATA); if (d.bavail * d.bsize < 2e9) { journal('Moins de 2 Go libres : copie des vidéos suspendue'); return; }
    const t = mkdtempSync(join(DATA, 'copie-'));
    try {
      await lancer('git', ['fetch', '-q', '--depth', '1', 'origin', `refs/heads/video/${id}`]);
      await lancer('git', ['archive', '-o', join(t, 'v.tar'), 'FETCH_HEAD']); await lancer('tar', ['xf', join(t, 'v.tar'), '-C', t]);
      const l = readdirSync(t).filter(f => f.startsWith('partie-')).sort(); if (!l.length) throw new Error('branche vide');
      for (const f of l) appendFileSync(join(t, 'video'), readFileSync(join(t, f)));
      renameSync(join(t, 'video'), join(VIDEOS, id));
    } catch (e) { journal('Copie impossible', id, e.message); } finally { rmSync(t, { recursive: true, force: true }); }
  }
}
function video(q, r, id) { // lecture par morceaux, pour pouvoir avancer dans la vidéo
  const f = join(VIDEOS, id); if (!existsSync(f)) { r.writeHead(404, ENT); return r.end(); }
  const n = statSync(f).size, t = lireJson(join(CLONE, 'posts', id + '.json')).type, m = /^bytes=(\d*)-(\d*)$/.exec(q.headers.range || '');
  let de = 0, a = n - 1;
  if (m && (m[1] || m[2])) { if (m[1]) { de = +m[1]; if (m[2]) a = Math.min(a, +m[2]); } else de = Math.max(0, n - +m[2]); if (de > a) { r.writeHead(416, { ...ENT, 'Content-Range': `bytes */${n}` }); return r.end(); } }
  r.writeHead(m ? 206 : 200, { ...ENT, 'Cache-Control': 'private, max-age=3600', 'Content-Type': /^video\/[\w.-]+$/.test(t) ? t : 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': a - de + 1, ...(m && { 'Content-Range': `bytes ${de}-${a}/${n}` }) });
  const s = createReadStream(f, { start: de, end: a }); s.on('error', () => r.destroy()); r.on('close', () => s.destroy()); s.pipe(r);
}
let file = Promise.resolve(), attente = false, arret = false, dernier = { quand: null, erreur: null }, menage = '';
const env = { TEST_FB: 0, TEST_RUP: 0, TEST_TT: 0, TEST_GO: 0, TEST_YT: 0, TEST_ZE: 0, TEST_PAUSE: 0 };
function passage(tache, infos) { // un seul robot à la fois
  if (tache === 'publier') { if (attente) return; attente = true; }
  file = file.then(async () => {
    if (tache === 'publier') attente = false;
    if (arret) return;
    try {
      await synchro();
      if (tache === 'publier') await copier();
      await lancer(process.execPath, [join(ICI, 'robot.mjs')], { env: { ...base, ...cfg.secrets, ...Object.fromEntries(Object.keys(env).filter(k => process.env[k]).map(k => [k, process.env[k]])),
        GITHUB_API_URL: GH, DEPOT: cfg.depot, DEPOT_TOKEN: cfg.jeton, ALERTE: FALERTE, TACHE: tache, OAUTH_CODE: infos ? JSON.stringify(infos) : '' } });
      const j = new Date().toISOString().slice(0, 10);
      if (menage !== j) { menage = j; await lancer('git', ['reflog', 'expire', '--expire=now', '--all']); await lancer('git', ['gc', '-q', '--prune=now']); }
      dernier = { quand: new Date().toISOString(), erreur: null };
    } catch (e) { dernier = { quand: new Date().toISOString(), erreur: e.message.slice(0, 300) }; journal('Passage en échec :', e.message); }
    if (existsSync(FALERTE)) { const t = readFileSync(FALERTE, 'utf8'); rmSync(FALERTE); await alerter(t[0].toUpperCase() + t.slice(1)); }
  });
}

// ---------- accès ----------
const signer = x => createHmac('sha256', cfg.cle_session).update(x).digest('base64url');
const egal = (a, b) => { a = Buffer.from(a); b = Buffer.from(b); return a.length === b.length && timingSafeEqual(a, b); };
const session = q => { const m = /(?:^|;\s*)regie=(\d+)\.([\w-]+)/.exec(q.headers.cookie || ''); return !!m && Number(m[1]) > Date.now() && egal(m[2], signer(m[1])); };
let rates = [];
const corps = (q, max) => new Promise((ok, ko) => { const l = []; let n = 0; q.on('data', c => { n += c.length; if (n > max) { ko(Object.assign(new Error('Trop volumineux'), { code: 413 })); q.destroy(); } else l.push(c); }); q.on('end', () => ok(Buffer.concat(l))); q.on('error', ko); });
const ENT = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
const FICHIERS = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'], '/icone.png': ['icone.png', 'image/png'] };

async function traiter(q, r) {
  const u = new URL(q.url, 'http://x'), m = q.method;
  const rep = (code, o, h = {}) => { r.writeHead(code, { ...ENT, 'Content-Type': 'application/json; charset=utf-8', ...h }); r.end(JSON.stringify(o)); };
  if (m === 'GET' && FICHIERS[u.pathname]) { const [f, t] = FICHIERS[u.pathname]; r.writeHead(200, { ...ENT, 'Content-Type': t }); return r.end(readFileSync(join(ICI, 'web', f))); }
  const v = /^\/video\/([\w-]+)$/.exec(u.pathname);
  if (v && m === 'GET') return session(q) ? video(q, r, v[1]) : rep(401, { message: 'Connecte-toi.' });
  if (!u.pathname.startsWith('/api/')) return rep(404, { message: 'Introuvable' });
  if (q.headers['x-regie'] !== '1') return rep(403, { message: 'Requête refusée' }); // un autre site ne peut pas poser cet en-tête
  if (u.pathname === '/api/entrer' && m === 'POST') {
    rates = rates.filter(t => t > Date.now() - 15 * 60000);
    if (rates.length >= 10) return rep(429, { message: 'Trop d’essais. Attends 15 minutes.' });
    const { mdp } = JSON.parse((await corps(q, 4096)).toString() || '{}');
    if (typeof mdp !== 'string' || !egal(scryptSync(mdp, cfg.sel, 32).toString('hex'), cfg.mdp)) { rates.push(Date.now()); return rep(401, { message: 'Mot de passe incorrect.' }); }
    const fin = String(Date.now() + 90 * 86400000);
    return rep(200, { ok: true }, { 'Set-Cookie': `regie=${fin}.${signer(fin)}; Path=/; Max-Age=7776000; HttpOnly; SameSite=Lax${process.env.TEST_HTTP ? '' : '; Secure'}` });
  }
  if (!session(q)) return rep(401, { message: 'Connecte-toi.' });
  if (u.pathname === '/api/sortir' && m === 'POST') return rep(200, {}, { 'Set-Cookie': 'regie=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax' });
  if (u.pathname === '/api/etat' && m === 'GET') return rep(200, { depot: cfg.depot, vapid: cfg.vapid.publique, dernier });
  if (u.pathname === '/api/lancer' && m === 'POST') { passage('publier'); return rep(202, {}); }
  if (u.pathname === '/api/abonner' && m === 'POST') {
    const a = JSON.parse((await corps(q, 8192)).toString()), k = a.keys || {};
    if (!admis(a.endpoint) || Buffer.from(String(k.p256dh), 'base64url').length !== 65 || Buffer.from(String(k.auth), 'base64url').length !== 16) return rep(400, { message: 'Abonnement non reconnu.' });
    cfg.abonnements = [...cfg.abonnements.filter(x => x.endpoint !== a.endpoint), { endpoint: a.endpoint, keys: { p256dh: k.p256dh, auth: k.auth } }].slice(-10); sauver(); return rep(200, {});
  }
  if (u.pathname === '/api/alerte' && m === 'POST') { const x = await alerter('Les notifications marchent.'); return x.ok ? rep(200, {}) : rep(502, { message: x.refus ? `Le service de notification a refusé (code ${x.refus}).` : 'Aucun téléphone abonné, ou service injoignable.' }); }
  if (u.pathname === '/api/connecter' && m === 'POST') { passage('connecter', JSON.parse((await corps(q, 65536)).toString())); return rep(202, {}); }
  const s = /^\/api\/secret\/(\w+)$/.exec(u.pathname);
  if (s && m === 'PUT') {
    if (!PERMIS.includes(s[1])) return rep(400, { message: 'Nom inconnu' });
    const { valeur } = JSON.parse((await corps(q, 65536)).toString()); if (typeof valeur !== 'string' || !valeur) return rep(400, { message: 'Valeur vide' });
    cfg.secrets[s[1]] = valeur; sauver(); return rep(200, {});
  }
  if (u.pathname.startsWith('/api/gh')) { // relais limité au dépôt des vidéos
    const c = u.pathname.slice(7); let cible;
    if (c === '/graphql' && m === 'POST') cible = '/graphql';
    else if (/^(\/(contents|git)\/[\w.\/-]+)?$/.test(c) && !c.includes('..')) cible = `/repos/${cfg.depot}${c}`;
    else return rep(403, { message: 'Chemin non autorisé' });
    const x = await fetch(GH + cible, { method: m, body: ['POST', 'PUT', 'DELETE', 'PATCH'].includes(m) ? await corps(q, 24 * 1048576) : undefined, headers: { Authorization: `Bearer ${cfg.jeton}`, 'User-Agent': 'regie-video', Accept: q.headers.accept?.includes('raw') ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', 'Content-Type': 'application/json' } });
    const b = Buffer.from(await x.arrayBuffer());
    // un 401 de GitHub ne doit pas passer pour une session expirée
    if (x.status === 401) return rep(502, { message: 'La clé GitHub du VPS est refusée ou expirée. Relance installer.sh pour la changer.' });
    r.writeHead(x.status, { ...ENT, 'Content-Type': x.status === 204 ? 'text/plain' : x.headers.get('content-type')?.includes('json') ? 'application/json; charset=utf-8' : 'application/octet-stream' }); return r.end(x.status === 204 ? undefined : b);
  }
  rep(404, { message: 'Introuvable' });
}
http.createServer((q, r) => traiter(q, r).catch(e => { if (!e.code) journal('Erreur', e.message); if (!r.headersSent) { r.writeHead(e.code === 413 ? 413 : 500, { ...ENT, 'Content-Type': 'application/json' }); r.end(JSON.stringify({ message: e.code === 413 ? e.message : 'Erreur du serveur' })); } }))
  .listen(PORT, '127.0.0.1', () => journal(`Régie prête sur 127.0.0.1:${PORT}`));
// mise à jour ou redémarrage : on laisse finir la publication en cours
process.on('SIGTERM', () => { arret = true; file.finally(() => process.exit(0)); });
passage('publier'); setInterval(() => passage('publier'), PERIODE);
