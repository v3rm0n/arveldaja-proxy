# Usage Guide for arveldaja-proxy

Complete guide for using the e-arveldaja proxy system.

## Table of Contents

1. [Installation](#installation)
2. [Configuration](#configuration)
3. [Running the Server](#running-the-server)
4. [Web Interface](#web-interface)
5. [AI Agent Integration](#ai-agent-integration)
6. [API Reference](#api-reference)
7. [Common Tasks](#common-tasks)
8. [Troubleshooting](#troubleshooting)

## Installation

### Prerequisites

- Node.js 22 LTS or newer (CI tests on 22 and 24)
- npm or yarn
- e-Financials API credentials

### Install Dependencies

```bash
npm install
```

### Build the Project

```bash
npm run build
```

## Configuration

Copy the example file and fill in your credentials:

```bash
cp .env.example .env
```

```env
# e-Financials API Credentials
API_KEY_ID=your_api_key_id
API_KEY_PUBLIC=your_api_key_public
API_KEY_PASSWORD=your_api_key_password

# API Configuration
API_BASE_URL=https://demo-rmp-api.rik.ee/v1
PORT=3000

# Optional hardening (see below)
# ALLOWED_ORIGINS=http://localhost:3000
# PROXY_AUTH_TOKEN=change-me
```

### Optional Security Settings

- **`HOST`** - Bind address (defaults to `127.0.0.1` so the server only listens on localhost).
- **`ALLOWED_ORIGINS`** - Comma-separated list of browser origins allowed by CORS. Defaults to `http://localhost:<PORT>` (the bundled review UI). Do not use a wildcard: it would let any website you visit issue cross-origin write/approval requests against the server.
- **`PROXY_AUTH_TOKEN`** - Shared secret for proxy writes and MCP-over-HTTP requests via `Authorization: Bearer <token>` or `X-Proxy-Token`. Also used for review UI management mutations unless `APPROVAL_AUTH_TOKEN` is set separately.
- **`APPROVAL_AUTH_TOKEN`** - Separate secret for human review actions (`approve`, `reject`, `retry`, `edit`, `delete`, opening balances under `/api/*`). Recommended when using `PROXY_AUTH_TOKEN` in MCP client configs so agents cannot self-approve writes. Open `http://localhost:3000/review?token=<APPROVAL_AUTH_TOKEN>` once to store it in the browser.
- **`REQUIRE_AUTH_FOR_READS`** - Set to `true` to also require a valid auth token on read API/proxy routes.

### Getting API Credentials

1. Log in to your e-Financials account
2. Navigate to Settings → API Access
3. Generate new API credentials
4. Copy the Key ID, Public Key, and Password to your `.env` file

## Running the Server

### Development Mode

```bash
npm run dev
```

This starts the server with hot reload. Access the web UI at:
- Web Interface: http://localhost:3000/review
- Health Check: http://localhost:3000/health
- API Connectivity Test: http://localhost:3000/test-connection (verifies your credentials against e-Financials)

### Production Mode

```bash
npm run build
npm start
```

### Running the MCP Server

The running proxy server already exposes the MCP server at `http://localhost:3000/mcp` — nothing extra to start. For MCP clients that only support stdio servers, a standalone process is available:

```bash
npm run mcp
```

## Web Interface

### Dashboard Overview

The web interface at `http://localhost:3000/review` provides:

- **Company Info Card**: VAT registration, invoice settings, bank accounts
- **Statistics**: Counts of pending, approved, and rejected changes
- **Changeset List**: All changesets with expand/collapse for details
- **Journal Entry Visualization**: Double-entry format with debit/credit columns
- **Action Buttons**: Approve/reject individual changes or entire changesets

### Reviewing Changes

1. **Expand a Changeset**: Click the arrow to see all changes within
2. **Review Journal Entries**: See account codes, names, and amounts
3. **View API Request**: For pending changes, see the exact API call that will be made
4. **View API Response**: For approved changes, see the result from e-Financials
5. **Approve/Reject**: Use buttons to approve individual changes or entire changesets

### Understanding Statuses

- **Pending**: Changes awaiting your approval
- **Approved**: Changes that have been executed successfully
- **Rejected**: Changes that were declined or failed execution

## AI Agent Integration

### Overview

AI agents can interact with the system through the MCP server. Agents have:

- **Read Access**: Full access to query accounts, journals, transactions, etc.
- **Propose Access**: Can propose changes that are captured for your approval
- **No Execute Access**: Cannot directly modify the system

### Available MCP Tools

**Reading & Reporting:**
- `query_api` - Query any e-Financials endpoint (`GET`)
- `get_company_info` - Aggregated company info (VAT, invoice settings, bank IBANs)
- `get_account_balances` - Computed opening/period/closing balances (including local opening balances)
- `get_account_dimensions` - Dimension usage statistics for an account

**Opening Balances (local proxy metadata):**
- `get_opening_balances` - List locally stored opening balances
- `set_opening_balances` - Set or remove local opening balances
- `discover_opening_balances` - Auto-discover opening balances from e-arveldaja's hidden `INITIAL` journal

**Proposing Changes:**
- `propose_change` - Submit changes for approval (captured, not executed); accepts `changesetId` and optional `params`
- `create_changeset` - Create a changeset to group related proposals into one review

**Checking Status:**
- `list_pending_changes` - See proposed changes; filter by `status` (`pending`, `approved`, `rejected`, `failed`) to see execution results, errors, or rejection reasons
- `list_changesets` - View all changesets
- `get_changeset_details` - Review a changeset including each change's outcome

### Configuring Claude Desktop

With the proxy server running, point the client at the HTTP endpoint in `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "arveldaja": {
      "type": "http",
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

If you set `PROXY_AUTH_TOKEN`, add it as a header — all MCP messages are POSTs, so the write guard applies to them: `"headers": { "Authorization": "Bearer <your PROXY_AUTH_TOKEN>" }`. Also set `APPROVAL_AUTH_TOKEN` to a separate value so the MCP token cannot be used to approve/execute changes.

Alternatively, for clients that only support stdio servers:

```json
{
  "mcpServers": {
    "arveldaja": {
      "command": "node",
      "args": ["/full/path/to/arveldaja-proxy/dist/mcp-server.js"]
    }
  }
}
```

**Keep credentials out of this file.** The MCP server loads the API keys from the `.env` file in the project root, so only the node process sees them. Agent hosts can read their own configuration — an `env` block with secrets would expose the credentials to the agent.

### Working with AI Agents

**Good prompts:**
- "Show me all expense accounts"
- "What was our revenue last month?"
- "Create a journal entry for this month's rent"
- "Check if my proposed changes have been approved"

**The AI will:**
1. Query data to understand the current state
2. Explain what change it wants to make
3. Propose the change for your approval
4. Guide you to the web UI for review

## API Reference

### Proxy Endpoints

All proxy endpoints are prefixed with `/proxy/v1/`.

**Reading (passes through to e-Financials):**

```bash
# Get all accounts
curl http://localhost:3000/proxy/v1/accounts

# Get specific journal
curl http://localhost:3000/proxy/v1/journals/123

# Get VAT info
curl http://localhost:3000/proxy/v1/vat_info
```

**Writing (captured for approval):**

```bash
# Create journal entry
curl -X POST http://localhost:3000/proxy/v1/journals \
  -H "Content-Type: application/json" \
  -d '{
    "no": "J-2024-001",
    "effective_date": "2024-01-15",
    "description": "Office supplies",
    "transactions": [
      {"debit_account": "5140", "credit_account": "1020", "amount": "100.00"}
    ]
  }'

# Update journal
curl -X PUT http://localhost:3000/proxy/v1/journals/123 \
  -H "Content-Type: application/json" \
  -d '{"description": "Updated description"}'

# Delete journal
curl -X DELETE http://localhost:3000/proxy/v1/journals/123
```

Each captured write gets an auto-created single-change changeset. To group several writes together, create a changeset first (see Management API) and pass its ID in an `X-Changeset-Id` header on each write.

### Management API

These endpoints manage the pending changes queue:

```bash
# List all changes (optional ?status=pending|approved|rejected)
curl http://localhost:3000/api/changes

# Get specific change
curl http://localhost:3000/api/changes/:id

# Approve a change
curl -X POST http://localhost:3000/api/changes/:id/approve

# Reject a change
curl -X POST http://localhost:3000/api/changes/:id/reject

# Delete a change
curl -X DELETE http://localhost:3000/api/changes/:id

# List changesets (optional ?status=pending|approved|rejected)
curl http://localhost:3000/api/changesets

# Get changeset with changes
curl http://localhost:3000/api/changesets/:id

# Create a changeset
curl -X POST http://localhost:3000/api/changesets \
  -H "Content-Type: application/json" \
  -d '{"name": "My changeset", "description": "Optional description"}'

# Approve all changes in a changeset
curl -X POST http://localhost:3000/api/changesets/:id/approve

# Reject all changes in a changeset
curl -X POST http://localhost:3000/api/changesets/:id/reject

# Move existing changes into a changeset
curl -X POST http://localhost:3000/api/changesets/:id/changes \
  -H "Content-Type: application/json" \
  -d '{"changeIds": ["change-uuid-1", "change-uuid-2"]}'

# Delete one changeset and its captured changes
curl -X DELETE http://localhost:3000/api/changesets/:id

# Delete all changesets (optional ?status=pending|approved|rejected)
curl -X DELETE http://localhost:3000/api/changesets

# Get statistics
curl http://localhost:3000/api/stats
```

If `PROXY_AUTH_TOKEN` is set, add `-H "Authorization: Bearer <token>"` to all POST/DELETE examples above.

### Reporting & Opening Balances API

Aggregated views computed by the proxy from e-Financials data (used by the web UI):

```bash
# Server environment & auth status (no secrets)
curl http://localhost:3000/api/status

# Company info (VAT registration, invoice settings, bank accounts)
curl http://localhost:3000/api/company

# Chart of accounts
curl http://localhost:3000/api/accounts

# Account balances for a period (optional &accounts=1020,5140 and &includeDimensions=true)
curl "http://localhost:3000/api/account-balances?startDate=2024-01-01&endDate=2024-12-31"

# Dimension usage statistics for an account
curl "http://localhost:3000/api/account-dimensions?account=1750"

# Local opening balances (list, set, delete, auto-discover)
curl http://localhost:3000/api/opening-balances
curl -X PUT http://localhost:3000/api/opening-balances/1020 -H "Content-Type: application/json" -d '{"amount": 2500}'
curl -X DELETE http://localhost:3000/api/opening-balances/1020
curl -X POST http://localhost:3000/api/opening-balances/discover -H "Content-Type: application/json" -d '{}'
```

## Common Tasks

### Recording an Expense

**Via Web UI:**
1. Create a POST request to `/proxy/v1/journals` with expense details
2. Go to `http://localhost:3000/review`
3. Find the pending changeset
4. Review the journal entry details
5. Click "Approve"

**Via AI Agent:**
1. Ask the AI: "Record a €50 office supplies expense from bank account"
2. The AI will query accounts, then propose the change
3. Review at `http://localhost:3000/review`
4. Approve when ready

### Month-End Closing

1. Group all closing entries in a changeset:
   ```bash
   curl -X POST http://localhost:3000/api/changesets \
     -H "Content-Type: application/json" \
     -d '{"name": "Month-end Closing Jan 2024", "description": "Close revenue and expense accounts"}'
   ```

2. Propose all closing journal entries
3. Review the entire changeset in the web UI
4. Approve all at once with "Approve All Changes"

### Correcting a Mistake

1. First reject the incorrect change
2. Propose the correct entry
3. Review and approve the correction

### Checking Account Balances

```bash
# Via proxy (query passes through)
curl http://localhost:3000/proxy/v1/accounts

# Or ask AI: "What's the balance of account 1020?"
```

## Troubleshooting

### Server Won't Start

**Problem:** Port 3000 is already in use
**Solution:** Change `PORT` in `.env` or kill the process using port 3000

**Problem:** Database error
**Solution:** Check that `pending_changes.db` is writable

### Changes Not Executing

**Problem:** API credentials invalid
**Solution:** Verify `API_KEY_ID`, `API_KEY_PUBLIC`, and `API_KEY_PASSWORD` in `.env`

**Problem:** Network error
**Solution:** Check that you can reach `https://demo-rmp-api.rik.ee/v1`

### Approval Failed

**Problem:** "Unauthorized: a valid proxy auth token is required for write operations" (401)
**Solution:** `PROXY_AUTH_TOKEN` is set on the server. Send the token via `Authorization: Bearer <token>` (or `X-Proxy-Token`), or open the review UI once with `?token=<token>` in the URL.

**Problem:** "Change is already approved/rejected"
**Solution:** The change was already processed. Check the status in the web UI.

**Problem:** "Change is already being processed" (409)
**Solution:** A concurrent approval of the same change/changeset is in flight. Wait for it to finish and re-check the status.

**Problem:** API error when executing
**Solution:** Check the error message in the web UI. Common issues:
- Invalid account codes
- Duplicate journal numbers
- Invalid dates

### MCP Server Issues

**Problem:** MCP client cannot connect to `http://localhost:3000/mcp`
**Solution:** The HTTP endpoint is part of the proxy server — make sure it is running (`npm run dev` or `npm start`). If `PROXY_AUTH_TOKEN` is set, the client must send it as a header on every request

**Problem:** `/mcp` returns 403 "Invalid Host header"
**Solution:** DNS rebinding protection only accepts `localhost`/`127.0.0.1` Hosts by default. If you reach the server under another hostname, list it in `MCP_ALLOWED_HOSTS`

**Problem:** "Command not found" in Claude Desktop (stdio setup)
**Solution:** Use the full absolute path to `dist/mcp-server.js`

**Problem:** "API credentials not configured"
**Solution:** Create the `.env` file in the project root (see Configuration). The server reads it directly — do not put credentials in the Claude Desktop config

**Problem:** Agent proposals don't show up in the review UI
**Solution:** The proxy server and the standalone stdio MCP server must share one database (the HTTP endpoint shares it automatically). By default both resolve `pending_changes.db` relative to the project root, so this works out of the box; if you set `DB_PATH`, set it to the same absolute path for both processes.

## Security Best Practices

1. **Keep credentials secure**: Never commit `.env` file
2. **Review carefully**: Always review AI-proposed changes before approving
3. **Regular backups**: Backup `pending_changes.db` regularly
4. **Limit access**: Restrict who can access the web UI; set `PROXY_AUTH_TOKEN` so approvals and other writes require a shared secret
5. **Lock down CORS**: Keep `ALLOWED_ORIGINS` limited to origins you control (the default only allows the local review UI)
6. **Audit trail**: All actions are logged - review the logs periodically

## Getting Help

- **GitHub Issues**: https://github.com/v3rm0n/arveldaja-proxy/issues
- **Documentation**: See README.md and AGENTS.md
- **e-Financials API Docs**: https://demo-rmp-api.rik.ee/docs
