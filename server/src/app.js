import express from 'express';
import cors from 'cors';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { authenticate, allow, sign } from './auth.js';
import { User, Patient, Analysis, TwinSnapshot, ClinicalNote, AuditEvent, DoseLog } from './models.js';
import { audit, canAccess } from './access.js';
import { compareWithBaseline } from './baseline.js';
import { cleanTimes, defaultTimes, isDay, timesOf } from './medicines.js';
import { ML_URL, storeResult } from './results.js';
import { generateReportPdf } from './report.js';
import hmsRouter from './hms.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (_, file, cb) => cb(null, file.originalname.toLowerCase().endsWith('.edf'))
});

const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: process.env.CLIENT_ORIGIN || false }));
app.use(express.json({ limit: '1mb' }));
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false }));

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
app.use('/api/hms', authenticate, hmsRouter);

app.get('/api/health', (_, res) => res.json({ status: 'ok', clinicalBoundary: 'Decision support only; not a diagnostic device.' }));

app.get('/api/model/state', async (_, res) => {
  try {
    const response = await fetch(`${ML_URL()}/health`, {
      signal: AbortSignal.timeout(5000)
    });
    const state = await response.json();
    res.status(response.ok ? 200 : 503).json({
      ...state,
      source: 'ml-service',
      clinicalBoundary: 'Research only; not for diagnosis or treatment decisions.'
    });
  } catch {
    res.status(503).json({
      model_state: 'not_ready',
      error: 'ML service unavailable',
      clinicalBoundary: 'Research only; not for diagnosis or treatment decisions.'
    });
  }
});

app.post('/api/auth/login', ah(async (req, res) => {
  const identifier = String(req.body.identifier || req.body.username || req.body.email || '').trim().toLowerCase();
  const u = identifier ? await User.findOne({ $or: [{ username: identifier }, { email: identifier }] }) : null;
  if (!u || u.active === false || typeof u.passwordHash !== 'string' || !u.passwordHash || typeof req.body.password !== 'string' || !(await bcrypt.compare(req.body.password, u.passwordHash))) {
    return res.status(401).json({ error: 'Invalid username/email or password' });
  }
  res.json({ token: sign(u), user: { id: u._id, name: u.name, username: u.username, email: u.email, role: u.role, linkedPatient: u.linkedPatient } });
}));

app.get('/api/auth/me', authenticate, ah(async (req, res) => {
  res.json(await User.findById(req.user.id).select('-passwordHash'));
}));

app.get('/api/dashboard', authenticate, ah(async (req, res) => {
  const u = await User.findById(req.user.id);
  if (!u) return res.status(401).json({ error: 'User account no longer exists' });
  let patients = [];
  if (req.user.role === 'doctor') patients = await Patient.find({ assignedDoctor: u._id });
  else if (req.user.role === 'admin') patients = await Patient.find();
  else if (req.user.role === 'caregiver') patients = await Patient.find({ caregiverUsers: u._id });
  else if (req.user.role === 'patient' && u.linkedPatient) patients = await Patient.find({ _id: u.linkedPatient });

  const patientIds = patients.map((p) => p._id);
  const scope = req.user.role === 'admin' ? {} : { patient: { $in: patientIds } };
  const recent = patientIds.length ? await Analysis.find(scope).populate('patient', 'fullName').sort({ createdAt: -1 }).limit(5) : [];
  const counts = {
    patients: patients.length,
    analyses: await Analysis.countDocuments(scope),
    pending: await Analysis.countDocuments({ ...scope, clinicianReview: 'pending' })
  };
  if (req.user.role === 'admin') counts.users = await User.countDocuments({ active: { $ne: false } });
  res.json({ role: u.role, patients, recent, counts });
}));

app.get('/api/patients', authenticate, allow('admin', 'doctor'), ah(async (req, res) => {
  res.json(await Patient.find(req.user.role === 'doctor' ? { assignedDoctor: req.user.id } : {}).populate('assignedDoctor', 'name'));
}));

