import { describe, it, beforeAll, afterAll, afterEach, expect } from "vitest";
import http from "http";
import url from "url";
import path from "path";
import fs from "fs";
import os from "os";
import net from "net";
import axios from "axios";
import axiosRetry from "axios-retry";
import sqlite3 from "sqlite3";

import { main } from "../lib/main.js";
import { DynamicProxy } from "../lib/proxy.js";
import { mapFor } from "../lib/mapper.js";
import { renderPage } from "../lib/pages.js";
import packageInfo from "../package.json";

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
});

describe("Unavailable targets", () => {
  useTestServer();

  const GALAXY_PORT = 9001;
  const CLOSED_PORT = 9002;
  const galaxyStates = {};
  let galaxyRequests = 0;
  const galaxyServer = http.createServer((req, res) => {
    galaxyRequests++;
    const key = new URL(req.url, "http://localhost").pathname.split("/")[3];
    const body = galaxyStates[key] || { state: "not_found" };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(body));
  });

  beforeAll(async () => {
    galaxyServer.listen(GALAXY_PORT);
    await waitForServer(galaxyServer, true);
  });

  afterAll(async () => {
    galaxyServer.close();
    await waitForServer(galaxyServer, false);
  });

  const sessionMap = {
    deadkey: {
      token: "deadtoken",
      target: { host: "localhost", port: CLOSED_PORT },
    },
    livekey: {
      token: "livetoken",
      target: { host: "localhost", port: TEST_PORT },
    },
  };

  const withProxy = async (port, options, fn) => {
    const proxy = new DynamicProxy({ port, sessionMap, ...options });
    proxy.listen();
    try {
      await fn(proxy);
    } finally {
      proxy.close();
    }
  };

  const get = (port, host, options = {}) =>
    axios.request({
      url: `http://localhost:${port}/README.md`,
      method: options.method || "GET",
      headers: { host, ...options.headers },
      validateStatus: () => true,
    });

  const html = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

  it("should describe an unknown target as unknown without Galaxy", async () => {
    await withProxy(5400, {}, async () => {
      const res = await get(5400, "nokey-notoken.usegalaxy.org", {
        headers: html,
      });
      expect(res.status).toBe(503);
      expect(res.headers["x-gxit-proxy-state"]).toBe("unknown");
      expect(res.headers["retry-after"]).toBe("5");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["content-type"]).toContain("text/html");
      expect(res.data).toContain("starting or stopping");
      expect(res.data).toContain("<script>");
    });
  });

  it("should report an ended Interactive Tool", async () => {
    galaxyStates.endedkey = { state: "ended", job_state: "ok" };
    await withProxy(
      5401,
      { galaxyUrl: `http://localhost:${GALAXY_PORT}` },
      async () => {
        const res = await get(5401, "endedkey-tok.usegalaxy.org", {
          headers: html,
        });
        expect(res.status).toBe(410);
        expect(res.headers["x-gxit-proxy-state"]).toBe("ended");
        expect(res.headers["x-gxit-job-state"]).toBe("ok");
        expect(res.data).toContain("Job state: ok.");
        expect(res.data).not.toContain("<script>");

        const text = await get(5401, "endedkey-tok.usegalaxy.org");
        expect(text.status).toBe(410);
        expect(text.headers["content-type"]).toContain("text/plain");
        expect(text.data).toBe(
          "This Interactive Tool has ended. Job state: ok. You can close this tab.\n",
        );
      },
    );
  });

  it("should report an Interactive Tool Galaxy does not know", async () => {
    await withProxy(
      5402,
      { galaxyUrl: `http://localhost:${GALAXY_PORT}` },
      async () => {
        const res = await get(5402, "missingkey-tok.usegalaxy.org");
        expect(res.status).toBe(404);
        expect(res.headers["x-gxit-proxy-state"]).toBe("not-found");
      },
    );
  });

  it("should report a running Interactive Tool that refuses connections as starting", async () => {
    galaxyStates.deadkey = { state: "running", job_state: "running" };
    await withProxy(
      5403,
      { galaxyUrl: `http://localhost:${GALAXY_PORT}` },
      async () => {
        const res = await get(5403, "deadkey-deadtoken.usegalaxy.org");
        expect(res.status).toBe(503);
        expect(res.headers["x-gxit-proxy-state"]).toBe("starting");
        expect(res.headers["retry-after"]).toBe("5");
      },
    );
  });

  it("should report a stopping Interactive Tool", async () => {
    galaxyStates.stoppingkey = { state: "stopping", job_state: "stop" };
    await withProxy(
      5404,
      { galaxyUrl: `http://localhost:${GALAXY_PORT}` },
      async () => {
        const res = await get(5404, "stoppingkey-tok.usegalaxy.org", {
          method: "HEAD",
        });
        expect(res.status).toBe(503);
        expect(res.headers["x-gxit-proxy-state"]).toBe("stopping");
        expect(res.data).toBe("");
      },
    );
  });

  it("should describe the state as unknown when Galaxy cannot be reached", async () => {
    await withProxy(
      5405,
      { galaxyUrl: `http://localhost:${CLOSED_PORT}` },
      async (proxy) => {
        const res = await get(5405, "deadkey-deadtoken.usegalaxy.org");
        expect(res.status).toBe(503);
        expect(res.headers["x-gxit-proxy-state"]).toBe("unknown");
        expect(proxy.galaxy.status().last_error).toBe("TypeError");
      },
    );
  });

  it("should cache Galaxy's answers", async () => {
    galaxyStates.cachedkey = { state: "starting", job_state: "queued" };
    await withProxy(
      5406,
      { galaxyUrl: `http://localhost:${GALAXY_PORT}` },
      async () => {
        const before = galaxyRequests;
        for (let i = 0; i < 3; i++) {
          const res = await get(5406, "cachedkey-tok.usegalaxy.org");
          expect(res.headers["x-gxit-proxy-state"]).toBe("starting");
        }
        expect(galaxyRequests - before).toBe(1);
      },
    );
  });

  it("should drop job states Galaxy does not define", async () => {
    galaxyStates.oddkey = { state: "ended", job_state: "<b>odd</b>" };
    await withProxy(
      5407,
      { galaxyUrl: `http://localhost:${GALAXY_PORT}` },
      async () => {
        const res = await get(5407, "oddkey-tok.usegalaxy.org", {
          headers: html,
        });
        expect(res.status).toBe(410);
        expect(res.headers["x-gxit-job-state"]).toBeUndefined();
        expect(res.data).not.toContain("odd");
      },
    );
  });

  it("should not mark responses from a reachable target", async () => {
    await withProxy(5408, {}, async () => {
      const res = await get(5408, "livekey-livetoken.usegalaxy.org");
      expect(res.status).toBe(200);
      expect(res.headers["x-gxit-proxy-state"]).toBeUndefined();
    });
  });

  it("should close WebSocket upgrades to unknown targets", async () => {
    await withProxy(5409, {}, async () => {
      const response = await new Promise((resolve, reject) => {
        const socket = net.connect(5409, "localhost", () => {
          socket.write(
            "GET /socket HTTP/1.1\r\nHost: nokey-notoken.usegalaxy.org\r\n" +
              "Connection: Upgrade\r\nUpgrade: websocket\r\n" +
              "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
          );
        });
        let data = "";
        socket.on("data", (chunk) => (data += chunk));
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });
      expect(response).toMatch(/^HTTP\/1.1 404 /);
      const health = await axios.get(
        "http://localhost:5409/_gx_it_proxy/health",
      );
      expect(health.status).toBe(200);
    });
  });
});

