import type { FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import { API_KEY_TOKEN_PREFIX, SESSION_TOKEN_PREFIX } from "../shared/credentials.js";
import { AppError } from "../shared/errors.js";
import type { AgentPrincipal, Principal, UserPrincipal } from "../modules/auth/principal.js";
import type { AuthService } from "../modules/auth/service.js";
import type { ApiKeyService } from "../modules/api-keys/service.js";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | undefined;
  }
}

/**
 * Extracts a bearer credential. Only the Authorization header is accepted: credentials in
 * query strings end up in proxy and access logs, so they are never read from there.
 */
export function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (header === undefined) {
    return undefined;
  }
  const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
  if (match?.[1] === undefined) {
    throw new AppError("INVALID_CREDENTIALS", "Authorization header must be 'Bearer <token>'");
  }
  return match[1];
}

export interface AuthGuards {
  /** Requires a user session. Agent API keys are rejected before any lookup. */
  requireUser: preHandlerAsyncHookHandler;
  /** Requires an agent API key. User sessions are rejected before any lookup. */
  requireAgent: preHandlerAsyncHookHandler;
  /** Accepts either credential type (read endpoints whose scope depends on the principal). */
  requireAny: preHandlerAsyncHookHandler;
  /**
   * Authenticates a user session on demand, for routes where only some inputs need a session
   * (e.g. wallet linking). Routes that never need one (sign-in) never evaluate credentials, so
   * a stale token attached by a client cannot block signing in again.
   */
  authenticateUser: (request: FastifyRequest) => Promise<UserPrincipal>;
}

export function createAuthGuards(auth: AuthService, apiKeys: ApiKeyService): AuthGuards {
  const authenticateUser = async (request: FastifyRequest): Promise<UserPrincipal> => {
    const token = bearerToken(request);
    if (token === undefined) {
      throw new AppError("UNAUTHENTICATED", "Authentication required");
    }
    if (token.startsWith(API_KEY_TOKEN_PREFIX)) {
      throw new AppError("WRONG_PRINCIPAL_TYPE", "This endpoint requires a user session, not an agent API key");
    }
    if (!token.startsWith(SESSION_TOKEN_PREFIX)) {
      throw new AppError("INVALID_CREDENTIALS", "Unrecognized credential");
    }
    const principal = await auth.authenticateSession(token);
    request.principal = principal;
    return principal;
  };

  const authenticateAgent = async (request: FastifyRequest): Promise<void> => {
    const token = bearerToken(request);
      if (token === undefined) {
        throw new AppError("UNAUTHENTICATED", "Authentication required");
      }
      if (token.startsWith(SESSION_TOKEN_PREFIX)) {
        throw new AppError("WRONG_PRINCIPAL_TYPE", "This endpoint requires an agent API key, not a user session");
      }
      if (!token.startsWith(API_KEY_TOKEN_PREFIX)) {
        throw new AppError("INVALID_CREDENTIALS", "Unrecognized credential");
      }
      request.principal = await apiKeys.authenticate(token);
  };

  return {
    authenticateUser,
    requireUser: async (request) => {
      await authenticateUser(request);
    },
    requireAgent: authenticateAgent,
    requireAny: async (request) => {
      const token = bearerToken(request);
      if (token?.startsWith(API_KEY_TOKEN_PREFIX) === true) {
        await authenticateAgent(request);
      } else {
        await authenticateUser(request);
      }
    },
  };
}

export function userOf(request: FastifyRequest): UserPrincipal {
  const principal = request.principal;
  if (principal?.type !== "user") {
    throw new AppError("UNAUTHENTICATED", "Authentication required");
  }
  return principal;
}

export function agentOf(request: FastifyRequest): AgentPrincipal {
  const principal = request.principal;
  if (principal?.type !== "agent") {
    throw new AppError("UNAUTHENTICATED", "Authentication required");
  }
  return principal;
}
