#!/usr/bin/env node

/**
 * pglite-mcp — One-command Postgres MCP Server backed by PGlite (WASM).
 *
 * Starts an embedded PGlite database (with optional extensions like pgvector),
 * exposes it via Postgres wire protocol, then launches a Postgres MCP server
 * that AI agents can use for schema inspection and read-only queries.
 *
 * Usage:
 *   npx pglite-mcp
 *   npx pglite-mcp --db ./my-data --extensions vector
 *
 * MCP Config (claude_desktop_config.json / .cursor/mcp.json):
 *   {
 *     "pglite": {
 *       "command": "npx",
 *       "args": ["-y", "pglite-mcp", "--db", "./pglite-data", "--extensions", "vector"]
 *     }
 *   }
 */

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- Argument parsing ----

interface CliOptions {
  db: string;
  port: number;
  host: string;
  extensions: string[];
  mcpModule: string;
  help: boolean;
}

function parseArgs(args: string[]): CliOptions {
  const opts: CliOptions = {
    db: "memory://",
    port: 5432,
    host: "127.0.0.1",
    extensions: [],
    mcpModule: "@zeddotdev/postgres-context-server",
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
      case "--mcp-module":
        opts.mcpModule = args[++i];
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
  --extensions, -e <l>  Comma-separated extensions (default: none)
                        Supported: vector, age, pgcrypto, fuzzystrmatch, postgis,
                        uuid-ossp, hstore, pg_trgm, citext, unaccent, ltree,
                        btree_gin, btree_gist, earthdistance, tablefunc,
                        intarray, isn, cube, seg, bloom
  --mcp-module <name>   Postgres MCP server npm package
                        (default: @zeddotdev/postgres-context-server)
  --help                Show this help

EXAMPLES:
  npx pglite-mcp
  npx pglite-mcp --db ./my-data --extensions vector
  npx pglite-mcp --db ./my-data --port 5444 --extensions vector,pgcrypto,uuid-ossp

MCP CONFIG (claude_desktop_config.json / .cursor/mcp.json):
  {
    "pglite": {
      "command": "npx",
      "args": ["-y", "pglite-mcp", "--db", "./pglite-data", "--extensions", "vector"]
    }
  }
`);
}

// ---- Extension name to PGlite import path ----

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
  live: "@electric-sql/pglite/live",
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
      // pglite exports extensions as named exports matching the extension name
      const ext = mod[name] || mod.default || Object.values(mod)[0];
      if (ext) {
        extensions[name] = ext;
        process.stderr.write(`[pglite-mcp] Loaded extension: ${name}\n`);
      } else {
        process.stderr.write(`[pglite-mcp] WARNING: Could not find export for "${name}" in ${importPath}\n`);
      }
    } catch (err: any) {
      process.stderr.write(`[pglite-mcp] WARNING: Failed to load "${name}": ${err.message}\n`);
    }
  }

  return extensions;
}

// ---- PGlite lifecycle ----

async function startPGlite(opts: CliOptions): Promise<any> {
  const [{ PGlite }, { PGLiteSocketServer }] = await Promise.all([
    import("@electric-sql/pglite"),
    import("@electric-sql/pglite-socket"),
  ]);

  // Load requested extensions
  const extensions = await loadExtensions(opts.extensions);

  // Create PGlite instance
  const dbOpts: any = { dataDir: opts.db };
  if (Object.keys(extensions).length > 0) {
    dbOpts.extensions = extensions;
  }

  const db = new PGlite(dbOpts);

  // HACK: run a trivial query to ensure PGlite is fully initialised
  // before handing it to the socket server
  await db.query("SELECT 1");

  // Activate extensions that were loaded
  for (const name of Object.keys(extensions)) {
    try {
      await db.exec(`CREATE EXTENSION IF NOT EXISTS "${name}"`);
    } catch (err: any) {
      process.stderr.write(`[pglite-mcp] WARNING: Could not CREATE EXTENSION "${name}": ${err.message}\n`);
    }
  }

  // Start the wire-protocol socket server
  const socketServer = new PGLiteSocketServer({
    db,
    port: opts.port,
    host: opts.host,
  });

  await socketServer.start();

  // PGLiteSocketServer.start() doesn't report readiness — give it a tick
  await new Promise((r) => setTimeout(r, 300));

  // Verify connectivity
  await db.query("SELECT 1");

  const extInfo = Object.keys(extensions).length > 0
    ? `, extensions: ${Object.keys(extensions).join(", ")}`
    : "";

  process.stderr.write(
    `[pglite-mcp] PGlite ready on ${opts.host}:${opts.port} (db: ${opts.db}${extInfo})\n`
  );

  return { db, socketServer };
}

function startMcpServer(opts: CliOptions): ReturnType<typeof spawn> {
  const databaseUrl = `postgresql://postgres@${opts.host}:${opts.port}/postgres`;

  // Resolve the MCP module's entry point
  let mcpPath: string;
  try {
    mcpPath = require.resolve(`${opts.mcpModule}/index.mjs`);
  } catch {
    mcpPath = require.resolve(opts.mcpModule);
  }

  process.stderr.write(`[pglite-mcp] Starting MCP server: ${opts.mcpModule}\n`);

  const mcpProc = spawn(process.execPath, [mcpPath], {
    stdio: "inherit", // MCP protocol over stdio
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
    },
  });

  return mcpProc;
}

// ---- Main ----

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  let socketServer: any = null;

  const cleanup = async () => {
    if (socketServer) {
      try { await socketServer.stop(); } catch {}
    }
    process.exit(0);
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.on("exit", () => {
    if (socketServer) {
      socketServer.stop().catch(() => {});
    }
  });

  try {
    const result = await startPGlite(opts);
    socketServer = result.socketServer;
  } catch (err: any) {
    process.stderr.write(`[pglite-mcp] Failed to start PGlite: ${err.message}\n`);
    process.exit(1);
  }

  const mcpProc = startMcpServer(opts);

  mcpProc.on("exit", (code) => {
    process.stderr.write(`[pglite-mcp] MCP server exited (code=${code})\n`);
    cleanup();
  });

  mcpProc.on("error", (err) => {
    process.stderr.write(`[pglite-mcp] MCP server error: ${err.message}\n`);
    cleanup();
  });
}

main().catch((err) => {
  process.stderr.write(`[pglite-mcp] Fatal: ${err.message}\n`);
  process.exit(1);
});