describe("Health", () => {
  const dbPath = path.join(
    os.tmpdir(),
    `gxitproxy-health-test-${process.pid}.sqlite`,
  );

  const runSql = (statements) =>
    new Promise((resolve, reject) => {
      const db = new sqlite3.Database(dbPath, (err) => {
        if (err) return reject(err);
        db.exec(statements, (err) => {
          db.close();
          if (err) return reject(err);
          resolve();
        });
      });
    });

  const health = (port) =>
    axios.get(`http://localhost:${port}/_gx_it_proxy/health`, {
      validateStatus: () => true,
    });

  const pollUntil = async (predicate, timeoutMs) => {
    const start = Date.now();
    while (!(await predicate())) {
      if (Date.now() - start > timeoutMs) {
        throw new Error("pollUntil timed out");
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  afterEach(() => {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try {
        fs.unlinkSync(dbPath + suffix);
      } catch {
        /* ignore */
      }
    }
  });

  it(
    "should report sessions, and a stale map once loading fails",
    { timeout: 15000 },
    async () => {
      await runSql(
        `CREATE TABLE gxitproxy (key text, key_type text, token text, host text, port integer, info text,
                                 PRIMARY KEY (key, key_type));
         INSERT INTO gxitproxy VALUES ('k1', 'interactivetoolentrypoint', 't1', 'localhost', 1, NULL);
         INSERT INTO gxitproxy VALUES ('k2', 'interactivetoolentrypoint', 't2', 'localhost', 2, NULL);`,
      );
      const sessionMap = mapFor(dbPath);
      const proxy = new DynamicProxy({ port: 5500, sessionMap });
      proxy.listen();
      try {
        await pollUntil(
          async () => (await health(5500)).data.sessions === 2,
          5000,
        );
        const ok = await health(5500);
        expect(ok.status).toBe(200);
        expect(ok.headers["cache-control"]).toBe("no-store");
        expect(ok.data.status).toBe("ok");
        expect(ok.data.version).toBe(packageInfo.version);
        expect(ok.data.map.source).toBe("sqlite");
        expect(ok.data.map.last_error).toBeNull();
        expect(ok.data.galaxy).toEqual({ url_configured: false });
        expect(JSON.stringify(ok.data)).not.toContain(dbPath);
        expect(JSON.stringify(ok.data)).not.toContain("t1");

        fs.writeFileSync(dbPath, "this is not a sqlite database".repeat(100));
        await pollUntil(async () => (await health(5500)).status === 503, 10000);
        const stale = await health(5500);
        expect(stale.data.status).toBe("stale");
        expect(stale.data.map.last_error).toBe("SQLITE_NOTADB");
        expect(stale.data.sessions).toBe(2);
      } finally {
        proxy.close();
        sessionMap._stop();
      }
    },
  );

  it("should be served in path prefix mode", async () => {
    const proxy = new DynamicProxy({
      port: 5501,
      sessionMap: {},
      proxyPathPrefix: "/interactivetool/ep",
    });
    proxy.listen();
    try {
      const res = await health(5501);
      expect(res.status).toBe(200);
      expect(res.data.map.source).toBe("static");
      const missing = await axios.get(
        "http://localhost:5501/interactivetool/ep/nokey/notoken/",
        { validateStatus: () => true },
      );
      expect(missing.headers["x-gxit-proxy-state"]).toBe("unknown");
      const post = await axios.post(
        "http://localhost:5501/_gx_it_proxy/health",
        {},
        { validateStatus: () => true },
      );
      expect(post.status).toBe(405);
    } finally {
      proxy.close();
    }
  });
});

describe("Waiting page", () => {
  // Runs the page's script against stand-ins for the browser, answering its polls with the given headers in turn.
  const runPage = async (answers) => {
    const html = renderPage("unknown");
    const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
    const elements = {
      title: { textContent: "" },
      detail: { textContent: "" },
      spinner: { hidden: false },
    };
    const document = {
      hidden: false,
      getElementById: (id) => elements[id],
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

  it("should follow the state and open the tool once it answers", async () => {
    const { elements, location, polls, delays } = await runPage([
      { "X-GxIT-Proxy-State": "starting" },
      { "X-GxIT-Proxy-State": "starting" },
      {},
    ]);
    expect(polls).toBe(3);
    expect(delays).toEqual([2000, 3000, 4500]);
    expect(elements.title.textContent).toBe(
      "This Interactive Tool is starting.",
    );
    expect(location.reloaded).toBe(true);
  });

  it("should stop polling once the tool has ended", async () => {
    const { elements, location, polls } = await runPage([
      { "X-GxIT-Proxy-State": "stopping" },
      { "X-GxIT-Proxy-State": "ended", "X-GxIT-Job-State": "<i>ok</i>" },
    ]);
    expect(polls).toBe(2);
    expect(location.reloaded).toBe(false);
    expect(elements.spinner.hidden).toBe(true);
    expect(elements.title.textContent).toBe("This Interactive Tool has ended.");
    expect(elements.detail.textContent).toBe(
      "Job state: <i>ok</i>. You can close this tab.",
    );
  });
});
