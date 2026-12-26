# Contributing to OwnMX

For sensitive reports, follow [SECURITY.md](SECURITY.md). For a bug or feature, describe the workflow and expected result in an issue. Anyone can open an issue. GitHub limits pull requests to repository collaborators. If you’d like to work on a fix, describe it in an issue first.

## Run locally

With Node.js 24.12 or newer, run `npm test` from the checkout. The offline suite needs no package installation or Cloudflare account.

Choose a starting point and open [the local preview](http://127.0.0.1:8787). Keep it on loopback because it signs you in automatically. Stop the server before switching modes.

- `npm run dev -- --discover` starts onboarding with simulated Cloudflare domains.
- `npm run dev -- --empty` starts with configured domains and no aliases.
- `npm run dev` keeps sample data and changes in `.dev.sqlite` between runs.

The first two modes discard changes on exit. Use fictional addresses such as `sales@example.com` and mock provider responses. Keep real messages, credentials, local configuration, database files and deployment output out of commits and screenshots.

## Make a change

- Keep routing and authorization decisions in the Worker. Check how API changes affect the portal, CLI and MCP clients. Keep headless deployments usable without static assets.
- Add regression tests as `test/*.test.mjs` so `npm test` runs them. For mail changes, cover the failure case too, such as a paused alias or an unverified destination.
- Add database changes as a new numbered file in `migrations/`. Explain the upgrade path for installations with existing aliases.
- Update the relevant guide when changing setup, permissions or provider behavior.

## Check your work

```sh
npm ci --ignore-scripts
npm run check
npm test
```

The checks run Vite+ formatting, lint and types, then Knip. Run `npm run knip` to check the module graph alone. The [Knip configuration](knip.json) marks the Worker and admin portal as production entry points with a trailing `!`. Node’s automatic test discovery would treat every helper in `test/support` as an entry point, so the configuration lists the test suites explicitly. Register standalone commands there too. Use `npm run format` to apply formatting and review the resulting diff. For retry timing changes, the longer offline check is `node --test test/soak/retries.test.mjs`.

Describe the outcome and any untested paths in the pull request. Offline checks cannot establish inbox delivery. If you test live, use a separate installation, a domain you control and consenting recipients.

## Website and releases

The [website](https://mintuhouse.github.io/ownmx/) lives in `docs/`. The Worker serves `public/` separately. Edit the Markdown guides once for GitHub and the website. Add new guides to the navigation in `docs/_layouts/default.html`. For a quick look at the landing page and videos, run `python3 -m http.server 8080 --bind 127.0.0.1 --directory docs` and open [localhost](http://127.0.0.1:8080/). GitHub Pages renders the Markdown and layout during publication.

Use the local discovery demo for illustrations. Only publish reviewed examples with fictional addresses. Keep original recordings and private sessions outside the repository. Include text steps with every walkthrough.

Pull requests run the [checks workflow](.github/workflows/checks.yml) with read-only access. Merging to `main` publishes the documentation on GitHub Pages. This repository holds no production deployment credentials. A [Cloudflare deployment](docs/deploy.md) builds from the operator’s own copy. Review changes to dependencies, permissions, bindings and migrations before updating an installation. Follow the [upgrade checklist](docs/cloudflare.md#upgrade-an-existing-installation) and [verify the deployment](docs/headless.md#verify-a-deployment).
