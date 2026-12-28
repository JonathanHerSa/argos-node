'use strict';

const { clean } = require('./sanitize.js');

/** The limits of `POST /ingest/metrics`: a batch outside them is refused as a whole. */
const NAME = /^[A-Za-z][\w.\-/]{0,119}$/;
const MAX_POINTS = 500;
const MAX_LABELS = 8;
const MAX_LABEL_KEY = 60;
const MAX_LABEL_VALUE = 120;
const MAX_BATCH_BYTES = 80_000;

const MAX_SERIES = 100;
const MAX_SAMPLES = 1000;

const SECRET_KEY = /passw|contrase|token|secret|authorization|cookie|api[_-]?key|signature|firma|llave/i;

const percentile = (sorted, p) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];

/** The same labels always in the same order, so they name the same series. */
function labelsOf(attributes) {
  const entries = Object.entries(attributes ?? {})
    .filter(([, value]) => ['string', 'boolean'].includes(typeof value) || Number.isFinite(value))
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, MAX_LABELS)
    .map(([key, value]) => {
      const text = typeof value === 'string' ? clean(value, MAX_LABEL_VALUE) : value;
      return [key.slice(0, MAX_LABEL_KEY), SECRET_KEY.test(key) ? '[hidden]' : text];
    });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Custom metrics held in memory between two flushes. */
function createMetrics() {
  let series = new Map();

  function seriesOf(type, name, value, attributes) {
    const full = type === 'timing' ? `${name}.count` : name;
    if (typeof name !== 'string' || !NAME.test(full) || !Number.isFinite(value)) return undefined;
    const labels = labelsOf(attributes);
    const key = JSON.stringify([type, name, labels]);
    let found = series.get(key);
    if (!found && series.size < MAX_SERIES) {
      found = { type, name, labels, value: 0, count: 0, samples: [] };
      series.set(key, found);
    }
    return found;
  }

  return {
    count(name, value = 1, attributes) {
      const found = seriesOf('count', name, value, attributes);
      if (found) found.value += value;
    },
    gauge(name, value, attributes) {
      const found = seriesOf('gauge', name, value, attributes);
      if (found) found.value = value;
    },
    timing(name, milliseconds, attributes) {
      if (milliseconds < 0) return;
      const found = seriesOf('timing', name, milliseconds, attributes);
      if (!found) return;
      found.count += 1;
      if (found.samples.length < MAX_SAMPLES) found.samples.push(milliseconds);
      else {
        // Reservoir: every call of the window has the same chance of being in the sample.
        const at = Math.floor(Math.random() * found.count);
        if (at < MAX_SAMPLES) found.samples[at] = milliseconds;
      }
    },
    /** Empties the window into batches of points ready to send. */
    drain() {
      const at = new Date().toISOString();
      const points = [];
      for (const { type, name, labels, value, count, samples } of series.values()) {
        const point = (pointName, pointValue, kind, unit) => {
          if (Number.isFinite(pointValue)) {
            points.push({ name: pointName, value: pointValue, kind, unit, at, attributes: labels });
          }
        };
        if (type === 'count') point(name, value, 'sum');
        else if (type === 'gauge') point(name, value, 'gauge');
        else {
          const sorted = [...samples].sort((a, b) => a - b);
          point(`${name}.count`, count, 'sum');
          point(`${name}.p50`, percentile(sorted, 50), 'gauge', 'ms');
          point(`${name}.p95`, percentile(sorted, 95), 'gauge', 'ms');
        }
      }
      series = new Map();

      const batches = [];
      let batch = [];
      let bytes = 0;
      for (const point of points) {
        const size = Buffer.byteLength(JSON.stringify(point)) + 1;
        if (batch.length > 0 && (batch.length >= MAX_POINTS || bytes + size > MAX_BATCH_BYTES)) {
          batches.push(batch);
          batch = [];
          bytes = 0;
        }
        batch.push(point);
        bytes += size;
      }
      if (batch.length > 0) batches.push(batch);
      return batches;
    },
  };
}

module.exports = { createMetrics };
