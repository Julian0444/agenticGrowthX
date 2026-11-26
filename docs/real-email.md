# Real email in and out (M3.5)

Outreach emails leave the app only through the executor, after a person approves the exact email. This page explains how to turn on real delivery and inbound replies, and records the results of the manual check.

## How it works

1. **Approval.** Partnerships drafts an email and an approval request is created. A person approves it in the app.
2. **Execution.** The executor checks five things before sending:
   - the request is approved, not expired, and due;
   - the payload hash still matches what was approved;
   - the draft is unchanged;
   - the recipient is not suppressed;
   - the workspace is under its daily cap.
3. **Footer and headers.** The executor sends the approved body plus a standard footer: the sender's postal address and an unsubscribe line with a signed link. It also adds `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers, and a signed `Reply-To` (`replies+<thread>.<sig>@your-inbound-domain`).
4. **Provider.** If the workspace has connected Gmail, the email is sent from the client's own mailbox. Otherwise the deployment's `EMAIL_PROVIDER` is used:
   - `fake` (the default outside production) delivers nothing;
   - `resend` sends from `EMAIL_FROM`;
   - in production, nothing is sent unless one of these is configured.
5. **Inbound.** The provider posts signed events to `POST /api/inbound/email` (Svix format).
   - **Replies** to a signed reply address from the contact's own domain are recorded once per Message-ID. A deterministic classifier labels each reply; an unsubscribe is suppressed immediately. The project then wakes for Partnerships.
   - **Bounces and complaints** suppress the address.
6. **Unsubscribe link.** `GET /api/unsubscribe?t=…` shows a confirmation page and changes nothing, so link scanners cannot unsubscribe anyone. `POST` (the button, or RFC 8058 one-click) suppresses the address and withdraws every unsent request to it.

## Configuration

| Variable | Needed for | Notes |
| --- | --- | --- |
| `OUTREACH_TOKEN_SECRET` | Any real email | At least 24 characters. Signs unsubscribe links, reply addresses and OAuth state, and encrypts stored Gmail tokens. Without it, production refuses real delivery. |
| `APP_BASE_URL` | Unsubscribe links, Gmail OAuth | The public origin, for example `https://app.example.com`. |
| `OUTREACH_POSTAL_ADDRESS` | Any real email | The sender's physical address (CAN-SPAM). |
| `INBOUND_REPLY_ADDRESS` | Replies | For example `replies@in.example.com`. The provider must deliver `replies+*@in.example.com` to the inbound webhook. |
| `INBOUND_WEBHOOK_SECRET` | Inbound events | The endpoint's `whsec_…` signing secret. Without it the webhook returns 503. |
| `EMAIL_DAILY_CAP` | Optional | Emails per workspace per 24 hours. Default 50. |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | Gmail | A Google Cloud OAuth web client with redirect URI `APP_BASE_URL/api/mailbox/google/callback`. Only the `gmail.send` scope is requested. |
| `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM` | Resend fallback | `EMAIL_FROM` must be on a domain verified in Resend. |

To connect Gmail, a signed-in user opens `/api/mailbox/google/start`. `GET /api/mailbox` shows the connected address, and `DELETE /api/mailbox` disconnects it.

## What is verified

These are covered by `tests/real-email.test.ts`, which uses recorded HTTP and the fake provider:

- **Signed outbound:** an approved email goes out once, with the footer, the unsubscribe headers and a signed reply address.
- **Inbound reply:** the signed reply is recorded once and wakes the project, even when redelivered.
- **Rejected inbound:** spoofed senders, unknown addresses, bad signatures and stale timestamps are all refused.
- **Unsubscribe link:** it asks for confirmation first and suppresses only on POST. Bounces suppress too.
- **Daily cap:** sends beyond the cap are held until there is room.
- **Missing compliance settings:** real delivery is refused without an unsubscribe link or a postal address.
- **Resend:** receives the expected request.
- **Gmail:** sends from the client's address; tokens are sealed at rest and refreshed when expired; MIME headers cannot be injected.

## Manual check: not yet done

The plan asks for one approved email sent to a team-controlled inbox, and a real reply that replans the project. **This has not been run.** It needs a Google OAuth client or a Resend account, an inbound domain, and the secrets above, and none of these exist for this deployment yet.

To run it:

1. Set the variables above.
2. Connect Gmail or configure Resend.
3. Create a contact for a team inbox and have Partnerships draft an email.
4. Approve it and confirm it arrives with the footer and unsubscribe header.
5. Reply from that inbox and confirm the reply appears on the thread and a Lead replanning task is queued.
6. Record the date, the provider and the result here.

## Known limits

- **Inbound payload shapes:** these vary by provider. `normalizeInbound` accepts the common fields (`from`, `to`, `subject`, `text`, `message_id`, `email_id`, top level or under `data`); confirm it against the chosen provider's real payloads before going live. Some providers send only metadata and need a second API call to fetch the body, which is not implemented.
- **Microsoft Graph:** not implemented. Only Gmail is.
- **Cloudflare:** none of these routes run on the Cloudflare worker yet, so the Durable Object deployment sends nothing (no provider is configured there).
- **Legal review:** the footer and suppression handling are an engineering baseline. The design doc calls for a legal review (CAN-SPAM, GDPR, CASL) before real outreach.
