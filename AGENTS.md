# Working on OwnMX

OwnMX is a single-owner, low-volume email router. Keep the Worker and the optional admin UI usable independently. The Worker handles forwarding and outbound submission. Message storage stays with the recipient’s mail service.

## Before editing

- Read [README.md](README.md) and the relevant guide in [docs](docs/). Check the worktree for existing work. Fetch `origin/main` and make sure the current branch includes the fetched tip before starting. Base new branches and worktrees on that tip. Preserve unrelated changes.
- Prefer a small change with a regression test. Use existing Web APIs and Node built-ins where feasible. Keep runtime dependencies at zero unless a concrete need justifies one. Explain dependency changes and review the lockfile.
- Keep private configuration, local databases, recordings, real inboxes, credentials and raw messages outside Git. Use reserved example domains and simulated provider responses. Read [SECURITY.md](SECURITY.md) for private reports.
- Repository instructions do not authorize publishing, deployment, mail, domain imports, OAuth grants, DNS edits or route changes. Use the local preview and offline tests unless the operator has specifically requested live work.

## Where to change things

| Area                                   | Files                                                                                                                       |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Worker entry points and authorization  | `src/index.ts`, `src/http.ts`, `src/cloudflare-auth.ts`, `src/aliases.ts`                                                   |
| Cloudflare inventory, routes and setup | `src/cloudflare-client.ts`, `src/cloudflare-domains.ts`, `src/cloudflare-route.ts`, `src/mail-setup.ts`                     |
| Incoming mail and matching             | `src/mail.ts`, `src/rules.ts`, `src/pattern.ts`                                                                             |
| Provider adapters and SMTP             | `src/delivery.ts`, `src/smtp.ts`, `src/permissions.ts`                                                                      |
| Dashboard charts and local answers     | `public/metrics.js`, `public/answers.js`, `public/assistant.js`, `scripts/build-ui.mjs`                                     |
| Portal shell and shared controls       | `public/app.js`, `public/ui.js`, `dev.mjs`                                                                                  |
| Domain setup and migration             | `public/domains.js`, `public/forwarding.js`, `public/providers.js`, `public/setup.js`, `public/migration.js`, `src/dns*.ts` |
| Aliases, rules, activity and DMARC     | `public/aliases.js`, `public/rules.js`, `public/activity.js`, `public/dmarc.js`, `public/flow.js`, `src/dmarc.ts`           |
| CLI and deployment diagnostics         | `scripts/`, `wrangler.example.jsonc`                                                                                        |
| MCP and event delivery                 | `src/mcp.ts`, `src/tools.ts`, `src/oauth.ts`, `src/journal.ts`, `src/events.ts`                                             |

## Invariants

- Authorize before accessing private data. A discovered zone becomes managed only after explicit connection. Check the owner, account, scope and origin for delegated operations. Keep CLI and MCP grants distinct.
- Exact addresses take priority over patterns. A paused match rejects delivery. Patterns never grant permission to send. Block forwarding loops in writes and at delivery. Avoid duplicate submissions after partial success.
- Check API and SMTP access independently. Recheck the authenticated identity at submission. Direct SMTP credentials remain under the provider’s control.
- Keep event and MCP output limited to the documented metadata. Never include secrets, forwarding destinations, message content or raw provider responses.
- Add numbered D1 migrations instead of changing deployed migrations. Test upgrades with existing rows and database reopenings. Keep selected domains available to HTTP, inbound mail, SMTP and scheduled jobs.
- Preserve a usable API-only deployment. Register any new public module in the local preview and new standalone entry points in `knip.json`. Pass page data and actions from `public/app.js` to each screen. Keep browser-independent decisions in `flow.js`, `setup.js` or `migration.js` for offline tests. Escape user-controlled values in HTML and respect the content security policy.

## Validate and deliver

Use Node 24.12+ or 26. Run `npm test` without installing anything. For the full checks run `npm ci --ignore-scripts` and `npm run check`. Use `npm run dev -- --discover` for a disposable first-run preview at `http://127.0.0.1:8787/`. See [CONTRIBUTING.md](CONTRIBUTING.md) for other checks.

For authorized GitHub commits use `gh api graphql` with `createCommitOnBranch` and the expected remote head. Confirm GitHub verified the signature and that the remote Git tree equals the validated local tree. Never overwrite a concurrent change. Review scope, correctness, complexity and tests before reporting the result. Disclose any untested paths.

## Website and templates

GitHub Pages publishes `docs/` from `main`. Keep it separate from the private dashboard in `public/`. Use fictional data from the disposable preview for public examples. Check the walkthroughs against current UI labels and update their text alternatives when they change.

Keep [browser assets](CONTRIBUTING.md#browser-assets) self-hosted. Ask OwnMX may read the selected domain’s summaries. Keep questions in the browser and preserve the read-only boundary.

Keep the public `wrangler.toml` for the [Cloudflare button](docs/deploy.md) aligned with `wrangler.example.jsonc`. The template ID is a placeholder. Never copy deployment identifiers, secrets or live permissions into either file. The button targets the operator’s copy. Use an explicit private config for manual deployments.
