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
  slowTraceMs?: number;
  traceSampleRate?: number;
  reportUnauthorized?: boolean;
  performanceSummary?: boolean;
  securityEvents?: boolean;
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

export interface Argos {
  readonly active: boolean;
  captureError(error: unknown, details?: ErrorDetails): void;
  query(sql: string, milliseconds: number, system?: string): void;
  securityEvent(event: SecurityEvent): void;
  instrumentFetch(original?: typeof fetch): typeof fetch;
  middleware(): (request: any, response: any, next: (error?: unknown) => void) => void;
  errorHandler(): (error: any, request: any, response: any, next: (error?: unknown) => void) => void;
  flush(): Promise<void>;
}

export function createArgos(options?: ArgosOptions): Argos;