app.post('/api/patients', authenticate, allow('admin', 'doctor'), ah(async (req, res) => {
  const fullName = String(req.body.fullName || '').trim();
  if (!fullName) return res.status(400).json({ error: 'Patient full name is required' });
  const assignedDoctor = req.user.role === 'doctor' ? req.user.id : (req.body.assignedDoctor || undefined);
  const p = await Patient.create({
    fullName,
    dob: req.body.dob || undefined,
    mrn: req.body.mrn ? String(req.body.mrn).trim() : undefined,
    assignedDoctor,
    conditions: Array.isArray(req.body.conditions) ? req.body.conditions.map((x) => String(x).trim()).filter(Boolean) : [],
    consented: req.body.consented === true
  });
  await audit(req, 'patient.created', p._id);
  res.status(201).json(p);
}));

// Lists leave out the parts that only the open result needs.
const LIST_FIELDS = '-window_explanation -second_opinion -frequency_bands.windows';
const SESSION_FIELDS = 'sourceName samplingRate channels preprocessing synthetic live createdAt';

// Patients and caregivers only ever see notes shared with them.
const visibleNotes = (user) => (['patient', 'caregiver'].includes(user.role) ? { visibility: 'patient' } : {});

app.get('/api/patients/:id/overview', authenticate, ah(async (req, res) => {
  if (!(await canAccess(req, req.params.id))) return res.status(403).json({ error: 'Not authorized for this patient' });
  const [patient, analyses, twin, notes, history] = await Promise.all([
    Patient.findById(req.params.id).populate('assignedDoctor', 'name'),
    Analysis.find({ patient: req.params.id }).select(LIST_FIELDS).populate('session', SESSION_FIELDS).sort({ createdAt: -1 }).limit(12),
    TwinSnapshot.findOne({ patient: req.params.id }).sort({ date: -1 }),
    ClinicalNote.find({ patient: req.params.id, ...visibleNotes(req.user) }).populate('author', 'name').sort({ createdAt: -1 }),
    Analysis.find({ patient: req.params.id }).select('confidence timeline frequency_bands.background session createdAt').populate('session', SESSION_FIELDS).sort({ createdAt: -1 })
  ]);
  if (!patient) return res.status(404).json({ error: 'Patient not found' });
  await audit(req, 'patient.viewed', patient._id);

  // Every recent recording counts, so a normal one never hides an event in an earlier one.
  const maxScore = Math.max(0, ...analyses.map((a) => a.confidence ?? a.probabilities?.maxSeizureScore ?? 0));
  const flagged = analyses.filter((a) => (a.timeline || []).some((w) => w.confirmed_seizure));
  const waiting = flagged.some((a) => a.clinicianReview !== 'reviewed');
  const wellness = !analyses.length ? {
    score: null,
    summary: 'No EEG recording has been analysed yet, so there is nothing to summarise.',
    status: 'No recordings yet',
    lastAssessment: null
  } : {
    score: Math.max(15, Math.min(99, Math.round((1 - Math.min(1, maxScore)) * 100))),
    summary: flagged.length
      ? `The model marked a seizure-like event in ${flagged.length} of the last ${analyses.length} recording(s). ${waiting ? 'A doctor still has to review this.' : 'A doctor has reviewed this.'} It is not a diagnosis.`
      : `The model marked no seizure-like event in the last ${analyses.length} recording(s). It can miss events, so this is not a diagnosis.`,
    status: !flagged.length ? 'No Events Marked' : waiting ? 'Review Recommended' : 'Event Reviewed',
    lastAssessment: analyses[0]?.createdAt || patient.updatedAt
  };

  res.json({ patient, analyses, twin, notes, wellness, baseline: compareWithBaseline(history) });
}));

