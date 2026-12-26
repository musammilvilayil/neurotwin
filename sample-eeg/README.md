# Sample EEG recordings

Ten real recordings for trying NeuroTwin. Sign in as a doctor, select a patient, open **EEG Analysis** and upload one of the files.

"Real seizure" is the time given by the database. "Model marks" is what the installed model marked.

| File | Source | Real seizure | Model marks |
|---|---|---|---|
| 1-clear-seizure-16min.edf | chb02_16 | 2:10 to 3:32 | 2:20 to 3:40, found |
| 2-other-patient-seizure-1hour.edf | chb07_13 | 54:45 to 56:21 | 54:50 to 56:20, found |
| 3-normal-no-seizure-1hour.edf | chb02_01 | none | nothing, correct |
| 4-seizure-with-false-alarms-1hour.edf | chb02_16+ | 49:32 to 50:53 | 50:10 to 51:00, found late. Also 2 false alarms: 33:50 to 34:10 and 43:20 to 43:40 |
| 5-short-seizure-missed-1hour.edf | chb02_19 | 56:09 to 56:18 | nothing, missed |
| 6-other-patient-seizure-1hour.edf | chb07_12, 1:00:00 to 2:00:00 | 22:00 to 23:26 | 22:00 to 23:30, found. Also a false alarm: 24:50 to 26:30 |
| 7-other-patient-long-seizure-40min.edf | chb07_19, 3:20:00 to the end | 28:08 to 30:31 | 28:20 to 30:10, found |
| 8-other-patient-normal-78min.edf | chb07_07 | none | nothing, correct |
| 9-other-hospital-seizure-44min.edf | Siena PN00-1 | 19:03 to 20:13 | nothing, missed |
| 10-other-hospital-seizure-38min.edf | Siena PN00-2 | 20:20 to 21:14 | nothing, missed |

The model was not trained on any of these patients. Ten files are examples, not an accuracy measurement. The measured results are in `docs/MODEL_REPORT.md`.

## Sources and changes

- Files 1 to 8: [CHB-MIT Scalp EEG Database](https://doi.org/10.13026/C2K01R), Open Data Commons Attribution License v1.0. Files 6 and 7 are parts of longer recordings, because the app accepts at most 100 MB. The others are unchanged.
- Files 9 and 10: [Siena Scalp EEG Database](https://doi.org/10.13026/5d4a-j060), Creative Commons Attribution 4.0. The 18 channel pairs that the model needs were calculated from the original channels.
