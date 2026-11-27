import { z } from "zod";
import type { RouteContext, ZodApp } from "../../app-types.js";
import { userOf } from "../../plugins/authentication.js";
import { authRateLimit } from "../../plugins/security.js";
import { base58Signature, displayName, envelope, signerAddress, standardErrors, toIso, uuid } from "../../shared/schemas.js";
import { challengeSchema, roleSchema, userSchema, userView, walletSchema, walletView } from "../../shared/views.js";

const challengeBody = z.object({
  action: z.enum(["sign_in", "link_wallet"]).default("sign_in"),
  address: signerAddress,
});

const verifyBody = z.object({
  action: z.enum(["sign_in", "link_wallet"]).default("sign_in"),
  challengeId: uuid,
  signature: base58Signature,
});

const sessionSchema = z.object({
  token: z.string().describe("Bearer session token (fuse_sess_…). Shown once; store securely."),
  tokenType: z.literal("Bearer"),
  expiresAt: z.string(),
});

const verifyResponse = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("sign_in"),
    session: sessionSchema,
    user: userSchema,
    isNewUser: z.boolean(),
  }),
  z.object({ action: z.literal("link_wallet"), wallet: walletSchema }),
]);

const meSchema = z.object({
  user: userSchema,
  wallets: z.array(walletSchema),
  memberships: z.array(z.object({ organizationId: z.uuid(), organizationName: z.string(), role: roleSchema })),
  session: z.object({ id: z.uuid(), walletAddress: z.string(), expiresAt: z.string() }),
});

export function registerAuthRoutes(app: ZodApp, ctx: RouteContext): void {
  const { services, guards, config } = ctx;

  app.post(
    "/api/v1/auth/wallet/challenge",
    {
      schema: {
        tags: ["auth"],
        summary: "Issue a signed-message wallet challenge",
        description:
          "Returns a Sign-In-With-Solana style message bound to this domain, cluster, action, nonce and expiry. " +
          "`sign_in` is anonymous; `link_wallet` requires a user session.",
        body: challengeBody,
        response: { 201: envelope(challengeSchema), ...standardErrors },
      },
      config: authRateLimit(config),
    },
    async (request, reply) => {
      // sign_in never evaluates credentials; link_wallet requires a valid session.
      const actor = request.body.action === "link_wallet" ? await guards.authenticateUser(request) : undefined;
      const challenge = await services.auth.issueChallenge({
        action: request.body.action,
        address: request.body.address,
        actor,
        requestId: request.id,
      });
      return reply.status(201).send({
        data: { ...challenge, issuedAt: toIso(challenge.issuedAt), expiresAt: toIso(challenge.expiresAt) },
      });
    },
  );

  app.post(
    "/api/v1/auth/wallet/verify",
    {
      schema: {
        tags: ["auth"],
        summary: "Verify a signed wallet challenge",
        description:
          "Consumes the challenge (single-use, even on failure) and verifies the Ed25519 signature over the stored message. " +
          "`sign_in` returns a session token; `link_wallet` (requires session) links the wallet to the current user.",
        body: verifyBody,
        response: { 200: envelope(verifyResponse), ...standardErrors },
      },
      config: authRateLimit(config),
    },
    async (request) => {
      const { action, challengeId, signature } = request.body;
      if (action === "link_wallet") {
        const actor = await guards.authenticateUser(request);
        const wallet = await services.auth.linkWallet({ actor, challengeId, signature, requestId: request.id });
        return { data: { action: "link_wallet" as const, wallet: walletView(wallet) } };
      }
      const session = await services.auth.signIn({ challengeId, signature, requestId: request.id });
      return {
        data: {
          action: "sign_in" as const,
          session: { token: session.token, tokenType: "Bearer" as const, expiresAt: toIso(session.expiresAt) },
          user: userView(session.user),
          isNewUser: session.isNewUser,
        },
      };
    },
  );

  app.get(
    "/api/v1/auth/me",
    {
      schema: {
        tags: ["auth"],
        summary: "Current user, verified wallets and organization memberships",
        security: [{ userSession: [] }],
        response: { 200: envelope(meSchema), ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => {
      const me = await services.auth.currentUser(userOf(request));
      return {
        data: {
          user: userView(me.user),
          wallets: me.wallets.map(walletView),
          memberships: me.memberships,
          session: { id: me.session.id, walletAddress: me.session.walletAddress, expiresAt: toIso(me.session.expiresAt) },
        },
      };
    },
  );

  app.patch(
    "/api/v1/auth/me",
    {
      schema: {
        tags: ["auth"],
        summary: "Update the current user's profile",
        security: [{ userSession: [] }],
        body: z.object({ displayName: displayName.nullable() }),
        response: { 200: envelope(userSchema), ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => {
      const user = await services.auth.updateProfile(userOf(request), request.body.displayName, request.id);
      return { data: userView(user) };
    },
  );

  app.post(
    "/api/v1/auth/logout",
    {
      schema: {
        tags: ["auth"],
        summary: "Revoke the current session",
        security: [{ userSession: [] }],
        response: { 200: envelope(z.object({ revoked: z.literal(true) })), ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => {
      await services.auth.logout(userOf(request), request.id);
      return { data: { revoked: true as const } };
    },
  );
}
