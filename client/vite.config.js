import fs from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// TLS_KEY_FILE and TLS_CERT_FILE are set by "npm run dev:https".
const { TLS_KEY_FILE, TLS_CERT_FILE, API_TARGET } = process.env;
const secure = Boolean(TLS_KEY_FILE && TLS_CERT_FILE);
const target = API_TARGET || `${secure ? 'https' : 'http'}://localhost:5000`;

export default defineConfig({
  plugins: [react()],
  server: {
    https: secure ? { key: fs.readFileSync(TLS_KEY_FILE), cert: fs.readFileSync(TLS_CERT_FILE) } : undefined,
    // "secure: false" accepts the self-made certificate of the API on this computer.
    proxy: { '/api': { target, ws: true, secure: false } }
  }
});
