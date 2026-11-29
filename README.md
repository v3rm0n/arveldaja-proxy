# e-arveldaja Proxy

A safety layer proxy for Estonian e-Financials (e-arveldaja) API that allows AI agents to freely read bookkeeping data while capturing all write operations for human approval.

**Key Principle**: AI agents can READ and PROPOSE changes, but cannot EXECUTE changes without human approval.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## Features

- **Read-Only by Default**: AI agents can freely query all data (accounts, journals, transactions, invoices)
- **Write Protection**: All POST/PATCH/PUT/DELETE operations are captured and queued for human approval
- **Safety-First Review UI**: Tabbed web interface with Demo vs. Production environment indicators, specialized double-entry journal visualization (for both simplified `transactions` and native `postings`), bodyless `DELETE` previews, non-destructive background refresh, unified approval modals, and `/review/:id` deep links
- **Balances & Opening Balances**: Interactive Chart of Accounts with period presets, instant search, account-class filters, expandable dimensions, and local opening balance management (including automatic `INITIAL` journal discovery)
- **MCP Server**: AI assistants can interact through Model Context Protocol (Streamable HTTP at `/mcp` or standalone stdio)
- **Audit Trail**: Complete SQLite history separating human rejection reasons from API execution errors, with automatic parent changeset status syncing
- **Secure**: HMAC-SHA-384 authentication compatible with e-Financials API

## Screenshots

### Review Queue Dashboard
Tabbed review interface featuring the environment badge (`DEMO ENV` / `LIVE PRODUCTION`), clickable stats (changes and changesets), status filter pills, and scannable changeset cards with method badges, totals, and audit metadata.

![Review Queue Dashboard](screenshot.png)

### Pending Changeset Review
Expanded changeset view showing double-entry journal tables with account codes, names, right-aligned tabular debit/credit columns, balance validation, and exact API request previews before approval.

![Pending Changeset Review](screenshot-changeset.png)

### Chart of Accounts & Opening Balances
Period balance explorer with quick presets, instant search, account-class filters, expandable account dimensions, trial-balance verification, and local opening balances management.

![Chart of Accounts & Opening Balances](screenshot-accounts.png)

## Run with Docker

With Docker and the Compose plugin installed, place `compose.yaml` and
`.env.example` in the same directory. Copy the example to `.env` and set
your e-arveldaja credentials and API URL there. Set `PROXY_AUTH_TOKEN` and
`APPROVAL_AUTH_TOKEN` to two different random values. You can generate each
with `openssl rand -hex 32`. Keep `.env` on your own machine. Credentials
are passed to the container at startup.

```bash
cp .env.example .env
# Edit .env before starting the app.
docker compose up -d --wait
```

