import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Check, Pill, X } from 'lucide-react';
import { Badge, Card, CardHead, EmptyState, useToast } from './ui.jsx';
import { api } from '../lib/api.js';
import { dayOf, daysBack, dosesOn } from '../lib/doses.js';

const CHANGED = 'neurotwin:doses';
const canLog = (role) => ['patient', 'caregiver'].includes(role);
const TONE = { taken: 'success', skipped: 'neutral', due: 'warning', later: 'info' };
const LABEL = { taken: 'Taken', skipped: 'Skipped', due: 'Not logged', later: 'Later today' };

/** The last seven days of schedule and log, kept fresh across the page. */
function useDoses(patientId, token) {
  const [data, setData] = useState(null);
  const load = useCallback(() => {
    if (!patientId) return;
    api(`/api/patients/${patientId}/doses?from=${daysBack(6)}&to=${dayOf()}`, { token }).then(setData).catch(() => {});
  }, [patientId, token]);
  useEffect(() => {
    setData(null);
    load();
    window.addEventListener(CHANGED, load);
    const timer = setInterval(load, 60000); // also moves doses from "later" to "due"
    return () => { window.removeEventListener(CHANGED, load); clearInterval(timer); };
  }, [load]);
  return data;
}

function useLogDose(patientId, token) {
  const toast = useToast();
  return async (dose, status) => {
    try {
      await api(`/api/patients/${patientId}/doses`, { method: 'POST', token, body: { prescriptionId: dose.prescriptionId, day: dose.day, time: dose.time, status } });
      window.dispatchEvent(new Event(CHANGED));
    } catch (err) {
      toast.error(err.message || 'The dose could not be saved.');
    }
  };
}

const DoseButtons = ({ dose, onLog }) => (
  <div className="row" style={{ gap: 6 }}>
    <button type="button" className="btn btn-xs btn-primary" onClick={() => onLog(dose, 'taken')}><Check size={13} /> Taken</button>
    <button type="button" className="btn btn-xs btn-secondary" onClick={() => onLog(dose, 'skipped')}><X size={13} /> Skipped</button>
  </div>
);

