import http from 'node:http';
import crypto from 'node:crypto';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import mongoose from 'mongoose';
import { WebSocket } from 'ws';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.DATA_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
const { default: app } = await import('../src/app.js');
const { seed } = await import('../src/seed.js');
const { encrypt, decrypt } = await import('../src/crypto.js');
const { encryptStored } = await import('../src/encrypt-stored.js');
const { attachLive } = await import('../src/live.js');
const { compareWithBaseline } = await import('../src/baseline.js');
const { Patient, ClinicalNote, Analysis, EEGSession } = await import('../src/models.js');

const CHANNELS = Array.from({ length: 18 }, (_, i) => `C${i}`);
const bands = [0.5, 0.2, 0.1, 0.1, 0.1];
const tokens = {};
let mongo, server, ml, patient, scores = [], bodies = [];

before(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: '7.0.14' } });
  await mongoose.connect(mongo.getUri());
  await seed();
  patient = await Patient.findOne({ mrn: 'NT-1001' });
  ml = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (d) => parts.push(d)).on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/health') return res.end(JSON.stringify({ model_state: 'ready', model_metadata: { channels: CHANNELS, threshold: 0.6 } }));
      bodies.push(Buffer.concat(parts).length);
      res.end(JSON.stringify({ score: scores.shift() ?? 0.1, threshold: 0.6, bands, model_version: 'test', waveform: [[1, 2]] }));
    });
  }).listen(0, '127.0.0.1');
  server = http.createServer(app).listen(0, '127.0.0.1');
  attachLive(server);
  await Promise.all([ml, server].map((s) => s.listening || new Promise((r) => s.once('listening', r))));
  process.env.ML_SERVICE_URL = `http://127.0.0.1:${ml.address().port}`;
  for (const role of ['doctor', 'patient', 'caregiver']) {
    tokens[role] = (await request(app).post('/api/auth/login').send({ identifier: role, password: 'DemoPass123!' })).body.token;
  }
});

after(async () => {
  server.closeAllConnections(); server.close(); ml.closeAllConnections(); ml.close();
  await mongoose.disconnect();
  await mongo.stop();
});

const as = (role, call) => call.set('Authorization', `Bearer ${tokens[role]}`);

test('Private text is AES-256 encrypted in the database and plain in the API', async () => {
  const stored = JSON.stringify([await Patient.collection.findOne({ _id: patient._id }), await ClinicalNote.collection.find().toArray()]);
  for (const secret of ['Alex Morgan', '1994-05-18', 'Focal Epilepsy', 'Levetiracetam', 'inter-ictal baseline', 'Take at bedtime']) assert.ok(!stored.includes(secret), secret);

  const { body } = await as('doctor', request(app).get(`/api/patients/${patient._id}/overview`));
  assert.equal(body.patient.fullName, 'Alex Morgan');
  assert.equal(body.patient.dob, '1994-05-18T00:00:00.000Z');
  assert.deepEqual(body.patient.conditions, ['Focal Epilepsy Monitoring', 'Absence Discharges']);
  assert.equal(body.patient.prescriptions[0].medicineName, 'Levetiracetam (Keppra)');
  assert.match(body.notes.map((n) => n.body).join(), /inter-ictal baseline/);
  assert.equal((await as('doctor', request(app).post('/api/patients')).send({ fullName: 'X', dob: 'not a date', mrn: 'BAD' })).status, 400);
});

test('Encryption: every value differs, changed bytes are refused, a wrong key stops the start', async () => {
  assert.notEqual(encrypt('same'), encrypt('same'));
  const value = encrypt('secret');
  assert.throws(() => decrypt(value.slice(0, -4) + (value.endsWith('AAA=') ? 'BBB=' : 'AAA=')));
  const key = process.env.DATA_ENCRYPTION_KEY;
  process.env.DATA_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  await assert.rejects(encryptStored(), /not the key/);
  process.env.DATA_ENCRYPTION_KEY = key;
});

