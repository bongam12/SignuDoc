import assert from "node:assert/strict";
import { test } from "node:test";

import type { DbExecutor } from "./db/connection.ts";
import {
  checkLoginLink,
  createLoginLink,
  DEFAULT_NEXT_PATH,
  hashLoginLinkToken,
  LOGIN_LINK_SECONDS,
  loginLinkRefusal,
  newLoginLinkToken,
  sanitizeNextPath,
  sanitizeSource,
  redeemLoginLink,
  type LoginLinkAccount,
} from "./integration-login-links.ts";

type StoredLink = {
  created_at: number;
  expires_at: number;
  next_path: string;
  source: string | null;
  token_hash: string;
  used_at: number | null;
  user_id: string;
};

/**
 * Stands in for the integration_login_links table, answering the three
 * statements the module sends the way Postgres would.
 */
function fakeDatabase() {
  const rows = new Map<string, StoredLink>();
  const statements: string[] = [];
  const database = {
    query: async (text: string, values: unknown[] = []) => {
      const sql = text.replace(/\s+/g, " ").trim();

      statements.push(sql);

      if (sql.startsWith("DELETE FROM integration_login_links")) {
        for (const [hash, row] of rows) {
          if (row.expires_at < (values[0] as number)) {
            rows.delete(hash);
          }
        }

        return { rows: [] };
      }

      if (sql.startsWith("INSERT INTO integration_login_links")) {
        const [tokenHash, userId, nextPath, source, createdAt, expiresAt] =
          values as [string, string, string, string | null, number, number];

        rows.set(tokenHash, {
          created_at: createdAt,
          expires_at: expiresAt,
          next_path: nextPath,
          source,
          token_hash: tokenHash,
          used_at: null,
          user_id: userId,
        });

        return { rows: [] };
      }

      if (sql.startsWith("UPDATE integration_login_links")) {
        const [tokenHash, now] = values as [string, number];
        const row = rows.get(tokenHash);

        if (!row || row.used_at !== null || !(row.expires_at > now)) {
          return { rows: [] };
        }

        row.used_at = now;

        return {
          rows: [
            {
              nextPath: row.next_path,
              source: row.source,
              userId: row.user_id,
            },
          ],
        };
      }

      throw new Error(`Unexpected statement: ${sql}`);
    },
  } as unknown as DbExecutor;

  return { database, rows, statements };
}

const NOW = 1_796_000_000;

test("a token is 32 random bytes and only its hash is stored", async () => {
  const first = newLoginLinkToken();
  const second = newLoginLinkToken();

  assert.equal(Buffer.from(first.token, "base64url").length, 32);
  assert.notEqual(first.token, second.token);
  assert.equal(first.tokenHash, hashLoginLinkToken(first.token));
  assert.match(first.tokenHash, /^[0-9a-f]{64}$/);

  const { database, rows } = fakeDatabase();
  const link = await createLoginLink(
    { nextPath: "/envelopes/abc/signers", source: "TMA HQ", userId: "user-1" },
    { database, now: NOW },
  );
  const stored = [...rows.values()];

  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.token_hash, hashLoginLinkToken(link.token));
  assert.ok(!JSON.stringify(stored).includes(link.token));
  assert.equal(stored[0]?.next_path, "/envelopes/abc/signers");
  assert.equal(stored[0]?.source, "TMA HQ");
  assert.equal(link.expiresAt, NOW + LOGIN_LINK_SECONDS);
  assert.equal(LOGIN_LINK_SECONDS, 60);
});

test("a link works once", async () => {
  const { database } = fakeDatabase();
  const { token } = await createLoginLink(
    { nextPath: "/envelopes/abc", source: "TMA HQ", userId: "user-1" },
    { database, now: NOW },
  );

  assert.deepEqual(await redeemLoginLink(token, { database, now: NOW + 5 }), {
    nextPath: "/envelopes/abc",
    source: "TMA HQ",
    userId: "user-1",
  });
  assert.equal(await redeemLoginLink(token, { database, now: NOW + 6 }), null);
});

