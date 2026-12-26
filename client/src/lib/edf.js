// Reads the EEG channels out of an EDF file in the browser, for replaying it as a live signal.
const ALIASES = { T3: 'T7', T4: 'T8', T5: 'P7', T6: 'P8' };
const clean = (label) => label.toUpperCase().trim().replace('EEG ', '').replace('-REF', '').replace('-LE', '').replace('--', '-')
  .split('-').map((part) => ALIASES[part] || part).join('-');

/** Returns { rate, seconds, read(from, count) }; read gives interleaved microvolts in the order of `wanted`. */
export async function openEdf(file, wanted) {
  const buffer = await file.arrayBuffer();
  const text = (from, length) => String.fromCharCode(...new Uint8Array(buffer, from, length)).trim();
  if (buffer.byteLength < 512 || text(0, 8) !== '0') throw new Error('This is not a readable EDF file.');
  const headerBytes = Number(text(184, 8));
  const recordSeconds = Number(text(244, 8));
  const count = Number(text(252, 4));
  const column = (offset, width) => Array.from({ length: count }, (_, i) => text(256 + offset * count + i * width, width));
  const labels = column(0, 16).map(clean);
  const [physicalMin, physicalMax, digitalMin, digitalMax] = [104, 112, 120, 128].map((offset) => column(offset, 8).map(Number));
  const units = column(96, 8);
  const samples = column(216, 8).map(Number);

  const picked = wanted.map((name) => labels.indexOf(clean(name)));
  const missing = wanted.filter((_, i) => picked[i] < 0);
  if (missing.length) throw new Error(`This file has no channel ${missing.join(', ')}.`);
  const perRecord = samples[picked[0]];
  const rate = perRecord / recordSeconds;
  if (picked.some((i) => samples[i] !== perRecord) || !Number.isInteger(rate)) throw new Error('The channels of this file have different sampling rates.');

  const starts = [];
  let recordSize = 0;
  for (const n of samples) { starts.push(recordSize); recordSize += n * 2; }
  const records = Math.floor((buffer.byteLength - headerBytes) / recordSize);
  const data = new DataView(buffer);
  const channels = picked.map((i) => {
    const toMicro = /^mv$/i.test(units[i]) ? 1000 : /^v$/i.test(units[i]) ? 1e6 : 1;
    const gain = ((physicalMax[i] - physicalMin[i]) / (digitalMax[i] - digitalMin[i])) * toMicro;
    return { start: starts[i], gain, offset: physicalMin[i] * toMicro - digitalMin[i] * gain };
  });
  const total = records * perRecord;
  return {
    rate,
    seconds: total / rate,
    read(from, length) {
      const size = Math.max(0, Math.min(length, total - from));
      const out = new Float32Array(size * channels.length);
      for (let s = 0; s < size; s += 1) {
        const at = from + s;
        const record = headerBytes + Math.floor(at / perRecord) * recordSize;
        const inside = (at % perRecord) * 2;
        channels.forEach((c, k) => { out[s * channels.length + k] = data.getInt16(record + c.start + inside, true) * c.gain + c.offset; });
      }
      return out;
    }
  };
}
