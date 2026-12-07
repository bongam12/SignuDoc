import { NextResponse } from "next/server";

import { getAuth, getAuthSessionFromHeaders } from "@/lib/auth/server";
import {
  findLoginLinkAccountById,
  loginLinkRefusal,
  redeemLoginLink,
} from "@/lib/integration-login-links";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { logRouteError, logSecurityEvent } from "@/lib/security/logging";
import {
  getClientIpAddress,
  getClientIpHeaderNames,
  getRequestPathname,
  getRequestUserAgent,
} from "@/lib/security/request";
import { recordSystemAuditEvent } from "@/lib/services/system-audit";
import { getSettings } from "@/lib/settings";
import { needsTwoFactorSetup, usesTwoFactor } from "@/lib/sign-in-security";
import { escapeHtml } from "@/lib/utils/html";

// Opens a one-time sign-in link made by the integration API
// (api/integrations/login-links). A good link starts a normal session and
// goes on to the page it names; anything else gets one plain page that
// says nothing about why.
//
// Two-step sign-in is never skipped: someone who uses it, or whom the
// install requires to set it up, is sent to the sign-in page instead,
// unless they are already signed in here as themselves.

// Attempts from one address per minute. A token is 32 random bytes, so this
// only keeps the page from being used to load the database.
const ATTEMPTS_PER_MINUTE = 30;

const EXPIRED_MESSAGE =
  "This sign-in link has expired. Go back to TMA HQ and open SignuDoc again.";

function expiredPage(status = 400) {
  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex">',
    "<title>Sign-in link expired</title>",
    "</head>",
    "<body>",
    `<p>${escapeHtml(EXPIRED_MESSAGE)}</p>`,
    "</body>",
    "</html>",
  ].join("");

  return new NextResponse(html, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "no-referrer",
    },
    status,
  });
}

function redirectTo(path: string, request: Request) {
  const response = NextResponse.redirect(new URL(path, request.url), 303);

  response.headers.set("Cache-Control", "no-store");
  // The token in this page's address is used up, but it is still not sent
  // on to the next page.
  response.headers.set("Referrer-Policy", "no-referrer");

  return response;
}

/**
 * Only what the session itself records: the visitor's address and browser.
 * The request's cookies are left behind, so an old session cookie in the
 * browser plays no part in starting the new one.
 */
function sessionHeaders(request: Request): Headers {
  const headers = new Headers();

  for (const name of [...getClientIpHeaderNames(), "user-agent"]) {
    const value = request.headers.get(name);

    if (value) {
      headers.set(name, value);
    }
  }

  return headers;
}

export async function GET(request: Request) {
  const ipAddress = getClientIpAddress(request.headers);
  const userAgent = getRequestUserAgent(request.headers);
  const token = new URL(request.url).searchParams.get("token") ?? "";

  try {
    const ration = await consumeRateLimit({
      key: `integration-sign-in:${ipAddress ?? "unknown"}`,
      limit: ATTEMPTS_PER_MINUTE,
      windowMs: 60 * 1000,
    });

    if (!ration.allowed) {
      return expiredPage(429);
    }

    const link = await redeemLoginLink(token);

    if (!link) {
      logSecurityEvent("warn", {
        category: "integration_sign_in_rejected",
        ipAddress,
        message: "A one-time sign-in link was missing, used or expired.",
        path: getRequestPathname(request),
      });

      return expiredPage();
    }

    const account = await findLoginLinkAccountById(link.userId);

    if (loginLinkRefusal(account) !== null || !account) {
      logSecurityEvent("warn", {
        category: "integration_sign_in_rejected",
        ipAddress,
        message:
          "A one-time sign-in link was for an account that can't sign in.",
        path: getRequestPathname(request),
        userId: link.userId,
      });

      return expiredPage();
    }

    if (
      usesTwoFactor(account) ||
      (await needsTwoFactorSetup(await getSettings(), account))
    ) {
      const current = await getAuthSessionFromHeaders(request.headers).catch(
        () => null,
      );

      return redirectTo(
        current?.user.id === account.id ? link.nextPath : "/login",
        request,
      );
    }

    const { headers } = await getAuth().api.createIntegrationSession({
      body: { userId: account.id },
      headers: sessionHeaders(request),
      returnHeaders: true,
    });

    try {
      await recordSystemAuditEvent({
        actorEmail: account.email,
        actorUserId: account.id,
        event: "sign_in_succeeded",
        ipAddress,
        metadata: {
          method: "integration_link",
          ...(link.source ? { source: link.source } : {}),
        },
        targetUserId: account.id,
        userAgent,
      });
    } catch (error) {
      // A sign-in is never undone because its record could not be written,
      // as with every other sign-in (auth/sign-in-events.ts).
      logSecurityEvent("error", {
        category: "sign_in_audit_failure",
        message: 'Could not record "sign_in_succeeded" in the audit trail.',
        metadata: { error: error instanceof Error ? error.message : "unknown" },
        userId: account.id,
      });
    }

    const response = redirectTo(link.nextPath, request);

    // The session cookie Better Auth set. The nextCookies plugin also hands
    // it to Next.js, which adds the same cookie again; that is harmless.
    for (const cookie of headers.getSetCookie()) {
      response.headers.append("Set-Cookie", cookie);
    }

    return response;
  } catch (error) {
    logRouteError(error, {
      category: "integration_sign_in_failure",
      ipAddress,
      message: "Unexpected failure while opening a one-time sign-in link.",
      path: getRequestPathname(request),
    });

    return expiredPage(500);
  }
}
