import type { ApiErrorBody, ApiErrorDetail, ErrorCode } from "@fuse/shared";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from "fastify-type-provider-zod";
import { AppError } from "../shared/errors.js";

/**
 * Centralized error handling. Every error leaves the API in the same envelope:
 *   { "error": { "code", "message", "requestId", "details"? } }
 *
 * Only AppError messages and validation issue summaries are returned to clients. Any other
 * error is reported as INTERNAL_ERROR with a generic message; stack traces and internal
 * messages are logged (redacted) but never returned, in any environment.
 */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((rawError: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const { statusCode, body } = toErrorResponse(rawError, request.id);
    if (statusCode >= 500) {
      request.log.error({ err: rawError, code: body.code }, "request failed");
    } else {
      request.log.info({ code: body.code, statusCode }, "request rejected");
    }
    return reply.status(statusCode).send({ error: body });
  });

  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({
      error: { code: "ROUTE_NOT_FOUND", message: `Route ${request.method} ${request.url.split("?")[0] ?? ""} not found`, requestId: request.id },
    }),
  );
}

export function toErrorResponse(rawError: unknown, requestId: string): { statusCode: number; body: ApiErrorBody } {
  const build = (statusCode: number, code: ErrorCode, message: string, details?: ApiErrorDetail[]) => ({
    statusCode,
    body: details === undefined ? { code, message, requestId } : { code, message, requestId, details },
  });

  if (rawError instanceof AppError) {
    return build(rawError.statusCode, rawError.code, rawError.message, rawError.details);
  }

  if (hasZodFastifySchemaValidationErrors(rawError)) {
    const context = (rawError as { validationContext?: string }).validationContext ?? "request";
    const details = rawError.validation.slice(0, 20).map((issue) => ({
      path: [context, ...issue.instancePath.split("/").filter((part) => part.length > 0)].join("."),
      message: issue.message ?? "Invalid value",
    }));
    return build(400, "VALIDATION_ERROR", "Request validation failed", details);
  }

  if (isResponseSerializationError(rawError)) {
    // A handler produced a body that does not match its declared response schema. Never leak it.
    return build(500, "INTERNAL_ERROR", "An unexpected error occurred");
  }

  const fastifyError = rawError as Partial<FastifyError> | null;
  const code = fastifyError?.code;
  switch (code) {
    case "FST_ERR_CTP_BODY_TOO_LARGE":
      return build(413, "PAYLOAD_TOO_LARGE", "Request body exceeds the configured size limit");
    case "FST_ERR_CTP_INVALID_MEDIA_TYPE":
      return build(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type is not supported; use application/json");
    case "FST_ERR_CTP_EMPTY_JSON_BODY":
    case "FST_ERR_CTP_INVALID_JSON_BODY":
    case "FST_ERR_CTP_INVALID_CONTENT_LENGTH":
      return build(400, "INVALID_REQUEST_BODY", "Request body is not valid JSON");
    default:
      break;
  }
  if (rawError instanceof SyntaxError && fastifyError?.statusCode === 400) {
    return build(400, "INVALID_REQUEST_BODY", "Request body is not valid JSON");
  }
  if (fastifyError?.statusCode === 429) {
    return build(429, "RATE_LIMITED", "Too many requests; retry later");
  }
  if (typeof fastifyError?.statusCode === "number" && fastifyError.statusCode >= 400 && fastifyError.statusCode < 500) {
    // Other framework-level client errors (e.g. malformed URL). Generic message, no internals.
    return build(400, "INVALID_REQUEST_BODY", "The request could not be processed");
  }
  return build(500, "INTERNAL_ERROR", "An unexpected error occurred");
}
