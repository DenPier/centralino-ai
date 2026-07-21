import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';

export class CredentialCipher {
  private readonly key: Buffer;

  public constructor(base64UrlKey: string) {
    this.key = Buffer.from(base64UrlKey, 'base64url');
    if (this.key.length !== 32) {
      throw new Error('CREDENTIAL_ENCRYPTION_KEY must be a base64url-encoded 32-byte key');
    }
  }

  public encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      VERSION,
      iv.toString('base64url'),
      tag.toString('base64url'),
      encrypted.toString('base64url'),
    ].join('.');
  }

  public decrypt(envelope: string): string {
    const [version, ivValue, tagValue, cipherValue] = envelope.split('.');
    if (version !== VERSION || !ivValue || !tagValue || !cipherValue) {
      throw new Error('Unsupported encrypted credential envelope');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivValue, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagValue, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(cipherValue, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }
}
