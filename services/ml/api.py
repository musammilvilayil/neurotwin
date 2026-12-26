"""Research EEG inference service; outputs are never clinical diagnoses."""
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

import mne
import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from pydantic import BaseModel
from tensorflow import keras

from calibrate import apply_platt
from explain import BANDS, band_powers, band_summary, explain_window
from preprocessing import load_edf, preprocess, remove_mains_and_blinks, windows
from simulate import synthetic_raw

app = FastAPI(title="NeuroTwin ML Service", version="1.2.1")
ARTIFACT_DIR = Path(os.getenv("MODEL_ARTIFACT_DIR", "artifacts"))
# The earlier CNN-LSTM. It scores the same windows as a second opinion and never decides an event.
LSTM_DIR = Path(os.getenv("LSTM_ARTIFACT_DIR", "artifacts-baseline-backup"))
MAX_EDF_BYTES = 100 * 1024 * 1024
UPLOAD_CHUNK_BYTES = 1024 * 1024
_MODELS = {}


def artifacts(folder: Path = ARTIFACT_DIR):
    model_path = folder / "model.keras"
    metadata_path = folder / "metadata.json"
    if not model_path.is_file() or not metadata_path.is_file():
        return None, None
    try:
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None, None
    if not isinstance(metadata, dict) or metadata.get("model_state") != "research_trained":
        return None, metadata if isinstance(metadata, dict) else None
    return model_path, metadata


def get_model(model_path: Path):
    try:
        key = (str(model_path.resolve()), model_path.stat().st_mtime_ns)
        if key not in _MODELS:
            _MODELS[key] = keras.models.load_model(model_path)
        return _MODELS[key]
    except (OSError, ValueError, TypeError) as exc:
        raise HTTPException(503, "The installed research model could not be loaded.") from exc


def normalise_channel(name: str) -> str:
    value = name.upper().strip().replace("EEG ", "")
    value = value.replace("-REF", "").replace("-LE", "").replace("--", "-")
    aliases = {"T3": "T7", "T4": "T8", "T5": "P7", "T6": "P8"}
    return "-".join(aliases.get(part, part) for part in value.split("-"))


def select_model_channels(raw, required_channels):
    required = {normalise_channel(name) for name in required_channels}
    index = {}
    for name in raw.ch_names:
        normalized = normalise_channel(name)
        index.setdefault(normalized, name)
        for required_name in required:
            suffix = f"{required_name}-"
            if normalized.startswith(suffix) and normalized[len(suffix):].isdigit():
                index.setdefault(required_name, name)
    missing = [name for name in required_channels if normalise_channel(name) not in index]
    if missing:
        raise HTTPException(
            status_code=422,
            detail={
                "error": "channel_mismatch",
                "message": "The uploaded EDF is missing channels required by this research model.",
                "missing_channels": missing,
                "required_channels": required_channels,
            },
        )
    names = [index[normalise_channel(name)] for name in required_channels]
    return raw.copy().pick_channels(names, ordered=True)


async def save_upload(file: UploadFile, destination: Path):
    """Stream an upload to a temporary file and enforce a hard size limit."""
    total = 0
    with destination.open("wb") as output:
        while True:
            chunk = await file.read(UPLOAD_CHUNK_BYTES)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_EDF_BYTES:
                raise HTTPException(413, "EDF file exceeds the 100 MB upload limit.")
            output.write(chunk)
    if total == 0:
        raise HTTPException(400, "The uploaded EDF file is empty.")


def validate_edf_name(file: UploadFile):
    if not file.filename or not file.filename.lower().endswith(".edf"):
        raise HTTPException(400, "Only EDF files are accepted.")


def temporal_consecutive_confirmation(scores: np.ndarray, threshold: float, min_consecutive: int = 2) -> np.ndarray:
    """Filter isolated single-window transients by requiring min_consecutive
    consecutive windows >= threshold.

    This drastically suppresses high-frequency EMG muscle artifacts and
    electrode movement spikes while preserving sustained multi-window seizures.
    """
    above = (scores >= threshold).astype(int)
    confirmed = np.zeros_like(above)
    count = 0
    for i, b in enumerate(above):
        if b == 1:
            count += 1
            if count >= min_consecutive:
                confirmed[i - count + 1 : i + 1] = 1
        else:
            count = 0
    return confirmed