test("a link lasts 60 seconds", async () => {
  const { database } = fakeDatabase();
  const fresh = await createLoginLink(
    { nextPath: "/dashboard", source: null, userId: "user-1" },
    { database, now: NOW },
  );
  const stale = await createLoginLink(
    { nextPath: "/dashboard", source: null, userId: "user-1" },
    { database, now: NOW },
  );

  assert.notEqual(
    await redeemLoginLink(fresh.token, { database, now: NOW + 59 }),
    null,
  );
  assert.equal(
    await redeemLoginLink(stale.token, { database, now: NOW + 60 }),
    null,
  );
});

test("an unknown, empty or overlong token is refused", async () => {
  const { database, statements } = fakeDatabase();

  await createLoginLink(
    { nextPath: "/dashboard", source: null, userId: "user-1" },
    { database, now: NOW },
  );

  assert.equal(
    await redeemLoginLink(newLoginLinkToken().token, { database, now: NOW }),
    null,
  );

  const before = statements.length;

  assert.equal(await redeemLoginLink("", { database, now: NOW }), null);
  assert.equal(
    await redeemLoginLink("x".repeat(500), { database, now: NOW }),
    null,
  );
  // Neither of the last two reached the database.
  assert.equal(statements.length, before);
});

test("ended links are cleared out a day after they end", async () => {
  const { database, rows } = fakeDatabase();

  await createLoginLink(
    { nextPath: "/dashboard", source: null, userId: "user-1" },
    { database, now: NOW },
  );
  await createLoginLink(
    { nextPath: "/dashboard", source: null, userId: "user-2" },
    { database, now: NOW + 3600 },
  );
  assert.equal(rows.size, 2);

  await createLoginLink(
    { nextPath: "/dashboard", source: null, userId: "user-3" },
    { database, now: NOW + 25 * 3600 },
  );
  assert.deepEqual([...rows.values()].map((row) => row.user_id).sort(), [
    "user-2",
    "user-3",
  ]);
});

test("checkLoginLink: missing, used, expired, ok", () => {
  assert.equal(checkLoginLink(null, NOW), "missing");
  assert.equal(
    checkLoginLink({ expiresAt: NOW + 60, usedAt: NOW }, NOW + 1),
    "used",
  );
  assert.equal(
    checkLoginLink({ expiresAt: NOW, usedAt: null }, NOW),
    "expired",
  );
  assert.equal(
    checkLoginLink({ expiresAt: NOW + 60, usedAt: null }, NOW + 59),
    "ok",
  );
});

test("next is a path on this site, or the dashboard", () => {
  for (const good of [
    "/dashboard",
    "/envelopes/0b6e/signers",
    "/envelopes/0b6e?tab=fields#top",
  ]) {
    assert.equal(sanitizeNextPath(good), good);
  }

  for (const bad of [
    undefined,
    null,
    42,
    "",
    "   ",
    "dashboard",
    "//evil.example/path",
    "/\\evil.example",
    "\\\\evil.example",
    "https://evil.example/",
    "javascript:alert(1)",
    "/\t/evil.example",
    "/\n/evil.example",
    "/ok\u0000",
    `/${"a".repeat(2001)}`,
  ]) {
    assert.equal(sanitizeNextPath(bad), DEFAULT_NEXT_PATH, String(bad));
  }

  // Dot segments are resolved and stay on this site.
  assert.equal(sanitizeNextPath("/a/../../b"), "/b");
});

test("the source is a short plain name", () => {
  assert.equal(sanitizeSource("TMA HQ"), "TMA HQ");
  assert.equal(sanitizeSource(" TMA\nHQ "), "TMAHQ");
  assert.equal(sanitizeSource(""), null);
  assert.equal(sanitizeSource(undefined), null);
  assert.equal(sanitizeSource("x".repeat(200))?.length, 80);
});

test("only a verified account that is not closing gets a link", () => {
  const account: LoginLinkAccount = {
    closureRequested: false,
    email: "ada@example.com",
    emailVerified: true,
    id: "user-1",
    name: "Ada",
    twoFactorEnabled: false,
  };

  assert.equal(loginLinkRefusal(null), "missing");
  assert.equal(
    loginLinkRefusal({ ...account, emailVerified: false }),
    "unverified",
  );
  assert.equal(
    loginLinkRefusal({ ...account, closureRequested: true }),
    "closed",
  );
  assert.equal(loginLinkRefusal(account), null);
});
