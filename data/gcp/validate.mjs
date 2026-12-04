import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BOUNDS = {
  latMin: 33.4,
  latMax: 33.9,
  lonMin: 72.8,
  lonMax: 73.3,
};

function isMissingValue(val, type) {
  if (val === undefined || val === null) return true;
  if (type === 'string') return typeof val !== 'string' || val.trim() === '';
  if (type === 'boolean') return typeof val !== 'boolean';
  if (type === 'number') return typeof val !== 'number' || Number.isNaN(val);
  if (type === 'array') return !Array.isArray(val);
  if (type === 'object') return typeof val !== 'object' || Array.isArray(val);
  return false;
}

function findDuplicates(items, keyFn) {
  const seenExact = new Map();
  const seenNorm = new Map();
  const exactDupes = [];
  const normDupes = [];

  items.forEach((item, idx) => {
    const raw = keyFn(item);
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    const norm = trimmed.toLowerCase();

    if (seenExact.has(trimmed)) {
      exactDupes.push({ value: trimmed, indices: [seenExact.get(trimmed), idx] });
    } else {
      seenExact.set(trimmed, idx);
    }

    if (seenNorm.has(norm)) {
      const firstIdx = seenNorm.get(norm);
      const firstVal = keyFn(items[firstIdx]).trim();
      if (firstVal !== trimmed) {
        normDupes.push({ values: [firstVal, trimmed], indices: [firstIdx, idx] });
      }
    } else {
      seenNorm.set(norm, idx);
    }
  });

  return { exactDupes, normDupes };
}

function readJson(filename) {
  const filePath = path.join(__dirname, filename);
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function checkRequiredFields(items, schema, labelFn) {
  const missing = [];
  items.forEach((item, idx) => {
    const itemMissing = [];
    for (const [field, type] of Object.entries(schema)) {
      if (isMissingValue(item?.[field], type)) {
        itemMissing.push(field);
      }
    }
    if (itemMissing.length > 0) {
      missing.push({ index: idx, label: labelFn(item, idx), fields: itemMissing });
    }
  });
  return missing;
}

function validateMedicines(items) {
  const schema = {
    brand: 'string',
    generic: 'string',
    strength: 'string',
    form: 'string',
    therapeutic_class: 'string',
    rx_required: 'boolean',
    typical_price_pkr: 'object',
    same_salt_alternatives: 'array',
    urdu_name: 'string',
  };

  const missingFields = checkRequiredFields(items, schema, (m, i) => m?.brand ?? `#${i}`);

  const invalidPrices = [];
  items.forEach((m, idx) => {
    const price = m?.typical_price_pkr;
    if (!price || typeof price !== 'object') return;
    const min = price.min;
    const max = price.max;
    if (isMissingValue(min, 'number') || isMissingValue(max, 'number')) {
      invalidPrices.push({ index: idx, brand: m.brand, min, max, reason: 'missing or non-numeric min/max' });
    } else if (min > max) {
      invalidPrices.push({ index: idx, brand: m.brand, min, max, reason: 'min > max' });
    }
  });

  const duplicates = findDuplicates(items, (m) => m?.brand);

  return {
    file: 'medicine_catalogue_pk.json',
    parsed: true,
    count: items.length,
    missingFields,
    duplicates,
    invalidPrices,
  };
}

function validateUtterances(items) {
  const schema = {
    text: 'string',
    language: 'string',
    expected_category: 'string',
    expected_urgency: 'string',
    expected_slots: 'object',
    notes: 'string',
  };

  const missingFields = checkRequiredFields(items, schema, (u, i) => `#${i}`);
  const duplicates = findDuplicates(items, (u) => u?.text);

  return {
    file: 'hamdard_test_utterances.json',
    parsed: true,
    count: items.length,
    missingFields,
    duplicates,
  };
}

function validatePlaces(items) {
  const schema = {
    name: 'string',
    aliases: 'array',
    type: 'string',
    approx_lat: 'number',
    approx_lon: 'number',
    note: 'string',
  };

  const missingFields = checkRequiredFields(items, schema, (p, i) => p?.name ?? `#${i}`);
  const duplicates = findDuplicates(items, (p) => p?.name);

  const outOfBounds = [];
  items.forEach((p, idx) => {
    const lat = p?.approx_lat;
    const lon = p?.approx_lon;
    if (isMissingValue(lat, 'number') || isMissingValue(lon, 'number')) return;
    if (lat < BOUNDS.latMin || lat > BOUNDS.latMax || lon < BOUNDS.lonMin || lon > BOUNDS.lonMax) {
      outOfBounds.push({
        index: idx,
        name: p.name,
        type: p.type,
        approx_lat: lat,
        approx_lon: lon,
      });
    }
  });

  return {
    file: 'islamabad_rawalpindi_places.json',
    parsed: true,
    count: items.length,
    missingFields,
    duplicates,
    outOfBounds,
  };
}

function main() {
  let manifest;
  let manifestParsed = true;
  let manifestError = null;
  try {
    manifest = readJson('MANIFEST.json');
  } catch (err) {
    manifestParsed = false;
    manifestError = err.message;
  }

  const manifestCounts = new Map(
    (manifest?.files || []).map((entry) => [entry.file, entry.count])
  );

  const validators = [
    ['medicine_catalogue_pk.json', validateMedicines],
    ['hamdard_test_utterances.json', validateUtterances],
    ['islamabad_rawalpindi_places.json', validatePlaces],
  ];

  const results = [];
  let hasFailures = !manifestParsed;

  for (const [filename, validateFn] of validators) {
    try {
      const data = readJson(filename);
      if (!Array.isArray(data)) {
        hasFailures = true;
        results.push({ file: filename, parsed: true, error: 'Root JSON value is not an array' });
        continue;
      }
      const res = validateFn(data);
      res.manifestCount = manifestCounts.get(filename) ?? null;
      res.matchesManifest = res.manifestCount === res.count;

      const failed =
        !res.matchesManifest ||
        res.missingFields.length > 0 ||
        res.duplicates.exactDupes.length > 0 ||
        res.duplicates.normDupes.length > 0 ||
        (res.invalidPrices?.length ?? 0) > 0 ||
        (res.outOfBounds?.length ?? 0) > 0;
      if (failed) hasFailures = true;

      results.push(res);
    } catch (err) {
      hasFailures = true;
      results.push({ file: filename, parsed: false, error: err.message });
    }
  }

  console.log(
    JSON.stringify({ manifestParsed, manifestError, bounds: BOUNDS, results }, null, 2)
  );
  if (hasFailures) process.exitCode = 1;
}

main();
