import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import {
  type ErrorCode,
  type FieldError,
  makeProblem,
  PROBLEM_CONTENT_TYPE,
  type ProblemDetails,
  zodToFieldErrors,
} from "@guardops/shared";

/** Throw this from services to return a specific problem code. */
export class AppProblem extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly detail?: string,
    /** Extra plain-words reasons (e.g. every schedule conflict), shown next to the form. */
    readonly errors?: FieldError[],
  ) {
    super(detail ?? code);
  }
}

const STATUS_TO_CODE: Partial<Record<number, ErrorCode>> = {
  [HttpStatus.BAD_REQUEST]: "VALIDATION_FAILED",
  [HttpStatus.UNAUTHORIZED]: "UNAUTHENTICATED",
  [HttpStatus.FORBIDDEN]: "FORBIDDEN",
  [HttpStatus.NOT_FOUND]: "NOT_FOUND",
  [HttpStatus.CONFLICT]: "CONFLICT",
  [HttpStatus.TOO_MANY_REQUESTS]: "RATE_LIMITED",
  [HttpStatus.SERVICE_UNAVAILABLE]: "SERVICE_UNAVAILABLE",
};

/**
 * Every error leaves the API as RFC 9457 application/problem+json (spec §16).
 * Stack traces and internal messages are logged, never sent to the client.
 */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger("ProblemFilter");

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<FastifyRequest>();
    const reply = ctx.getResponse<FastifyReply>();
    const requestId = String(req.id);
    const base = { requestId, instance: req.url };

    let problem: ProblemDetails;
    if (exception instanceof AppProblem) {
      problem = makeProblem(exception.code, {
        ...base,
        ...(exception.detail && { detail: exception.detail }),
        ...(exception.errors && { errors: exception.errors }),
      });
    } else if (exception instanceof ZodError) {
      problem = makeProblem("VALIDATION_FAILED", { ...base, errors: zodToFieldErrors(exception) });
    } else if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = STATUS_TO_CODE[status] ?? (status >= 500 ? "INTERNAL" : "VALIDATION_FAILED");
      problem = makeProblem(code, { ...base, status });
    } else {
      this.logger.error({ err: exception, requestId }, "Unhandled error");
      problem = makeProblem("INTERNAL", base);
    }

    if (problem.status >= 500 && !(exception instanceof AppProblem)) {
      this.logger.error({ err: exception, requestId }, problem.title);
    }

    void reply.status(problem.status).header("content-type", PROBLEM_CONTENT_TYPE).send(problem);
  }
}
