# Sign in with Cloudflare

OwnMX has one administrator. Use a private [Cloudflare OAuth client](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/) for this installation. The administrator must match both the configured Cloudflare user ID and an account with at least one visible zone. Other account members cannot sign in. The portal, [CLI](headless.md#admin-client) and [ChatGPT consent](chatgpt.md) all start with this sign-in.

1. Open [OAuth clients](https://dash.cloudflare.com/?to=/:account/oauth-clients) and choose **Create client**. Use the authorization code grant, response type `code` and token authentication method `none` with S256 PKCE. Keep visibility private. The app needs no client secret.
2. Set the exact redirect URL to `https://ownmx.example.workers.dev/api/cloudflare/callback`, replacing the host with your deployment. Press Return to add it. In **Search scopes**, search for a name such as **User Details**, then check **Read**. Use the five names below. Restrict consent to the intended account and zones when prompted.
3. For the deploy button, follow [owner sign-in](deploy.md#2-set-up-owner-sign-in). For a manual deployment, set the four variables below under `vars` in `wrangler.jsonc`. If you enable MCP, use the same exact HTTPS origin for `MCP_ORIGIN` and `CF_ADMIN_ORIGIN`. The owner’s Cloudflare user ID differs from the account ID. If you don’t know it yet, set `CF_ADMIN_ID` to an empty string. A placeholder will block lookup.
4. Complete the [deployment](manual.md#deploy-on-cloudflare), including the Worker secret `SESSION_SECRET`. If `CF_ADMIN_ID` is empty, open `/api/cloudflare/identify` on your Worker and sign in as the owner. This lookup works even on a headless Worker. It grants no admin access. Save the returned ID in your private `wrangler.jsonc` as `CF_ADMIN_ID` and run `wrangler deploy --config wrangler.jsonc` again.
5. Open the portal or `/api/cli`, select **Sign in with Cloudflare**, check the requested permissions and approve. If sign-in fails, check the reason shown in the portal. If you decline extra permissions while signed in, you can keep using your current session. To try again, reopen **Review DNS** in **Domains** or select the alias in **Setup**.

```json
{
  "CF_ACCOUNT_ID": "your-account-id",
  "CF_ADMIN_ID": "your-cloudflare-user-id",
  "CF_ADMIN_ORIGIN": "https://ownmx.example.workers.dev",
  "CF_CLIENT_ID": "your-private-oauth-client-id"
}
```

| Cloudflare scope                      | Use                                                              |
| ------------------------------------- | ---------------------------------------------------------------- |
| `user-details.read`                   | Match the signed-in user to the configured administrator         |
| `zone.read`                           | Verify account access, list visible zones and recheck selections |
| `zone-settings.read`                  | Check whether Email Routing is ready                             |
| `email-routing-address.read`          | Check destination verification                                   |
| `email-routing-rule.read`             | Check existing rules                                             |
| `email-routing-rule.write` (optional) | Connect or disconnect an exact OwnMX rule on request             |

The five read permissions are **User Details**, **Zone**, **Zone Settings**, **Email Routing Addresses** and **Email Routing Rules**. Ordinary sign-in requests only these permissions. Register `email-routing-rule.write` as optional if OwnMX will manage routes. In **Setup**, choose **Allow route changes in Cloudflare** to request that permission for your session. Returning to Setup leaves all rules unchanged until you confirm an action.

For automatic setup, register five **additional optional** scopes on the same private client. **Allow email setup in Cloudflare** requests these permissions together with the read permissions and Email Routing Rules Write. Select only the target zone where Cloudflare offers a choice.

| Optional permissions                        | Purpose                                                                                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `dns.read`, `dns.write`                     | Check the authoritative zone, add a tagged DMARC record and remove that exact record on disconnect                               |
| `zone-settings.write`                       | Enable or disable the [managed routing records](https://developers.cloudflare.com/api/email-routing/methods/enable/)             |
| `email-sending.read`, `email-sending.write` | Check the [sending identity](https://developers.cloudflare.com/api/email-sending/subdomains/), enable sending and verify its DNS |

Cloudflare permits wider changes with these credentials than OwnMX uses. Keep the client private. The extra permissions last for the approved browser session. Signing in alone never starts activation.

## Choose a domain

For a fresh deployment, pass `--discover` instead of a domain to [the setup helper](manual.md#deploy-on-cloudflare). Keep the dashboard enabled. For a manual installation, omit `DOMAINS` or leave it empty. Apply all D1 migrations before deploying. You still need at least one visible Cloudflare zone for sign-in.

1. Sign in and open **Domains** at `/#domains`. OwnMX lists the zones your session can see in the configured account. An empty installation starts with no managed domains.
2. Select the exact zone and review its public mail records. Existing MX records can point to a working mailbox. If you only need outbound mail, keep those records in place.
3. Choose **Connect domain** to open a new alias form. Cancel the form to finish later. OwnMX records the domain under this account in D1. It leaves DNS, incoming routes and provider settings alone. No redeploy is needed. Selected domains join any names already listed in `DOMAINS`.

If the domain uses another DNS host, or you need a subdomain without its own Cloudflare zone, put the exact name in `DOMAINS` and redeploy. The [headless guide](headless.md) covers installations without a dashboard. Adding a name to OwnMX alone does not move incoming mail.

### Find domains without mail records

In **Domains**, search to narrow the list, then choose **Scan DNS**. Each click checks up to ten visible, unchecked domains, two at a time. It skips pending and managed zones. **Stop scan** or changing the filter cancels the remaining checks. Results stay on this page until you refresh or leave. Scanning never connects a domain or changes DNS.

Filter by **No mail records found** to see where all six public checks came back empty. Other selectors, senders and subdomains may still exist. **Incomplete** includes failed lookups, even on a domain with a known **Conflict**. Choose **Review DNS** for a fresh check of that domain before deciding what to do.

**Conflict → Forwarding destination** means an existing OwnMX alias forwards to an inbox on that exact domain. A domain can have this label even when the DNS check finds no mail records. Choose **Review DNS** to see the affected aliases. Edit each one to use a verified inbox outside your managed domains, then return to **Domains**. Paused aliases still count. If automatic setup created the alias, keep its original settings for disconnect. OwnMX checks again when you connect the domain.

### Activate email on an unused domain

1. Verify a destination inbox with Cloudflare first. In **Domains → Review DNS**, choose a new active zone that uses full Cloudflare DNS. If OwnMX sees no public email records, grant the optional setup permissions. Existing mail stays on the manual path. If a lookup fails, choose **Retry DNS** to repeat the read-only check. This leaves the zone and domain selection unchanged.
2. Confirm that no one already sends mail for the domain or its subdomains. DNS cannot prove this. Keep `hello` or enter a different alias. With one verified external inbox, OwnMX selects it for you. To [collect aggregate DMARC reports](dmarc.md), select **Collect DMARC reports**. This reserves the address `dmarc-reports@` on the selected domain and adds it as a `rua` destination in the new policy.
3. **Activate email** starts the changes in one click. OwnMX rechecks public DNS, the zone inventory, destination, sender identities, routing settings, catch-all and existing rules. Partial data, delegated DNS and unfamiliar mail configuration block setup. Other DNS such as web addresses is preserved.
4. Check **Setup** for status. OwnMX creates the alias, a tagged `_dmarc` TXT record with **p=reject**, Cloudflare sending and routing with their MX, SPF and DKIM records, and one exact Worker rule for the alias. If you opted in, OwnMX adds a second exact rule for reports. This policy can block unauthenticated mail from subdomains too. Cloudflare [retains sent message previews by default](https://developers.cloudflare.com/email-service/configuration/domains/). The sending service is for transactional mail.
5. When Cloudflare is ready, test from an independent mailbox. [Configure Gmail or another SMTP client](manual.md#connect-gmail) separately. Activation enables the sending domain. It creates no credentials, changes no Worker bindings and leaves the alias’s Worker API and SMTP permissions off.

**Pending** includes the saved DMARC and sending checkpoints. OwnMX checks the full inventory again before continuing. Keep the page open while setup completes. The open page retries up to three times, five seconds apart. Use **Retry setup** after propagation if necessary. **Review required** means verification or a provider operation failed. Earlier steps may already have completed. Inspect the provider records before retrying. A lost response never authorizes OwnMX to adopt an unknown record. Manually reconcile uncertain provider changes before attempting further setup.

**Disconnect email** checks the original alias, exact Worker rule, sender identity, service state and DNS snapshots before removal. Remove any additional aliases or rules and disable any manually configured [DMARC collector](dmarc.md) first. For collection enabled during activation, disconnect also checks and removes the exact report rule and permanently deletes the domain’s stored reports. Restore any changed local settings if you want automatic removal. OwnMX stops on unfamiliar records, edits, unlocked services or missing evidence. Cloudflare removes the service records [as groups](https://developers.cloudflare.com/email-service/configuration/domains/). Avoid concurrent edits during setup and removal. OwnMX rechecks between steps, then removes its own unchanged DMARC by ID. A partial disconnect can be resumed with the same button. It never deletes verified inboxes, Gmail settings or SMTP credentials. Keep D1 backed up because migrations 0009 and 0011 track creation evidence there.

Only the owner’s browser with all setup permissions can use `/api/cloudflare/mail`. Send same-origin JSON. POST `{"domain":"example.com","address":"hello@example.com","destination":"inbox@example.net"}` to activate. Add `"reports":true` to opt in during activation only. POST `{"domain":"example.com"}` to retry either setup. To disconnect, DELETE `{"domain":"example.com"}` for a standard setup or `{"domain":"example.com","reports":true}` to confirm removal of managed reporting and its saved reports. Inspect `status` in each response. Only `active` and `disconnected` indicate completion. The state endpoint lists saved progress under `mailSetups`, excluding the DNS and provider snapshots.

### Review a disconnect

If **Review disconnect** appears in **Setup** or **Domains**, open it to see what needs attention. This review uses saved settings and needs no extra Cloudflare permissions. It won’t change any settings.

- **Edit original alias** opens the address created at activation. Check its original inbox, enabled state and provider. Turn off Worker sending and revoke any remaining OwnMX SMTP password before disconnecting. Re-enabling an alias can resume mail delivery.
- **Review aliases** and **Review rules** show other dependencies. Plan where mail should go before removing any of them. Even paused aliases and disabled rules count.
- Review any manually enabled DMARC collector separately. Disabling it deletes saved reports. A collector created during activation stays with that setup.

Return to **Domains** and refresh. When local checks pass, **Disconnect email** still requires setup permissions, confirmation and fresh Cloudflare checks. If you can't verify the original settings, keep the domain connected and compare your [backup](recovery.md).

The authenticated `GET /api/state` response includes `mailSetups[].disconnectBlockers` only when there are local issues. Codes identify alias changes (`paused`, `destination`, `provider`, `sending`, `expiry`, `missing_alias`), dependencies (`extra_aliases`, `rules`, `manual_reports`), inconsistent collector ownership (`report_ownership`) or a duplicate Worker domain setting (`configured`). The list omits the original inbox and provider snapshots.

### Discovery API

These endpoints require the signed-in owner's browser session and `zone.read`. CLI and MCP credentials cannot list or connect zones.

| Request                                          | Result                                                                                                                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/cloudflare/domains`                    | Returns `{"zones":[{"domain":"example.com","status":"active","managed":false}]}` for the visible inventory. The list is limited to 1,000 zones and incomplete results fail closed. |
| `GET /api/cloudflare/domains?domain=example.com` | Rechecks visibility and returns a [public DNS summary](headless.md#public-dns-checks) without connecting the domain.                                                               |
| `POST /api/cloudflare/domains`                   | Send `{"domain":"example.com"}` as same-origin JSON. A successful connection returns HTTP 201 and the domain.                                                                      |
| `DELETE /api/cloudflare/domains`                 | Send the same JSON to remove an empty portal selection from D1. Returns 409 for configured or busy domains.                                                                        |

The Worker rechecks the zone and account before connecting. A hidden zone returns 404. A pending zone, a previously connected name or a conflict with saved aliases or forwarding destinations returns 409. Check the current settings before retrying. Discovery does not save the zone inventory. Only managed names appear in `/api/state` and MCP.

## Review mail records

In **Setup**, DNS checks run automatically. Expand **View records and migration plan** for individual results. Choose the DNS host and sending provider in **Provider guide**. Empty applies only to the queried records. Unknown means a check could not be completed. Existing and conflicting records always stay read-only. The guide uses the exact name’s MX, SPF and DMARC results and checks Cloudflare bounce records and DKIM where relevant. For SES, verify DKIM and custom MAIL FROM in the selected region. Recheck unknown results before editing records. If DMARC already uses `p=reject`, verify alignment for every active sender before switching.

For a domain already receiving mail, follow the [migration and rollback guide](migration.md). Save the current records, priorities, TTLs and routes separately. The comparison shows changes in record categories and cannot restore a zone.

## Connect the first address

1. Review MX and SPF before enabling Email Routing. If mail already goes elsewhere, keep that provider in place until you have a migration plan.
2. Enter the part before `@`. Pick a verified destination or type up to ten external inboxes. Choose **Create alias** to save the forwarding settings. The browser uses `GET /api/cloudflare/inboxes` with Email Routing Addresses Read to list verified external addresses for the configured account. This list is never returned to CLI or MCP clients.
3. **Setup** checks inbox verification and the exact rule automatically. For an unverified destination, add it in Cloudflare, confirm the verification email, then choose **Recheck Cloudflare**. If the address is empty, routing is active and the alias is enabled, choose **Allow route changes in Cloudflare** if prompted. After returning to Setup, choose **Connect route**.
4. Subdomains without a visible zone use the nearest visible parent zone in the account for read-only checks. Add the exact address there manually if needed. Check subdomain MX separately.

In **Aliases**, **Enabled** means OwnMX will accept a matching alias. Choose **Check routes** to inspect all exact rules on the selected domain with the current Cloudflare session. Filter by **Needs review** and open a result to check the alias in Setup. A missing exact rule can still receive mail through a catch-all. This read-only check leaves DNS and existing rules alone.

After changing a route, wait until the Cloudflare Email Routing overview shows **Enabled**. Mail can bounce with `550 5.1.1` while the domain shows **Syncing**, even if the rule is active. Choose **Start test** in Setup, send the displayed subject from an independent mailbox and choose **Refresh**. Confirm arrival in the inbox before configuring Gmail. The Cloudflare sign-in token cannot serve as an SMTP password. [Worker sending permissions](headless.md#choose-how-an-alias-can-send) control API and Worker SMTP access per alias. For Gmail connected directly to a provider, manage the SMTP credential at that provider.

### If a test bounces

Check **Email Sending → sending domain → Activity log**. A permanent rejection such as `550 5.1.1` can put the address on Cloudflare’s [suppression list](https://developers.cloudflare.com/email-service/concepts/suppressions/). Recreating the route does not clear that entry. A later attempt can fail before the receiving Worker sees any mail.

If OwnMX reports a blocked submission, check **Email Sending → Suppressions** for both sender and recipient. Check the reason and scope. For a test mailbox you control, confirm routing is enabled and the exact address works before removing a stale hard-bounce entry. Respect complaints and intentional blocks. OwnMX never clears suppressions or retries a rejected submission automatically. Confirm the next test in the destination inbox.

## Disconnect safely

**Delete alias** previews how the Worker would handle future mail at that address, including the first rule that would match and any rules removed with the alias. If you want to block an address covered by a catch-all, keep the exact alias paused. The preview assumes Cloudflare continues routing the address to this Worker.

| Setup status         | What you can do                                                                                                                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed by OwnMX     | **Disconnect route** removes the exact rule after confirmation. The alias remains. A catch-all may receive subsequent mail.                                                                          |
| External · read-only | An existing rule points here. OwnMX will never adopt or remove it, even if its name matches.                                                                                                         |
| Empty                | No matching exact rule was found. Other routes and catch-alls may exist.                                                                                                                             |
| Conflict             | A different, duplicate or disabled rule uses this address. Choose a different alias.                                                                                                                 |
| Changed              | The saved rule changed, disappeared, or creation could not be confirmed. Recheck Cloudflare. **Forget link** only clears the local record. After an interrupted creation, wait a minute and recheck. |
| Unknown              | The check failed. No change is offered.                                                                                                                                                              |

Migration 0008 starts with no recorded ownership. A successful creation records the account, zone, Worker, unique operation, provider ID and rule snapshot. Disconnection checks the current list and reads the exact ID again immediately before removal. Cloudflare’s [delete endpoint](https://developers.cloudflare.com/api/email-routing/rules/methods/delete/) has no documented conditional version check. Avoid editing the rule concurrently in another tool.

For an automatically activated domain use **Disconnect email** above. For a manually connected domain, disconnect any managed routes first. Review local pattern rules before deleting their target aliases. Then choose **Domains → Disconnect**. This removes the empty D1 selection only. Names configured in `DOMAINS` are controlled by deployment configuration. External rules can still deliver to this Worker after a local alias is deleted, so check where that mail will go.

## Check the catch-all

After signing in with Cloudflare, open **Rules → Check catch-all**. The read-only check uses the visible exact zone and account. It distinguishes an inactive rule, a rule pointing to this Worker and a different action. Named routes can still take precedence. For a subdomain without its own zone, check the named routes in the parent zone.

`GET /api/cloudflare/catchall?domain=example.com` requires a delegated Cloudflare session. The response has `routing` and `route`. Check for both `routing: true` and `route: "connected"`. A result of `no_zone` can mean missing access. This check never enables a catch-all or edits existing rules.

## Session boundaries

The Worker exchanges the code server-side. A ten-minute browser-bound cookie holds the PKCE transaction. A separate encrypted, Secure, HttpOnly cookie holds the delegated access token for at most 30 minutes. No refresh token is requested or stored. The Worker rechecks the Cloudflare user on authenticated browser requests. CLI sessions expire independently after at most 15 minutes and contain no Cloudflare credentials. Sign-out clears the cookie and requests token revocation. Revoke the grant directly in Cloudflare if you need to guarantee disconnection.

The setup endpoints require the Cloudflare session. GET `/api/cloudflare/route?address=hello%40example.com` checks the route. The response includes `ownership`, `canCreate`, `canDisconnect` and `canForget`. For a changed rule, `canAuthorizeForget` indicates when only the write permission is missing to clear a stale local link.

A same-origin POST rechecks prerequisites before creation. DELETE removes a verified owned route. POST with `&action=forget` clears only a stale local link. All three writes require the optional rule write permission. The CLI can manage OwnMX aliases and issue read-only MCP grants, but cannot create Cloudflare routes. ChatGPT requires a separate read-only approval.

## Upgrade an existing installation

For routine updates, follow [Backups, upgrades and recovery](recovery.md). Keep the existing Worker name and hostname. If either changes, [plan the switch](#if-the-worker-hostname-changes) before deploying. Changing the application name alone requires no mail DNS changes. When moving from an earlier build with different sign-in or MCP identifiers, use this checklist.

1. **Prepare for reconnection.** Save provider choices, DNS comparisons and event filters. Use the currently deployed version’s [CLI](headless.md#admin-client) to list grants, let queued notifications finish, then revoke the affected grants and disconnect old clients. Revocation removes subscriptions and queued deliveries. A change of OAuth scope alone does not revoke previously issued tokens.
2. **Keep your data.** Back up D1 and save your private configuration. Preserve the `DB` binding, database name and UUID, account and owner IDs, `DOMAINS`, provider settings and `SESSION_SECRET`. For manual installations, apply pending migrations with `wrangler d1 migrations apply DB --remote --config wrangler.jsonc`. Button copies apply migrations during the build. Migration 0007 keeps both Worker sending channels enabled for aliases already configured with a provider. [Review those permissions](headless.md#choose-how-an-alias-can-send) after deployment.
3. **Deploy and sign in again.** For manual installations, run `wrangler deploy --config wrangler.jsonc --keep-vars`. After deployment, reload the portal to get the new JavaScript. Browser settings use new storage keys. Reselect the DNS host, sender and any SES region in **Setup** and save a fresh comparison. Set `OWNMX_ORIGIN` to the HTTPS origin and obtain a new `OWNMX_SESSION` from [`/api/cli`](headless.md#admin-client). Old browser and CLI sessions cannot authenticate to this build.
4. **Reconnect integrations.** Authorize [ChatGPT](chatgpt.md#connect-once) with `ownmx-chatgpt` and `ownmx:read`. Issue fresh [headless MCP tokens](headless.md#connect-a-headless-mcp-client) as needed. The new Worker cannot decrypt old webhook credentials, even with the same session secret. [Resubscribe and verify a test event](chatgpt.md#monitor-an-event). Use event history to check for missed notifications.

### If the Worker hostname changes

Before deploying, register the exact new HTTPS origin plus `/api/cloudflare/callback` on the private Cloudflare OAuth client. Set `CF_ADMIN_ORIGIN` and, if enabled, `MCP_ORIGIN` to the new origin without a trailing slash. Update CLI and MCP endpoints. For a replacement Worker, configure its secrets and bindings before routing traffic. Run the scheduled trigger on just one Worker.

In Cloudflare Email Routing, move a test address first. [Verify forwarding](headless.md#check-a-route-after-a-change), then repoint only the rules that target the previous Worker, including its catch-all if applicable. The portal never overwrites conflicting routes. For [Worker SMTP](manual.md#optional-ownmx-smtp-endpoint), update the Spectrum origin and verify TLS. Keep `SMTP_TLS_HOST` and mail clients aligned with the certificate. Direct provider SMTP is independent of the Worker URL. Keep the previous deployment available for rollback until delivery is verified, then remove the old callback and retire the previous deployment.

## Migration and recovery

- **Upgrading from a shared admin token?** First register the Cloudflare client and check the owner and callback settings. If you have active webhook subscriptions, record which ones to restore and revoke their grants before replacing the old encryption key. Deploy with a fresh 32-byte random `SESSION_SECRET`. Verify sign-in and CLI access, then remove the obsolete `ADMIN_TOKEN` binding and clear old client credentials. Reconnect the affected subscriptions.
- **Locked out?** Recover access to the Cloudflare account, check the registered callback and account permissions, correct the four configuration variables and redeploy through Wrangler. The Worker has no alternate login. Keep the existing database binding and session key unless the key needs replacement.
- **Rotating the key?** Replacing `SESSION_SECRET` invalidates browser and CLI sessions and makes existing encrypted webhook credentials unreadable. Separate MCP grants remain valid until revoked or expired. [Review and revoke grants](headless.md#connect-a-headless-mcp-client) before rotation, then sign in again and reconnect subscriptions. Never paste the key into a login form, a mail client or a chat.
