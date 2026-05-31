# pglite-mcp

**One-command Postgres MCP Server backed by PGlite (WASM).**

Zero install, zero config — an embedded Postgres database with pgvector that AI agents can query via the Model Context Protocol. Think "SQLite for Postgres, but with MCP built-in."

```bash
npx pglite-mcp --extensions vector
```

3MB. No Docker. No Postgres install. Just a single command.

## Why?

Every AI agent eventually needs a database. Vector search, structured data, session state — you name it. But spinning up Postgres is painful: Docker, pgvector extension, auth config, connection strings.

`pglite-mcp` bundles PGlite (WASM Postgres) + pgvector + MCP server into a single command. Your agent gets a full Postgres database with vector search, instantly.

## Quick Start

```bash
# Basic — in-memory Postgres
npx pglite-mcp

# With pgvector and persistent storage
npx pglite-mcp --db ./my-data --extensions vector

# With pgvector and pgcrypto
npx pglite-mcp --db ./my-data --extensions vector,pgcrypto
```

## Supported Extensions

`vector` (pgvector), `pgcrypto`, `fuzzystrmatch`, `uuid-ossp`, `hstore`, `pg_trgm`, `citext`, `unaccent`, `ltree`, `btree_gin`, `btree_gist`, `earthdistance`, `tablefunc`, `intarray`, `isn`, `cube`, `seg`, `bloom`, `postgis`

## MCP Configuration

Add to your MCP client config:

**Claude Desktop** (`claude_desktop_config.json`):
```json
{
  "mcpServers": {
    "pglite": {
      "command": "npx",
      "args": ["-y", "pglite-mcp", "--db", "./pglite-data", "--extensions", "vector"]
    }
  }
}
```

**Cursor** (`.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "pglite": {
      "command": "npx",
      "args": ["-y", "pglite-mcp", "--db", "./pglite-data", "--extensions", "vector"]
    }
  }
}
```

**Hermes Agent**:
```bash
hermes config set mcp_servers.pglite.command "npx"
hermes config set mcp_servers.pglite.args '["-y", "pglite-mcp", "--db", "./pglite-data", "--extensions", "vector"]'
hermes config set mcp_servers.pglite.enabled true
```

## How It Works

```
┌─────────────────┐     stdio (MCP)     ┌──────────────┐
│  AI Agent        │ ◄────────────────► │  MCP Server   │
│  (Claude, GPT)   │                    │  (Zed/Anthropic)│
└─────────────────┘                    └──────┬───────┘
                                              │ PG wire protocol
                                              │ (localhost:5432)
                                      ┌──────▼───────┐
                                      │   PGlite     │
                                      │  (WASM PG)   │
                                      │ + pgvector   │
                                      └──────────────┘
```

1. **PGlite** — A 3MB WASM build of PostgreSQL that runs in Node.js
2. **pglite-socket** — Exposes PGlite over the Postgres wire protocol on a TCP port
3. **Postgres MCP Server** — The standard MCP server for PostgreSQL (read-only queries, schema inspection)
4. **pglite-mcp** — Ties them together: starts PGlite → launches MCP server → agent can query

## Options

| Flag | Default | Description |
|------|---------|-------------|
| `--db`, `-d` | `memory://` | Database directory for persistent storage |
| `--port`, `-p` | `5432` | PGlite wire-protocol port |
| `--host` | `127.0.0.1` | Bind address |
| `--extensions`, `-e` | (none) | Comma-separated extensions |
| `--help` | | Show help |

## License

MIT

## Related

- [PGlite](https://github.com/electric-sql/pglite) — WASM Postgres by Electric SQL
- [pgvector](https://github.com/pgvector/pgvector) — Vector similarity search for Postgres
- [MCP (Model Context Protocol)](https://modelcontextprotocol.io) — Anthropic's open protocol for AI-tool integration
