'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { randomBytes } = require('node:crypto');

const { createClient } = require('./client.js');
const { clean, cleanSql } = require('./sanitize.js');

const MAX_PER_MINUTE = 30;
const MAX_STEPS = 100;
const MAX_ROUTES = 500;
const MAX_SAMPLES = 1000;
const MAX_EVENTS = 1000;

const now = () => performance.timeOrigin + performance.now();
const nanos = (ms) => `${Math.round(ms * 1000)}000`;
const hourOf = (date) => `${date.toISOString().slice(0, 13)}:00:00Z`;
const percentile = (sorted, p) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
const attributes = (values) =>
  Object.entries(values).map(([key, value]) => ({ key, value: { stringValue: String(value) } }));

/** Route template of an Express or Nest request; the real URL never leaves. */
function routeOf(request) {
  const path = request.route?.path;
  return typeof path === 'string' ? `${request.baseUrl ?? ''}${path}` || '/' : undefined;
}

function userIdOf(user) {
  const id = user?.id;
  if (id === undefined || id === null) return undefined;
  const text = String(id);
  return text && !text.includes('@') ? text.slice(0, 200) : undefined;
}

function createArgos(options = {}) {
  const config = {
    url: process.env.ARGOS_URL ?? '',
    token: process.env.ARGOS_INGEST_TOKEN ?? '',
    environment: process.env.NODE_ENV ?? 'production',
    release: process.env.ARGOS_RELEASE ?? '',
    platform: 'other',
    timeoutMs: 2000,
    flushMs: 60_000,
    slowQueryMs: 1000,
    /** Report slow queries run outside a request or `job()`. Off: on request-billed hosts the CPU stops there. */
    backgroundSlowQueries: false,
    slowTraceMs: 500,
    traceSampleRate: 0.05,
    reportUnauthorized: false,
    performanceSummary: true,
    securityEvents: true,
    errors: true,
    /** Report scheduled jobs: `job()` and requests made by Google Cloud Scheduler. */
    jobs: true,
    errorsPerMinute: MAX_PER_MINUTE,
    slowQueriesPerMinute: MAX_PER_MINUTE,
    perfSampleRate: 1,
    logFlushMs: 5_000,
    /** ({ request, response, route }) => event | undefined. Replaces the default 401/403 rule. */
    classify: undefined,
    fetch: globalThis.fetch,
    ...options,
  };
  const active = config.enabled !== false && config.url !== '' && config.token !== '';
  const client = active ? createClient(config) : null;
  const context = new AsyncLocalStorage();
  const routes = new Map();
  let events = [];
  const budgets = {};

  /** A storm of the same failure must not become a storm towards Argos. */
  function allowed(kind, limit) {
    const minute = Math.floor(Date.now() / 60_000);
    const budget = budgets[kind]?.minute === minute ? budgets[kind] : (budgets[kind] = { minute, used: 0 });
    budget.used += 1;
    return budget.used <= limit;
  }

  const safely = (work) => {
    try {
      if (client) work();
    } catch {
      // Telemetry never breaks the host application.
    }
  };

  function step(name, milliseconds, failed, values) {
    const store = context.getStore();
    if (!store || store.steps.length >= MAX_STEPS) return;
    const end = now();
    store.steps.push({ name, start: end - milliseconds, end, failed, values });
  }

  function captureError(error, details = {}) {
    safely(() => {
      if (!config.errors || !allowed('errors', config.errorsPerMinute)) return;
      const thrown = error instanceof Error ? error : new Error(String(error));
      client.post('errors', {
        occurredAt: new Date().toISOString(),
        level: details.level ?? 'error',
        message: clean(thrown.message || thrown.name, 1000),
        exceptionClass: (thrown.constructor?.name ?? 'Error').slice(0, 500),
        stack: thrown.stack ? clean(thrown.stack, 8000) : undefined,
        route: details.route ?? context.getStore()?.route(),
        method: details.method,
        statusCode: details.statusCode,
        userId: userIdOf({ id: details.userId }),
        environment: config.environment.slice(0, 100),
        release: config.release.slice(0, 100) || undefined,
        platform: config.platform,
      });
    });
  }

  /** `sql` should carry placeholders; literals are removed again here just in case. */
  function query(sql, milliseconds, system = 'sql') {
    safely(() => {
      const text = cleanSql(sql);
      step(`${text.split(' ')[0]} ${system}`, milliseconds, false, { 'db.system': system, 'db.statement': text });
      if (!config.backgroundSlowQueries && !context.getStore()) return;
      if (milliseconds >= config.slowQueryMs && allowed('slow', config.slowQueriesPerMinute)) {
        client.post('slow-queries', {
          fingerprint: text,
          durationMs: Math.round(milliseconds),
          route: context.getStore()?.route(),
        });
      }
    });
  }

  function securityEvent(event) {
    safely(() => {
      if (!event.ip || events.length >= MAX_EVENTS) return;
      events.push({ occurredAt: new Date().toISOString(), ...event });
    });
  }

  let records = [];
  let logTimer;

  function sendLogs() {
    clearTimeout(logTimer);
    logTimer = undefined;
    while (records.length > 0) {
      client.post('logs', {
        records: records.splice(0, 40),
        environment: config.environment.slice(0, 40),
        release: config.release.slice(0, 80) || undefined,
      });
    }
  }

  /** `level` is warn, error or fatal; `context` is the class or module that says it. */
  function log(level, message, context) {
    safely(() => {
      // Argos must not feed back into itself.
      if (context?.startsWith('Argos')) return;
      const text = message instanceof Error ? message.message : typeof message === 'string' ? message : JSON.stringify(message);
      records.push({
        level,
        message: clean(text ?? '', 1000),
        at: new Date().toISOString(),
        attributes: context ? { context: context.slice(0, 100) } : undefined,
      });
      if (records.length >= 40) sendLogs();
      else if (config.logFlushMs > 0) logTimer ??= setTimeout(() => safely(sendLogs), config.logFlushMs).unref();
    });
  }

  /** Nest's `ConsoleLogger`, or any class with warn/error/fatal, that also sends those to Argos. */
  function loggerFrom(Base) {
    const last = (rest) => (typeof rest.at(-1) === 'string' ? rest.at(-1) : undefined);
    const shipping = (level) =>
      function (message, ...rest) {
        Base.prototype[level].call(this, message, ...rest);
        log(level, message, last(rest));
      };
    const Logger = class extends Base {};
    for (const level of ['warn', 'error', 'fatal']) Logger.prototype[level] = shipping(level);
    return Logger;
  }

  function instrumentFetch(original = globalThis.fetch) {
    return async (input, init) => {
      const started = now();
      let status;
      try {
        const response = await original(input, init);
        status = response.status;
        return response;
      } finally {
        safely(() => {
          const host = new URL(input.url ?? input).hostname;
          const method = (init?.method ?? input.method ?? 'GET').toUpperCase();
          step(`${method} ${host}`, now() - started, status === undefined || status >= 500, {
            'http.request.method': method,
            'server.address': host,
            ...(status && { 'http.response.status_code': status }),
          });
        });
      }
    };
  }

  function summarize(method, route, milliseconds, failed) {
    const hourBucket = hourOf(new Date());
    const key = `${hourBucket} ${method} ${route}`;
    let bucket = routes.get(key);
    if (!bucket) {
      if (routes.size >= MAX_ROUTES) return;
      routes.set(key, (bucket = { route, method, hourBucket, count: 0, errorCount: 0, samples: [], sent: 0 }));
    }
    bucket.count += 1;
    if (failed) bucket.errorCount += 1;
    if (config.perfSampleRate < 1 && bucket.samples.length > 0 && Math.random() >= config.perfSampleRate) return;
    if (bucket.samples.length < MAX_SAMPLES) bucket.samples.push(milliseconds);
    else bucket.samples[Math.floor(Math.random() * MAX_SAMPLES)] = milliseconds;
  }

  function sendTrace(method, route, status, start, end, steps) {
    const failed = status >= 500;
    if (!failed && end - start < config.slowTraceMs && Math.random() >= config.traceSampleRate) return;
    const traceId = randomBytes(16).toString('hex');
    const rootId = randomBytes(8).toString('hex');
    const span = (spanId, parentSpanId, name, kind, from, to, error, values) => ({
      traceId,
      spanId,
      parentSpanId,
      name,
      kind,
      startTimeUnixNano: nanos(from),
      endTimeUnixNano: nanos(to),
      status: { code: error ? 2 : 1 },
      attributes: attributes(values),
    });
    const root = span(rootId, undefined, `${method} ${route}`, 2, start, end, failed, {
      'http.request.method': method,
      'http.route': route,
      'http.response.status_code': status,
    });
    const children = steps.map((item) =>
      span(randomBytes(8).toString('hex'), rootId, item.name, 3, Math.max(start, item.start), item.end, item.failed, item.values),
    );
    client.post('otlp/v1/traces', { resourceSpans: [{ scopeSpans: [{ spans: [root, ...children] }] }] });
  }

  function reportJob(name, state, extra = {}) {
    safely(() => {
      if (config.jobs) client.post('jobs', { name: String(name).slice(0, 200), state, ...extra });
    });
  }

  /**
   * Runs a scheduled job telling Argos it started and how it ended. With `schedule` (cron) Argos also notices when it
   * stops running. The result and the errors of `work` pass through untouched.
   */
  async function job(name, work, { schedule, timezone, graceMinutes } = {}) {
    const expected = { schedule, timezone, graceMinutes };
    const started = now();
    reportJob(name, 'start', expected);
    try {
      const result = await context.run({ steps: [], route: () => undefined }, work);
      reportJob(name, 'success', { ...expected, durationMs: Math.round(now() - started) });
      return result;
    } catch (error) {
      // Only the kind of error: its message can carry values.
      const message = (error?.constructor?.name ?? 'Error').slice(0, 200);
      reportJob(name, 'failed', { ...expected, durationMs: Math.round(now() - started), message });
      throw error;
    }
  }

  function denied({ request, response }) {
    const status = response.statusCode;
    if (status !== 403 && !(status === 401 && config.reportUnauthorized)) return undefined;
    return { type: status === 403 ? 'forbidden' : 'unauthorized', userId: userIdOf(request.user) };
  }

  /** Express, Nest on Express, or anything with `(req, res, next)`. Mount it first. */
  function middleware() {
    return (request, response, next) => {
      if (!client) return next();
      const store = { steps: [], route: () => routeOf(request) };
      const started = now();
      response.once('finish', () =>
        safely(() => {
          const route = routeOf(request);
          if (!route) return;
          const status = response.statusCode;
          const end = now();
          if (config.performanceSummary) summarize(request.method, route, end - started, status >= 500);
          sendTrace(request.method, route, status, started, end, store.steps);
          if (/Google-Cloud-Scheduler/i.test(request.headers?.['user-agent'] ?? '')) {
            const failed = status >= 400;
            reportJob(`${request.method} ${route}`, failed ? 'failed' : 'success', {
              durationMs: Math.round(end - started),
              ...(failed && { message: `HTTP ${status}` }),
            });
          }
          if (config.securityEvents) {
            const event = (config.classify ?? denied)({ request, response, route });
            if (event) {
              securityEvent({
                userAgent: request.headers?.['user-agent']?.slice(0, 500),
                ...event,
                ip: request.ip,
                route,
                statusCode: status,
              });
            }
          }
        }),
      );
      return context.run(store, next);
    };
  }

  /** Express error handler: mount after the routes. It reports and passes the error on. */
  function errorHandler() {
    return (error, request, response, next) => {
      const statusCode = error?.status ?? error?.statusCode ?? 500;
      if (statusCode >= 500) {
        captureError(error, {
          route: routeOf(request),
          method: request.method,
          statusCode,
          userId: userIdOf(request.user),
        });
      }
      next(error);
    };
  }

  /** Sends what is accumulated and waits for it. Call it before the process ends. */
  async function flush() {
    const summaries = [];
    safely(() => {
      sendLogs();
      const due = [];
      for (const [key, bucket] of routes) {
        if (bucket.sent !== bucket.count) due.push([key, bucket, bucket.count]);
        else if (bucket.hourBucket !== hourOf(new Date())) routes.delete(key);
      }
      for (let from = 0; from < due.length; from += 200) {
        const batch = due.slice(from, from + 200);
        const items = batch.map(([, bucket, count]) => {
          const sorted = [...bucket.samples].sort((a, b) => a - b);
          const { route, method, hourBucket, errorCount } = bucket;
          const at = (p) => Math.round(percentile(sorted, p));
          return { route, method, hourBucket, count, errorCount, p50Ms: at(50), p95Ms: at(95), p99Ms: at(99) };
        });
        // Not queued for retry: a later summary of the same hour must not be overwritten by an older one.
        summaries.push(
          client.post('performance', { items }, { retry: false }).then((result) => {
            if (result === 'unavailable') return;
            for (const [key, bucket, count] of batch) {
              bucket.sent = count;
              if (bucket.hourBucket !== hourOf(new Date())) routes.delete(key);
            }
          }),
        );
      }
      while (events.length > 0) client.post('security', { events: events.splice(0, 200) });
    });
    await Promise.all(summaries);
    await client?.settle();
  }

  if (active && config.flushMs > 0) setInterval(() => void flush(), config.flushMs).unref();

  return { active, captureError, log, loggerFrom, query, securityEvent, instrumentFetch, job, middleware, errorHandler, flush };
}

module.exports = { createArgos };
