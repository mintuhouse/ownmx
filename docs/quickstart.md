# Your first address with OwnMX

Give people an address like `hello@example.com` and read the mail in your usual inbox. OwnMX forwards messages to you. When you reply, your mail app sends through the SMTP provider you choose.

[Watch the four 30-second tours](https://mintuhouse.github.io/ownmx/#walkthroughs) or follow the steps below. To go straight to a new Worker, use the [Deploy to Cloudflare button](deploy.md).

## Try the local demo

With Git and Node.js 24.12+ or 26, run these commands in a terminal. The demo uses sample records and a temporary database. It needs no Cloudflare account, installs no packages and sends no mail.

```sh
git clone https://github.com/mintuhouse/ownmx.git &&
  cd ownmx &&
  npm run dev -- --discover
```

1. Open [Domains in the demo](http://127.0.0.1:8787/#domains). Choose **Review DNS** beside `pinepost.example`.
2. Keep `hello` and the sample inbox. Choose **Activate email**. In **Setup**, look for **Managed by OwnMX** and expand **View records and migration plan**.
3. Under **Test forwarding**, choose **Start test → Simulate forward → Simulate receipt** to try the inbox check. The demo sends no mail.
4. Choose **Disconnect email** and confirm. Review the same domain again. The mail records should be **Empty**.

Want to try a domain that already receives mail? [Watch how to add one alias](https://mintuhouse.github.io/ownmx/#route). Review `northpine.example`, choose **Connect domain**, and create `news` with the sample inbox. **Connect route** adds just that address. **Disconnect route** leaves the alias saved.

![The news alias and its Cloudflare route on the sample domain](assets/route.jpg)

Press Ctrl+C to stop the demo and discard the sample database. To explore a domain with mail history, run `npm run dev -- --sample` and open [Aliases](http://127.0.0.1:8787/#aliases). Try [Ask OwnMX](architecture.md#dashboard-and-local-answers) or [read a DMARC report](dmarc.md#read-the-chart).

## Deploy on Cloudflare

Stay in the `ownmx` directory. Sign in to Wrangler 4 with a Cloudflare account that has at least one visible domain. For an installation without the dashboard, follow the [headless guide](headless.md).

1. Create a new database with `wrangler d1 create ownmx`. If prompted to update the public `wrangler.toml` template, decline. Copy the database UUID and pick an unused Worker name.
2. Run setup in your terminal. Paste the database UUID, then enter your planned Worker URL in the form `https://worker.account.workers.dev`. Use your own Worker name and account subdomain without a trailing slash.

   ```sh
   node scripts/init.mjs --discover
   ```

3. [Register a private Cloudflare OAuth client](cloudflare.md) using the callback printed by the script. Include the optional setup permissions for automatic activation. Set `CF_ACCOUNT_ID` and `CF_CLIENT_ID` in `wrangler.jsonc`. Leave `CF_ADMIN_ID` empty unless you already know your Cloudflare user ID. Keep that file and `.env.ownmx` private.
4. Deploy, then paste only the `SESSION_SECRET` value from `.env.ownmx` at the final prompt.

   ```sh
   wrangler d1 migrations apply DB --remote --config wrangler.jsonc &&
     wrangler deploy --config wrangler.jsonc &&
     wrangler secret put SESSION_SECRET --config wrangler.jsonc
   ```

5. Open the Worker URL. If you left `CF_ADMIN_ID` empty, choose **Find my user ID** and sign in as the owner. Copy your user ID into `CF_ADMIN_ID` in your private `wrangler.jsonc`, then run `wrangler deploy --config wrangler.jsonc` again. The lookup alone grants no admin access.
6. Return to the Worker URL and choose **Sign in with Cloudflare**. You can review domains before connecting any of them.

## Connect one address

In OwnMX, choose **Domains → Review DNS**. If a lookup is incomplete, **Retry DNS** repeats the read-only checks. If there’s no verified inbox for automatic setup, add a destination outside your managed domains in Cloudflare Email Routing. Confirm the email in that inbox, then choose **Recheck inboxes** in the same dialog.

- **Unused domain.** Confirm nobody sends or receives mail on the domain or its subdomains. Six empty checks alone cannot establish that. Choose **Allow email setup in Cloudflare**, review the alias and inbox, optionally select [**Collect DMARC reports**](dmarc.md), then **Activate email**. This adds routing, transactional sending and a DMARC `p=reject` policy that can affect subdomains. [Keep Setup open until activation finishes](cloudflare.md#activate-email-on-an-unused-domain).
- **Cloudflare already receives mail.** Choose **Connect domain** and create an alias. Connect only an **Empty** exact route. Leave external rules alone. If you see **Conflict**, choose another address.
- **Another provider receives mail.** Keep the current MX records. They control incoming mail for the whole domain. Follow the [migration and rollback guide](migration.md) before switching.

## Make a temporary address

In **Aliases → New alias**, choose **Generate random name**, pick a verified inbox and set **Auto-pause** to 24 hours, 7 days or 30 days. Save, then check the route in **Setup** before using the address. The first alias created by **Activate email** stays permanent.

When time runs out, OwnMX rejects mail to that address even with a catch-all. It also blocks Worker sending and invalidates the OwnMX SMTP password. The alias stays reserved. Choose **Activate alias** to reuse it. Direct provider credentials in Gmail or other clients keep working until you revoke them at the provider.

In **Aliases**, choose **Expires soon** to see active addresses due to pause in the next seven days, earliest first. Or open **Ask OwnMX** and choose **Which aliases expire soon?**

Choose **Rule targets** to see which aliases handle mail for enabled rules. If a rule points to a paused or expired alias, matching mail is rejected. OwnMX won’t try another rule. To keep those messages flowing, open **Rules** and choose a different target or select the alias to extend its deadline.

### Optional browser shortcut

For a Chromium browser, review the [extension source](https://github.com/mintuhouse/ownmx/tree/main/extension) in your checkout. Open the browser’s extensions page, enable Developer mode, choose **Load unpacked** and select the `extension` directory. No build is needed.

Enter your HTTPS dashboard origin and a connected mail domain. Choose **Review in OwnMX**. Sign in if asked, choose a destination and save the alias. The shortcut stores only those two settings locally. It requests no browser permissions and reads no page content. The draft travels in the URL fragment. During sign-in, the dashboard can keep it in this tab for ten minutes. If browser storage is disabled, reopen the shortcut after signing in.

## Test both directions

1. **Receive first.** In **Setup**, resolve any **Wait before testing** message. Mail can bounce while Cloudflare Email Routing shows **Syncing**. Wait for **Enabled**, then choose **Recheck Cloudflare**. Choose **Start test**. Send a message with the displayed subject from another mailbox to the exact alias, then choose **Refresh** in the forwarding check. OwnMX shows new forwarding attempts and cannot match subjects. Check each inbox and spam folder for the exact subject before choosing **Found in every inbox**. Rechecking the route or leaving Setup clears this local confirmation.
2. **Send from the alias.** Choose SES for general correspondence or Cloudflare for transactional mail. [Verify your domain and create SMTP credentials](manual.md#send-with-cloudflare-or-ses). In **Sending → Client settings**, select your provider. Enter those settings in Gmail under **Accounts and Import → Send mail as** and confirm the forwarded verification email.
3. **Check the received copy.** Send directly from your alias to a mailbox you can inspect. In Gmail, open **Show original** and check SPF, DKIM and DMARC. Forwarding can change the envelope, so use the direct message for this check.

## If a test fails

Choose **View activity** from an alias’s menu or **Review activity** in Setup. This selects the alias for you. Filter by **Failures** and expand an event for next steps. Use **All aliases** to include addresses you’ve since removed. Direct SMTP activity lives at the sending provider.

- **Setup pending** can take a few minutes. Use **Retry setup** after propagation. For **Review required**, inspect Cloudflare first. Some changes may already have succeeded.
- **Missing mail.** Gmail can hide a copy sent back to the same inbox. Check **Activity**, spam and the destination inbox before resending.
- **Partial forwarding.** Choose **Review activity** to see attempts for the alias. A result like **Forwarded to 1 of 2** means one destination accepted the forward. Check each inbox and Cloudflare’s activity log. Resending to the alias could duplicate a successful forward.
- **Blocked send.** A bounce during setup can block later delivery. [Check the sending log and suppression list](cloudflare.md#if-a-test-bounces) for both addresses.

## Disconnect safely

Use **Disconnect email** for automatic setup. OwnMX checks what it created and stops if anything changed. For a manually connected domain, [disconnect managed routes](cloudflare.md#disconnect-safely) before removing aliases and the empty domain. Remove any Gmail sender and revoke its SMTP credentials separately.
