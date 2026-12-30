# Installation and mail settings

## Deploy on Cloudflare

For a new installation, the [deploy button](deploy.md) can create your Worker and database. The steps below cover manual setup and upgrades.

Use a current authenticated Wrangler 4 CLI with the target Cloudflare account. Use a separate Worker and database for each installation. Pick a unique Worker name before deploying.

### New installation

Start with an account that has at least one Cloudflare zone. Create a D1 database. If Wrangler offers to edit the public `wrangler.toml` template, decline.

```sh
wrangler d1 create ownmx
```

Run setup in your terminal. Paste the database UUID from Wrangler, then enter the full HTTPS address of the Worker you plan to deploy, without a trailing slash.

```sh
node scripts/init.mjs --discover
```

You’ll choose a domain after signing in with Cloudflare. For an [API-only deployment](headless.md#set-up-a-worker), use `--headless` instead. It asks for the initial mail domain first.

The script creates private `wrangler.jsonc` and `.env.ownmx` files and refuses to overwrite them. [Register the Cloudflare OAuth client](cloudflare.md) and fill in `CF_ACCOUNT_ID` and `CF_CLIENT_ID` in `wrangler.jsonc`. Set `CF_ADMIN_ID` if you know your Cloudflare user ID or leave it empty for the lookup below. Confirm that `CF_ADMIN_ORIGIN` and the OAuth callback use the intended Worker hostname.

The generated `SESSION_SECRET` protects sessions and webhook credentials. Keep it private. At the final Wrangler prompt, paste only its value from `.env.ownmx`.

```sh
wrangler d1 migrations apply DB --remote --config wrangler.jsonc &&
  wrangler deploy --config wrangler.jsonc &&
  wrangler secret put SESSION_SECRET --config wrangler.jsonc
```

If `CF_ADMIN_ID` is empty, open `/api/cloudflare/identify` on your Worker in a browser. This also works without the dashboard. Sign in as the intended owner. The lookup shows your user ID and leaves admin access locked. For manual installs, save that value as `CF_ADMIN_ID` in your private `wrangler.jsonc`, then run `wrangler deploy --config wrangler.jsonc` again.

With the dashboard, open the Worker and choose **Sign in with Cloudflare → Domains → Review DNS**. For an unused Cloudflare zone, [activate email](cloudflare.md#activate-email-on-an-unused-domain) to set up routing, DNS and transactional sending together. **Connect domain** adds the domain locally and leaves mail settings unchanged. Existing MCP grants can see every managed alias. Choose **Setup → View records and migration plan** to review the [migration plan](migration.md) before switching any records.

For an API-only installation, go directly to `/api/cli` for a [short-lived CLI session](headless.md#admin-client). Run `node scripts/doctor.mjs mail.example.com` for a checklist, then [create your first alias](#receive).

### Manual installation or upgrade

**Existing installation?** Follow [Backups, upgrades and recovery](recovery.md) before applying migrations. You can keep your Worker URL, D1 database and mail routes.

For a new installation without the setup script, create a D1 database and copy `wrangler.example.jsonc` to `wrangler.jsonc`. Set the Worker name and supply the database name and UUID on the `DB` binding. Replace the `CF_ADMIN_ID` placeholder with your user ID or an empty string for lookup. Configure the remaining [Cloudflare sign-in variables](cloudflare.md), optional `DOMAINS` (comma-separated exact DNS names) and, for SES, `AWS_REGION`. Keep secrets out of this file.

Run `wrangler d1 migrations apply DB --remote --config wrangler.jsonc`, then `wrangler deploy --config wrangler.jsonc`. For the first deployment, generate a secret with `openssl rand -hex 32`, save it privately and paste it at the `wrangler secret put SESSION_SECRET --config wrangler.jsonc` prompt. Complete the owner lookup above if needed. Preserve the existing key on routine deployments.

For [API-only operation](headless.md), omit the static assets binding. To connect [ChatGPT](chatgpt.md), set `MCP_ORIGIN` to the same exact HTTPS origin as `CF_ADMIN_ORIGIN`, without a trailing slash. Omit `MCP_ORIGIN` to disable the connector. Keep the scheduled trigger for event retention and retries.

### Cloudflare sign-in and route management

OwnMX uses Cloudflare OAuth for the configured owner. The portal opens the alias form after you connect a domain. Pick a verified inbox or type your own. Forwarding is on by default. Open **Sending and forwarding options** for advanced settings.

Use **Aliases** to find an address or **Inboxes** to see which aliases reach each destination. Refreshing keeps the selected domain in this tab while it remains connected. **Setup** checks the route automatically. Only an unchanged rule created and recorded by this installation can be disconnected. Existing rules pointing here remain external and read-only. **Domains → Disconnect** removes an empty domain added through the portal. Only **Activate email** and its associated retry and disconnect operations can change DNS. See [route ownership and disconnection](cloudflare.md#disconnect-safely).

Open **Setup → Provider guide** and choose your authoritative DNS host and sending service separately. The guide covers Cloudflare, Route 53, GoDaddy, Namecheap and other DNS hosts. It shows regional SES settings, Cloudflare, Postmark or custom SMTP instructions. The guide and **Sending → Client settings** share the direct SMTP choice for each domain in this browser. Changing it leaves Worker permissions and credentials alone. Only Cloudflare and SES have Worker sending adapters. Postmark and other SMTP services connect directly to the mail client. Receiving through the Worker requires Cloudflare DNS and Email Routing. Existing external forwarding remains with its provider.

Use **Setup → View records and migration plan** to inspect public mail records for the selected domain. Change the sending service in the guide to see the relevant checks. The [admin CLI](headless.md#public-dns-checks) also exposes the DNS report.

## Receive

1. [Enable Email Routing](https://developers.cloudflare.com/email-service/get-started/) for the domain. Check existing MX records first. Switching MX affects all incoming domain mail. Start with a test subdomain if another mail host is in use.
2. In Cloudflare, add each destination address and confirm the verification email. OwnMX stores the addresses you enter. Cloudflare verifies inbox ownership.
3. In **Aliases**, choose the domain and create the alias, or use the [admin client](headless.md). Choose one to ten external inboxes. Leave the provider unset to forward only, or select the provider and explicitly allow API or SMTP submission.
4. Under **Setup**, select **Connect route** for an empty exact route, or use the provider dashboard. In [Cloudflare routing rules](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/), point the exact address to your Worker. Preserve existing routes. Use an apex catch-all only if you intend OwnMX to handle every unmatched address. For a routing subdomain, configure each literal alias explicitly. Adding a domain to `DOMAINS` alone does not configure routing.
5. Send from an unrelated mailbox and check each destination. A paused alias or an address with no match rejects delivery. Matching ignores case and preserves plus tags. The app supports simple ASCII addresses. It blocks direct forwarding to configured domains. Avoid indirect loops through other services.

The [email handler](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/) forwards once per destination. Total failure propagates so the sender can retry. Partial failure records a warning with counts and keeps successful forwards without retrying the other destinations. Check [event history](headless.md#follow-events) during setup. Only webhook notifications are queued. OwnMX stores no message bodies.

### Route multiple addresses

In **Rules**, choose a domain, then **New rule** or **Edit**. Pick an existing alias to supply the forwarding list. Open **Test before saving**, enter a name like `orders-52` and choose **Test draft**. Compare the current match with the proposed one. Try an exact alias too. The check sends no email and leaves your rules unchanged.

Choose **Create rule** or **Save changes** to apply the draft. Patterns never authorize a sender. Up to 50 rules per domain are supported, including disabled rules.

- Exact aliases win, even when paused. Pause an alias to block that specific address.
- Wildcards and regular expressions match the **entire name before @**. Lower priority numbers run first (1–9999), then older rules. Disabled rules are skipped. A paused target rejects the match and stops evaluation.
- One catch-all per domain runs last. It can receive typos and spam. Deleting a target removes its rules. Other rules may then match those addresses.

Use `orders-*` for a prefix, `*-eu` for a suffix, `team-?` for one character or `hello+*` for plus tags. In regex mode, try `(sales|orders)-[0-9]{1,6}`. The bounded matcher accepts groups, alternation, classes, ranges, `.`, `\d`, `\w`, optional outer anchors and standard repetition up to a count of 64. Escape literal dots and pluses. No slash delimiters, lookaround or backreferences. Patterns are limited to 128 characters and overly complex expansions are rejected.

The Worker sees only recipients that Cloudflare routes to it. Sign in with Cloudflare and choose **Rules → Check catch-all** to inspect the current action without changing it. For arbitrary names on the apex domain, review existing rules and set **Email Routing → Routing Rules → Catch-all → Send to a Worker**. Active named rules still win. [Cloudflare routing subdomains](https://developers.cloudflare.com/email-service/configuration/subdomains/) require named routes. [Subaddressing](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/#subaddressing) can route plus tags to the base address's Worker. OwnMX still needs a matching alias or rule. See [CLI examples](headless.md#inbound-rules).

## Send with Cloudflare or SES

For an [offline setup checklist](headless.md#provider-guide), run `node scripts/guide.mjs --help`. Configure the domain or sending subdomain at the provider. Publish the requested verification and DKIM records, check SPF and DMARC alignment, and test from the actual address. Avoid creating multiple SPF records at the same name.

|                  | Cloudflare Email Sending           | Amazon SES                                                                      |
| ---------------- | ---------------------------------- | ------------------------------------------------------------------------------- |
| Direct SMTP host | `smtp.mx.cloudflare.net`           | `email-smtp.<region>.amazonaws.com`                                             |
| Security         | SSL/TLS on 465                     | SSL/TLS on 465                                                                  |
| SMTP username    | `api_token`                        | Regional SES SMTP username                                                      |
| SMTP password    | Dedicated Email Sending Edit token | Regional SES SMTP password                                                      |
| Worker variables | `CF_ACCOUNT_ID`                    | `AWS_REGION`                                                                    |
| Worker secrets   | `CF_EMAIL_TOKEN`                   | `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, optionally `AWS_SESSION_TOKEN` |

- **Cloudflare** supports [transactional sending only](https://developers.cloudflare.com/email-service/reference/faq/). The [Free plan restricts recipients](https://developers.cloudflare.com/email-service/platform/limits/) to verified destinations. Enable Email Sending and use Workers Paid for arbitrary recipients. A [Cloudflare SMTP token](https://developers.cloudflare.com/email-service/api/send-emails/smtp/) can send from any onboarded domain in that account. Keep it with a trusted owner. Do not distribute it as an alias password.
- **SES** is the suggested route for general correspondence. Verify the sending identity in your region and [leave the SES sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html) for unrestricted recipients. Create [dedicated SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html). For delegated direct access, allow only `ses:SendRawEmail` on the appropriate identity with a `ses:FromAddress` condition matching that alias. Remove any broader grants. See [SES policy examples](https://docs.aws.amazon.com/ses/latest/dg/control-user-access.html).
- **Native Cloudflare delivery** can use a [send_email binding](https://developers.cloudflare.com/email-service/configuration/send-bindings/) named `EMAIL`. See `wrangler.example.jsonc` for sender and recipient restrictions. This takes precedence over the REST token and needs no Cloudflare API secret. Each envelope recipient gets a separate raw message. A rejected send never falls back to the account token.
- **Worker delivery** uses [Cloudflare raw MIME](https://developers.cloudflare.com/api/email-sending/methods/send-raw/) or [SES v2 SendEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html) with separate API credentials. For SES, limit `ses:SendEmail` to the verified identities. For manual installs use `wrangler secret put NAME --config wrangler.jsonc` for each required Worker secret. For button installs use **Settings → Variables and Secrets** on the Worker. Direct SMTP alone does not need these Worker secrets. Do not paste API keys into the portal. The credentials indicator checks presence and format only.

**Control sending for each alias** in **Sending → Edit permissions**. The portal leaves both Worker channels off on new aliases. Revoking SMTP clears the app password. Pausing blocks forwarding and both Worker channels. Direct provider credentials, including those saved in Gmail, must be revoked separately at the provider. See [API defaults and examples](headless.md#choose-how-an-alias-can-send).

To test Worker submission, enable the API permission and use **Sending → Test sending** beside the alias. Confirm the sender and recipient before choosing **Send test**. Once the provider accepts the message, choose **Copy subject** and search the receiving inbox and spam folder for that exact subject. Each test has its own code. If you see **Delivery unknown**, search for that subject before trying again. A timeout can happen after acceptance and a second submission may create a duplicate. Provider acceptance does not guarantee delivery. Check provider logs before trying again. Test direct SMTP separately from your mail client.

### Verify mail authentication

Run `node scripts/check-dns.mjs mail.example.com example.com` with your sending domain and optional organizational domain. This read-only check looks for the usual Cloudflare routing and bounce MX records, single SPF policies with Cloudflare's include, a DKIM public key and a DMARC policy. Other valid DNS setups may need manual review. The check cannot validate signatures or inbox delivery.

Check the [sending DNS records](https://developers.cloudflare.com/email-service/get-started/send-emails/) for the exact sending domain. Cloudflare uses separate records for forwarding and outbound mail. Check for one SPF policy at each owner name, including `cf-bounce.<domain>` for the outbound envelope, a DKIM key at `cf-bounce._domainkey.<domain>`, and a DMARC policy at `_dmarc.<domain>` or its organizational domain. Inventory other senders before tightening an existing policy.

Send a uniquely labeled test and open **Show original** on the received copy in Gmail. Check SPF for the return path, DKIM for the signing domain and DMARC for alignment with the From domain. Forwarding can change the envelope, so check direct delivery separately. Gmail may suppress a duplicate forwarded to the same account that sent it. The [Cloudflare activity log](https://developers.cloudflare.com/email-service/observability/logs/) distinguishes forwarding from delivery to the receiving server.

### DMARC reports

Open **DMARC** to reserve an aggregate report address for a managed domain and review SPF and DKIM alignment by source IP. Collection is off by default. [Set up the Worker route and reporting address](dmarc.md) without replacing your policy. The [sample dashboard](quickstart.md#try-the-local-demo) already has reports for `northpine.example`.

## Connect Gmail

1. Confirm that mail to your alias reaches your inbox. Gmail sends its verification link there. Use **Sending → Client settings → Set up Gmail** for the checklist.
2. Choose a **Direct SMTP provider** that allows the mail you plan to send. For Amazon SES, enter the region where you created your [SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html). Confirm the server against the [regional endpoint list](https://docs.aws.amazon.com/general/latest/gr/ses.html).
3. In Gmail on the web, open **Settings → See all settings → Accounts and Import → Send mail as → Add another email address**. Some accounts label the tab **Accounts**. Copy your alias into the email address field. Copy the server from OwnMX and use the SMTP credentials you created with your provider. Choose **SSL** for port **465** or **TLS** for **587**, matching your provider’s port.
4. Confirm the link in the forwarded email. In a new message, select your alias in **From**, send to another inbox and check the sender, reply address and [authentication results](#verify-mail-authentication) there. See [Google’s instructions](https://support.google.com/mail/answer/22370?hl=en) for verification and reply settings.

Direct SMTP bypasses OwnMX. Use the provider’s logs to troubleshoot delivery, and revoke credentials there when removing the alias. If you operate the optional endpoint below, use its server, alias and app password together instead of the provider’s credentials.

### Optional OwnMX SMTP endpoint

1. With Spectrum Enterprise, arrange an active Advanced or custom certificate for the SMTP hostname. Universal SSL is insufficient. Configure a [Worker origin](https://developers.cloudflare.com/spectrum/how-to/route-traffic-to-a-worker/) on TCP port 465, enable edge TLS termination and select Flexible. This feature uses the [inbound TCP public beta](https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/).
2. Only after configuring TLS, set `SMTP_TLS_HOST` to that hostname and redeploy. Keep this unset otherwise. The handler receives decrypted TCP and cannot verify edge TLS from the stream. **Never route a plaintext listener or an untrusted service binding to it.** Confirm the certificate and SMTP greeting before sending passwords.
3. Configure Worker credentials for the selected provider and enable OwnMX SMTP on the alias. Open **Sending → Client settings → Worker settings and tests → Create app password**. Use the full alias as username and the one-time password as the SMTP password. One password per alias is supported. Rotation, revocation, pausing, provider changes and deletion invalidate it.
4. Use implicit TLS, AUTH PLAIN or LOGIN. The SMTP envelope sender and single From mailbox must match the login. The proxy replaces the From display name with the bare alias, drops blind-copy and sender override headers and preserves the MIME body. Limits are 10 recipients, 2 MiB UTF-8 MIME including headers, 998 bytes per line, 80 commands and 120 seconds. There is no STARTTLS or SMTPUTF8 support. Keep this small submission service for trusted users and monitor provider quotas.

## Admin API

The [CLI](headless.md#admin-client) uses `Authorization: Bearer <OWNMX_SESSION>` and JSON. Browser writes require a session cookie and matching Origin. Cloudflare routing controls require the browser session. MCP grant management requires the CLI session.

| Method and path                             | Input                                                                                                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET /api/state                              | Domains, aliases, provider availability, optional SMTP host, setup progress, domains collecting DMARC reports and disconnect eligibility                                                                                              |
| GET /api/dns?domain=example.org             | [Check public mail records](headless.md#public-dns-checks)                                                                                                                                                                            |
| GET /api/resolve?address=hello@example.org  | [Preview routing](headless.md#inbound-rules). Add `&preview=delete` to check what would happen after deleting an alias.                                                                                                               |
| GET, POST, PUT or DELETE /api/rules         | [List, create, update or remove inbound rules](headless.md#inbound-rules)                                                                                                                                                             |
| POST /api/rules/preview                     | Compare current and proposed routing with `address` and `rule`. No changes are saved.                                                                                                                                                 |
| GET /api/dmarc/preview?domain=example.org   | [Check the report address](dmarc.md#headless-access) without the processor                                                                                                                                                            |
| GET /api/events                             | [Read delivery and alias activity](headless.md#follow-events)                                                                                                                                                                         |
| GET, POST or DELETE /api/mcp/grants         | [List, create or revoke MCP grants](headless.md#connect-a-headless-mcp-client) with a CLI session                                                                                                                                     |
| GET /api/routes?domain=example.org          | Download a [private routing plan](headless.md#check-a-routing-plan) for one managed domain. Up to 1,000 aliases and 2 MiB.                                                                                                            |
| GET or PUT /api/dmarc                       | [Read aggregate reports or change collection for one domain](dmarc.md)                                                                                                                                                                |
| POST or PUT /api/aliases                    | `{"address":"hello@example.com","destinations":["owner@example.net"],"enabled":true,"provider":"cloudflare","sendApi":true,"sendSmtp":false}`. Use `"ses"` or `null` for the other modes. PUT replaces settings for the same address. |
| PATCH /api/aliases                          | Supply `address` with `enabled` or with both `sendApi` and `sendSmtp`.                                                                                                                                                                |
| POST or DELETE /api/cloudflare/mail         | [Activate, retry or disconnect automatic mail setup](cloudflare.md#activate-email-on-an-unused-domain)                                                                                                                                |
| GET, POST or DELETE /api/cloudflare/domains | [Browser-only discovery, preview and connection](cloudflare.md#discovery-api)                                                                                                                                                         |
| DELETE /api/aliases                         | `{"address":"hello@example.com"}`                                                                                                                                                                                                     |
| POST or DELETE /api/password                | Same address object. POST creates or rotates an app password.                                                                                                                                                                         |
| POST /api/send                              | `{"address":"hello@example.com","to":"owner@example.net","subject":"Hello","text":"Test"}`. Supports [retry keys](headless.md#retry-an-api-send). One recipient, up to 45 UTF-8 subject bytes and 8,192 body characters.              |
