import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { Response } from 'express';
import { DomainError, DomainErrorCode } from '../../domain/errors';

const STATUS_BY_CODE: Record<DomainErrorCode, number> = {
  VALIDATION: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INSUFFICIENT_STOCK: 422,
  BOM_CYCLE: 422,
  FORECAST_UNAVAILABLE: 503,
};

interface PgError {
  code?: string;
  constraint?: string;
}

/** SQLSTATEs that mean "the database refused this input", mapped to client errors. */
const PG_ERRORS: Record<string, { status: number; code: string; message: string }> = {
  '23505': { status: 409, code: 'CONFLICT', message: 'Unique constraint violated' },
  '23P01': {
    status: 409,
    code: 'CONFLICT',
    message: 'Overlapping validity period (exclusion constraint)',
  },
  '23503': {
    status: 404,
    code: 'NOT_FOUND',
    message: 'Referenced product or warehouse does not exist',
  },
  '23514': { status: 422, code: 'CONSTRAINT_VIOLATION', message: 'Check constraint violated' },
  '22P02': { status: 400, code: 'VALIDATION', message: 'Malformed identifier or number' },
  '22003': { status: 400, code: 'VALIDATION', message: 'Number out of range' },
};

/** Central error handling: one JSON error shape, domain + PostgreSQL errors mapped to statuses. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.translate(exception);
    if (status >= 500 && status !== 503) {
      this.logger.error(exception instanceof Error ? exception.stack : exception);
    }
    response.status(status).json({ error: body });
  }

  private translate(exception: unknown): {
    status: number;
    body: { code: string; message: unknown; details?: unknown };
  } {
    if (exception instanceof DomainError) {
      return {
        status: STATUS_BY_CODE[exception.code],
        body: { code: exception.code, message: exception.message, details: exception.details },
      };
    }
    if (exception instanceof HttpException) {
      const payload = exception.getResponse();
      const object =
        typeof payload === 'string' ? { message: payload } : (payload as Record<string, unknown>);
      return {
        status: exception.getStatus(),
        body: {
          code: (object.code as string) ?? exception.name,
          message: object.message,
          details: object.details,
        },
      };
    }
    const pg = exception as PgError;
    const mapped = pg?.code ? PG_ERRORS[pg.code] : undefined;
    if (mapped) {
      return {
        status: mapped.status,
        body: {
          code: mapped.code,
          message: pg.constraint ? `${mapped.message}: ${pg.constraint}` : mapped.message,
        },
      };
    }
    return { status: 500, body: { code: 'INTERNAL', message: 'Internal server error' } };
  }
}
