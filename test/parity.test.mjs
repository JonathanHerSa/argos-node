import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { createArgos } from '../src/index.js';

function setup(options = {}) {
  const sent = [];
  const server = { down: false, status: 202 };
  const argos = createArgos({
    url: 'https://argos.test',
    token: 't',
    flushMs: 0,
    logFlushMs: 0,
    fetch: async (url, init) => {
      if (server.down) throw new Error('timed out');
      sent.push({ endpoint: url.split('/api/v1/ingest/')[1], body: JSON.parse(init.body) });
      return { status: server.status };
    },
    ...options,
  });
  const bodies = (endpoint) => sent.filter((call) => call.endpoint === endpoint).map((call) => call.body);
  const records = () => bodies('logs').flatMap((body) => body.records);
  return { argos, server, sent, bodies, records };
}

async function serve(argos, req, status, headers = {}) {
  const res = Object.assign(new EventEmitter(), { statusCode: status, getHeader: (name) => headers[name] });
  await new Promise((done) => {
    argos.middleware()(req, res, () => {
      res.emit('finish');
      done();
    });
  });
}

const request = (extra = {}) => ({ method: 'POST', route: { path: '/auth/login' }, ip: '203.0.113.9', headers: {}, ...extra });

test('sends log records without personal data, in batches', async () => {
  const { argos, bodies, records } = setup({ environment: 'production', release: 'v9' });
  for (let i = 0; i < 45; i += 1) argos.log('warn', `aviso ${i} de ana@example.com`, 'Pagos');
  argos.log('warn', 'propio', 'ArgosClient');
  await argos.flush();

  assert.deepEqual(bodies('logs').map((body) => body.records.length), [40, 5]);
  assert.equal(records()[0].message, 'aviso 0 de [email]');
  assert.deepEqual(records()[0].attributes, { context: 'Pagos' });
  assert.equal(bodies('logs')[0].release, 'v9');
});

test('a Nest style logger ships warnings and errors and still prints them', async () => {
  const printed = [];
  class Base {
    warn(message) { printed.push(message); }
    error(message) { printed.push(message); }
    fatal(message) { printed.push(message); }
  }
  const { argos, records } = setup();
  const Logger = argos.loggerFrom(Base);
  new Logger().warn('lento', 'Cobros');
  new Logger().error(new Error('roto'), 'stack', 'Cobros');
  await argos.flush();

  assert.equal(printed.length, 2);
  assert.deepEqual(records().map((r) => [r.level, r.message]), [['warn', 'lento'], ['error', 'roto']]);
});

test('keeps what Argos did not receive, says why and sends it later', async () => {
  const { argos, server, bodies, records } = setup();
  server.down = true;
  argos.captureError(new Error('caida'));
  await argos.flush();
  server.down = false;
  await argos.flush();

  assert.equal(bodies('errors').length, 1);
  assert.match(records().map((r) => r.message).join('|'), /errors: timed out after \d+ ms/);
});

test('does not retry what Argos rejects', async () => {
  const { argos, server, sent } = setup();
  server.status = 400;
  argos.captureError(new Error('x'));
  await argos.flush();
  server.status = 202;
  const before = sent.length;
  await argos.flush();
  assert.equal(sent.length, before);
});

test('an hourly summary that failed is sent again, updated', async () => {
  const { argos, server, bodies } = setup();
  server.down = true;
  await serve(argos, request({ method: 'GET' }), 200);
  await argos.flush();
  server.down = false;
  await serve(argos, request({ method: 'GET' }), 200);
  await argos.flush();

  assert.deepEqual(bodies('performance').map((body) => body.items[0].count), [2]);
});

test('lets the application decide what counts as a security event', async () => {
  const classify = ({ request: req, response, route }) =>
    route.endsWith('/auth/login') && response.statusCode < 300
      ? { type: 'login_success', userId: response.getHeader('x-user') }
      : req.method === 'POST' && response.statusCode === 401
        ? { type: 'login_failed' }
        : undefined;
  const { argos, bodies } = setup({ classify });
  await serve(argos, request(), 201, { 'x-user': 'u7' });
  await serve(argos, request(), 401);
  await serve(argos, request({ method: 'GET' }), 403);
  await argos.flush();

  const events = bodies('security').flatMap((body) => body.events);
  assert.deepEqual(events.map((e) => [e.type, e.userId, e.route, e.statusCode]), [
    ['login_success', 'u7', '/auth/login', 201],
    ['login_failed', undefined, '/auth/login', 401],
  ]);
});

test('each signal can be switched off and capped', async () => {
  const { argos, bodies } = setup({ errorsPerMinute: 1 });
  argos.captureError(new Error('1'));
  argos.captureError(new Error('2'));
  await argos.flush();
  assert.equal(bodies('errors').length, 1);

  const off = setup({ errors: false });
  off.argos.captureError(new Error('3'));
  await off.argos.flush();
  assert.equal(off.sent.length, 0);
});