/** Shown on every page of a patient or caregiver while a dose of today waits for an answer. */
export function DoseReminder({ user, patientId, token }) {
  const active = canLog(user?.role);
  const data = useDoses(active ? patientId : '', token);
  const log = useLogDose(patientId, token);
  const told = useRef(new Set());
  const [permission, setPermission] = useState(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  const due = active && data ? dosesOn(dayOf(), data).filter((d) => d.status === 'due') : [];

  useEffect(() => {
    if (permission !== 'granted') return;
    due.forEach((d) => {
      const key = `${d.prescriptionId}${d.day}${d.time}`;
      if (told.current.has(key)) return;
      told.current.add(key);
      // The name of the medicine stays out of the notification, because others may see the screen.
      try { new Notification('NeuroTwin: medicine time', { body: `A dose is planned for ${d.time}.`, tag: key }); } catch { /* some phones allow this only from an installed app */ }
    });
  });

  if (!due.length) return null;
  return (
    <section className="alert alert-warning" aria-label="Medicine reminder" style={{ marginBottom: 16 }}>
      <Bell size={16} aria-hidden="true" />
      <div style={{ flex: 1 }}>
        <b>Medicine time: {due.length} dose{due.length === 1 ? '' : 's'} not logged today</b>
        {due.map((d) => (
          <div key={`${d.prescriptionId}${d.time}`} className="between" style={{ marginTop: 8 }}>
            <span><span className="mono">{d.time}</span> · {d.medicineName} {d.dosage}</span>
            <DoseButtons dose={d} onLog={log} />
          </div>
        ))}
        {permission === 'default' && (
          <button type="button" className="btn btn-xs btn-ghost" style={{ marginTop: 8 }} onClick={async () => setPermission(await Notification.requestPermission())}>
            Also show a notification on this device
          </button>
        )}
      </div>
    </section>
  );
}

export function MedicineLog({ user, patientId, token }) {
  const data = useDoses(patientId, token);
  const log = useLogDose(patientId, token);
  const toast = useToast();
  const mayLog = canLog(user?.role);
  const [editing, setEditing] = useState(null); // { id, times }

  const today = data ? dosesOn(dayOf(), data) : [];
  const week = data ? Array.from({ length: 7 }, (_, i) => daysBack(6 - i)).map((day) => {
    const past = dosesOn(day, data).filter((d) => d.status !== 'later');
    return { day, planned: past.length, taken: past.filter((d) => d.status === 'taken').length };
  }) : [];
  const planned = week.reduce((sum, d) => sum + d.planned, 0);
  const taken = week.reduce((sum, d) => sum + d.taken, 0);

  const saveTimes = async () => {
    try {
      await api(`/api/patients/${patientId}/prescriptions/${editing.id}/times`, { method: 'PATCH', token, body: { times: editing.times } });
      setEditing(null);
      window.dispatchEvent(new Event(CHANGED));
    } catch (err) {
      toast.error(err.message || 'The times could not be saved.');
    }
  };

  return (
    <Card>
      <CardHead
        icon={Pill}
        title="Medicine log and reminders"
        subtitle="Reminders appear while NeuroTwin is open. No SMS, email or call is sent."
        right={planned > 0 && <Badge tone="info">{taken} of {planned} planned doses taken in 7 days</Badge>}
      />
      {!data?.schedule.length ? (
        <EmptyState icon={Pill} title="No planned doses" body="Doses appear here when an active prescription has fixed times." />
      ) : (
        <div className="grid grid-2">
          <div>
            <h3 style={{ fontSize: 14 }}>Today</h3>
            <div className="list">
              {today.map((d) => (
                <div key={`${d.prescriptionId}${d.time}`} className="list-row">
                  <div><span className="mono">{d.time}</span> · <strong>{d.medicineName}</strong> {d.dosage}</div>
                  <div className="row" style={{ gap: 8 }}>
                    <Badge tone={TONE[d.status]} dot>{LABEL[d.status]}{d.by ? ` by ${d.by}` : ''}</Badge>
                    {mayLog && (d.status === 'due' || d.status === 'later') && <DoseButtons dose={d} onLog={log} />}
                    {mayLog && ['taken', 'skipped'].includes(d.status) && <button type="button" className="btn btn-xs btn-ghost" onClick={() => log(d, 'open')}>Undo</button>}
                  </div>
                </div>
              ))}
              {!today.length && <p className="muted" style={{ fontSize: 13 }}>No more doses planned for today.</p>}
            </div>
          </div>
          <div>
            <h3 style={{ fontSize: 14 }}>Last 7 days</h3>
            <div className="table-wrap"><table className="tbl">
              <thead><tr><th>Day</th><th className="num">Taken</th><th className="num">Planned</th></tr></thead>
              <tbody>
                {week.map((d) => (
                  <tr key={d.day}>
                    <td>{new Date(`${d.day}T12:00:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</td>
                    <td className="num mono">{d.planned ? d.taken : '—'}</td>
                    <td className="num mono">{d.planned || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
            <h3 style={{ fontSize: 14, marginTop: 16 }}>Dose times</h3>
            {data.schedule.filter((rx) => rx.times.length).map((rx) => (
              <div key={rx.prescriptionId} className="between" style={{ padding: '6px 0', gap: 8 }}>
                <span style={{ fontSize: 13 }}>{rx.medicineName}</span>
                {editing?.id === rx.prescriptionId ? (
                  <span className="row" style={{ gap: 6 }}>
                    {editing.times.map((t, i) => (
                      <input key={i} type="time" className="input" style={{ width: 112, height: 32 }} value={t} aria-label={`Time ${i + 1} for ${rx.medicineName}`}
                        onChange={(e) => setEditing({ ...editing, times: editing.times.map((x, k) => (k === i ? e.target.value : x)) })} />
                    ))}
                    <button type="button" className="btn btn-xs btn-primary" onClick={saveTimes}>Save</button>
                  </span>
                ) : (
                  <span className="row" style={{ gap: 8 }}>
                    <span className="mono" style={{ fontSize: 13 }}>{rx.times.join(', ')}</span>
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => setEditing({ id: rx.prescriptionId, times: rx.times })}>Change</button>
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
