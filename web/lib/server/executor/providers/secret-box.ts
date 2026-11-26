import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

// AES-256-GCM for provider tokens at rest. The key is derived from the
// deployment secret; a database copy alone cannot use a mailbox.

function key(secret: string): Buffer {
  return createHash('sha256').update(`mailbox-tokens\n${secret}`).digest();
}

export function seal(plaintext: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(secret), iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v1', Buffer.from(iv).toString('base64url'), Buffer.from(cipher.getAuthTag()).toString('base64url'), body.toString('base64url')].join('.');
}

export function open(sealed: string, secret: string): string {
  const [version, iv, tag, body] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !body) throw new Error('The stored token is not readable.');
  const decipher = createDecipheriv('aes-256-gcm', key(secret), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
}
