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

The build produces a Worker artifact and a deployment manifest. Replace the manifest's project identifier with the identifier for your own deployment before publishing. Configure the database binding and the `DESTINATION_ENCRYPTION_KEY` secret in the hosting environment.

Never commit real credentials, customer-specific URLs, or deployment identifiers to a public repository.
