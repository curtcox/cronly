/** A stand-in for subetha.us that opens each sealed report as its topic's owner would. */
import { webcrypto } from 'node:crypto';

const CURVE = { name: 'ECDH', namedCurve: 'P-256' };
const { subtle } = webcrypto;
const bytes = text => Buffer.from(text, 'base64url');
const number = value => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};

/** Opens a compact JWE, ECDH-ES with A256GCM (RFC 7518 §4.6). */
async function openSealed(privateKey, sealed) {
  const [header, , iv, body, tag] = sealed.split('.');
  const { epk } = JSON.parse(bytes(header).toString());
  const shared = await subtle.deriveBits({ name: 'ECDH', public: await subtle.importKey('jwk', epk, CURVE, false, []) }, privateKey, 256);
  const alg = Buffer.from('A256GCM');
  const info = Buffer.concat([number(1), Buffer.from(shared), number(alg.length), alg, number(0), number(0), number(256)]);
  const key = await subtle.importKey('raw', await subtle.digest('SHA-256', info), 'AES-GCM', false, ['decrypt']);
  const sealedBytes = Buffer.concat([bytes(body), bytes(tag)]);
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv), additionalData: Buffer.from(header) }, key, sealedBytes);
  return Buffer.from(plain).toString();
}

/** `settings` is what a deployment would configure; `accept` answers a request body and keeps the opened report. */
export async function fakeReportsRelay() {
  const pair = await subtle.generateKey(CURVE, true, ['deriveBits']);
  const { kty, crv, x, y } = await subtle.exportKey('jwk', pair.publicKey);
  const reports = [];
  return {
    settings: { topic: '@example/app-reports', key: { kty, crv, x, y }, days: 14 },
    reports,
    async accept(body) {
      const { id, sealed, topic } = JSON.parse(body);
      reports.push({ topic, body, text: await openSealed(pair.privateKey, sealed) });
      return { id, expires: Math.floor(Date.now() / 1000) + 14 * 86400 };
    }
  };
}
