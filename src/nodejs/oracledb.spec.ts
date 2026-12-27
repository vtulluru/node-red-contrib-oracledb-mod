/**
 * Tests for node-red-contrib-oracledb-mod.
 *
 * Two layers:
 *   - "Unit" — no DB required, exercise registration + pure functions.
 *   - "Live" — connects to a real Oracle DB. Skipped unless env vars are set.
 */
import * as Chai from "chai";
import * as dotenv from "dotenv";
dotenv.config();

const EventEmitter = require("events");
const fs = require("fs");
const expect = Chai.expect;

const oracleNodes = require("../../lib/oracledb");

const {
  ORACLEDBTEST_TNS_ADMIN,
  ORACLEDBTEST_CONNECTION_TYPE,
  ORACLEDBTEST_TNS_NAME,
  ORACLEDBTEST_USER,
  ORACLEDBTEST_PASSWORD,
  ORACLEDBTEST_HOST,
  ORACLEDBTEST_PORT,
  ORACLEDBTEST_DB
} = process.env;

const testNodes: any = {};
const httpRoutes: any = { get: {}, post: {} };
const nodeRegistry: any = {};

const REDmock: any = {
  nodes: {
    createNode: function (node: any, config: any) {
      for (const key in config) {
        if (Object.prototype.hasOwnProperty.call(config, key)) {
          node[key] = config[key];
        }
      }
      node.credentials = { user: ORACLEDBTEST_USER, password: ORACLEDBTEST_PASSWORD };
      node.log = (msg: string) => { /* silenced */ void msg; };
      node.error = (msg: string) => { /* silenced */ void msg; };
      node.warn = (msg: string) => { /* silenced */ void msg; };
      node.status = () => { /* noop */ };
      node._emitter = new EventEmitter();
      node.on = (event: string, action: any) => node._emitter.on(event, action);
      node.emit = (event: string, ...args: any[]) => node._emitter.emit(event, ...args);
    },
    registerType: function (nodeName: string, constructor: any) { testNodes[nodeName] = constructor; },
    registerNode: function (id: string, node: any) { nodeRegistry[id] = node; },
    getNode: (id: any) => nodeRegistry[id] || (typeof id === "object" ? id : null),
    getCredentials: (_id: any) => ({ user: ORACLEDBTEST_USER, password: ORACLEDBTEST_PASSWORD }),
    util: { cloneMessage: (msg: any) => JSON.parse(JSON.stringify(msg)) }
  },
  httpAdmin: {
    get: (route: string, _auth: any, handler: any) => { httpRoutes.get[route] = handler; },
    post: (route: string, _auth: any, handler: any) => { httpRoutes.post[route] = handler; }
  },
  auth: { needsPermission: (_p: string) => (_req: any, _res: any, next: any) => next && next() },
  util: { cloneMessage: (msg: any) => JSON.parse(JSON.stringify(msg)) }
};

oracleNodes(REDmock);

// Build a thin-mode server config from env.
const serverConfig: any = {
  connectionname: "Live Test Server",
  usethickmode: false,
  configdir: ORACLEDBTEST_TNS_ADMIN || "",
  connectiontype: ORACLEDBTEST_CONNECTION_TYPE || "Classic",
  tnsname: ORACLEDBTEST_TNS_NAME || "",
  host: ORACLEDBTEST_HOST || "localhost",
  port: ORACLEDBTEST_PORT || "1521",
  db: ORACLEDBTEST_DB || "orcl",
  poolmin: 0,
  poolmax: 2,
  poolincrement: 1,
  pooltimeout: 30,
  queuetimeout: 30000,
  stmtcachesize: 30,
  maxretries: 0,  // disable retries in tests for deterministic timing
  retrydelay: 100
};

function makeQueryNodeMock(onSend: (msg: any) => void, onError?: (err: any) => void) {
  return {
    log: () => { /* noop */ },
    warn: () => { /* noop */ },
    status: () => { /* noop */ },
    error: (err: any) => { if (onError) onError(err); },
    send: onSend
  };
}

// ---------- UNIT TESTS ----------
describe("Node registration", function () {
  it("registers oracledb node", function () {
    expect(testNodes).to.have.property("oracledb");
  });
  it("registers oracle-server config node", function () {
    expect(testNodes).to.have.property("oracle-server");
  });
});

describe("Legacy thick-mode heuristic", function () {
  it("treats a config with instantclientpath but no usethickmode as legacy thick", function () {
    // We don't actually init the client here — just verify the heuristic flag
    // by constructing a config node with no creds (will fail to connect, but
    // we only inspect the resolved fields).
    const cfg: any = { connectionname: "legacy", instantclientpath: "/opt/instantclient" };
    // Build via the registered constructor; will async-fail at createPool,
    // but synchronous field resolution runs first.
    const node: any = new testNodes["oracle-server"](cfg);
    expect(node.usethickmode).to.equal(true);
    expect(node.legacyMode).to.equal(true);
  });

  it("respects explicit usethickmode=false even when instantclientpath set", function () {
    const cfg: any = { connectionname: "explicit-thin", instantclientpath: "/opt/instantclient", usethickmode: false };
    const node: any = new testNodes["oracle-server"](cfg);
    expect(node.usethickmode).to.equal(false);
    expect(node.legacyMode).to.equal(false);
  });

  it("defaults to thin mode for a fresh config", function () {
    const cfg: any = { connectionname: "fresh" };
    const node: any = new testNodes["oracle-server"](cfg);
    expect(node.usethickmode).to.equal(false);
  });
});

