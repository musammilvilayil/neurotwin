import React, { useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, Play, Radio, Square } from 'lucide-react';
import { Alert, Badge, Card, CardHead, EmptyState, Field, MetricCard, PageHeader, ResearchNotice } from '../components/ui.jsx';
import { ScoreTimeline, useWidth } from '../components/charts.jsx';
import { clock, percent } from '../lib/api.js';
import { confirmedEvents } from '../lib/eeg.js';
import { openEdf } from '../lib/edf.js';

const VIEW_SECONDS = 10;
const SPEEDS = [1, 5, 20];

/** The last ten seconds of every lead. Drawn on a canvas because it changes several times a second. */
function LiveWaves({ waves, channels }) {
  const [ref, width] = useWidth();
  const canvas = useRef(null);
  const height = 18 * 24 + 8;
  useEffect(() => {
    let frame;
    const draw = () => {
      frame = requestAnimationFrame(draw);
      const { samples, rate, dirty } = waves.current;
      if (!dirty || !canvas.current) return;
      waves.current.dirty = false;
      const ratio = window.devicePixelRatio || 1;
      canvas.current.width = width * ratio;
      canvas.current.height = height * ratio;
      const g = canvas.current.getContext('2d');
      g.scale(ratio, ratio);
      g.font = '10.5px system-ui';
      const step = (width - 80) / (VIEW_SECONDS * rate);
      channels.forEach((name, c) => {
        const mid = 4 + c * 24 + 12;
        g.fillStyle = '#64748b';
        g.fillText(name, 8, mid + 3.5);
        g.strokeStyle = '#334155';
        g.beginPath();
        // Slow drift is taken out for the eye only. The model gets the original signal.
        const mean = samples.reduce((sum, row) => sum + row[c], 0) / (samples.length || 1);
        samples.forEach((row, i) => {
          const y = mid - Math.max(-11, Math.min(11, (row[c] - mean) * 0.06));
          if (i) g.lineTo(72 + i * step, y); else g.moveTo(72, y);
        });
        g.stroke();
      });
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [channels, width, height, waves]);
  return (
    <div className="chart" ref={ref}>
      <div className="chart-canvas" style={{ height }}><canvas ref={canvas} style={{ width: '100%', height }} role="img" aria-label="Live EEG, last 10 seconds of 18 leads" /></div>
    </div>
  );
}

export function LiveMonitor({ user, token, patients = [], selectedPatientId, onSelectPatient, modelStatus, onSaved, onOpenResult }) {
  const clinician = ['doctor', 'admin'].includes(user?.role);
  const wanted = modelStatus?.model_metadata?.channels || [];
  const socket = useRef(null);
  const pump = useRef(null);
  const waves = useRef({ samples: [], rate: 64, dirty: false });
  const [line, setLine] = useState('connecting'); // connecting | open | closed
  const [run, setRun] = useState(null); // { source, threshold, channels }
  const [timeline, setTimeline] = useState([]);
  const [seconds, setSeconds] = useState(0);
  const [saved, setSaved] = useState(null);
  const [seenUntil, setSeenUntil] = useState(-1); // start of the newest event this person has confirmed as seen
  const [error, setError] = useState('');
  const [file, setFile] = useState(null);
  const [speed, setSpeed] = useState(5);
  const [sending, setSending] = useState(false);
  const savedCallback = useRef(onSaved);
  savedCallback.current = onSaved;

  const stopPump = () => { clearInterval(pump.current); pump.current = null; setSending(false); };

  useEffect(() => {
    if (!selectedPatientId) return undefined;
    setLine('connecting'); setRun(null); setTimeline([]); setSeconds(0); setSaved(null); setError(''); setSeenUntil(-1);
    waves.current = { samples: [], rate: 64, dirty: true };
    const ws = new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/live`);
    socket.current = ws;
    let left = false;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', token, patientId: selectedPatientId }));
    ws.onclose = () => { if (!left) { setLine('closed'); setRun(null); stopPump(); } };
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.type === 'joined') setLine('open');
      if (m.type === 'started') {
        setRun(m); setTimeline(m.timeline); setSeconds(0); setSaved(null); setError(''); setSeenUntil(-1);
        waves.current = { samples: [], rate: 64, dirty: true };
      }
      if (m.type === 'wave') {
        const w = waves.current;
        w.rate = m.rate;
        w.samples = w.samples.concat(m.samples).slice(-Math.round(VIEW_SECONDS * m.rate));
        w.dirty = true;
        setSeconds(m.seconds);
      }
      if (m.type === 'score') {
        setTimeline((list) => {
          const next = [...list, { start_seconds: m.start, score: m.score, confirmed_seizure: m.confirmed }];
          if (m.confirmed && next.length > 1) next[next.length - 2] = { ...next[next.length - 2], confirmed_seizure: true };
          return next;
        });
      }
      if (m.type === 'error') { setError(m.message); stopPump(); }
      if (m.type === 'stopped') { setRun(null); stopPump(); if (m.analysisId) { setSaved(m.analysisId); savedCallback.current?.(); } }
    };
    return () => { left = true; stopPump(); ws.close(); };
  }, [selectedPatientId, token]);

  const begin = async () => {
    setError('');
    try {
      const edf = await openEdf(file, wanted);
      const ws = socket.current;
      ws.send(JSON.stringify({ type: 'start', rate: edf.rate, source: file.name }));
      setSending(true);
      let sent = 0;
      let last = performance.now();
      let owed = 0;
      pump.current = setInterval(() => {
        const now = performance.now();
        // At most 5 seconds of signal at once, also after the browser paused this tab.
        owed = Math.min(owed + ((now - last) / 1000) * speed * edf.rate, 5 * edf.rate);
        last = now;
        if (ws.bufferedAmount > 500000) return;
        const chunk = edf.read(sent, Math.floor(owed));
        if (chunk.length) ws.send(chunk);
        sent += chunk.length / wanted.length;
        owed -= chunk.length / wanted.length;
        if (sent >= edf.seconds * edf.rate) { clearInterval(pump.current); ws.send(JSON.stringify({ type: 'stop' })); }
      }, 200);
    } catch (err) {
      setError(err.message || 'The file could not be read.');
    }
  };

  const events = confirmedEvents(timeline);
  const newest = timeline.at(-1);
  const inEvent = Boolean(run && newest?.confirmed_seizure);
  const unseen = events.filter((e) => e.start > seenUntil);

  return (
    <div className="page">
      <PageHeader
        eyebrow="Live EEG"
        title="Live monitoring"
        subtitle="The signal is scored every 10 seconds while it runs. Everybody who may see this patient can watch at the same time."
        actions={clinician && patients.length > 0 && (
          <select className="select" style={{ width: 'auto', minWidth: 220 }} value={selectedPatientId || ''} disabled={sending} onChange={(e) => onSelectPatient(e.target.value)} aria-label="Select subject for live monitoring">
            {patients.map((p) => <option key={p._id} value={p._id}>{p.fullName} ({p.mrn})</option>)}
          </select>
        )}
      />
      <ResearchNotice />
      {error && <Alert tone="danger" title="Live monitoring stopped">{error}</Alert>}
      {line === 'closed' && <Alert tone="warning" title="Connection lost">Open this page again to reconnect. What was scored before is saved.</Alert>}
      {unseen.length > 0 && (
        <Alert tone="danger" icon={AlertTriangle} title={inEvent ? 'Seizure-like pattern now' : 'Seizure-like pattern found'}>
          Marked at {unseen.map((e) => `${clock(e.start)}–${clock(e.end)}`).join(', ')}. Check the patient. This is not a diagnosis, and no message is sent to anybody.{' '}
          <button type="button" className="btn btn-xs btn-secondary" onClick={() => setSeenUntil(events.at(-1).start)}>Seen</button>
        </Alert>
      )}

      {clinician && (
        <Card>
          <CardHead icon={Radio} title="Signal source" subtitle="No EEG machine is connected. A recorded EDF file is played as if it came from one, over the same connection a machine would use." right={<Badge tone={line === 'open' ? 'success' : 'neutral'} dot>{line === 'open' ? 'Connected' : line === 'closed' ? 'Not connected' : 'Connecting'}</Badge>} />
          <div className="row" style={{ gap: 14, alignItems: 'end', flexWrap: 'wrap' }}>
            <Field label="EDF file"><input type="file" accept=".edf" className="input" disabled={Boolean(run)} onChange={(e) => setFile(e.target.files[0] || null)} /></Field>
            <Field label="Speed">
              <select className="select" value={speed} disabled={Boolean(run)} onChange={(e) => setSpeed(Number(e.target.value))}>
                {SPEEDS.map((s) => <option key={s} value={s}>{s === 1 ? 'Real time' : `${s} times faster`}</option>)}
              </select>
            </Field>
            {sending
              ? <button type="button" className="btn btn-secondary" onClick={() => { clearInterval(pump.current); socket.current.send(JSON.stringify({ type: 'stop' })); }}><Square size={14} /> Stop and save</button>
              : <button type="button" className="btn btn-primary" disabled={!file || Boolean(run) || line !== 'open' || !wanted.length} onClick={begin}><Play size={14} /> Start monitoring</button>}
          </div>
        </Card>
      )}

      {saved && <Alert tone="success" title="Live recording saved">It is now in EEG Analysis and the Digital Twin. <button type="button" className="btn btn-xs btn-secondary" onClick={() => onOpenResult(saved)}>Open result</button></Alert>}

      {!run && !timeline.length ? (
        <Card><EmptyState icon={Activity} title="Nothing is running" body={clinician ? 'Choose an EDF file and start monitoring.' : 'The signal appears here when a clinician starts monitoring.'} /></Card>
      ) : (
        <>
          <div className="grid grid-4">
            <MetricCard label="Signal time" value={clock(seconds)} sub={run ? run.source : 'Finished'} icon={Radio} tone="cyan" />
            <MetricCard label="Newest score" value={newest ? percent(newest.score) : '—'} sub={newest ? `${clock(newest.start_seconds)}–${clock(newest.start_seconds + 10)}` : 'After the first 10 seconds'} icon={Activity} tone={inEvent ? 'danger' : 'primary'} />
            <MetricCard label="Highest score" value={timeline.length ? percent(Math.max(...timeline.map((w) => w.score))) : '—'} sub={`${timeline.length} windows scored`} icon={Activity} tone="purple" />
            <MetricCard label="Marked events" value={events.length} sub={events.length ? `Last: ${clock(events.at(-1).start)}–${clock(events.at(-1).end)}` : 'Two high windows in a row'} icon={AlertTriangle} tone={events.length ? 'danger' : 'success'} />
          </div>
          {(run?.channels || wanted).length > 0 && (
            <Card>
              <CardHead title="EEG signal" subtitle="Last 10 seconds, 18 leads, slow drift removed for viewing" />
              <LiveWaves waves={waves} channels={run?.channels || wanted} />
            </Card>
          )}
          <Card>
            <CardHead title="Score of every 10 seconds" subtitle="A live score looks back 60 seconds. An uploaded file is judged as a whole, so its scores can differ." />
            <ScoreTimeline timeline={timeline} threshold={run?.threshold ?? modelStatus?.model_metadata?.threshold ?? 0.6} />
          </Card>
        </>
      )}
    </div>
  );
}
