import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as z from "zod";

// Starts a session for someone who opened a one-time sign-in link from
// another app (lib/integration-login-links.ts). The session is made by
// Better Auth itself, the same way a password sign-in makes one: a session
// row and the signed session cookie.
//
// The endpoint is server only: it is never on the HTTP router, so only the
// app's own code (app/integrations/sign-in/route.ts) can call it, and only
// after it has accepted a link and checked the account.

export function integrationSessions() {
  return {
    id: "signudoc-integration-sessions",
    endpoints: {
      createIntegrationSession: createAuthEndpoint.serverOnly(
        {
          method: "POST",
          body: z.object({ userId: z.string().min(1) }),
        },
        async (ctx) => {
          const user = await ctx.context.internalAdapter.findUserById(
            ctx.body.userId,
          );

          if (!user?.emailVerified) {
            throw new APIError("UNAUTHORIZED", {
              code: "ACCOUNT_NOT_AVAILABLE",
              message: "This account cannot sign in.",
            });
          }

          const session = await ctx.context.internalAdapter.createSession(
            user.id,
          );

          if (!session) {
            throw new APIError("INTERNAL_SERVER_ERROR", {
              code: "FAILED_TO_CREATE_SESSION",
              message: "Could not start a session.",
            });
          }

          await setSessionCookie(ctx, { session, user });

          return ctx.json({ userId: user.id });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
