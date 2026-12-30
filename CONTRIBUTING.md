# Contributing to OwnMX

For sensitive reports, follow [SECURITY.md](SECURITY.md). For a bug or feature, describe the workflow and expected result in an issue. Anyone can open an issue. GitHub limits pull requests to repository collaborators. If you’d like to work on a fix, describe it in an issue first.

## Run locally

With Node.js 24.12 or newer, run `npm test` from the checkout. The offline suite needs no package installation or Cloudflare account.

Choose a starting point and open [the local preview](http://127.0.0.1:8787). Keep it on loopback because it signs you in automatically. Stop the server before switching modes.

- `npm run dev -- --discover` starts onboarding with simulated Cloudflare domains.
- `npm run dev -- --sample` starts the dashboard with aliases, delivery activity and two weeks of DMARC reports.
- `npm run dev -- --empty` starts with configured domains and no aliases.
- `npm run dev` keeps sample data and changes in `.dev.sqlite` between runs.

The first three modes discard changes on exit. Use fictional addresses such as `sales@example.com` and mock provider responses. Keep real messages, credentials, local configuration, database files and deployment output out of commits and screenshots.

### Check onboarding with a keyboard

1. In `--discover` mode, open the [simulated permission denial](http://127.0.0.1:8787/?signin=denied&step=consent#domains). The dashboard should explain the denial once, keep the domain list available and leave all dialogs closed.
2. Tab to **Review DNS** for `pinepost.example` and press Enter. Use `dmarc-reports` as the alias and check **Collect DMARC reports**. Choose **Activate email**. Focus should move to the reserved address error, with your inputs intact.
3. Press Escape. Focus should return to **Review DNS**. Choose **Unchecked** in the filter and review another active domain. Once its DNS result removes the row from the filtered list, closing the dialog should focus **Find a domain**.

## Browser assets

- `node scripts/build-matcher.mjs` rebuilds the playground’s `docs/assets/matcher.js` after changes to `src/pattern.ts` or `src/address.ts`. The public demo and offline CLI share fictional routes in `docs/assets/sample.js`. The parity test compares the browser result with the source matcher.

The dashboard and public docs serve their own fonts and scripts. Keep these assets local and include the upstream licenses.

- `npm run build:ui` uses Vite+ to rebuild `public/vendor/ai-ui.js` from `scripts/ai-ui.js` after a locked install. The two stream helpers from Vercel AI SDK 7.1.20 are the only public exports. Tests and deployments use the checked-in bundle. Keep transports, telemetry and model providers out of it.
- `public/vendor/chart.umd.min.js` is the unmodified browser file from `chart.js@4.6.4/dist`, including `@kurkle/color@0.6.6` (MIT). It loads only for a populated DMARC chart.
- Both copies of `Geist.woff2` come from `geist@1.10.0/dist/fonts/geist-sans/Geist-Variable.woff2` (SIL OFL 1.1). Pages and the Worker publish from separate directories.

When updating these files, check the source archives against npm integrity metadata, review the contents and update the asset hashes in `test/portal.test.mjs`. Exercise the preview without external network access.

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
