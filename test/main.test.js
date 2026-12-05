import {
  describe,
  it,
  beforeAll,
  afterAll,
  afterEach,
  expect,
  vi,
} from "vitest";
import http from "http";
import url from "url";
import path from "path";
import fs from "fs";
import os from "os";
import net from "net";
import { spawnSync } from "child_process";
import axios from "axios";
import axiosRetry from "axios-retry";
import sqlite3 from "sqlite3";
import { createRequire } from "module";

import { main } from "../lib/main.js";
import { DynamicProxy } from "../lib/proxy.js";
import { mapFor } from "../lib/mapper.js";
import { renderPage } from "../lib/pages.js";

let pgNativeAvailable = true;
try {
  createRequire(import.meta.url)("pg-native");
} catch {
  pgNativeAvailable = false;
}

// Needed because we can’t figure out how to wait on the proxy server to get
// setup (server.listening stays false forever). This greatly reduces transient
// connection refused errors as a result.
axiosRetry(axios, { retries: 3 });

const TEST_PORT = 9000;

// Loosely based on https://stackoverflow.com/questions/16333790/node-js-quick-file-server-static-files-over-http
const testServer = http.createServer(function (req, res) {
  console.log(`${req.method} ${req.url}`);

  // parse URL
  const parsedUrl = url.parse(req.url);
  // extract URL path
  let pathname = `.${parsedUrl.pathname}`;
  // based on the URL path, extract the file extension. e.g. .js, .doc, ...
  const ext = path.parse(pathname).ext;
  // maps file extension to MIME type
  const map = {
    ".ico": "image/x-icon",
    ".html": "text/html",
    ".js": "text/javascript",
    ".json": "application/json",
    ".css": "text/css",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".doc": "application/msword",
  };

  fs.exists(pathname, function (exist) {
    if (!exist) {
      // if the file is not found, return 404
      res.statusCode = 404;
      res.end(`File ${pathname} not found!`);
      return;
    }

    // if is a directory, search for index file matching the extension
    if (fs.statSync(pathname).isDirectory()) {
      pathname += "/index" + ext;
    }

    // read file from file system
    fs.readFile(pathname, function (err, data) {
      if (err) {
        res.statusCode = 500;
        res.end(`Error getting the file: ${err}.`);
      } else {
        // if the file is found, set Content-type and send data
        res.setHeader("Content-type", map[ext] || "text/plain");
        res.end(data);
      }
    });
  });
});

const waitForServer = async function (server, listening) {
  for (;;) {
    if (server.listening === listening) {
      return;
    }
    // prevents app from hanging
    await null;
  }
};

const useTestServer = function () {
  beforeAll(async () => {
    testServer.listen(TEST_PORT);
    await waitForServer(testServer, true);
  });

  afterAll(async () => {
    testServer.close();
    await waitForServer(testServer, false);
  });
};

const verifyProxyOnPort = async function (port, headers, path = "/README.md") {
  const res = await axios.get(`http://localhost:${port}${path}`, { headers });
  const { data } = res;
  expect(data).toContain("# A dynamic configurable reverse proxy");
};

// --------------------------------------------------------------
// TESTS
// --------------------------------------------------------------

describe("test server", () => {
  useTestServer();

  it("should serve direct requests as files", async () => {
    await verifyProxyOnPort(TEST_PORT, {});
  });
});

