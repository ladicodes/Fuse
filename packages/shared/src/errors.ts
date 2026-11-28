/**
 * Stable, machine-readable API error codes.
 *
 * These codes are part of the public API contract (docs/API_CONTRACT.md). Clients and the SDK
 * branch on `code`, never on `message`. Codes may be added; existing codes must not be renamed
 * or change meaning.
 */
export const ErrorCodes = {
  // Request shape
  VALIDATION_ERROR: { status: 400, description: "Request failed schema validation" },
  INVALID_REQUEST_BODY: { status: 400, description: "Request body could not be parsed" },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, description: "Content-Type is not supported" },
  PAYLOAD_TOO_LARGE: { status: 413, description: "Request body exceeds the configured limit" },

  // Authentication
  UNAUTHENTICATED: { status: 401, description: "No valid credentials were supplied" },
  INVALID_CREDENTIALS: { status: 401, description: "The supplied credentials are not valid" },
  SESSION_EXPIRED: { status: 401, description: "The session has expired or was revoked" },
  API_KEY_EXPIRED: { status: 401, description: "The API key has expired" },
  API_KEY_REVOKED: { status: 401, description: "The API key has been revoked" },
  CHALLENGE_NOT_FOUND: { status: 401, description: "The wallet challenge does not exist" },
  CHALLENGE_EXPIRED: { status: 401, description: "The wallet challenge has expired" },
  CHALLENGE_ALREADY_USED: { status: 401, description: "The wallet challenge was already used" },
  INVALID_SIGNATURE: { status: 401, description: "The signature does not verify for the challenge" },

  // Authorization
  FORBIDDEN: { status: 403, description: "The principal lacks permission for this action" },
  WRONG_PRINCIPAL_TYPE: {
    status: 403,
    description: "This endpoint does not accept the supplied credential type",
  },
  AGENT_DISABLED: { status: 403, description: "The agent is disabled for API access" },
  CHALLENGE_PRINCIPAL_MISMATCH: {
    status: 403,
    description: "The wallet challenge was issued to a different principal",
  },

  // Resources
  NOT_FOUND: { status: 404, description: "The resource does not exist or is not accessible" },
  ROUTE_NOT_FOUND: { status: 404, description: "No route matches the request" },

  // Conflicts
  CONFLICT: { status: 409, description: "The request conflicts with current state" },
  WALLET_ALREADY_LINKED: { status: 409, description: "The wallet is already linked to a user" },
  PUBLIC_KEY_IN_USE: { status: 409, description: "The public key is already in use" },
  AGENT_NAME_TAKEN: { status: 409, description: "An agent with this name already exists" },
  MEMBER_ALREADY_EXISTS: { status: 409, description: "The user is already a member" },
  LAST_OWNER: { status: 409, description: "An organization must retain at least one owner" },
  API_KEY_LIMIT_REACHED: { status: 409, description: "The agent has too many active API keys" },
  API_KEY_NOT_ACTIVE: { status: 409, description: "The API key is revoked or expired" },
  IDEMPOTENCY_CONFLICT: {
    status: 409,
    description: "The idempotency key was already used with different payment parameters",
  },
  AGENT_SIGNER_NOT_BOUND: { status: 409, description: "The agent has no verified signer key" },
  VAULT_NOT_ACTIVE: { status: 409, description: "The vault's creation has not been confirmed on-chain" },
  INVALID_STATE: { status: 409, description: "The operation is not allowed in the resource's current state" },
  PREPARED_TRANSACTION_EXPIRED: {
    status: 409,
    description: "The prepared transaction's blockhash expired; prepare it again",
  },

  // Transaction integrity
  TRANSACTION_SIGNATURE_INVALID: {
    status: 400,
    description: "The signature does not verify for the prepared transaction message",
  },
  TRANSACTION_MESSAGE_MISMATCH: {
    status: 400,
    description: "The signed transaction differs from the transaction Fuse prepared",
  },
  CHAIN_ACCOUNT_INVALID: { status: 422, description: "A referenced Solana account is missing or of the wrong type" },

  // Security engine and research (Part 4)
  RESEARCH_URL_REJECTED: { status: 422, description: "The URL is not an allowed public https destination" },
  RESEARCH_NOT_CONFIGURED: { status: 503, description: "Live external research is not configured on this server" },
  RESEARCH_UNAVAILABLE: { status: 503, description: "The external research provider failed or timed out" },

  // Platform
  RATE_LIMITED: { status: 429, description: "Too many requests" },
  SERVICE_UNAVAILABLE: { status: 503, description: "A required dependency is unavailable" },
  CHAIN_UNAVAILABLE: { status: 503, description: "The Solana RPC is unavailable; no transaction was sent" },
  INTERNAL_ERROR: { status: 500, description: "An unexpected error occurred" },
} as const satisfies Record<string, { status: number; description: string }>;

export type ErrorCode = keyof typeof ErrorCodes;

export function httpStatusForErrorCode(code: ErrorCode): number {
  return ErrorCodes[code].status;
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ErrorCodes, value);
}
