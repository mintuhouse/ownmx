# OwnMX

Use `hello@example.com` in the inbox you already check. OwnMX forwards incoming mail to one or more verified addresses. Reply from your domain in Gmail or another mail app using your provider’s SMTP settings.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mintuhouse/ownmx)

[Try routing in your browser](https://mintuhouse.github.io/ownmx/#playground) · [Quickstart](docs/quickstart.md) · [Deployment guide](docs/deploy.md) · [Watch the demos](https://mintuhouse.github.io/ownmx/#walkthroughs)

[![OwnMX showing a verified inbox and a connected forwarding rule on a sample domain](docs/assets/setup.jpg)](https://mintuhouse.github.io/ownmx/#domain)

**30-second tours** · [Set up a domain](https://mintuhouse.github.io/ownmx/#domain) · [Add one alias](https://mintuhouse.github.io/ownmx/#route) · [Read DMARC reports](https://mintuhouse.github.io/ownmx/#dmarc) · [Ask OwnMX](https://mintuhouse.github.io/ownmx/#ask)

## Is it a fit?

OwnMX is for one owner running low-volume mail on Cloudflare Workers. It uses D1 for settings and delivery events. Messages stay in your inbox. There’s no mailbox server to maintain, and you can run without the dashboard.

- **Receiving** requires Cloudflare DNS and Email Routing. Use exact aliases, wildcards, regular expressions or a catch-all.
- **Sending** uses Amazon SES or Cloudflare Email Sending for Worker submissions. Cloudflare supports transactional mail only. For personal replies, connect your mail app directly to a suitable SMTP provider.
- **Existing mail** keeps working at its current provider until you change routing. [Plan a migration](docs/migration.md) before changing MX records.

The button creates a copy of the project. [Finish owner sign-in](docs/deploy.md#2-set-up-owner-sign-in) after deployment. Connecting a domain is separate. On an unused domain, **Activate email** sets up forwarding, sending and DMARC `p=reject`. Disconnect only removes unchanged settings that OwnMX created.

## Try it locally

With Git and Node.js 24.12+ or 26, run the demo without installing packages.

```sh
git clone https://github.com/mintuhouse/ownmx.git &&
  cd ownmx &&
  node examples/try-routing.mjs
```

The example runs the Worker against an in-memory database. Try `node examples/try-routing.mjs shop-launch shop-old`. Both addresses match `shop-*`, but the paused exact alias blocks mail to `shop-old` even with a catch-all.

To [test your routing rules](docs/headless.md#check-a-routing-plan) before a change, run `node scripts/check-routes.mjs examples/routes.json examples/cases.json`. It works offline and returns a failing exit code for CI when an address goes to the wrong inbox.

For the dashboard, run this from the same directory.

```sh
npm run dev -- --discover
```

Open [the demo](http://127.0.0.1:8787/#domains), choose **Review DNS** next to `pinepost.example` and click **Activate email**. Try **Disconnect email** to undo it. The demo uses sample data and sends no mail.

To explore the dashboard with mail history, stop the demo and run `npm run dev -- --sample`. In **Aliases**, choose **Check routes** to find missing or conflicting rules. Open the external route for `hello@northpine.example` and choose **Start test** to simulate a forward and confirm receipt. Check [Activity](http://127.0.0.1:8787/#activity) for partial forwards or open [DMARC reports](http://127.0.0.1:8787/#dmarc) to see which messages failed alignment. Both demos discard changes on exit.

In the dashboard, **Ask OwnMX** can answer “What failed recently?” or “Which aliases are paused?” The [read-only helper](docs/architecture.md#dashboard-and-local-answers) runs in your browser without an AI service or API key.

## Guides

| I want to…                             | Start here                                                                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Plan DNS and SMTP setup                | [Offline provider guide](docs/headless.md#provider-guide)                                           |
| Set up a Worker and sign in            | [Deploy button](docs/deploy.md) or [manual installation](docs/manual.md)                            |
| Add an address or move an existing one | [Domains and routes](docs/cloudflare.md) · [Migration](docs/migration.md)                           |
| Reply from my domain                   | [SMTP settings](docs/manual.md#send-with-cloudflare-or-ses) · [Gmail](docs/manual.md#connect-gmail) |
| Check why mail failed                  | [Troubleshooting](docs/quickstart.md#if-a-test-fails) · [DMARC reports](docs/dmarc.md)              |
| Count failed forwards and submissions  | [Read-only MCP example](docs/headless.md#count-mail-failures)                                       |
| Automate routing and events            | [API and CLI](docs/headless.md) · [ChatGPT and MCP](docs/chatgpt.md)                                |
| Create a short-lived address           | [Random aliases and the browser shortcut](docs/quickstart.md#make-a-temporary-address)              |
| Update an installation                 | [Backups, upgrades and recovery](docs/recovery.md)                                                  |

## Contribute

[How it works](docs/architecture.md) · [Development and tests](CONTRIBUTING.md) · [Issues](https://github.com/mintuhouse/ownmx/issues) · [Report a vulnerability privately](SECURITY.md)

[![Checks](https://github.com/mintuhouse/ownmx/actions/workflows/checks.yml/badge.svg)](https://github.com/mintuhouse/ownmx/actions/workflows/checks.yml) [MIT license](LICENSE)
