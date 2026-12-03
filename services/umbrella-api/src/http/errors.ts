import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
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
    return reply.status(appError.status).send(toErrorEnvelope(appError, req.id));
  });
}
