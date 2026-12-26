// Medicine schedule helpers. Days and times are local to the person looking at the screen.
export const dayOf = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
export const daysBack = (n, from = new Date()) => { const d = new Date(from); d.setDate(d.getDate() - n); return dayOf(d); };
const moment = (day, time) => new Date(`${day}T${time}:00`);

/** Every dose of one day: { prescriptionId, medicineName, dosage, day, time, status } with status taken, skipped, due or later. */
export const dosesOn = (day, { schedule = [], logs = [] } = {}, now = new Date()) => schedule
  .flatMap((rx) => rx.times.map((time) => {
    const log = logs.find((l) => l.prescription === rx.prescriptionId && l.day === day && l.time === time);
    return { ...rx, day, time, status: log?.status || (moment(day, time) <= now ? 'due' : 'later'), by: log?.by?.name };
  }))
  .filter((d) => d.status === 'taken' || d.status === 'skipped' || moment(day, d.time) >= new Date(d.since))
  .sort((a, b) => a.time.localeCompare(b.time));
