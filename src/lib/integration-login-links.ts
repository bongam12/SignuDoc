import { createHash, randomBytes } from "node:crypto";

import { type DbExecutor, getDb, queryOne } from "./db/connection.ts";

// One-time sign-in links for the integration API (lib/integrations.ts).
//
// The other app (an intranet, TMA HQ) has already signed the person in. It
// asks for a link with the API key, opens it in the person's browser, and
// they arrive signed in to SignuDoc without a SignuDoc password:
//
// - A link is for an existing, verified account whose closure has not been
//   asked for. Nobody gets an account this way.
// - The token is 32 random bytes. Only its SHA-256 hash is stored.
// - A link lasts 60 seconds and works once. The statement that accepts it
//   also marks it used, so two requests with the same link cannot both sign
//   in.
// - Where the person goes afterwards is a path on this site, never another
//   site: anything else is replaced with the dashboard.
// - Two-step sign-in is not skipped. Someone who must use it is sent to the
//   normal sign-in page instead (app/integrations/sign-in/route.ts).

export const LOGIN_LINK_SECONDS = 60;
export const DEFAULT_NEXT_PATH = "/dashboard";
const TOKEN_BYTES = 32;
const MAX_NEXT_PATH_LENGTH = 2000;
const MAX_SOURCE_LENGTH = 80;
// Used links are kept a day for looking into problems, then cleared out.
const KEEP_ENDED_SECONDS = 24 * 60 * 60;

export function hashLoginLinkToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newLoginLinkToken(): { token: string; tokenHash: string } {
  const token = randomBytes(TOKEN_BYTES).toString("base64url");

  return { token, tokenHash: hashLoginLinkToken(token) };
}

/**
 * Where to go after signing in: a path on this site ("/envelopes/…"), or
 * the dashboard for anything else. A full address, "//host" (which a
 * browser reads as another site), a backslash (which some browsers read as
 * a slash) or a control character is not a path on this site.
 */
export function sanitizeNextPath(next: unknown): string {
  if (typeof next !== "string") {
    return DEFAULT_NEXT_PATH;
  }

  const path = next.trim();

  if (
    path.length === 0 ||
    path.length > MAX_NEXT_PATH_LENGTH ||
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    // Control characters and whitespace: browsers drop some of them, which
    // can turn "/\t/host" into "//host".
    /[\u0000- \u007f]/.test(path)
  ) {
    return DEFAULT_NEXT_PATH;
  }

  try {
    const base = "https://signudoc.invalid";
    const resolved = new URL(path, base);

    if (resolved.origin !== base) {
      return DEFAULT_NEXT_PATH;
    }

    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return DEFAULT_NEXT_PATH;
  }
}

/** The name the other app gave itself, for the audit trail. */
export function sanitizeSource(source: unknown): string | null {
  if (typeof source !== "string") {
    return null;
  }

  const cleaned = source.replace(/[\u0000-\u001f\u007f]/g, "").trim();

  return cleaned ? cleaned.slice(0, MAX_SOURCE_LENGTH) : null;
}

export type LoginLinkRow = {
  expiresAt: number;
  usedAt: number | null;
};

export type LoginLinkCheck = "expired" | "missing" | "ok" | "used";

/** Whether a stored link may still be used now. Pure, for testing. */
export function checkLoginLink(
  row: LoginLinkRow | null,
  nowSeconds: number,
): LoginLinkCheck {
  if (!row) {
    return "missing";
  }

  if (row.usedAt !== null) {
    return "used";
  }

  return nowSeconds < row.expiresAt ? "ok" : "expired";
}

export type LoginLinkAccount = {
  closureRequested: boolean;
  email: string;
  emailVerified: boolean;
  id: string;
  name: string;
  twoFactorEnabled: boolean;
};

const ACCOUNT_COLUMNS = `
  u.id,
  u.email,
  u.name,
  u."emailVerified" AS "emailVerified",
  coalesce(u."twoFactorEnabled", false) AS "twoFactorEnabled",
  EXISTS (
    SELECT 1 FROM account_closure_requests c WHERE c.user_id = u.id
  ) AS "closureRequested"
`;

export async function findLoginLinkAccountByEmail(
  email: string,
  database: DbExecutor = getDb(),
): Promise<LoginLinkAccount | null> {
  return queryOne<LoginLinkAccount>(
    database,
    `SELECT ${ACCOUNT_COLUMNS} FROM public."user" u WHERE lower(u.email) = lower($1)`,
    [email.trim()],
  );
}

export async function findLoginLinkAccountById(
  userId: string,
  database: DbExecutor = getDb(),
): Promise<LoginLinkAccount | null> {
  return queryOne<LoginLinkAccount>(
    database,
    `SELECT ${ACCOUNT_COLUMNS} FROM public."user" u WHERE u.id = $1`,
    [userId],
  );
}

/** Why an account cannot have a link, or null when it can. */
export function loginLinkRefusal(
  account: LoginLinkAccount | null,
): "closed" | "missing" | "unverified" | null {
  if (!account) {
    return "missing";
  }

  if (!account.emailVerified) {
    return "unverified";
  }

  return account.closureRequested ? "closed" : null;
}

/**
 * Stores a new link for this account and returns its token, the only time
 * the token itself exists.
 */
export async function createLoginLink(
  input: { nextPath: string; source: string | null; userId: string },
  options: { database?: DbExecutor; now?: number } = {},
): Promise<{ expiresAt: number; token: string }> {
  const database = options.database ?? getDb();
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const { token, tokenHash } = newLoginLinkToken();
  const expiresAt = now + LOGIN_LINK_SECONDS;

  await database.query(
    `DELETE FROM integration_login_links WHERE expires_at < $1`,
    [now - KEEP_ENDED_SECONDS],
  );
  await database.query(
    `
      INSERT INTO integration_login_links (
        token_hash, user_id, next_path, source, created_at, expires_at
      )
      VALUES ($1, $2, $3, $4, $5, $6)
    `,
    [
      tokenHash,
      input.userId,
      sanitizeNextPath(input.nextPath),
      sanitizeSource(input.source),
      now,
      expiresAt,
    ],
  );

  return { expiresAt, token };
}

export type UsedLoginLink = {
  nextPath: string;
  source: string | null;
  userId: string;
};

/**
 * Accepts a link once: it must exist, be unused and in date. One statement
 * checks and marks it used, so a second request with the same token, at
 * the same moment or later, finds nothing.
 */
export async function redeemLoginLink(
  token: string,
  options: { database?: DbExecutor; now?: number } = {},
): Promise<UsedLoginLink | null> {
  if (!token || token.length > 200) {
    return null;
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const row = await queryOne<UsedLoginLink>(
    options.database ?? getDb(),
    `
      UPDATE integration_login_links
      SET used_at = $2
      WHERE token_hash = $1
        AND used_at IS NULL
        AND expires_at > $2
      RETURNING user_id AS "userId", next_path AS "nextPath", source
    `,
    [hashLoginLinkToken(token), now],
  );

  return row ? { ...row, nextPath: sanitizeNextPath(row.nextPath) } : null;
}
