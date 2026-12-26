import React from 'react';
import { Badge, Card, CardHead } from './ui.jsx';
import { useWidth } from './charts.jsx';
import { clock, percent } from '../lib/api.js';

const RAISES = '#c2410c';
const LOWERS = '#2563eb';
const BAND_HZ = { delta: '0.5–4 Hz', theta: '4–8 Hz', alpha: '8–13 Hz', beta: '13–30 Hz', gamma: '30–40 Hz' };
const title = (name) => name[0].toUpperCase() + name.slice(1);
const points = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(1)}`;

const Swatch = ({ color, children }) => <span className="legend-item"><i className="legend-dot" style={{ background: color }} />{children}</span>;

/** The explained 10 seconds: every lead, with the moments the model reacted to shaded (Grad-CAM). */
function CamWaves({ explanation }) {
  const [ref, width] = useWidth();
  const { waveform, grad_cam: cam, channels, start_seconds: start } = explanation;
  const gutter = 72;
  const row = 22;
  const top = 22;
  const plot = Math.max(120, width - gutter - 8);
  const height = top + row * waveform.length + 6;
  return (
    <div className="chart" ref={ref}>
      <div className="chart-canvas" style={{ height }}>
        <svg width={width} height={height} role="img" aria-label="EEG of the explained 10 seconds with the moments that raised the score shaded">
          {cam.map((v, i) => <rect key={i} x={gutter + (i / cam.length) * plot} y={top} width={plot / cam.length + 0.5} height={height - top} fill={RAISES} opacity={v * 0.32} />)}
          {[0, 2, 4, 6, 8, 10].map((s) => (
            <text key={s} x={gutter + (s / 10) * plot} y={14} fontSize="10.5" fill="var(--text-2)" textAnchor={s === 0 ? 'start' : s === 10 ? 'end' : 'middle'}>{clock(start + s)}</text>
          ))}
          {waveform.map((samples, r) => {
            const mid = top + r * row + row / 2;
            const d = samples.map((v, i) => `${i ? 'L' : 'M'}${(gutter + (i / (samples.length - 1)) * plot).toFixed(1)} ${(mid - Math.max(-3.2, Math.min(3.2, v)) * 3.2).toFixed(1)}`).join('');
            return (
              <g key={channels[r].name}>
                <text x={gutter - 8} y={mid + 3.5} textAnchor="end" fontSize="10.5" fill="var(--text-2)">{channels[r].name}</text>
                <path d={d} fill="none" stroke="#334155" strokeWidth="1" />
              </g>
            );
          })}
        </svg>
      </div>
      <div className="chart-legend"><Swatch color={RAISES}>The darker the shade, the more this moment raised the score</Swatch></div>
    </div>
  );
}

function ChannelBars({ explanation }) {
  const rows = [...explanation.channels].sort((a, b) => Math.abs(b.shap) - Math.abs(a.shap));
  const most = Math.max(...rows.map((c) => Math.abs(c.shap)), 1e-6);
  return (
    <div>
      {rows.map((c) => (
        <div key={c.name} style={{ display: 'grid', gridTemplateColumns: '64px 1fr 52px', gap: 8, alignItems: 'center', height: 21, fontSize: 12 }}>
          <span className="mono">{c.name}</span>
          <span style={{ position: 'relative', height: 10, background: 'linear-gradient(var(--border-strong), var(--border-strong)) center / 1px 100% no-repeat' }}>
            <i style={{
              position: 'absolute', top: 0, height: 10, width: `${(Math.abs(c.shap) / most) * 49}%`,
              background: c.shap >= 0 ? RAISES : LOWERS,
              ...(c.shap >= 0 ? { left: '50%', borderRadius: '0 4px 4px 0' } : { right: '50%', borderRadius: '4px 0 0 4px' })
            }} />
          </span>
          <span className="mono" style={{ textAlign: 'right' }}>{points(c.shap)}</span>
        </div>
      ))}
      <div className="chart-legend"><Swatch color={RAISES}>Raised the score</Swatch><Swatch color={LOWERS}>Lowered it</Swatch></div>
    </div>
  );
}

export function WhyThisScore({ explanation, marked }) {
  return (
    <Card>
      <CardHead
        title="Why this score?"
        subtitle={`The ${marked ? 'strongest 10 seconds of a marked event' : 'highest-scoring 10 seconds'}, ${clock(explanation.start_seconds)}–${clock(explanation.start_seconds + 10)}, score ${percent(explanation.score)}`}
        right={<Badge tone="purple">Grad-CAM + SHAP</Badge>}
      />
      <div className="grid grid-2">
        <div>
          <h3 style={{ fontSize: 13.5, marginBottom: 6 }}>When: moments the model reacted to</h3>
          <CamWaves explanation={explanation} />
        </div>
        <div>
          <h3 style={{ fontSize: 13.5, marginBottom: 6 }}>Where: share of each lead, in percentage points</h3>
          <ChannelBars explanation={explanation} />
          <p className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
            With all leads flat the score is {percent(explanation.base_score)}. The shares add up to {percent(explanation.score)}. They are estimated by switching leads on in 12 random orders.
          </p>
        </div>
      </div>
      <p className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>This shows what the model used. It does not show that the model is right, or where a seizure starts in the brain.</p>
    </Card>
  );
}

export function FrequencyBands({ bands, explanation }) {
  const usual = bands.background;
  return (
    <Card>
      <CardHead title="Frequency bands" subtitle={explanation ? `Share of the signal's power: outside marked events, and in the 10 seconds from ${clock(explanation.start_seconds)}` : "Share of the signal's power outside marked events"} />
      <div className="table-wrap"><table className="tbl">
        <thead><tr><th>Band</th><th>Recording</th>{explanation && <th>Explained 10 s</th>}</tr></thead>
        <tbody>
          {Object.keys(BAND_HZ).map((name) => (
            <tr key={name}>
              <td><strong>{title(name)}</strong> <span className="muted" style={{ fontSize: 12 }}>{BAND_HZ[name]}</span></td>
              {[usual?.[name]?.mean, ...(explanation ? [explanation.bands[name]] : [])].map((v, i) => (
                <td key={i}>
                  {v === undefined ? '—' : (
                    <span style={{ display: 'grid', gridTemplateColumns: '1fr 48px', gap: 8, alignItems: 'center' }}>
                      <i style={{ height: 10, width: `${Math.max(1, v * 100)}%`, background: LOWERS, borderRadius: '0 4px 4px 0' }} />
                      <span className="mono">{percent(v, 0)}</span>
                    </span>
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table></div>
    </Card>
  );
}

const intervals = (flags) => {
  const out = [];
  flags.forEach((on, i) => {
    if (!on) return;
    if (i && flags[i - 1]) out[out.length - 1][1] = (i + 1) * 10;
    else out.push([i * 10, (i + 1) * 10]);
  });
  return out.map(([a, b]) => `${clock(a)}–${clock(b)}`).join(', ') || 'None';
};

export function SecondOpinion({ opinion, analysis, threshold }) {
  const flags = (analysis.timeline || []).map((w) => w.confirmed_seizure);
  const same = flags.filter((on, i) => on === opinion.confirmed[i]).length;
  return (
    <Card>
      <CardHead title="Second opinion: CNN-LSTM" subtitle={`An older model, trained on ${opinion.training_patients ?? 'fewer'} patients. It never changes the main result.`} />
      <div className="table-wrap"><table className="tbl">
        <thead><tr><th>Model</th><th>Marked time</th><th className="num">Highest</th><th className="num">Limit</th></tr></thead>
        <tbody>
          <tr><td><strong>CNN</strong> (main)</td><td className="mono">{intervals(flags)}</td><td className="num mono">{percent(analysis.confidence)}</td><td className="num mono">{percent(threshold, 0)}</td></tr>
          <tr><td><strong>CNN-LSTM</strong></td><td className="mono">{intervals(opinion.confirmed)}</td><td className="num mono">{percent(opinion.max_score)}</td><td className="num mono">{percent(opinion.threshold, 0)}</td></tr>
        </tbody>
      </table></div>
      <p className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
        Both agree in {same} of {flags.length} windows.
        {opinion.recall ? ` In its own saved test the CNN-LSTM found ${percent(opinion.recall)} of the seizure windows, and ${percent(opinion.precision)} of its high windows were right.` : ''}
      </p>
    </Card>
  );
}

/** Digital Twin: the newest recording against the patient's own normal ones. */
export function BaselineCard({ baseline }) {
  if (!baseline || baseline.status === 'no_recording') return null;
  const ready = baseline.status === 'ready';
  const top = ready ? Math.max(...baseline.bands.map((b) => Math.max(b.usual + b.spread, b.now))) * 1.1 : 1;
  const at = (v) => `${Math.max(0, Math.min(100, (v / top) * 100))}%`;
  return (
    <Card>
      <CardHead
        title="Compared with this patient's own normal"
        subtitle={ready ? `${baseline.recording.name || 'Newest recording'} against ${baseline.recordings} earlier recording(s) without a marked event, ${baseline.minutes} minutes` : 'Built from earlier real recordings without a marked event'}
        right={<Badge tone={!ready ? 'neutral' : baseline.changed.length ? 'warning' : 'success'} dot>{!ready ? 'Building baseline' : baseline.changed.length ? `${baseline.changed.map(title).join(', ')} differ${baseline.changed.length === 1 ? 's' : ''}` : 'Close to usual'}</Badge>}
      />
      {!ready ? (
        <p className="muted" style={{ fontSize: 13.5 }}>
          {baseline.minutes} of {baseline.neededMinutes} minutes collected. The baseline starts when there are enough earlier recordings without a marked event. Computer-made recordings do not count.
        </p>
      ) : (
        <>
          {baseline.bands.map((b) => (
            <div key={b.name} style={{ display: 'grid', gridTemplateColumns: 'minmax(84px, 120px) 1fr minmax(96px, 240px)', gap: 12, alignItems: 'center', minHeight: 32, fontSize: 13 }}>
              <span><strong>{title(b.name)}</strong> <span className="muted" style={{ fontSize: 11.5 }}>{BAND_HZ[b.name]}</span></span>
              <span style={{ position: 'relative', height: 12, background: 'var(--surface-2)', borderRadius: 4 }} title={`Usual ${percent(b.usual)} ± ${percent(b.spread)}, now ${percent(b.now)}`}>
                <i style={{ position: 'absolute', top: 0, height: 12, left: at(b.usual - b.spread), width: `calc(${at(b.usual + b.spread)} - ${at(b.usual - b.spread)})`, background: '#94a3b8', borderRadius: 4 }} />
                <i style={{ position: 'absolute', top: 0, height: 12, width: 12, marginLeft: -6, left: at(b.now), background: b.changed ? RAISES : LOWERS, borderRadius: '50%', boxShadow: '0 0 0 2px var(--surface)' }} />
              </span>
              <span className="mono" style={{ fontSize: 12.5 }}>usual {percent(b.usual, 0)}, now {percent(b.now, 0)}{b.changed ? ' · differs' : ''}</span>
            </div>
          ))}
          <div className="chart-legend"><Swatch color="#94a3b8">Usual range</Swatch><Swatch color={LOWERS}>Now, inside it</Swatch><Swatch color={RAISES}>Now, outside it</Swatch></div>
          <p className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
            Highest score now {percent(baseline.highestScore)}, in the normal recordings {percent(baseline.usualHighestScore)}. Sleep, medicines or loose electrodes also change these numbers. A difference is not a diagnosis.
          </p>
        </>
      )}
    </Card>
  );
}
