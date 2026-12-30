# Collect aggregate DMARC reports

OwnMX summarizes aggregate feedback for a selected domain. It never requests forensic reports or changes policy based on a report. Apply all pending migrations before deploying. Migration 0010 adds the processor and 0011 adds optional setup for new domains. Keep the scheduled trigger enabled for expiry.

## Read the chart

Each bar groups messages by the UTC date OwnMX received the report. Receivers can report on overlapping periods. The chart only includes dates with reports, so a gap doesn’t prove that mail stopped. Expand **Daily counts** for exact totals or open a report to check individual sources.

[Watch the DMARC tour](https://mintuhouse.github.io/ownmx/#dmarc) or run `npm run dev -- --sample` from the [local checkout](quickstart.md#try-the-local-demo) and open [DMARC](http://127.0.0.1:8787/#dmarc).

![Sample DMARC totals and a chart showing messages by report arrival](assets/dmarc.jpg)

In this sample, 482 of 492 messages passed. Under **Received reports**, open the first report. Two messages from `203.0.113.4` failed both SPF and DKIM alignment. **Disposition** is `none`, so the receiver reported no DMARC action on those messages. A failed check alone doesn’t tell you whether a message reached the inbox.

Choose **With failures only** to narrow the list. The chart still covers all reports. Above the list, **Failed sources** ranks up to five IPs by failed messages across the full window. In this sample, one source accounts for all 10 failures across five reports. Compare unfamiliar IPs with your senders before changing policy.

## Setup

### New domain without existing mail

In [automatic setup](cloudflare.md#activate-email-on-an-unused-domain), select **Collect DMARC reports** before activating email. This option starts off. OwnMX reserves `dmarc-reports@example.org` on your domain, includes the same-domain `rua` destination in its new `p=reject` policy and adds an exact Worker route. The report address cannot forward ordinary mail or send messages.

Open **DMARC** after sending your first messages. Participating receivers usually report daily. To remove this configuration, use **Disconnect email** in Setup. After checking its saved records and routes, OwnMX removes the mail setup and permanently deletes that domain’s saved reports. The processor cannot be disabled independently for this setup.

### Already connected or using manual setup

1. In **DMARC**, select a managed domain and choose **Enable processor**. Review how OwnMX handles `dmarc-reports@example.org` today. If a wildcard or catch-all forwards it, confirm that nobody needs ordinary mail at that address. Enabling reserves it for reports. An existing exact alias blocks reservation.
2. Create an exact Cloudflare Email Routing rule for that address with the OwnMX Worker as the action. Leave existing routes intact. The receiving MX must be Cloudflare. Another inbound adapter requires its own trusted authentication checks.
3. Request feedback by adding `rua=mailto:dmarc-reports@example.org` to the single existing DMARC TXT record. Substitute your own domain. Append the address with a comma if rua already exists. Preserve all other tags and destinations. If another administrator manages the policy, ask them to add the address. Editing a record from automatic setup prevents automatic disconnect until you reconcile ownership. Do not overwrite an existing or inherited policy. A new domain with no policy can begin with monitoring (`p=none`).
4. After sending mail, check **DMARC**. Participating receivers typically send daily summaries. A missing report does not prove a failure. Expand a report to see counts by source IP, aligned SPF and DKIM results, and the action the receiver took. DMARC passes when either mechanism aligns and passes. Disposition can differ from the requested policy. Investigate unexpected senders before changing enforcement.

Use a same-domain destination. [RFC 9990](https://www.rfc-editor.org/rfc/rfc9990.html) describes aggregate reporting, duplicate handling and authorization for external report destinations. See [RFC 9989](https://www.rfc-editor.org/rfc/rfc9989.html) for policy and alignment.

## Privacy and limits

The processor follows [Cloudflare’s receiving MX guidance](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/#authentication-results). It requires a DMARC pass in the first raw Authentication-Results field from mx.cloudflare.net. Authentication of the envelope carrying the report does not establish the accuracy of a reporter’s claims. The published policy domain must match the reserved recipient domain. Unknown, malformed or oversized input at a reserved address is rejected and never forwarded.

The parser accepts a bounded subset of current and legacy XML with one attachment, including base64 gzip or single-file ZIP. Both raw email and expanded XML are limited to 1 MiB. It rejects DTDs, arbitrary entities and reports exceeding 1,000 source rows. It ignores duplicate reporter and report ID pairs per domain. Overlapping reports with different IDs may count the same traffic twice. Per domain the 30-day window admits up to 512 reports and 5,000 rows. This is intended for low-volume deployments.

D1 holds the reporter label, policy domain and action, reporting period, receipt time, source IPs, counts, alignment and disposition, and a hashed duplicate key. Reports expire from the dashboard after 30 days and are purged on the next scheduled run. Raw messages, XML and attachments are discarded. Source data stays out of webhooks and MCP. Protect database backups separately.

To stop a manually configured processor, remove only your added rua destination and dedicated routing rule, then choose **Disable processor**. Review the report count and the match that would take over. If a Cloudflare catch-all still delivers mail to OwnMX, a local rule could forward late reports to an inbox. Cancel if that would expose reports to the wrong people. **Delete and disable** immediately erases all stored reports for the domain, including expired summaries awaiting cleanup.

## Headless access

Run `node scripts/admin.mjs preview-dmarc example.org` with an [admin session](headless.md#admin-client) before changing collection. This read-only check uses `GET /api/dmarc/preview?domain=example.org`. It returns the report address, whether the processor is enabled, its stored report count and the local routing result in `withoutProcessor`. If `automatic` is true, manage collection through **Setup**. The check assumes mail reaches the Worker and omits report contents and forwarding inboxes.

The owner session and administrative CLI grant support `GET /api/dmarc?domain=example.org` and `PUT /api/dmarc` with JSON `{"domain":"example.org","enabled":true}`. Set enabled to false to disable and erase. Both return the collection state, suggested setup values and recent summaries. Keep these responses private.
