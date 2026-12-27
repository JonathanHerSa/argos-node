import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { createArgos } from '../src/index.js';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT = '00f067aa0ba902b7';

function setup(options = {}) {
  const sent = [];
  const argos = createArgos({
    url: 'https://argos.test',
    token: 't',
    flushMs: 0,
    logFlushMs: 0,
    traceSampleRate: 1,
    fetch: async (url, init) => {
      sent.push({ endpoint: url.split('/api/v1/ingest/')[1], body: JSON.parse(init.body) });
      return { status: 202 };
    },
    ...options,
  });
  const bodies = (endpoint) => sent.filter((call) => call.endpoint === endpoint).map((call) => call.body);
  const spans = () => bodies('otlp/v1/traces').flatMap((body) => body.resourceSpans[0].scopeSpans[0].spans);
  return { argos, bodies, spans };
}

async function serve(argos, traceparent, work = async () => {}) {
  const req = { method: 'GET', route: { path: '/x' }, headers: traceparent ? { traceparent } : {} };
  const res = Object.assign(new EventEmitter(), { statusCode: 200 });
  await argos.middleware()(req, res, async () => {
    await work();
    res.emit('finish');
  });
}

function outgoing(argos) {
  const calls = [];
  const call = argos.instrumentFetch(async (input, init) => {
    calls.push(new Headers(init?.headers ?? input.headers));
    return { status: 200 };
  });
  return { call, calls };
}

test('continues the trace of a valid traceparent', async () => {
  const { argos, spans } = setup();
  await serve(argos, `00-${TRACE}-${PARENT}-01`);
  await argos.flush();
  const [root] = spans();
  assert.deepEqual([root.traceId, root.parentSpanId], [TRACE, PARENT]);
  assert.match(root.spanId, /^[0-9a-f]{16}$/);
  assert.notEqual(root.spanId, PARENT);
});

test('starts a new trace when the header is invalid or all zeros', async () => {
  const invalid = [
    'garbage',
    `00-${'0'.repeat(32)}-${PARENT}-01`,
    `00-${TRACE}-${'0'.repeat(16)}-01`,
    `00-${TRACE.toUpperCase()}-${PARENT}-01`,
    `01-${TRACE}-${PARENT}-01`,
    `00-${TRACE}-${PARENT}-01-extra`,
  ];
  const { argos, spans } = setup();
  for (const header of invalid) await serve(argos, header);
  await argos.flush();
  assert.equal(spans().length, invalid.length);
  for (const span of spans()) {
    assert.match(span.traceId, /^[0-9a-f]{32}$/);
    assert.ok(span.traceId !== TRACE && !/^0+$/.test(span.traceId));
    assert.equal(span.parentSpanId, undefined);
  }
});

test('sends traceparent with the id of the client span', async () => {
  const { argos, spans } = setup();
  const { call, calls } = outgoing(argos);
  await serve(argos, `00-${TRACE}-${PARENT}-01`, async () => {
    await call('https://a.test', { headers: { authorization: 'Bearer x' } });
    await call(new Request('https://b.test', { headers: { accept: 'text/plain' } }));
  });
  await argos.flush();
  const [, first, second] = spans();
  assert.deepEqual(calls.map((headers) => headers.get('traceparent')), [
    `00-${TRACE}-${first.spanId}-01`,
    `00-${TRACE}-${second.spanId}-01`,
  ]);
  assert.equal(calls[0].get('authorization'), 'Bearer x');
  assert.equal(calls[1].get('accept'), 'text/plain');
});

test('keeps the traceparent of the caller and adds none outside a request', async () => {
  const { argos } = setup();
  const { call, calls } = outgoing(argos);
  await serve(argos, undefined, () => call('https://a.test', { headers: { Traceparent: 'mine' } }));
  await call('https://a.test');
  await argos.job('nightly', () => call('https://a.test'));
  assert.deepEqual(calls.map((headers) => headers.get('traceparent')), ['mine', null, null]);
});

test('errors and logs of a request carry its trace, also inside a job', async () => {
  const { argos, bodies, spans } = setup();
  await serve(argos, `00-${TRACE}-${PARENT}-00`, async () => {
    argos.captureError(new Error('x'));
    argos.log('warn', 'aviso');
    await argos.job('inside', () => argos.captureError(new Error('y')));
  });
  argos.captureError(new Error('outside'));
  await argos.flush();
  const [root] = spans();
  assert.deepEqual(bodies('errors').map((error) => error.traceId), [TRACE, TRACE, undefined]);
  const [record] = bodies('logs')[0].records;
  assert.deepEqual([record.traceId, record.spanId], [TRACE, root.spanId]);
});

test('samples by the traceId, the same in every service', async () => {
  const { argos, spans } = setup({ traceSampleRate: 0.05 });
  const { call, calls } = outgoing(argos);
  const ending = (value) => `00-${'a'.repeat(24)}${value.toString(16).padStart(8, '0')}-${PARENT}-01`;
  for (const value of [104, 105]) await serve(argos, ending(value), () => call('https://a.test'));
  await argos.flush();
  assert.deepEqual([...new Set(spans().map((span) => span.traceId.slice(-8)))], ['00000068']);
  assert.deepEqual(calls.map((headers) => headers.get('traceparent').slice(-2)), ['01', '00']);
});
