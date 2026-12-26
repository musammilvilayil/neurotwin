// Dose times. A doctor writes a frequency; the times come from it until somebody sets other ones.
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const defaultTimes = (frequency = '') => {
  const f = String(frequency).toLowerCase();
  if (/prn|as needed/.test(f)) return [];
  if (/three|tid|thrice/.test(f)) return ['08:00', '14:00', '20:00'];
  if (/twice|bid/.test(f)) return ['08:00', '20:00'];
  if (/night|bed|qhs/.test(f)) return ['22:00'];
  return ['08:00'];
};

/** Sorted, unique, valid times, or null when the input is not a list of times. */
export const cleanTimes = (times) => (
  Array.isArray(times) && times.length <= 6 && times.every((t) => typeof t === 'string' && TIME.test(t)) ? [...new Set(times)].sort() : null
);

export const timesOf = (rx) => (rx.times?.length ? [...rx.times] : defaultTimes(rx.frequency));
export const isDay = (day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`));
