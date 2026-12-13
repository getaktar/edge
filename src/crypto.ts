// Small crypto helpers on WebCrypto. Everything here is mirrored by the
// apps (Swift, Rust, TypeScript); vectors/edge-vectors.json pins the bytes.

const encoder = new TextEncoder();

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const b of view) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function hex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(view, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

export async function hmac(key: string | Uint8Array, message: string): Promise<Uint8Array> {
  const raw = typeof key === 'string' ? encoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message)));
}

/** Compares two strings without leaking where they differ. */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0 && a.length === b.length;
}

/** The key that signs long private links: HMAC-SHA256(edgeKey, "aktar-edge-link-key-v1"). */
export function linkKey(edgeKey: string): Promise<Uint8Array> {
  return hmac(edgeKey, 'aktar-edge-link-key-v1');
}

/** The AES-256-GCM key that seals secrets kept in D1 (origin keys, the Turnstile secret). */
async function sealKey(edgeKey: string): Promise<CryptoKey> {
  const raw = await hmac(edgeKey, 'aktar-edge-seal-key-v1');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function seal(edgeKey: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await sealKey(edgeKey);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext)));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return base64url(out);
}

export async function unseal(edgeKey: string, sealed: string): Promise<string | null> {
  const bytes = fromBase64url(sealed);
  if (!bytes || bytes.length < 29) return null;
  try {
    const key = await sealKey(edgeKey);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

// --- Long private links (E3)

export interface LinkPayload {
  /** Object key in the bucket. */
  k: string;
  /** Expiry, Unix seconds. */
  x: number;
}

/**
 * Signs a link token: `<payload>.<sig>`, where payload is base64url of the
 * UTF-8 JSON `{"k":…,"x":…}` and sig the first 16 bytes of
 * HMAC-SHA256(linkKey, "aktar-edge-link-v1:" + payload), base64url.
 */
export async function signLink(edgeKey: string, payload: LinkPayload): Promise<string> {
  const json = JSON.stringify({ k: payload.k, x: payload.x });
  const p = base64url(encoder.encode(json));
  const sig = (await hmac(await linkKey(edgeKey), 'aktar-edge-link-v1:' + p)).slice(0, 16);
  return `${p}.${base64url(sig)}`;
}

export type LinkCheck =
  | { ok: true; payload: LinkPayload; sig: string }
  | { ok: false; reason: 'malformed' | 'signature' | 'expired' };

export async function verifyLink(edgeKey: string, token: string, now: number): Promise<LinkCheck> {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1 || token.indexOf('.', dot + 1) !== -1) return { ok: false, reason: 'malformed' };
  const p = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const given = fromBase64url(sig);
  const raw = fromBase64url(p);
  if (!given || given.length !== 16 || !raw) return { ok: false, reason: 'malformed' };
  const expected = (await hmac(await linkKey(edgeKey), 'aktar-edge-link-v1:' + p)).slice(0, 16);
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= expected[i] ^ given[i];
  if (diff !== 0) return { ok: false, reason: 'signature' };
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const { k, x } = (payload ?? {}) as Partial<LinkPayload>;
  if (typeof k !== 'string' || k.length === 0 || typeof x !== 'number' || !Number.isFinite(x)) return { ok: false, reason: 'malformed' };
  if (x <= now) return { ok: false, reason: 'expired' };
  return { ok: true, payload: { k, x }, sig };
}
