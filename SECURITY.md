# Reporting a security issue in OwnMX

Use [GitHub’s private vulnerability report](https://github.com/mintuhouse/ownmx/security/advisories/new). If the form is unavailable, open a public issue asking for a private reporting channel. Use the title **Private contact requested** and leave out all details about the issue. Keep sensitive findings out of public issues, pull requests and discussions.

In the private report, include the affected commit, deployment mode, required permissions, expected behavior, observed impact and minimal steps to reproduce with fictional data. Mention which boundary is affected, such as Cloudflare sign-in, forwarding rules, SMTP submission, MCP grants or event webhooks.

Remove credentials, cookies, OAuth codes, callback links, message contents, real addresses and account identifiers from any evidence. Use [sample DMARC data](test/dmarc.test.mjs) in place of real reports or source IPs. Reproduce on an isolated installation you control and avoid sending test mail to third parties.

## If a credential was exposed

Revoke the credential at its issuer immediately, even if you already removed the exposed value.

- **Direct SMTP** — Revoke the credential at the provider. Pausing the alias or removing it from Gmail leaves that credential active.
- **OwnMX SMTP** — In **Sending**, open **Client settings → Worker settings and tests → Revoke password** for the alias. Forwarding can stay enabled.
- **MCP token** — [Revoke the grant by ID](docs/headless.md#connect-a-headless-mcp-client). It survives session key rotation.
- **Worker session secret** — Follow the [key rotation instructions](docs/cloudflare.md#migration-and-recovery) and check active grants and webhook subscriptions.
