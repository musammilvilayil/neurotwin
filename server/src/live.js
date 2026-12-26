// Live EEG over a WebSocket at /api/live.
//
// A source (an EEG machine's bridge program, or the browser replaying an EDF file) sends:
//   {type:'join', token, patientId}            first message; the token never goes into the address
//   {type:'start', rate, source}               samples per second, and a name for the recording
//   <binary>                                   float32 little-endian microvolts, 18 channels per moment,
//                                              in the order of the model's channels
//   {type:'stop'}                              ends and saves the recording
// Everybody who may see the patient can join and receives: started, wave, score, stopped, error.
import { WebSocketServer } from 'ws';
import { verify } from './auth.js';
import { canAccess, audit } from './access.js';
import { ML_URL, storeResult } from './results.js';

const CHANNELS = 18;
const WINDOW = 10; // seconds
const CONTEXT = 60; // seconds of signal the filter and the normalisation look back on
const WAVE_RATE = 64; // samples per second for drawing
const MAX_WAITING = 30; // windows waiting for the model before the source is told to slow down
const BANDS = ['delta', 'theta', 'alpha', 'beta', 'gamma'];

const rooms = new Map(); // patient id -> { members, recording }
const send = (socket, message) => { if (socket.readyState === 1) socket.send(JSON.stringify(message)); };
const shout = (room, message) => room.members.forEach((socket) => send(socket, message));
const facts = (r) => ({ type: 'started', source: r.source, rate: r.rate, channels: r.channels, threshold: r.threshold, timeline: r.timeline });

async function modelCard() {
  const response = await fetch(`${ML_URL()}/health`, { signal: AbortSignal.timeout(5000) });
  const state = await response.json();
  if (state.model_state !== 'ready') throw new Error('The model is not ready.');
  return state.model_metadata;
}

