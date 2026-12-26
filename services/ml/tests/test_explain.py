import asyncio
import io
import unittest

import numpy as np
from fastapi import HTTPException, UploadFile
from tensorflow import keras

import api
from calibrate import apply_platt, expected_calibration_error, fit_platt
from explain import BANDS, band_powers, band_summary, channel_shap, grad_cam
from model import build_multiscale_dilated_cnn

RATE = 128


class BandTests(unittest.TestCase):
    def test_a_sine_lands_in_its_own_band(self):
        t = np.arange(1280) / RATE
        for index, hz in enumerate((2, 6, 10, 20, 35)):
            shares = band_powers(np.sin(2 * np.pi * hz * t)[None, :, None], RATE)
            self.assertEqual(int(shares[0].argmax()), index)
            self.assertGreater(shares[0, index], 0.9)
            self.assertAlmostEqual(shares[0].sum(), 1, places=5)
        self.assertEqual(band_summary(shares)["windows"], 1)
        self.assertEqual(list(BANDS), ["delta", "theta", "alpha", "beta", "gamma"])


class ExplanationTests(unittest.TestCase):
    def test_shapley_values_find_the_channels_that_matter_and_add_up(self):
        window = np.ones((20, 5), dtype="float32")
        # Channel 1 adds 0.5. Channels 2 and 3 add 0.2 only together, so they share it.
        predict = lambda b: 0.1 + 0.5 * b[:, 0, 1] + 0.2 * b[:, 0, 2] * b[:, 0, 3]
        values, base, score = channel_shap(predict, window, permutations=400)
        self.assertAlmostEqual(base, 0.1, places=5)
        self.assertAlmostEqual(values.sum(), score - base, places=5)
        np.testing.assert_allclose(values, [0, 0.5, 0.1, 0.1, 0], atol=0.02)

    def test_grad_cam_points_to_the_burst(self):
        inputs = keras.Input((1280, 1))
        x = keras.layers.Conv1D(1, 1, use_bias=False, kernel_initializer="ones")(inputs)
        x = keras.layers.GlobalMaxPooling1D()(x)
        out = keras.layers.Dense(2, activation="softmax", kernel_initializer=keras.initializers.Constant([[-1.0, 1.0]]))(x)
        window = np.zeros((1280, 1), dtype="float32")
        window[600:640] = 3
        cam = grad_cam(keras.Model(inputs, out), window)
        self.assertEqual(cam.max(), 1)
        self.assertTrue(600 <= int(cam.argmax()) < 640)
        self.assertEqual(cam[:600].max(), 0)

    def test_grad_cam_runs_on_the_real_architecture(self):
        cam = grad_cam(build_multiscale_dilated_cnn(), np.random.default_rng(0).normal(size=(1280, 18)).astype("float32"))
        self.assertEqual(cam.shape, (80,))
        self.assertTrue(((cam >= 0) & (cam <= 1)).all())


class CalibrationTests(unittest.TestCase):
    def test_platt_scaling_repairs_overconfident_scores(self):
        rng = np.random.default_rng(1)
        true = rng.uniform(0.02, 0.98, 6000)
        labels = (rng.uniform(size=6000) < true).astype(int)
        overconfident = apply_platt(true, {"slope": 3, "offset": 1})
        fitted = fit_platt(overconfident, labels)
        repaired = apply_platt(overconfident, fitted)
        self.assertLess(expected_calibration_error(repaired, labels), expected_calibration_error(overconfident, labels) / 3)
        self.assertTrue((np.argsort(repaired) == np.argsort(overconfident)).all())


@unittest.skipUnless(api.artifacts()[0], "the trained model is not installed")
class ServiceTests(unittest.TestCase):
    def test_simulation_brings_every_new_part(self):
        body = api.simulate(api.SimulationRequest(mode="seizure"))
        explained = body["window_explanation"]
        self.assertAlmostEqual(sum(c["shap"] for c in explained["channels"]), explained["score"] - explained["base_score"], places=3)
        self.assertAlmostEqual(explained["score"], body["summary"]["max_score"], places=3)
        self.assertEqual(len(body["frequency_bands"]["windows"]), len(body["timeline"]))
        self.assertEqual(len(body["second_opinion"]["scores"]), len(body["timeline"]))
        self.assertIsNone(body["calibrated_max_score"])

    def test_live_window(self):
        samples = np.random.default_rng(0).normal(scale=20, size=(256 * 20, 18)).astype("<f4")
        send = lambda data: asyncio.run(api.infer_live(UploadFile(io.BytesIO(data)), 256))
        body = send(samples.tobytes())
        self.assertTrue(0 <= body["score"] <= 1)
        self.assertEqual((len(body["waveform"]), len(body["waveform"][0])), (18, 80))
        broken = samples.copy()
        broken[5, 5] = np.nan
        for data in (samples[:256].tobytes(), samples.tobytes()[:-1], broken.tobytes()):
            with self.assertRaises(HTTPException) as raised:
                send(data)
            self.assertEqual(raised.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()
