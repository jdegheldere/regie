// Robot de publication. Tourne dans le dépôt public de l'app, sur un clone du dépôt privé.
// Ses journaux sont publics : n'y écrire ni titre, ni texte, ni message d'erreur.
import { execFileSync } from 'node:child_process';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const E = process.env;
const REPO = E.DEPOT;
const GH = E.GITHUB_API_URL || 'https://api.github.com';
const FB = E.TEST_FB || 'https://graph.facebook.com/v25.0';
const RUP = E.TEST_RUP || 'https://rupload.facebook.com';
const TT = E.TEST_TT || 'https://open.tiktokapis.com/v2';
const GO = E.TEST_GO || 'https://oauth2.googleapis.com/token';
const YT = E.TEST_YT || 'https://www.googleapis.com/upload/youtube/v3/videos';
const ZE = E.TEST_ZE || 'https://api.zernio.com/v2';
const PAUSE = Number(E.TEST_PAUSE || 10000);
const NOMS = { youtube: 'YouTube Shorts', tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook' };
const dodo = ms => new Promise(r => setTimeout(r, ms));
const lire = (f, d) => existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d;

// ---------- outils ----------
async function http(url, opt = {}) {
  const r = await fetch(url, opt);
  const t = await r.text();
  let j; try { j = t ? JSON.parse(t) : {}; } catch { j = { brut: t.slice(0, 300) }; }
  const err = j.error && j.error.code !== 'ok' ? j.error : null;
  if (!r.ok || err) {
    const m = err?.error_user_msg || err?.message || j.error_description || (typeof err === 'string' ? err : err?.code) || j.debug_info?.message || j.brut || j.message || '';
    const e = new Error(`${r.status} ${m}`.trim()); e.status = r.status; throw e;
  }
  return { r, j };
}
const form = o => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });
const json = (o, token) => ({ method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', Authorization: `Bearer ${token}` }, body: JSON.stringify(o) });
const gh = (chemin, method = 'GET', body) => http(`${GH}/repos/${REPO}${chemin}`, {
  method, headers: { Authorization: `Bearer ${E.DEPOT_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });

async function ecrire(chemin, contenu, message) {
  for (let i = 0; ; i++) {
    let sha; try { sha = (await gh(`/contents/${chemin}`)).j.sha; } catch (e) { if (e.status !== 404) throw e; }
    try {
      return await gh(`/contents/${chemin}`, 'PUT', { message, sha, content: Buffer.from(contenu).toString('base64') });
    } catch (e) { if ((e.status !== 409 && e.status !== 422) || i > 4) throw e; await dodo(500 * (i + 1)); }
  }
}

// ---------- jetons chiffrés (AES-256-GCM, clé dans le secret STORE_KEY) ----------
const cle = () => { if (!E.STORE_KEY) throw new Error('Secret STORE_KEY absent : relance « Installer le robot » dans l’app.'); return createHash('sha256').update(E.STORE_KEY).digest(); };
function lireJetons() {
  if (!existsSync('jetons.enc')) return {};
  const b = Buffer.from(readFileSync('jetons.enc', 'utf8'), 'base64');
  const d = createDecipheriv('aes-256-gcm', cle(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
}
async function sauverJetons(j) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', cle(), iv);
  const x = Buffer.concat([c.update(JSON.stringify(j)), c.final()]);
  await ecrire('jetons.enc', Buffer.concat([iv, c.getAuthTag(), x]).toString('base64'), 'Jetons mis à jour');
}

// ---------- connexion des comptes ----------
async function connecter(cfg, jetons) {
  const { plateforme, code, redirect_uri } = JSON.parse(E.OAUTH_CODE || '{}');
  const etat = lire('connexions.json', {});
  try {
    if (plateforme === 'youtube') {
      const { j } = await http(GO, form({ grant_type: 'authorization_code', code, redirect_uri, client_id: cfg.google_client_id, client_secret: E.GOOGLE_CLIENT_SECRET }));
      if (!j.refresh_token) throw new Error('Google n’a pas donné d’accès durable. Retire l’accès sur myaccount.google.com/permissions puis recommence.');
      jetons.youtube = { refresh: j.refresh_token };
      etat.youtube = { ok: true, nom: 'Chaîne connectée' };
    } else if (plateforme === 'tiktok') {
      const { j } = await http(`${TT}/oauth/token/`, form({ grant_type: 'authorization_code', code, redirect_uri, client_key: cfg.tiktok_client_key, client_secret: E.TIKTOK_CLIENT_SECRET }));
      if (!j.refresh_token) throw new Error(j.error_description || 'TikTok a refusé la connexion.');
      jetons.tiktok = { refresh: j.refresh_token };
      etat.tiktok = { ok: true, nom: 'Compte connecté' };
    } else if (plateforme === 'meta') {
      const q = o => `${FB}/oauth/access_token?${new URLSearchParams({ client_id: cfg.meta_app_id, client_secret: E.META_APP_SECRET, ...o })}`;
      const court = (await http(q({ redirect_uri, code }))).j.access_token;
      const long = (await http(q({ grant_type: 'fb_exchange_token', fb_exchange_token: court }))).j.access_token;
      const { j } = await http(`${FB}/me/accounts?${new URLSearchParams({ fields: 'id,name,access_token,instagram_business_account{id,username}', limit: '100', access_token: long })}`);
      if (!j.data?.length) throw new Error('Aucune Page Facebook trouvée. Il faut être admin d’une Page et la cocher pendant la connexion.');
      jetons.meta = { pages: j.data.map(p => ({ id: p.id, nom: p.name, token: p.access_token, ig: p.instagram_business_account?.id })) };
      etat.meta = { ok: true, nom: j.data[0].name, pages: j.data.map(p => ({ id: p.id, nom: p.name, instagram: p.instagram_business_account?.username || null })) };
    } else if (plateforme === 'zernio') {
      const { j } = await zernio('/accounts?platform=tiktok');
      const l = (j.data || []).filter(c => c.platform === 'tiktok').map(c => ({ id: c.id, nom: c.username || c.displayName || c.id }));
      if (!l.length) throw new Error('La clé marche, mais aucun compte TikTok n’est relié dans Zernio. Ajoute-le là-bas puis recommence.');
      jetons.zernio = { comptes: l };
      etat.zernio = { ok: true, nom: '@' + l[0].nom.replace(/^@/, ''), comptes: l };
    } else throw new Error('Plateforme inconnue');
    await sauverJetons(jetons);
  } catch (e) { etat[plateforme || 'inconnue'] = { ok: false, message: e.message }; }
  if (etat[plateforme]) etat[plateforme].quand = new Date().toISOString();
  await ecrire('connexions.json', JSON.stringify(etat, null, 2), `Connexion ${plateforme}`);
}

// ---------- textes ----------
const tags = p => (p.hashtags || []).map(h => '#' + String(h).replace(/^#+/, '').replace(/\s+/g, '')).join(' ');
const texte = (p, ou) => [p.textes?.[ou] || p.legende || '', tags(p)].filter(Boolean).join('\n\n');
const titre = p => (p.titre || (p.legende || '').split('\n')[0] || 'Vidéo').replace(/[<>]/g, '').slice(0, 100);

// ---------- publication ----------
const page = (cfg, jetons) => {
  const l = jetons.meta?.pages; if (!l) throw new Error('Compte Meta non connecté (Réglages).');
  return l.find(x => x.id === cfg.meta_page_id) || l[0];
};
const envoiMeta = (url, token, video) => http(url, { method: 'POST', headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(video.length), 'Content-Type': 'application/octet-stream' }, body: video });

// TikTok en public passe par Zernio, dont l'app est autorisée par TikTok
const zernio = (chemin, method = 'GET', body, cleUnique) => {
  if (!E.ZERNIO_API_KEY) throw new Error('Clé Zernio absente (Réglages).');
  return http(ZE + chemin, { method, headers: { Authorization: `Bearer ${E.ZERNIO_API_KEY}`, ...(body && { 'Content-Type': 'application/json' }), ...(cleUnique && { 'Idempotency-Key': cleUnique }) }, body: body && JSON.stringify(body) });
};
async function tiktokZernio(post, video, cfg, jetons) {
  const l = jetons.zernio?.comptes; if (!l?.length) throw new Error('Zernio non connecté (Réglages).');
  const compte = (l.find(c => c.id === cfg.zernio_compte) || l[0]).id;
  const type = post.type || 'video/mp4';
  const { j: u } = await zernio('/media/uploads', 'POST', { filename: `${post.id}.mp4`, contentType: type, size: video.length });
  await http(u.uploadUrl, { method: 'PUT', headers: { 'Content-Type': type }, body: video });
  const { j: fin } = await zernio(`/media/uploads/${u.id}/complete`, 'POST');
  const { j: p } = await zernio('/posts', 'POST', {
    content: texte(post, 'tiktok').slice(0, 2200), mediaItems: [{ type: 'video', url: fin.url || u.url }], publishNow: true,
    platforms: [{ platform: 'tiktok', accountId: compte, platformOptions: { privacyLevel: 'PUBLIC_TO_EVERYONE', allowComment: true, allowDuet: true, allowStitch: true, contentPreviewConfirmed: true, expressConsentGiven: true, ...(post.ia && { videoMadeWithAi: true }) } }],
  }, `regie-${post.id}-${post.relances?.tiktok || 0}`);
  for (let n = 0; n < 36; n++) {
    await dodo(PAUSE);
    let t; try { t = (await zernio('/posts/' + p.id)).j.platforms?.find(x => x.platform === 'tiktok'); } catch { continue; }
    if (['failed', 'cancelled'].includes(t?.status)) throw new Error('TikTok a refusé la vidéo : ' + (t.error?.message || (typeof t.error === 'string' && t.error) || 'voir zernio.com'));
    if (t?.status === 'published') return { etat: 'publie', url: t.platformPostUrl || undefined };
  }
  return { etat: 'publie', message: 'Envoyée à Zernio, pas encore confirmée. Vérifie sur TikTok.' };
}

const PUBLIER = {
  async youtube(post, video, cfg, jetons) {
    if (!jetons.youtube) throw new Error('YouTube non connecté (Réglages).');
    const { j: a } = await http(GO, form({ grant_type: 'refresh_token', refresh_token: jetons.youtube.refresh, client_id: cfg.google_client_id, client_secret: E.GOOGLE_CLIENT_SECRET }));
    const opt = json({
      snippet: { title: titre(post), description: texte(post, 'youtube').replace(/[<>]/g, '').slice(0, 4900), categoryId: cfg.youtube_categorie || '22' },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: !!cfg.pour_enfants, containsSyntheticMedia: !!post.ia },
    }, a.access_token);
    opt.headers['X-Upload-Content-Length'] = String(video.length); opt.headers['X-Upload-Content-Type'] = 'video/mp4';
    const { r } = await http(`${YT}?uploadType=resumable&part=snippet,status`, opt);
    const { j } = await http(r.headers.get('location'), { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: video });
    const url = `https://youtube.com/shorts/${j.id}`;
    // gardée en « échec » pour que la vidéo reste disponible pour un envoi à la main
    if (j.status?.privacyStatus && j.status.privacyStatus !== 'public') return { etat: 'erreur', url, message: 'YouTube l’a mise en privé. Passe-la en public dans YouTube Studio, puis touche « Déjà publiée » ici.' };
    return { etat: 'publie', url };
  },

  async facebook(post, video, cfg, jetons) {
    const p = page(cfg, jetons);
    const { j: s } = await http(`${FB}/${p.id}/video_reels`, form({ upload_phase: 'start', access_token: p.token }));
    await envoiMeta(s.upload_url, p.token, video);
    await http(`${FB}/${p.id}/video_reels`, form({ access_token: p.token, video_id: s.video_id, upload_phase: 'finish', video_state: 'PUBLISHED', title: titre(post), description: texte(post, 'facebook') }));
    const url = `https://www.facebook.com/reel/${s.video_id}`;
    for (let i = 0; i < 24; i++) {
      await dodo(PAUSE);
      let st; try { st = (await http(`${FB}/${s.video_id}?${new URLSearchParams({ fields: 'status', access_token: p.token })}`)).j.status; } catch { continue; }
      if (st?.video_status === 'error' || st?.processing_phase?.status === 'error' || st?.publishing_phase?.status === 'error')
        throw new Error('Facebook a refusé la vidéo : ' + (st.processing_phase?.errors?.[0]?.message || st.processing_phase?.error?.message || 'format ou durée (3 à 90 s).'));
      if (st?.publishing_phase?.status === 'complete') return { etat: 'publie', url };
    }
    return { etat: 'publie', url, message: 'Envoyée, Facebook la traite encore.' };
  },

  async instagram(post, video, cfg, jetons) {
    const p = page(cfg, jetons);
    if (!p.ig) throw new Error('Aucun compte Instagram pro relié à cette Page Facebook.');
    const { j: c } = await http(`${FB}/${p.ig}/media`, form({ media_type: 'REELS', upload_type: 'resumable', caption: texte(post, 'instagram').slice(0, 2200), share_to_feed: 'true', access_token: p.token }));
    await envoiMeta(c.uri || `${RUP}/ig-api-upload/v25.0/${c.id}`, p.token, video);
    let s = 'IN_PROGRESS';
    for (let i = 0; i < 36 && s === 'IN_PROGRESS'; i++) {
      await dodo(PAUSE);
      const { j } = await http(`${FB}/${c.id}?${new URLSearchParams({ fields: 'status_code,status', access_token: p.token })}`);
      s = j.status_code; if (s === 'ERROR' || s === 'EXPIRED') throw new Error('Instagram a refusé la vidéo : ' + (j.status || s));
    }
    if (s !== 'FINISHED') throw new Error('Instagram met trop de temps à traiter la vidéo. Rien n’a été publié, tu peux relancer.');
    const { j: m } = await http(`${FB}/${p.ig}/media_publish`, form({ creation_id: c.id, access_token: p.token }));
    let url; try { url = (await http(`${FB}/${m.id}?${new URLSearchParams({ fields: 'permalink', access_token: p.token })}`)).j.permalink; } catch {}
    return { etat: 'publie', url };
  },

  async tiktok(post, video, cfg, jetons) {
    if (cfg.modes?.tiktok === 'auto') return tiktokZernio(post, video, cfg, jetons);
    if (!jetons.tiktok) throw new Error('TikTok non connecté (Réglages).');
    const { j: a } = await http(`${TT}/oauth/token/`, form({ grant_type: 'refresh_token', refresh_token: jetons.tiktok.refresh, client_key: cfg.tiktok_client_key, client_secret: E.TIKTOK_CLIENT_SECRET }));
    if (!a.access_token) throw new Error(a.error_description || 'Connexion TikTok expirée : reconnecte le compte.');
    if (a.refresh_token && a.refresh_token !== jetons.tiktok.refresh) { jetons.tiktok.refresh = a.refresh_token; await sauverJetons(jetons); }
    const Mo = 1048576;
    const morceau = video.length <= 64 * Mo ? video.length : 32 * Mo, nb = Math.floor(video.length / morceau);
    const corps = { source_info: { source: 'FILE_UPLOAD', video_size: video.length, chunk_size: morceau, total_chunk_count: nb } };
    const { j: i } = await http(`${TT}/post/publish/inbox/video/init/`, json(corps, a.access_token));
    for (let n = 0; n < nb; n++) {
      const de = n * morceau, a2 = n === nb - 1 ? video.length : de + morceau;
      await http(i.data.upload_url, { method: 'PUT', headers: { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${de}-${a2 - 1}/${video.length}` }, body: video.subarray(de, a2) });
    }
    for (let n = 0; n < 24; n++) {
      await dodo(PAUSE);
      let d; try { d = (await http(`${TT}/post/publish/status/fetch/`, json({ publish_id: i.data.publish_id }, a.access_token))).j.data; } catch { continue; }
      if (d.status === 'FAILED') throw new Error('TikTok a refusé la vidéo : ' + d.fail_reason);
      if (d.status === 'PUBLISH_COMPLETE') return { etat: 'publie' };
      if (d.status === 'SEND_TO_USER_INBOX') return { etat: 'brouillon', message: 'Ouvre la notification TikTok pour la valider.' };
    }
    return { etat: 'brouillon', message: 'Envoyée, TikTok la traite encore.' };
  },
};

function chargerVideo(id) {
  if (!/^[\w-]+$/.test(id)) throw new Error('Identifiant invalide');
  const d = mkdtempSync(join(tmpdir(), 'v-'));
  try {
    execFileSync('git', ['fetch', '-q', '--depth', '1', 'origin', `refs/heads/video/${id}`]);
    execFileSync('git', ['archive', '-o', join(d, 'v.tar'), 'FETCH_HEAD']);
    execFileSync('tar', ['xf', 'v.tar'], { cwd: d });
    return Buffer.concat(readdirSync(d).filter(f => f.startsWith('partie-')).sort().map(f => readFileSync(join(d, f))));
  } catch { throw new Error('Vidéo introuvable sur GitHub.'); } finally { rmSync(d, { recursive: true, force: true }); }
}

// Alerte sans détail, car le dépôt de l'app est public. Le bot GitHub l'écrit : c'est ce qui déclenche la notification.
const alertes = new Set();
const prevenir = (genre, p) => alertes.add(`${genre} ${NOMS[p]}`);
async function envoyerAlerte() {
  if (!alertes.size) return;
  const [moi, app] = E.GITHUB_REPOSITORY.split('/');
  try {
    await http(`${GH}/repos/${E.GITHUB_REPOSITORY}/issues`, { method: 'POST', headers: { Authorization: `Bearer ${E.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: `Régie : ${[...alertes].join(', ')}`, body: `@${moi} ouvre l’app, filtre « À traiter » : https://${moi}.github.io/${app}/` }) });
  } catch (e) { console.log('Alerte impossible', e.status || ''); }
}

async function publierTout(cfg, jetons) {
  const maintenant = Date.now();
  const posts = existsSync('posts') ? readdirSync('posts').filter(f => f.endsWith('.json')).flatMap(f => {
    try { return [{ ...lire(join('posts', f)), id: f.slice(0, -5) }]; } catch { console.log('Fiche illisible :', f); return []; }
  }) : [];
  posts.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  for (const post of posts) {
    const f = `statuts/${post.id}.json`, st = lire(f, {});
    const sauver = m => ecrire(f, JSON.stringify(st, null, 2), `${post.id} : ${m}`);
    const cibles = (post.plateformes || []).filter(p => PUBLIER[p]);
    if (!st.nettoye && post.pret && post.date && Date.parse(post.date) <= maintenant) {
      let video;
      for (const p of cibles) {
        if (post.faits?.[p]) continue;
        const s = st[p], relance = post.relances?.[p] || 0;
        if (s?.etat === 'encours') { // un passage précédent a été coupé : on ne risque pas un doublon
          st[p] = { ...s, etat: 'erreur', message: 'Envoi interrompu. Vérifie sur la plateforme avant de relancer.' };
          await sauver(`${p} interrompu`); prevenir('envoi interrompu', p); continue;
        }
        if (s && !(['erreur', 'amain'].includes(s.etat) && relance > (s.essai || 0))) continue;
        const quand = () => new Date().toISOString();
        if ((cfg.modes?.[p] || 'main') === 'main') {
          st[p] = { etat: 'amain', essai: relance, quand: quand() }; await sauver(`${p} à la main`);
          prevenir('à publier sur', p);
          continue;
        }
        st[p] = { etat: 'encours', essai: relance, quand: quand() }; await sauver(`${p} en cours`);
        try {
          video ??= chargerVideo(post.id);
          st[p] = { ...await PUBLIER[p](post, video, cfg, jetons), essai: relance, quand: quand() };
          console.log(st[p].etat, post.id, p);
          if (st[p].etat === 'erreur') prevenir('échec', p);
        } catch (e) {
          st[p] = { etat: 'erreur', message: e.message, essai: relance, quand: quand() };
          console.log('ERREUR', post.id, p);
          prevenir('échec', p);
        }
        await sauver(`${p} ${st[p].etat}`);
      }
    }
    const fini = p => post.faits?.[p] || ['publie', 'brouillon'].includes(st[p]?.etat);
    if (cibles.length && cibles.every(fini) && !st.nettoye) { // tout est parti : on libère la place
      try { await gh(`/git/refs/heads/video/${post.id}`, 'DELETE'); } catch (e) { if (![404, 422].includes(e.status)) { console.log('Nettoyage impossible', e.status || ''); continue; } }
      st.nettoye = true; await sauver('vidéo retirée de GitHub');
    }
  }
}

const cfg = lire('config.json', {});
const jetons = lireJetons();
if (E.TACHE === 'connecter') await connecter(cfg, jetons);
else try { await publierTout(cfg, jetons); } finally { await envoyerAlerte(); }
// GitHub coupe la planification d'un dépôt public après 60 jours sans activité : on la réactive une fois par jour
if (new Date().getUTCHours() === 4) await http(`${GH}/repos/${E.GITHUB_REPOSITORY}/actions/workflows/publication.yml/enable`, { method: 'PUT', headers: { Authorization: `Bearer ${E.DEPOT_TOKEN}`, Accept: 'application/vnd.github+json' } }).catch(() => {});
