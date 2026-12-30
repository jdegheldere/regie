// Notifications Web Push (RFC 8291 et 8292), sans dépendance
import { createECDH, createCipheriv, hkdfSync, randomBytes, generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
const b = s => Buffer.from(s, 'base64url');

export function creerCles() {
  const j = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  return { publique: Buffer.concat([Buffer.from([4]), b(j.x), b(j.y)]).toString('base64url'), jwk: j };
}
export function chiffrer(texte, { p256dh, auth }, sel = randomBytes(16), prive) {
  const e = createECDH('prime256v1'); if (prive) e.setPrivateKey(prive); else e.generateKeys();
  const moi = e.getPublicKey(), lui = b(p256dh);
  const ikm = Buffer.from(hkdfSync('sha256', e.computeSecret(lui), b(auth), Buffer.concat([Buffer.from('WebPush: info\0'), lui, moi]), 32));
  const cle = Buffer.from(hkdfSync('sha256', ikm, sel, 'Content-Encoding: aes128gcm\0', 16)), nonce = Buffer.from(hkdfSync('sha256', ikm, sel, 'Content-Encoding: nonce\0', 12));
  const c = createCipheriv('aes-128-gcm', cle, nonce), x = Buffer.concat([c.update(texte), c.update(Buffer.from([2])), c.final(), c.getAuthTag()]);
  const t = Buffer.alloc(5); t.writeUInt32BE(4096); t[4] = 65;
  return Buffer.concat([sel, t, moi, x]);
}
export function jeton(endpoint, cles) {
  const o = x => Buffer.from(JSON.stringify(x)).toString('base64url');
  const s = `${o({ typ: 'JWT', alg: 'ES256' })}.${o({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://github.com/jdegheldere/regie' })}`;
  return `${s}.${sign('sha256', Buffer.from(s), { key: createPrivateKey({ key: cles.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}
// seulement les services de notification des navigateurs : le VPS ne doit pas pouvoir appeler n'importe quoi
export const admis = u => { try { const x = new URL(u); return x.protocol === 'https:' && !x.port && (x.hostname === 'fcm.googleapis.com' || x.hostname === 'web.push.apple.com' || /\.(push\.services\.mozilla\.com|notify\.windows\.com)$/.test(x.hostname)); } catch { return false; } };
export async function envoyer(ab, texte, cles) {
  const r = await fetch(ab.endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000), body: chiffrer(texte, ab.keys), headers: { TTL: '86400', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: `vapid t=${jeton(ab.endpoint, cles)}, k=${cles.publique}` } });
  return r.status;
}