describe("DynamicProxy", () => {
  useTestServer();

  describe("x-interactive-tool-* headers", () => {
    it("should respect host and port", async () => {
      const proxy = new DynamicProxy({ port: 5098, verbose: true });
      proxy.listen();

      const headers = {
        "x-interactive-tool-host": "localhost",
        "x-interactive-tool-port": TEST_PORT,
      };
      await verifyProxyOnPort(5098, headers);

      proxy.close();
    });
  });

  describe("without x-interactive-tool-* headers", () => {
    it("should describe the request as unavailable", async () => {
      const proxy = new DynamicProxy({ port: 5096 });
      proxy.listen();
      try {
        const res = await axios.get("http://localhost:5096/README.md", {
          timeout: 2000,
          validateStatus: () => true,
        });
        expect(res.status).toBe(404);
        expect(res.headers["x-gxit-proxy-state"]).toBe("unavailable");
      } finally {
        proxy.close();
      }
    });
  });

  describe("x-interactive-tool-target headers", () => {
    it("should respect host and port in one header", async () => {
      const proxy = new DynamicProxy({ port: 5097, verbose: true });
      proxy.listen();

      const headers = {
        "x-interactive-tool-host": "localhost:" + TEST_PORT,
      };
      await verifyProxyOnPort(5097, headers);

      proxy.close();
    });
  });

  describe("map based forwarding using subdomain", () => {
    it("should respect session map", async () => {
      const sessionMap = {
        coolkey: {
          token: "cooltoken",
          target: {
            host: "localhost",
            port: TEST_PORT,
          },
        },
      };
      const proxy = new DynamicProxy({
        port: 5099,
        verbose: true,
        sessionMap,
      });
      proxy.listen();

      const headers = {
        host: "coolkey-cooltoken.usegalaxy.org",
      };
      await verifyProxyOnPort(5099, headers);

      proxy.close();
    });
  });

  describe("map based path forwarding to full path", () => {
    it("should respect session map with requires_path_in_url=true and leave path unmodified", async () => {
      const sessionMap = {
        coolkey: {
          token: "cooltoken",
          target: {
            host: "localhost",
            port: TEST_PORT,
          },
          requires_path_in_url: true,
        },
      };
      const proxy = new DynamicProxy({
        port: 5100,
        verbose: true,
        sessionMap,
        proxyPathPrefix: "/test_data/interactivetool/ep",
      });
      proxy.listen();

      const headers = {
        host: "usegalaxy.org",
      };
      const path =
        "/test_data/interactivetool/ep/coolkey/cooltoken/extradir/README.md";
      await verifyProxyOnPort(5100, headers, path);

      proxy.close();
    });
  });

  describe("map based path forwarding to top-level path (default)", () => {
    it("should respect session map without requires_path_in_url and strip entry point path from url", async () => {
      const sessionMap = {
        coolkey: {
          token: "cooltoken",
          target: {
            host: "localhost",
            port: TEST_PORT,
          },
        },
      };
      const proxy = new DynamicProxy({
        port: 5101,
        verbose: true,
        sessionMap,
        proxyPathPrefix: "/interactivetool/ep",
      });
      proxy.listen();

      const headers = {
        host: "usegalaxy.org",
      };
      // "/interactivetool/ep/coolkey/cooltoken" will be stripped from the path and
      // "/test_data/extradir/README.md" will be read and validated
      const path =
        "/interactivetool/ep/coolkey/cooltoken/test_data/extradir/README.md";
      await verifyProxyOnPort(5101, headers, path);

      proxy.close();
    });
  });

  describe("map based path forwarding to top-level path (requires_path_in_url=false)", () => {
    it("should respect session map with requires_path_in_url=false and strip entry point path from url", async () => {
      const sessionMap = {
        coolkey: {
          token: "cooltoken",
          target: {
            host: "localhost",
            port: TEST_PORT,
          },
          requires_path_in_url: false,
        },
      };
      const proxy = new DynamicProxy({
        port: 5102,
        verbose: true,
        sessionMap,
        proxyPathPrefix: "/interactivetool/ep",
      });
      proxy.listen();

      const headers = {
        host: "usegalaxy.org",
      };
      // "/interactivetool/ep/coolkey/cooltoken" will be stripped from the path and
      // "/test_data/extradir/README.md" will be read and validated
      const path =
        "/interactivetool/ep/coolkey/cooltoken/test_data/extradir/README.md";
      await verifyProxyOnPort(5102, headers, path);

      proxy.close();
    });
  });

  describe("map based path forwarding to top-level path with entry point path in header", () => {
    it(
      'should respect session map with requires_path_in_header_named="X-My-Header", strip entry point path from ' +
        'url and instead provide it in header "X-My-Header"',
      async () => {
        const sessionMap = {
          coolkey: {
            token: "cooltoken",
            target: {
              host: "localhost",
              port: TEST_PORT,
            },
            requires_path_in_header_named: "X-My-Header",
          },
        };
        const proxy = new DynamicProxy({
          port: 5103,
          verbose: true,
          sessionMap,
          proxyPathPrefix: "/interactivetool/ep",
        });
        proxy.listen();

        const headers = { host: "usegalaxy.org" };

        proxy.proxy.on("proxyReq", (proxyReq) => {
          expect(proxyReq.getHeader("X-My-Header")).toBe(
            "/interactivetool/ep/coolkey/cooltoken",
          );
        });

        const path =
          "/interactivetool/ep/coolkey/cooltoken/test_data/extradir/README.md";
        await verifyProxyOnPort(5103, headers, path);

        proxy.close();
      },
    );
  });

  describe("double proxying", () => {
    it("should proxy across two servers", async () => {
      const sessionMap = {
        coolkey: {
          token: "cooltoken",
          target: {
            host: "localhost",
            port: TEST_PORT,
          },
        },
      };
      const outerProxy = new DynamicProxy({
        port: 5200,
        verbose: true,
        sessionMap,
        forwardIP: "localhost",
        forwardPort: 5201,
      });
      const innerProxy = new DynamicProxy({ port: 5201, verbose: true });
      outerProxy.listen();
      innerProxy.listen();

      const headers = {
        host: "coolkey-cooltoken.usegalaxy.org",
      };
      await verifyProxyOnPort(5200, headers);

      innerProxy.close();
      outerProxy.close();
    });

    it("should describe a forwarded target that refuses connections as starting", async () => {
      const sessionMap = {
        deadkey: {
          token: "deadtoken",
          target: { host: "localhost", port: 9002 },
        },
      };
      const outerProxy = new DynamicProxy({
        port: 5202,
        sessionMap,
        forwardIP: "localhost",
        forwardPort: 5203,
      });
      const innerProxy = new DynamicProxy({ port: 5203 });
      outerProxy.listen();
      innerProxy.listen();
      try {
        const request = () =>
          axios.get("http://localhost:5202/README.md", {
            headers: { host: "deadkey-deadtoken.usegalaxy.org" },
            validateStatus: () => true,
          });
        const first = await request();
        expect(first.status).toBe(503);
        expect(first.headers["x-gxit-proxy-state"]).toBe("starting");
        // the inner proxy's answer was not the tool's, so the tool has never answered
        innerProxy.close();
        await new Promise((resolve) =>
          innerProxy.proxy_server.on("close", resolve),
        );
        const second = await request();
        expect(second.status).toBe(503);
        expect(second.headers["x-gxit-proxy-state"]).toBe("starting");
      } finally {
        innerProxy.close();
        outerProxy.close();
      }
    });
  });
});

