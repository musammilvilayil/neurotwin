import PDFDocument from 'pdfkit';

export function generateReportPdf(data, stream) {
  const doc = new PDFDocument({ margin: 40, size: 'A4' });
  doc.pipe(stream);

  const { patient, session, analysis, twin, notes } = data;
  // One line only: a long name is shortened instead of running into the next row.
  const line = (text, x, y, width) => doc.text(text, x, y, { width, height: 10, ellipsis: true });

  // Header
  doc.rect(40, 40, 515, 60).fill('#0f172a');
  doc.fillColor('#ffffff').fontSize(20).font('Helvetica-Bold').text('NeuroTwin', 55, 52);
  doc.fontSize(10).font('Helvetica').fillColor('#94a3b8').text('EEG Seizure Detection & Brain Monitoring Prototype', 55, 78);
  doc.fontSize(9).fillColor('#38bdf8').text('CLINICAL RESEARCH REPORT', 400, 55, { align: 'right' });
  doc.fontSize(8).fillColor('#94a3b8').text(new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC', 400, 72, { align: 'right' });

  doc.moveDown(3);

  // Safety Boundary Box
  const disclaimerY = 115;
  doc.rect(40, disclaimerY, 515, 36).fillAndStroke('#fef3c7', '#f59e0b');
  doc.fillColor('#92400e').fontSize(8).font('Helvetica-Bold')
    .text('RESEARCH DECISION-SUPPORT ONLY — NOT A CLINICALLY CERTIFIED DIAGNOSTIC DEVICE', 50, disclaimerY + 6);
  doc.font('Helvetica').fontSize(7.5).fillColor('#78350f')
    .text('Model predictions are statistical probability indicators intended to assist retrospective clinical review. All findings require independent evaluation by a qualified neurologist alongside patient history and video-EEG telemetry.', 50, disclaimerY + 18, { width: 495 });

  // Patient & Recording Information
  const infoY = 165;
  doc.fillColor('#1e293b').fontSize(12).font('Helvetica-Bold').text('Patient & Recording Overview', 40, infoY);
  doc.moveTo(40, infoY + 16).lineTo(555, infoY + 16).strokeColor('#e2e8f0').stroke();

  doc.font('Helvetica-Bold').fontSize(9).fillColor('#475569');
  doc.text('Patient Name:', 40, infoY + 24);
  doc.text('Medical Record # (MRN):', 40, infoY + 40);
  doc.text('Date of Birth:', 40, infoY + 56);
  doc.text('Assigned Clinician:', 40, infoY + 72);

  doc.font('Helvetica').fillColor('#0f172a');
  line(patient?.fullName || 'Anonymous Patient', 155, infoY + 24, 135);
  line(patient?.mrn || 'N/A', 155, infoY + 40, 135);
  doc.text(patient?.dob ? new Date(patient.dob).toLocaleDateString() : 'Not recorded', 155, infoY + 56);
  line(patient?.assignedDoctor?.name || 'Unassigned', 155, infoY + 72, 135);

  doc.font('Helvetica-Bold').fillColor('#475569');
  doc.text('Source Recording:', 300, infoY + 24);
  doc.text('Sampling Frequency:', 300, infoY + 40);
  doc.text('Montage:', 300, infoY + 56);
  doc.text('Session Date:', 300, infoY + 72);

  doc.font('Helvetica').fillColor('#0f172a');
  line(session?.sourceName || 'EDF Upload', 400, infoY + 24, 155);
  doc.text(`${session?.samplingRate || 128} Hz`, 400, infoY + 40);
  doc.text('18-Ch 10-20 Bipolar', 400, infoY + 56);
  doc.text(session?.createdAt ? new Date(session.createdAt).toLocaleDateString() : 'Recent', 400, infoY + 72);

  // Model & Analysis Findings
  const analysisY = 270;
  doc.fillColor('#1e293b').fontSize(12).font('Helvetica-Bold').text('AI Seizure Detection Findings', 40, analysisY);
  doc.moveTo(40, analysisY + 16).lineTo(555, analysisY + 16).strokeColor('#e2e8f0').stroke();

  const maxScore = Number(analysis?.confidence ?? analysis?.probabilities?.maxSeizureScore ?? 0);
  const threshold = Number(analysis?.probabilities?.threshold ?? 0.6);
  const intervals = confirmedIntervals(analysis?.timeline);
  // Same three outcomes as the website: a confirmed event, a lone high window, or neither.
  const outcome = intervals.length
    ? { title: 'SEIZURE-LIKE PATTERN DETECTED', fill: '#fef2f2', border: '#f87171', text: '#991b1b' }
    : maxScore >= threshold
      ? { title: 'HIGH WINDOW, NO CONFIRMED EVENT', fill: '#fff7ed', border: '#fb923c', text: '#9a3412' }
      : { title: 'NO SEIZURE-LIKE PATTERN DETECTED', fill: '#f0fdf4', border: '#4ade80', text: '#166534' };

  // Score summary card
  doc.rect(40, analysisY + 26, 250, 75).fillAndStroke(outcome.fill, outcome.border);
  doc.fillColor(outcome.text).fontSize(10).font('Helvetica-Bold')
    .text(outcome.title, 52, analysisY + 36);
  doc.fontSize(8.5).font('Helvetica').fillColor('#334155')
    .text(`Max Seizure Probability: ${(maxScore * 100).toFixed(2)}% (Threshold: ${(threshold * 100).toFixed(0)}%)`, 52, analysisY + 54);
  doc.text(`Model Version: ${analysis?.modelVersion || 'chbmit-multiscale-hnm-v2'}`, 52, analysisY + 68);
  doc.text(`Review State: ${analysis?.clinicianReview?.toUpperCase() || 'PENDING'}`, 52, analysisY + 82);

  // Twin Context card
  doc.rect(305, analysisY + 26, 250, 75).fillAndStroke('#f8fafc', '#cbd5e1');
  doc.fillColor('#0f172a').fontSize(10).font('Helvetica-Bold').text('Digital Twin Longitudinal Context', 317, analysisY + 36);
  doc.fontSize(8.5).font('Helvetica').fillColor('#334155')
    .text(`Monitoring Trend: ${(twin?.trend || 'stable').toUpperCase()}`, 317, analysisY + 54);
  doc.text(`Recorded Analyses: ${data.totalAnalyses || 1}`, 317, analysisY + 68);
  doc.text(`Clinical Action: ${twin?.state?.clinicalAction || 'Clinician review required'}`, 317, analysisY + 82, { width: 230 });

  // Detected Intervals Table
  const intervalsY = 390;
  doc.fillColor('#1e293b').fontSize(12).font('Helvetica-Bold').text('Detected Seizure Intervals', 40, intervalsY);
  doc.moveTo(40, intervalsY + 16).lineTo(555, intervalsY + 16).strokeColor('#e2e8f0').stroke();

  // Draw table header
  const tableY = intervalsY + 24;
  doc.rect(40, tableY, 515, 20).fill('#f1f5f9');
  doc.fillColor('#475569').fontSize(8.5).font('Helvetica-Bold');
  doc.text('Event #', 50, tableY + 6);
  doc.text('Start Time', 110, tableY + 6);
  doc.text('End Time', 195, tableY + 6);
  doc.text('Duration (sec)', 280, tableY + 6);
  doc.text('Peak Probability', 360, tableY + 6);
  doc.text('Confirmation', 450, tableY + 6);

  if (intervals.length === 0) {
    doc.fillColor('#64748b').fontSize(8.5).font('Helvetica-Oblique')
      .text('No confirmed seizure-like interval (2 or more high windows in a row) in this recording.', 50, tableY + 28);
  } else {
    let rowY = tableY + 24;
    intervals.slice(0, 5).forEach((ev, idx) => {
      doc.fillColor('#0f172a').fontSize(8.5).font('Helvetica');
      doc.text(`Event ${idx + 1}`, 50, rowY);
      doc.text(`${ev.start.toFixed(1)}s (${formatTime(ev.start)})`, 110, rowY);
      doc.text(`${ev.end.toFixed(1)}s (${formatTime(ev.end)})`, 195, rowY);
      doc.text(`${ev.duration.toFixed(0)}s`, 280, rowY);
      doc.text(`${(ev.peak * 100).toFixed(2)}%`, 360, rowY);
      doc.text('2+ windows in a row', 450, rowY);
      rowY += 18;
    });
  }

  // Recent Clinical Notes
  const notesY = 545;
  doc.fillColor('#1e293b').fontSize(12).font('Helvetica-Bold').text('Clinical Notes & Attending Review', 40, notesY);
  doc.moveTo(40, notesY + 16).lineTo(555, notesY + 16).strokeColor('#e2e8f0').stroke();

  if (Array.isArray(notes) && notes.length > 0) {
    let noteY = notesY + 24;
    notes.slice(0, 3).forEach((n) => {
      doc.fillColor('#334155').fontSize(8.5).font('Helvetica-Bold')
        .text(`${n.author?.name || 'Clinician'} — ${new Date(n.createdAt).toLocaleDateString()}:`, 50, noteY);
      doc.font('Helvetica').fillColor('#0f172a');
      const height = Math.min(42, doc.heightOfString(n.body, { width: 495 }));
      doc.text(n.body, 50, noteY + 12, { width: 495, height, ellipsis: true });
      noteY += 20 + height;
    });
  } else {
    doc.fillColor('#64748b').fontSize(8.5).font('Helvetica-Oblique')
      .text('No clinical notes recorded for this patient profile yet.', 50, notesY + 26);
  }

  // Footer
  const footerY = 770;
  doc.moveTo(40, footerY).lineTo(555, footerY).strokeColor('#cbd5e1').stroke();
  doc.font('Helvetica').fontSize(7.5).fillColor('#64748b')
    .text('NeuroTwin AI EEG Prototype • CHB-MIT Multi-Scale Dilated Temporal CNN with HNM • Verified Subject-Disjoint Architecture', 40, footerY + 6, { align: 'center', width: 515 });
  doc.text('Page 1 of 1 — Generated electronically under authorized clinical session credentials.', 40, footerY + 16, { align: 'center', width: 515 });

  doc.end();
}

function formatTime(totalSeconds) {
  const m = Math.floor(totalSeconds / 60);
  const s = Math.floor(totalSeconds % 60);
  return `${m}m ${s < 10 ? '0' : ''}${s}s`;
}

// Runs of windows the model service confirmed (two or more high windows in a row).
function confirmedIntervals(timeline) {
  const intervals = [];
  let open = null;
  (Array.isArray(timeline) ? timeline : []).forEach((w) => {
    if (!w.confirmed_seizure) { open = null; return; }
    if (!open) { open = { start: w.start_seconds, peak: w.score }; intervals.push(open); }
    open.end = w.start_seconds + 10;
    open.duration = open.end - open.start;
    open.peak = Math.max(open.peak, w.score);
  });
  return intervals;
}
