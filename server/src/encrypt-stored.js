// Runs at every start: checks the key against the database, then encrypts text saved before there was a key.
import { Patient, ClinicalNote } from './models.js';
import { HMSAppointment, HMSEncounter, HMSAdmission, HMSLabOrder } from './hms-models.js';
import { decrypt, encryptExisting } from './crypto.js';

const SECRET = [
  [Patient, ['fullName', 'dob', 'conditions', 'diagnosis', 'medications', 'treatmentPlan', 'reason', 'medicineName', 'dosage', 'frequency', 'instructions']],
  [ClinicalNote, ['body']],
  [HMSAppointment, ['reason']],
  [HMSEncounter, ['chiefComplaint', 'examination', 'diagnosis', 'plan']],
  [HMSAdmission, ['admissionReason', 'dischargeSummary']],
  [HMSLabOrder, ['result']]
];

export async function encryptStored() {
  const sample = await Patient.collection.findOne({ fullName: /^enc:/ });
  try { if (sample) decrypt(sample.fullName); } catch {
    throw new Error('DATA_ENCRYPTION_KEY in server/.env is missing or is not the key this database was encrypted with. Put the old key back.');
  }
  let changed = 0;
  for (const [model, fields] of SECRET) changed += await encryptExisting(model, fields);
  if (changed) console.log(`Encrypted ${changed} stored fields.`);
}
