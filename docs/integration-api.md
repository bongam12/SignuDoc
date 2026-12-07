# Integration API

Lets another app you run, like an intranet or a CRM, hand SignuDoc a document to sign. The other app starts a draft, its user finishes the draft in SignuDoc, and later the app reads the status and fetches the sealed PDF.

It's off until you set `INTEGRATION_API_KEY` on the install. Use a long random value, for example from `openssl rand -base64 32`. Every request sends it as `Authorization: Bearer <key>`.

What the key can do is limited:

- It only reads envelopes the API created itself. Envelopes people upload in SignuDoc are out of its reach.
- It never sends anything. A draft belongs to an existing, verified SignuDoc account, named by email. That person signs in to SignuDoc, places the fields and signers, and sends the envelope.
- `APP_URL` (or Vercel's own address) is used to build the `url` it returns.

## Start a draft

`POST /api/integrations/envelopes` as `multipart/form-data`:

| field         | required | notes                                               |
| ------------- | -------- | --------------------------------------------------- |
| `file`        | yes      | the PDF. On Vercel the request must be under 4.5 MB |
| `title`       | yes      | up to 160 characters                                |
| `senderEmail` | yes      | a verified SignuDoc account, which owns the draft   |
| `source`      | no       | which app sent it, e.g. `zendera-hq`                |
| `reference`   | no       | the other app's id for the document, returned as is |

Returns `201` with the envelope (see below). `url` is where the sender places the fields. If no verified account has that email, it returns `422`.

## Read an envelope

`GET /api/integrations/envelopes/{id}`

```json
{
  "id": "…",
  "title": "Bank Confirmation Letter - Acme",
  "status": "draft | sent | completed | declined | voided | expired",
  "url": "https://sign.example.com/envelopes/…",
  "reference": "…",
  "senderEmail": "…",
  "completedAt": 1795000000,
  "signers": [
    {
      "name": "…",
      "email": "…",
      "status": "pending | notified | signed | declined",
      "signedAt": null
    }
  ]
}
```

## Download the signed copy

`GET /api/integrations/envelopes/{id}/download?type=signed` returns the sealed PDF. `type=evidence` returns the audit certificate. Both are only available once the envelope is completed.

## Give someone an account

`POST /api/integrations/accounts` as JSON: `{ "email": "...", "name": "...", "notify": false }`

For people the other app has already confirmed, for example through its own sign-in. An existing account is marked verified and left otherwise alone (`200`, `{"status": "existing"}`). Otherwise a verified account is created with a password nobody knows, and SignuDoc emails the person its reset link so they can choose one (`201`, `{"status": "created"}`). The sign-up rule in Settings doesn't apply, the same as for the administrator made at setup.

`notify` is optional. Leave it out (or send `true`) and a new account is emailed the reset link, as above. Send `false` when people only ever sign in to the other app and reach SignuDoc through a [one-time sign-in link](#sign-someone-in-from-the-other-app): no email is sent, and they never need a SignuDoc password. They can still ask for one with "Forgot your password?" on the sign-in page.

## Sign someone in from the other app

`POST /api/integrations/login-links` as JSON: `{ "email": "...", "next": "/envelopes/…/signers", "source": "TMA HQ" }`

For someone the other app has already signed in. Returns `201` with a one-time sign-in link on this install:

```json
{
  "url": "https://sign.example.com/integrations/sign-in?token=…",
  "expiresAt": 1795000060,
  "expiresIn": 60
}
```

Open `url` in the person's browser, for example in a new tab. It signs them in to SignuDoc with a normal session, the same as a password sign-in, and takes them to `next`.

- The link works once and lasts 60 seconds, so ask for one each time the person clicks, not ahead of time. Only a SHA-256 hash of its token is stored.
- `next` is a path on this install: it starts with `/` and not `//`, with no scheme and no host, like `/dashboard` or the path of an envelope's `url`. Anything else is ignored and the dashboard is used. It defaults to `/dashboard`.
- `source` is optional: the other app's name, shown in Settings, Security as "Signed in from TMA HQ".
- The account must already exist (`404` otherwise; [give someone an account](#give-someone-an-account) first), have a verified email and not be closing (`422`).
- At most 10 links a minute for one address, and 120 a minute in all (`429`, with `Retry-After`).
- Two-step sign-in is never skipped. If the person uses it, or the install requires it and they haven't set it up, the link takes them to the normal sign-in page instead (or straight to `next` if they are already signed in to SignuDoc as themselves).
- A link that is unknown, used or past its 60 seconds shows a plain page: "This sign-in link has expired. Go back to TMA HQ and open SignuDoc again." It says nothing about why.
- Each sign-in is recorded in the install's audit trail (Settings, Security) like any other.

## Database

`db/migrations/20261120090000_integration_source.sql` adds `integration_source` and `integration_reference` to `envelopes`. It runs with the other migrations on deploy.

`db/migrations/20261207090000_integration_login_links.sql` adds the `integration_login_links` table for the one-time sign-in links. It runs with the other migrations on deploy.
