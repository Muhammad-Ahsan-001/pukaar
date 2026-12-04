# Pukaar Dataset Validation Report

Validation executed with `node validate.mjs` (`MANIFEST.json` parsed: `true`, zero failures, exit code `0`).

## `medicine_catalogue_pk.json`

Required fields checked: `brand`, `generic`, `strength`, `form`, `therapeutic_class`, `rx_required`, `typical_price_pkr` (`min`, `max`), `same_salt_alternatives`, `urdu_name`.

| Check | Result |
| --- | --- |
| JSON parse | Pass |
| Entry count (vs. `MANIFEST.json`) | 81 / 81 (match) |
| Missing required fields | 0 |
| Duplicate `brand` (exact / case-insensitive) | 0 / 0 |
| Invalid prices (`min > max` or non-numeric) | 0 |

## `hamdard_test_utterances.json`

Required fields checked: `text`, `language`, `expected_category`, `expected_urgency`, `expected_slots`, `notes`.

| Check | Result |
| --- | --- |
| JSON parse | Pass |
| Entry count (vs. `MANIFEST.json`) | 70 / 70 (match) |
| Missing required fields | 0 |
| Duplicate `text` (exact / case-insensitive) | 0 / 0 |

## `islamabad_rawalpindi_places.json`

Required fields checked: `name`, `aliases`, `type`, `approx_lat`, `approx_lon`, `note`.  
Bounding box checked: `approx_lat` in `33.4–33.9`, `approx_lon` in `72.8–73.3`.

| Check | Result |
| --- | --- |
| JSON parse | Pass |
| Entry count (vs. `MANIFEST.json`) | 80 / 80 (match) |
| Missing required fields | 0 |
| Duplicate `name` (exact / case-insensitive) | 0 / 0 |
| Out-of-bounds coordinates | 0 |
