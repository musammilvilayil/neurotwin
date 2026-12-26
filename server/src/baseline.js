// The patient's own "normal": what their earlier recordings without a marked event look like,
// and how far the newest recording is from that. A difference is not a diagnosis.

export const BANDS = ['delta', 'theta', 'alpha', 'beta', 'gamma'];
export const MIN_MINUTES = 10;
const WINDOW_MINUTES = 10 / 60;

const hasEvent = (a) => (a.timeline || []).some((w) => w.confirmed_seizure);
const scoreOf = (a) => a.confidence ?? 0;

/** Pools the mean and spread of several recordings, weighted by their number of windows. */
const pool = (recordings, band) => {
  const windows = recordings.reduce((sum, r) => sum + r.windows, 0);
  const mean = recordings.reduce((sum, r) => sum + r[band].mean * r.windows, 0) / windows;
  const square = recordings.reduce((sum, r) => sum + (r[band].sd ** 2 + r[band].mean ** 2) * r.windows, 0) / windows;
  return { mean, sd: Math.sqrt(Math.max(0, square - mean ** 2)) };
};

/** `analyses` newest first, with `session` populated. Computer-made recordings are left out. */
export function compareWithBaseline(analyses) {
  const usable = analyses.filter((a) => a.frequency_bands?.background?.windows && !a.session?.synthetic);
  const [latest, ...earlier] = usable;
  const normal = earlier.filter((a) => !hasEvent(a));
  const minutes = normal.reduce((sum, a) => sum + a.frequency_bands.background.windows, 0) * WINDOW_MINUTES;
  const base = { neededMinutes: MIN_MINUTES, minutes: Math.round(minutes), recordings: normal.length };
  if (!latest) return { ...base, status: 'no_recording' };
  const recording = { id: latest._id, name: latest.session?.sourceName, createdAt: latest.createdAt };
  if (minutes < MIN_MINUTES) return { ...base, status: 'building', recording };

  const backgrounds = normal.map((a) => a.frequency_bands.background);
  const bands = BANDS.map((name) => {
    const usual = pool(backgrounds, name);
    const now = latest.frequency_bands.background[name].mean;
    const difference = (now - usual.mean) / Math.max(usual.sd, 0.005);
    return { name, usual: usual.mean, spread: usual.sd, now, difference, changed: Math.abs(difference) >= 1 };
  });
  return {
    ...base,
    status: 'ready',
    recording,
    bands,
    changed: bands.filter((b) => b.changed).map((b) => b.name),
    usualHighestScore: Math.max(...normal.map(scoreOf)),
    highestScore: scoreOf(latest),
    hasEvent: hasEvent(latest)
  };
}
