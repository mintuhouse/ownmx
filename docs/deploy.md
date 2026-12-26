# Deploy OwnMX to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mintuhouse/ownmx)

Use the button for a **new installation**. It sets up one Worker, the dashboard and a D1 database. You’ll register a private sign-in client once you know the Worker URL. Deploying leaves DNS, mail routes and existing inboxes alone.

Already running OwnMX? Follow the [upgrade checklist](cloudflare.md#upgrade-an-existing-installation) to keep your database and credentials. For deployment without a connected Git repository, use the [manual quickstart](quickstart.md#deploy-on-cloudflare).

## 1. Create your copy

1. Choose the Cloudflare account that owns your domain and connect your Git account. Check **Create private Git repository**. Use a project name that’s available on both services.
2. Under **Select D1 database**, choose **+ Create new**. Enter a unique name in **Name your D1 Database**. Typing in the selector only filters existing databases. Check the actual selection carefully if a database called `ownmx` already exists.
3. Generate a fresh `SESSION_SECRET` with `openssl rand -hex 32` or a password manager. Save it privately, then paste it into the secret field. Keep it for future deployments.
4. Leave the build command blank and confirm **Deploy command** is `npm run deploy`. Disable preview builds unless you need them. Choose **Deploy**. When the build finishes, open the production URL ending in `.workers.dev`.

**GitHub authorization expired?** Check whether GitHub created a copy before retrying. If Cloudflare offers **New GitHub connection**, sign in to GitHub and authorize **Cloudflare Workers and Pages**. If you land on **Select a repository**, reopen the deploy button above.

If the warning returns, check [your user authorization](https://github.com/settings/apps/authorizations) and [the app’s repository access](https://github.com/settings/installations) separately. Seeing existing repositories doesn’t guarantee Cloudflare can create a new one. [Reinstalling the app](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/#reinstall-the-cloudflare-github-app) can interrupt other builds. The [manual steps](quickstart.md#deploy-on-cloudflare) leave your GitHub connection alone.

The [Cloudflare button](https://developers.cloudflare.com/workers/platform/deploy-buttons/) copies the repository and fills in the database ID in `wrangler.toml`. [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) runs pending D1 migrations before publishing the Worker. Future pushes to **your copy’s production branch** can deploy automatically. Review who can push to it.

## 2. Set up owner sign-in

Open **Finish setup** on the new Worker and keep that tab open.

1. Copy the callback URL. In [OAuth clients](https://dash.cloudflare.com/?to=/:account/oauth-clients), choose **Create client**. Keep it private, use **Authorization Code**, response type **Code** and token authentication **None (PKCE)**. Paste the callback URL and press Return to add it. Select the [five read permissions](cloudflare.md). Additional write permissions are optional.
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