test('Text stored before there was a key is encrypted at the next start', async () => {
  const { insertedId } = await Patient.collection.insertOne({ fullName: 'Old Record', mrn: 'OLD-1', dob: new Date('2000-01-02'), conditions: ['Old condition'], prescriptions: [{ medicineName: 'Old medicine' }] });
  await encryptStored();
  assert.ok(!/Old (Record|condition|medicine)/.test(JSON.stringify(await Patient.collection.findOne({ _id: insertedId }))));
  const read = await Patient.findById(insertedId);
  assert.deepEqual([read.fullName, read.dob.toISOString(), read.conditions[0], read.prescriptions[0].medicineName], ['Old Record', '2000-01-02T00:00:00.000Z', 'Old condition', 'Old medicine']);
  await read.deleteOne();
});

test('Medicine log: patient logs a dose, doctor sees it, wrong times and roles are refused', async () => {
  const url = `/api/patients/${patient._id}/doses`;
  const day = new Date().toISOString().slice(0, 10);
  const read = async (role) => (await as(role, request(app).get(`${url}?from=${day}&to=${day}`))).body;
  const { schedule } = await read('patient');
  assert.deepEqual(schedule.map((s) => s.times), [['08:00', '20:00'], ['22:00']]);
  const dose = { prescriptionId: schedule[0].prescriptionId, day, time: '08:00', status: 'taken' };
  assert.equal((await as('patient', request(app).post(url)).send(dose)).status, 200);
  assert.equal((await as('caregiver', request(app).post(url)).send({ ...dose, status: 'skipped' })).status, 200);
  let { logs } = await read('doctor');
  assert.deepEqual(logs.map((l) => [l.time, l.status, l.by.name]), [['08:00', 'skipped', 'Jordan Morgan']]);
  assert.equal((await as('doctor', request(app).post(url)).send(dose)).status, 403);
  assert.equal((await as('patient', request(app).post(url)).send({ ...dose, time: '09:00' })).status, 400);
  assert.equal((await as('patient', request(app).post(url)).send({ ...dose, day: '2999-01-01' })).status, 400);
  await as('patient', request(app).post(url)).send({ ...dose, status: 'open' });
  assert.equal((await read('doctor')).logs.length, 0);

  const times = (role, list) => as(role, request(app).patch(`/api/patients/${patient._id}/prescriptions/${dose.prescriptionId}/times`)).send({ times: list });
  assert.equal((await times('patient', ['07:30', '19:30'])).status, 200);
  assert.equal((await times('patient', ['07:30'])).status, 400, 'a patient cannot change the number of doses');
  assert.equal((await times('doctor', ['25:00'])).status, 400);
  assert.deepEqual((await read('patient')).schedule[0].times, ['07:30', '19:30']);
});

test('Baseline: built from earlier normal recordings only, and shows what changed', () => {
  const summary = (delta, windows = 60) => ({ windows, delta: { mean: delta, sd: 0.05 }, theta: { mean: 0.2, sd: 0.05 }, alpha: { mean: 0.1, sd: 0.05 }, beta: { mean: 0.1, sd: 0.05 }, gamma: { mean: 0.1, sd: 0.05 } });
  const rec = (delta, extra = {}) => ({ confidence: 0.2, timeline: [], session: { sourceName: 'a.edf' }, frequency_bands: { background: summary(delta) }, ...extra });
  assert.equal(compareWithBaseline([]).status, 'no_recording');
  assert.equal(compareWithBaseline([rec(0.5)]).status, 'building');
  const event = rec(0.9, { timeline: [{ confirmed_seizure: true }] });
  const synthetic = rec(0.1, { session: { synthetic: true } });
  assert.equal(compareWithBaseline([rec(0.5), event, synthetic]).status, 'building', 'events and synthetic recordings do not count');
  const ready = compareWithBaseline([rec(0.7), event, synthetic, rec(0.5), rec(0.5)]);
  assert.deepEqual([ready.status, ready.recordings, ready.minutes, ready.changed], ['ready', 2, 20, ['delta']]);
  assert.ok(Math.abs(ready.bands[0].usual - 0.5) < 1e-9 && Math.abs(ready.bands[0].difference - 4) < 1e-6);
});