describe("Main function", () => {
  useTestServer();

  it("should parse simple arguments and start proxy", async () => {
    const proxy = main(["nodejs", "coolproxy", "--port", "5300", "--verbose"]);

    const headers = {
      "x-interactive-tool-host": "localhost",
      "x-interactive-tool-port": TEST_PORT,
    };
    await verifyProxyOnPort(5300, headers);

    proxy.close();
  });

  it.skipIf(!pgNativeAvailable)(
    "should parse --pollingInterval in base 10",
    async () => {
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const proxy = main([
        "nodejs",
        "coolproxy",
        "--port",
        "5301",
        "--sessions",
        "postgresql://127.0.0.1:1/gxitproxy",
        "--pollingInterval",
        "1000",
      ]);
      try {
        // a new session can take a polling interval, plus a second, to reach the map
        expect(proxy.unavailableGraceMs).toBe(2000);
      } finally {
        proxy.close();
        proxy.sessionMap._stop();
        consoleError.mockRestore();
      }
    },
  );
});

describe("gx-it-proxy-create-db", () => {
  const createDb = path.join(
    path.dirname(url.fileURLToPath(import.meta.url)),
    "../lib/createdb.js",
  );

  it("creates the gxitproxy table in a sqlite file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gxitproxy-createdb-"));
    const dbPath = path.join(dir, "sessions.sqlite");
    try {
      const result = spawnSync(process.execPath, [
        createDb,
        "--sessions",
        dbPath,
      ]);
      expect(result.stderr.toString()).toBe("");
      expect(result.status).toBe(0);
      const columns = await new Promise((resolve, reject) => {
        const db = new sqlite3.Database(dbPath);
        db.all("PRAGMA table_info(gxitproxy)", (err, rows) => {
          db.close();
          err ? reject(err) : resolve(rows.map((row) => row.name));
        });
      });
      expect(columns).toEqual([
        "key",
        "key_type",
        "token",
        "host",
        "port",
        "info",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires --sessions", () => {
    const result = spawnSync(process.execPath, [createDb]);
    expect(result.status).not.toBe(0);
    expect(result.stderr.toString()).toContain("--sessions");
  });
});

