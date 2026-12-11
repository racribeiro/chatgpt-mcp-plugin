# Destination Manager

A private MCP gateway for registering API and MCP destinations per authenticated user. It can discover operations from MCP servers and JSON OpenAPI documents.

## Features

- Register and remove destinations through the web interface or MCP tools.
- Discover and list every operation announced by a configured MCP server. An optional query filters the list.
- Read OpenAPI GET operations and create sessions through the explicitly supported `POST /api/sessions` operation.
- Submit prompts and terminal input through supported MCP operations. Writes require explicit confirmation.
- Store destination credentials encrypted in the database.

Other remote write operations remain visible in discovery results but are marked when this gateway does not support executing them.

## Authentication

The interface supports no authentication, Bearer tokens, API keys, Basic authentication, and OAuth 2.0 client credentials. For destinations with separate HTTP and MCP APIs, configure their URLs and credentials independently. Credentials are encrypted before storage and are not returned by the administration API.

## Development

Requires Node.js 22 or later. No external package dependencies are required.

```sh
npm test
npm run build
```

## Deploy as a ChatGPT MCP Site

This project is deployed as a ChatGPT Site that hosts an MCP server. The GitHub repository contains the source; deploying a Site is a separate step and does not publish the repository as a ChatGPT directory listing.

### First deployment

1. Fork or clone this repository and open it as the source for a Site in ChatGPT. See [Manage a Site](https://learn.chatgpt.com/docs/sites/managing-a-site) for the current Site workflow.
2. Set `.openai/hosting.json`'s `project_id` to the identifier for your Site. Keep the `mcp` capability and `d1: "DB"` binding. The provided identifier is only a placeholder.
3. Configure the Site's D1 database binding named `DB` and apply `drizzle/0000_destinations.sql` to that database.
4. Add `DESTINATION_ENCRYPTION_KEY` as a secret in the Site environment. Generate a fresh 32-byte key and encode it as Base64; do not put the key in this repository, the manifest, or build output. Back it up securely because stored credentials cannot be decrypted without the same key.
5. In the source checkout, run `npm test` and `npm run build`. Commit and push the source changes, then sync the Site source to that commit.
6. In the Site deployment interface, save a version for the synced commit and deploy that saved version. Saving and deploying are distinct steps; confirm the Site reports the deployed version and note its MCP URL.
7. Connect to the deployed server at `https://<your-site-host>/mcp`. In ChatGPT, add it as a custom MCP server using the current [custom MCP server setup](https://developers.openai.com/api/docs/guides/custom-mcp-server?site_locale=en) instructions. Test `tools/list` and the read-only discovery tools before configuring write operations.

### Updating a deployment

For each release, update both `release_version` in `package.json` and the version in `worker/version.js`. Use the timestamp format `YYYY.MM.DD.HH.MM` in the deployment's timezone, and keep both values identical. Then run the checks above, commit and push, sync the Site source, save a new Site version, and deploy that saved version. Verify the deployed version in the Site interface and call the MCP endpoint after deployment.

Site controls and labels can change; consult the linked OpenAI documentation for the current interface. The Site hosting manifest and its associated Git commit determine what is deployed.

Never commit real credentials, customer-specific URLs, or deployment identifiers to a public repository.
