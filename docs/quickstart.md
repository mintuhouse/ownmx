# Your first address with OwnMX

Give people an address like `hello@example.com` and read the mail in your usual inbox. OwnMX forwards messages to you. When you reply, your mail app sends through the SMTP provider you choose.

[Watch the four 30-second tours](https://mintuhouse.github.io/ownmx/#walkthroughs) or follow the steps below. To go straight to a new Worker, use the [Deploy to Cloudflare button](deploy.md).

## Try the local demo

With Git and Node.js 24.12+ or 26, run these commands in a terminal. The demo uses sample records and a temporary database. It needs no Cloudflare account, installs no packages and sends no mail.

```sh
git clone https://github.com/mintuhouse/ownmx.git
cd ownmx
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

1. Create a new database with `wrangler d1 create ownmx`. Copy its UUID and pick an unused Worker name.
2. Replace the sample UUID and Worker URL below. Use your exact HTTPS address without a trailing slash.

   ```sh
   node scripts/init.mjs --discover 11111111-aaaa-4bbb-8ccc-111111111111 https://ownmx.example.workers.dev
   ```

3. [Register a private Cloudflare OAuth client](cloudflare.md) using the callback printed by the script. Include the optional setup permissions for automatic activation. Fill in `CF_ACCOUNT_ID`, `CF_ADMIN_ID` and `CF_CLIENT_ID` in `wrangler.jsonc`. Keep that file and `.env.ownmx` private.
4. Deploy, then paste only the `SESSION_SECRET` value from `.env.ownmx` at the final prompt.

   ```sh
   wrangler d1 migrations apply ownmx --remote
   wrangler deploy
   wrangler secret put SESSION_SECRET
   ```

5. Open the Worker URL and choose **Sign in with Cloudflare**. You can review domains before connecting any of them.

## Connect one address

In OwnMX, choose **Domains → Review DNS**. If a lookup is incomplete, **Retry DNS** repeats the read-only checks. If there’s no verified inbox for automatic setup, add a destination outside your managed domains in Cloudflare Email Routing. Confirm the email in that inbox, then choose **Recheck inboxes** in the same dialog.

- **Unused domain.** Confirm nobody sends or receives mail on the domain or its subdomains. Six empty checks alone cannot establish that. Choose **Allow email setup in Cloudflare**, review the alias and inbox, then **Activate email**. This adds routing, transactional sending and a DMARC `p=reject` policy that can affect subdomains. [Keep Setup open until activation finishes](cloudflare.md#activate-email-on-an-unused-domain).
- **Cloudflare already receives mail.** Choose **Connect domain** and create an alias. Connect only an **Empty** exact route. Leave external rules alone. If you see **Conflict**, choose another address.
- **Another provider receives mail.** Keep the current MX records. They control incoming mail for the whole domain. Follow the [migration and rollback guide](migration.md) before switching.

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