describe("Mapper", () => {
  const dbPath = path.join(os.tmpdir(), `gxitproxy-test-${process.pid}.sqlite`);

  const createDb = () => {
    return new Promise((resolve, reject) => {
      const db = new sqlite3.Database(dbPath, (err) => {
        if (err) return reject(err);
        db.run(
          `CREATE TABLE IF NOT EXISTS gxitproxy
           (key text, key_type text, token text, host text, port integer, info text,
            PRIMARY KEY (key, key_type))`,
          (err) => {
            if (err) return reject(err);
            db.close((err) => {
              if (err) return reject(err);
              resolve();
            });
          },
        );
      });
    });
  };

  const insertRow = (key, host, port) => {
    return new Promise((resolve, reject) => {
      const db = new sqlite3.Database(dbPath, (err) => {
        if (err) return reject(err);
        db.run(
          "INSERT INTO gxitproxy (key, key_type, token, host, port) VALUES (?, ?, ?, ?, ?)",
          [key, "interactivetoolentrypoint", "tok123", host, port],
          (err) => {
            if (err) return reject(err);
            db.close((err) => {
              if (err) return reject(err);
              resolve();
            });
          },
        );
      });
    });
  };

  const deleteRow = (key) => {
    return new Promise((resolve, reject) => {
      const db = new sqlite3.Database(dbPath, (err) => {
        if (err) return reject(err);
        db.run("DELETE FROM gxitproxy WHERE key = ?", [key], (err) => {
          if (err) return reject(err);
          db.close((err) => {
            if (err) return reject(err);
            resolve();
          });
        });
      });
    });
  };

  const pollUntil = (predicate, timeoutMs) => {
    const interval = 500;
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        if (predicate()) return resolve();
        if (Date.now() - start > timeoutMs)
          return reject(new Error("pollUntil timed out"));
        setTimeout(check, interval);
      };
      check();
    });
  };

  afterEach(() => {
    try {
      fs.unlinkSync(dbPath);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(dbPath + "-wal");
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(dbPath + "-shm");
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(dbPath + "-journal");
    } catch {
      /* ignore */
    }
  });

  it(
    "should detect inserted rows in a sqlite file",
    { timeout: 15000 },
    async () => {
      await createDb();
      const map = mapFor(dbPath);
      expect(Object.keys(map).length).toBe(0);

      await insertRow("testkey1", "127.0.0.1", 8080);
      await pollUntil(() => "testkey1" in map, 10000);
      expect(map["testkey1"].target.host).toBe("127.0.0.1");
      expect(map["testkey1"].target.port).toBe(8080);

      map._stop();
    },
  );

  it(
    "should detect deleted rows in a sqlite file",
    { timeout: 15000 },
    async () => {
      await createDb();
      await insertRow("testkey2", "127.0.0.1", 9090);
      const map = mapFor(dbPath);

      await pollUntil(() => "testkey2" in map, 10000);
      expect(map["testkey2"].target.port).toBe(9090);

      await deleteRow("testkey2");
      await pollUntil(() => !("testkey2" in map), 10000);

      map._stop();
    },
  );

  it(
    "should keep the previous sessions when a sqlite load fails",
    { timeout: 15000 },
    async () => {
      await createDb();
      await insertRow("testkey3", "127.0.0.1", 9091);
      const map = mapFor(dbPath);
      await pollUntil(() => "testkey3" in map, 10000);

      const consoleError = vi.spyOn(console, "error");
      try {
        fs.writeFileSync(dbPath, "this is not a sqlite database".repeat(100));
        await pollUntil(
          () => consoleError.mock.calls.length > 0 || !("testkey3" in map),
          10000,
        );
        expect(map["testkey3"]?.target.port).toBe(9091);
        expect(consoleError.mock.calls[0][0]).toContain(
          "keeping previous sessions",
        );
      } finally {
        consoleError.mockRestore();
        map._stop();
      }
    },
  );

  it(
    "should keep the previous sessions when a JSON load fails",
    { timeout: 15000 },
    async () => {
      const jsonPath = path.join(
        os.tmpdir(),
        `gxitproxy-test-${process.pid}.json`,
      );
      fs.writeFileSync(
        jsonPath,
        JSON.stringify({ jsonkey: { host: "127.0.0.1", port: 9092 } }),
      );
      const map = mapFor(jsonPath);
      expect(map["jsonkey"]?.target.port).toBe(9092);

      const consoleError = vi.spyOn(console, "error");
      try {
        fs.writeFileSync(jsonPath, "{ not json");
        await pollUntil(
          () => consoleError.mock.calls.length > 0 || !("jsonkey" in map),
          10000,
        );
        expect(map["jsonkey"]?.target.port).toBe(9092);
        expect(consoleError.mock.calls[0][0]).toContain(
          "keeping previous sessions",
        );
      } finally {
        consoleError.mockRestore();
        map._stop();
        fs.unlinkSync(jsonPath);
      }
    },
  );

  describe("with a proxy", () => {
    useTestServer();

    it(
      "should proxy a session added to the sqlite file just before the request",
      { timeout: 15000 },
      async () => {
        await createDb();
        const sessionMap = mapFor(dbPath);
        const proxy = new DynamicProxy({ port: 5410, sessionMap });
        proxy.listen();
        try {
          await insertRow("racekey", "localhost", TEST_PORT);
          // the proxy hasn't reloaded the file yet, and waits for the session
          expect(sessionMap.racekey).toBeUndefined();
          await verifyProxyOnPort(5410, {
            host: "racekey-tok123.usegalaxy.org",
          });
        } finally {
          proxy.close();
          sessionMap._stop();
        }
      },
    );
  });

  it.skipIf(!pgNativeAvailable)(
    "should not crash when the PostgreSQL database cannot be reached",
    async () => {
      const consoleError = vi.spyOn(console, "error");
      try {
        const map = mapFor("postgresql://127.0.0.1:1/gxitproxy", 0);
        expect(Object.keys(map)).toEqual([]);
        expect(consoleError.mock.calls[0][0]).toContain(
          "keeping previous sessions",
        );
        // let the failed LISTEN connection report its error too
        await pollUntil(() => consoleError.mock.calls.length > 1, 5000);
      } finally {
        consoleError.mockRestore();
      }
    },
  );
});

