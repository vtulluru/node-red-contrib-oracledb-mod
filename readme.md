[![CI](https://github.com/vtulluru/node-red-contrib-oracledb-mod/actions/workflows/ci.yml/badge.svg)](https://github.com/vtulluru/node-red-contrib-oracledb-mod/actions/workflows/ci.yml)
[![Node.js Package](https://github.com/vtulluru/node-red-contrib-oracledb-mod/actions/workflows/npm-publish.yml/badge.svg)](https://github.com/vtulluru/node-red-contrib-oracledb-mod/actions/workflows/npm-publish.yml)

  

# node-red-contrib-oracledb-mod

  

Robust, modern, and easy-to-use Node-RED nodes for interacting with Oracle Database.

  

This module provides a stable connection to Oracle, supporting queries, DML, stored procedures, and advanced data binding, all handled through a resilient connection pool.

---

## What's new in 1.1.0

- **Server-Side Transaction Registry:** Open connections and rollback timers now live in a registry on `oracle-server` keyed by `txId`; `msg._oracleTx` carries only serializable metadata (`{ txId, serverId, startedAt }`) so Node-RED wire cloning works safely. Adds configurable **Tx Timeout (ms)** (`txtimeout`, default `60000`) and `msg.txTimeout` override, validates `txAction` strictly against `auto | begin | continue | commit | rollback`, holds transactions `busy` during `multi` result-set reads (use `single` inside transactions when possible), and guards against nested `begin`, concurrent use, wrong-server `txId`, and expired transactions. (A failing transaction node already auto-rolls back; `auto` on a message carrying an active transaction warns and runs on a separate connection.)
- **Transaction + Default `multi` Fix:** `begin` / `continue` statements with no `resultSet` (DML, PL/SQL) or 0-row SELECTs now always emit a message carrying `msg._oracleTx` instead of stranding the transaction until timeout.
- **Schema Explorer XSS Fix:** Database names, schemas, owners, table/view names, and object types are rendered safely with `.text()`, and `serverId` is URL-encoded.
- **Array Query Hardening:** Supports `string[]` and `[{ sql, binds }]` entries, preserves semicolons for PL/SQL blocks, filters named binds case-insensitively per statement (including `$`/`#` and ignoring Oracle q-quotes and double-quoted identifiers), rejects ambiguous shared positional arrays (behavior change from 1.0.0) and `usemany` + array combinations, commits explicitly after the last statement (rolling back on error), and prefixes errors with `[statement i]`.
- **Bind & PL/SQL Fixes:** Preserves shorthand `msg.bindVars` values (e.g. `{ id: 5 }`), recognizes `CREATE [OR REPLACE] PROCEDURE/FUNCTION/PACKAGE/TRIGGER/TYPE` blocks ending with `END name;`, ignores comments and string literals during PL/SQL and bind detection, and surfaces compilation warnings in `msg.oracle.warning`.
- **Retry & Driver Honesty:** Retries run on `getConnection()` only (never `execute()` or `NJS-040`), with `NJS-521` added as transient. Driver mode reporting uses `oracledb.thin`, detects `NJS-090` / `NJS-118`, warns on process-wide Thick/Thin mismatches, and prevents `/oracle-server/test` from silently flipping the process into Thick mode.
- **Pool & Node Lifecycle:** Supports Node-RED `(msg, send, done)` signature, routes early validation errors to Port 2 when `splitoutputs` is enabled, cleans up listeners/timers on close, closes late pools created during shutdown, and retries failed startup pool creation with backoff.
- **Tracing, Truncation & Metadata:** Sets `action`, `module`, `clientInfo`, and `clientId` on every checkout (resetting with `""` when absent, including `/tables` and `/columns`), removes the implicit `msg.user` -> `clientInfo` fallback, adds `msg.oracle.truncated` for single-message queries, and includes `rows` in `single-meta` responses.
- **Dependencies & Build:** Upgraded `oracledb` to `^26.2.0`, `typescript` to `^7.1.2`, `eslint` to `^10.17.0`, `mocha` to `^12.0.3`, `chai` to `^6.3.0`, `dotenv` to `^18.0.10`, `object-resolve-path` to `^1.2.0`, replaced `del` with built-in `fs.rmSync`, fixed `"main": "lib/oracledb.js"`, and stripped dangling `sourceMappingURL` comments from `lib/oracledb.html`.

---

## What's new in 1.0.0

- **Optional Dual Output Ports (Success vs. Error)** — toggle separate error output on the node. Port 1 emits successful query results while Port 2 emits query errors with `msg.error`, allowing direct routing to retry, fallback, or alerting flows without requiring a separate Catch node.
- **Sequential Multi-Statement Queries** — pass an array of SQL statements in `msg.query` to execute multiple queries sequentially within a single round-trip, returning an array of results in `msg.payload`.
- **Live SQL Bind Auto-Detection** — real-time bind parameter badge in the query editor displays detected `:param` names as you type.
- **Multi-Node Transaction Management** — atomic transactions across multiple flow nodes (`Begin`, `Continue`, `Commit`, `Rollback`) with auto-rollback safety timeout.
- **Oracle 23ai / 26ai Native Vector Search** — automatic binding of JavaScript `Float32Array` / `Float64Array` as native `DB_TYPE_VECTOR` for AI similarity search.
- **Dynamic Session Tracing** — tag statements with `msg.action`, `msg.module`, `msg.clientInfo`, and `msg.clientId` in Oracle `V$SESSION` / `SYS_CONTEXT` and `msg.oracle` stats.
- **Interactive Schema & Field Explorer** — database hierarchy browser (Database → Schema → Object Type → Table/View → Columns) with smart `SELECT *`, `SELECT cols`, and `INSERT template` SQL generators.

  <p align="center">
    <img src="docs/images/schema-browser.png" alt="Schema Explorer" width="550" />
  </p>

---

## What's new in 0.9.0

- **oracledb 7.0.1** — upgraded the core Oracle driver to version 7, verified with Oracle Database 26ai and OCI Autonomous Database (Thin mode).
- **TypeScript 7 Native Port** — modern build pipeline compiling directly with TypeScript 7 native CLI, dropping build times from ~7.5s to ~1.3s (~80% speedup).
- **Modernized Dev Toolchain** — ESLint 10 with flat configuration (`eslint.config.mjs`), Mocha 12, Chai 6, and modern `@types/jquery`.
- **Zero Package Vulnerabilities** — retired legacy gulp build streaming packages (`gulp-typescript`, `gulp-sourcemaps`, `gulp-spawn-mocha`), eliminating all 13 package security advisories.
- **Continuous Integration** — automated GitHub Actions CI matrix running build, linting, and unit tests on Node 20 and Node 22 for all pull requests and pushes.
- **Node Engine** — engines updated to Node ≥ 20.

---

## What's new in 0.8.0

- **Thin mode is now the default** — no Oracle Instant Client install required for most users (Oracle 12.1+, Autonomous Database, wallets all work). Existing configs that had an Instant Client path keep running in thick mode for backwards compatibility, with a one-time migration warning.
- **First-class wallet / Autonomous Database support** — Wallet / TNS_ADMIN, Wallet Location, Wallet Password are now config fields. TNS_ADMIN env var is auto-detected and pre-fills the dialog.
- **TNS Name dropdown** — aliases are parsed from your wallet's `tnsnames.ora` and offered as a combo box.
- **Test Connection button** — one-click verification with rich output (server host, service, database, user, current schema, accessible schemas, wallet aliases, connect + total timing).
- **Pool Stats panel** — live `connectionsInUse / connectionsOpen`, queue length, **peak in-use** and **peak queued** high-water marks since the pool started. Refreshes every 2 s while open and surfaces sizing hints (e.g. "consider raising Max Connections" when peak hits `poolMax`).
- **Pool-pressure visibility** — query nodes show `waiting for pool slot... (4/4)` when `getConnection()` blocks; NJS-040 errors now read `pool exhausted: 4/4 in use, 3 queued, waited 60000ms` instead of the bare timeout.
- **executeMany batch mode** — insert thousands of rows per round-trip via a new "Batch mode" checkbox or `msg.executeMany = true`.
- **Automatic retry on transient errors** — NJS-003/040, ORA-03113/03114/12170/12541/12537/12514 are retried with exponential backoff. Tunable per server config.
- **Richer pool tuning** — `poolIncrement`, `queueTimeout`, `stmtCacheSize` exposed in the UI.
- **`msg.oracle` stats sidecar** — every result message carries `{ durationMs, mode, rows, rowsAffected }`. Streamed (multi) results also include `chunkIndex` / `totalRowsSoFar`.
- **Node status badges** — successful queries briefly show `N rows · 23ms`; errors stay red for 5s.
- **Engines bumped to Node ≥ 18**. CI now runs the full test suite on Node 18/20/22 before publish.

---

## Driver Modes (Thin vs Thick)

| Use case | Mode |
| --- | --- |
| Oracle 12.1+, including Autonomous Database | **Thin** (default) — no install needed |
| Oracle 11g servers, native network encryption | **Thick** |
| Legacy AQ / CQN / sharding setups | **Thick** |

Switch via the **Driver Mode** dropdown in the oracle-server config. Only one mode can be active per Node-RED process (process-wide): switching from thin → thick requires a process restart if a thin connection was already opened, and **Test Connection** will not initialize thick mode on an uninitialized process.

## Wallet / Autonomous Database

For OCI Autonomous Database:

1. Download the wallet zip from the OCI console.
2. Unzip it on the host (e.g. `/opt/oracle/network/admin`).
3. In the config node, set **TNS_ADMIN** to that directory — or just set the `TNS_ADMIN` environment variable and leave the field blank; the dialog auto-detects it.
4. The **TNS Name** dropdown will populate from the wallet's `tnsnames.ora`. Pick one (e.g. `mydb_high`).
5. Fill **User** + **Password** on the Security tab. If your wallet is the standard ADB wallet with an SSO file, leave **Wallet Password** blank.

Click **Test Connection** to verify before deploying.

## Connection Pool Tuning

All settings are on the Connection tab of the oracle-server config:

| Field | Default | What it does |
| --- | --- | --- |
| Min / Max Connections | 0 / 4 | Pool bounds |
| Pool Increment | 1 | New connections opened when pool grows |
| Idle Timeout (s) | 60 | Idle connection lifetime |
| Queue Timeout (ms) | 60000 | How long a query waits for a free connection before failing with NJS-040 |
| Stmt Cache Size | 30 | Prepared statements cached per connection |
| Tx Timeout (ms) | 60000 | Idle timeout before an uncommitted multi-node transaction is rolled back and released |

## Retry on Transient Errors

The node automatically retries failed `getConnection()` calls when the error is transient (dropped connection, ADB warming up, listener restart, including `NJS-003`, `NJS-500`, `NJS-501`, `NJS-521`, `ORA-03113`, `ORA-03114`, `ORA-12170`, `ORA-12541`, `ORA-12537`, `ORA-12514`). Saturated-pool timeouts (`NJS-040`) and query executions (`execute` / `executeMany`) are not retried. Configurable per server config:

- **Max Retries** (default 3, set 0 to disable)
- **Initial Delay (ms)** (default 1000) — doubled each attempt, capped at 10s

Errors that are *not* retried (syntax, permissions, ORA-01017, etc.) surface immediately.

## Batch Mode (executeMany)

For high-volume inserts/updates, enable **Batch mode** on the oracledb (query) node and send an array payload:

```js
msg.payload = [
  { id: 1, name: "alice" },
  { id: 2, name: "bob" },
  // ... thousands of rows
];
// query: INSERT INTO t (id, name) VALUES (:id, :name)
```

The node returns one message with `msg.payload = { rowsAffected, outBinds, batchErrors }`. You can also enable batch mode dynamically via `msg.executeMany = true`.

## msg.oracle stats sidecar

Every successful result message carries a metadata sidecar that doesn't disturb `msg.payload`:

```js
msg.oracle = {
  durationMs: 23,
  mode: "single",            // "single" | "multi" | "single-meta" | "batch" | "array" | "none"
  transaction: "auto",       // "auto" | "begin" | "continue" | "commit" | "rollback"
  statementKind: "query",    // "query" | "ddl" | "plsql" | "batch" | "insert" | "update" | "delete" | ...
  rows: 1,                   // when applicable
  rowsAffected: 5,           // when applicable (DML, executeMany, array)
  truncated: false,          // single / single-meta / array when rows exceeded resultSetLimit
  statementsExecuted: 2,     // array mode only
  warning: "ORA-24344: ...", // when Oracle returns a compilation warning
  action: "order-entry",     // when set on msg
  module: "orders-flow",     // node name or msg.module (default "node-red")
  clientInfo: "...",         // when set on msg (no implicit msg.user fallback)
  clientId: "..."            // when set on msg
}
```

For streamed `multi` results, each chunk message also gets `chunkIndex` and `totalRowsSoFar` so downstream nodes can detect "last chunk". DDL statements (`CREATE`/`DROP`/`ALTER`/...) produce a `<verb> ok · Xms` status badge instead of the ambiguous `0 affected`.

---

## Prerequisites

  

> **Thin mode users (most people):** no prerequisites — `npm install` is enough. Skip to the Configuration section.

  

The rest of this section applies only if you need **Thick mode** (Oracle 11g, native network encryption, or legacy AQ/CQN/sharding). You **must** have the **Oracle Instant Client** libraries installed on the same machine that is running Node-RED.

  

1.  **Download:** Get the Instant Client "Basic" or "Basic Light" package for your operating system from the [Oracle Instant Client Downloads Page](https://www.oracle.com/database/technologies/instant-client/downloads.html).

2.  **Install:** Unzip the package to a permanent location on your system (e.g., `/opt/oracle/instantclient_21_13` on Linux, `C:\oracle\instantclient_21_13` on Windows).

3.  **Configure Environment:** Node.js needs to know where to find these libraries.

*  **Linux:** Add the path to the `LD_LIBRARY_PATH` environment variable.

*  **Windows:** Add the path to the `PATH` system environment variable.

*  **macOS:** Add the path to the `DYLD_LIBRARY_PATH` environment variable.

4. In the node's configuration, you must provide the path to this directory in the **Instant Client Path** field. *This directly addresses GitHub issue #52.*

  

## Installation

  

Install via the Node-RED Palette Manager or run the following command in your Node-RED user directory (typically `~/.node-red`):

```bash

npm  install  node-red-contrib-oracledb-mod

```

  

## Features

  

-  **Thin Mode Default & Wallet / ADB Support:** Works out of the box with Oracle 12.1+ and OCI Autonomous Database (no Instant Client required), with optional legacy Thick mode.

-  **Resilient Connection Pooling:** Managed connection pool with configurable bounds, queue/idle timeouts, live Pool Stats panel, startup reconnect backoff, and `getConnection()` retry on transient errors.

-  **Execute SQL, PL/SQL, Arrays & Batches:** Run `SELECT`, DML, DDL, anonymous and stored PL/SQL blocks (`CREATE PROCEDURE/FUNCTION/PACKAGE/TRIGGER/TYPE`), sequential `msg.query` arrays (`string[]` or `[{ sql, binds }]`), and `executeMany` batch operations.

-  **Multi-Node Transactions & Dual Output Ports:** Atomic `Begin`/`Continue`/`Commit`/`Rollback` across nodes using a server-side transaction registry with configurable safety timeout, plus optional separate error output port (`splitoutputs`).

-  **Vectors, Tracing & Schema Explorer:** Native `DB_TYPE_VECTOR` binding for Oracle 23ai/26ai, `V$SESSION` tracing (`action`, `module`, `clientInfo`, `clientId`), live `:bind` badge, and an in-editor Database/Schema/Table/Column explorer with SQL template generation.

-  **Stored Procedures & Functions:** Full support for `IN`, `OUT`, and `INOUT` parameters using `msg.bindVars` (explicit specs or shorthand key/value pairs), plus an importable example flow.

  

## Node Usage

  

### 1. `oracle-server` (Configuration Node)

  

This node configures the connection to your database. Using the **Connection Pool** is highly recommended for all use cases.

  

-  **Driver Mode:** Thin (default, recommended) or Thick (process-wide legacy mode requiring Instant Client Path).

-  **Connection Type & Wallet:** Choose "Classic" (`host:port/db`) or "TNS Name" (`tnsnames.ora` alias auto-populated from **Wallet / TNS_ADMIN** or `$TNS_ADMIN`), plus optional Wallet Location and Wallet Password credential.

-  **Connection Pool & Retries:** Configure Min/Max Connections, Pool Increment, Idle Timeout (s), Queue Timeout (ms), Stmt Cache Size, Tx Timeout (ms), Max Retries, and Initial Delay (ms). Use **Test Connection** and **Pool Stats** to verify connectivity and track peak usage / active transactions.

  

### 2. `oracledb` (Query Node)

  

This node executes the query and sends the results.

  

#### **Common Use Cases**

  

**Use Case 1: Simple `SELECT` Query**

- Set `msg.query` to `SELECT * FROM employees WHERE department_id = :1` (or use named binds like `:dept_id` with `msg.payload = { dept_id: 50 }`; matching is case-insensitive and ignores quotes/comments).

- Set `msg.payload` to `[50]` (positional) or `{ dept_id: 50 }` (named).

- Set the **Action** to `send single query result message`.

-  **Output:**  `msg.payload` will be an array of employee objects (with `msg.oracle.truncated` indicating if more rows exceeded the row limit).

  

**Use Case 2: `INSERT` or `UPDATE` and Get Rows Affected**

- Set `msg.query` to `UPDATE employees SET salary = salary * 1.1 WHERE department_id = :1`.

- Set `msg.payload` to `[50]`.

- Set the **Action** to `send single message with metadata`.

-  **Output:**  `msg.payload` will be an object like `{ rowsAffected: 10, ... }`. *This addresses GitHub issues #3, #53, and #35.*

  

**Use Case 3: Calling a Stored Procedure with an `OUT` Parameter**

- Set `msg.query` to `BEGIN get_employee_name(:emp_id, :emp_name); END;`.

- Set `msg.bindVars` as shown below.

- Set the **Action** to `send single message with metadata`.

-  **Output:**  `msg.payload.outBinds.emp_name` will contain the returned name. *This addresses GitHub issue #6 and #34.*

  

```javascript

// Example for msg.bindVars

msg.bindVars = {

emp_id: { dir:  "BIND_IN", val:  101, type:  "NUMBER" },

emp_name: { dir:  "BIND_OUT", type:  "STRING" }

};

```

> For a full list of bind parameter types and directions, see the [official node-oracledb documentation](https://node-oracledb.readthedocs.io/en/latest/user_guide/bind.html).

  

## Executing Multiple Statements (Scripts)

  

The Oracle driver executes one SQL statement or one PL/SQL block at a time. You cannot send a script with multiple statements separated by semicolons (`;`) in a single query. This will result in an `ORA-00933` error.

  

There are two recommended ways to run multiple commands:

  

### 1. For Transactional Scripts (INSERT, UPDATE, DELETE)

  

The best practice is to wrap your statements in a single PL/SQL `BEGIN...END;` block. This ensures all commands are executed together as a single, atomic transaction.

  

**Example:**

```sql

BEGIN

UPDATE inventory SET quantity = quantity - 1  WHERE product_id = :p_id;

INSERT INTO order_log (product_id, log_date) VALUES (:p_id, SYSDATE);

END;

```

  

### 2. For Sequential Queries

Pass an array of SQL strings or `{ sql, binds }` objects in `msg.query` to run them sequentially on a single connection (named binds are filtered per statement, PL/SQL semicolons are preserved, and `auto` mode commits after the last statement and rolls back on error - note DDL statements commit implicitly in Oracle). You can also chain multiple `oracledb` nodes in your flow.

**Example:**

```javascript
msg.query = [
  { sql: "INSERT INTO order_log (product_id) VALUES (:p_id)", binds: { p_id: 42 } },
  { sql: "SELECT COUNT(*) AS CNT FROM order_log WHERE product_id = :p_id", binds: { p_id: 42 } }
];
```

Or chain nodes: `Inject` → `[ oracledb (SELECT from table A) ]` → `[ oracledb (SELECT from table B) ]` → `...`

## Troubleshooting

### ORA-06550 Error with BEGIN/END Blocks

**Problem**: `ORA-06550: line 1, column X: PLS-00103: Encountered the symbol "END" when expecting...`

**Solution**: Fixed in version 0.7.6+. The module now intelligently detects PL/SQL blocks and preserves their required semicolons.

**Examples that now work correctly**:

```sql
-- ✅ Simple anonymous PL/SQL block
BEGIN
    DBMS_OUTPUT.PUT_LINE('Hello World');
END;

-- ✅ PL/SQL block with variables
DECLARE
    v_count NUMBER;
BEGIN
    SELECT COUNT(*) INTO v_count FROM dual;
    DBMS_OUTPUT.PUT_LINE('Count: ' || v_count);
END;

-- ✅ PL/SQL block with bind variables
BEGIN
    :result := 'Success';
END;
```

**Best Practices**:
- Always include semicolons with PL/SQL blocks: `BEGIN...END;` or `CREATE OR REPLACE PROCEDURE p AS BEGIN ... END p;`
- Use `"single-meta"` result action for blocks with `OUT` parameters (`single-meta` also includes `rows` in `1.1.0+`, and Oracle compilation warnings appear in `msg.oracle.warning`)
- Ensure proper bind variable configuration for `IN`/`OUT` parameters (shorthand `msg.bindVars = { id: 5 }` is supported for simple `IN` values)

### Other Common Issues

**ORA-00933: SQL command not properly ended**
- This affects regular SQL statements, not PL/SQL blocks
- The module automatically handles this for SQL statements

**ORA-01036: Illegal variable name/number**
- Check your bind variable names match those in your query (matching is case-insensitive, supports `$` and `#`, and ignores optional leading `:`)
- For `msg.query` arrays with different binds per statement, named binds are filtered per statement or use `[{ sql, binds }]` entries

**Connection Issues**
- For Thick mode, verify Oracle Instant Client is properly installed and remember Thick mode is process-wide (cannot be switched after a Thin connection exists without restarting Node-RED)
- Check connection pool settings in the oracle-server node
- Ensure your Oracle user has necessary privileges

## What's New
### Version 1.1.0
-   **Fixed:** Schema Explorer XSS and unencoded `serverId` requests.
-   **Fixed:** Transaction + default `multi` action now emits `msg._oracleTx` on DML/PLSQL and 0-row SELECTs.
-   **Fixed:** Shorthand `msg.bindVars` values, `CREATE PROCEDURE/PACKAGE` trailing semicolons, and `result.warning` surfacing.
-   **Fixed:** Retries limited to `getConnection()` (added `NJS-521`, removed `NJS-040` and `execute` retries).
-   **Added:** Server-side transaction registry with configurable `txtimeout`, `(msg, send, done)` signature, `splitoutputs` for validation errors, `[{ sql, binds }]` array queries, `msg.oracle.truncated`, `rows` in `single-meta`, honest Thick-mode detection, pool shutdown/reconnect handling, and reset-on-checkout tracing attributes (no `msg.user` fallback).
-   **Upgraded:** Latest dependencies including `oracledb ^26.2.0`, `typescript ^7.1.2`, `eslint ^10.17.0`, `mocha ^12.0.3`, `chai ^6.3.0`, `dotenv ^18.0.10`, and `object-resolve-path ^1.2.0` (`del` replaced with `fs.rmSync`). Zero runtime vulnerabilities; 3 moderate dev-only advisories remain in `mocha -> glob/minimatch`.
-   **CI/Docs:** Updated workflows to `npm ci`, Node 20/22/24, `actions/checkout@v7`, `actions/setup-node@v7`, and `github/codeql-action@v4`; removed unused GitHub Packages workflow; fixed `"main": "lib/oracledb.js"` and `.vscode/settings.json`.

### Version 1.0.0
-   **Feature:** Optional Dual Output Ports (`splitoutputs`) for direct separation of Success vs Error messages without a Catch node.
-   **Feature:** Sequential multi-query execution via `msg.query` array with unified results.
-   **Feature:** Real-time SQL bind parameter auto-detection in the editor.
-   **Feature:** Multi-node atomic transaction management (`Begin`, `Continue`, `Commit`, `Rollback`) with auto-rollback safety timer.
-   **Feature:** Native Vector & Embedding binding (`DB_TYPE_VECTOR`) for Oracle AI Database 23ai / 26ai vector similarity search.
-   **Feature:** Dynamic session tracing (`action`, `module`, `clientInfo`) into Oracle `V$SESSION` / `SYS_CONTEXT` and `msg.oracle` stats.
-   **Feature:** In-dialog Interactive Database, Schema, and Field Explorer with smart SQL template generation.

### Version 0.9.0
-   **Upgraded:** `oracledb` bumped to `^7.0.1` with verified Thin mode and OCI ADB support.
-   **Performance:** Migrated build pipeline to TypeScript 7 native execution, improving build times by >80%.
-   **Security:** Resolved all 13 security vulnerabilities across dependencies (0 audit vulnerabilities).
-   **Tooling:** Migrated ESLint to v10 flat config (`eslint.config.mjs`) and test suite to Mocha 12 + Chai 6.
-   **CI/CD:** Added automated CI workflow across Node 20 and 22.
-   **Engines:** Node runtime requirements updated to Node ≥ 20.

### Version 0.8.0
-   **Feature:** Thin mode set as default driver mode (no Instant Client needed for Oracle 12.1+ / ADB).
-   **Feature:** Native OCI Autonomous Database and wallet support (`TNS_ADMIN`).
-   **Feature:** In-dialog Connection Testing and live Connection Pool Statistics.
-   **Feature:** Batch mode execution via `executeMany`.

### Version 0.7.6
-   **Fixed:** Resolved ORA-06550 errors when executing PL/SQL blocks with `BEGIN...END;` statements. The module now intelligently preserves semicolons for PL/SQL blocks while removing them for regular SQL statements. (Fixes [#126](https://github.com/vtulluru/node-red-contrib-oracledb-mod/issues/126)).
-   **Enhanced:** Added comprehensive test coverage for PL/SQL block execution scenarios.
-   **Documentation:** Added detailed troubleshooting guide for PL/SQL-related issues.

### Version 0.7.5
-   **Fixed:** Corrected a critical startup crash (`NJS-007` error) that occurred when importing flows with a configured connection pool. Flows are now fully portable. (Fixes [#90](https://github.com/vtulluru/node-red-contrib-oracledb-mod/issues/90)).

### Version 0.7.4
-   **Feature:** Added Smart Named Binding to automatically handle `msg.payload` objects and prevent `ORA-01036` errors.
-   **Feature:** Implemented more intelligent and persistent node status feedback for running queries and errors.
-   **Fixed:** Resolved an upgrade issue where existing `oracle-server` nodes would be marked as invalid.
-   **Fixed:** Corrected a `type_already_registered` startup error by overhauling the build process.
  
### Version 0.7.3
This is a major stability and modernization release.

  

-  **Resilient Connections:** The node now uses a robust **Connection Pool**, which resolves numerous issues related to idle timeouts, network disconnects, and stale connections.

-  **Added Metadata Result Option:** The "single-meta" action has been re-introduced to get the number of `rowsAffected` from DML statements or `outBinds` from procedures.

-  **Improved Error Handling:** The entire backend has been refactored to use modern `async/await`, providing clearer error messages and preventing Node-RED crashes.

-  **UI and Documentation Overhaul:** The configuration UI and help text have been significantly improved for clarity and ease of use.

-  **Modernized Tooling:** The development toolchain has been upgraded to modern standards.

-  **Added Examples:** A built-in example flow for stored procedures is now included.


[View more commits and changelog](https://github.com/vtulluru/node-red-contrib-oracledb-mod/commits)