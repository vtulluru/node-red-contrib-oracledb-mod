"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
module.exports = function (RED) {
    "use strict";
    const oracledb = require("oracledb");
    const resolvePath = require("object-resolve-path");
    const events = require("events");
    oracledb.fetchAsBuffer = [oracledb.BLOB];
    oracledb.fetchAsString = [oracledb.CLOB];
    // Process-wide thick-mode guard. initOracleClient() can only be called once
    // per Node-RED process with one set of args (subsequent calls with different
    // args throw NJS-090; calling after a Thin connection exists throws NJS-118).
    const thickInitState = {
        initialized: false,
        libDir: "",
        configDir: ""
    };
    function getActiveDriverMode() {
        return oracledb.thin === false ? "thick" : "thin";
    }
    // Errors worth retrying on getConnection() only: dropped connection, network
    // blip, listener warming up on ADB. NJS-040 (pool exhausted) is intentionally
    // excluded so saturated pools fail fast after queueTimeout.
    const TRANSIENT_ERROR_PATTERNS = [
        /NJS-003/, // invalid connection
        /NJS-500/, // connection terminated
        /NJS-501/, // connection lost contact
        /NJS-521/, // connection EOF
        /ORA-03113/, // end-of-file on comms channel
        /ORA-03114/, // not connected to Oracle
        /ORA-12170/, // TNS connect timeout
        /ORA-12541/, // no listener
        /ORA-12537/, // connection closed
        /ORA-12514/ // listener does not currently know of service (ADB warming up)
    ];
    function isTransientError(err) {
        if (!err || !err.message)
            return false;
        return TRANSIENT_ERROR_PATTERNS.some(re => re.test(err.message));
    }
    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
    const VALID_TX_MODES = new Set(["auto", "begin", "continue", "commit", "rollback"]);
    function isIdentChar(ch) {
        return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") ||
            (ch >= "0" && ch <= "9") || ch === "_" || ch === "$" || ch === "#";
    }
    function stripLiteralsAndComments(sql) {
        // Single-pass scanner handling block comments, line comments, double-quoted
        // identifiers (preserved), Oracle [n]q'...' alternative quotes, and '...' literals.
        let out = "";
        let i = 0;
        const len = sql.length;
        while (i < len) {
            const ch = sql[i];
            const next = i + 1 < len ? sql[i + 1] : "";
            if (ch === "/" && next === "*") {
                const end = sql.indexOf("*/", i + 2);
                out += " ";
                i = end === -1 ? len : end + 2;
            }
            else if (ch === "-" && next === "-") {
                const end = sql.indexOf("\n", i + 2);
                out += " ";
                i = end === -1 ? len : end + 1;
            }
            else if (ch === "\"") {
                let j = i + 1;
                while (j < len) {
                    if (sql[j] === "\"") {
                        if (j + 1 < len && sql[j + 1] === "\"") {
                            j += 2;
                            continue;
                        }
                        j++;
                        break;
                    }
                    j++;
                }
                out += sql.slice(i, j);
                i = j;
            }
            else if ((ch === "q" || ch === "Q") && next === "'" && (i === 0 || !isIdentChar(sql[i - 1]))) {
                const delim = i + 2 < len ? sql[i + 2] : "";
                const closeDelim = delim === "[" ? "]" : delim === "{" ? "}" : delim === "<" ? ">" : delim === "(" ? ")" : delim;
                const end = closeDelim ? sql.indexOf(closeDelim + "'", i + 3) : -1;
                out += "''";
                i = end === -1 ? len : end + 2;
            }
            else if ((ch === "n" || ch === "N") && (next === "q" || next === "Q") && i + 2 < len && sql[i + 2] === "'" && (i === 0 || !isIdentChar(sql[i - 1]))) {
                const delim = i + 3 < len ? sql[i + 3] : "";
                const closeDelim = delim === "[" ? "]" : delim === "{" ? "}" : delim === "<" ? ">" : delim === "(" ? ")" : delim;
                const end = closeDelim ? sql.indexOf(closeDelim + "'", i + 4) : -1;
                out += "''";
                i = end === -1 ? len : end + 2;
            }
            else if (ch === "'") {
                let j = i + 1;
                while (j < len) {
                    if (sql[j] === "'") {
                        if (j + 1 < len && sql[j + 1] === "'") {
                            j += 2;
                            continue;
                        }
                        j++;
                        break;
                    }
                    j++;
                }
                out += "''";
                i = j;
            }
            else {
                out += ch;
                i++;
            }
        }
        return out;
    }
    function isPLSQLBlock(query) {
        if (typeof query !== "string")
            return false;
        const cleaned = stripLiteralsAndComments(query).trim().toUpperCase();
        if (!cleaned)
            return false;
        const plsqlPatterns = [
            /^BEGIN\b/,
            /^DECLARE\b/,
            /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:EDITIONABLE\s+|NONEDITIONABLE\s+)?(?:PROCEDURE|FUNCTION|PACKAGE(?:\s+BODY)?|TRIGGER|TYPE(?:\s+BODY)?)\b/,
            /\bBEGIN\b[\s\S]*\bEND(?:\s+[A-Z0-9_$#"]+)?\s*;?\s*$/
        ];
        return plsqlPatterns.some(pattern => pattern.test(cleaned));
    }
    function prepareStatement(sql) {
        const trimmed = sql.trim();
        return isPLSQLBlock(trimmed) ? trimmed : trimmed.replace(/;$/, "");
    }
    function extractBindNames(sql) {
        const binds = new Set();
        if (typeof sql !== "string")
            return binds;
        const cleaned = stripLiteralsAndComments(sql);
        const regex = /:([\w$#]+)/g;
        let match;
        while ((match = regex.exec(cleaned)) !== null) {
            binds.add(match[1]);
        }
        return binds;
    }
    function isVectorType(typeVal) {
        if (typeVal === oracledb.DB_TYPE_VECTOR)
            return true;
        if (typeof typeVal === "string") {
            const upper = typeVal.toUpperCase();
            return upper === "VECTOR" || upper === "DB_TYPE_VECTOR";
        }
        return false;
    }
    function isPlainBindSpec(val) {
        if (!val || typeof val !== "object")
            return false;
        if (Array.isArray(val) || val instanceof Date || Buffer.isBuffer(val) ||
            val instanceof Float32Array || val instanceof Float64Array) {
            return false;
        }
        return Object.prototype.hasOwnProperty.call(val, "dir") ||
            Object.prototype.hasOwnProperty.call(val, "type") ||
            Object.prototype.hasOwnProperty.call(val, "val") ||
            Object.prototype.hasOwnProperty.call(val, "maxSize");
    }
    function normalizeBindValue(val) {
        if (val instanceof Float32Array || val instanceof Float64Array) {
            return { type: oracledb.DB_TYPE_VECTOR, val };
        }
        if (val && typeof val === "object" && isVectorType(val.type) && Array.isArray(val.val)) {
            return { type: oracledb.DB_TYPE_VECTOR, val: new Float32Array(val.val) };
        }
        return val;
    }
    function transformBindVars(bindVars) {
        if (Array.isArray(bindVars)) {
            return bindVars.map(normalizeBindValue);
        }
        const transformed = {};
        for (const key in bindVars) {
            if (!Object.prototype.hasOwnProperty.call(bindVars, key))
                continue;
            const bindVar = bindVars[key];
            if (!isPlainBindSpec(bindVar)) {
                // Support shorthand values such as msg.bindVars = { id: 5, name: "alice" }.
                transformed[key] = normalizeBindValue(bindVar);
                continue;
            }
            let bindType = oracledb[bindVar.type] || bindVar.type;
            if (isVectorType(bindVar.type)) {
                bindType = oracledb.DB_TYPE_VECTOR;
            }
            transformed[key] = {
                dir: oracledb[bindVar.dir] || bindVar.dir || oracledb.BIND_IN
            };
            if (bindType !== undefined) {
                transformed[key].type = bindType;
            }
            if (Object.prototype.hasOwnProperty.call(bindVar, "val")) {
                if (bindType === oracledb.DB_TYPE_VECTOR && Array.isArray(bindVar.val) && !(bindVar.val instanceof Float32Array)) {
                    transformed[key].val = new Float32Array(bindVar.val);
                }
                else {
                    transformed[key].val = bindVar.val;
                }
            }
            if (bindVar.maxSize)
                transformed[key].maxSize = bindVar.maxSize;
        }
        return transformed;
    }
    function filterBindsForStatement(binds, sql) {
        if (!binds || Array.isArray(binds) || typeof binds !== "object")
            return binds;
        const neededUpper = new Set();
        extractBindNames(sql).forEach(name => neededUpper.add(name.toUpperCase()));
        const filtered = {};
        for (const key in binds) {
            if (!Object.prototype.hasOwnProperty.call(binds, key))
                continue;
            const normalizedKey = key.startsWith(":") ? key.slice(1) : key;
            if (neededUpper.has(normalizedKey.toUpperCase())) {
                filtered[key] = binds[key];
            }
        }
        return filtered;
    }
    function applyTracingAttributes(connection, action, moduleName, clientInfo, clientId) {
        // Always write empty string when absent so pooled connections do not carry
        // stale attributes from an earlier caller (no extra round trip in Thin mode).
        if ("action" in connection) {
            try {
                connection.action = action;
            }
            catch { /* ignore */ }
        }
        if ("module" in connection) {
            try {
                connection.module = moduleName;
            }
            catch { /* ignore */ }
        }
        if ("clientInfo" in connection) {
            try {
                connection.clientInfo = clientInfo;
            }
            catch { /* ignore */ }
        }
        if ("clientId" in connection) {
            try {
                connection.clientId = clientId;
            }
            catch { /* ignore */ }
        }
    }
    function formatShortError(errMsg) {
        if (!errMsg)
            return "";
        return String(errMsg).split("\n")[0];
    }
    function initialize(node) {
        if (node.server) {
            if (node.server.pool) {
                node.status({ fill: "green", shape: "dot", text: "connected" });
            }
            else {
                node.status({ fill: "grey", shape: "dot", text: "unconnected" });
            }
            const onConnecting = () => {
                node.status({ fill: "green", shape: "ring", text: "connecting..." });
            };
            const onConnected = () => {
                node.status({ fill: "green", shape: "dot", text: "connected" });
            };
            const onClosed = () => {
                node.status({ fill: "red", shape: "ring", text: "disconnected" });
            };
            const onError = (err) => {
                const shortError = formatShortError(err && err.message ? err.message : err);
                node.status({ fill: "red", shape: "dot", text: shortError });
            };
            node.serverStatus = node.server.status;
            node._serverListeners = { connecting: onConnecting, connected: onConnected, closed: onClosed, error: onError };
            node.serverStatus.on("connecting", onConnecting);
            node.serverStatus.on("connected", onConnected);
            node.serverStatus.on("closed", onClosed);
            node.serverStatus.on("error", onError);
        }
        else {
            node.status({ fill: "red", shape: "dot", text: "error" });
            node.error("Oracle storage error: missing Oracle server configuration");
        }
    }
    function OracleDb(n) {
        const node = this;
        RED.nodes.createNode(node, n);
        node.server = RED.nodes.getNode(n.server);
        node.splitoutputs = !!(n.splitoutputs || n.outputs === 2);
        function emitValidationError(errText, msg, sendFn, doneFn) {
            node.error(errText, msg);
            if (node.splitoutputs && msg) {
                const errCopy = RED.util.cloneMessage(msg);
                errCopy.error = errText;
                sendFn([null, errCopy]);
            }
            doneFn();
        }
        node.on("input", (msg, send, done) => {
            const sendFn = send || function () { node.send.apply(node, arguments); };
            const doneFn = done || function (err) { if (err)
                node.error(err, msg); };
            if (!node.server) {
                node.status({ fill: "red", shape: "dot", text: "Missing server" });
                emitValidationError("Oracle node is not configured with a server.", msg, sendFn, doneFn);
                return;
            }
            node.splitoutputs = !!(n.splitoutputs || n.outputs === 2);
            node.status({ fill: "blue", shape: "dot", text: "running..." });
            const useQuery = n.usequery;
            const query = (useQuery || !msg.query) ? n.query : msg.query;
            const useMappings = n.usemappings;
            // executeMany batch mode: msg.payload must be an array of objects (named binds)
            // or array of arrays (positional).
            const useMany = !!(n.usemany || msg.executeMany);
            let mappings = [];
            try {
                mappings = n.mappings ? JSON.parse(n.mappings) : [];
            }
            catch (e) {
                node.status({ fill: "red", shape: "dot", text: "Invalid Mappings" });
                emitValidationError("Error parsing Field Mappings JSON: " + e.message, msg, sendFn, doneFn);
                return;
            }
            if (useMany && Array.isArray(query)) {
                node.status({ fill: "red", shape: "dot", text: "Batch incompatible with array" });
                emitValidationError("Batch mode (executeMany) cannot be combined with an array of queries.", msg, sendFn, doneFn);
                return;
            }
            const resultAction = msg.resultAction || n.resultaction;
            const resultSetLimit = parseInt(msg.resultSetLimit || n.resultlimit, 10) || 100;
            const txActionRaw = msg.txAction || msg.transaction || n.txaction || "auto";
            if (typeof txActionRaw !== "string" || !VALID_TX_MODES.has(txActionRaw.toLowerCase())) {
                node.status({ fill: "red", shape: "dot", text: "Invalid txAction" });
                emitValidationError(`Invalid transaction action '${String(txActionRaw)}'. Expected one of: auto, begin, continue, commit, rollback.`, msg, sendFn, doneFn);
                return;
            }
            const txAction = txActionRaw.toLowerCase();
            let bindVars = null;
            if (useMany) {
                if (!Array.isArray(msg.payload)) {
                    node.status({ fill: "red", shape: "dot", text: "Batch needs array payload" });
                    emitValidationError("Batch mode (executeMany) requires msg.payload to be an array of objects or arrays.", msg, sendFn, doneFn);
                    return;
                }
                bindVars = msg.payload;
            }
            else if (msg.bindVars) {
                try {
                    bindVars = transformBindVars(msg.bindVars);
                }
                catch (err) {
                    node.status({ fill: "red", shape: "dot", text: "Invalid BindVars" });
                    emitValidationError("Error transforming bind variables: " + err.message, msg, sendFn, doneFn);
                    return;
                }
            }
            else if (msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload) && !useMappings) {
                const queryBinds = new Set();
                const queryItems = Array.isArray(query) ? query : [query];
                queryItems.forEach(item => {
                    const qStr = typeof item === "string" ? item : (item && typeof item.sql === "string" ? item.sql : "");
                    if (qStr) {
                        extractBindNames(qStr).forEach(name => queryBinds.add(name));
                    }
                });
                if (queryBinds.size > 0) {
                    const neededUpper = new Set();
                    queryBinds.forEach(name => neededUpper.add(name.toUpperCase()));
                    const cleanBinds = {};
                    const payloadAsAny = msg.payload;
                    for (const key in payloadAsAny) {
                        if (!Object.prototype.hasOwnProperty.call(payloadAsAny, key))
                            continue;
                        const normalizedKey = key.startsWith(":") ? key.slice(1) : key;
                        if (neededUpper.has(normalizedKey.toUpperCase())) {
                            cleanBinds[normalizedKey] = normalizeBindValue(payloadAsAny[key]);
                        }
                    }
                    bindVars = cleanBinds;
                }
                else {
                    bindVars = {};
                }
            }
            else {
                const params = [];
                if (useMappings && msg.payload && !Array.isArray(msg.payload)) {
                    for (let i = 0; i < mappings.length; i++) {
                        let value;
                        try {
                            value = resolvePath(msg.payload, mappings[i]);
                        }
                        catch {
                            value = null;
                        }
                        params.push(normalizeBindValue(value));
                    }
                }
                else if (Array.isArray(msg.payload)) {
                    const queryItems = Array.isArray(query) ? query : [query];
                    const hasBinds = queryItems.some(item => {
                        const qStr = typeof item === "string" ? item : (item && typeof item.sql === "string" ? item.sql : "");
                        return extractBindNames(qStr).size > 0;
                    });
                    if (hasBinds) {
                        params.push(...msg.payload.map(normalizeBindValue));
                    }
                }
                bindVars = params;
            }
            node.server.query(msg, node, query, bindVars, resultAction, resultSetLimit, useMany, txAction, sendFn, doneFn);
        });
        node.on("close", () => {
            if (node._oracleStatusTimer) {
                clearTimeout(node._oracleStatusTimer);
                node._oracleStatusTimer = null;
            }
            if (node.serverStatus && node._serverListeners) {
                Object.keys(node._serverListeners).forEach(evt => {
                    node.serverStatus.removeListener(evt, node._serverListeners[evt]);
                });
                node._serverListeners = null;
            }
        });
        initialize(node);
    }
    function OracleServer(n) {
        const node = this;
        RED.nodes.createNode(node, n);
        node.connectionname = n.connectionname || "";
        node.tnsname = n.tnsname || "";
        node.instantclientpath = n.instantclientpath || "";
        node.host = n.host || "localhost";
        node.port = n.port || "1521";
        node.db = n.db || "orcl";
        node.user = node.credentials ? node.credentials.user : undefined;
        node.password = node.credentials ? node.credentials.password : undefined;
        node.poolmin = parseInt(n.poolmin, 10) || 0;
        node.poolmax = parseInt(n.poolmax, 10) || 4;
        node.poolincrement = parseInt(n.poolincrement, 10) || 1;
        node.pooltimeout = parseInt(n.pooltimeout, 10) || 60;
        node.queuetimeout = parseInt(n.queuetimeout, 10) || 60000;
        node.stmtcachesize = parseInt(n.stmtcachesize, 10);
        if (isNaN(node.stmtcachesize))
            node.stmtcachesize = 30;
        node.txtimeout = parseInt(n.txtimeout, 10);
        if (isNaN(node.txtimeout) || node.txtimeout <= 0)
            node.txtimeout = 60000;
        // Mode resolution. Legacy configs (pre-0.8) have instantclientpath set but
        // no usethickmode field — keep them on thick to avoid breaking deploys.
        if (n.usethickmode === undefined) {
            node.usethickmode = !!node.instantclientpath;
            node.legacyMode = node.usethickmode;
        }
        else {
            node.usethickmode = n.usethickmode === true || n.usethickmode === "true";
            node.legacyMode = false;
        }
        // Wallet / TNS_ADMIN — works in both thin and thick mode in oracledb 7+/26+.
        node.configdir = n.configdir || "";
        node.walletlocation = n.walletlocation || "";
        node.walletpassword = (node.credentials && node.credentials.walletpassword) || "";
        node.maxretries = parseInt(n.maxretries, 10);
        if (isNaN(node.maxretries))
            node.maxretries = 3;
        node.retrydelay = parseInt(n.retrydelay, 10) || 1000;
        node.pool = null;
        node._closing = false;
        node._reconnectTimer = null;
        node._reconnectAttempt = 0;
        node._connectInFlight = null;
        node.transactions = new Map();
        node.status = new events.EventEmitter();
        node.status.setMaxListeners(0);
        // High-water-mark counters — help operators tune poolMax.
        node.peakConnectionsInUse = 0;
        node.peakQueueLength = 0;
        node.peakSince = null;
        function samplePeaks() {
            if (!node.pool)
                return;
            const inUse = node.pool.connectionsInUse || 0;
            if (inUse > node.peakConnectionsInUse)
                node.peakConnectionsInUse = inUse;
            try {
                const s = typeof node.pool.getStatistics === "function" ? node.pool.getStatistics() : null;
                const qLen = s ? s.currentQueueLength : 0;
                if (qLen > node.peakQueueLength)
                    node.peakQueueLength = qLen;
            }
            catch { /* ignore */ }
        }
        function scheduleReconnect() {
            if (node._closing || node._reconnectTimer || node.pool)
                return;
            const delay = Math.min(5000 * Math.pow(2, node._reconnectAttempt), 60000);
            node._reconnectAttempt++;
            node._reconnectTimer = setTimeout(() => {
                node._reconnectTimer = null;
                if (!node._closing && !node.pool) {
                    connect();
                }
            }, delay);
            if (typeof node._reconnectTimer.unref === "function")
                node._reconnectTimer.unref();
        }
        function ensureThickInit() {
            if (!node.usethickmode) {
                if (oracledb.thin === false) {
                    node.warn("Process is already initialized in thick mode; this connection will also run in thick mode.");
                }
                return null;
            }
            if (thickInitState.initialized) {
                if (node.instantclientpath && thickInitState.libDir &&
                    node.instantclientpath !== thickInitState.libDir) {
                    node.warn(`Thick client already initialized with libDir=${thickInitState.libDir}; this config's libDir=${node.instantclientpath} ignored.`);
                }
                return null;
            }
            try {
                const initOpts = {};
                if (node.instantclientpath)
                    initOpts.libDir = node.instantclientpath;
                if (node.configdir)
                    initOpts.configDir = node.configdir;
                oracledb.initOracleClient(initOpts);
                thickInitState.initialized = true;
                thickInitState.libDir = node.instantclientpath || "";
                thickInitState.configDir = node.configdir || "";
                if (node.legacyMode) {
                    node.warn("Running in thick mode (legacy compat). Thin mode is recommended for v0.8+. Switch \"Driver mode\" to Thin in the config node to migrate. See README.");
                }
                return null;
            }
            catch (err) {
                const msg = err && err.message ? err.message : String(err);
                if (msg.indexOf("NJS-090") !== -1) {
                    thickInitState.initialized = true;
                    node.warn("Thick client was already initialized with different arguments; reusing existing client.");
                    return null;
                }
                if (msg.indexOf("NJS-118") !== -1) {
                    return new Error("Cannot switch to thick mode after a thin connection has been created in this Node-RED process. Restart Node-RED with thick configs initialized first. (" + msg + ")");
                }
                return err;
            }
        }
        async function connect() {
            if (node.pool || node._closing || node._connectInFlight)
                return;
            node.status.emit("connecting");
            const initErr = ensureThickInit();
            if (initErr) {
                node.error("Oracle-server error initializing thick client: " + initErr.message);
                if (node.status.listenerCount("error") > 0)
                    node.status.emit("error", initErr);
                return;
            }
            const activeMode = getActiveDriverMode();
            const connectString = n.tnsname ? n.tnsname : `${node.host}:${node.port}/${node.db}`;
            const poolConfig = {
                user: node.user,
                password: node.password,
                connectString: connectString,
                poolMin: node.poolmin,
                poolMax: node.poolmax,
                poolIncrement: node.poolincrement,
                poolTimeout: node.pooltimeout,
                queueTimeout: node.queuetimeout,
                stmtCacheSize: node.stmtcachesize
            };
            // Thin mode reads wallet options directly on createPool; thick mode uses
            // configDir passed to initOracleClient() + sqlnet.ora.
            if (activeMode === "thin") {
                if (node.configdir)
                    poolConfig.configDir = node.configdir;
                if (node.walletlocation)
                    poolConfig.walletLocation = node.walletlocation;
                if (node.walletpassword)
                    poolConfig.walletPassword = node.walletpassword;
            }
            const createPromise = oracledb.createPool(poolConfig);
            node._connectInFlight = createPromise;
            try {
                const createdPool = await createPromise;
                if (node._closing) {
                    try {
                        await createdPool.close(0);
                    }
                    catch { /* ignore */ }
                    return;
                }
                node.pool = createdPool;
                node._reconnectAttempt = 0;
                node.peakConnectionsInUse = 0;
                node.peakQueueLength = 0;
                node.peakSince = new Date().toISOString();
                node.status.emit("connected");
                node.log(`Oracle pool created (${getActiveDriverMode()} mode) for ${connectString} [poolMin=${node.poolmin}, poolMax=${node.poolmax}]`);
            }
            catch (err) {
                if (!node._closing) {
                    const errMsg = err && err.message ? err.message : String(err);
                    if (node.status.listenerCount("error") > 0)
                        node.status.emit("error", err);
                    node.error("Oracle-server pool creation failed: " + errMsg);
                    if (!/ORA-01017|ORA-28000/.test(errMsg)) {
                        scheduleReconnect();
                    }
                }
            }
            finally {
                if (node._connectInFlight === createPromise) {
                    node._connectInFlight = null;
                }
            }
        }
        connect();
        function armTxTimer(txEntry, requestingNode) {
            if (txEntry.timer)
                clearTimeout(txEntry.timer);
            const txId = txEntry.txId;
            const timeoutMs = txEntry.timeoutMs;
            txEntry.timer = setTimeout(async () => {
                if (!node.transactions.has(txId))
                    return;
                node.transactions.delete(txId);
                try {
                    await txEntry.connection.rollback();
                }
                catch { /* ignore */ }
                try {
                    await txEntry.connection.close();
                }
                catch { /* ignore */ }
                if (requestingNode && typeof requestingNode.warn === "function") {
                    requestingNode.warn(`Oracle transaction ${txId} timed out after ${Math.round(timeoutMs / 1000)}s and was rolled back.`);
                }
            }, timeoutMs);
            if (typeof txEntry.timer.unref === "function")
                txEntry.timer.unref();
        }
        async function destroyTx(txId, doRollback) {
            const txEntry = node.transactions.get(txId);
            if (!txEntry)
                return;
            node.transactions.delete(txId);
            if (txEntry.timer) {
                clearTimeout(txEntry.timer);
                txEntry.timer = null;
            }
            if (doRollback) {
                try {
                    await txEntry.connection.rollback();
                }
                catch { /* ignore */ }
            }
            try {
                await txEntry.connection.close();
            }
            catch { /* ignore */ }
        }
        node.on("close", async (done) => {
            node._closing = true;
            if (node._reconnectTimer) {
                clearTimeout(node._reconnectTimer);
                node._reconnectTimer = null;
            }
            const openTxIds = Array.from(node.transactions.keys());
            if (openTxIds.length > 0) {
                let closeTimeout;
                await Promise.race([
                    Promise.allSettled(openTxIds.map(txId => destroyTx(txId, true))),
                    new Promise(resolve => {
                        closeTimeout = setTimeout(resolve, 5000);
                        if (typeof closeTimeout.unref === "function")
                            closeTimeout.unref();
                    })
                ]);
                if (closeTimeout)
                    clearTimeout(closeTimeout);
            }
            if (node._connectInFlight) {
                try {
                    await node._connectInFlight;
                }
                catch { /* ignore */ }
            }
            if (node.pool) {
                try {
                    const p = node.pool;
                    node.pool = null;
                    await p.close(10);
                    node.status.emit("closed");
                    node.log("Oracle connection pool closed.");
                }
                catch (err) {
                    node.error("Error closing Oracle connection pool: " + err.message);
                }
            }
            done();
        });
        // Retry only transient getConnection() failures. Exponential backoff capped at 10s.
        async function withRetry(op, label, requestingNode) {
            let lastErr;
            for (let attempt = 0; attempt <= node.maxretries; attempt++) {
                try {
                    return await op();
                }
                catch (err) {
                    lastErr = err;
                    if (!isTransientError(err) || attempt === node.maxretries)
                        throw err;
                    const delay = Math.min(node.retrydelay * Math.pow(2, attempt), 10000);
                    requestingNode.warn(`${label} transient error (${formatShortError(err.message)}); retry ${attempt + 1}/${node.maxretries} in ${delay}ms`);
                    await sleep(delay);
                }
            }
            throw lastErr;
        }
        function scheduleStatusReset(rn, delayMs) {
            if (rn._oracleStatusTimer)
                clearTimeout(rn._oracleStatusTimer);
            rn._oracleStatusTimer = setTimeout(() => {
                rn._oracleStatusTimer = null;
                if (node.pool)
                    rn.status({ fill: "green", shape: "dot", text: "connected" });
            }, delayMs);
            if (typeof rn._oracleStatusTimer.unref === "function")
                rn._oracleStatusTimer.unref();
        }
        node.query = async function (msg, requestingNode, query, bindVars, resultAction, resultSetLimit, useMany, txAction, sendFn, doneFn) {
            const doSend = sendFn || function (out) { requestingNode.send(out); };
            const doDone = doneFn || function () { };
            function sendSuccess(msgToSend) {
                if (requestingNode.splitoutputs) {
                    doSend([msgToSend, null]);
                }
                else {
                    doSend(msgToSend);
                }
            }
            function sendError(errMsg, msgToSend) {
                let shortError = formatShortError(errMsg);
                if (/NJS-040/.test(shortError) && node.pool) {
                    try {
                        const s = typeof node.pool.getStatistics === "function" ? node.pool.getStatistics() : null;
                        const qLen = s ? s.currentQueueLength : "?";
                        shortError = `${shortError} (pool exhausted: ${node.pool.connectionsInUse}/${node.pool.connectionsOpen} in use, ${qLen} queued, waited ${node.queuetimeout}ms)`;
                    }
                    catch { /* ignore */ }
                }
                requestingNode.error(`Oracle query error: ${shortError}`, msgToSend);
                requestingNode.status({ fill: "red", shape: "dot", text: shortError });
                scheduleStatusReset(requestingNode, 5000);
                if (requestingNode.splitoutputs && msgToSend) {
                    const errCopy = RED.util.cloneMessage(msgToSend);
                    errCopy.error = shortError;
                    doSend([null, errCopy]);
                }
            }
            if (!node.pool) {
                sendError("Connection pool is not available.", msg);
                doDone();
                return;
            }
            const txModeRaw = txAction || msg.txAction || msg.transaction || "auto";
            if (typeof txModeRaw !== "string" || !VALID_TX_MODES.has(txModeRaw.toLowerCase())) {
                sendError(`Invalid transaction action '${String(txModeRaw)}'. Expected one of: auto, begin, continue, commit, rollback.`, msg);
                doDone();
                return;
            }
            const txMode = txModeRaw.toLowerCase();
            const isTx = txMode === "begin" || txMode === "continue" || txMode === "commit" || txMode === "rollback";
            let connection = null;
            let txEntry = null;
            let shouldCloseConnection = !isTx || txMode === "commit" || txMode === "rollback";
            let acquiredForBegin = false;
            const t0 = Date.now();
            let waitingTimer = null;
            try {
                if (txMode === "continue" || txMode === "commit" || txMode === "rollback") {
                    const txMeta = msg._oracleTx;
                    if (!txMeta || !txMeta.txId) {
                        throw new Error(`Transaction error: '${txMode}' requested but no active transaction found on msg._oracleTx.`);
                    }
                    if (txMeta.serverId && node.id && txMeta.serverId !== node.id) {
                        throw new Error(`Transaction error: '${txMeta.txId}' belongs to a different oracle-server node (${txMeta.serverId}).`);
                    }
                    const foundTx = node.transactions.get(txMeta.txId);
                    if (!foundTx) {
                        delete msg._oracleTx;
                        throw new Error(`Transaction error: '${txMeta.txId}' expired or is no longer active.`);
                    }
                    if (foundTx.busy) {
                        throw new Error(`Transaction error: '${txMeta.txId}' is currently executing another statement.`);
                    }
                    txEntry = foundTx;
                    txEntry.busy = true;
                    if (txEntry.timer) {
                        clearTimeout(txEntry.timer);
                        txEntry.timer = null;
                    }
                    connection = txEntry.connection;
                }
                else if (txMode === "begin") {
                    if (msg._oracleTx && msg._oracleTx.txId && node.transactions.has(msg._oracleTx.txId)) {
                        throw new Error(`Transaction error: nested 'begin' refused while transaction '${msg._oracleTx.txId}' is already active.`);
                    }
                }
                else if (txMode === "auto" && msg._oracleTx && msg._oracleTx.txId && node.transactions.has(msg._oracleTx.txId)) {
                    requestingNode.warn(`Message carries active transaction '${msg._oracleTx.txId}', but node is in 'auto' mode; executing on a separate auto-commit connection.`);
                }
                if (!connection) {
                    waitingTimer = setTimeout(() => {
                        if (node.pool) {
                            requestingNode.status({ fill: "yellow", shape: "ring", text: `waiting for pool slot... (${node.pool.connectionsInUse}/${node.pool.connectionsOpen})` });
                        }
                    }, 150);
                    if (typeof waitingTimer.unref === "function")
                        waitingTimer.unref();
                    connection = await withRetry(() => {
                        if (!node.pool)
                            throw new Error("Connection pool is not available.");
                        return node.pool.getConnection();
                    }, "getConnection", requestingNode);
                    clearTimeout(waitingTimer);
                    waitingTimer = null;
                    samplePeaks();
                    if (txMode === "begin")
                        acquiredForBegin = true;
                }
                // Dynamic session tracing (SYS_CONTEXT USERENV attributes).
                // Deliberately does not fall back to msg.user.
                const action = msg.action || msg.oracleAction || "";
                const moduleName = msg.module || msg.oracleModule || (requestingNode ? requestingNode.name : "") || "node-red";
                const clientInfo = msg.clientInfo || msg.oracleClientInfo || "";
                const clientId = msg.clientId || msg.oracleClientId || "";
                applyTracingAttributes(connection, String(action), String(moduleName), String(clientInfo), String(clientId));
                // Explicit rollback
                if (txMode === "rollback") {
                    const txId = txEntry.txId;
                    await connection.rollback();
                    node.transactions.delete(txId);
                    txEntry = null;
                    delete msg._oracleTx;
                    const elapsed = Date.now() - t0;
                    requestingNode.status({ fill: "yellow", shape: "ring", text: `tx: rolled back · ${elapsed}ms` });
                    scheduleStatusReset(requestingNode, 3000);
                    msg.oracle = { durationMs: elapsed, transaction: "rollback" };
                    sendSuccess(msg);
                    return;
                }
                if (useMany && Array.isArray(query)) {
                    throw new Error("Batch mode (executeMany) cannot be combined with an array of queries.");
                }
                const trimmedQuery = typeof query === "string" ? query.trim() : "";
                const finalQuery = trimmedQuery ? prepareStatement(trimmedQuery) : "";
                let result = null;
                let arrayResults = null;
                let totalRowsAffected = 0;
                let arrayTruncated = false;
                const warnings = [];
                function formatRowVectors(row) {
                    if (!row || typeof row !== "object" || !msg.vectorAsArray)
                        return row;
                    const copy = { ...row };
                    for (const k in copy) {
                        if (copy[k] instanceof Float32Array || copy[k] instanceof Float64Array) {
                            copy[k] = Array.from(copy[k]);
                        }
                    }
                    return copy;
                }
                if (Array.isArray(query)) {
                    const normalizedItems = [];
                    for (let i = 0; i < query.length; i++) {
                        const item = query[i];
                        if (typeof item === "string" && item.trim().length > 0) {
                            normalizedItems.push({ sql: item, hasExplicitBinds: false });
                        }
                        else if (item && typeof item === "object" && typeof item.sql === "string" && item.sql.trim().length > 0) {
                            const hasBinds = Object.prototype.hasOwnProperty.call(item, "binds");
                            normalizedItems.push({ sql: item.sql, binds: hasBinds ? transformBindVars(item.binds) : undefined, hasExplicitBinds: hasBinds });
                        }
                    }
                    // Reject ambiguous positional bind arrays shared across multiple statements.
                    if (Array.isArray(bindVars) && bindVars.length > 0) {
                        const positionalTargetCount = normalizedItems.filter(it => !it.hasExplicitBinds && extractBindNames(it.sql).size > 0).length;
                        if (positionalTargetCount > 1) {
                            throw new Error("Ambiguous positional binds across multiple array statements. Use named binds or [{ sql, binds }] entries.");
                        }
                    }
                    arrayResults = [];
                    for (let i = 0; i < normalizedItems.length; i++) {
                        const item = normalizedItems[i];
                        const singleQ = prepareStatement(item.sql);
                        let stmtBinds;
                        if (item.hasExplicitBinds) {
                            stmtBinds = item.binds;
                        }
                        else if (Array.isArray(bindVars)) {
                            stmtBinds = extractBindNames(item.sql).size > 0 ? bindVars : [];
                        }
                        else if (bindVars && typeof bindVars === "object") {
                            stmtBinds = filterBindsForStatement(bindVars, item.sql);
                        }
                        else {
                            stmtBinds = [];
                        }
                        const options = {
                            autoCommit: false,
                            outFormat: oracledb.OBJECT,
                            maxRows: resultSetLimit + 1
                        };
                        let singleRes;
                        try {
                            singleRes = await connection.execute(singleQ, stmtBinds || [], options);
                        }
                        catch (stmtErr) {
                            if (txMode === "auto") {
                                try {
                                    await connection.rollback();
                                }
                                catch { /* ignore */ }
                            }
                            throw new Error(`[statement ${i}] ${stmtErr && stmtErr.message ? stmtErr.message : String(stmtErr)}`, { cause: stmtErr });
                        }
                        if (singleRes && singleRes.warning) {
                            const wMsg = singleRes.warning.message || String(singleRes.warning);
                            warnings.push(`[statement ${i}] ${wMsg}`);
                            requestingNode.warn(`Oracle warning [statement ${i}]: ${wMsg}`);
                        }
                        let stmtRows = singleRes.rows;
                        if (Array.isArray(stmtRows) && stmtRows.length > resultSetLimit) {
                            arrayTruncated = true;
                            stmtRows = stmtRows.slice(0, resultSetLimit);
                        }
                        if (resultAction === "single-meta") {
                            arrayResults.push({
                                rowsAffected: singleRes.rowsAffected,
                                metaData: singleRes.metaData,
                                outBinds: singleRes.outBinds,
                                rows: Array.isArray(stmtRows) ? stmtRows.map(formatRowVectors) : stmtRows
                            });
                        }
                        else {
                            arrayResults.push(Array.isArray(stmtRows) ? stmtRows.map(formatRowVectors) : (singleRes.rowsAffected !== undefined ? { rowsAffected: singleRes.rowsAffected } : stmtRows));
                        }
                        if (typeof singleRes.rowsAffected === "number")
                            totalRowsAffected += singleRes.rowsAffected;
                    }
                    if (txMode === "auto" && normalizedItems.length > 0) {
                        await connection.commit();
                    }
                }
                else if (finalQuery.length > 0) {
                    const isSingleTruncatable = !useMany && (resultAction === "single" || resultAction === "single-meta");
                    const options = {
                        autoCommit: txMode === "auto",
                        outFormat: oracledb.OBJECT,
                        maxRows: isSingleTruncatable ? resultSetLimit + 1 : resultSetLimit
                    };
                    if (!useMany)
                        options.resultSet = resultAction === "multi";
                    result = useMany
                        ? await connection.executeMany(finalQuery, bindVars, options)
                        : await connection.execute(finalQuery, bindVars || [], options);
                    if (result && result.warning) {
                        const wMsg = result.warning.message || String(result.warning);
                        warnings.push(wMsg);
                        requestingNode.warn(`Oracle warning: ${wMsg}`);
                    }
                }
                let singleTruncated = false;
                if (result && Array.isArray(result.rows) && !useMany && (resultAction === "single" || resultAction === "single-meta")) {
                    if (result.rows.length > resultSetLimit) {
                        singleTruncated = true;
                        result.rows = result.rows.slice(0, resultSetLimit);
                    }
                }
                if (txMode === "commit") {
                    await connection.commit();
                    node.transactions.delete(txEntry.txId);
                    txEntry = null;
                    delete msg._oracleTx;
                }
                else if (txMode === "begin") {
                    const txId = "tx_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
                    const requestedTimeout = parseInt(msg.txTimeout, 10);
                    const timeoutMs = (!isNaN(requestedTimeout) && requestedTimeout > 0) ? requestedTimeout : node.txtimeout;
                    const startedAt = Date.now();
                    const newEntry = {
                        txId,
                        connection,
                        timer: null,
                        busy: true,
                        startedAt,
                        timeoutMs,
                        serverId: node.id
                    };
                    node.transactions.set(txId, newEntry);
                    txEntry = newEntry;
                    acquiredForBegin = false;
                    msg._oracleTx = { txId, serverId: node.id, startedAt };
                }
                else if (txMode === "continue") {
                    msg._oracleTx = { txId: txEntry.txId, serverId: node.id, startedAt: txEntry.startedAt };
                }
                function releaseTxEntry() {
                    if ((txMode === "begin" || txMode === "continue") && txEntry) {
                        txEntry.busy = false;
                        armTxTimer(txEntry, requestingNode);
                    }
                }
                const elapsed = Date.now() - t0;
                const headWord = trimmedQuery.replace(/^\s+/, "").toUpperCase().split(/\s+/)[0] || "";
                const ddlVerbs = new Set(["CREATE", "DROP", "ALTER", "TRUNCATE", "GRANT", "REVOKE", "RENAME", "COMMENT"]);
                let summary;
                if (txMode === "commit") {
                    summary = `tx: committed · ${elapsed}ms`;
                }
                else if (txMode === "begin") {
                    summary = `tx: begin · ${elapsed}ms`;
                }
                else if (txMode === "continue") {
                    summary = `tx: continue · ${elapsed}ms`;
                }
                else if (arrayResults) {
                    summary = `${arrayResults.length} queries · ${elapsed}ms`;
                }
                else if (useMany) {
                    summary = `batch: ${(result && result.rowsAffected) || 0} rows · ${elapsed}ms`;
                }
                else if (result && result.rows) {
                    summary = `${result.rows.length} row${result.rows.length === 1 ? "" : "s"}${singleTruncated ? "+" : ""} · ${elapsed}ms`;
                }
                else if (ddlVerbs.has(headWord)) {
                    summary = `${headWord.toLowerCase()} ok · ${elapsed}ms`;
                }
                else if (isPLSQLBlock(trimmedQuery)) {
                    summary = `PL/SQL ok · ${elapsed}ms`;
                }
                else if (result && typeof result.rowsAffected === "number") {
                    summary = `${result.rowsAffected} affected · ${elapsed}ms`;
                }
                else {
                    summary = `done · ${elapsed}ms`;
                }
                requestingNode.status({
                    fill: warnings.length > 0 ? "yellow" : "green",
                    shape: isTx && txMode !== "commit" ? "ring" : "dot",
                    text: summary
                });
                scheduleStatusReset(requestingNode, 3000);
                // Stats sidecar
                const stats = {
                    durationMs: elapsed,
                    mode: arrayResults ? "array" : (useMany ? "batch" : (resultAction || "none")),
                    transaction: txMode,
                    statementKind: arrayResults ? "batch"
                        : ddlVerbs.has(headWord) ? "ddl"
                            : isPLSQLBlock(trimmedQuery) ? "plsql"
                                : (headWord === "SELECT" ? "query" : (headWord || "unknown").toLowerCase())
                };
                if (action)
                    stats.action = String(action);
                if (moduleName)
                    stats.module = String(moduleName);
                if (clientInfo)
                    stats.clientInfo = String(clientInfo);
                if (clientId)
                    stats.clientId = String(clientId);
                if (warnings.length > 0)
                    stats.warning = warnings.join("; ");
                if (arrayResults) {
                    stats.statementsExecuted = arrayResults.length;
                    if (totalRowsAffected > 0)
                        stats.rowsAffected = totalRowsAffected;
                    stats.truncated = arrayTruncated;
                }
                else if (result && typeof result.rowsAffected === "number") {
                    stats.rowsAffected = result.rowsAffected;
                }
                if (result && Array.isArray(result.rows)) {
                    stats.rows = result.rows.length;
                    if (!useMany && (resultAction === "single" || resultAction === "single-meta")) {
                        stats.truncated = singleTruncated;
                    }
                }
                if (arrayResults) {
                    releaseTxEntry();
                    msg.payload = arrayResults;
                    msg.oracle = stats;
                    sendSuccess(msg);
                    return;
                }
                if (useMany && result) {
                    releaseTxEntry();
                    msg.payload = {
                        rowsAffected: result.rowsAffected,
                        outBinds: result.outBinds,
                        batchErrors: result.batchErrors
                    };
                    msg.oracle = stats;
                    sendSuccess(msg);
                }
                else if (result) {
                    switch (resultAction) {
                        case "single": {
                            releaseTxEntry();
                            msg.payload = Array.isArray(result.rows) ? result.rows.map(formatRowVectors) : result.rows;
                            msg.oracle = stats;
                            sendSuccess(msg);
                            break;
                        }
                        case "single-meta": {
                            releaseTxEntry();
                            msg.payload = {
                                rowsAffected: result.rowsAffected,
                                metaData: result.metaData,
                                outBinds: result.outBinds,
                                rows: Array.isArray(result.rows) ? result.rows.map(formatRowVectors) : result.rows
                            };
                            msg.oracle = stats;
                            sendSuccess(msg);
                            break;
                        }
                        case "multi": {
                            if (result.resultSet) {
                                const resultSet = result.resultSet;
                                let rows;
                                let chunkIdx = 0;
                                let totalRows = 0;
                                const txChunks = [];
                                try {
                                    do {
                                        rows = await resultSet.getRows(resultSetLimit);
                                        if (rows.length > 0) {
                                            totalRows += rows.length;
                                            const newMsg = RED.util.cloneMessage(msg);
                                            newMsg.payload = rows.map(formatRowVectors);
                                            newMsg.oracle = { ...stats, rows: rows.length, chunkIndex: chunkIdx++, totalRowsSoFar: totalRows };
                                            if (isTx) {
                                                txChunks.push(newMsg);
                                            }
                                            else {
                                                sendSuccess(newMsg);
                                            }
                                        }
                                    } while (rows.length > 0);
                                }
                                finally {
                                    try {
                                        await resultSet.close();
                                    }
                                    catch { /* ignore */ }
                                }
                                releaseTxEntry();
                                requestingNode.status({ fill: warnings.length > 0 ? "yellow" : "green", shape: isTx && txMode !== "commit" ? "ring" : "dot", text: `${totalRows} rows · ${Date.now() - t0}ms` });
                                scheduleStatusReset(requestingNode, 3000);
                                if (isTx) {
                                    if (txChunks.length > 0) {
                                        for (const chunkMsg of txChunks) {
                                            sendSuccess(chunkMsg);
                                        }
                                    }
                                    else {
                                        // Never drop msg._oracleTx on an empty SELECT inside a transaction.
                                        msg.payload = [];
                                        msg.oracle = { ...stats, rows: 0, totalRowsSoFar: 0 };
                                        sendSuccess(msg);
                                    }
                                }
                            }
                            else if (isTx) {
                                releaseTxEntry();
                                // DML / PL/SQL has no resultSet; still pass msg._oracleTx downstream.
                                msg.payload = {
                                    rowsAffected: result.rowsAffected,
                                    metaData: result.metaData,
                                    outBinds: result.outBinds
                                };
                                msg.oracle = stats;
                                sendSuccess(msg);
                            }
                            break;
                        }
                        case "none":
                        default:
                            releaseTxEntry();
                            msg.oracle = stats;
                            if (isTx) {
                                sendSuccess(msg);
                            }
                            break;
                    }
                }
                else {
                    releaseTxEntry();
                    msg.oracle = stats;
                    sendSuccess(msg);
                }
            }
            catch (err) {
                if (waitingTimer) {
                    clearTimeout(waitingTimer);
                    waitingTimer = null;
                }
                if (txEntry) {
                    const txId = txEntry.txId;
                    txEntry.busy = false;
                    await destroyTx(txId, true);
                    txEntry = null;
                    delete msg._oracleTx;
                    shouldCloseConnection = false;
                }
                else if (acquiredForBegin && connection) {
                    try {
                        await connection.rollback();
                    }
                    catch { /* ignore */ }
                    try {
                        await connection.close();
                    }
                    catch { /* ignore */ }
                    delete msg._oracleTx;
                    shouldCloseConnection = false;
                }
                sendError(err && err.message ? err.message : String(err), msg);
            }
            finally {
                if (connection && shouldCloseConnection) {
                    try {
                        await connection.close();
                    }
                    catch (err) {
                        requestingNode.error("Error releasing connection: " + err.message);
                    }
                }
                doDone();
            }
        };
    }
    RED.httpAdmin.get("/oracle-server/env", RED.auth.needsPermission("flows.write"), function (_req, res) {
        res.json({ TNS_ADMIN: process.env.TNS_ADMIN || "" });
    });
    RED.httpAdmin.get("/oracle-server/:id/stats", RED.auth.needsPermission("flows.write"), function (req, res) {
        const node = RED.nodes.getNode(req.params.id);
        if (!node || !node.pool)
            return res.json({ ok: false, error: "pool_not_available" });
        try {
            const s = typeof node.pool.getStatistics === "function" ? node.pool.getStatistics() : null;
            const summary = {
                connectionsOpen: node.pool.connectionsOpen,
                connectionsInUse: node.pool.connectionsInUse,
                poolMin: node.pool.poolMin,
                poolMax: node.pool.poolMax,
                queueLength: s ? s.currentQueueLength : null,
                queueMax: s ? s.queueMax : null,
                peakConnectionsInUse: node.peakConnectionsInUse || 0,
                peakQueueLength: node.peakQueueLength || 0,
                peakSince: node.peakSince,
                activeTransactions: node.transactions ? node.transactions.size : 0,
                gatheredAt: new Date().toISOString()
            };
            res.json({ ok: true, mode: getActiveDriverMode(), summary, raw: s });
        }
        catch (err) {
            res.json({ ok: false, error: err.message });
        }
    });
    RED.httpAdmin.post("/oracle-server/test", RED.auth.needsPermission("flows.write"), async function (req, res) {
        const body = req.body || {};
        let user = body.user;
        let password = body.password;
        let walletPassword = body.walletpassword;
        if (body.nodeId) {
            const cred = RED.nodes.getCredentials(body.nodeId) || {};
            if (!user)
                user = cred.user;
            if (!password || password === "__PWRD__")
                password = cred.password;
            if (!walletPassword || walletPassword === "__PWRD__")
                walletPassword = cred.walletpassword;
        }
        const useThick = body.usethickmode === true || body.usethickmode === "true";
        let warning = "";
        if (useThick && !thickInitState.initialized) {
            return res.json({
                ok: false,
                error: "Thick mode is process-wide and cannot be reverted without restarting Node-RED. Deploy this config node first (restarting Node-RED if a thin connection was already opened) to initialize thick mode."
            });
        }
        if (!useThick && oracledb.thin === false) {
            warning = "Node-RED process is already initialized in thick mode; this test ran in thick mode.";
        }
        const activeMode = getActiveDriverMode();
        const connectString = body.tnsname || `${body.host || "localhost"}:${body.port || 1521}/${body.db || "orcl"}`;
        const cfg = { connectString, user, password };
        if (activeMode === "thin") {
            if (body.configdir)
                cfg.configDir = body.configdir;
            if (body.walletlocation)
                cfg.walletLocation = body.walletlocation;
            if (walletPassword)
                cfg.walletPassword = walletPassword;
        }
        let conn;
        const t0 = Date.now();
        let tConnect = 0;
        try {
            conn = await oracledb.getConnection(cfg);
            tConnect = Date.now() - t0;
            const r = await conn.execute("SELECT USER AS CURR_USER, " +
                " SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS CURR_SCHEMA, " +
                " SYS_CONTEXT('USERENV','SERVICE_NAME') AS SERVICE, " +
                " SYS_CONTEXT('USERENV','DB_NAME') AS DB_NAME, " +
                " SYS_CONTEXT('USERENV','SERVER_HOST') AS SERVER_HOST " +
                "FROM DUAL", [], { outFormat: oracledb.OUT_FORMAT_OBJECT });
            let schemas = [];
            let schemaTotal = 0;
            try {
                const s = await conn.execute("SELECT username FROM all_users ORDER BY username", [], { outFormat: oracledb.OUT_FORMAT_ARRAY, maxRows: 200 });
                schemas = s.rows.map(row => row[0]);
                schemaTotal = schemas.length;
            }
            catch { /* ignore */ }
            const tTotal = Date.now() - t0;
            const payload = { ok: true, mode: getActiveDriverMode(), info: r.rows[0], connectString, schemas, schemaTotal, timing: { connectMs: tConnect, totalMs: tTotal } };
            if (warning)
                payload.warning = warning;
            res.json(payload);
        }
        catch (err) {
            const tFail = Date.now() - t0;
            res.json({ ok: false, error: formatShortError(err.message), connectString, timing: { totalMs: tFail } });
        }
        finally {
            if (conn) {
                try {
                    await conn.close();
                }
                catch { /* ignore */ }
            }
        }
    });
    RED.httpAdmin.get("/oracle-server/tnsnames", RED.auth.needsPermission("flows.write"), function (req, res) {
        const path = require("path");
        const fs = require("fs");
        const candidates = [];
        if (typeof req.query.dir === "string" && req.query.dir.trim())
            candidates.push(req.query.dir.trim());
        if (typeof req.query.walletLocation === "string" && req.query.walletLocation.trim())
            candidates.push(req.query.walletLocation.trim());
        if (process.env.TNS_ADMIN)
            candidates.push(process.env.TNS_ADMIN);
        const seen = new Set();
        const ordered = candidates.filter(c => { const r = path.resolve(c); if (seen.has(r))
            return false; seen.add(r); return true; });
        function tryNext(i, tried) {
            if (i >= ordered.length) {
                return res.json({ error: "not_found", tried });
            }
            const dir = ordered[i];
            const tnsPath = path.resolve(dir, "tnsnames.ora");
            tried.push(tnsPath);
            fs.readFile(tnsPath, "utf8", (err, data) => {
                if (err)
                    return tryNext(i + 1, tried);
                const aliases = [];
                const re = /^([A-Za-z0-9_$#.]+)\s*=/gm;
                let m;
                while ((m = re.exec(data)) !== null)
                    aliases.push(m[1]);
                res.json({ aliases: [...new Set(aliases)].sort(), source: tnsPath });
            });
        }
        if (!ordered.length)
            return res.json({ error: "no_path", tried: [] });
        tryNext(0, []);
    });
    RED.httpAdmin.get("/oracle-server/:id/tables", RED.auth.needsPermission("flows.write"), async function (req, res) {
        const node = RED.nodes.getNode(req.params.id);
        if (!node || !node.pool)
            return res.json({ ok: false, error: "pool_not_available" });
        let conn;
        try {
            conn = await node.pool.getConnection();
            applyTracingAttributes(conn, "tables", "node-red-schema-explorer", "", "");
            const ctxRes = await conn.execute("SELECT SYS_CONTEXT('USERENV', 'DB_NAME') AS DB_NAME, SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS CURRENT_SCHEMA FROM DUAL", [], { outFormat: oracledb.OBJECT });
            const dbName = ctxRes.rows && ctxRes.rows[0] ? ctxRes.rows[0].DB_NAME : "";
            const currentSchema = ctxRes.rows && ctxRes.rows[0] ? ctxRes.rows[0].CURRENT_SCHEMA : "";
            const schemasRes = await conn.execute(`
        SELECT username AS owner
        FROM all_users
        WHERE oracle_maintained = 'N'
        ORDER BY username
      `, [], { outFormat: oracledb.OBJECT });
            const schemas = (schemasRes.rows || []).map((r) => r.OWNER);
            if (currentSchema && !schemas.includes(currentSchema)) {
                schemas.unshift(currentSchema);
            }
            const reqQuery = req.query || {};
            const targetSchema = reqQuery.schema ? String(reqQuery.schema).toUpperCase() : (currentSchema || (schemas.length ? schemas[0] : ""));
            let query;
            const binds = {};
            if (targetSchema) {
                query = `
          SELECT owner, table_name, 'TABLE' AS object_type
          FROM all_tables
          WHERE owner = :schema
          UNION ALL
          SELECT owner, view_name AS table_name, 'VIEW' AS object_type
          FROM all_views
          WHERE owner = :schema
          ORDER BY object_type, table_name
        `;
                binds.schema = targetSchema;
            }
            else {
                query = `
          SELECT owner, table_name, 'TABLE' AS object_type
          FROM all_tables
          WHERE owner IN (SELECT username FROM all_users WHERE oracle_maintained = 'N')
          UNION ALL
          SELECT owner, view_name AS table_name, 'VIEW' AS object_type
          FROM all_views
          WHERE owner IN (SELECT username FROM all_users WHERE oracle_maintained = 'N')
          ORDER BY owner, object_type, table_name
          FETCH FIRST 200 ROWS ONLY
        `;
            }
            const result = await conn.execute(query, binds, { outFormat: oracledb.OBJECT });
            res.json({
                ok: true,
                dbName,
                currentSchema,
                schemas,
                tables: result.rows
            });
        }
        catch (err) {
            res.json({ ok: false, error: formatShortError(err.message) });
        }
        finally {
            if (conn) {
                try {
                    await conn.close();
                }
                catch { /* ignore */ }
            }
        }
    });
    RED.httpAdmin.get("/oracle-server/:id/columns", RED.auth.needsPermission("flows.write"), async function (req, res) {
        const node = RED.nodes.getNode(req.params.id);
        if (!node || !node.pool)
            return res.json({ ok: false, error: "pool_not_available" });
        const reqQuery = req.query || {};
        const tableName = String(reqQuery.table || "").toUpperCase();
        const owner = reqQuery.owner ? String(reqQuery.owner).toUpperCase() : "";
        if (!tableName)
            return res.json({ ok: false, error: "table_required" });
        let conn;
        try {
            conn = await node.pool.getConnection();
            applyTracingAttributes(conn, "columns", "node-red-schema-explorer", "", "");
            let query = `
        SELECT column_name, data_type, data_length, data_precision, data_scale, nullable, identity_column, virtual_column
        FROM all_tab_cols
        WHERE table_name = :tableName
          AND hidden_column = 'NO'
          AND virtual_column = 'NO'
      `;
            const binds = { tableName };
            if (owner) {
                query += " AND owner = :owner";
                binds.owner = owner;
            }
            query += " ORDER BY column_id";
            const result = await conn.execute(query, binds, { outFormat: oracledb.OBJECT });
            res.json({ ok: true, columns: result.rows });
        }
        catch (err) {
            res.json({ ok: false, error: formatShortError(err.message) });
        }
        finally {
            if (conn) {
                try {
                    await conn.close();
                }
                catch { /* ignore */ }
            }
        }
    });
    RED.nodes.registerType("oracledb", OracleDb);
    RED.nodes.registerType("oracle-server", OracleServer, {
        credentials: {
            user: { type: "text" },
            password: { type: "password" },
            walletpassword: { type: "password" }
        }
    });
};
//# sourceMappingURL=oracledb.js.map