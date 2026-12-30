# Upgrade and recover OwnMX

See **Administrator** or `setup.release` in the authenticated state response for the release date. Save the exact commit too, especially for custom builds.

Keep the Worker release, private configuration and D1 backup together. A working alias list alone cannot recover route ownership. D1 also contains inbox addresses, SMTP password digests, access grants and possibly encrypted callbacks and DMARC source IPs. Keep exports outside Git, in protected storage. Delete temporary copies after the drill.

## Save a recovery point

1. Finish pending setup and disconnect operations. Record the current Git commit, deployed Worker version, database ID and domain list privately. Save the private Wrangler configuration, OAuth client settings and the original secrets in your password manager. An export cannot recover Worker secrets.
2. Check the account and binding before running any command. Use your installation’s private configuration. For a [Deploy button copy](deploy.md), use its populated `wrangler.toml`. For a manual deployment use your `wrangler.jsonc`. Keep the script below in one terminal. It assumes a local Wrangler 4 installation and the default `DB` binding. For a button copy set `config=wrangler.toml` in the example.

```sh
umask 077
config=wrangler.jsonc
backup_dir="$(mktemp -d "$HOME/ownmx-backup.XXXXXXXX")" &&
  wrangler d1 time-travel info DB --config "$config" --json > "$backup_dir/bookmark.json" &&
  wrangler d1 export DB --remote --config "$config" --output "$backup_dir/ownmx.sql"
```

