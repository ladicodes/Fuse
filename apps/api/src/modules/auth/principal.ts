/**
 * Authenticated principals. There are exactly two credential types and they are never
 * interchangeable (docs/ARCHITECTURE.md §6):
 *
 * - `user`: a human authenticated by wallet signature, holding a session token. Users administer
 *   organizations, agents and credentials.
 * - `agent`: an autonomous agent authenticated by an agent API key. Agents can act only as
 *   themselves; they can never manage credentials, agents or organizations.
 */
export interface UserPrincipal {
  type: "user";
  userId: string;
  sessionId: string;
  walletAddress: string;
}

export interface AgentPrincipal {
  type: "agent";
  agentId: string;
  organizationId: string;
  apiKeyId: string;
}

export type Principal = UserPrincipal | AgentPrincipal;

export type AuditActor =
  | { type: "user"; id: string }
  | { type: "agent"; id: string }
  | { type: "system" }
  | { type: "anonymous" };

export function actorOf(principal: Principal | undefined): AuditActor {
  if (principal === undefined) {
    return { type: "anonymous" };
  }
  return principal.type === "user" ? { type: "user", id: principal.userId } : { type: "agent", id: principal.agentId };
}
