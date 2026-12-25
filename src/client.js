'use strict';

const FAILURES_TO_OPEN = 5;
const OPEN_MS = 60_000;
/** Argos refuses bodies over 100 kB. */
const MAX_BYTES = 90_000;

/** The only way out. Never throws; after five failures in a row it stays quiet for a minute. */
function createClient({ url, token, timeoutMs, fetch: send }) {
  const base = url.replace(/\/+$/, '');
  const pending = new Set();
  let failures = 0;
  let openUntil = 0;

  const failed = () => {
    failures += 1;
    if (failures >= FAILURES_TO_OPEN) {
      openUntil = Date.now() + OPEN_MS;
      failures = 0;
    }
  };

  async function deliver(endpoint, body) {
    if (Date.now() < openUntil) return;
    try {
      const { status } = await send(`${base}/api/v1/ingest/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ingest-token': token },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (status === 401 || status === 429 || status >= 500) failed();
      else failures = 0;
    } catch {
      failed();
    }
  }

  return {
    post(endpoint, payload) {
      const body = JSON.stringify(payload);
      if (Buffer.byteLength(body) > MAX_BYTES) return;
      const sending = deliver(endpoint, body).finally(() => pending.delete(sending));
      pending.add(sending);
    },
    settle: () => Promise.all(pending),
  };
}

module.exports = { createClient };