app.post('/api/patients/:id/treatment', authenticate, allow('doctor', 'admin'), ah(async (req, res) => {
  if (!(await canAccess(req, req.params.id))) return res.status(403).json({ error: 'Not authorized for this patient' });
  const p = await Patient.findById(req.params.id);
  if (!p) return res.status(404).json({ error: 'Patient not found' });

  if (!p.treatment) p.treatment = {};
  if (req.body.diagnosis !== undefined) p.treatment.diagnosis = String(req.body.diagnosis).trim();
  if (req.body.treatmentPlan !== undefined) p.treatment.treatmentPlan = String(req.body.treatmentPlan).trim();
  if (Array.isArray(req.body.conditions)) p.conditions = req.body.conditions.map(c => String(c).trim()).filter(Boolean);
  if (Array.isArray(req.body.medications)) p.treatment.medications = req.body.medications.map(m => String(m).trim()).filter(Boolean);

  const rxList = Array.isArray(req.body.newPrescriptions)
    ? req.body.newPrescriptions
    : (req.body.newPrescription ? [req.body.newPrescription] : []);

  if (rxList.length > 0) {
    if (!Array.isArray(p.prescriptions)) p.prescriptions = [];
    for (const rx of rxList) {
      if (rx && rx.medicineName && String(rx.medicineName).trim()) {
        p.prescriptions.unshift({
          medicineName: String(rx.medicineName).trim(),
          dosage: String(rx.dosage || '').trim(),
          frequency: String(rx.frequency || '').trim(),
          times: cleanTimes(rx.times) || defaultTimes(rx.frequency),
          prescribedBy: req.user.name || 'Treating Physician',
          instructions: String(rx.instructions || '').trim(),
          status: 'Active'
        });
      }
    }
  }

  const apptList = Array.isArray(req.body.newAppointments)
    ? req.body.newAppointments
    : (req.body.newAppointment ? [req.body.newAppointment] : []);

  if (apptList.length > 0) {
    if (!Array.isArray(p.appointments)) p.appointments = [];
    for (const a of apptList) {
      if (a && a.scheduledAt) {
        p.appointments.unshift({
          doctorName: req.user.name || 'Dr. Maya Rao',
          scheduledAt: new Date(a.scheduledAt),
          reason: String(a.reason || 'Clinical Consultation').trim(),
          status: 'Scheduled'
        });
      }
    }
  }

  p.treatment.lastUpdated = new Date();
  await p.save();
  await audit(req, 'patient.treatment_updated', p._id);
  res.json(p);
}));

app.patch('/api/patients/:id/prescriptions/:rxId/status', authenticate, allow('doctor', 'admin'), ah(async (req, res) => {
  if (!(await canAccess(req, req.params.id))) return res.status(403).json({ error: 'Not authorized for this patient' });
  const p = await Patient.findById(req.params.id);
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const rx = (p.prescriptions || []).id(req.params.rxId);
  if (!rx) return res.status(404).json({ error: 'Prescription not found' });
  rx.status = req.body.status === 'Discontinued' ? 'Discontinued' : 'Active';
  await p.save();
  await audit(req, 'patient.prescription_status_changed', p._id, { rxId: rx._id, status: rx.status });
  res.json(p);
}));

// The medicine log: which doses were taken. Days and times are the patient's local ones.
app.get('/api/patients/:id/doses', authenticate, ah(async (req, res) => {
  if (!(await canAccess(req, req.params.id))) return res.status(403).json({ error: 'Not authorized for this patient' });
  const { from, to } = req.query;
  if (!isDay(from) || !isDay(to) || from > to || Date.parse(to) - Date.parse(from) > 31 * 86400000) return res.status(400).json({ error: 'Choose a period of at most 31 days' });
  const [p, logs] = await Promise.all([
    Patient.findById(req.params.id),
    DoseLog.find({ patient: req.params.id, day: { $gte: from, $lte: to } }).populate('by', 'name').sort({ day: 1, time: 1 })
  ]);
  const schedule = (p.prescriptions || []).filter((rx) => rx.status !== 'Discontinued').map((rx) => ({
    prescriptionId: rx._id, medicineName: rx.medicineName, dosage: rx.dosage, times: timesOf(rx), since: rx._id.getTimestamp()
  }));
  res.json({ schedule, logs });
}));

