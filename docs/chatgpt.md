# Use OwnMX from ChatGPT

Connect one OwnMX installation as a private [custom MCP server](https://developers.openai.com/plugins/deploy/connect-chatgpt). ChatGPT can check forwarding status and subscribe to changes. It can see **all managed aliases**, including their addresses, even when you subscribe to just one. It cannot modify routes, send mail, retrieve messages, read credentials or list destination inboxes.

## Connect once

If your Worker URL, OAuth client ID or scope is changing, [review existing grants before upgrading](cloudflare.md#upgrade-an-existing-installation). The client ID below belongs to ChatGPT. Keep the Cloudflare sign-in client ID in `CF_CLIENT_ID`.

1. Follow the [Worker deployment instructions](manual.md#deploy-on-cloudflare), including all D1 migrations. Set `MCP_ORIGIN` to the same exact HTTPS origin as `CF_ADMIN_ORIGIN`, without a trailing slash. Verify [Cloudflare sign-in](cloudflare.md) first. For event discovery, set `MCP_WEBHOOK_ORIGINS` to `"discover"`. This advertises the event definitions without approving any callbacks. Omit it for tools only. Keep the scheduled trigger enabled for cleanup and retries.
2. Verify the two public discovery documents below. The resource must be your origin plus `/mcp` and the issuer must equal your origin.
3. In [ChatGPT Plugins](https://chatgpt.com/plugins), select **+ → Add custom MCP server**. Choose your personal account, name it OwnMX and set the connection URL to `https://ownmx.example.workers.dev/mcp` using your own hostname. Choose OAuth with a predefined public client. Check the settings below, review the permissions and choose **Create as a plugin**.
4. Install the private connection and select **@OwnMX** in a new chat. Ask “Which aliases are paused?” Check that the consent page is on your exact Worker origin. Sign in with Cloudflare as the configured owner if prompted, then explicitly approve **Allow read access**. No Worker secret or CLI session belongs in ChatGPT.

```sh
origin=https://ownmx.example.workers.dev
curl -fsS "$origin/.well-known/oauth-protected-resource/mcp"
curl -fsS "$origin/.well-known/oauth-authorization-server"
```

| OAuth setting | Value                                                            |
| ------------- | ---------------------------------------------------------------- |
| Client ID     | `ownmx-chatgpt`                                                  |
| Client secret | Leave empty. The token endpoint authentication method is `none`. |
| Scope         | `ownmx:read`                                                     |
| Grant         | Authorization code with PKCE S256                                |
| Redirect      | `https://chatgpt.com/connector_platform_oauth_redirect`          |

The Worker supports [issuer identification](https://developers.openai.com/plugins/build/auth) and a single registered redirect. If ChatGPT displays a different redirect, check the issuer metadata and refresh the connection before authorizing. For headless clients, the [admin API](headless.md) can issue short-lived read-only MCP bearer tokens.

## Check the tools

| Tool            | Try asking                                                 | What to expect                                                                                        |
| --------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `get_status`    | Which domains have I configured?                           | Domains, total and enabled alias counts and Worker sending configuration.                             |
| `list_aliases`  | Show the first five aliases and their destination counts.  | Alias address, enabled state, destination count and selected provider.                                |
| `preview_route` | Where would hello+orders@example.com go?                   | Match type, target alias, enabled state and any forwarding loop block.                                |
| `list_events`   | Show the latest forwarding failures for hello@example.com. | Recent event IDs, timestamps, aliases, actions and counts. A partial failure counts as `mail.failed`. |

Use `preview_route` with one full `address` on a managed domain. It checks [saved routing rules](manual.md#route-multiple-addresses) without sending a message or contacting the mail provider. An enabled target with `blocked: null` would be eligible for forwarding if mail reaches the Worker. A paused target, `blocked: "loop"` or `match: "none"` means the Worker would reject it. The result omits rule patterns and destination inboxes. Use the returned target alias when looking up forwarding events.

Both list tools accept `limit` (1–50, default 20) and `cursor`. Continue with `nextCursor` until it is null. Event history is newest first, limited to seven days and the most recent 1,000 events. Filter on `alias` or event `name`, keeping filters unchanged between pages.

Direct Gmail-to-provider SMTP bypasses the Worker. A disabled Worker provider can coexist with working Gmail SMTP credentials. Worker acceptance and successful forwarding do not prove inbox placement.

## Monitor an event

[ChatGPT MCP Events](https://developers.openai.com/plugins/build/mcp-events) requires an eligible cloud chat and workspace permission to run event-triggered tasks. On desktop, check Work Cloud availability. Review the discovered event definitions after installation. Use **Refresh** on the plugin page after server changes.

| Event            | Meaning                                                                            |
| ---------------- | ---------------------------------------------------------------------------------- |
| `alias.changed`  | Alias created, updated or deleted, or its Worker SMTP password rotated or revoked. |
| `mail.forwarded` | All attempted forwards succeeded.                                                  |
| `mail.failed`    | At least one forward or Worker submission failed. Check the action and counts.     |
| `mail.submitted` | The provider accepted the Worker submission for all recipients.                    |

1. Try a dedicated test alias on a domain you manage. Ask “Monitor OwnMX alias.changed for hello@example.com. When it changes, tell me the action and time in this chat.” The optional `alias` filter takes one exact managed address. Omitting it matches every managed alias.
2. In discovery mode the first subscription will fail with `-32015` and `origin_not_allowed`. For eligible HTTPS hosts under `openai.com` or `chatgpt.com`, the response contains `error.data.requestedOrigin`. Confirm the exact callback service with OpenAI before allowing it. The public example callback in OpenAI's guide is a placeholder. If you cannot see or verify the origin, keep callbacks off and use `list_events`.
3. Replace `"discover"` in `MCP_WEBHOOK_ORIGINS` with the verified origin and redeploy, then retry the subscription. Separate additional trusted origins with commas. Never include paths, wildcard hosts or callback secrets. ChatGPT supplies the callback URL and signing key.
4. After the signed challenge succeeds, change the test alias through the admin API. Confirm the event in `list_events` and the notification in chat. Make a change to a different test alias and check that the filter excludes it. Ask ChatGPT to stop monitoring and verify the subscription count drops in `GET /api/mcp/grants`.

Subscriptions last one day by default. The server grants between one minute and seven days, capped by the authorization lifetime. ChatGPT can renew them. Each grant allows 16 active subscriptions. Delivery retries transient failures up to four times, with delays of 5, 10, 20 and 40 minutes plus scheduler latency. Events can arrive twice or out of order. Compare `eventId` to identify redeliveries. There is no webhook replay. Use `list_events` to check retained history after an interruption.

## Disconnect

Stop monitoring and disconnect OwnMX in ChatGPT. Use the [admin CLI](headless.md#admin-client) to review and revoke grants, which also removes their subscriptions. Access tokens last up to one hour and refresh tokens rotate. Reconnect after 30 days. Before [rotating the Worker session key](cloudflare.md#migration-and-recovery), revoke affected grants and plan to reconnect subscriptions.

## Optional plugin files

The direct connection above requires no package. To prepare the [OpenAI compatibility format](https://developers.openai.com/plugins/deploy/submission) locally, run the following from the project root with your own Worker origin.

```sh
node examples/build-plugin.mjs https://ownmx.example.workers.dev
```

Review `dist/ownmx-plugin/.codex-plugin/plugin.json` and `dist/ownmx-plugin/.mcp.json`. The builder writes the public URLs and OAuth settings without contacting any service. It does not install, publish or authorize a plugin. Keep private deployment details out of the [example files](https://github.com/mintuhouse/ownmx/tree/main/examples/plugin).
