import { NextResponse } from "next/server";
import { z } from "zod";

import { identifyIntegrationCaller } from "@/lib/integrations";
import {
  createLoginLink,
  findLoginLinkAccountByEmail,
  LOGIN_LINK_SECONDS,
  loginLinkRefusal,
  sanitizeNextPath,
} from "@/lib/integration-login-links";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { resolveAppUrl } from "@/lib/utils/env";

// A one-time sign-in link for someone the other app has already signed in
// (lib/integration-login-links.ts has the rules). The other app opens the
// returned url in the person's browser within 60 seconds; it signs them in
// here and takes them to `next`.
//
// application/json: { email, next?, source? }
//
// - `next` is a path on this site, like "/envelopes/…/signers". Anything
//   else (a full address, "//host") is ignored and the dashboard is used.
// - `source` names the other app in the audit trail ("TMA HQ").
// - The account must exist (404), be verified and not be closing (422).

const bodySchema = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  next: z.string().max(2000).optional(),
  source: z.string().max(200).optional(),
});

// Links for one address, and for the key as a whole, per minute.
const LINKS_PER_ADDRESS = 10;
const LINKS_PER_MINUTE = 120;
const RATE_WINDOW_MS = 60 * 1000;

export async function POST(request: Request) {
  const caller = identifyIntegrationCaller(
    request.headers.get("authorization"),
  );

  if (caller === "disabled") {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  if (caller === "denied") {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));

  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid request." },
      { status: 400 },
    );
  }

  const { email, next, source } = parsed.data;

  try {
    for (const limit of [
      { key: `integration-login-link:${email}`, limit: LINKS_PER_ADDRESS },
      { key: "integration-login-link:all", limit: LINKS_PER_MINUTE },
    ]) {
      const decision = await consumeRateLimit({
        ...limit,
        windowMs: RATE_WINDOW_MS,
      });

      if (!decision.allowed) {
        return NextResponse.json(
          { error: "Too many sign-in links. Try again in a minute." },
          {
            headers: { "Retry-After": String(decision.retryAfterSeconds) },
            status: 429,
          },
        );
      }
    }

    const account = await findLoginLinkAccountByEmail(email);
    const refusal = loginLinkRefusal(account);

    if (refusal === "missing" || !account) {
      return NextResponse.json(
        { error: `No SignuDoc account for ${email}.` },
        { status: 404 },
      );
    }

    if (refusal === "unverified") {
      return NextResponse.json(
        {
          error: `The SignuDoc account for ${email} has not verified its email.`,
        },
        { status: 422 },
      );
    }

    if (refusal === "closed") {
      return NextResponse.json(
        { error: `The SignuDoc account for ${email} is being closed.` },
        { status: 422 },
      );
    }

    const link = await createLoginLink({
      nextPath: sanitizeNextPath(next),
      source: source ?? null,
      userId: account.id,
    });
    const url = new URL(
      "/integrations/sign-in",
      resolveAppUrl() ?? new URL(request.url).origin,
    );

    url.searchParams.set("token", link.token);

    return NextResponse.json(
      {
        expiresAt: link.expiresAt,
        expiresIn: LOGIN_LINK_SECONDS,
        url: url.toString(),
      },
      { headers: { "Cache-Control": "no-store" }, status: 201 },
    );
  } catch (error) {
    logRouteError(error, {
      category: "integration_login_link_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while making a one-time sign-in link.",
      path: getRequestPathname(request),
    });

    return NextResponse.json(
      { error: "Unable to make a sign-in link." },
      { status: 500 },
    );
  }
}