async function scoreWindow(room, recording, samples) {
  const form = new FormData();
  form.append('sampling_rate', String(recording.rate));
  form.append('file', new Blob([samples]), 'live.f32');
  const response = await fetch(`${ML_URL()}/infer-live`, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('The model could not score the live signal.');
  const result = await response.json();
  const start = recording.timeline.length * WINDOW;
  const high = result.score >= result.threshold;
  const previous = recording.timeline.at(-1);
  const confirmed = high && Boolean(previous && previous.score >= result.threshold);
  // Two high windows in a row are an event, the same rule as for uploaded files.
  if (confirmed) previous.confirmed_seizure = true;
  recording.timeline.push({ start_seconds: start, score: result.score, confirmed_seizure: confirmed });
  recording.bands.push(result.bands);
  recording.version = result.model_version;
  if (!recording.best || result.score > recording.best.score) recording.best = result;
  shout(room, { type: 'score', start, score: result.score, confirmed, threshold: result.threshold, bands: result.bands });
}

function takeSamples(room, recording, data) {
  if (data.length % (4 * CHANNELS)) throw new Error('Live samples must hold 18 channels.');
  recording.buffer = Buffer.concat([recording.buffer, data]);
  recording.received += data.length / (4 * CHANNELS);

  // Drawing: the average of each short stretch.
  const step = Math.max(1, Math.round(recording.rate / WAVE_RATE));
  const wave = [];
  for (let at = 0; at + step <= data.length / (4 * CHANNELS); at += step) {
    const row = new Array(CHANNELS).fill(0);
    for (let i = 0; i < step; i += 1) for (let c = 0; c < CHANNELS; c += 1) row[c] += data.readFloatLE(((at + i) * CHANNELS + c) * 4);
    wave.push(row.map((v) => Math.round((v / step) * 10) / 10));
  }
  shout(room, { type: 'wave', seconds: recording.received / recording.rate, rate: recording.rate / step, samples: wave });

  const bytesPerSecond = recording.rate * CHANNELS * 4;
  while (recording.received >= (recording.queued + 1) * WINDOW * recording.rate) {
    recording.queued += 1;
    // Everything up to the end of this window, at most CONTEXT seconds.
    const surplus = (recording.received - recording.queued * WINDOW * recording.rate) * CHANNELS * 4;
    const end = recording.buffer.length - surplus;
    const samples = Buffer.from(recording.buffer.subarray(Math.max(0, end - CONTEXT * bytesPerSecond), end));
    if (recording.queued - recording.timeline.length > MAX_WAITING) throw new Error('The signal comes in faster than the model can score it.');
    recording.work = recording.work.then(() => scoreWindow(room, recording, samples));
    recording.work.catch((error) => fail(room, recording, error));
  }
  const keep = (CONTEXT + WINDOW) * bytesPerSecond;
  if (recording.buffer.length > keep) recording.buffer = Buffer.from(recording.buffer.subarray(-keep));
}

function fail(room, recording, error) {
  if (room.recording !== recording) return;
  shout(room, { type: 'error', message: error.message });
  finish(room, recording);
}

async function finish(room, recording) {
  if (recording.ending) return;
  recording.ending = true;
  await recording.work.catch(() => {});
  let analysisId = null;
  try {
    if (recording.timeline.length) {
      const background = recording.bands.filter((_, i) => !recording.timeline[i].confirmed_seizure);
      const summary = { windows: background.length };
      BANDS.forEach((name, i) => {
        const mean = background.reduce((sum, row) => sum + row[i], 0) / (background.length || 1);
        const sd = Math.sqrt(background.reduce((sum, row) => sum + (row[i] - mean) ** 2, 0) / (background.length || 1));
        summary[name] = { mean, sd };
      });
      const { analysis } = await storeResult({
        patientId: recording.patientId,
        userId: recording.userId,
        sourceName: recording.source,
        live: true,
        label: 'Live monitoring — clinician review required',
        pipeline: 'Live signal, 0.5–40 Hz bandpass, 128 Hz resample, z-score over the last 60 seconds',
        result: {
          model_state: 'trained_research_model',
          model_version: recording.version,
          sampling_rate: 128,
          channels: recording.channels,
          timeline: recording.timeline,
          waveform: [],
          multichannel_waveform: recording.best.waveform,
          preview_seconds: WINDOW,
          frequency_bands: { windows: recording.bands, background: background.length ? summary : null },
          summary: {
            max_score: recording.best.score,
            threshold: recording.threshold,
            confirmed_seizure_windows: recording.timeline.filter((w) => w.confirmed_seizure).length
          },
          notice: 'Scores were given during live monitoring, with the last 60 seconds as context. An uploaded file is normalised as a whole, so its scores can differ.'
        }
      });
      analysisId = analysis._id;
      await audit({ user: { id: recording.userId } }, 'eeg.live_saved', analysis._id, { name: recording.source });
    }
  } catch (error) {
    console.error('Live recording was not saved:', error.message);
    shout(room, { type: 'error', message: 'The live recording could not be saved.' });
  }
  if (room.recording === recording) room.recording = null;
  shout(room, { type: 'stopped', analysisId });
  if (!room.members.size) rooms.delete(recording.patientId);
}

async function join(socket, message) {
  let user;
  try { user = verify(message.token); } catch { throw new Error('Please sign in again.'); }
  const patientId = String(message.patientId || '');
  if (!/^[0-9a-f]{24}$/i.test(patientId) || !(await canAccess({ user }, patientId))) throw new Error('Not authorized for this patient.');
  if (!rooms.has(patientId)) rooms.set(patientId, { members: new Set(), recording: null });
  const room = rooms.get(patientId);
  room.members.add(socket);
  Object.assign(socket, { user, patientId, room });
  send(socket, { type: 'joined' });
  if (room.recording) send(socket, facts(room.recording));
}

async function start(socket, message) {
  const { room, user, patientId } = socket;
  if (!['doctor', 'admin'].includes(user.role)) throw new Error('Only a clinician can start live monitoring.');
  if (room.recording) throw new Error('This patient is already being monitored.');
  const rate = Number(message.rate);
  if (!Number.isInteger(rate) || rate < 100 || rate > 2000) throw new Error('The sampling rate must be between 100 and 2000 Hz.');
  const recording = {
    patientId, userId: user.id, rate, source: `Live: ${String(message.source || 'EEG stream').slice(0, 120)}`,
    buffer: Buffer.alloc(0), received: 0, queued: 0, timeline: [], bands: [], best: null, work: Promise.resolve()
  };
  room.recording = recording; // taken at once, so two sources cannot start together
  try {
    const model = await modelCard();
    if (model.channels.length !== CHANNELS) throw new Error('The installed model has another number of channels.');
    Object.assign(recording, { channels: model.channels, threshold: model.threshold });
  } catch (error) {
    room.recording = null;
    throw new Error(error.message === 'fetch failed' ? 'The model service is not running.' : error.message);
  }
  socket.recording = recording;
  await audit({ user }, 'eeg.live_started', patientId, { name: recording.source });
  shout(room, facts(recording));
}

export function attachLive(server) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (request, socket, head) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    // The browser names the page it comes from. Programs such as a machine's bridge send no origin.
    const { origin } = request.headers;
    const allowed = !origin || origin === process.env.CLIENT_ORIGIN || new URL(origin).host === request.headers.host
      || (process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(new URL(origin).hostname));
    if (pathname !== '/api/live' || !allowed) { socket.destroy(); return; }
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws));
  });
  sockets.on('connection', (socket) => {
    const deadline = setTimeout(() => { if (!socket.room) socket.close(4401, 'No sign-in'); }, 10000);
    let order = Promise.resolve();
    socket.on('error', () => {});
    socket.on('message', (data, binary) => {
      order = order.then(async () => {
        if (binary) {
          if (socket.recording && !socket.recording.ending) takeSamples(socket.room, socket.recording, data);
          return;
        }
        const message = JSON.parse(data.toString());
        if (!socket.room) { if (message.type === 'join') await join(socket, message); return; }
        if (message.type === 'start') await start(socket, message);
        if (message.type === 'stop' && socket.recording) { await finish(socket.room, socket.recording); socket.recording = null; }
      }).catch((error) => send(socket, { type: 'error', message: error instanceof SyntaxError ? 'Unreadable message.' : error.message }));
    });
    socket.on('close', () => {
      clearTimeout(deadline);
      order.then(async () => {
        const { room, recording } = socket;
        if (!room) return;
        room.members.delete(socket);
        if (recording) await finish(room, recording); // a broken line still keeps what was scored
        if (!room.members.size && !room.recording) rooms.delete(socket.patientId);
      });
    });
  });
  return sockets;
}
