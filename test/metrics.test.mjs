import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createArgos } from '../src/index.js';

function setup(options = {}) {
  const sent = [];
  const argos = createArgos({
    url: 'https://argos.test',
    token: 't',
    flushMs: 0,
    fetch: async (url, init) => {
      sent.push({ endpoint: url.split('/api/v1/ingest/')[1], body: JSON.parse(init.body), bytes: Buffer.byteLength(init.body) });
      return { status: 202 };
    },
    ...options,
  });
  const points = () => sent.filter((call) => call.endpoint === 'metrics').flatMap((call) => call.body.points);
  return { argos, sent, points };
}

const named = (points, name) => points.filter((point) => point.name === name);

test('adds counts, keeps the last gauge and sends them once', async () => {
  const { argos, points, sent } = setup();
  argos.count('orders');
  argos.count('orders', 4);
  argos.gauge('queue.size', 9, { queue: 'mail' });
  argos.gauge('queue.size', 3, { queue: 'mail' });
  await argos.flush();

  const [orders] = named(points(), 'orders');
  assert.deepEqual([orders.value, orders.kind, 'attributes' in orders, 'unit' in orders], [5, 'sum', false, false]);
  const [size] = named(points(), 'queue.size');
  assert.deepEqual([size.value, size.kind, size.attributes], [3, 'gauge', { queue: 'mail' }]);
  assert.ok(!Number.isNaN(Date.parse(size.at)));

  await argos.flush();
  assert.equal(sent.length, 1);
});

test('summarises timings as count, p50 and p95', async () => {
  const { argos, points } = setup();
  for (let ms = 1; ms <= 100; ms += 1) argos.timing('pdf', ms);
  await argos.flush();

  assert.deepEqual(
    points().map(({ name, value, kind, unit }) => [name, value, kind, unit]),
    [
      ['pdf.count', 100, 'sum', undefined],
      ['pdf.p50', 50, 'gauge', 'ms'],
      ['pdf.p95', 95, 'gauge', 'ms'],
    ],
  );
});

test('counts every timing although the sample is bounded', async () => {
  const { argos, points } = setup();
  for (let i = 0; i < 5000; i += 1) argos.timing('pdf', 10);
  await argos.flush();
  assert.equal(named(points(), 'pdf.count')[0].value, 5000);
  assert.equal(named(points(), 'pdf.p95')[0].value, 10);
});

test('treats the same labels in another order as one series and keeps only what Argos takes', async () => {
  const { argos, points } = setup();
  argos.count('a', 1, { x: 'ana@example.com', y: true, token: 'abc', z: { nested: 1 } });
  argos.count('a', 1, { token: 'abc', y: true, x: 'ana@example.com' });
  await argos.flush();
  assert.equal(points().length, 1);
  assert.deepEqual(points()[0].attributes, { token: '[hidden]', x: '[email]', y: true });
});

test('drops bad names and values, and series beyond the limit', async () => {
  const { argos, points } = setup();
  argos.count('1bad');
  argos.count('con espacio');
  argos.count('n'.repeat(121));
  argos.timing('n'.repeat(115), 1);
  argos.gauge('g', Number.NaN);
  argos.gauge('g', Infinity);
  argos.gauge('g', '3');
  argos.timing('t', -1);
  for (let i = 0; i < 150; i += 1) argos.count(`s${i}`);
  argos.count('s0');
  await argos.flush();
  assert.equal(points().length, 100);
  assert.equal(named(points(), 's0')[0].value, 2);
});

test('splits large windows into bodies Argos accepts', async () => {
  const { argos, sent, points } = setup();
  const wide = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`.padEnd(60, 'k'), 'á'.repeat(120)]));
  for (let i = 0; i < 100; i += 1) argos.timing(`t${i}`, 1, wide);
  await argos.flush();
  assert.equal(points().length, 300);
  assert.ok(sent.length > 1);
  assert.ok(sent.every((call) => call.bytes < 90_000 && call.body.points.length <= 500));
});

test('does nothing when disabled and never throws', async () => {
  const off = setup({ enabled: false });
  off.argos.count('a');
  off.argos.gauge('a', 1);
  off.argos.timing('a', 1);
  await off.argos.flush();
  assert.equal(off.sent.length, 0);

  const { argos } = setup();
  const hostile = new Proxy({}, { ownKeys: () => { throw new Error('boom'); } });
  assert.doesNotThrow(() => argos.count('a', 1, hostile));
  assert.doesNotThrow(() => argos.count(undefined));
});