app.post('/api/patients/:id/doses', authenticate, allow('patient', 'caregiver'), ah(async (req, res) => {
  if (!(await canAccess(req, req.params.id))) return res.status(403).json({ error: 'Not authorized for this patient' });
  const { prescriptionId, day, time, status } = req.body;
  const p = await Patient.findById(req.params.id);
  const rx = (p.prescriptions || []).id(prescriptionId);
  if (!rx || rx.status === 'Discontinued') return res.status(404).json({ error: 'Active prescription not found' });
  // One day of slack for time zones.
  if (!isDay(day) || Date.parse(day) > Date.now() + 86400000 || !timesOf(rx).includes(time)) return res.status(400).json({ error: 'This dose is not on the schedule' });
  const dose = { patient: p._id, prescription: rx._id, day, time };
  if (status === 'open') { await DoseLog.deleteOne(dose); }
  else if (['taken', 'skipped'].includes(status)) { await DoseLog.updateOne(dose, { $set: { status, by: req.user.id } }, { upsert: true }); }
  else return res.status(400).json({ error: 'Choose taken, skipped or open' });
  await audit(req, 'patient.dose_logged', p._id, { rxId: rx._id, day, time, status });
  res.json({ ...dose, status });
}));

app.patch('/api/patients/:id/prescriptions/:rxId/times', authenticate, allow('doctor', 'admin', 'patient', 'caregiver'), ah(async (req, res) => {
  if (!(await canAccess(req, req.params.id))) return res.status(403).json({ error: 'Not authorized for this patient' });
  const p = await Patient.findById(req.params.id);
  const rx = (p.prescriptions || []).id(req.params.rxId);
  if (!rx) return res.status(404).json({ error: 'Prescription not found' });
  const times = cleanTimes(req.body.times);
  // The number of doses is the doctor's decision. Patients and caregivers only move the times.
  const count = timesOf(rx).length;
  if (!times?.length || (['patient', 'caregiver'].includes(req.user.role) && times.length !== count)) return res.status(400).json({ error: `Give ${count} different times like 08:00` });
  rx.times = times;
  await p.save();
  await audit(req, 'patient.dose_times_changed', p._id, { rxId: rx._id, times });
  res.json(p);
}));

app.patch('/api/patients/:id/appointments/:appId/status', authenticate, allow('doctor', 'admin'), ah(async (req, res) => {
  if (!(await canAccess(req, req.params.id))) return res.status(403).json({ error: 'Not authorized for this patient' });
  const p = await Patient.findById(req.params.id);
  if (!p) return res.status(404).json({ error: 'Patient not found' });
  const appt = (p.appointments || []).id(req.params.appId);
  if (!appt) return res.status(404).json({ error: 'Appointment not found' });
  appt.status = req.body.status || 'Completed';
  await p.save();
  await audit(req, 'patient.appointment_status_changed', p._id, { appId: appt._id, status: appt.status });
  res.json(p);
}));

app.patch('/api/patients/:id/consent', authenticate, allow('doctor', 'admin', 'patient'), ah(async (req, res) => {
  if (!(await canAccess(req, req.params.id))) return res.status(403).json({ error: 'Not authorized for this patient' });
  const p = await Patient.findById(req.params.id);
  if (!p) return res.status(404).json({ error: 'Patient not found' });

  const consented = Boolean(req.body.consented);
  p.consented = consented;
  p.consentDetails = {
    consented,
    consentDate: new Date(),
    privacyPolicyAccepted: true,
    consentType: req.body.consentType || 'Digital Twin & AI EEG Monitoring Consent'
  };
  await p.save();
  await audit(req, 'patient.consent_updated', p._id, { consented });
  res.json(p);
}));

app.post('/api/patients/:id/notes', authenticate, allow('doctor', 'admin'), ah(async (req, res) => {
  if (!(await canAccess(req, req.params.id))) return res.status(403).json({ error: 'Not authorized for this patient' });
  const body = String(req.body.body || '').trim();
  if (!body) return res.status(400).json({ error: 'Note content is required' });
  const visibility = req.body.visibility === 'patient' ? 'patient' : 'clinical';
  const n = await ClinicalNote.create({ patient: req.params.id, author: req.user.id, body, visibility });
  await audit(req, 'note.created', n._id);
  res.status(201).json(n);
}));

