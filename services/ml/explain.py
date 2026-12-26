"""Why did the model score a window the way it did, and which frequencies does it hold?

Everything here is computed from the installed model and the uploaded signal.
An explanation says what the model reacted to. It is not evidence of a seizure.
"""
import numpy as np
from scipy.signal import welch

# The recording is filtered to 0.5-40 Hz, so gamma can only be seen up to 40 Hz.
BANDS = {"delta": (0.5, 4), "theta": (4, 8), "alpha": (8, 13), "beta": (13, 30), "gamma": (30, 40)}


def band_powers(X, sample_rate):
    """Share of the power in each band, as (windows, bands). Averaged over the channels."""
    freqs, power = welch(X, fs=sample_rate, nperseg=min(int(sample_rate * 4), X.shape[1]), axis=1)
    bands = np.stack([power[:, (freqs >= low) & (freqs < high)].sum(axis=1) for low, high in BANDS.values()], axis=-1)
    return (bands / (bands.sum(axis=-1, keepdims=True) + 1e-12)).mean(axis=1)


def band_summary(shares):
    """Mean and spread of each band over the given windows. The server builds a patient's baseline from these."""
    return {
        "windows": int(len(shares)),
        **{name: {"mean": round(float(shares[:, i].mean()), 5), "sd": round(float(shares[:, i].std()), 5)}
           for i, name in enumerate(BANDS)},
    }


def grad_cam(model, window):
    """Grad-CAM over time for the seizure score, from the last convolution. Values run from 0 to 1."""
    import tensorflow as tf
    from tensorflow import keras

    last = [layer for layer in model.layers if isinstance(layer, keras.layers.Conv1D)][-1]
    inner = keras.Model(model.inputs, [last.output, model.outputs[0]])
    with tf.GradientTape() as tape:
        features, probabilities = inner(window[None], training=False)
        # The log-odds keep a usable gradient when the score is close to 1.
        score = tf.math.log(probabilities[:, 1] + 1e-9) - tf.math.log(probabilities[:, 0] + 1e-9)
    weights = tf.reduce_mean(tape.gradient(score, features), axis=1, keepdims=True)
    cam = tf.nn.relu(tf.reduce_sum(weights * features, axis=-1))[0].numpy()
    return cam / cam.max() if cam.max() > 0 else cam


def channel_shap(predict, window, permutations=12, seed=0):
    """Shapley value of each channel for one window, by permutation sampling (the SHAP sampling method).

    A channel that is "absent" is flat, which is its average after normalisation. The values
    add up exactly to score - base, where base is the score with every channel flat.
    """
    channels = window.shape[1]
    rng = np.random.default_rng(seed)
    orders = [rng.permutation(channels) for _ in range(permutations)]
    batch = np.zeros((permutations * (channels + 1), *window.shape), dtype="float32")
    for p, order in enumerate(orders):
        for step in range(1, channels + 1):
            present = order[:step]
            batch[p * (channels + 1) + step][:, present] = window[:, present]
    scores = np.asarray(predict(batch)).reshape(permutations, channels + 1)
    values = np.zeros(channels)
    for order, row in zip(orders, scores):
        values[order] += np.diff(row)
    return values / permutations, float(scores[:, 0].mean()), float(scores[:, -1].mean())


def explain_window(model, window, start, channel_names, sample_rate, shares):
    """The explanation the app shows for one 10-second window."""
    values, base, score = channel_shap(lambda batch: model.predict(batch, batch_size=32, verbose=0)[:, 1], window)
    step = max(1, int(sample_rate // 32))
    return {
        "start_seconds": round(float(start), 2),
        "score": round(score, 5),
        "base_score": round(base, 5),
        "channels": [{"name": name, "shap": round(float(value), 5)} for name, value in zip(channel_names, values)],
        "grad_cam": [round(float(v), 4) for v in grad_cam(model, window)],
        "bands": {name: round(float(shares[i]), 5) for i, name in enumerate(BANDS)},
        "waveform": np.round(window[::step].T, 3).tolist(),
    }