def second_model_card():
    """Name and saved test results of the CNN-LSTM, or None when it is not installed."""
    path, metadata = artifacts(LSTM_DIR)
    if not path:
        return None
    try:
        saved = json.loads((LSTM_DIR / "evaluation.json").read_text(encoding="utf-8"))
        test, trained_on = saved["test"], len(saved["subjects"]["train"])
        results = {"recall": test["recall"], "precision": test["precision"], "training_patients": trained_on}
    except (OSError, ValueError, KeyError):
        results = {}
    return {"name": "CNN-LSTM", "model_version": metadata.get("model_version"), "threshold": metadata.get("threshold"), **results}


def second_opinion(X, metadata):
    """Score the windows with the CNN-LSTM. A problem here never stops the main result."""
    path, second = artifacts(LSTM_DIR)
    if not path or second.get("channels") != metadata.get("channels") or second.get("window_samples") != X.shape[1]:
        return None
    scores = get_model(path).predict(X, batch_size=32, verbose=0)[:, 1]
    marked = temporal_consecutive_confirmation(scores, second["threshold"], int(metadata.get("min_consecutive_windows", 2)))
    return {**second_model_card(), "scores": [round(float(v), 5) for v in scores],
            "confirmed": [bool(v) for v in marked], "max_score": round(float(scores.max()), 5)}


@app.get("/health")
def health():
    model_path, metadata = artifacts()
    return {
        "status": "ok",
        "service": "neurotwin-ml",
        "model_state": "ready" if model_path else "not_ready",
        "model_metadata": metadata,
        "second_model": second_model_card(),
        "clinical_boundary": "Research only. Not for diagnosis, treatment, or ruling out seizures.",
    }


@app.post("/inspect-eeg")
async def inspect_eeg(file: UploadFile = File(...)):
    """Inspect EDF metadata and preprocessing readiness without making predictions."""
    validate_edf_name(file)
    with TemporaryDirectory(prefix="neurotwin-edf-") as directory:
        temp_path = Path(directory) / "upload.edf"
        await save_upload(file, temp_path)
        try:
            raw = load_edf(temp_path)
            cleaned, data = preprocess(raw)
        except HTTPException:
            raise
        except (ValueError, RuntimeError, OSError) as exc:
            raise HTTPException(422, f"Unable to parse/preprocess EDF: {exc}") from exc

    model_path, metadata = artifacts()
    return {
        "state": "preprocessed_no_inference",
        "samples": int(data.shape[0]),
        "channels": int(data.shape[1]),
        "channel_names": cleaned.ch_names,
        "sampling_rate": float(cleaned.info["sfreq"]),
        "model_state": "ready" if model_path else "not_ready",
        "model_metadata": metadata,
        "notice": "Preprocessing metadata only; this is not a clinical finding.",
    }


def require_model():
    model_path, metadata = artifacts()
    if not model_path:
        raise HTTPException(
            status_code=503,
            detail={
                "error": "model_not_ready",
                "message": "No trained research artifact is installed. Prepare data, train, and evaluate the model first.",
            },
        )
    return model_path, metadata