app.post('/api/eeg/upload', authenticate, allow('doctor', 'admin'), upload.single('eeg'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'An EDF EEG file is required' });
    if (!(await canAccess(req, req.body.patientId))) return res.status(403).json({ error: 'Not authorized for this patient' });
    const form = new FormData();
    if (req.body.extraCleaning === 'true') form.append('extra_cleaning', 'true');
    form.append('file', new Blob([req.file.buffer], { type: 'application/octet-stream' }), req.file.originalname);
    const ml = await fetch(`${ML_URL()}/infer`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(120000)
    });
    const result = await ml.json();
    if (!ml.ok) return res.status(ml.status).json({ error: result.detail?.error || result.error || 'ML inference failed', message: result.detail?.message || result.message || 'No inference result was produced' });
    const saved = await storeResult({
      patientId: req.body.patientId,
      userId: req.user.id,
      sourceName: req.file.originalname,
      result,
      label: 'Research seizure-score analysis — clinician review required',
      pipeline: `${result.extra_cleaning ? 'Mains notch and eye-blink removal, ' : ''}0.5–40 Hz bandpass, 128 Hz resample, z-score`
    });
    await audit(req, 'eeg.inferred', saved.session._id, { name: req.file.originalname });
    res.status(201).json(saved);
  } catch (error) {
    next(error);
  }
});

app.get('/api/analyses', authenticate, allow('admin', 'doctor', 'patient', 'caregiver'), ah(async (req, res) => {
  let patientFilter = {};
  if (req.user.role === 'doctor') {
    const docPatients = await Patient.find({ assignedDoctor: req.user.id }, '_id');
    patientFilter = { patient: { $in: docPatients.map((p) => p._id) } };
  } else if (req.user.role === 'patient') {
    const u = await User.findById(req.user.id);
    patientFilter = { patient: u?.linkedPatient };
  } else if (req.user.role === 'caregiver') {
    const carePatients = await Patient.find({ caregiverUsers: req.user.id }, '_id');
    patientFilter = { patient: { $in: carePatients.map((p) => p._id) } };
  }

  if (req.query.patientId) {
    if (!(await canAccess(req, req.query.patientId))) {
      return res.status(403).json({ error: 'Not authorized for this patient' });
    }
    patientFilter = { patient: req.query.patientId };
  }

  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

  const [analyses, total] = await Promise.all([
    Analysis.find(patientFilter)
      .select(LIST_FIELDS)
      .populate('patient', 'fullName mrn assignedDoctor')
      .populate('session', SESSION_FIELDS)
      .sort({ createdAt: -1 })
      .skip(offset)
      .limit(limit),
    Analysis.countDocuments(patientFilter)
  ]);

  res.json({ analyses, total, limit, offset });
}));

app.get('/api/analyses/:id', authenticate, ah(async (req, res) => {
  const analysis = await Analysis.findById(req.params.id)
    .populate('patient', 'fullName mrn assignedDoctor dob conditions')
    .populate('session');
  if (!analysis) return res.status(404).json({ error: 'Analysis not found' });
  if (!(await canAccess(req, analysis.patient?._id || analysis.patient))) {
    return res.status(403).json({ error: 'Not authorized for this patient analysis' });
  }
  res.json(analysis);
}));