describe("Unreachable Interactive Tools", () => {
  useTestServer();

  // nothing listens here, like an Interactive Tool whose app hasn't started
  const CLOSED_PORT = 9002;
  const html = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

  const sessionMap = () => ({
    deadkey: {
      token: "deadtoken",
      target: { host: "localhost", port: CLOSED_PORT },
    },
    livekey: {
      token: "livetoken",
      target: { host: "localhost", port: TEST_PORT },
    },
    // a row whose host Galaxy hasn't filled in yet, as the mapper reads it
    nullkey: { token: "nulltoken", target: { host: null, port: NaN } },
  });

  const withProxy = async (port, options, fn) => {
    const proxy = new DynamicProxy({
      port,
      sessionMap: sessionMap(),
      ...options,
    });
    proxy.listen();
    // raw sockets, unlike axios here, don't retry a connection the proxy isn't accepting yet
    if (!proxy.proxy_server.listening) {
      await new Promise((resolve) =>
        proxy.proxy_server.once("listening", resolve),
      );
    }
    try {
      await fn(proxy);
    } finally {
      proxy.close();
    }
  };

  const get = (port, host, options = {}) =>
    axios.request({
      url: `http://localhost:${port}${options.path || "/README.md"}`,
      method: options.method || "GET",
      headers: { host, ...options.headers },
      validateStatus: () => true,
    });

  const upgrade = (port, host) =>
    new Promise((resolve, reject) => {
      const socket = net.connect(port, "localhost", () => {
        socket.write(
          `GET /socket HTTP/1.1\r\nHost: ${host}\r\n` +
            "Connection: Upgrade\r\nUpgrade: websocket\r\n" +
            "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
        );
      });
      let data = "";
      socket.on("data", (chunk) => (data += chunk));
      socket.on("close", () => resolve(data));
      socket.on("error", reject);
    });

  it("should describe a session whose target refuses connections as starting", async () => {
    await withProxy(5400, {}, async () => {
      const page = await get(5400, "deadkey-deadtoken.usegalaxy.org", {
        headers: html,
      });
      expect(page.status).toBe(503);
      expect(page.headers["x-gxit-proxy-state"]).toBe("starting");
      expect(page.headers["retry-after"]).toBe("5");
      expect(page.headers["cache-control"]).toBe("no-store");
      expect(page.headers["content-type"]).toContain("text/html");
      expect(page.data).toContain("isn't responding yet");
      expect(page.data).toContain("<script>");

      const text = await get(5400, "deadkey-deadtoken.usegalaxy.org");
      expect(text.status).toBe(503);
      expect(text.headers["x-gxit-proxy-state"]).toBe("starting");
      expect(text.headers["content-type"]).toContain("text/plain");
      expect(text.data).toBe(
        "This Interactive Tool isn't responding yet. It is probably still starting. " +
          "This page opens it as soon as it responds.\n",
      );

      const live = await get(5400, "livekey-livetoken.usegalaxy.org");
      expect(live.status).toBe(200);
      expect(live.headers["x-gxit-proxy-state"]).toBeUndefined();

      // the waiting page polls with HEAD, and reloads once the answer has no state
      const poll = await get(5400, "deadkey-deadtoken.usegalaxy.org", {
        method: "HEAD",
      });
      expect(poll.status).toBe(503);
      expect(poll.headers["x-gxit-proxy-state"]).toBe("starting");
      expect(poll.data).toBe("");
      const livePoll = await get(5400, "livekey-livetoken.usegalaxy.org", {
        method: "HEAD",
      });
      expect(livePoll.status).toBe(200);
      expect(livePoll.headers["x-gxit-proxy-state"]).toBeUndefined();
    });
  });

  it("should describe a session whose target stopped answering as unresponsive", async () => {
    // an Interactive Tool that answers, and whose container then exits
    const FLAKY_PORT = 9003;
    const app = http.createServer((req, res) => res.end("moo cow\n"));
    app.listen(FLAKY_PORT);
    await waitForServer(app, true);
    await withProxy(5406, {}, async (proxy) => {
      proxy.sessionMap.flakykey = {
        token: "flakytoken",
        target: { host: "localhost", port: FLAKY_PORT },
      };
      const host = "flakykey-flakytoken.usegalaxy.org";
      const running = await get(5406, host);
      expect(running.status).toBe(200);

      app.closeAllConnections();
      app.close();
      await waitForServer(app, false);

      const page = await get(5406, host, { headers: html });
      expect(page.status).toBe(503);
      expect(page.headers["x-gxit-proxy-state"]).toBe("unresponsive");
      expect(page.data).toContain("This Interactive Tool stopped responding.");
      expect(page.data).toContain("<script>");
      const text = await get(5406, host);
      expect(text.data).toBe(
        "This Interactive Tool stopped responding. It may have crashed or been stopped. " +
          "This page opens it again if it comes back.\n",
      );
      const socket = await upgrade(5406, host);
      expect(socket).toContain("X-GxIT-Proxy-State: unresponsive\r\n");

      // a target that hasn't answered yet, e.g. after Galaxy resubmitted the job, is starting again
      proxy.sessionMap.flakykey = {
        token: "flakytoken",
        target: { host: "localhost", port: CLOSED_PORT },
      };
      const moved = await get(5406, host);
      expect(moved.headers["x-gxit-proxy-state"]).toBe("starting");
    });
  });

  it("should not proxy a session without a host to localhost:80", async () => {
    await withProxy(5401, {}, async () => {
      const res = await get(5401, "nullkey-nulltoken.usegalaxy.org");
      expect(res.status).toBe(503);
      expect(res.headers["x-gxit-proxy-state"]).toBe("starting");
    });
  });

  it("should describe a request without a session as unavailable once the grace period has passed", async () => {
    const galaxyLink = "https://usegalaxy.org/?a=1&b=2";
    await withProxy(5402, { unavailableGraceMs: 600, galaxyLink }, async () => {
      const start = Date.now();
      const page = await get(5402, "nokey-notoken.usegalaxy.org", {
        headers: html,
      });
      expect(Date.now() - start).toBeGreaterThanOrEqual(500);
      expect(page.status).toBe(404);
      expect(page.headers["x-gxit-proxy-state"]).toBe("unavailable");
      expect(page.headers["retry-after"]).toBeUndefined();
      expect(page.data).toContain("This Interactive Tool isn't running.");
      expect(page.data).toContain(
        '<a href="https://usegalaxy.org/?a=1&amp;b=2">Back to Galaxy</a>',
      );
      expect(page.data).not.toContain("<script>");

      // a wrong token is no session either
      const text = await get(5402, "deadkey-wrongtoken.usegalaxy.org");
      expect(text.status).toBe(404);
      expect(text.data).toBe(
        "This Interactive Tool isn't running. It was stopped or has ended.\n",
      );
    });
  });

  it("should not wait for a session for a request without a key and token", async () => {
    await withProxy(5407, { unavailableGraceMs: 3000 }, async () => {
      const start = Date.now();
      const res = await get(5407, "usegalaxy.org");
      expect(Date.now() - start).toBeLessThan(1000);
      expect(res.status).toBe(404);
      expect(res.headers["x-gxit-proxy-state"]).toBe("unavailable");
    });
  });

  it("should proxy a session that appears during the grace period", async () => {
    await withProxy(5403, { unavailableGraceMs: 3000 }, async (proxy) => {
      setTimeout(() => {
        proxy.sessionMap.newkey = {
          token: "newtoken",
          target: { host: "localhost", port: TEST_PORT },
        };
      }, 300);
      const res = await get(5403, "newkey-newtoken.usegalaxy.org");
      expect(res.status).toBe(200);
      expect(res.data).toContain("# A dynamic configurable reverse proxy");
    });
  });

  it("should describe missing sessions in path-based mode", async () => {
    await withProxy(
      5404,
      { proxyPathPrefix: "/interactivetool/ep" },
      async () => {
        const missing = await get(5404, "usegalaxy.org", {
          path: "/interactivetool/ep/nokey/notoken/README.md",
        });
        expect(missing.status).toBe(404);
        expect(missing.headers["x-gxit-proxy-state"]).toBe("unavailable");
        const refused = await get(5404, "usegalaxy.org", {
          path: "/interactivetool/ep/deadkey/deadtoken/README.md",
        });
        expect(refused.status).toBe(503);
        expect(refused.headers["x-gxit-proxy-state"]).toBe("starting");
      },
    );
  });

  it("should answer WebSocket upgrades it cannot proxy with a status line", async () => {
    await withProxy(5405, {}, async () => {
      const missing = await upgrade(5405, "nokey-notoken.usegalaxy.org");
      expect(missing).toMatch(/^HTTP\/1.1 404 Not Found\r\n/);
      expect(missing).toContain("X-GxIT-Proxy-State: unavailable\r\n");
      const refused = await upgrade(5405, "deadkey-deadtoken.usegalaxy.org");
      expect(refused).toMatch(/^HTTP\/1.1 503 Service Unavailable\r\n/);
      expect(refused).toContain("X-GxIT-Proxy-State: starting\r\n");
    });
  });
});