Keep the [Time Travel bookmark](https://developers.cloudflare.com/d1/reference/time-travel/) with the backup. Check your plan’s retention window. The bookmark and the later [SQL export](https://developers.cloudflare.com/d1/best-practices/import-export-data/) can differ if writes occur between them. Keep the original export untouched. Separately save Cloudflare’s routing rules, publishing settings and DNS inventory. A D1 restore leaves provider configuration as it is.

## Check a restored copy

Use a trusted, complete export from your installation. SQL files are executable. On a private machine, load the export into a fresh file with the SQLite CLI. Stop on any import error and use a new directory for another attempt.

```sh
sqlite3 -bail "$backup_dir/restored.sqlite" < "$backup_dir/ownmx.sql" &&
  node scripts/recovery.mjs "$backup_dir/restored.sqlite"
```

The checker opens the local database read-only. It never contacts Cloudflare. It checks SQLite integrity, foreign keys, the default [D1 migration history](https://developers.cloudflare.com/d1/reference/migrations/), required schema objects, columns and local ownership links. It prints counts and findings without addresses, IDs or credentials. Run it with the code you plan to deploy.

| Result             | Next step                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `checked` (exit 0) | Compare counts with your records. Review each pending migration before upgrading.                                          |
| `failed` (exit 1)  | Check the copy, release and migration ledger. Stop if the import was incomplete or if this checkout predates the database. |
| `review` (exit 2)  | Investigate unfinished operations or missing evidence. Compare current provider state before resuming setup or cleanup.    |

A successful check cannot prove the export contains every row, that stored credentials still work or that a live route is unchanged. Never reconstruct ownership from a similar address. For a fictional recovery drill run `node --test test/recovery.test.mjs`. It restores a previous schema, checks it, applies newer migrations on the disposable copy and reopens it.

## Export forwarding settings

For a running installation, [download one domain’s plan](headless.md#check-a-routing-plan) from the dashboard or CLI. To export all settings for forwarding from a restored copy, use the command below after the check passes.

```sh
node scripts/recovery.mjs "$backup_dir/restored.sqlite" --routes "$backup_dir/routes.json"
```

Use a new output path. This file contains every saved alias and destination in the copy, its effective status and deadline, plus ordered inbound rules. Treat the addresses and patterns as private. Expiry uses the local clock. The export omits credentials, sending permissions, grants, provider rules, ownership records and history. Review the list against the domains you still manage. Recreate expired addresses as paused and verify each inbox before enabling mail. You can [test a copy of the plan offline](headless.md#check-a-routing-plan) before making changes. Keep the full backup for recovery.

## Preview an upgrade

The [Deploy button](deploy.md) creates a separate Git repository. To see what changed, use two local checkouts. Keep the private copy on its deployed commit and check out the release you want in a full clone of the public OwnMX repository. Check `git status` in both first. The preview compares committed snapshots only.

From the **public checkout**, set `previous` to the full 40-character **upstream** commit used for your last installation. The private copy has its own commit IDs. If you don't know the previous upstream commit, compare the files manually instead of guessing from a release date.

```sh
previous=YOUR_PREVIOUS_UPSTREAM_COMMIT
git rev-parse HEAD
node scripts/upgrade-plan.mjs "$previous" ../my-private-copy
```

The command runs locally with Git and Node.js. It reads Git history and file identities, writes nothing and never calls Cloudflare. Confirm that `target` is the commit you intend to install.

- Review `add`, `change` and `remove` on a private branch. These paths changed upstream and still match the old version in your copy. `alreadyUpdated` counts changes you already have.
- Check `review` for template and workflow changes. Keep your populated `wrangler.toml` and apply relevant settings by hand. `conflicts` means a local edit or file collision needs attention.
- `newMigrations` lists SQL files missing from the private commit. Check D1 separately. If `migrationConflict` is true, stop and compare migration names, order and contents. Never replace an applied migration.

Exit `1` means conflicts, and `2` means the comparison failed. Exit `0` still requires reviewing the plan and backing up the database. Private-only changes outside the upstream update are omitted. The preview cannot detect uncommitted changes or verify the running deployment.

## Upgrade an existing copy

1. Record the upstream revision and [preview the upgrade](#preview-an-upgrade). Start a review branch in your private copy. Bring across the code, browser assets, scripts, lockfile and new migrations together. Preserve the Worker name, database ID and sending restrictions. Keep previews off the production database.
2. Run `npm test` and [the full project checks](https://github.com/mintuhouse/ownmx/blob/main/CONTRIBUTING.md) before release. Check the pending list with `wrangler d1 migrations list DB --remote --config "$config"`. Confirm the expected account, database and files. If a migration would break the current Worker, plan a coordinated maintenance window.
3. For the button, review the build command and merge only when ready for the automatic deployment. For manual installs, apply `wrangler d1 migrations apply DB --remote --config "$config"`, then `wrangler deploy --config "$config" --keep-vars` after successful migration. Keep the hostname and binding unchanged. Follow the [identity migration checklist](cloudflare.md#upgrade-an-existing-installation) for older sign-in configurations.
4. Run the [public verification](headless.md#verify-a-deployment), sign in and compare aliases, permissions, DMARC collection and **Aliases → Check routes** with your inventory. Confirm the cron schedule. Use a separate approved [delivery test](quickstart.md#test-both-directions) for inbox proof.

## Recover after an incident

- **Code problem.** Use a [Worker rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) only when the previous code supports the current data and settings. Older code can ignore alias expiry, send reservations or managed report routes. Avoid rolling back behind migration 0011 once these features are in use. A Worker rollback leaves D1 at its current version.
- **Data loss.** Stop writes and scheduled callbacks before restoring. Plan for incoming mail during the outage. Capture the current state first. Choose the last good bookmark in D1 Time Travel and verify the database ID and recovery time. A restore replaces current data and can discard newer changes. For SQL recovery, restore into a separate empty database and inspect it before switching bindings.
- **Before resuming.** Compare settings with live DNS and provider routes. Leave changed or unrecognized records untouched. Recheck paused and expired aliases, deleted identities, SMTP credentials, grants and queued callbacks. Restoring old state can revive access or repeat notifications. Revoke obsolete grants and credentials and reconcile recent submissions against provider logs before retrying. Re-enable one scheduler only after reviewing the queue.
