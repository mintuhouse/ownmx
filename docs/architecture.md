# How OwnMX works

One Cloudflare Worker routes mail for a single owner. D1 stores configuration and operational history. The destination inbox stores the messages. Start in `src/index.ts` to follow any of the four Worker entry points.

```text
Cloudflare Email Routing -> email()     -> alias or rule -> verified inboxes
Portal, CLI, MCP client  -> fetch()     -> authorized APIs
SMTP via Spectrum TLS    -> connect()   -> Cloudflare or Amazon SES
Cloudflare Cron          -> scheduled() -> expiry and webhook retries

Gmail using provider SMTP goes directly to the provider.
```

## Who can change what

The dashboard loads `public/start.js` and its shared controls first. The Worker checks access before returning settings. Only then does the browser load the workspace in `public/app.js`. An empty installation skips alias and collector queries. For managed domains, D1 returns a password indicator without returning password hashes to the dashboard handler.

The optional portal in `public/` and the [admin CLI](headless.md) call the same HTTP API. Removing the static assets keeps the API available. `src/cloudflare-auth.ts` checks the configured owner and account. Cloudflare setup requires the owner's browser session, the correct origin for writes and the relevant OAuth permissions.

CLI sessions carry no Cloudflare credentials. Separate [MCP grants](chatgpt.md) allow clients to read summaries across managed domains and subscribe to events. They cannot change routes or send mail.

## Dashboard and local answers

The dashboard calculates activity totals from the events on screen. [DMARC reports](dmarc.md) use a separate 30-day window. Both read from the Worker and its D1 database. Chart.js runs in the browser when reports are available. No third-party analytics service receives this data.

[Watch Ask OwnMX](https://mintuhouse.github.io/ownmx/#ask) or try it in the [sample dashboard](quickstart.md#try-the-local-demo). Choose **Ask OwnMX → What failed recently?** to check up to 15 recent Worker events for the selected domain. Choose **Open Activity** and filter by **Failures** to look further back.

![Ask OwnMX reporting two mail failures in the last 15 sample events](assets/ask.jpg)

Ask OwnMX uses rules in `public/answers.js` and Vercel AI SDK UI to display progress and answers. Only recent activity and DMARC questions need an extra read from the Worker. The question stays in the browser. Closing the dialog clears it. There’s no model connection, chat history or ability to change settings.

The [ChatGPT connector](chatgpt.md) is separate and optional. Enabling it shares the documented metadata with the authorized client.

## How a domain becomes managed

`withDomains` in `src/cloudflare-domains.ts` combines names configured in `DOMAINS` with explicitly connected domains in D1. Discovery alone leaves a zone unmanaged. Connecting a domain leaves DNS unchanged.

[Automatic activation](cloudflare.md) is a separate operation. `src/mail-setup.ts` saves progress in `mail_setups` so interrupted setup can resume. `src/cloudflare-route.ts` records the rule ID and original settings in `route_ownership`.

Disconnect checks current provider state against those records. Missing evidence or an unexpected change stops removal. An existing route pointing at this Worker stays external. Use the [migration guide](migration.md) for existing mail service.

## Follow a message

For inbound mail, `src/mail.ts` checks for a reserved [DMARC collector](dmarc.md) first. Otherwise `src/rules.ts` tries the exact alias, enabled wildcard and regex rules in priority order, then the catch-all. A paused match stops delivery. Patterns only select a forwarding target.

The Worker checks for forwarding loops again at delivery. If every forward fails, it reports failure upstream. If any succeed, it records the counts and avoids replaying successful deliveries.

For outgoing mail, `src/aliases.ts` checks API permission. The optional Worker SMTP listener in `src/smtp.ts` checks separate credentials and rechecks authorization at submission. Both use `src/delivery.ts`. Provider acceptance alone cannot prove inbox delivery. Revoke direct SMTP credentials at the provider.

## What OwnMX stores and retries

Protect D1 backups. They contain forwarding destinations and may include source IPs from DMARC summaries. The Worker expires those summaries after 30 days.

`src/journal.ts` keeps up to 1,000 events from the last seven days. Events include the alias, action and counts. Keep destinations, message content and provider responses out of events.

A D1 trigger queues matching webhook notifications. `src/events.ts` retries transient failures up to five total attempts. The queue never contains mail. A journal failure must never cause a resend.

## Before changing behavior

Add a regression test in `test/` with simulated providers. For schema changes, add a numbered file in `migrations/` and test reopening an upgraded database. Run `npm test` and `npm run check`. Use `npm run dev -- --discover` to exercise setup locally with sample data.