const connect = async (role, patientId = patient._id) => {
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/live`);
  const got = [];
  socket.on('message', (m) => got.push(JSON.parse(m)));
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  socket.send(JSON.stringify({ type: 'join', token: tokens[role] || 'wrong', patientId }));
  const wait = async (type) => {
    for (let i = 0; i < 200; i += 1) { const hit = got.find((m) => m.type === type); if (hit) return hit; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error(`No "${type}" message, got ${got.map((m) => m.type)}`);
  };
  return { socket, got, wait };
};

test('Live monitoring: scores arrive while the signal runs, a watcher sees them, and the recording is saved', async () => {
  scores = [0.1, 0.9, 0.95, 0.2];
  bodies = [];
  const doctor = await connect('doctor');
  const watcher = await connect('patient');
  await Promise.all([doctor.wait('joined'), watcher.wait('joined')]);
  doctor.socket.send(JSON.stringify({ type: 'start', rate: 128, source: 'machine 1' }));
  await doctor.wait('started');
  for (let i = 0; i < 9; i += 1) doctor.socket.send(Buffer.from(new Float32Array(128 * 5 * 18).buffer)); // 45 seconds
  doctor.socket.send(JSON.stringify({ type: 'stop' }));
  const { analysisId } = await watcher.wait('stopped');
  assert.deepEqual(watcher.got.filter((m) => m.type === 'score').map((m) => [m.start, m.score, m.confirmed]), [[0, 0.1, false], [10, 0.9, false], [20, 0.95, true], [30, 0.2, false]]);
  assert.ok(bodies[3] > bodies[0] * 3, 'later windows bring their context along');
  const saved = await Analysis.findById(analysisId).populate('session');
  assert.deepEqual(saved.timeline.map((w) => w.confirmed_seizure), [false, true, true, false]);
  assert.deepEqual([saved.session.live, saved.session.sourceName, saved.confidence, saved.frequency_bands.background.windows], [true, 'Live: machine 1', 0.95, 2]);
  doctor.socket.close(); watcher.socket.close();
});

test('Live monitoring: no sign-in, other patients, patients as source and broken samples are refused', async () => {
  const stranger = await connect('nobody');
  assert.match((await stranger.wait('error')).message, /sign in/);
  const other = await Patient.create({ fullName: 'Other', mrn: 'NT-OTHER' });
  const outsider = await connect('patient', other._id);
  assert.match((await outsider.wait('error')).message, /Not authorized/);
  const reader = await connect('patient');
  await reader.wait('joined');
  reader.socket.send(JSON.stringify({ type: 'start', rate: 128 }));
  assert.match((await reader.wait('error')).message, /Only a clinician/);
  const doctor = await connect('doctor');
  await doctor.wait('joined');
  doctor.socket.send(JSON.stringify({ type: 'start', rate: 128 }));
  await doctor.wait('started');
  doctor.socket.send(Buffer.alloc(7));
  assert.match((await doctor.wait('error')).message, /18 channels/);
  doctor.socket.send(JSON.stringify({ type: 'stop' }));
  assert.equal((await doctor.wait('stopped')).analysisId, null, 'nothing scored, nothing saved');
  await assert.rejects(new Promise((resolve, reject) => {
    const foreign = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/live`, { origin: 'https://evil.example' });
    foreign.once('open', resolve); foreign.once('error', reject);
  }));
  for (const c of [stranger, outsider, reader, doctor]) c.socket.close();
  await Promise.all([other.deleteOne(), EEGSession.deleteMany({ live: true })]);
});
