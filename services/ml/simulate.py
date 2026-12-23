"""Synthetic multichannel EEG for demonstrations.

Only the *signal* is synthetic. It goes through the same preprocessing and model
as an uploaded EDF, so the scores are whatever the model really returns. These
recordings are not patient data and say nothing about model accuracy.
"""
import mne
import numpy as np

SIMULATION_MODES = ("normal", "seizure")
SAMPLING_RATE = 256.0  # CHB-MIT native rate, so the resampling step is exercised too
DURATION_SECONDS = 120
SEIZURE_START, SEIZURE_END = 5, 45  # starts early so the 15 s waveform preview shows it


def _background_noise(rng, channels, samples):
    """Noise with the ~1/f^2 power spectrum of scalp EEG, unit variance per channel."""
    spectrum = rng.normal(size=(channels, samples // 2 + 1)) + 1j * rng.normal(size=(channels, samples // 2 + 1))
    frequencies = np.fft.rfftfreq(samples, 1 / SAMPLING_RATE)
    spectrum /= np.maximum(frequencies, 1.0)
    noise = np.fft.irfft(spectrum, n=samples, axis=1)
    return noise / noise.std(axis=1, keepdims=True)


def synthetic_raw(channel_names, mode, seed=None):
    """Return an MNE Raw of background EEG, plus a rhythmic discharge in 'seizure' mode."""
    if mode not in SIMULATION_MODES:
        raise ValueError(f"mode must be one of {SIMULATION_MODES}")
    rng = np.random.default_rng(seed)
    samples = int(SAMPLING_RATE * DURATION_SECONDS)
    channels = len(channel_names)
    t = np.arange(samples) / SAMPLING_RATE

    # Background (microvolts): broadband activity whose amplitude drifts, a ~10 Hz alpha rhythm that
    # waxes and wanes over posterior leads, and eye blinks over frontal-polar leads.
    drift = 1 + 0.35 * np.sin(2 * np.pi * rng.uniform(0.02, 0.06) * t + rng.uniform(0, 2 * np.pi, (channels, 1)))
    data = 20 * drift * _background_noise(rng, channels, samples)

    posterior = np.array([10.0 if "O" in name else 5.0 if "P" in name.replace("FP", "") else 1.5 for name in channel_names])
    alpha_envelope = np.clip(np.sin(2 * np.pi * 0.08 * t + rng.uniform(0, 2 * np.pi)), 0, None)
    alpha = np.sin(2 * np.pi * rng.uniform(9, 11) * t + rng.uniform(0, 2 * np.pi, (channels, 1)))
    data += posterior[:, None] * alpha_envelope * alpha

    frontal = np.array([1.0 if "FP" in name else 0.0 for name in channel_names])
    for blink in np.cumsum(rng.uniform(2, 8, DURATION_SECONDS)):
        if blink < DURATION_SECONDS:
            data += 110 * frontal[:, None] * np.exp(-0.5 * ((t - blink) / 0.09) ** 2)

    if mode == "seizure":
        # Generalised spike-and-wave slowing from ~7 Hz to ~3 Hz with muscle activity, ramping in and out.
        progress = np.clip((t - SEIZURE_START) / (SEIZURE_END - SEIZURE_START), 0, 1)
        phase = 2 * np.pi * np.cumsum(7 - 4 * progress) / SAMPLING_RATE
        ramp = np.clip((t - SEIZURE_START) / 5, 0, 1) * np.clip((SEIZURE_END - t) / 3, 0, 1)
        lag = rng.uniform(0, 0.4, (channels, 1))
        gain = rng.uniform(0.7, 1.3, (channels, 1))
        spike = np.exp(8 * (np.cos(phase - lag) - 1))
        wave = np.sin(phase - lag - 1.0)
        data += ramp * gain * (180 * spike + 90 * wave) + ramp * 35 * rng.normal(size=data.shape)

    info = mne.create_info(list(channel_names), SAMPLING_RATE, ch_types="eeg")
    return mne.io.RawArray(data * 1e-6, info, verbose=False)
