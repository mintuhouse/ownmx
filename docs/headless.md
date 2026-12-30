# Run OwnMX without a dashboard

## Trace a delivery offline

From a checkout with Node 24.12+ or 26, try the same addresses as the [browser playground](https://mintuhouse.github.io/ownmx/#playground). You can skip installation and sign-in.

```sh
node examples/try-routing.mjs shop-launch shop-old order-1042 mystery
node examples/try-routing.mjs --no-catchall mystery
```

The [example](https://github.com/mintuhouse/ownmx/blob/main/examples/try-routing.mjs) calls the Worker’s email handler with fictional addresses, an in-memory database and a simulated mail transport. A paused exact alias blocks fallback. An unmatched address reaches the catch-all only when it’s enabled. For live mail, the provider must first deliver that recipient to the Worker.

## Check a routing plan

Keep the addresses that must work in a small test file. For example, if you add a catch-all, make sure a retired shop address still rejects mail and new orders still reach the right inbox.

```sh
node scripts/check-routes.mjs examples/routes.json examples/cases.json
```

For your own domain, go to **Rules → Test multiple addresses offline → Download routes.json**. Or use an [admin CLI session](#admin-client) to write a new file in a private directory.

```sh
umask 077
plan_dir="$(mktemp -d "$HOME/ownmx-plan.XXXXXXXX")" &&
  node scripts/admin.mjs export-routes example.org "$plan_dir/routes.json"
```

This read-only request downloads one managed domain’s aliases, forwarding inboxes, expiry dates and rules in evaluation order. Leave this file out of Git. The CLI refuses to overwrite an existing file and prints counts only. It skips empty domains. You can also use the [fictional plan](https://github.com/mintuhouse/ownmx/blob/main/examples/routes.json) or an [export from a restored backup](recovery.md#export-forwarding-settings).

Make a private copy of the plan. Edit the plan, then run the same cases again. OwnMX applies the plan to in-memory SQLite and checks each recipient with the Worker’s routing code. It never contacts a provider or changes either file.

```json
[
  {
    "address": "shop-launch@example.org",
    "target": "orders@example.org",
    "match": "wildcard",
    "destinations": ["team@example.net"]
  },
  { "address": "shop-old@example.org", "target": null, "match": "exact" }
]
```

- `target` is the alias that should forward the message. Use `null` for rejection, including a paused or expired alias. An expired exact alias still blocks fallback.
- Optionally check `match` against `exact`, `wildcard`, `regex`, `catchall` or `none`. Rules with equal priority run in file order. The catch-all always comes last.
- Optionally check every forwarding inbox in `destinations`. Order is ignored. Use the exact spelling saved in the plan.
- Add `--json` for CI. Results use one-based case numbers and omit addresses and patterns. The exit code is 0 for success, 1 for a mismatch and 2 for invalid input. Keep private fixtures outside Git.

Use up to 500 cases and a v1 plan with 1–1,000 aliases and up to 1,000 rules, with at most 50 rules per domain. Each file can be up to 2 MiB. The checker infers managed domains from aliases. The export leaves out domains without aliases and DMARC collector state. Check those domains separately and use the authenticated `resolve` command for `dmarc-reports@`. Live provider rules, verified inboxes and delivery require a [separate check](#check-a-route-after-a-change).

### Test an expiry before it happens

The checker uses the current time unless you pass `--at` in Unix seconds. To see what happens when a shared target expires, copy `examples/routes.json` to a temporary file. Add `"expiresAt": 1893456000` to the `orders@example.org` alias in the copy. Run the same cases one second before the deadline and again at the deadline.

```sh
node scripts/check-routes.mjs temporary.json examples/cases.json --at=1893455999
node scripts/check-routes.mjs temporary.json examples/cases.json --at=1893456000
```

All three cases pass on the first run. The second exits with code 1 because the wildcard and catch-all now reject mail. The paused exact alias still rejects as expected. In JSON output, `at` records the selected time and a rejected case includes a `reason` such as `expired`, `paused` or `unmatched`.

This check applies deadlines to the settings in the file. An alias exported with `enabled: false` stays paused even if you choose an earlier time.

## Set up a Worker

For a new installation, [create a D1 database](manual.md#new-installation) and run the setup helper in a terminal. Enter the mail domain, database UUID and exact HTTPS Worker origin when prompted.

```sh
node scripts/init.mjs --headless
```

For scripts, pass all three values before the flag. Run `node scripts/init.mjs --help` for the argument order. Both modes write private files locally. Follow the printed instructions to configure OAuth and deploy.

To start with no managed domains, run `node scripts/init.mjs --discover` instead. [Sign in and choose a zone](cloudflare.md#choose-a-domain) after deployment. You can then remove the `assets` object from `wrangler.jsonc` and redeploy with the same D1 binding. The selected domain stays connected. The state response lists portal selections in `importedDomains` and empty selections in `disconnectableDomains`. Cloudflare route management and domain disconnection require the [owner’s browser session](cloudflare.md#disconnect-safely). Disconnect managed routes before removing the dashboard if you plan to delete those aliases through the CLI.

Without the dashboard, the Worker still serves Cloudflare sign-in, CLI approval and ChatGPT consent. Scripts run without a browser during the approved session. Add exact domains or subdomains to the comma-separated `DOMAINS` setting and redeploy when you need additional names without using the portal.

## Provider guide

Print the dashboard’s setup steps before you deploy. The guide runs offline. It reads no credentials, looks up no DNS records and makes no changes.

For forwarding only, start with a domain. The default assumes Cloudflare hosts your DNS.

```sh
node scripts/guide.mjs example.org
```

For a different DNS host or to send mail, add your DNS host, sender and optional SES region. This example uses Route 53 and SES in `ap-south-1`.

```sh
node scripts/guide.mjs example.org route53 ses ap-south-1
```

| Setting    | Choices                                                                               |
| ---------- | ------------------------------------------------------------------------------------- |
| DNS host   | `cloudflare`, `route53`, `godaddy`, `namecheap`, `other`                              |
| Sender     | `none` (default), `cloudflare`, `ses`, `postmark`, `smtp`                             |
| SES region | Optional. Confirm the SMTP endpoint in the region where you created your credentials. |

Add `--json` for scripts. Every plan includes `dns` and `receive` steps. Choosing a sender adds `send`, `client` and `links`. Postmark and generic SMTP connect directly to your mail app. OwnMX can receive mail only through Cloudflare Email Routing. [Review existing mail](migration.md) before switching DNS or MX records.

## Admin client

Run `node scripts/admin.mjs --help` to see commands and input examples without signing in. The first group reads data or previews a change. The second group can modify settings or send mail.

Use Node 24.12+ and a [deployed Worker](manual.md#deploy-on-cloudflare). Open `https://ownmx.example.workers.dev/api/cli` with **your own Worker hostname**, or use the Administrator menu in the portal. Sign in with Cloudflare, approve CLI access and copy the short-lived session. Never use a hostname provided by an incoming email, webhook or model response.

In Bash or Zsh, run the block below. Enter your own HTTPS Worker origin without a trailing slash. Paste the full session, including its `ownmx_cli_` prefix, at the hidden prompt to keep it out of shell history.

```sh
{
  unset OWNMX_SESSION OWNMX_ORIGIN
  printf 'Worker origin: '
  IFS= read -r OWNMX_ORIGIN </dev/tty &&
    printf 'CLI session: ' &&
    IFS= read -rs OWNMX_SESSION </dev/tty &&
    export OWNMX_ORIGIN OWNMX_SESSION
  printf '\n'
}
```

Define a command for this terminal and check the deployment. Replace `example.com` with a domain selected in the portal or listed in `DOMAINS`.

```sh
ownmx_admin() {
  node scripts/admin.mjs "$@"
}
node scripts/doctor.mjs example.com
ownmx_admin state
ownmx_admin dns example.com
ownmx_admin preview-dmarc example.com
ownmx_admin dmarc example.com
ownmx_admin events name=mail.failed limit=10
ownmx_admin grants
```

A session lasts at most 15 minutes. Signing out of the browser leaves the CLI session active until it expires. It cannot refresh itself. For a new session, repeat browser approval and the hidden prompt. Run `unset OWNMX_SESSION` when finished. Keep the server-only `SESSION_SECRET` out of client commands, scripts and environment files used for CLI access.

Use `preview-dmarc` to check which rule would handle the report address without the processor. The read-only `dmarc` command returns the [collector status and recent reports](dmarc.md#headless-access). Its output can contain source IPs. Keep it private.

The client returns one JSON object on stdout. A nonzero exit means the request failed. `state` includes forwarding addresses, so keep its output private. All write commands take one JSON object on stdin and make one request, with no automatic retries. This example creates a forwarding-only alias on a test domain you control. Verify the destination and [connect its incoming route](cloudflare.md#connect-the-first-address) separately.

```sh
ownmx_admin create <<'JSON'
{"address":"hello@example.com","destinations":["owner@example.net"],"enabled":true,"provider":null}
JSON
```

| Command                                     | HTTPS request                                             | Notes                                                                                                                                    |
| ------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `state`                                     | GET /api/state                                            | Domain and alias settings without passwords. List inbound rules separately                                                               |
| `dns example.org`                           | GET /api/dns?domain=example.org                           | [Check public DNS](#public-dns-checks) for a managed domain                                                                              |
| `rules example.org`                         | GET /api/rules?domain=example.org                         | List inbound rules in evaluation order                                                                                                   |
| `resolve hello@example.org`                 | GET /api/resolve?address=hello@example.org                | Check a recipient against saved aliases and rules                                                                                        |
| `preview-delete hello@example.org`          | GET /api/resolve?preview=delete&address=hello@example.org | Show the fallback and rules that deleting the alias would remove                                                                         |
| `preview-rule`                              | POST /api/rules/preview                                   | [Test a new or edited rule](#inbound-rules) with JSON on stdin. No settings change                                                       |
| `create-rule`, `update-rule`, `delete-rule` | POST, PUT, DELETE /api/rules                              | [Manage inbound rules](#inbound-rules)                                                                                                   |
| `dmarc example.org`                         | GET /api/dmarc?domain=example.org                         | Read the processor status and recent reports                                                                                             |
| `preview-dmarc example.org`                 | GET /api/dmarc/preview?domain=example.org                 | [Review routing and the report count](dmarc.md#headless-access) before changing collection                                               |
| `export-routes example.org FILE`            | GET /api/routes?domain=example.org                        | Writes a [private routing plan](#check-a-routing-plan) to a new file                                                                     |
| `create`                                    | POST /api/aliases                                         | Creates one alias. A duplicate returns 409                                                                                               |
| `update`                                    | PUT /api/aliases                                          | Replaces the alias settings. Disabling or changing provider clears its SMTP password                                                     |
| `permissions`                               | PATCH /api/aliases                                        | Send only `address`, `sendApi` and `sendSmtp`. The route and enabled status stay unchanged                                               |
| `status`                                    | PATCH /api/aliases                                        | Supply `{"address":"hello@example.com","enabled":false}` to pause. Set true to reactivate. Destinations and provider stay unchanged.     |
| `delete`                                    | DELETE /api/aliases                                       | Supply `{"address":"hello@example.com"}`                                                                                                 |
| `rotate-password` or `revoke-password`      | POST or DELETE /api/password                              | Same address object. Issuance requires an enabled alias, `sendSmtp`, a configured provider and `SMTP_TLS_HOST`                           |
| `send`                                      | POST /api/send                                            | Use `address`, `to`, `subject` and `text` as described in the [API reference](manual.md#admin-api). A 202 means accepted by the provider |
| `events`                                    | GET /api/events                                           | Metadata only. Supports filters, paging and checkpoints                                                                                  |
| `watch-forward hello@example.org`           | GET /api/resolve and /api/events                          | [Wait for a new exact forward](#check-a-route-after-a-change). Sends no mail                                                             |
| `grants`                                    | GET /api/mcp/grants                                       | Active grants with the target resource URL, Unix expiry seconds and counts of subscriptions and queued callbacks                         |
| `grant`                                     | POST /api/mcp/grants                                      | `{"expiresIn":900}` or `{}` for 15 minutes. Range 60–86400 seconds                                                                       |
| `revoke`                                    | DELETE /api/mcp/grants                                    | `{"id":"<grant id>"}`. Deletes that grant, its subscriptions and any pending deliveries                                                  |

Each HTTP call uses `Authorization: Bearer <OWNMX_SESSION>`. Write requests require `Content-Type: application/json`. Only the CLI session can manage grants at `/api/mcp/grants`. Cloudflare domain discovery, connection and route controls require a browser session. When restricting access at the edge, keep sign-in and its callback reachable for the owner, plus discovery, OAuth and MCP for [ChatGPT](chatgpt.md).

## Schedule an alias to pause

For `create` or `update`, set `expiresAt` to a future integer Unix timestamp in seconds. Omit it to keep the existing deadline or use `null` to remove it. New aliases default to no deadline. The initial alias in automatic setup cannot expire.

After the deadline, `state` shows `enabled: false` and `hasPassword: false`. The alias still wins over patterns, so a catch-all cannot pick up its mail. A status change to enabled clears an expired deadline and keeps any future one. Issue a new OwnMX SMTP password if needed. Direct provider SMTP remains independent.

## Retry an API send

Give each logical message a fresh `Idempotency-Key` request header. The CLI accepts the same value in `OWNMX_IDEMPOTENCY_KEY` for `send`. Generate a UUID once, store it with the job and reuse it only for that job. Keys take 8–128 ASCII letters, digits or `._:-` characters. Without a key each request is independent.

For 24 hours after the first attempt, the same alias, key and message return the recorded outcome with `Idempotency-Replayed: true`. A 202 means provider acceptance. A 502 with `unknown` can mean an in-flight send, timeout or missing receipt. Check again with the same key and consult provider logs before trying a new one. For `suppressed`, [review the block](cloudflare.md) before starting a new submission. Changing the message or rotating the session secret can give a 409. Authorization is checked on every request.

D1 stores two digests, an outcome and an expiry. Scheduled cleanup removes expired receipts. After expiry, or after restoring an older backup, the same key may send again. This protection applies only to the Worker send API. Each dashboard test is a new submission.

## Choose how an alias can send

Set `provider` to `"cloudflare"` or `"ses"` and configure that provider on the Worker. Set both booleans explicitly when creating an alias. For example, to allow the admin API alone on an existing alias that already has a provider, run the following command.

```sh
ownmx_admin permissions <<'JSON'
{"address":"hello@example.com","sendApi":true,"sendSmtp":false}
JSON
```

- `sendApi` permits `POST /api/send`, including the admin client’s `send` command.
- `sendSmtp` permits issuing a password and submitting through the optional Worker SMTP listener. Turning it off clears the password and blocks further submissions on authenticated connections. Pausing the alias or switching providers also clears the password. Re-enabling access requires a new password.
- Both flags can be false while forwarding stays enabled. With `provider: null`, both must be false or omitted. Direct Gmail-to-provider SMTP uses separate credentials. Revoke those at the provider.

For compatibility, migrated aliases with a provider and new `create` requests with a provider that omit **both** flags allow both channels. Supplying just one flag during creation leaves the other off. On `update`, omitted flags keep their stored values unless you remove the provider, which clears both. The `permissions` command always requires both booleans. Check `state` for the flags and `hasPassword`, then run `node scripts/doctor.mjs example.com` to check provider and listener setup.

If the send API returns HTTP 502 with `outcome` set to `unknown`, check the provider’s log and the recipient inbox before retrying. A `suppressed` outcome means Cloudflare blocked submission.

## Diagnose a deployment

Set `OWNMX_ORIGIN` to your HTTPS Worker origin. Even before you have a CLI session, `node scripts/doctor.mjs` checks the sign-in setup and points you to owner ID lookup if needed. With a session and domain, it also checks routing, recent events, enabled Worker senders and active automatic setups.

For direct SMTP clients, specify the provider yourself. These options change the DNS checks only. They leave the Worker, sending permissions and mail client alone.

```sh
node scripts/doctor.mjs example.com --sending=none
node scripts/doctor.mjs example.com --sending=ses
node scripts/doctor.mjs example.com --sending=cloudflare --json
```

All three check Cloudflare routing MX, SPF and the domain’s DMARC policy. Only Cloudflare sending needs the `cf-bounce` lookups. SES users should review the verified identity, DKIM and any custom MAIL FROM records in their SES region. The script cannot read those settings. Without a session or an explicit choice, the probe skips sending records.

For DNS alone, run `node scripts/check-dns.mjs --routing-only mail.example.com example.com`. The optional second domain lets you check an inherited policy. Omit `--routing-only` for the complete Cloudflare check.

## Public DNS checks

Run `ownmx_admin dns example.com` or use authenticated `GET /api/dns?domain=example.com` for one managed domain. This reads public DNS through [Cloudflare DNS over HTTPS](https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/). Only record names and types go to the resolver. The response contains the selected domain and six summaries.

- `mx` and `spf` describe the domain. Check `mixed` MX or `duplicate` SPF before making changes. A `null_mx` record explicitly declines mail. Other mail hosts can be intentional.
- `bounceMx`, `bounceSpf` and `dkim` check Cloudflare's standard `cf-bounce` names. External providers supply their own records.
- `dmarc` reports the direct policy only. For inheritance, run `node scripts/check-dns.mjs mail.example.com example.com` with the actual organizational domain.
- `unknown` means the lookup failed. Retry before editing DNS. Presence of these records does not prove message alignment, key validity or inbox delivery.

To generate a guided plan for an existing domain, pipe the DNS report into the same [migration planner](https://github.com/mintuhouse/ownmx/blob/main/public/migration.js) the portal uses. This example assumes Route 53 for DNS and SES for sending. Review [migration and rollback steps](migration.md) before switching incoming mail.

```sh
ownmx_admin dns example.com | node --input-type=module -e '
import { readFileSync } from "node:fs"
import { migrationPlan } from "./public/migration.js"
const report = JSON.parse(readFileSync(0, "utf8"))
console.log(JSON.stringify(migrationPlan(report, "route53", "ses"), null, 2))
'
```

## Inbound rules

Before changing an alias, check its `ruleUsage` in `ownmx_admin state`. For example, `{"count":3,"catchAll":true}` means three enabled rules use that alias, including the catch-all. The field is absent when no enabled rule points to the alias. Changing the inbox reroutes matching mail. Pausing the target or letting it expire rejects matching mail without trying another rule.

Run `node scripts/doctor.mjs example.com` to flag rules with a paused or expired target or a deadline within seven days. To review the patterns privately, run `ownmx_admin rules example.com`.

Try a rule against a single recipient before saving. The target alias must already exist.

```sh
ownmx_admin preview-rule <<'JSON'
{
  "address":"hello+orders@example.com",
  "rule":{"domain":"example.com","kind":"wildcard","pattern":"hello+*","target":"hello@example.com","priority":100,"enabled":true}
}
JSON
```

`POST /api/rules/preview` returns `before` and `after` in the same format as `resolve`. Include the existing rule’s numeric `id` inside `rule` to preview an edit. If both matches are identical, check exact aliases, priority and whether the rule is enabled. The preview saves nothing and sends no email. It assumes mail reaches OwnMX.

To apply the new rule and inspect the saved routing, run these commands separately.

```sh
ownmx_admin create-rule <<'JSON'
{"domain":"example.com","kind":"wildcard","pattern":"hello+*","target":"hello@example.com","priority":100,"enabled":true}
JSON
ownmx_admin rules example.com
ownmx_admin resolve hello+orders@example.com
ownmx_admin preview-delete hello@example.com
```

- `GET /api/rules?domain=example.com` lists rules in evaluation order. `GET /api/resolve?address=hello%2Borders%40example.com` returns the match type, winning pattern when applicable, target and enabled state. A detected forwarding loop adds `"blocked":"loop"`. Encode literal plus signs as `%2B`.
- Before deleting an exact alias, call `GET /api/resolve?address=hello%40example.com&preview=delete`. Compare `before` and `after`. The preview excludes every rule that deletion would remove and lists each kind and pattern in `removedRules`. If `requiresDisconnect` is true, review the managed route or domain in **Setup** before removing the alias. The preview assumes mail reaches the Worker and reflects the rules at the time of the check. If a catch-all would receive mail you want to reject, keep the alias paused. An address without an exact alias returns 404.
- `POST /api/rules` creates a rule and returns its numeric ID. Other choices include `"kind":"regex","pattern":"(sales|orders)-[0-9]+"` and `"kind":"catchall","pattern":"*"`. Supply an integer priority even for the catch-all, which always runs last.
- `update-rule` uses `PUT /api/rules` with the complete object and its numeric `id`. Set `enabled` to false to skip a rule. `delete-rule` uses `DELETE /api/rules` with only `domain` and `id`. Deleting the target alias also deletes its rules.

See [matching and Cloudflare setup](manual.md#route-multiple-addresses). Pattern delivery events use the target alias. New forwards record `forward_wildcard`, `forward_regex` or `forward_catchall`. Loop rejections use the same suffixes on `blocked_loop`. Exact routes retain `forward` and `blocked_loop`. Events from before this change cannot distinguish how the target was selected. The journal excludes the original matched recipient and pattern.

## Follow events

```sh
ownmx_admin events after=0 limit=20
```

An example response follows.

```json
{
  "events": [
    {
      "eventId": "evt_7d205ec9-cb22-4ab2-9259-794fcea30461",
      "name": "mail.failed",
      "timestamp": "2026-12-25T12:34:56.000Z",
      "data": { "alias": "hello@example.com", "action": "forward", "succeeded": 1, "failed": 1 },
      "cursor": null
    }
  ],
  "nextCursor": null,
  "checkpoint": "42"
}
```

- With `after=0` read the oldest retained entries first. After processing the page successfully, save `checkpoint` and request `after=42` next. While `nextCursor` is non-null, continue immediately. Otherwise poll at a reasonable interval. Deduplicate by `eventId`.
- Save the checkpoint even for empty pages. For example, if you poll for `mail.failed` after event 42 and events 43–50 are all successful forwards, the response contains no events and checkpoint `"50"`. This keeps a quiet monitor current as older events expire. A page with more matches waiting stops at the last returned event.
- A response with `possibleGap: true` means OwnMX could no longer find your checkpoint or the following event. Reconcile with your own records, replay the retained window from `after=0` and deduplicate. An empty history can also trigger the warning. Filters alone do not indicate lost events.
- **Activity** and `scripts/doctor.mjs` warn about failed callbacks across the installation. Use `ownmx_admin grants` to see `failedCallbacks` and `lastCallbackFailure` (Unix seconds) for each active grant. These cumulative counts include terminal rejections and exhausted retries. They disappear when the grant expires or is revoked. Check your receiver, then reconcile from the last good event.
- Without `after`, read newest first. Use `cursor=<nextCursor>` for older pages. To start following only new events, take `checkpoint` from the first, newest page.
- Keep filters constant for each consumer. Optional filters are `domain`, `alias` and `name`. The page size is 1–50, default 20. The per-event `cursor` is always null because the webhook protocol does not replay historical events.
- History includes only configured domains and is limited to seven days or 1,000 rows, whichever comes first. The five-minute scheduled trigger cleans expired rows and retries pending webhooks. A consumer offline beyond retention may miss entries.

| Event            | Meaning                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `alias.changed`  | An alias was created, updated or deleted, or a password was rotated or revoked                                |
| `mail.forwarded` | All forwarding calls succeeded                                                                                |
| `mail.failed`    | One or more forwarding or submission attempts failed, or a configured route was blocked for a forwarding loop |
| `mail.submitted` | The provider accepted the submission through OwnMX                                                            |

The journal contains alias addresses, actions, timestamps, IDs and counts. It excludes message content, senders of incoming mail, inbox addresses, SMTP passwords and provider errors. Unknown, paused and ineligible incoming addresses are rejected before forwarding. Direct Gmail-to-provider SMTP bypasses the Worker. Its sends cannot appear here. A failed journal write never tells the mail client to resend completed mail.

## Check a route after a change

For an exact alias, run this with a fresh [CLI session](#admin-client).

```sh
ownmx_admin watch-forward hello@example.com
```

Wait for the subject printed in your terminal, then send one message with that subject from a different mailbox. The command checks the saved alias and polls for new activity every five seconds, up to 24 times. It never sends mail or changes the route.

An exit code of zero means OwnMX observed a new successful forward on that exact alias. **Check the subject in every destination inbox.** Another message could have triggered the event. OwnMX never records subjects. The JSON result goes to stdout and the prompt goes to stderr. Partial failures, changed settings, timeouts and expired sessions exit nonzero. Check each inbox before resending.

For a manual check or a pattern route, use the target alias in the event filter. Pattern events identify the target and match type only.

1. Run `ownmx_admin state` locally. Confirm the exact address, domain, external destinations and enabled switch. Check that Cloudflare has verified each destination and points the exact address to the correct Worker.
2. Run `ownmx_admin events alias=hello@example.com limit=1`. Record the checkpoint. Send from another mailbox, then call the same command with `after=<checkpoint>` instead of `limit=1`.
3. If the result is empty, check Cloudflare routing, the selected domain and conflicting rules. For `mail.failed`, check the action. A blocked loop means a destination is now on a managed domain. For a partial failure, contact only the missing recipients to avoid a duplicate.
4. After a successful forward, check the inbox and spam folder separately. For outgoing mail, use a verified recipient and check SPF, DKIM and DMARC in the received headers. Check provider logs before retrying an uncertain submission.
5. If removing an address, first plan how incoming mail should be handled. Deleting an OwnMX rule leaves any Cloudflare address rule intact. Remove direct SMTP identities from mail clients and revoke the corresponding credentials at the provider when retiring them.

## Count mail failures

Try the [Node.js example](https://github.com/mintuhouse/ownmx/blob/main/examples/check-failures.mjs) without deploying a Worker or creating credentials.

```sh
node examples/check-failures.mjs --demo
```

The demo runs the MCP client and server in memory with three fictional failures. One forward reached only some recipients. The Worker also blocked a loop and failed to submit an outgoing message.

```json
{ "demo": true, "failures": 3, "forwards": 1, "submissions": 1, "blockedLoops": 1, "partial": 1 }
```

Each failure counts once, regardless of the number of recipients. `partial` is a subset of `failures`. If it’s nonzero, check **Activity → Failures** before retrying. Sending to everyone again can create duplicates.

For a live count, use a [read-only grant](#connect-a-headless-mcp-client) as shown below. The example pages through `mail.failed` events across all managed domains. It prints counts only. A zero count means no failures appear in the [retained history](#follow-events). It cannot confirm inbox delivery or see direct provider SMTP.

## Connect a headless MCP client

With `MCP_ORIGIN` set, issue an expiring token. Both credential-creating commands refuse to print to an interactive terminal. Store the result somewhere private or pipe it directly to your credential manager.

```sh
umask 077
grant_file="$(mktemp)" &&
  printf '%s\n' '{"expiresIn":900}' | ownmx_admin grant >"$grant_file"
```

Pass the resulting `token` to your MCP client as the bearer for the returned `resource`, using [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports). The server accepts initialization versions `2025-03-26`, `2025-06-18` and `2025-11-25`. It supports read-only `get_status`, `list_aliases`, `preview_route` and `list_events`. Both personal and OAuth grants can read all managed aliases and subscribe to the configured [ChatGPT event destinations](chatgpt.md). Neither grants admin or send access.

To run the [failure summary](#count-mail-failures), keep `OWNMX_ORIGIN` set to the Worker you chose. The client checks the grant against that origin and refuses redirects. Run it in a subshell without the admin session.

```sh
(unset OWNMX_SESSION && node examples/check-failures.mjs --live < "$grant_file")
```

Live runs exit with `0` for no recorded failures, `1` for one or more failures, or `2` if the check could not finish. An incomplete read produces no counts. The demo exits with `0` on success.

When finished, revoke the grant by ID and remove the temporary file.

```sh
node -e 'const {id}=JSON.parse(require("node:fs").readFileSync(0));console.log(JSON.stringify({id}))' <"$grant_file" | ownmx_admin revoke &&
  rm -- "$grant_file"
```

Before [rotating the Worker session key](cloudflare.md#migration-and-recovery), revoke grants for any encrypted webhook subscriptions you need to reconnect. Existing MCP grants stay active independently of browser and CLI sessions.

## Verify a deployment

Use `node scripts/verify.mjs --public https://ownmx.example.workers.dev` with your own origin, or set `OWNMX_ORIGIN` and use `node scripts/verify.mjs --public`. This check sends no credentials, follows no redirects and creates no grants. It checks the login callback, admin authorization requirements and MCP discovery on the new hostname. It also recognizes a disabled connector. Verify Cloudflare consent and incoming mail separately.

For an authenticated check of the MCP tools, use the command below.

```sh
node scripts/verify.mjs "$OWNMX_ORIGIN"
```

This probe uses your [CLI session](#admin-client) to create a temporary personal MCP grant. It checks discovery, read-only tools and the event catalog when enabled, then revokes the grant. It creates no subscriptions and sends no mail. If interrupted, check `ownmx_admin grants` and revoke any leftover probe grant. Real ChatGPT consent and callback verification are separate.
