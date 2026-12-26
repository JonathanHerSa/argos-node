import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { createArgos } from '../src/index.js';

function setup(options = {}) {
  const sent = [];
  const argos = createArgos({
    url: 'https://argos.test',
    token: 't',
    flushMs: 0,
    fetch: async (url, init) => {
      sent.push({ endpoint: url.split('/api/v1/ingest/')[1], body: JSON.parse(init.body), headers: init.headers });
      return { status: 202 };
    },
    ...options,
  });
  const bodies = (endpoint) => sent.filter((call) => call.endpoint === endpoint).map((call) => call.body);
  return { argos, sent, bodies };
}

const request = (extra = {}) => ({ method: 'GET', baseUrl: '/api', route: { path: '/facturas/:id' }, ip: '203.0.113.9', headers: {}, ...extra });

async function serve(argos, req, status, work = async () => {}) {
  const res = Object.assign(new EventEmitter(), { statusCode: 200 });
  await new Promise((done) => {
    argos.middleware()(req, res, async () => {
      await work();
      res.statusCode = status;
      res.emit('finish');
      done();
    });
  });
}

test('does nothing without url or token', async () => {
  const { argos, sent } = setup({ url: '' });
  argos.captureError(new Error('x'));
  await serve(argos, request(), 500);
  await argos.flush();
  assert.equal(sent.length, 0);
});

test('reports an error without the e-mail in it', async () => {
  const { argos, bodies, sent } = setup({ release: 'v1' });
  argos.captureError(new TypeError('no existe ana@example.com'), { route: '/facturas/:id', statusCode: 500 });
  await argos.flush();
  const [error] = bodies('errors');
  assert.equal(error.exceptionClass, 'TypeError');
  assert.equal(error.platform, 'other');
  assert.equal(error.release, 'v1');
  assert.ok(!error.message.includes('ana@'));
  assert.equal(sent[0].headers['x-ingest-token'], 't');
});

test('summarises requests per route template and hour', async () => {
  const { argos, bodies } = setup();
  await serve(argos, request(), 200);
  await serve(argos, request(), 503);
  await argos.flush();
  const [{ items }] = bodies('performance');
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].route, items[0].method, items[0].count, items[0].errorCount], ['/api/facturas/:id', 'GET', 2, 1]);
});

test('traces a failed request with its queries and outgoing calls, without values', async () => {
  const { argos, bodies } = setup({ traceSampleRate: 0 });
  const external = argos.instrumentFetch(async () => ({ status: 502 }));
  await serve(argos, request(), 500, async () => {
    argos.query("select * from users where email = 'ana@example.com' and id = 7", 12, 'mysql');
    await external('https://pagos.test/cobros/9?token=abc');
  });
  await argos.flush();
  const spans = bodies('otlp/v1/traces')[0].resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 3);
  assert.equal(spans[0].status.code, 2);
  assert.ok(spans.slice(1).every((span) => span.parentSpanId === spans[0].spanId));
  const text = JSON.stringify(spans);
  assert.ok(text.includes('pagos.test') && !text.includes('token=abc') && !text.includes('ana@') && !text.includes('cobros'));
});

test('does not trace a fast healthy request outside the sample', async () => {
  const { argos, bodies } = setup({ traceSampleRate: 0 });
  await serve(argos, request(), 200);
  await argos.flush();
  assert.equal(bodies('otlp/v1/traces').length, 0);
});

test('leaves out slow queries run outside a request or a job', async () => {
  const { argos, bodies } = setup({ slowQueryMs: 100 });
  argos.query('select polling', 250);
  await serve(argos, request(), 200, async () => argos.query('select in_request', 250));
  await argos.job('nightly', async () => argos.query('select in_job', 250));
  await argos.flush();
  assert.deepEqual(bodies('slow-queries').map((query) => query.fingerprint), ['select in_request', 'select in_job']);
});

test('reports slow queries and derives security events', async () => {
  const { argos, bodies } = setup({ slowQueryMs: 100, backgroundSlowQueries: true });
  argos.query('select * from t where id = 5', 20);
  argos.query('select * from t where id = 5', 250);
  await serve(argos, request({ user: { id: 7 } }), 403);
  await argos.flush();
  assert.deepEqual(bodies('slow-queries').map((query) => [query.fingerprint, query.durationMs]), [['select * from t where id = ?', 250]]);
  const [{ events }] = bodies('security');
  assert.deepEqual([events[0].type, events[0].userId, events[0].ip, events[0].route], ['forbidden', '7', '203.0.113.9', '/api/facturas/:id']);
});

test('stops calling after five failures', async () => {
  let calls = 0;
  const { argos } = setup({
    fetch: async () => {
      calls += 1;
      throw new Error('down');
    },
  });
  for (let index = 0; index < 8; index += 1) {
    argos.captureError(new Error(`e${index}`));
    await argos.flush();
  }
  assert.equal(calls, 5);
});

test('ignores expired sessions unless asked for them', async () => {
  for (const [options, expected] of [[{}, 0], [{ reportUnauthorized: true }, 1]]) {
    const { argos, bodies } = setup(options);
    await serve(argos, request(), 401);
    await argos.flush();
    assert.equal(bodies('security').length, expected);
  }
});

test('loads with require, as a compiled NestJS does', () => {
  const require = createRequire(import.meta.url);
  assert.equal(typeof require('..').createArgos, 'function');
});

test('can send traces only, next to an emitter that already reports the rest', async () => {
  const { argos, sent } = setup({ performanceSummary: false, securityEvents: false });
  await serve(argos, request(), 403);
  await serve(argos, request(), 500);
  await argos.flush();
  assert.deepEqual(sent.map((call) => call.endpoint), ['otlp/v1/traces']);
});

test('reports a job: start, end and failure, without the error message', async () => {
  const { argos, bodies } = setup();
  assert.equal(await argos.job('purge', async () => 7, { schedule: '0 3 * * *' }), 7);
  await assert.rejects(argos.job('broken', () => Promise.reject(new TypeError('ana@example.com'))), TypeError);
  await argos.flush();

  const jobs = bodies('jobs');
  assert.deepEqual(jobs.map((item) => item.state), ['start', 'success', 'start', 'failed']);
  assert.equal(jobs[1].schedule, '0 3 * * *');
  assert.equal(jobs[3].message, 'TypeError');
});

test('a request from Cloud Scheduler is a job, any other is not', async () => {
  const { argos, bodies } = setup({ traceSampleRate: 0 });
  await serve(argos, request(), 200);
  await serve(argos, request({ method: 'POST', headers: { 'user-agent': 'Google-Cloud-Scheduler' } }), 503);
  await argos.flush();

  assert.deepEqual(bodies('jobs').map(({ name, state, message }) => [name, state, message]), [
    ['POST /api/facturas/:id', 'failed', 'HTTP 503'],
  ]);
});
