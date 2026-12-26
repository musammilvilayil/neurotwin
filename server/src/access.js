import { User, Patient, AuditEvent } from './models.js';

export const audit = async (req, action, target, meta = {}) => AuditEvent.create({ actor: req.user?.id, action, target, meta });

export const canAccess = async (req, id) => {
  const p = await Patient.findById(id);
  if (!p) return false;
  if (req.user.role === 'admin') return true;
  if (req.user.role === 'doctor') return String(p.assignedDoctor) === String(req.user.id);
  const u = await User.findById(req.user.id);
  if (req.user.role === 'patient') return String(u?.linkedPatient) === String(p._id);
  if (req.user.role === 'caregiver') return (p.caregiverUsers || []).some((x) => String(x) === String(req.user.id));
  return false;
};
