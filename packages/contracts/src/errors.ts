/** Standard error envelope and code registry (V4 §9). Never invent ad-hoc codes. */
export const ERROR_CODES = {
  VALIDATION_ERROR: { status: 400, retryable: false },
  UNAUTHORIZED: { status: 401, retryable: false },
  FORBIDDEN: { status: 403, retryable: false },
  PRODUCT_READ_ONLY: { status: 403, retryable: false },
  PRODUCT_SUSPENDED: { status: 403, retryable: false },
  AGREEMENT_PENDING: { status: 403, retryable: false },
  ORGANIZATION_SUSPENDED: { status: 403, retryable: false },
  NOT_FOUND: { status: 404, retryable: false },
  CONFLICT: { status: 409, retryable: false },
  VERSION_CONFLICT: { status: 409, retryable: false },
  INVALID_TRANSITION: { status: 409, retryable: false },
  LEGAL_HOLD_ACTIVE: { status: 409, retryable: false },
  QUOTA_EXCEEDED: { status: 409, retryable: false },
  IDEMPOTENCY_KEY_REUSED: { status: 409, retryable: false },
  IDEMPOTENCY_IN_PROGRESS: { status: 409, retryable: true },
  PAYLOAD_TOO_LARGE: { status: 413, retryable: false },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, retryable: false },
  ACCOUNT_LOCKED: { status: 423, retryable: false },
  IDEMPOTENCY_KEY_REQUIRED: { status: 428, retryable: false },
  RATE_LIMITED: { status: 429, retryable: true },
  INTERNAL: { status: 500, retryable: true },
  MAINTENANCE_MODE: { status: 503, retryable: true },
  ENTITLEMENT_UNAVAILABLE: { status: 503, retryable: true },
  DEPENDENCY_UNAVAILABLE: { status: 503, retryable: true },
  UPSTREAM_TIMEOUT: { status: 504, retryable: true },
} as const satisfies Record<string, { status: number; retryable: boolean }>;

export type ErrorCode = keyof typeof ERROR_CODES;

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  productKey?: string;
}

export interface ErrorEnvelope {
  error: ErrorBody;
  requestId: string;
}

export interface AppErrorOptions {
  details?: Record<string, unknown>;
  productKey?: string;
  retryable?: boolean;
  cause?: unknown;
  /** Rendered as `Retry-After` (seconds), e.g. for 503 MAINTENANCE_MODE (V4 §5). */
  retryAfterSeconds?: number;
}

/** Expected failure. The HTTP layer renders it as the standard envelope. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;
  readonly productKey: string | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.status = ERROR_CODES[code].status;
    this.retryable = options.retryable ?? ERROR_CODES[code].retryable;
    this.details = options.details;
    this.productKey = options.productKey;
    const ra = options.retryAfterSeconds;
    this.retryAfterSeconds =
      ra !== undefined && Number.isSafeInteger(ra) && ra > 0 ? Math.min(ra, 86_400) : undefined;
  }
}

export function toErrorEnvelope(err: AppError, requestId: string): ErrorEnvelope {
  const body: ErrorBody = { code: err.code, message: err.message, retryable: err.retryable };
  if (err.details !== undefined) body.details = err.details;
  if (err.productKey !== undefined) body.productKey = err.productKey;
  return { error: body, requestId };
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