Open [the review dashboard](http://localhost:3000/review), select **Set Auth
Token**, enter your approval token, and reload the page. Configure your MCP client for
`http://localhost:3000/mcp` with `Authorization: Bearer <PROXY_AUTH_TOKEN>`.
Compose publishes port 3000 on the host's loopback interface.

The `arveldaja-data` volume holds SQLite data, including the approval queue
and opening balances. It survives container recreation and `docker compose down`.
Keep the volume when updating. To update, run `docker compose pull` followed
by `docker compose up -d --wait`.

The Docker workflow publishes Linux x86-64 and ARM64 images to GitHub Container
Registry on pushes to `main`. The repository owner must make the package
public after the first publish to allow anonymous pulls. To build and run
from a checkout before the registry image is available, use:

```bash
docker build -t arveldaja-proxy:local .
ARVELDAJA_IMAGE=arveldaja-proxy:local docker compose up -d --wait
```

## Quick Start

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment variables

Copy the example file and fill in your credentials:

```bash
cp .env.example .env
```

```env
API_KEY_ID=your_api_key_id
API_KEY_PUBLIC=your_api_key_public
API_KEY_PASSWORD=your_api_key_password
API_BASE_URL=https://demo-rmp-api.rik.ee/v1
PORT=3000

# Optional hardening (see Security section)
# ALLOWED_ORIGINS=http://localhost:3000
# PROXY_AUTH_TOKEN=change-me
```

| Variable | Required | Description |
|----------|----------|-------------|
| `API_KEY_ID` | Yes | e-Financials API key ID (used in the signed payload) |
| `API_KEY_PUBLIC` | Yes | e-Financials API public key (sent in `X-AUTH-KEY`) |
| `API_KEY_PASSWORD` | Yes | e-Financials API password (HMAC-SHA-384 signing key) |
| `API_BASE_URL` | No | Defaults to the demo environment `https://demo-rmp-api.rik.ee/v1` |
| `HOST` | No | Bind host, defaults to `127.0.0.1` (localhost only) |
| `PORT` | No | Server port, defaults to `3000` |
| `DB_PATH` | No | SQLite database path; defaults to `pending_changes.db` in the project root (shared by the proxy and MCP servers) |
| `ALLOWED_ORIGINS` | No | Comma-separated CORS allowlist; defaults to `http://localhost:<PORT>` |
| `MCP_ALLOWED_HOSTS` | No | Comma-separated `Host` headers accepted on `/mcp` (DNS rebinding protection); defaults to `localhost` and `127.0.0.1` with and without the port |
| `PROXY_AUTH_TOKEN` | No | When set, proxy writes and all MCP-over-HTTP requests require this token via `Authorization: Bearer <token>` or `X-Proxy-Token`. Also gates `/api/*` management mutations unless `APPROVAL_AUTH_TOKEN` is set separately. |
| `APPROVAL_AUTH_TOKEN` | No | Optional separate secret for human review actions (`approve`, `reject`, `retry`, `edit`, `delete`, opening balances under `/api/*`). Set this alongside `PROXY_AUTH_TOKEN` so MCP client configs cannot self-approve writes. The review UI picks it up from `?token=<token>`. |
| `REQUIRE_AUTH_FOR_READS` | No | Set to `true` to also require a valid auth token on read API/proxy endpoints |
| `API_TIMEOUT_MS` | No | Upstream e-Financials fetch timeout in milliseconds (default `30000`) |

### 3. Run

```bash
npm run dev
```

The server will start on port 3000 (or PORT env var).

**Access points:**
- Web UI: http://localhost:3000/review
- MCP endpoint: http://localhost:3000/mcp
- Health check: http://localhost:3000/health
- API connectivity test: http://localhost:3000/test-connection

## Documentation

- **[USAGE.md](USAGE.md)** - Complete usage guide for humans (installation, configuration, common tasks, troubleshooting)
- **[AGENTS.md](AGENTS.md)** - Instructions for AI assistants working with this project
- **[API Documentation](#api-endpoints)** - API reference below

## How It Works

### Architecture

```
AI Agent/Client → Proxy → [If GET] → e-Financials API
                       → [If WRITE] → SQLite Queue → Web UI → User Approval
                                                            ↓
                                                 [If Approved] → e-Financials API
```

### The Safety Model

1. **Read Operations** (`GET` requests): Pass through directly to the e-Financials API
2. **Write Operations** (`POST/PUT/PATCH/DELETE`): Captured in SQLite, queued for approval
3. **Human Review**: Use the web UI at `/review` to approve or reject changes
4. **Execution**: Only approved changes are sent to the actual e-Financials API

## Usage Examples

### For Humans (Web UI)

Open http://localhost:3000/review (or a direct `/review/<id>` link) to:
- Review pending changesets with HTTP method badges, monetary totals, and unbalanced-journal warnings
- Inspect double-entry journal tables (supporting both simplified `transactions` and native `postings`) alongside the exact API request preview
- Approve or reject individual changes or entire changesets with confirmation summaries and optional rejection reasons
- Move pending changes between changesets, or delete/clear filtered changesets
- Explore Chart of Accounts balances by period, search/filter by account class, expand dimensions, and manage or auto-detect local opening balances
- View company details and copy bank IBANs, or configure `PROXY_AUTH_TOKEN` directly from the header when write protection is enabled

### For AI Agents (MCP Server)

AI assistants use the MCP server to interact safely:

**Reading data:**
```
query_api with endpoint: "/accounts"
```

**Proposing changes:**
```
propose_change:
  endpoint: "/journals"
  method: "POST"
  body: {
    "no": "J-2024-001",
    "effective_date": "2024-01-15",
    "description": "Office supplies",
    "transactions": [
      {"debit_account": "5140", "credit_account": "1020", "amount": "125.50"}
    ]
  }
  description: "Record office supplies purchase"
```

**Checking status:**
```
list_pending_changes
```

See [AGENTS.md](AGENTS.md) for complete AI assistant guidelines.

## MCP Server Setup

### Over HTTP (recommended)

The running proxy server exposes the MCP server at `http://localhost:3000/mcp` (Streamable HTTP) — no separate process needed. Add to your MCP client config (e.g. `~/Library/Application Support/Claude/claude_desktop_config.json`):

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

If `PROXY_AUTH_TOKEN` is set, every MCP request needs it (MCP messages are all POSTs, so the write guard applies):

```json
{
  "mcpServers": {
    "arveldaja": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer <your PROXY_AUTH_TOKEN>" }
    }
  }
}
```

Set `APPROVAL_AUTH_TOKEN` separately from `PROXY_AUTH_TOKEN` so the token in your MCP client config can only read and propose changes, while approvals/executions in the review UI require `APPROVAL_AUTH_TOKEN`.

### Over stdio (alternative)

For MCP clients that only support stdio servers, the standalone entry point still exists:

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

In both setups the server reads the API credentials from the `.env` file in the project root, so the MCP client config carries no secrets — agent hosts can read their own configuration, and an agent must never be able to see the credentials. Do not add the keys to an `env` block. (Real environment variables still take precedence over `.env` if you set them on the process some other way.)

### MCP Tools Available

**Reading & Reporting:**
- `query_api` - Query any e-Financials endpoint (`GET`)
- `get_company_info` - Aggregated company details (VAT, invoice settings, bank IBANs)
- `get_account_balances` - Computed opening/period/closing balances (with cached pagination and local opening balances)
- `get_account_dimensions` - Dimension usage statistics for an account

**Opening Balances (local proxy metadata):**
- `get_opening_balances` - List locally stored opening balances
- `set_opening_balances` - Set or remove local opening balances
- `discover_opening_balances` - Auto-discover opening balances from e-arveldaja's hidden `INITIAL` journal

**Proposing:**
- `propose_change` - Propose changes (captured, not executed); pass `changesetId` to group related changes and optional `params` for query parameters
- `create_changeset` - Create a changeset to group related proposals for a single review

**Checking:**
- `list_pending_changes` - See proposed changes; filter by `status` (`pending`, `approved`, `rejected`, `failed`) to see execution results, errors, or rejection reasons
- `list_changesets` - View all changesets
- `get_changeset_details` - Review a changeset including each change's outcome

## API Endpoints

### Proxy Endpoints

- `GET /proxy/v1/*` - Forward read requests to e-Financials
- `POST/PATCH/PUT/DELETE /proxy/v1/*` - Capture write requests

Captured writes get an auto-created single-change changeset. To group several writes together, first create a changeset via `POST /api/changesets` and pass its ID in an `X-Changeset-Id` header on each write.

Example:
```bash
# Read accounts (passes through)
curl http://localhost:3000/proxy/v1/accounts

# Create journal (captured)
curl -X POST http://localhost:3000/proxy/v1/journals \
  -H "Content-Type: application/json" \
  -d '{
    "no": "J-001",
    "effective_date": "2024-01-15",
    "description": "Test entry",
    "transactions": [
      {"debit_account": "5140", "credit_account": "1020", "amount": "100.00"}
    ]
  }'
```

### Management API

- `GET /api/status` - Server environment (`demo` / `production`), API base URL, auth-token requirement, and credential status (no secrets)
- `GET /api/changes` - List changes (optional `?status=pending|approved|rejected|failed&limit=50&offset=0`)
- `GET /api/changes/:id` - Get specific change
- `PATCH /api/changes/:id` - Edit a `pending` or `failed` change payload before approving
- `POST /api/changes/:id/approve` - Approve and execute (auto-syncs parent changeset status; rejects environment mismatch)
- `POST /api/changes/:id/reject` - Reject change with optional `reason` (auto-syncs parent changeset status)
- `POST /api/changes/:id/retry` - Reset a `failed` change back to `pending`
- `DELETE /api/changes/:id` - Delete a change
- `GET /api/changesets` - List changesets with summary counts, HTTP methods, journal totals, and balance flags (optional `?status=pending|approved|rejected|failed&limit=50&offset=0`)
- `GET /api/changesets/:id` - Get changeset with changes
- `POST /api/changesets` - Create a changeset (body: `{name, description?}`)
- `POST /api/changesets/:id/approve` - Approve and execute all pending changes in changeset
- `POST /api/changesets/:id/reject` - Reject all pending changes in changeset
- `POST /api/changesets/:id/retry` - Reset all `failed` changes in a changeset back to `pending`
- `POST /api/changesets/:id/changes` - Move changes into a changeset (body: `{changeIds: [...]}`)
- `DELETE /api/changesets/:id` - Delete one changeset and its captured changes
- `DELETE /api/changesets` - Delete all changesets (optional `?status=pending|approved|rejected`)
- `GET /api/stats` - Get change and changeset counts by status

### Reporting & Opening Balances API

Aggregated views computed by the proxy from e-Financials data (used by the web UI):

- `GET /api/company` - Company info (VAT registration, invoice settings, bank accounts)
- `GET /api/accounts` - Chart of accounts
- `GET /api/account-balances?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD` - Opening/closing balances and period changes per account (optional `&accounts=1020,5140` and `&includeDimensions=true`)
- `GET /api/account-dimensions?account=1750` - Dimension usage statistics for an account
- `GET /api/opening-balances` - List locally stored opening balances and their sum
- `PUT /api/opening-balances/:account` - Set a local opening balance (body: `{amount}`)
- `DELETE /api/opening-balances/:account` - Remove a local opening balance
- `POST /api/opening-balances/discover` - Auto-discover opening balances from e-arveldaja's hidden `INITIAL` journal (optional `{journalId, maxProbes}`)

### Journal payload behavior

- For `/journals` writes, the proxy converts simplified `transactions` to API `postings`.
- If a journal payload contains `description` but no `title`, the proxy automatically sets `title = description` so the journal description is visible in e-Financials.

### MCP Endpoint

- `POST /mcp` - MCP server over Streamable HTTP (stateless; see [MCP Server Setup](#mcp-server-setup))

### UI Routes

- `GET /review` and `GET /review/:id` - Review interface
- `GET /health` - Health check
- `GET /test-connection` - Verify e-Financials API credentials and connectivity

## Scripts

```bash
npm run build      # Compile TypeScript
npm run dev        # Run with hot reload
npm start          # Run production build (includes the /mcp endpoint)
npm run mcp        # Run standalone stdio MCP server
npm run lint       # Run ESLint (src, tests, and public/app.js)
npm run typecheck  # Run TypeScript check
npm test           # Run automated test suite (node:test)
```

## Project Structure

```
public/
├── index.html            # Review web UI shell
├── styles.css            # Review UI styles
└── app.js                # Review UI client logic
src/
├── index.ts              # Main Express server (CORS, auth guard, proxy routes)
├── mcp-server.ts         # Standalone stdio entry for the MCP server
├── db/
│   └── index.ts          # SQLite database operations
├── mcp/
│   └── server.ts         # MCP server factory (tools and handlers)
├── middleware/
│   └── capture.ts        # Request interception middleware
├── routes/
│   ├── api.ts            # Change management & server status API
│   ├── changesets.ts     # Changeset management API
│   ├── company.ts        # Company info, balances, and opening balances API
│   └── mcp.ts            # MCP over Streamable HTTP (/mcp)
├── types/
│   └── index.ts          # Shared TypeScript types
└── utils/
    ├── auth.ts           # HMAC-SHA-384 signing
    ├── env.ts            # Environment loading
    ├── executor.ts       # Forward reads, execute approved changes
    ├── journals.ts       # Cached journal fetching
    ├── locks.ts          # In-process locks against double approval
    └── openingBalances.ts # INITIAL journal discovery & opening balance helpers
```

## Security

- **API Credentials**: Loaded from the project root `.env` by the node processes themselves — never placed in MCP client configs or other agent-readable locations
- **Approval Required**: All writes require explicit human approval
- **Audit Trail**: Complete history stored in SQLite
- **No Secrets Logged**: Credentials never appear in logs
- **CORS Allowlist**: Browser origins are restricted to `ALLOWED_ORIGINS` (default: the local review UI) so arbitrary websites cannot issue write/approval requests
- **Optional Write Token**: Set `PROXY_AUTH_TOKEN` to require a shared secret on all mutating requests, including approvals
- **Host Pinning**: Forwarded requests are rejected unless they resolve to the configured API origin, so signed auth headers can't leak to other hosts
- **Double-Approval Protection**: In-process locks prevent concurrent approvals from executing the same change twice

## License

MIT License - see LICENSE file for details.

## Support

- **Documentation**: See [USAGE.md](USAGE.md) and [AGENTS.md](AGENTS.md)
- **Issues**: https://github.com/v3rm0n/arveldaja-proxy/issues
