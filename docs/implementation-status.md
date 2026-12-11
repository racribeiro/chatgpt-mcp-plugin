# Implementation status

This repository contains a private MCP gateway for registering API and MCP destinations per authenticated user.

## Available

- Register and remove destinations through the web interface or MCP tools.
- Discover OpenAPI and MCP operations and list them with an optional filter.
- Execute discovered read operations and supported, explicitly confirmed write operations.
- Encrypt credentials before storing them in the database.

## Deployment configuration

Set a deployment-specific project identifier in the hosting manifest and configure the required database and encryption secret in the hosting environment. Do not commit deployment credentials, private endpoints, or customer-specific destination settings.