describe("Editor endpoints (httpAdmin)", function () {
  it("registers GET /oracle-server/env", function () {
    expect(httpRoutes.get).to.have.property("/oracle-server/env");
  });
  it("registers GET /oracle-server/tnsnames", function () {
    expect(httpRoutes.get).to.have.property("/oracle-server/tnsnames");
  });
  it("registers POST /oracle-server/test", function () {
    expect(httpRoutes.post).to.have.property("/oracle-server/test");
  });

  it("registers GET /oracle-server/:id/stats", function () {
    expect(httpRoutes.get).to.have.property("/oracle-server/:id/stats");
  });

  it("stats endpoint returns pool_not_available for unknown id", function (done) {
    const handler = httpRoutes.get["/oracle-server/:id/stats"];
    handler({ params: { id: "no-such-node" } }, {
      json: (data: any) => {
        expect(data.ok).to.equal(false);
        expect(data.error).to.equal("pool_not_available");
        done();
      }
    });
  });

  it("env endpoint returns TNS_ADMIN", function (done) {
    const handler = httpRoutes.get["/oracle-server/env"];
    handler({}, {
      json: (data: any) => {
        expect(data).to.have.property("TNS_ADMIN");
        done();
      }
    });
  });

  it("tnsnames endpoint parses aliases when wallet is present", function (done) {
    if (!ORACLEDBTEST_TNS_ADMIN || !fs.existsSync(ORACLEDBTEST_TNS_ADMIN)) { this.skip(); return; }
    const handler = httpRoutes.get["/oracle-server/tnsnames"];
    handler({ query: { dir: ORACLEDBTEST_TNS_ADMIN } }, {
      json: (data: any) => {
        expect(data).to.have.property("aliases");
        expect(data.aliases).to.be.an("array").with.length.greaterThan(0);
        done();
      }
    });
  });

  it("tnsnames endpoint returns no_path error when nothing given and TNS_ADMIN env empty", function (done) {
    const handler = httpRoutes.get["/oracle-server/tnsnames"];
    const savedEnv = process.env.TNS_ADMIN;
    delete process.env.TNS_ADMIN;
    handler({ query: {} }, {
      json: (data: any) => {
        process.env.TNS_ADMIN = savedEnv;
        expect(data).to.have.property("error", "no_path");
        done();
      }
    });
  });

  it("tables endpoint returns pool_not_available when node has no pool", function (done) {
    const handler = httpRoutes.get["/oracle-server/:id/tables"];
    handler({ params: { id: "non-existent-node" } }, {
      json: (data: any) => {
        expect(data).to.have.property("ok", false);
        expect(data).to.have.property("error", "pool_not_available");
        done();
      }
    });
  });

  it("columns endpoint returns table_required when table parameter is missing", function (done) {
    const handler = httpRoutes.get["/oracle-server/:id/columns"];
    REDmock.nodes.registerNode("dummy-server", { pool: {} });
    handler({ params: { id: "dummy-server" }, query: {} }, {
      json: (data: any) => {
        expect(data).to.have.property("ok", false);
        expect(data).to.have.property("error", "table_required");
        done();
      }
    });
  });

  it("rejects continue transaction when msg._oracleTx is missing", function (done) {
    const testServer = new testNodes["oracle-server"](serverConfig);
    testServer.pool = { getConnection: () => Promise.resolve({}) };
    const queryNode = makeQueryNodeMock(() => {
      done(new Error("should have failed"));
    }, (err) => {
      expect(err).to.include("no active transaction found");
      done();
    });
    testServer.query({}, queryNode, "SELECT 1 FROM DUAL", [], "single", 100, false, "continue");
  });

  it("rejects commit transaction when msg._oracleTx is missing", function (done) {
    const testServer = new testNodes["oracle-server"](serverConfig);
    testServer.pool = { getConnection: () => Promise.resolve({}) };
    const queryNode = makeQueryNodeMock(() => {
      done(new Error("should have failed"));
    }, (err) => {
      expect(err).to.include("no active transaction found");
      done();
    });
    testServer.query({}, queryNode, "", [], "single", 100, false, "commit");
  });

  it("rejects rollback transaction when msg._oracleTx is missing", function (done) {
    const testServer = new testNodes["oracle-server"](serverConfig);
    testServer.pool = { getConnection: () => Promise.resolve({}) };
    const queryNode = makeQueryNodeMock(() => {
      done(new Error("should have failed"));
    }, (err) => {
      expect(err).to.include("no active transaction found");
      done();
    });
    testServer.query({}, queryNode, "", [], "single", 100, false, "rollback");
  });

  it("bindVars transforms type VECTOR and converts regular array to Float32Array", function (done) {
    const queryConfig = {
      name: "Vector transform test",
      query: "SELECT :v FROM DUAL",
      server: "mock-server-id",
      resultaction: "single"
    };
    const queryNode = new testNodes["oracledb"](queryConfig);
    queryNode.server = {
      query: (_msg: any, _node: any, _query: string, bindVars: any) => {
        expect(bindVars).to.have.property("v");
        expect(bindVars.v.val).to.be.instanceOf(Float32Array);
        expect(bindVars.v.val[0]).to.equal(1.5);
        expect(bindVars.v.val[1]).to.equal(2.5);
        done();
      }
    };
    queryNode.emit("input", {
      bindVars: {
        v: { type: "VECTOR", dir: "BIND_IN", val: [1.5, 2.5] }
      }
    });
  });

  it("dual output mode routes errors to second output port [null, msg]", function (done) {
    const testServer = new testNodes["oracle-server"](serverConfig);
    testServer.pool = null;
    const queryConfig = {
      name: "Dual output error test",
      query: "SELECT 1 FROM DUAL",
      server: "mock-server-id",
      splitoutputs: true
    };
    const queryNode = new testNodes["oracledb"](queryConfig);
    queryNode.server = testServer;
    queryNode.send = (out: any) => {
      expect(Array.isArray(out)).to.equal(true);
      expect(out[0]).to.be.null;
      expect(out[1]).to.be.an("object");
      expect(out[1].error).to.include("pool is not available");
      done();
    };
    queryNode.emit("input", {});
  });
});