describe("Waiting page", () => {
  // Runs the page's script against stand-ins for the browser, answering its polls with the given headers in turn.
  const runPage = async (answers) => {
    const html = renderPage("starting");
    const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
    // only the elements the markup has, so that the script and the markup are checked together
    const elements = Object.fromEntries(
      [...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [
        id,
        { textContent: "", hidden: false },
      ]),
    );
    const document = {
      hidden: false,
      getElementById: (id) => elements[id] ?? null,
      addEventListener: () => {},
    };
    const location = { href: "http://localhost/it/", reloaded: false };
    location.reload = () => (location.reloaded = true);
    const timers = [];
    const delays = [];
    const setTimeout = (fn, delay) => {
      timers.push(fn);
      delays.push(delay);
    };
    let polls = 0;
    const fetch = async (url, options) => {
      expect(url).toBe(location.href);
      expect(options.method).toBe("HEAD");
      return { headers: new Headers(answers[polls++]) };
    };
    new Function(
      "document",
      "location",
      "fetch",
      "setTimeout",
      "clearTimeout",
      script,
    )(document, location, fetch, setTimeout, () => {});
    while (timers.length) {
      await timers.shift()();
    }
    return { elements, location, polls, delays };
  };

  it("should open the tool once it answers", async () => {
    const { location, polls, delays } = await runPage([
      { "X-GxIT-Proxy-State": "starting" },
      { "X-GxIT-Proxy-State": "starting" },
      {},
    ]);
    expect(polls).toBe(3);
    // it backs off between polls
    expect(delays[1]).toBeGreaterThan(delays[0]);
    expect(delays[2]).toBeGreaterThan(delays[1]);
    expect(location.reloaded).toBe(true);
  });

  it("should stop polling once the tool is unavailable", async () => {
    const { elements, location, polls } = await runPage([
      { "X-GxIT-Proxy-State": "starting" },
      { "X-GxIT-Proxy-State": "unavailable" },
    ]);
    expect(polls).toBe(2);
    expect(location.reloaded).toBe(false);
    expect(elements.spinner.hidden).toBe(true);
    expect(elements.title.textContent).toBe(
      "This Interactive Tool isn't running.",
    );
  });
});
