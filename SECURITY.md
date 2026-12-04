# Security

Worldwide holds keys that can change your apps' prices, so this is what it does with them, and how to report a problem.

## Reporting a vulnerability

Please report it privately, through GitHub's **Report a vulnerability** button on this repository's Security tab, rather than in a public issue. You'll get an answer within a week.

## Keys

- **Read only to sign requests.** The App Store Connect key signs a short-lived token (ES256, 10 minutes) locally; the Google service account key signs a token that is exchanged at Google's OAuth endpoint for an access token. Neither key leaves your machine.
- **Named by path, never copied into the config.** `pricing.yaml` holds paths (or the name of an environment variable), never key contents, and is meant to be committed. Paths may start with `~/`, so a committed config names no username.
- **Never printed.** No command, `--json` output, error message or MCP tool result contains a key or token.
- **Never recorded.** Every run that calls a store is recorded for replay, but the OAuth token exchange is stored as `[redacted]`, `Authorization` headers are not stored, and nothing read from a key file is. A test checks this.
- **The agent never reads them.** The MCP server takes key file paths; the setup guide it gives the agent says not to open key files, only to check that they exist.

## Network

Worldwide calls these hosts and no others:

- `api.appstoreconnect.apple.com` (your key)
- `androidpublisher.googleapis.com` and `oauth2.googleapis.com` (your service account)
- `api.worldbank.org` (public data, only for `worldwide data refresh`)

There is no server of ours, no account, no telemetry and no update check. The library also exports a lookup of an app's public App Store listing (`itunes.apple.com`, no credentials) for other programs to use; the command line and the MCP server never call it.

## Writes to the stores

Nothing is written without a confirmation: in a terminal, a prompt (or `--yes`); over MCP, a dialog in the client (MCP elicitation) that the agent can't answer. A client that can't show one is refused. Every write takes a snapshot first, and every write is verified by reading the store again.

## Local files

Recordings, snapshots, plans and the history database are in the data directory (see the README's Data and privacy). They hold store responses for your app: prices, product IDs and Apple's resource IDs, but no credentials.
