# Deploy OwnMX to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mintuhouse/ownmx)

Use the button for a **new installation**. It sets up one Worker, the dashboard and a D1 database. You’ll register a private sign-in client once you know the Worker URL. Deploying leaves DNS, mail routes and existing inboxes alone.

Already running OwnMX? [Preview an upgrade](recovery.md#preview-an-upgrade) before updating your existing copy. For deployment without a connected Git repository, use the [manual quickstart](quickstart.md#deploy-on-cloudflare).

## 1. Create your copy

1. Choose the Cloudflare account that owns your domain and connect your Git account. Check **Create private Git repository**. Use a project name that’s available on both services.
2. Under **Select D1 database**, choose **+ Create new**. Enter a unique name in **Name your D1 Database**. Typing in the selector only filters existing databases. Check the actual selection carefully if a database called `ownmx` already exists.
3. Generate a fresh `SESSION_SECRET` with `openssl rand -hex 32` or a password manager. Save it privately, then paste it into the secret field. Keep it for future deployments.
4. Leave the build command blank and confirm **Deploy command** is `npm run deploy`. Disable preview builds unless you need them. Choose **Deploy**. When the build finishes, open the production URL ending in `.workers.dev`.

The [Cloudflare button](https://developers.cloudflare.com/workers/platform/deploy-buttons/) creates the copy and fills in the D1 database ID in `wrangler.toml`. [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) runs pending migrations before publishing. Check your copy’s default branch and who can push to the production branch. Pushes there can deploy automatically. If you rely on GitHub Actions, check for `.github/workflows/checks.yml`. Our test copy omitted it.

**GitHub authorization expired?** Check whether GitHub created a copy before retrying. Review [your user authorization](https://github.com/settings/apps/authorizations) and [the app’s repository access](https://github.com/settings/installations) separately. If Cloudflare offers **New GitHub connection**, authorize **Cloudflare Workers and Pages** and reopen the deploy button.

If the warning persists, the [manual steps](quickstart.md#deploy-on-cloudflare) leave your GitHub connection alone. [Reinstall the app](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/#reinstall-the-cloudflare-github-app) only as a last resort because it can interrupt other builds. In our test, reauthorization alone failed. Reinstalling with the same selected repositories resolved the warning, and GitHub added the new copy automatically.

Save the upstream commit used for the installation alongside your private copy’s commit. These can differ. The [upgrade preview](recovery.md#preview-an-upgrade) uses the upstream commit to distinguish your edits from new changes.

## 2. Set up owner sign-in

Open **Finish setup** on the new Worker and keep that tab open. Before saving your private OAuth client, choose what you want to do. In **Search scopes**, register the permissions in your row and all rows above it.

| Task                               | Permissions to register                                                                                    |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Review domains                     | **Read** for User Details, Zone, Zone Settings, Email Routing Addresses and Email Routing Rules            |
| Connect an exact route             | Add **Write** for Email Routing Rules as optional                                                          |
| Activate email on an unused domain | Also register **Read and Write** for DNS and Email Sending, plus **Write** for Zone Settings, all optional |

Ordinary sign-in requests the five read permissions. OwnMX asks for [optional access](cloudflare.md) separately when you choose to manage routes or set up email. You can add those permissions to the same client later.

1. Copy the callback URL. In [OAuth clients](https://dash.cloudflare.com/?to=/:account/oauth-clients), choose **Create client**. Keep it private, use **Authorization Code**, response type **Code** and token authentication **None (PKCE)**. Paste the callback URL and press Return to add it. Select the scopes above and save the client.
2. In [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages), open the new Worker. Go to **Settings → Variables and Secrets**. Add the following text values at runtime. Build variables do not work here.

   | Name              | Where to find it                                         |
   | ----------------- | -------------------------------------------------------- |
   | `CF_ACCOUNT_ID`   | Account details on the Workers & Pages overview          |
   | `CF_CLIENT_ID`    | The new OAuth client’s ID                                |
   | `CF_ADMIN_ORIGIN` | Copy from Finish setup, without a path or trailing slash |

3. Confirm `SESSION_SECRET` is present as a secret. Save and deploy. In OwnMX choose **Check settings → Find my user ID**. Sign in as the intended owner. This lookup shows only your own ID. It cannot grant admin access.
4. Add that value as `CF_ADMIN_ID` in the same Worker settings. Save and deploy, then return to OwnMX. If you already have your [Cloudflare user ID](https://developers.cloudflare.com/api/user/methods/get/), add it in step 2 and skip the lookup.

## 3. Choose your first domain

Open the Worker URL and choose **Sign in with Cloudflare → Domains → Review DNS**. Review is read-only. [Connect one address and test both directions](quickstart.md#connect-one-address). Keep existing mail at its current provider until you’ve reviewed the [migration plan](migration.md).

Gmail and other mail clients need separate SMTP credentials. The button grants no sending permissions and creates no mail credentials. You can also [run the API without the dashboard](headless.md).

If deployment stops at the database check, confirm you’re using the Cloudflare-created copy with a provisioned D1 database. The public template uses an empty UUID. `npm run deploy` targets only `wrangler.toml`. For a local `wrangler.jsonc` installation, use the manual commands instead.

### Optional Worker sending

For transactional mail from the Worker, you can add a [restricted Cloudflare binding](https://developers.cloudflare.com/email-service/configuration/send-bindings/) to the end of your **private** `wrangler.toml`. Replace both examples. Choose a sender on an enabled domain and a verified recipient for your first check.

```toml
[[send_email]]
name = "EMAIL"
allowed_sender_addresses = ["alerts@example.org"]
allowed_destination_addresses = ["owner@example.net"]
```

Run `npm test` in the private copy before publishing. Keep the existing database binding and review the address lists on upgrades. After deployment, [enable API sending for the alias](manual.md#send-with-cloudflare-or-ses). For direct SMTP in Gmail, skip this binding.

## Clean up a trial installation

1. Back up any data you want to keep. If you connected a domain, review the records OwnMX manages before disconnecting it. Then sign out.
2. In the Worker’s **Settings → Builds → API token**, note the token name. Deleting the Worker left this token active in our test.
3. Remove only the OAuth client, Worker, D1 database and Git repository created for the trial. If the build token was created just for the trial, revoke it in [API tokens](https://dash.cloudflare.com/profile/api-tokens). Leave shared tokens and the GitHub app installed.
