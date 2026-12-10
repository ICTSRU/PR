/* Signature envelope used by the tests — same as the browser (Index.html · sealSignature / authTag). */
const { webcrypto } = require('crypto');
const subtle = webcrypto.subtle, te = new TextEncoder();

/* same envelope as the browser (Index.html · sealSignature / authTag) */
const ITER = 310000;
const b64 = u => Buffer.from(u).toString('base64');
const fromB64 = s => new Uint8Array(Buffer.from(s, 'base64'));
const rand = n => webcrypto.getRandomValues(new Uint8Array(n));
async function pinBase(pin) { return subtle.importKey('raw', te.encode(pin), 'PBKDF2', false, ['deriveKey', 'deriveBits']); }
async function authTag(pin, saltB64, iter) { return b64(new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', salt: fromB64(saltB64), iterations: iter, hash: 'SHA-256' }, await pinBase(pin), 256))); }
async function seal(dataUrl, pin) {
  const salt = rand(16), iv = rand(12), aSalt = b64(rand(16));
  const key = await subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' }, await pinBase(pin), { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(dataUrl)));
  return { enc: { salt: b64(salt), iv: b64(iv), ct: b64(ct), iter: ITER }, auth: { salt: aSalt, tag: await authTag(pin, aSalt, ITER) } };
}
async function open(enc, pin) {
  const key = await subtle.deriveKey({ name: 'PBKDF2', salt: fromB64(enc.salt), iterations: enc.iter, hash: 'SHA-256' }, await pinBase(pin), { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  return new TextDecoder().decode(await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(enc.iv) }, key, fromB64(enc.ct)));
}
module.exports = { authTag, seal, open, ITER };
