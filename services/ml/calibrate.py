"""Confidence calibration: make "80%" mean that about 80 of 100 such windows are seizures.

Fits Platt scaling (a two-number correction) on recordings with known seizure times and
writes it to the model's metadata.json. Use recordings of patients that are neither in the
training nor in the test split. The published test results do not change, because the order
of the scores and the marked events stay the same.

    python calibrate.py --data-dir data/chbmit/chb01 --check-dir data/real-eeg

chb01 is the validation patient. The same person is chb21, which is in the training split, so the
fit alone would look too good. --check-dir measures it on recordings of the two test patients.
"""
import argparse
import json
from pathlib import Path

import numpy as np

HIGH = 0.9  # calibrated chance from which the app shows the counted result below instead of a percentage
# The example files of the test patients chb02 and chb07, with their seizures in seconds.
CHECK_FILES = {
    "1-clear-seizure-16min.edf": [(130, 212)],
    "2-other-patient-seizure-1hour.edf": [(3285, 3381)],
    "3-normal-no-seizure-1hour.edf": [],
    "4-seizure-with-false-alarms-1hour.edf": [(2972, 3053)],
    "5-short-seizure-missed-1hour.edf": [(3369, 3378)],
}


def logit(scores):
    clipped = np.clip(np.asarray(scores, dtype=float), 1e-6, 1 - 1e-6)
    return np.log(clipped / (1 - clipped))


def fit_platt(scores, labels):
    """Slope and offset for the log-odds, fitted by maximum likelihood."""
    from sklearn.linear_model import LogisticRegression

    fitted = LogisticRegression(C=1e6).fit(logit(scores)[:, None], labels)
    return {"slope": float(fitted.coef_[0, 0]), "offset": float(fitted.intercept_[0])}


def apply_platt(scores, calibration):
    return 1 / (1 + np.exp(-(calibration["slope"] * logit(scores) + calibration["offset"])))


def expected_calibration_error(scores, labels, bins=10):
    """Average gap between the stated confidence and what really happened."""
    scores, labels = np.asarray(scores), np.asarray(labels)
    place = np.minimum((scores * bins).astype(int), bins - 1)
    return float(sum((place == b).mean() * abs(scores[place == b].mean() - labels[place == b].mean())
                     for b in range(bins) if (place == b).any()))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data-dir", required=True, help="One subject's folder with EDF files and its summary.")
    parser.add_argument("--check-dir", help="Folder with the example files of the test patients.")
    parser.add_argument("--artifact-dir", default="artifacts")
    args = parser.parse_args()

    from tensorflow import keras
    from prepare_chbmit import process_subject, normalise, select_channels
    from preprocessing import load_edf, preprocess, windows

    folder = Path(args.artifact_dir)
    metadata = json.loads((folder / "metadata.json").read_text(encoding="utf-8"))
    evaluation = json.loads((folder / "evaluation.json").read_text(encoding="utf-8"))
    subject = Path(args.data_dir).name
    if subject in evaluation["subjects"]["train"] + evaluation["subjects"]["test"]:
        parser.error(f"{subject} is in the training or test split. Calibrate on another patient.")

    X, y, skipped = process_subject(Path(args.data_dir), tuple(normalise(c) for c in metadata["channels"]),
                                    metadata["window_seconds"], metadata["window_seconds"], mode="all")
    if X is None or len(np.unique(y)) < 2:
        parser.error("Both seizure and normal windows are needed.")
    model = keras.models.load_model(folder / "model.keras")
    scores = model.predict(X, batch_size=32, verbose=0)[:, 1]
    fitted = fit_platt(scores, y)
    metadata["calibration"] = {
        "method": "platt", **fitted, "subject": subject, "windows": int(len(y)), "seizure_windows": int(y.sum()),
        "error_before": round(expected_calibration_error(scores, y), 5),
        "error_after": round(expected_calibration_error(apply_platt(scores, fitted), y), 5),
    }
    if args.check_dir:
        expected, seconds = tuple(normalise(c) for c in metadata["channels"]), metadata["window_seconds"]
        parts = []
        for name, events in CHECK_FILES.items():
            cleaned, data = preprocess(select_channels(load_edf(Path(args.check_dir) / name), expected),
                                       resample_hz=metadata["sampling_rate"])
            X, y, _ = windows(data, cleaned.info["sfreq"], events, seconds, seconds)
            parts.append((model.predict(X, batch_size=32, verbose=0)[:, 1], y))
        raw, y = (np.concatenate(column) for column in zip(*parts))
        chance = apply_platt(raw, fitted)
        metadata["calibration"]["check"] = {
            "subjects": ["chb02", "chb07"], "windows": int(len(y)), "seizure_windows": int(y.sum()),
            "error_before": round(expected_calibration_error(raw, y), 5),
            "error_after": round(expected_calibration_error(chance, y), 5),
            "high_from": HIGH, "high_windows": int((chance >= HIGH).sum()), "high_seizures": int(y[chance >= HIGH].sum()),
        }
    (folder / "metadata.json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    print(json.dumps(metadata["calibration"], indent=2), f"\nSkipped files: {skipped}")


if __name__ == "__main__":
    main()
