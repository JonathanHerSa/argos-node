'use strict';

const FAILURES_TO_OPEN = 5;
const OPEN_MS = 60_000;
/** Argos refuses bodies over 100 kB. */
const MAX_BYTES = 90_000;

/** What was not delivered waits here for the next chance; the newest win when it fills. */
const MAX_PENDING = 100;

/** The only way out. Never throws; after five failures in a row it stays quiet for a minute. */
function createClient({ url, token, timeoutMs, fetch: send }) {
  const base = url.replace(/\/+$/, '');
  const inFlight = new Set();
  let pending = [];
  let failures = 0;
  let openUntil = 0;

  const failed = () => {
    failures += 1;
    if (failures >= FAILURES_TO_OPEN) {
      openUntil = Date.now() + OPEN_MS;
      failures = 0;
    }
  };

  const keep = (message) => {
    pending.push(message);
    if (pending.length > MAX_PENDING) pending = pending.slice(-MAX_PENDING);
  };

  /** Resolves to 'ok', 'rejected' (never retried) or 'unavailable'. */
  async function deliver(endpoint, body, note) {
    if (Date.now() < openUntil) return 'unavailable';
    const started = Date.now();
    let reason;
    try {
      const { status } = await send(`${base}/api/v1/ingest/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ingest-token': token },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (status !== 401 && status !== 429 && status < 500) {
        failures = 0;
        return status < 300 ? 'ok' : 'rejected';
      }
      reason = `status ${status}`;
    } catch (error) {
      reason = String(error?.message ?? error).slice(0, 200);
    }
    failed();
    // The reason is left in Argos itself: not every host lets one read the application log.
    if (note) {
      const message = `Envío a Argos fallido (se reintenta) ${endpoint}: ${reason} after ${Date.now() - started} ms`;
      const records = [{ level: 'warn', message, at: new Date().toISOString() }];
      keep({ endpoint: 'logs', body: JSON.stringify({ records }) });
    }
    return 'unavailable';
  }

  /** Oldest first, one at a time; stops at the first that still cannot be delivered. */
  let draining;
  function drain() {
    draining ??= (async () => {
      while (pending.length > 0) {
        const [next] = pending;
        if ((await deliver(next.endpoint, next.body, false)) === 'unavailable') return;
        pending.shift();
      }
    })().finally(() => (draining = undefined));
    return draining;
  }

  const track = (work) => {
    const tracked = work.finally(() => inFlight.delete(tracked));
    inFlight.add(tracked);
    return tracked;
  };

  return {
    /** `retry: false` for what the caller can build again, such as the hourly summaries. */
    post(endpoint, payload, { retry = true } = {}) {
      const body = JSON.stringify(payload);
      if (Buffer.byteLength(body) > MAX_BYTES) return Promise.resolve('rejected');
      return track(
        deliver(endpoint, body, retry).then(async (result) => {
          if (result === 'unavailable' && retry) keep({ endpoint, body });
          else if (result === 'ok' && pending.length > 0) void track(drain());
          return result;
        }),
      );
    },
    async settle() {
      await Promise.all(inFlight);
      await drain();
    },
  };
}

module.exports = { createClient };