def run_inference(raw_source, model_path: Path, metadata: dict, extra_cleaning: bool = False):
    """Preprocess a recording and score it with the installed model.

    raw_source takes the model's channel names and returns an MNE Raw. Uploads and
    synthetic recordings both come through here, so they are scored identically.
    """
    required_channels = metadata.get("channels")
    if (
        not isinstance(required_channels, list)
        or not required_channels
        or not all(isinstance(name, str) and name.strip() for name in required_channels)
        or len(set(normalise_channel(name) for name in required_channels)) != len(required_channels)
    ):
        raise HTTPException(503, "Model metadata has no valid, unique channel specification.")

    try:
        sample_rate = float(metadata.get("sampling_rate", 128))
        if not np.isfinite(sample_rate) or sample_rate <= 0:
            raise ValueError("Invalid sampling rate in model metadata.")
        raw_window_seconds = metadata.get("window_seconds")
        if raw_window_seconds is None:
            window_samples = metadata.get("window_samples")
            if window_samples is None:
                raise ValueError("Model metadata is missing window_seconds/window_samples.")
            raw_window_seconds = float(window_samples) / sample_rate
        window_seconds = float(raw_window_seconds)
        if not np.isfinite(window_seconds) or window_seconds <= 0:
            raise ValueError("Invalid window duration in model metadata.")
        threshold = float(metadata.get("threshold", 0.5))
        if not np.isfinite(threshold) or not 0 <= threshold <= 1:
            raise ValueError("Invalid classification threshold in model metadata.")
    except (TypeError, ValueError, ZeroDivisionError) as exc:
        raise HTTPException(503, f"Invalid model metadata: {exc}") from exc

    try:
        raw = raw_source(required_channels)
        selected = select_model_channels(raw, required_channels)
        cleaning = None
        if extra_cleaning:
            selected, cleaning = remove_mains_and_blinks(selected)
        cleaned, data = preprocess(selected, metadata.get("low_hz", 0.5), metadata.get("high_hz", 40.0), sample_rate)
        actual_sample_rate = float(cleaned.info["sfreq"])
        X, _, starts = windows(data, actual_sample_rate, [], window_seconds, window_seconds)
    except HTTPException:
        raise
    except (ValueError, RuntimeError, OSError, KeyError) as exc:
        raise HTTPException(422, f"Unable to prepare EDF for model input: {exc}") from exc

    if not len(X):
        raise HTTPException(422, "Recording is shorter than one model window.")

    model = get_model(model_path)
    input_shape = getattr(model, "input_shape", None)
    if isinstance(input_shape, tuple) and len(input_shape) == 3:
        expected_steps, expected_channels = input_shape[1], input_shape[2]
        if expected_steps is not None and int(expected_steps) != X.shape[1]:
            raise HTTPException(503, "EDF window dimensions do not match the installed model.")
        if expected_channels is not None and int(expected_channels) != X.shape[2]:
            raise HTTPException(503, "EDF channel dimensions do not match the installed model.")

    try:
        probabilities = np.asarray(model.predict(X, batch_size=32, verbose=0))
    except (ValueError, RuntimeError, OSError) as exc:
        raise HTTPException(503, "Research model inference failed for this EDF.") from exc
    if (
        probabilities.ndim != 2
        or probabilities.shape != (len(X), 2)
        or not np.isfinite(probabilities).all()
        or np.any(probabilities < 0)
        or np.any(probabilities > 1)
        or not np.allclose(probabilities.sum(axis=1), 1.0, atol=1e-3)
    ):
        raise HTTPException(503, "The installed model returned invalid class probabilities.")

    scores = probabilities[:, 1]
    step = max(1, int(actual_sample_rate // 8))
    min_consecutive = int(metadata.get("min_consecutive_windows", 2))
    confirmed = temporal_consecutive_confirmation(scores, threshold, min_consecutive=min_consecutive)
    raw_detected = int((scores >= threshold).sum())
    confirmed_detected = int(confirmed.sum())
    shares = band_powers(X, actual_sample_rate)
    background = shares[confirmed == 0]
    calibration = metadata.get("calibration")
    # Explain the strongest window of a marked event, or the strongest window when nothing is marked.
    peak = int(np.argmax(np.where(confirmed == 1, scores, -1))) if confirmed_detected else int(np.argmax(scores))

    return {
        "model_state": "trained_research_model",
        "model_version": metadata.get("model_version", "unknown"),
        "dataset_name": metadata.get("dataset_name", "unknown"),
        "task_name": metadata.get("task_name", "seizure_window_classification"),
        "sampling_rate": actual_sample_rate,
        "channels": cleaned.ch_names,
        "waveform": data[: min(len(data), int(actual_sample_rate * 30)):step].mean(axis=1).tolist(),
        "multichannel_waveform": data[: min(len(data), int(actual_sample_rate * 15)):step].T.tolist(),
        "timeline": [
            {
                "start_seconds": round(float(start), 2),
                "score": round(float(score), 5),
                "confirmed_seizure": bool(conf),
            }
            for start, score, conf in zip(starts, scores, confirmed)
        ],
        "frequency_bands": {
            "limits_hz": {name: list(limits) for name, limits in BANDS.items()},
            "windows": [[round(float(v), 4) for v in row] for row in shares],
            "background": band_summary(background) if len(background) else None,
        },
        "window_explanation": explain_window(model, X[peak], starts[peak], required_channels, actual_sample_rate, shares[peak]),
        "second_opinion": second_opinion(X, metadata),
        "calibrated_max_score": round(float(apply_platt(scores.max(), calibration)), 5) if calibration and not cleaning else None,
        "extra_cleaning": cleaning,
        "summary": {
            "max_score": round(float(scores.max()), 5),
            "windows_at_or_above_research_threshold": raw_detected,
            "confirmed_seizure_windows": confirmed_detected,
            "temporal_confirmation": {
                "enabled": True,
                "min_consecutive_windows": min_consecutive,
                "window_duration_seconds": window_seconds,
            },
            "threshold": threshold,
            "window_count": int(len(scores)),
        },
        "research_only": True,
        "notice": "Experimental EEG window scores are not diagnoses. Do not use them for treatment or emergency decisions.",
    }


@app.post("/infer")
async def infer(file: UploadFile = File(...), extra_cleaning: bool = Form(False)):
    """Return per-window experimental scores only when trained artifacts exist."""
    validate_edf_name(file)
    model_path, metadata = require_model()
    with TemporaryDirectory(prefix="neurotwin-edf-") as directory:
        temp_path = Path(directory) / "upload.edf"
        await save_upload(file, temp_path)
        return run_inference(lambda _: load_edf(temp_path), model_path, metadata, extra_cleaning)


@app.post("/infer-live")
async def infer_live(file: UploadFile = File(...), sampling_rate: float = Form(...)):
    """Score the newest 10 seconds of a running recording.

    The body holds the last seconds as little-endian float32 microvolts, all channels of one
    moment after another, in the order of the model's channels. Older seconds are context for
    the filter and the normalisation. An uploaded file is normalised over the whole recording,
    so its scores can differ from the live ones.
    """
    model_path, metadata = require_model()
    channels, seconds = metadata["channels"], float(metadata["window_seconds"])
    body = await file.read(MAX_EDF_BYTES + 1)
    if not 100 <= sampling_rate <= 2000:
        raise HTTPException(422, "The sampling rate must be between 100 and 2000 Hz.")
    if len(body) > MAX_EDF_BYTES or len(body) % (4 * len(channels)):
        raise HTTPException(422, "The live samples do not fit the model's channels.")
    samples = np.frombuffer(body, dtype="<f4").reshape(-1, len(channels))
    if len(samples) < sampling_rate * seconds or not np.isfinite(samples).all():
        raise HTTPException(422, "At least 10 seconds of valid samples are needed.")
    raw = mne.io.RawArray(samples.T.astype(float) * 1e-6, mne.create_info(channels, sampling_rate, "eeg"), verbose=False)
    cleaned, data = preprocess(raw, metadata.get("low_hz", 0.5), metadata.get("high_hz", 40.0), float(metadata["sampling_rate"]))
    window = data[-int(metadata["window_samples"]):][None]
    score = float(get_model(model_path).predict(window, verbose=0)[0, 1])
    share = band_powers(window, float(cleaned.info["sfreq"]))[0]
    return {"score": round(score, 5), "threshold": metadata["threshold"], "model_version": metadata.get("model_version"),
            "bands": [round(float(v), 4) for v in share], "waveform": np.round(window[0, ::16].T, 3).tolist()}


class SimulationRequest(BaseModel):
    mode: Literal["normal", "seizure"]


@app.post("/simulate")
def simulate(request: SimulationRequest):
    """Score a synthetic recording with the installed model. The signal is synthetic; the scores are not."""
    model_path, metadata = require_model()
    result = run_inference(lambda channels: synthetic_raw(channels, request.mode), model_path, metadata)
    return {
        **result,
        "synthetic": True,
        "calibrated_max_score": None,  # a chance of seizure means nothing for a made-up signal
        "notice": "Synthetic EEG signal scored by the installed research model. Not patient data and not evidence of model accuracy.",
    }
