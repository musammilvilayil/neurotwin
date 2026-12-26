// Makes a certificate for https://localhost in server/certs. Browsers warn about it, because nobody vouches for it.
// A public server needs a real certificate, for example from Let's Encrypt.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from 'selfsigned';

const folder = fileURLToPath(new URL('../certs/', import.meta.url));
const files = { key: path.join(folder, 'localhost.key'), cert: path.join(folder, 'localhost.crt') };
if (!Object.values(files).every(fs.existsSync)) {
  const notAfterDate = new Date(Date.now() + 365 * 86400000);
  const pems = await generate([{ name: 'commonName', value: 'localhost' }], {
    keySize: 2048, notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }] }
    ]
  });
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(files.key, pems.private, { mode: 0o600 });
  fs.writeFileSync(files.cert, pems.cert);
  console.log('Made a certificate for https://localhost in server/certs, valid for one year.');
}
