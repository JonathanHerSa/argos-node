export interface ArgosOptions {
  url?: string;
  token?: string;
  enabled?: boolean;
  environment?: string;
  release?: string;
  platform?: 'other' | 'nestjs' | 'nextjs';
  timeoutMs?: number;
  flushMs?: number;
  slowQueryMs?: number;
  /** Also report slow queries run outside a request or `job()`. */
  backgroundSlowQueries?: boolean;
  slowTraceMs?: number;
  traceSampleRate?: number;
  reportUnauthorized?: boolean;
  performanceSummary?: boolean;
  securityEvents?: boolean;
  errors?: boolean;
  jobs?: boolean;
  errorsPerMinute?: number;
  slowQueriesPerMinute?: number;
  perfSampleRate?: number;
  logFlushMs?: number;
  classify?: (input: { request: any; response: any; route: string }) => Omit<SecurityEvent, 'ip'> | undefined;
  fetch?: typeof fetch;
}

export interface ErrorDetails {
  level?: 'warning' | 'error' | 'critical';
  route?: string;
  method?: string;
  statusCode?: number;
  userId?: string | number;
}

export interface SecurityEvent {
  type: string;
  ip: string;
  userId?: string;
  userAgent?: string;
  route?: string;
  statusCode?: number;
  detail?: string;
  occurredAt?: string;
}

/** Labels of a metric: few possible values, never ids or e-mails. */
export type MetricAttributes = Record<string, string | number | boolean>;

export interface Argos {
  readonly active: boolean;
  captureError(error: unknown, details?: ErrorDetails): void;
  log(level: 'warn' | 'error' | 'fatal', message: unknown, context?: string): void;
  loggerFrom<T extends new (...args: any[]) => object>(base: T): T;
  count(name: string, value?: number, attributes?: MetricAttributes): void;
  gauge(name: string, value: number, attributes?: MetricAttributes): void;
  timing(name: string, milliseconds: number, attributes?: MetricAttributes): void;
  query(sql: string, milliseconds: number, system?: string): void;
  securityEvent(event: SecurityEvent): void;
  instrumentFetch(original?: typeof fetch): typeof fetch;
  job<T>(name: string, work: () => T | Promise<T>, expected?: { schedule?: string; timezone?: string; graceMinutes?: number }): Promise<T>;
  middleware(): (request: any, response: any, next: (error?: unknown) => void) => void;
  errorHandler(): (error: any, request: any, response: any, next: (error?: unknown) => void) => void;
  flush(): Promise<void>;
}

export function createArgos(options?: ArgosOptions): Argos;