// ---------- LIVE TESTS ----------
describe("Live Database Tests (thin mode)", function () {
  this.timeout(20000);
  const canRunLive = !!(ORACLEDBTEST_USER && ORACLEDBTEST_PASSWORD && ORACLEDBTEST_TNS_NAME && ORACLEDBTEST_TNS_ADMIN && fs.existsSync(ORACLEDBTEST_TNS_ADMIN));

  let serverNode: any;

  before(function () {
    if (!canRunLive) {
      console.warn("\nSkipping live tests. Set ORACLEDBTEST_TNS_ADMIN/USER/PASSWORD/TNS_NAME in .env to enable.\n");
      this.skip();
    }
    serverNode = new testNodes["oracle-server"](serverConfig);
  });

  it("creates a pool in thin mode", function (done) {
    if (serverNode.pool) return done();
    serverNode.status.once("connected", () => done());
    serverNode.status.once("error", (err: any) => done(new Error(err.message || String(err))));
  });

  it("executes SELECT and returns msg.oracle stats", function (done) {
    const queryNode = makeQueryNodeMock((msg: any) => {
      expect(msg.payload).to.be.an("array").with.lengthOf(1);
      expect(msg.payload[0].DUMMY).to.equal("X");
      expect(msg.oracle).to.be.an("object");
      expect(msg.oracle.mode).to.equal("single");
      expect(msg.oracle.rows).to.equal(1);
      expect(msg.oracle.durationMs).to.be.a("number").that.is.at.least(0);
      done();
    }, (err) => done(new Error(err)));
    serverNode.query({}, queryNode, "select dummy from dual", [], "single", 100);
  });

  it("executes SELECT with named bind via msg.payload object", function (done) {
    const queryConfig = {
      name: "Named bind",
      usequery: true,
      query: "select :v as v from dual",
      resultaction: "single",
      server: serverNode,
      usemappings: false,
      mappings: "[]",
      resultlimit: 100,
      usemany: false
    };
    const queryNode = new testNodes["oracledb"](queryConfig);
    queryNode.send = (msg: any) => {
      expect(msg.payload[0].V).to.equal("hello");
      done();
    };
    queryNode.error = (err: any) => done(new Error(err));
    queryNode.emit("input", { payload: { v: "hello" } });
  });

  it("executes single-meta and returns metadata + outBinds", function (done) {
    const queryNode = makeQueryNodeMock((msg: any) => {
      expect(msg.payload).to.be.an("object");
      expect(msg.payload).to.have.property("metaData");
      expect(msg.oracle.mode).to.equal("single-meta");
      done();
    }, (err) => done(new Error(err)));
    serverNode.query({}, queryNode, "select 1 as n from dual", [], "single-meta", 100);
  });

  it("executes PL/SQL block with OUT bind", function (done) {
    const oracledb = require("oracledb");
    const queryNode = makeQueryNodeMock((msg: any) => {
      expect(msg.payload.outBinds).to.have.property("result");
      expect(msg.payload.outBinds.result).to.equal("Success");
      done();
    }, (err) => done(new Error(err)));
    const bindVars = { result: { dir: oracledb.BIND_OUT, type: oracledb.STRING } };
    serverNode.query({}, queryNode, "BEGIN :result := 'Success'; END;", bindVars, "single-meta", 100);
  });

  it("executeMany inserts multiple rows in one call", function (done) {
    // Create a transient table, insert 5 rows via batch, drop it.
    const setupNode = makeQueryNodeMock(() => {
      const rows = [
        { id: 1, name: "alpha" },
        { id: 2, name: "beta" },
        { id: 3, name: "gamma" },
        { id: 4, name: "delta" },
        { id: 5, name: "epsilon" }
      ];
      const insertNode = makeQueryNodeMock((msg: any) => {
        expect(msg.payload.rowsAffected).to.equal(5);
        expect(msg.oracle.mode).to.equal("batch");
        // cleanup
        const dropNode = makeQueryNodeMock(() => done(), (err) => done(new Error(err)));
        serverNode.query({}, dropNode, "DROP TABLE nrtest_batch PURGE", [], "single-meta", 100);
      }, (err) => done(new Error(err)));
      serverNode.query({}, insertNode,
        "INSERT INTO nrtest_batch (id, name) VALUES (:id, :name)",
        rows, "single-meta", 100, true);
    }, (err) => done(new Error(err)));
    serverNode.query({}, setupNode,
      "CREATE TABLE nrtest_batch (id NUMBER PRIMARY KEY, name VARCHAR2(50))",
      [], "single-meta", 100);
  });

  it("streams multi result with chunkIndex metadata", function (done) {
    // Insert 5 rows in a transient table, query with maxRows=2 to force chunking.
    const setup = makeQueryNodeMock(() => {
      const insertNode = makeQueryNodeMock(() => {
        const chunks: any[] = [];
        const reader = makeQueryNodeMock((msg: any) => {
          chunks.push(msg);
          // After all chunks arrive, the resultset close happens; we wait one tick.
          if (chunks.length === 3) {
            expect(chunks[0].oracle).to.have.property("chunkIndex", 0);
            expect(chunks[1].oracle.chunkIndex).to.equal(1);
            expect(chunks[2].oracle.chunkIndex).to.equal(2);
            expect(chunks[2].oracle.totalRowsSoFar).to.equal(5);
            const drop = makeQueryNodeMock(() => done(), (err) => done(new Error(err)));
            serverNode.query({}, drop, "DROP TABLE nrtest_multi PURGE", [], "single-meta", 100);
          }
        }, (err) => done(new Error(err)));
        // chunk size 2 → expect chunks of 2, 2, 1
        serverNode.query({}, reader, "SELECT id FROM nrtest_multi ORDER BY id", [], "multi", 2);
      }, (err) => done(new Error(err)));
      serverNode.query({}, insertNode,
        "INSERT INTO nrtest_multi (id) VALUES (:id)",
        [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
        "single-meta", 100, true);
    }, (err) => done(new Error(err)));
    serverNode.query({}, setup,
      "CREATE TABLE nrtest_multi (id NUMBER PRIMARY KEY)", [], "single-meta", 100);
  });

  it("batch mode rejects non-array payload with a clear error", function (done) {
    const queryConfig = {
      name: "Bad batch",
      usequery: true,
      query: "INSERT INTO whatever VALUES (:v)",
      resultaction: "single",
      server: serverNode,
      usemappings: false,
      mappings: "[]",
      resultlimit: 100,
      usemany: true
    };
    const queryNode = new testNodes["oracledb"](queryConfig);
    queryNode.error = (err: any) => {
      expect(String(err)).to.match(/array/i);
      done();
    };
    queryNode.send = () => done(new Error("should not have sent a result"));
    queryNode.emit("input", { payload: { not: "an array" } });
  });

  it("test endpoint returns ok:false on bad credentials", function (done) {
    const handler = httpRoutes.post["/oracle-server/test"];
    handler({ body: {
      usethickmode: false,
      configdir: ORACLEDBTEST_TNS_ADMIN,
      tnsname: ORACLEDBTEST_TNS_NAME,
      user: ORACLEDBTEST_USER,
      password: "definitely-wrong-password-" + Date.now()
    } }, {
      json: (data: any) => {
        expect(data.ok).to.equal(false);
        expect(data.error).to.be.a("string");
        expect(data.timing).to.have.property("totalMs");
        done();
      }
    });
  });

  it("test endpoint connects and returns rich info", function (done) {
    const handler = httpRoutes.post["/oracle-server/test"];
    handler({ body: {
      usethickmode: false,
      configdir: ORACLEDBTEST_TNS_ADMIN,
      tnsname: ORACLEDBTEST_TNS_NAME,
      user: ORACLEDBTEST_USER,
      password: ORACLEDBTEST_PASSWORD
    } }, {
      json: (data: any) => {
        if (!data.ok) return done(new Error(data.error));
        expect(data.mode).to.equal("thin");
        expect(data.info).to.have.property("CURR_USER");
        expect(data.timing).to.have.property("connectMs");
        expect(data.schemas).to.be.an("array");
        done();
      }
    });
  });

  it("executes query with dynamic session tracing", function (done) {
    const queryNode = makeQueryNodeMock((msg: any) => {
      expect(msg.oracle).to.be.an("object");
      expect(msg.oracle.action).to.equal("order-processing");
      expect(msg.oracle.module).to.equal("inventory-service");
      expect(msg.oracle.clientInfo).to.equal("user-test-42");
      expect(msg.payload[0].ACT).to.equal("order-processing");
      expect(msg.payload[0].MOD).to.equal("inventory-service");
      expect(msg.payload[0].CI).to.equal("user-test-42");
      done();
    }, (err) => done(new Error(err)));
    const query = "SELECT SYS_CONTEXT('USERENV', 'ACTION') AS ACT, SYS_CONTEXT('USERENV', 'MODULE') AS MOD, SYS_CONTEXT('USERENV', 'CLIENT_INFO') AS CI FROM DUAL";
    serverNode.query(
      { action: "order-processing", module: "inventory-service", clientInfo: "user-test-42" },
      queryNode,
      query,
      [],
      "single",
      100
    );
  });

  it("binds native Float32Array vector and computes VECTOR_DISTANCE", function (done) {
    const queryNode = makeQueryNodeMock((msg: any) => {
      expect(msg.payload).to.be.an("array").with.lengthOf(1);
      expect(msg.payload[0].DIST).to.be.a("number");
      expect(msg.payload[0].DIST).to.equal(1);
      done();
    }, (err) => done(new Error(err)));
    const query = "SELECT VECTOR_DISTANCE(VECTOR('[1, 2, 3]'), :v, EUCLIDEAN) AS DIST FROM DUAL";
    const binds = { v: new Float32Array([1, 2, 4]) };
    serverNode.query({}, queryNode, query, binds, "single", 100);
  });

  it("multi-node transaction: executes across nodes with rollback and commit", async function () {
    const conn = await serverNode.pool.getConnection();
    try { await conn.execute("DROP TABLE TEST_UNICORN_TX"); } catch { /* ignore */ }
    await conn.execute("CREATE TABLE TEST_UNICORN_TX (id NUMBER, val VARCHAR2(50))");
    await conn.close();

    // 1. Begin transaction
    const msg1: any = { payload: { id: 1, val: "temp-row" } };
    await new Promise<void>((resolve, reject) => {
      const qn1 = makeQueryNodeMock((m: any) => {
        expect(m._oracleTx).to.be.an("object");
        expect(m._oracleTx.txId).to.be.a("string");
        resolve();
      }, reject);
      serverNode.query(msg1, qn1, "INSERT INTO TEST_UNICORN_TX (id, val) VALUES (:id, :val)", msg1.payload, "none", 100, false, "begin");
    });

    // 2. Rollback transaction
    await new Promise<void>((resolve, reject) => {
      const qn2 = makeQueryNodeMock((m: any) => {
        expect(m._oracleTx).to.be.undefined;
        resolve();
      }, reject);
      serverNode.query(msg1, qn2, "", [], "none", 100, false, "rollback");
    });

    // Verify 0 rows exist after rollback
    const verifyConn1 = await serverNode.pool.getConnection();
    const countRes1 = await verifyConn1.execute("SELECT COUNT(*) AS CNT FROM TEST_UNICORN_TX");
    await verifyConn1.close();
    expect(countRes1.rows[0][0]).to.equal(0);

    // 3. Begin + Commit
    const msg2: any = { payload: { id: 2, val: "persisted-row" } };
    await new Promise<void>((resolve, reject) => {
      const qn3 = makeQueryNodeMock(() => resolve(), reject);
      serverNode.query(msg2, qn3, "INSERT INTO TEST_UNICORN_TX (id, val) VALUES (:id, :val)", msg2.payload, "none", 100, false, "begin");
    });

    await new Promise<void>((resolve, reject) => {
      const qn4 = makeQueryNodeMock(() => resolve(), reject);
      serverNode.query(msg2, qn4, "", [], "none", 100, false, "commit");
    });

    // Verify 1 row committed
    const verifyConn2 = await serverNode.pool.getConnection();
    const countRes2 = await verifyConn2.execute("SELECT COUNT(*) AS CNT FROM TEST_UNICORN_TX");
    await verifyConn2.execute("DROP TABLE TEST_UNICORN_TX");
    await verifyConn2.close();
    expect(countRes2.rows[0][0]).to.equal(1);
  });

  it("live schema explorer endpoints return accessible tables and columns", function (done) {
    REDmock.nodes.registerNode("live-server-node", serverNode);
    const tablesHandler = httpRoutes.get["/oracle-server/:id/tables"];
    const columnsHandler = httpRoutes.get["/oracle-server/:id/columns"];

    tablesHandler({ params: { id: "live-server-node" }, query: {} }, {
      json: (data: any) => {
        if (!data.ok) return done(new Error(data.error));
        expect(data).to.have.property("ok", true);
        expect(data).to.have.property("dbName");
        expect(data.schemas).to.be.an("array").with.length.greaterThan(0);
        expect(data.tables).to.be.an("array").with.length.greaterThan(0);
        const sampleTable = data.tables[0];
        expect(sampleTable).to.have.property("TABLE_NAME");
        expect(sampleTable).to.have.property("OWNER");

        columnsHandler({ params: { id: "live-server-node" }, query: { table: sampleTable.TABLE_NAME, owner: sampleTable.OWNER } }, {
          json: (colData: any) => {
            if (!colData.ok) return done(new Error(colData.error));
            expect(colData).to.have.property("ok", true);
            expect(colData.columns).to.be.an("array").with.length.greaterThan(0);
            expect(colData.columns[0]).to.have.property("COLUMN_NAME");
            done();
          }
        });
      }
    });
  });

  it("binds positional Float32Array vector via msg.payload array", function (done) {
    const queryConfig = {
      name: "Positional vector query",
      query: "SELECT VECTOR_DISTANCE(VECTOR('[1, 2, 3]'), :1, EUCLIDEAN) AS DIST FROM DUAL",
      server: "mock-server-id",
      resultaction: "single"
    };
    const queryNode = new testNodes["oracledb"](queryConfig);
    queryNode.server = serverNode;
    queryNode.send = (msg: any) => {
      expect(msg.payload).to.be.an("array").with.lengthOf(1);
      expect(msg.payload[0].DIST).to.equal(1);
      done();
    };
    queryNode.error = (err: any) => done(new Error(err));
    queryNode.emit("input", { payload: [ new Float32Array([1, 2, 4]) ] });
  });

  it("formats returned vector as plain JavaScript Array when msg.vectorAsArray is true", function (done) {
    const queryNode = makeQueryNodeMock((msg: any) => {
      expect(msg.payload).to.be.an("array").with.lengthOf(1);
      expect(Array.isArray(msg.payload[0].V)).to.equal(true);
      expect(msg.payload[0].V).to.deep.equal([1, 2, 3]);
      done();
    }, (err) => done(new Error(err)));
    const query = "SELECT VECTOR('[1, 2, 3]', 3, FLOAT32) AS V FROM DUAL";
    serverNode.query({ vectorAsArray: true }, queryNode, query, [], "single", 100);
  });

  it("automatically rolls back and frees connection on SQL error inside transaction", async function () {
    const initialInUse = serverNode.pool.connectionsInUse;

    const msg: any = {};
    await new Promise<void>((resolve) => {
      const qn1 = makeQueryNodeMock(() => {
        resolve();
      }, () => resolve());
      serverNode.query(msg, qn1, "SELECT 1 FROM DUAL", [], "single", 100, false, "begin");
    });

    expect(msg._oracleTx).to.be.an("object");
    expect(msg._oracleTx.txId).to.be.a("string");

    // Execute invalid query in same transaction -> should fail, auto-rollback, and delete msg._oracleTx
    await new Promise<void>((resolve) => {
      const qn2 = makeQueryNodeMock(() => {
        resolve();
      }, (err: any) => {
        expect(err).to.include("Oracle query error");
        expect(msg._oracleTx).to.be.undefined;
        resolve();
      });
      serverNode.query(msg, qn2, "SELECT * FROM NON_EXISTENT_UNICORN_TABLE_XYZ", [], "single", 100, false, "continue");
    });

    // Verify connection was returned to pool
    await new Promise((r) => setTimeout(r, 200));
    expect(serverNode.pool.connectionsInUse).to.equal(initialInUse);
  });

  it("executes sequential array of queries in one round-trip", function (done) {
    const queryConfig = {
      name: "Array query test",
      server: "mock-server-id",
      resultaction: "single"
    };
    const queryNode = new testNodes["oracledb"](queryConfig);
    queryNode.server = serverNode;
    queryNode.send = (msg: any) => {
      expect(msg.payload).to.be.an("array").with.lengthOf(2);
      expect(msg.payload[0][0].VAL).to.equal(10);
      expect(msg.payload[1][0].VAL).to.equal(20);
      expect(msg.oracle.statementsExecuted).to.equal(2);
      expect(msg.oracle.mode).to.equal("array");
      done();
    };
    queryNode.error = (err: any) => done(new Error(err));
    queryNode.emit("input", {
      query: [
        "SELECT 10 AS VAL FROM DUAL",
        "SELECT 20 AS VAL FROM DUAL"
      ]
    });
  });

  it("dual output mode routes successful result to first output port [msg, null]", function (done) {
    const queryConfig = {
      name: "Dual output success test",
      query: "SELECT 42 AS ANSWER FROM DUAL",
      server: "mock-server-id",
      resultaction: "single",
      splitoutputs: true
    };
    const queryNode = new testNodes["oracledb"](queryConfig);
    queryNode.server = serverNode;
    queryNode.send = (out: any) => {
      expect(Array.isArray(out)).to.equal(true);
      expect(out[0]).to.be.an("object");
      expect(out[0].payload[0].ANSWER).to.equal(42);
      expect(out[1]).to.be.null;
      done();
    };
    queryNode.error = (err: any) => done(new Error(err));
    queryNode.emit("input", {});
  });

  after(async function () {
    if (serverNode) {
      await new Promise<void>(resolve => {
        serverNode.emit("close", () => resolve());
      });
    }
  });
});

// ---------- v1.1.0 REGRESSION TESTS (MOCKED DRIVER) ----------
describe("v1.1.0 regression tests (mocked driver)", function () {
  function makeMockServer(overrides: any = {}) {
    const oracledb = require("oracledb");
    const origCreatePool = oracledb.createPool;
    const cfg = {
      ...serverConfig,
      id: overrides.id || "mock-srv-1",
      maxretries: overrides.maxretries !== undefined ? overrides.maxretries : 0,
      retrydelay: overrides.retrydelay !== undefined ? overrides.retrydelay : 10,
      txtimeout: overrides.txtimeout !== undefined ? overrides.txtimeout : 60000
    };
    if (!overrides.allowCreatePool) {
      // Prevent mocked unit tests from opening real DB pools in the background.
      oracledb.createPool = () => new Promise(() => { /* never resolves in mock */ });
    }
    let srv: any;
    try {
      srv = new testNodes["oracle-server"](cfg);
    } finally {
      oracledb.createPool = origCreatePool;
    }
    if (overrides.id) srv.id = overrides.id;
    if (!overrides.allowCreatePool) {
      srv._connectInFlight = null;
    }
    srv._closing = false;
    return srv;
  }

  function closeMockServer(srv: any) {
    srv.pool = null;
    srv.emit("close", () => { /* noop */ });
  }

  function makeFakeConnection(executeFn: any, extra: any = {}) {
    return {
      action: null as any,
      module: null as any,
      clientInfo: null as any,
      clientId: null as any,
      committed: 0,
      rolledBack: 0,
      closed: 0,
      execute: executeFn,
      executeMany: extra.executeMany || (() => Promise.resolve({ rowsAffected: 0 })),
      commit: async function () { this.committed++; },
      rollback: async function () { this.rolledBack++; },
      close: async function () { this.closed++; }
    };
  }

  it("preserves shorthand msg.bindVars values and vector casing variants", function (done) {
    const queryNode = new testNodes["oracledb"]({
      name: "Shorthand binds",
      query: "SELECT :id, :label, :flag, :empty, :vec FROM DUAL",
      server: "mock-server-id",
      resultaction: "single"
    });
    queryNode.server = {
      query: (_msg: any, _node: any, _q: any, bindVars: any) => {
        expect(bindVars.id).to.equal(5);
        expect(bindVars.label).to.equal("hello");
        expect(bindVars.flag).to.equal(false);
        expect(bindVars.empty).to.equal("");
        expect(bindVars.vec.val).to.be.instanceOf(Float32Array);
        expect(Array.from(bindVars.vec.val)).to.deep.equal([1, 2]);
        done();
      }
    };
    queryNode.emit("input", {
      bindVars: {
        id: 5,
        label: "hello",
        flag: false,
        empty: "",
        vec: { type: "vector", val: [1, 2] }
      }
    });
  });

  it("preserves semicolons for CREATE PROCEDURE/PACKAGE and strips for SELECT", async function () {
    const seen: string[] = [];
    const srv = makeMockServer();
    const conn = makeFakeConnection(async (sql: string) => {
      seen.push(sql);
      return { rows: [] };
    });
    srv.pool = { getConnection: async () => conn };
    try {
      const qn = makeQueryNodeMock(() => { /* noop */ });
      await srv.query({}, qn, "CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END p;", [], "single-meta", 100);
      await srv.query({}, qn, "CREATE OR REPLACE PACKAGE pkg AS PROCEDURE x; END pkg;", [], "single-meta", 100);
      await srv.query({}, qn, "SELECT 'begin end' FROM DUAL;", [], "single", 100);
      expect(seen[0].endsWith(";")).to.equal(true);
      expect(seen[1].endsWith(";")).to.equal(true);
      expect(seen[2].endsWith(";")).to.equal(false);
    } finally {
      closeMockServer(srv);
    }
  });

  it("emits serializable msg._oracleTx for tx + multi on DML and 0-row SELECT", async function () {
    const srv = makeMockServer({ id: "tx-srv" });
    const conn = makeFakeConnection(async (sql: string) => {
      if (sql.startsWith("INSERT")) return { rowsAffected: 1 };
      return {
        resultSet: {
          getRows: async () => [],
          close: async () => { /* noop */ }
        }
      };
    });
    srv.pool = { getConnection: async () => conn };
    try {
      const sent1: any[] = [];
      const qn1 = makeQueryNodeMock(m => sent1.push(m));
      const msg1: any = {};
      await srv.query(msg1, qn1, "INSERT INTO t VALUES (1)", [], "multi", 100, false, "begin");
      expect(sent1).to.have.lengthOf(1);
      expect(sent1[0]._oracleTx).to.have.all.keys("txId", "serverId", "startedAt");
      expect(srv.transactions.size).to.equal(1);

      const sent2: any[] = [];
      const qn2 = makeQueryNodeMock(m => sent2.push(m));
      await srv.query(msg1, qn2, "SELECT 1 FROM t WHERE 1=0", [], "multi", 100, false, "continue");
      expect(sent2).to.have.lengthOf(1);
      expect(sent2[0].payload).to.deep.equal([]);
      expect(sent2[0]._oracleTx.txId).to.equal(sent1[0]._oracleTx.txId);

      // Rollback cleanly
      const sent3: any[] = [];
      const qn3 = makeQueryNodeMock(m => sent3.push(m));
      await srv.query(msg1, qn3, "", [], "multi", 100, false, "rollback");
      expect(sent3).to.have.lengthOf(1);
      expect(msg1._oracleTx).to.be.undefined;
      expect(srv.transactions.size).to.equal(0);
      expect(conn.rolledBack).to.equal(1);
      expect(conn.closed).to.equal(1);
    } finally {
      closeMockServer(srv);
    }
  });

  it("enforces transaction registry guards (nested begin, auto, busy, expired, close rollback)", async function () {
    const srv = makeMockServer({ id: "guard-srv", txtimeout: 60000 });
    const conn = makeFakeConnection(async () => ({ rows: [] }));
    srv.pool = { getConnection: async () => conn };
    try {
      const msg: any = {};
      const okNode = makeQueryNodeMock(() => { /* noop */ });
      await srv.query(msg, okNode, "SELECT 1 FROM DUAL", [], "single", 100, false, "begin");
      const txId = msg._oracleTx.txId;

      const errors: string[] = [];
      const warns: string[] = [];
      const errNode = { ...makeQueryNodeMock(() => { /* noop */ }, e => errors.push(e)), warn: (w: string) => warns.push(w) };
      await srv.query(msg, errNode, "SELECT 1 FROM DUAL", [], "single", 100, false, "begin");
      expect(errors[0]).to.include("nested 'begin' refused");

      await srv.query(msg, errNode, "SELECT 1 FROM DUAL", [], "single", 100, false, "auto");
      expect(warns[0]).to.include("separate auto-commit connection");

      srv.transactions.get(txId).busy = true;
      await srv.query(msg, errNode, "SELECT 1 FROM DUAL", [], "single", 100, false, "continue");
      expect(errors[1]).to.include("currently executing");
      srv.transactions.get(txId).busy = false;

      // Close rolls back and clears open tx (conn was also closed once by the separate auto query)
      await new Promise<void>(resolve => srv.emit("close", () => resolve()));
      expect(conn.rolledBack).to.equal(1);
      expect(conn.closed).to.equal(2);
      expect(srv.transactions.size).to.equal(0);

      // Re-open pool to confirm expired/unknown tx error
      srv._closing = false;
      srv.pool = { getConnection: async () => conn };
      await srv.query(msg, errNode, "SELECT 1 FROM DUAL", [], "single", 100, false, "continue");
      expect(errors[2]).to.include("expired or is no longer active");
      expect(msg._oracleTx).to.be.undefined;
    } finally {
      closeMockServer(srv);
    }
  });

  it("filters named binds per statement, supports {sql, binds}, and rejects ambiguous positional arrays", async function () {
    const calls: Array<{ sql: string; binds: any }> = [];
    const srv = makeMockServer();
    const conn = makeFakeConnection(async (sql: string, binds: any) => {
      calls.push({ sql, binds });
      return { rows: [{ OK: 1 }] };
    });
    srv.pool = { getConnection: async () => conn };
    try {
      const sent: any[] = [];
      const qn = makeQueryNodeMock(m => sent.push(m));
      await srv.query({}, qn, ["SELECT :a FROM DUAL;", "BEGIN :b := 1; END;"], { a: 1, b: 2 }, "single", 100, false, "auto");
      expect(calls[0]).to.deep.equal({ sql: "SELECT :a FROM DUAL", binds: { a: 1 } });
      expect(calls[1]).to.deep.equal({ sql: "BEGIN :b := 1; END;", binds: { b: 2 } });
      expect(conn.committed).to.equal(1);

      calls.length = 0;
      await srv.query({}, qn, [{ sql: "SELECT :x FROM DUAL", binds: { x: 42 } }, { sql: "SELECT 1 FROM DUAL" }], {}, "single", 100, false, "auto");
      expect(calls[0].binds).to.deep.equal({ x: 42 });
      expect(calls[1].binds).to.deep.equal({});

      const errors: string[] = [];
      const errNode = makeQueryNodeMock(() => { /* noop */ }, e => errors.push(e));
      await srv.query({}, errNode, ["SELECT :1 FROM DUAL", "SELECT :1 FROM DUAL"], [99], "single", 100, false, "auto");
      expect(errors[0]).to.include("Ambiguous positional binds");
    } finally {
      closeMockServer(srv);
    }
  });

  it("reports [statement index] and rolls back on array query error", async function () {
    const srv = makeMockServer();
    const conn = makeFakeConnection(async (sql: string) => {
      if (sql.includes("BOOM")) throw new Error("ORA-00942: table or view does not exist");
      return { rowsAffected: 1 };
    });
    srv.pool = { getConnection: async () => conn };
    try {
      const errors: string[] = [];
      const errNode = makeQueryNodeMock(() => { /* noop */ }, e => errors.push(e));
      await srv.query({}, errNode, ["INSERT INTO t VALUES (1)", "SELECT * FROM BOOM"], [], "single", 100, false, "auto");
      expect(errors[0]).to.include("[statement 1]");
      expect(conn.rolledBack).to.equal(1);
      expect(conn.committed).to.equal(0);
    } finally {
      closeMockServer(srv);
    }
  });

  it("retries getConnection on NJS-521, never retries NJS-040 or execute()", async function () {
    const srv = makeMockServer({ maxretries: 2, retrydelay: 1 });
    let getConnCalls = 0;
    let execCalls = 0;
    const conn = makeFakeConnection(async () => {
      execCalls++;
      throw new Error("NJS-500: connection terminated");
    });
    srv.pool = {
      getConnection: async () => {
        getConnCalls++;
        if (getConnCalls === 1) throw new Error("NJS-521: connection EOF");
        return conn;
      }
    };
    try {
      const errors: string[] = [];
      const errNode = makeQueryNodeMock(() => { /* noop */ }, e => errors.push(e));
      await srv.query({}, errNode, "SELECT 1 FROM DUAL", [], "single", 100, false, "auto");
      expect(getConnCalls).to.equal(2);
      expect(execCalls).to.equal(1);

      let njs040Calls = 0;
      srv.pool = {
        connectionsInUse: 4,
        connectionsOpen: 4,
        getConnection: async () => {
          njs040Calls++;
          throw new Error("NJS-040: connection request timeout");
        }
      };
      await srv.query({}, errNode, "SELECT 1 FROM DUAL", [], "single", 100, false, "auto");
      expect(njs040Calls).to.equal(1);
      expect(errors[1]).to.include("pool exhausted");
    } finally {
      closeMockServer(srv);
    }
  });

  it("sets and resets V$SESSION tracing attributes without falling back to msg.user", async function () {
    const srv = makeMockServer();
    const conn = makeFakeConnection(async () => ({ rows: [] }));
    srv.pool = { getConnection: async () => conn };
    try {
      const sent: any[] = [];
      const qn = makeQueryNodeMock(m => sent.push(m));
      await srv.query({ user: "alice", clientId: "cid-1", action: "act-1" }, qn, "SELECT 1 FROM DUAL", [], "single", 100, false, "auto");
      expect(conn.action).to.equal("act-1");
      expect(conn.clientId).to.equal("cid-1");
      expect(conn.clientInfo).to.equal("");
      expect(sent[0].oracle).to.not.have.property("clientInfo");
      expect(sent[0].oracle.clientId).to.equal("cid-1");

      // Next call without attrs clears them with ""
      await srv.query({}, qn, "SELECT 1 FROM DUAL", [], "single", 100, false, "auto");
      expect(conn.action).to.equal("");
      expect(conn.clientId).to.equal("");
      expect(conn.clientInfo).to.equal("");
    } finally {
      closeMockServer(srv);
    }
  });

  it("sets msg.oracle.truncated, includes rows in single-meta, and surfaces result.warning", async function () {
    const srv = makeMockServer();
    const conn = makeFakeConnection(async (sql: string) => {
      if (sql.includes("THREE")) return { rows: [{ N: 1 }, { N: 2 }, { N: 3 }], metaData: [{ name: "N" }] };
      if (sql.includes("TWO")) return { rows: [{ N: 1 }, { N: 2 }], metaData: [{ name: "N" }], warning: new Error("ORA-24344: compilation warning") };
      return { rows: [] };
    });
    srv.pool = { getConnection: async () => conn };
    try {
      const sent: any[] = [];
      const warnings: string[] = [];
      const qn = { ...makeQueryNodeMock(m => sent.push(m)), warn: (w: string) => warnings.push(w) };

      await srv.query({}, qn, "SELECT THREE FROM DUAL", [], "single", 2, false, "auto");
      expect(sent[0].payload).to.have.lengthOf(2);
      expect(sent[0].oracle.truncated).to.equal(true);

      await srv.query({}, qn, "SELECT TWO FROM DUAL", [], "single-meta", 2, false, "auto");
      expect(sent[1].payload.rows).to.have.lengthOf(2);
      expect(sent[1].oracle.truncated).to.equal(false);
      expect(sent[1].oracle.warning).to.include("ORA-24344");
      expect(warnings[0]).to.include("ORA-24344");
    } finally {
      closeMockServer(srv);
    }
  });

  it("routes validation errors to port 2 in splitoutputs mode and honors (msg, send, done)", function (done) {
    const srv = makeMockServer();
    srv.pool = null;
    const qn = new testNodes["oracledb"]({
      name: "Split validation",
      query: "SELECT 1 FROM DUAL",
      server: "mock-server-id",
      splitoutputs: true
    });
    qn.server = srv;
    let sendOut: any = null;
    qn.emit("input", { executeMany: true, query: ["SELECT 1 FROM DUAL"], payload: [] }, (out: any) => {
      sendOut = out;
    }, () => {
      expect(Array.isArray(sendOut)).to.equal(true);
      expect(sendOut[0]).to.be.null;
      expect(sendOut[1].error).to.include("cannot be combined with an array");
      closeMockServer(srv);
      done();
    });
  });

  it("detaches serverStatus listeners on OracleDb close", function () {
    const emitter = new EventEmitter();
    const srv = { pool: null, status: emitter };
    REDmock.nodes.registerNode("listener-srv", srv);
    const qn = new testNodes["oracledb"]({ name: "Listener node", server: "listener-srv" });
    expect(emitter.listenerCount("connected")).to.equal(1);
    qn.emit("close");
    expect(emitter.listenerCount("connected")).to.equal(0);
    expect(emitter.listenerCount("error")).to.equal(0);
  });

  it("refuses to silently initialize thick mode from /oracle-server/test", function (done) {
    const handler = httpRoutes.post["/oracle-server/test"];
    handler({ body: { usethickmode: true, instantclientpath: "/nonexistent" } }, {
      json: (data: any) => {
        expect(data.ok).to.equal(false);
        expect(data.error).to.include("process-wide");
        done();
      }
    });
  });

  it("closes late pool if oracle-server closes while createPool is in flight", async function () {
    const oracledb = require("oracledb");
    const origCreatePool = oracledb.createPool;
    let resolvePool: any;
    let lateClosed = 0;
    oracledb.createPool = () => new Promise(resolve => { resolvePool = resolve; });
    try {
      const srv = makeMockServer({ allowCreatePool: true });
      const closePromise = new Promise<void>(resolve => srv.emit("close", () => resolve()));
      resolvePool({ close: async () => { lateClosed++; } });
      await closePromise;
      expect(lateClosed).to.equal(1);
      expect(srv.pool).to.be.null;
    } finally {
      oracledb.createPool = origCreatePool;
    }
  });

  it("rolls back and closes tx when begin + multi getRows() throws (blocker 1)", async function () {
    const srv = makeMockServer({ id: "b1-srv" });
    let rsClosed = 0;
    const conn = makeFakeConnection(async () => ({
      resultSet: {
        getRows: async () => { throw new Error("ORA-01555: snapshot too old"); },
        close: async () => { rsClosed++; }
      }
    }));
    srv.pool = { getConnection: async () => conn };
    try {
      const msg: any = {};
      const errors: string[] = [];
      const qn = makeQueryNodeMock(() => { /* noop */ }, e => errors.push(e));
      await srv.query(msg, qn, "SELECT 1 FROM DUAL", [], "multi", 10, false, "begin");
      expect(errors[0]).to.include("ORA-01555");
      expect(rsClosed).to.equal(1);
      expect(conn.rolledBack).to.equal(1);
      expect(conn.closed).to.equal(1);
      expect(srv.transactions.size).to.equal(0);
      expect(msg._oracleTx).to.be.undefined;
    } finally {
      closeMockServer(srv);
    }
  });

  it("keeps tx busy until multi resultSet closes so downstream commit succeeds (blocker 2)", async function () {
    const srv = makeMockServer({ id: "b2-srv" });
    let rsClosed = false;
    let calls = 0;
    const conn = makeFakeConnection(async () => ({
      resultSet: {
        getRows: async () => {
          calls++;
          await new Promise(r => setTimeout(r, 5));
          if (calls === 1) return [{ N: 1 }];
          if (calls === 2) return [{ N: 2 }];
          return [];
        },
        close: async () => { rsClosed = true; }
      }
    }));
    srv.pool = { getConnection: async () => conn };
    try {
      const commitErrors: string[] = [];
      let commitDone = false;
      const beginErrors: string[] = [];
      let chunks = 0;
      let sawClosedBeforeSend = false;
      let commitPromise: Promise<any> | null = null;
      const beginNode = makeQueryNodeMock((outMsg: any) => {
        chunks++;
        if (chunks === 1) {
          sawClosedBeforeSend = rsClosed;
          const commitNode = makeQueryNodeMock(() => { commitDone = true; }, e => commitErrors.push(e));
          commitPromise = srv.query(outMsg, commitNode, "", [], "none", 10, false, "commit");
        }
      }, e => beginErrors.push(e));
      await srv.query({}, beginNode, "SELECT N FROM t", [], "multi", 1, false, "begin");
      if (commitPromise) await commitPromise;
      expect(sawClosedBeforeSend).to.equal(true);
      expect(chunks).to.equal(2);
      expect(beginErrors).to.have.lengthOf(0);
      expect(commitErrors).to.have.lengthOf(0);
      expect(commitDone).to.equal(true);
      expect(conn.committed).to.equal(1);
    } finally {
      closeMockServer(srv);
    }
  });

  it("handles q-quotes, quoted identifiers with apostrophes, $/ # binds, and case-insensitive keys (blocker 3)", async function () {
    const calls: Array<{ sql: string; binds: any }> = [];
    const srv = makeMockServer();
    const conn = makeFakeConnection(async (sql: string, binds: any) => {
      calls.push({ sql, binds });
      return { rows: [] };
    });
    srv.pool = { getConnection: async () => conn };
    try {
      const qn = new testNodes["oracledb"]({
        name: "Quote bind test",
        usequery: true,
        query: "UPDATE t SET a = q'[it's]', b = nq'!x'y!', \"it's\" = :ID WHERE c = :foo$bar#1 AND d = ':ignored'",
        resultaction: "single",
        server: "quote-srv"
      });
      qn.server = srv;
      await new Promise<void>((resolve, reject) => {
        qn.emit("input", { payload: { id: 7, ":FOO$BAR#1": "ok", ignored: "no" } }, () => resolve(), (e: any) => { if (e) reject(e); });
      });
      expect(calls[0].binds).to.deep.equal({ id: 7, "FOO$BAR#1": "ok" });

      calls.length = 0;
      await srv.query({}, makeQueryNodeMock(() => { /* noop */ }), [
        "SELECT :ID FROM DUAL WHERE a = q'[it's]'",
        "SELECT :TAG$1# FROM DUAL"
      ], { id: 10, ":tag$1#": "v" }, "single", 10, false, "auto");
      expect(calls[0].binds).to.deep.equal({ id: 10 });
      expect(calls[1].binds).to.deep.equal({ ":tag$1#": "v" });
    } finally {
      closeMockServer(srv);
    }
  });

  it("rejects invalid or non-string txAction and falls back on empty string (blocker 4)", async function () {
    const srv = makeMockServer();
    let execCalls = 0;
    const conn = makeFakeConnection(async () => {
      execCalls++;
      return { rowsAffected: 1 };
    });
    srv.pool = { getConnection: async () => conn };
    try {
      const qn = new testNodes["oracledb"]({
        name: "Bad txAction",
        query: "INSERT INTO t VALUES (1)",
        server: "tx-val-srv",
        txaction: "auto",
        splitoutputs: true
      });
      qn.server = srv;

      const outs: any[] = [];
      qn.emit("input", { txAction: "comit" }, (o: any) => outs.push(o), () => { /* noop */ });
      qn.emit("input", { transaction: { business: true } }, (o: any) => outs.push(o), () => { /* noop */ });
      expect(outs).to.have.lengthOf(2);
      expect(outs[0][1].error).to.include("Invalid transaction action 'comit'");
      expect(outs[1][1].error).to.include("Invalid transaction action");
      expect(execCalls).to.equal(0);

      // Empty string txAction falls back to node default ("auto")
      await new Promise<void>(resolve => {
        qn.emit("input", { txAction: "" }, () => { /* noop */ }, () => resolve());
      });
      expect(execCalls).to.equal(1);

      // Direct server.query rejects unknown txAction without executing
      const directErrors: string[] = [];
      await srv.query({}, makeQueryNodeMock(() => { /* noop */ }, e => directErrors.push(e)), "INSERT INTO t VALUES (1)", [], "single", 10, false, "bogus");
      expect(directErrors[0]).to.include("Invalid transaction action 'bogus'");
      expect(execCalls).to.equal(1);
    } finally {
      closeMockServer(srv);
    }
  });

  it("handles node.pool becoming null during getConnection retry without TypeError", async function () {
    const srv = makeMockServer({ maxretries: 2, retrydelay: 10 });
    srv.pool = {
      getConnection: async () => {
        setTimeout(() => { srv.pool = null; }, 2);
        throw new Error("NJS-521: connection EOF");
      }
    };
    try {
      const errors: string[] = [];
      await srv.query({}, makeQueryNodeMock(() => { /* noop */ }, e => errors.push(e)), "SELECT 1 FROM DUAL", [], "single", 10, false, "auto");
      expect(errors[0]).to.include("Connection pool is not available");
    } finally {
      closeMockServer(srv);
    }
  });

  it("ignores array msg.payload when chained into a statement with no bind placeholders", async function () {
    const calls: Array<{ sql: string; binds: any }> = [];
    const srv = makeMockServer();
    const conn = makeFakeConnection(async (sql: string, binds: any) => {
      calls.push({ sql, binds });
      return { rowsAffected: 0 };
    });
    srv.pool = { getConnection: async () => conn };
    try {
      const qn = new testNodes["oracledb"]({
        name: "No-bind DDL after SELECT",
        usequery: true,
        query: "DROP TABLE sample_tbl PURGE",
        resultaction: "single-meta",
        server: "nobind-srv"
      });
      qn.server = srv;
      await new Promise<void>((resolve, reject) => {
        qn.emit("input", { payload: [{ ID: 1, NAME: "alice" }] }, () => resolve(), (e: any) => { if (e) reject(e); });
      });
      expect(calls[0].binds).to.deep.equal([]);
    } finally {
      closeMockServer(srv);
    }
  });
});
