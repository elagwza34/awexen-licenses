import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function wrapBackupPassword(master: Buffer, context: string, password: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', master, nonce);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const data = Buffer.concat([cipher.update(password), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]);
}

export function unwrapBackupPassword(master: Buffer, context: string, envelope: Uint8Array): Buffer {
  if (envelope.length !== 60) throw new Error('Invalid wrapped backup password.');
  const decipher = createDecipheriv('aes-256-gcm', master, envelope.subarray(0, 12));
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(envelope.subarray(12, 28));
  return Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]);
}
