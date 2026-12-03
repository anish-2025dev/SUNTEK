import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import pg from 'pg';
import { ZodError } from 'zod';
import { AppError, toErrorEnvelope } from '@suntek/contracts';

/** Renders every failure as the V4 §9 envelope. Validation details never echo input values. */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((req, reply) => {
    const err = new AppError('NOT_FOUND', 'Route not found');
    return reply.status(err.status).send(toErrorEnvelope(err, req.id));
  });

  app.setErrorHandler((error: FastifyError | Error, req, reply) => {
    let appError: AppError;
    if (error instanceof AppError) {
      appError = error;
    } else if (hasZodFastifySchemaValidationErrors(error)) {
      appError = new AppError('VALIDATION_ERROR', 'Request validation failed', {
        details: {
          issues: error.validation.map((v) => ({
            path: v.instancePath || '/',
            message: v.message ?? 'invalid',
          })),
        },
      });
    } else if (error instanceof ZodError) {
      appError = new AppError('VALIDATION_ERROR', 'Request validation failed', {
        details: {
          issues: error.issues.map((i) => ({ path: `/${i.path.join('/')}`, message: i.message })),
        },
      });
    } else if (error instanceof pg.DatabaseError) {
      appError = fromDatabaseError(error);
      if (appError.code === 'INTERNAL' || appError.code === 'DEPENDENCY_UNAVAILABLE') {
        req.log.error({ err: error, sqlState: error.code }, 'database error');
      }
    } else {
      const fe = error as FastifyError;
      if (fe.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        appError = new AppError('PAYLOAD_TOO_LARGE', 'Request body too large');
      } else if (fe.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
        appError = new AppError('UNSUPPORTED_MEDIA_TYPE', 'Unsupported content type');
      } else if (fe.statusCode === 400) {
        appError = new AppError('VALIDATION_ERROR', 'Malformed request');
      } else {
        req.log.error({ err: error }, 'unhandled error');
        appError = new AppError('INTERNAL', 'Internal error');
      }
    }
    if (appError.retryAfterSeconds !== undefined) {
      void reply.header('retry-after', String(appError.retryAfterSeconds));
    }
    return reply.status(appError.status).send(toErrorEnvelope(appError, req.id));
  });
}

/**
 * Maps PostgreSQL SQLSTATEs to the envelope. Constraint names and values are never echoed: they
 * reveal schema details and may contain user input.
 */
export function fromDatabaseError(error: pg.DatabaseError): AppError {
  switch (error.code) {
    case '23505':
      return new AppError('CONFLICT', 'A resource with the same unique key already exists');
    case '23503':
      return new AppError('VALIDATION_ERROR', 'A referenced resource does not exist');
    case '23502':
    case '23514':
    case '22P02':
    case '22003':
    case '22007':
    case '22008':
      return new AppError('VALIDATION_ERROR', 'Request violates a data constraint');
    case '40001':
    case '40P01':
    case '55P03':
      return new AppError('CONFLICT', 'Concurrent update; retry the request', { retryable: true });
    case '57014':
      return new AppError('DEPENDENCY_UNAVAILABLE', 'Database statement timed out');
    default:
      return new AppError('INTERNAL', 'Internal error');
  }
}
