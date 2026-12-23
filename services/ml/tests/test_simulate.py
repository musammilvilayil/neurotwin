import json
import unittest
from pathlib import Path

from api import run_inference
from simulate import synthetic_raw

ARTIFACTS = Path(__file__).resolve().parent.parent / "artifacts"


class SimulationTests(unittest.TestCase):
    def infer(self, mode):
        metadata = json.loads((ARTIFACTS / "metadata.json").read_text(encoding="utf-8"))
        return run_inference(lambda channels: synthetic_raw(channels, mode, seed=0), ARTIFACTS / "model.keras", metadata)

    def test_installed_model_separates_synthetic_seizure_from_background(self):
        normal, seizure = self.infer("normal"), self.infer("seizure")

        self.assertEqual(len(seizure["timeline"]), 12)
        self.assertEqual(normal["summary"]["confirmed_seizure_windows"], 0)
        self.assertGreater(seizure["summary"]["confirmed_seizure_windows"], 0)

    def test_rejects_unknown_mode(self):
        with self.assertRaises(ValueError):
            synthetic_raw(["FP1-F7"], "other")


if __name__ == "__main__":
    unittest.main()
