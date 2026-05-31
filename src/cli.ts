#!/usr/bin/env node

/**
 * pglite-mcp — Embedded Postgres MCP Server backed by PGlite (WASM).
 *
 * Starts PGlite, loads extensions, then serves as an MCP server over stdio.
 * In read-only mode (default), only SELECT queries are allowed.
 * In write mode (--allow-writes), an 'execute' tool is added for DDL/DML.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

// ---- Argument parsing ----

interface CliOptions {
  db: string;
  port: number;
  host: string;
  extensions: string[];
  allowWrites: boolean;
  help: boolean;
}

function parseArgs(args: string[]): CliOptions {
  const opts: CliOptions = {
    db: "memory://",
    port: 5432,
    host: "127.0.0.1",
    extensions: [],
    allowWrites: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--db":
      case "-d":
        opts.db = args[++i];
        break;
      case "--port":
      case "-p":
        opts.port = parseInt(args[++i], 10);
        break;
      case "--host":
      case "-h":
        opts.host = args[++i];
        break;
      case "--extensions":
      case "-e":
        opts.extensions = args[++i].split(",").map((e) => e.trim()).filter(Boolean);
        break;
      case "--allow-writes":
        opts.allowWrites = true;
        break;
      case "--help":
        opts.help = true;
        break;
    }
  }
  return opts;
}

function printHelp(): void {
  console.error(`
pglite-mcp — Embedded Postgres MCP Server backed by PGlite (WASM)

USAGE:
  npx pglite-mcp [options]

OPTIONS:
  --db, -d <path>       Database directory (default: "memory://")
  --port, -p <port>     PGlite wire-protocol port (default: 5432)
  --host <host>         Bind address (default: 127.0.0.1)
  --extensions, -e <l>  Comma-separated extensions
                        (vector, age, pgcrypto, postgis, uuid-ossp, etc.)
  --allow-writes        Enable write operations (DDL/DML via execute tool)
  --help                Show this help

MODES:
  Read-only (default):
    Tools: query, list_tables, describe_table
    Resources: table schemas
  Write mode (--allow-writes):
    Adds: execute tool for DDL/DML (CREATE, INSERT, UPDATE, DELETE, DROP, etc.)

EXAMPLES:
  npx pglite-mcp
  npx pglite-mcp --db ./my-data --extensions vector
  npx pglite-mcp --db ./my-data --extensions vector --allow-writes

MCP CONFIG (claude_desktop_config.json / .cursor/mcp.json):
  {
    "pglite": {
      "command": "npx",
      "args": ["-y", "pglite-mcp", "--db", "./pglite-data", "--extensions", "vector"]
    }
  }
`);
}

// ---- Extension loading ----

const KNOWN_EXTENSIONS: Record<string, string> = {
  age: "@electric-sql/pglite/contrib/age",
  vector: "@electric-sql/pglite/vector",
  pgvector: "@electric-sql/pglite/vector",
  postgis: "@electric-sql/pglite/contrib/postgis",
  pgcrypto: "@electric-sql/pglite/contrib/pgcrypto",
  fuzzystrmatch: "@electric-sql/pglite/contrib/fuzzystrmatch",
  "uuid-ossp": "@electric-sql/pglite/contrib/uuid_ossp",
  hstore: "@electric-sql/pglite/contrib/hstore",
  pg_trgm: "@electric-sql/pglite/contrib/pg_trgm",
  citext: "@electric-sql/pglite/contrib/citext",
  unaccent: "@electric-sql/pglite/contrib/unaccent",
  ltree: "@electric-sql/pglite/contrib/ltree",
  btree_gin: "@electric-sql/pglite/contrib/btree_gin",
  btree_gist: "@electric-sql/pglite/contrib/btree_gist",
  earthdistance: "@electric-sql/pglite/contrib/earthdistance",
  tablefunc: "@electric-sql/pglite/contrib/tablefunc",
  intarray: "@electric-sql/pglite/contrib/intarray",
  isn: "@electric-sql/pglite/contrib/isn",
  cube: "@electric-sql/pglite/contrib/cube",
  seg: "@electric-sql/pglite/contrib/seg",
  bloom: "@electric-sql/pglite/contrib/bloom",
};

async function loadExtensions(names: string[]): Promise<Record<string, any>> {
  const extensions: Record<string, any> = {};
  for (const name of names) {
    const importPath = KNOWN_EXTENSIONS[name];
    if (!importPath) {
      process.stderr.write(`[pglite-mcp] WARNING: Unknown extension "${name}", skipping\n`);
      continue;
    }
    try {
      const mod = await import(importPath);
      const ext = mod[name] || mod.default || Object.values(mod)[0];
      if (ext) {
        extensions[name] = ext;
        process.stderr.write(`[pglite-mcp] Loaded extension: ${name}\n`);
      }
    } catch (err: any) {
      process.stderr.write(`[pglite-mcp] WARNING: Failed to load "${name}": ${err.message}\n`);
    }
  }
  return extensions;
}

// ---- SQL validation ----

function isReadOnly(sql: string): boolean {
  const trimmed = sql.trim().toUpperCase();
  // Only allow statements that start with SELECT, WITH (CTE), EXPLAIN, or SHOW
  const readOnlyPrefixes = ["SELECT", "WITH", "EXPLAIN", "SHOW"];
  const writeKeywords = /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|GRANT|REVOKE|COPY|VACUUM|REINDEX|REFRESH|SET\s|BEGIN|COMMIT|ROLLBACK|CALL|LOCK|MERGE)\b/i;

  // Multi-statement: check for semicolons outside of strings
  const stripped = sql.replace(/'[^']*'/g, "").replace(/"[^"]*"/g, "");
  const statements = stripped.split(";").filter((s) => s.trim().length > 0);

  if (statements.length > 1) {
    // Multiple statements — only safe if all are read-only
    return statements.every((s) => isReadOnly(s.trim()));
  }

  // Single statement
  const prefix = readOnlyPrefixes.find((p) => trimmed.startsWith(p));
  if (!prefix) return false;

  // Even SELECT can contain dangerous stuff via CTE materialization tricks,
  // but we allow SELECT/WITH for practical read-only use
  // Block explicit write keywords even inside SELECT
  if (writeKeywords.test(trimmed)) return false;

  return true;
}

// ---- Query helpers ----

function formatRows(rows: any[], fields: { name: string }[]): string {
  if (rows.length === 0) return "Query returned 0 rows.";

  const fieldNames = fields.map((f) => f.name);
  const colWidths = fieldNames.map((name) =>
    Math.max(
      name.length,
      ...rows.map((row) => String(row[name] ?? "NULL").length)
    )
  );

  const pad = (s: string, w: number) => s.padEnd(w);

  const header =
    "| " + fieldNames.map((n, i) => pad(n, colWidths[i])).join(" | ") + " |";
  const sep =
    "|-" + colWidths.map((w) => "-".repeat(w)).join("-|-") + "-|";
  const body = rows
    .map(
      (row) =>
        "| " +
        fieldNames
          .map((n, i) => pad(String(row[n] ?? "NULL"), colWidths[i]))
          .join(" | ") +
        " |"
    )
    .join("\n");

  return `${header}\n${sep}\n${body}\n\n(${rows.length} row${rows.length === 1 ? "" : "s"})`;
}

// ---- MCP Server implementation ----

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  // --- Start PGlite ---
  const { PGlite } = await import("@electric-sql/pglite");
  const extensions = await loadExtensions(opts.extensions);

  const dbOpts: any = {};
  if (opts.db !== "memory://") dbOpts.dataDir = opts.db;
  if (Object.keys(extensions).length > 0) dbOpts.extensions = extensions;

  const db = new PGlite(dbOpts);
  await db.query("SELECT 1");

  // Activate extensions
  for (const name of Object.keys(extensions)) {
    try {
      await db.exec(`CREATE EXTENSION IF NOT EXISTS "${name}"`);
    } catch (err: any) {
      process.stderr.write(`[pglite-mcp] WARNING: CREATE EXTENSION "${name}" failed: ${err.message}\n`);
    }
  }

  const extInfo = Object.keys(extensions).length > 0
    ? `, extensions: ${Object.keys(extensions).join(", ")}`
    : "";
  const modeInfo = opts.allowWrites ? " (read-write)" : " (read-only)";
  process.stderr.write(
    `[pglite-mcp] PGlite ready (db: ${opts.db}${extInfo})${modeInfo}\n`
  );

  // --- MCP Server ---
  const server = new Server(
    { name: "pglite-mcp", version: "0.2.0" },
    { capabilities: { tools: {}, resources: {} } }
  );

  // --- Tools ---
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = [
      {
        name: "query",
        description: "Execute a read-only SQL query against PGlite",
        inputSchema: {
          type: "object",
          properties: {
            sql: { type: "string", description: "SQL SELECT statement" },
          },
          required: ["sql"],
        },
      },
      {
        name: "list_tables",
        description: "List all user tables in the public schema",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "describe_table",
        description: "Show column information for a table",
        inputSchema: {
          type: "object",
          properties: {
            table: { type: "string", description: "Table name" },
          },
          required: ["table"],
        },
      },
    ];

    if (opts.allowWrites) {
      tools.push({
        name: "execute",
        description: "Execute a SQL statement (DDL/DML). Available only in --allow-writes mode.",
        inputSchema: {
          type: "object",
          properties: {
            sql: { type: "string", description: "SQL statement (CREATE, INSERT, UPDATE, DELETE, DROP, etc.)" },
          },
          required: ["sql"],
        },
      });
    }

    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const sql = (args as any)?.sql || "";
    const table = (args as any)?.table || "";

    try {
      switch (name) {
        case "query": {
          if (!isReadOnly(sql)) {
            return {
              content: [{ type: "text", text: "Error: Only SELECT queries are allowed. Use --allow-writes mode and the 'execute' tool for DDL/DML." }],
              isError: true,
            };
          }
          const result = await db.query(sql);
          const text = formatRows(result.rows, result.fields);
          return { content: [{ type: "text", text }] };
        }

        case "execute": {
          if (!opts.allowWrites) {
            return {
              content: [{ type: "text", text: "Error: Write mode not enabled. Start with --allow-writes to use the execute tool." }],
              isError: true,
            };
          }
          const results = await db.exec(sql);
          const totalAffected = results.reduce((sum: number, r: any) => sum + (r.affectedRows ?? 0), 0);
          return { content: [{ type: "text", text: `OK. Affected rows: ${totalAffected}` }] };
        }

        case "list_tables": {
          const result = await db.query(
            "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename"
          );
          const text = result.rows.length > 0
            ? result.rows.map((r: any) => r.tablename).join("\n")
            : "(no user tables)";
          return { content: [{ type: "text", text }] };
        }

        case "describe_table": {
          // Quote identifier to prevent injection
          const safeName = table.replace(/[^a-zA-Z0-9_]/g, "");
          if (safeName !== table) {
            return {
              content: [{ type: "text", text: `Error: Invalid table name "${table}"` }],
              isError: true,
            };
          }
          const result = await db.query(
            `SELECT column_name, data_type, is_nullable, column_default
             FROM information_schema.columns
             WHERE table_name = '${safeName}'
             ORDER BY ordinal_position`
          );
          if (result.rows.length === 0) {
            return {
              content: [{ type: "text", text: `Table "${table}" not found or has no columns.` }],
            };
          }
          const text = formatRows(result.rows, result.fields);
          return { content: [{ type: "text", text }] };
        }

        default: {
          return {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          };
        }
      }
    } catch (err: any) {
      return {
        content: [{ type: "text", text: `Error: ${err.message}` }],
        isError: true,
      };
    }
  });

  // --- Schema Resources ---
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    try {
      const tables = await db.query(
        "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename"
      );

      const resources = tables.rows.map((r: any) => ({
        uri: `pglite://${r.tablename}/schema`,
        mimeType: "application/json",
        name: `"${r.tablename}" table schema`,
        description: `Column information for the ${r.tablename} table`,
      }));

      // Also expose pg_available_extensions as a resource
      resources.push({
        uri: "pglite://pg_available_extensions/schema",
        mimeType: "application/json",
        name: "Available extensions",
        description: "List of available PostgreSQL extensions",
      });

      return { resources };
    } catch {
      return { resources: [] };
    }
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;

    try {
      if (uri === "pglite://pg_available_extensions/schema") {
        const r = await db.query("SELECT name, default_version, comment FROM pg_available_extensions ORDER BY name");
        return {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(r.rows, null, 2) }],
        };
      }

      const match = uri.match(/^pglite:\/\/(.+)\/schema$/);
      if (match) {
        const tableName = match[1].replace(/[^a-zA-Z0-9_]/g, "");
        const r = await db.query(
          `SELECT column_name, data_type, is_nullable, column_default
           FROM information_schema.columns
           WHERE table_name = '${tableName}'
           ORDER BY ordinal_position`
        );
        return {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(r.rows, null, 2) }],
        };
      }
    } catch {}

    return { contents: [] };
  });

  // --- Cleanup ---
  const cleanup = async () => {
    server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  // --- Start ---
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[pglite-mcp] MCP server listening on stdio\n");
}

main().catch((err) => {
  process.stderr.write(`[pglite-mcp] Fatal: ${err.message}\n`);
  process.exit(1);
});
