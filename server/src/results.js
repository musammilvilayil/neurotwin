// Saves one scored recording: the session, the analysis and the Digital Twin entry.
import { EEGSession, Analysis, TwinSnapshot } from './models.js';

export const ML_URL = () => process.env.ML_SERVICE_URL || 'http://localhost:8001';

export async function storeResult({ patientId, userId, sourceName, result, pipeline, label, synthetic = false, live = false }) {
  const eventFound = result.summary.confirmed_seizure_windows > 0;
  const session = await EEGSession.create({
    patient: patientId,
    uploadedBy: userId,
    sourceName,
    synthetic,
    live,
    status: 'processed',
    samplingRate: result.sampling_rate,
    channels: result.channels.length,
    preprocessing: { pipeline, state: 'complete' }
  });
  const analysis = await Analysis.create({
    patient: patientId,
    session: session._id,
    label,
    confidence: result.summary.max_score,
    probabilities: { maxSeizureScore: result.summary.max_score, threshold: result.summary.threshold },
    timeline: result.timeline,
    waveform: result.waveform,
    multichannel_waveform: result.multichannel_waveform,
    preview_seconds: result.preview_seconds,
    frequency_bands: result.frequency_bands,
    window_explanation: result.window_explanation,
    second_opinion: result.second_opinion,
    calibrated_max_score: result.calibrated_max_score,
    extra_cleaning: result.extra_cleaning,
    explanation: [result.notice],
    modelVersion: result.model_version || 'artifact-backed',
    modelState: result.model_state
  });
  await TwinSnapshot.create({
    patient: patientId,
    sourceAnalysis: analysis._id,
    trend: eventFound ? 'monitor' : 'stable',
    state: {
      lastUpload: sourceName,
      ...(synthetic && { synthetic: true }),
      modelState: 'Trained research model',
      maxSeizureScore: result.summary.max_score,
      clinicalAction: synthetic ? 'Synthetic demo recording; no clinical action.' : 'Clinician review required; not a diagnosis.'
    }
  });
  return { session, analysis, notice: result.notice };
}
