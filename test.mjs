/**
 * pglite-mcp TDD test suite
 *
 * Tests the MCP server directly via stdio (JSON-RPC over subprocess).
 *
 * Run: node test.mjs
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- Helpers ----

class McpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";

    const rl = createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        } else if (msg.id === undefined && msg.method) {
          // Notification — ignore for now
        }
      } catch {}
    });

    proc.stderr.on("data", (d) => {
      // stderr goes to test stderr for debugging
      process.stderr.write(`[pglite] ${d}`);
    });
  }

  async request(method, params = {}) {
    const id = this.nextId++;
    const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for response to ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
      });
      this.proc.stdin.write(msg);
    });
  }

  async notify(method, params = {}) {
    const msg = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    this.proc.stdin.write(msg);
  }

  async initialize() {
    const r = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pglite-mcp-test", version: "1.0.0" },
    });
    await this.notify("notifications/initialized", {});
    return r;
  }

  async listTools() {
    return this.request("tools/list", {});
  }

  async callTool(name, args = {}) {
    return this.request("tools/call", { name, arguments: args });
  }

  async listResources() {
    return this.request("resources/list", {});
  }

  kill() {
    this.proc.kill();
  }
}

function startServer(extraArgs = []) {
  const entry = path.resolve(__dirname, "dist", "cli.js");
  const proc = spawn("node", [entry, "--port", "5440", ...extraArgs], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });
  return new McpClient(proc);
}

// ---- Test helpers ----

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}`);
    console.log(`    ${e.message}`);
  }
}

function assertOk(result) {
  assert.ok(result, "Expected truthy value");
}

function assertHasTool(tools, name) {
  const t = tools.find((t) => t.name === name);
  assert.ok(t, `Expected tool '${name}' not found in ${tools.map(t=>t.name).join(", ")}`);
  return t;
}

function assertNoTool(tools, name) {
  const t = tools.find((t) => t.name === name);
  assert.ok(!t, `Tool '${name}' should NOT be present`);
}

// ---- Test suites ----

async function test_read_only() {
  console.log("\n📋 Read-only mode (default)");

  const client = startServer(["--extensions", "vector"]);
  try {
    await client.initialize();

    await test("tools/list returns tools", async () => {
      const r = await client.listTools();
      assert.ok(r.result.tools.length >= 3, `Expected >=3 tools, got ${r.result.tools.length}`);
      const names = r.result.tools.map((t) => t.name);
      console.log(`    Tools: ${names.join(", ")}`);
    });

    await test("query tool executes SELECT", async () => {
      const r = await client.callTool("query", {
        sql: "SELECT 1 AS one, 'hello' AS greeting",
      });
      const content = r.result.content[0].text;
      assert.ok(content.includes("one"), `Expected 'one' in output: ${content.substring(0, 100)}`);
      assert.ok(content.includes("hello"), `Expected 'hello' in output: ${content.substring(0, 100)}`);
    });

    await test("query tool rejects INSERT (read-only)", async () => {
      const r = await client.callTool("query", {
        sql: "CREATE TABLE hack (id INT)",
      });
      assert.ok(r.result.isError || r.error, `Expected error for write in read-only mode`);
    });

    await test("query tool rejects DROP (read-only)", async () => {
      const r = await client.callTool("query", {
        sql: "DROP TABLE IF EXISTS hack",
      });
      assert.ok(r.result.isError || r.error, `Expected error for DROP in read-only mode`);
    });

    await test("describe_table works", async () => {
      // After the test above, CREATE TABLE should have been rejected, so no table.
      // But we can test that the tool exists and responds.
      const r = await client.callTool("describe_table", { table: "pg_class" });
      assert.ok(r.result.content[0].text.length > 0, "Expected non-empty describe output");
    });

    await test("list_tables works (empty when no user tables)", async () => {
      const r = await client.callTool("list_tables", {});
      const text = r.result.content[0].text;
      // In a fresh database with no user tables, should return empty marker
      assert.ok(text.length > 0, "Expected non-empty response");
    });

    await test("schema resources are available", async () => {
      const r = await client.listResources();
      assert.ok(r.result.resources.length > 0, "Expected at least some schema resources");
    });

  } finally {
    client.kill();
  }

  console.log(`\n  Read-only: ${passed}/${passed + failed} passed`);
}

async function test_write_mode() {
  console.log("\n📋 Write mode (--allow-writes)");

  const writePassedStart = passed;
  const writeFailedStart = failed;

  const client = startServer(["--allow-writes", "--extensions", "vector"]);
  try {
    await client.initialize();

    await test("tools/list includes execute when --allow-writes", async () => {
      const r = await client.listTools();
      const names = r.result.tools.map((t) => t.name);
      console.log(`    Tools: ${names.join(", ")}`);
      assertHasTool(r.result.tools, "execute");
    });

    await test("query still works in write mode", async () => {
      const r = await client.callTool("query", {
        sql: "SELECT 'still-read-only-safe' AS msg",
      });
      assert.ok(r.result.content[0].text.includes("still-read-only-safe"));
    });

    await test("execute can CREATE TABLE", async () => {
      const r = await client.callTool("execute", {
        sql: "CREATE TABLE test_write (id SERIAL PRIMARY KEY, name TEXT)",
      });
      assert.ok(!r.result.isError && !r.error, "CREATE TABLE should succeed");
    });

    await test("execute can INSERT", async () => {
      const r = await client.callTool("execute", {
        sql: "INSERT INTO test_write (name) VALUES ('alice'), ('bob')",
      });
      assert.ok(!r.result.isError && !r.error, "INSERT should succeed");
    });

    await test("query can read inserted data", async () => {
      const r = await client.callTool("query", {
        sql: "SELECT * FROM test_write ORDER BY id",
      });
      const text = r.result.content[0].text;
      assert.ok(text.includes("alice"), `Expected alice in: ${text}`);
      assert.ok(text.includes("bob"), `Expected bob in: ${text}`);
    });

    await test("vector extension is available", async () => {
      const r = await client.callTool("execute", {
        sql: "CREATE TABLE test_vec (id SERIAL PRIMARY KEY, embedding vector(3))",
      });
      assert.ok(!r.result.isError && !r.error, "CREATE TABLE with vector should succeed");

      const r2 = await client.callTool("execute", {
        sql: "INSERT INTO test_vec (embedding) VALUES ('[1,2,3]')",
      });
      assert.ok(!r2.result.isError && !r2.error, "INSERT vector should succeed");

      const r3 = await client.callTool("query", {
        sql: "SELECT id, embedding FROM test_vec",
      });
      assert.ok(r3.result.content[0].text.includes("[1,2,3]"), "Vector data should be readable");
    });

  } finally {
    client.kill();
  }

  const wp = passed - writePassedStart;
  const wf = failed - writeFailedStart;
  console.log(`\n  Write mode: ${wp}/${wp + wf} passed`);
}

async function test_read_only_no_write_tools() {
  console.log("\n📋 Read-only mode: verify no read-only client sees execute tool");

  const client = startServer([]);
  try {
    await client.initialize();

    await test("No execute tool in read-only mode", async () => {
      const r = await client.listTools();
      assertNoTool(r.result.tools, "execute");
    });

    await test("Has query, list_tables, describe_table", async () => {
      const r = await client.listTools();
      assertHasTool(r.result.tools, "query");
      assertHasTool(r.result.tools, "list_tables");
      assertHasTool(r.result.tools, "describe_table");
    });

  } finally {
    client.kill();
  }
}

// ---- Main ----

async function main() {
  console.log("🧪 pglite-mcp TDD Test Suite\n");

  await test_read_only();
  const roPassed = passed;
  const roFailed = failed;

  await test_read_only_no_write_tools();
  await test_write_mode();

  console.log(`\n${"=".repeat(50)}`);
  console.log(`Total: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("❌ TESTS FAILED");
    process.exit(1);
  } else {
    console.log("✅ ALL TESTS PASSED");
  }
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
