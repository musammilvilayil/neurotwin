// AES-256-GCM for the private text in the database. The key is DATA_ENCRYPTION_KEY in server/.env.
// Without a key the app still works and stores plain text. Losing the key makes stored text unreadable.
import crypto from 'node:crypto';
import mongoose from 'mongoose';

// Answers of the API are plain text again.
mongoose.set('toJSON', { getters: true, virtuals: false });

const PREFIX = 'enc:v1:';

const loadKey = () => {
  const hex = process.env.DATA_ENCRYPTION_KEY;
  if (!hex) return null;
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('DATA_ENCRYPTION_KEY must be 64 hexadecimal characters (32 bytes).');
  return Buffer.from(hex, 'hex');
};

export const encryptionOn = () => Boolean(loadKey());
export const isEncrypted = (value) => typeof value === 'string' && value.startsWith(PREFIX);

export const encrypt = (value) => {
  const key = loadKey();
  if (!key || value === undefined || value === null || value === '') return value;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
};

export const decrypt = (value) => {
  if (!isEncrypted(value)) return value;
  const key = loadKey();
  if (!key) throw new Error('The database is encrypted but DATA_ENCRYPTION_KEY is missing.');
  const bytes = Buffer.from(value.slice(PREFIX.length), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
};

// Schema types whose values are encrypted in the database and plain in the app.
export const SecretString = { type: String, set: encrypt, get: decrypt };
export const SecretList = {
  type: [String],
  set: (list) => (Array.isArray(list) ? list.map(encrypt) : list),
  get: (list) => (list ? Array.from(list, decrypt) : list)
};
export const SecretDate = {
  type: String,
  set: (value) => {
    if (value === undefined || value === null || value === '') return undefined;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? 'invalid' : encrypt(date.toISOString());
  },
  validate: { validator: (value) => value !== 'invalid', message: 'Invalid date' },
  get: (value) => { const text = decrypt(value); return text ? new Date(text) : text; }
};

/** Encrypts the named fields of documents that were saved before a key was set. */
export async function encryptExisting(model, fields) {
  if (!encryptionOn()) return 0;
  let changed = 0;
  const walk = (node) => {
    for (const [name, value] of Object.entries(node)) {
      const secret = fields.includes(name);
      if (secret && value instanceof Date) { node[name] = encrypt(value.toISOString()); changed += 1; }
      else if (secret && typeof value === 'string' && value && !isEncrypted(value)) { node[name] = encrypt(value); changed += 1; }
      else if (secret && Array.isArray(value) && value.some((v) => typeof v === 'string' && !isEncrypted(v))) {
        node[name] = value.map((v) => (isEncrypted(v) ? v : encrypt(v))); changed += 1;
      } else if (Array.isArray(value) || (value && Object.getPrototypeOf(value) === Object.prototype)) walk(value);
    }
  };
  for await (const doc of model.collection.find()) {
    const before = changed;
    walk(doc);
    if (changed > before) await model.collection.replaceOne({ _id: doc._id }, doc);
  }
  return changed;
}