app.get('/api/analyses/:id/report', authenticate, ah(async (req, res) => {
  const analysis = await Analysis.findById(req.params.id)
    .populate({ path: 'patient', populate: { path: 'assignedDoctor', select: 'name' } })
    .populate('session');
  if (!analysis) return res.status(404).json({ error: 'Analysis not found' });
  if (!(await canAccess(req, analysis.patient?._id || analysis.patient))) {
    return res.status(403).json({ error: 'Not authorized for this report' });
  }

  const [twin, notes, totalAnalyses] = await Promise.all([
    TwinSnapshot.findOne({ patient: analysis.patient._id }).sort({ date: -1 }),
    ClinicalNote.find({ patient: analysis.patient._id, ...visibleNotes(req.user) }).populate('author', 'name').sort({ createdAt: -1 }),
    Analysis.countDocuments({ patient: analysis.patient._id })
  ]);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="neurotwin-report-${analysis._id}.pdf"`);

  generateReportPdf({
    patient: analysis.patient,
    session: analysis.session,
    analysis,
    twin,
    notes,
    totalAnalyses
  }, res);
}));

app.patch('/api/analyses/:id/review', authenticate, allow('doctor', 'admin'), ah(async (req, res) => {
  const analysis = await Analysis.findById(req.params.id);
  if (!analysis) return res.status(404).json({ error: 'Analysis not found' });
  if (!(await canAccess(req, analysis.patient))) return res.status(403).json({ error: 'Not authorized for this patient' });

  const reviewState = req.body.status === 'reviewed' ? 'reviewed' : 'pending';
  analysis.clinicianReview = reviewState;
  await analysis.save();
  await audit(req, 'analysis.reviewed', analysis._id, { status: reviewState });
  res.json(analysis);
}));

app.get('/api/admin/audit', authenticate, allow('admin'), ah(async (_, res) => {
  res.json(await AuditEvent.find().populate('actor', 'name role').sort({ createdAt: -1 }).limit(100));
}));

app.get('/api/admin/users', authenticate, allow('admin'), ah(async (_, res) => {
  res.json(await User.find().select('-passwordHash').sort({ createdAt: -1 }));
}));

app.patch('/api/admin/users/:id/role', authenticate, allow('admin'), ah(async (req, res) => {
  if (!User.schema.path('role').enumValues.includes(req.body.role)) return res.status(400).json({ error: 'Invalid user role' });
  const u = await User.findById(req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found' });
  u.role = req.body.role;
  await u.save();
  await audit(req, 'admin.user_role_changed', u._id, { role: u.role });
  res.json(u);
}));

app.patch('/api/admin/users/:id/status', authenticate, allow('admin'), ah(async (req, res) => {
  const u = await User.findById(req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found' });
  u.active = Boolean(req.body.active);
  await u.save();
  await audit(req, 'admin.user_status_changed', u._id, { active: u.active });
  res.json(u);
}));

app.post('/api/eeg/simulate', authenticate, allow('doctor', 'admin'), ah(async (req, res) => {
  const patientId = req.body.patientId;
  if (!patientId) return res.status(400).json({ error: 'Patient ID is required' });
  if (!(await canAccess(req, patientId))) return res.status(403).json({ error: 'Not authorized for this patient' });

  const mode = req.body.mode;
  if (!['normal', 'seizure'].includes(mode)) return res.status(400).json({ error: "Mode must be 'normal' or 'seizure'" });

  let ml;
  try {
    ml = await fetch(`${ML_URL()}/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
      signal: AbortSignal.timeout(120000)
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') throw error;
    return res.status(503).json({ error: 'ML service unavailable. Start it to run a simulation; no result was saved.' });
  }
  const result = await ml.json();
  if (!ml.ok) return res.status(ml.status).json({ error: result.detail?.message || 'ML inference failed' });

  const sourceName = `Synthetic EEG (${mode === 'seizure' ? 'seizure pattern' : 'normal background'})`;
  const saved = await storeResult({
    patientId,
    userId: req.user.id,
    sourceName,
    synthetic: true,
    result,
    label: `Synthetic demo: ${result.summary.confirmed_seizure_windows > 0 ? 'model flagged a seizure-like interval' : 'no sustained seizure-like interval flagged'}`,
    pipeline: 'Synthetic signal, 0.5–40 Hz bandpass, 128 Hz resample, z-score'
  });
  await audit(req, 'eeg.simulated', saved.session._id, { mode });
  res.status(201).json(saved);
}));

app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) return res.status(400).json({ error: error.message });
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return res.status(504).json({ error: 'ML service timed out' });
  if (error?.name === 'CastError') return res.status(400).json({ error: 'Invalid resource identifier' });
  if (error?.name === 'ValidationError') return res.status(400).json({ error: 'Submitted data is invalid' });
  if (error?.code === 11000) return res.status(409).json({ error: 'A record with this unique value already exists' });
  console.error(error);
  res.status(500).json({ error: 'Internal server error' });
});

export default app;
