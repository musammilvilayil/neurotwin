import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import mongoose from 'mongoose';
import app from './app.js';
import { seed } from './seed.js';
import { encryptionOn } from './crypto.js';
import { encryptStored } from './encrypt-stored.js';
import { attachLive } from './live.js';

if (process.env.NODE_ENV === 'production') {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'development-only-secret' || process.env.JWT_SECRET === 'change-this-secret' || process.env.JWT_SECRET.length < 32) {
    console.error('FATAL: A strong, unique JWT_SECRET (at least 32 characters) must be configured in production.');
    process.exit(1);
  }
  if (!encryptionOn()) {
    console.error('FATAL: DATA_ENCRYPTION_KEY (64 hexadecimal characters) must be configured in production.');
    process.exit(1);
  }
}

const port = process.env.PORT || 5000;
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/neurotwin')
  .then(async () => {
    await encryptStored();
    await seed();
    const { TLS_KEY_FILE, TLS_CERT_FILE } = process.env;
    const secure = Boolean(TLS_KEY_FILE && TLS_CERT_FILE);
    const server = secure ? https.createServer({ key: fs.readFileSync(TLS_KEY_FILE), cert: fs.readFileSync(TLS_CERT_FILE) }, app) : http.createServer(app);
    attachLive(server);
    server.listen(port, () => console.log(`NeuroTwin API listening on port ${port} (${secure ? 'HTTPS' : 'HTTP'}, stored text ${encryptionOn() ? 'encrypted with AES-256' : 'NOT encrypted: DATA_ENCRYPTION_KEY is missing'})`));
  })
  .catch((e) => {
    console.error('NeuroTwin API could not start:', e.message);
    process.exit(1);
  });
