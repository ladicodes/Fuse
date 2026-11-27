import type { FastifyReply, FastifyRequest } from "fastify";
import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";
import type { AppConfig } from "./config/env.js";
import { REDACTED, redactString, redactValue } from "./shared/redact.js";

/**
 * Structured JSON logging (pino). Defense in depth against credential leakage:
 * - Request serializer logs only method, redacted URL, request id and remote address.
 *   Headers and bodies are never logged.
 * - `redact` paths strip credential headers if any code path logs them anyway.
 * - The `log` formatter deep-scans every log object for credential-shaped strings and
 *   sensitive key names (shared/redact.ts).
 */
export function loggerOptions(config: Pick<AppConfig, "log" | "env">): LoggerOptions {
  return {
    level: config.log.level,
    base: { service: "fuse-api", env: config.env },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: "message",
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'req.headers["x-api-key"]',
        "headers.authorization",
        "headers.cookie",
        "*.apiKey",
        "*.token",
        "*.sessionToken",
      ],
      censor: REDACTED,
    },
    formatters: {
      level: (label) => ({ level: label }),
      log: (object) => redactValue(object) as Record<string, unknown>,
    },
    // Serializers must never throw: an exception inside pino would crash the process.
    serializers: {
      req: (request: FastifyRequest) => ({
        id: request.id,
        method: request.method,
        url: typeof request.url === "string" ? redactString(request.url) : undefined,
        remoteAddress: request.ip,
      }),
      res: (reply: FastifyReply) => ({ statusCode: reply.statusCode }),
      err: (error: unknown) => {
        if (!(error instanceof Error)) {
          return { type: typeof error, message: redactString(String(error)) };
        }
        return {
          type: error.name,
          message: redactString(error.message),
          stack: error.stack === undefined ? undefined : redactString(error.stack),
          code: (error as { code?: unknown }).code,
        };
      },
    },
  };
}

export function createLogger(config: Pick<AppConfig, "log" | "env">, destination?: DestinationStream): Logger {
  return destination === undefined ? pino(loggerOptions(config)) : pino(loggerOptions(config), destination);
}
