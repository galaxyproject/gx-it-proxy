const http = require("http"),
  httpProxy = require("http-proxy");
const packageInfo = require("../package");
const { GalaxyStateClient } = require("./galaxy");
const { errorName } = require("./util");
const { respondNotReady } = require("./pages");

const HEALTH_PATH = "/_gx_it_proxy/health";

const bound = function (that, method) {
  // bind a method, to ensure `this=that` when it is called
  // because prototype languages are bad
  return function () {
    method.apply(that, arguments);
  };
};

const DynamicProxy = function (options) {
  var dynamicProxy = this;
  this.sessionCookie = options.sessionCookie;
  this.sessionMap = options.sessionMap;
  this.debug = options.verbose;
  this.reverseProxy = options.reverseProxy;
  this.port = options.port;
  this.forwardIP = options.forwardIP;
  this.forwardPort = options.forwardPort;
  this.proxyPathPrefix = options.proxyPathPrefix;
  this.pollingInterval = options.pollingInterval;
  this.galaxy = options.galaxyUrl
    ? new GalaxyStateClient({ galaxyUrl: options.galaxyUrl })
    : null;
  this.startTime = Date.now();

  var log_errors = function (handler) {
    return function (req) {
      try {
        return handler.apply(dynamicProxy, arguments);
      } catch (e) {
        console.log(
          "Error in handler for " +
            req.headers.host +
            " " +
            req.method +
            " " +
            req.url +
            ": ",
          e,
        );
      }
    };
  };

  this.proxy = httpProxy.createProxyServer({
    ws: true,
  });

  this.proxy_server = http.createServer(
    log_errors(dynamicProxy.handleProxyRequest),
  );
  this.proxy_server.on("upgrade", bound(this, this.handleWs));
};

DynamicProxy.prototype.rewriteRequest = function (request) {
  // TODO: This no longer seems needed. Remove?
  if (request.url.indexOf("rstudio") != -1) {
    var remap = {
      "content-type": "Content-Type",
      "content-length": "Content-Length",
    };
    // RStudio isn't spec compliant and pitches a fit on NodeJS's http module's lowercase HTTP headers
    for (var i = 0; i < Object.keys(remap).length; i++) {
      var key = Object.keys(remap)[i];
      if (key in request.headers) {
        request.headers[remap[key]] = request.headers[key];
        delete request.headers[key];
      }
    }
    if (
      "Content-Type" in request.headers &&
      request.headers["Content-Type"] ==
        "application/x-www-form-urlencoded; charset=UTF-8"
    ) {
      request.headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
  }
};

DynamicProxy.prototype.targetFromSessionMap = function (key, token) {
  for (let mappedSession in this.sessionMap) {
    if (key == mappedSession) {
      if (this.sessionMap[key].token == token) {
        return this.sessionMap[key].target;
      }
    }
  }
};

DynamicProxy.prototype.targetFromHeaders = function (request) {
  let host = request.headers["x-interactive-tool-host"];
  let port = request.headers["x-interactive-tool-port"];
  if (!host) {
    return null;
  }
  if (!port && host.indexOf(":") > 0) {
    const res = host.split(":", 2);
    host = res[0];
    port = res[1];
  }
  return {
    host: host,
    port: parseInt(port),
  };
};

DynamicProxy.prototype.targetForRequest = function (request) {
  return this.routeForRequest(request).target;
};

DynamicProxy.prototype.routeForRequest = function (request) {
  // return the session key and token for a given url, and the proxy target if there is one

  const req_host = request.headers.host || "";
  let key;
  let token;

  // extract key, token, and target_url from path if path-based
  if (this.proxyPathPrefix && request.url.startsWith(this.proxyPathPrefix)) {
    console.log(
      `Using proxyPathPrefix: ${this.proxyPathPrefix} for url: ${request.url}`,
    );
    const rest_path = request.url.substring(this.proxyPathPrefix.length);
    console.assert(rest_path.startsWith("/"));

    const path_split = rest_path.split("/");
    key = path_split[1];
    token = path_split[2];

    const target_inject_header =
      this.sessionMap[key]?.requires_path_in_header_named;
    if (target_inject_header) {
      request.headers[target_inject_header] = [
        this.proxyPathPrefix,
        key,
        token,
      ].join("/");
    }

    if (!this.sessionMap[key]?.requires_path_in_url) {
      const target_url = "/" + path_split.slice(3).join("/");
      request.url = target_url;
    }
  } else {
    // extract key and token from subdomain if domain-based
    key = req_host.substring(0, req_host.indexOf("-"));
    token = req_host.substring(
      req_host.indexOf("-") + 1,
      req_host.indexOf("."),
    );
  }

  let target;
  if (this.sessionMap) {
    target = this.targetFromSessionMap(key, token);
  } else {
    target = this.targetFromHeaders(request);
  }

  if (target) {
    return { key, token, target };
  }

  if (this.debug) {
    console.log(
      "No target found for " +
        req_host +
        " " +
        request.method +
        " " +
        request.url,
    );
  }
  return { key, token, target: null };
};

DynamicProxy.prototype.configureForward = function (req, target) {
  var _target = Object.assign({}, target);
  if (this.forwardIP) {
    console.log(
      "Forwarding request for " + target.host + " to " + this.forwardIP,
    );
    req.headers["x-interactive-tool-host"] = target.host;
    _target.host = this.forwardIP;
  } else {
    delete req.headers["x-interactive-tool-host"];
  }
  if (this.forwardPort) {
    console.log(
      "Forwarding request for " + target.port + " to " + this.forwardPort,
    );
    req.headers["x-interactive-tool-port"] = target.port;
    _target.port = this.forwardPort;
  } else {
    delete req.headers["x-interactive-tool-port"];
  }
  return _target;
};

DynamicProxy.prototype.handleProxyRequest = function (req, res) {
  var othis = this;
  if (req.url.split("?", 1)[0] === HEALTH_PATH) {
    this.handleHealth(req, res);
    return;
  }
  const route = this.routeForRequest(req);
  var target = route.target;
  if (!target) {
    this.respondNotReady(req, res, route);
    return;
  }
  if (this.debug) {
    console.log(
      "PROXY " +
        req.headers.host +
        " " +
        req.method +
        " " +
        req.url +
        " to " +
        target.host +
        ":" +
        target.port,
    );
  }
  var origin = req.headers.origin;
  this.rewriteRequest(req);
  res.oldWriteHead = res.writeHead;

  res.writeHead = function (statusCode, headers) {
    if (othis.reverseProxy && statusCode === 302) {
      if (res && res._headers) {
        if (othis.debug) {
          console.log("Original Location Header: " + res._headers.location);
        }
        if (res._headers.location) {
          res._headers.location = res._headers.location.replace(
            "http://localhost/",
            "http://localhost:" + othis.port + "/",
          );
        }
        if (othis.debug) {
          console.log("Rewritten Location Header: " + res._headers.location);
        }
      }
    }
    try {
      if (origin) {
        res.setHeader("Access-Control-Allow-Origin", origin);
      }
      res.setHeader("Access-Control-Allow-Credentials", "true");

      if (!headers) {
        headers = {};
      }
      res.oldWriteHead(statusCode, headers);
    } catch (error) {
      console.log("Header could not be modified.");
      console.log(error);
    }
  };
  target = this.configureForward(req, target);
  this.proxy.web(
    req,
    res,
    {
      target: target,
    },
    function (e) {
      console.log(
        `Proxy error for ${target.host}:${target.port}: ${errorName(e)}`,
      );
      othis.respondNotReady(req, res, route);
    },
  );
};

DynamicProxy.prototype.handleWs = function (req, res, head) {
  // no local route found, time to proxy
  var target = this.targetForRequest(req);
  if (!target) {
    writeSocketStatus(res, 404, "Not Found");
    return;
  }
  if (this.debug) {
    console.log(
      "PROXY WS " + req.url + " to " + target.host + ":" + target.port,
    );
  }
  var origin = req.headers.origin;
  this.rewriteRequest(req);
  res.oldWriteHead = res.writeHead;
  res.writeHead = function (statusCode, headers) {
    try {
      if (origin) {
        res.setHeader("Access-Control-Allow-Origin", origin);
      }
      res.setHeader("Access-Control-Allow-Credentials", "true");
      if (!headers) {
        headers = {};
      }
      res.oldWriteHead(statusCode, headers);
    } catch (error) {
      console.log("Header could not be modified.");
      console.log(error);
    }
  };
  target = this.configureForward(req, target);
  this.proxy.ws(
    req,
    res,
    head,
    {
      target: target,
    },
    function (e) {
      console.log(
        `Proxy WS error for ${target.host}:${target.port}: ${errorName(e)}`,
      );
      writeSocketStatus(res, 503, "Service Unavailable");
    },
  );
};

// A WebSocket upgrade request has a bare socket rather than a response to write to.
const writeSocketStatus = function (socket, status, text) {
  if (socket.writable) {
    socket.end(
      `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } else {
    socket.destroy();
  }
};

// Proxy state for an Interactive Tool that could not be reached, from Galaxy's view of its entry point.
const notReadyState = function (galaxyState) {
  switch (galaxyState?.state) {
    case "starting":
    case "running":
      return "starting";
    case "stopping":
      return "stopping";
    case "ended":
      return "ended";
    case "not_found":
      return "not-found";
    default:
      return "unknown";
  }
};

DynamicProxy.prototype.respondNotReady = async function (req, res, route) {
  try {
    let galaxyState = null;
    if (this.galaxy && route.key && route.token) {
      galaxyState = await this.galaxy.state(route.key, route.token);
    }
    if (res.headersSent) {
      // the target failed partway through its response
      res.destroy();
      return;
    }
    respondNotReady(
      req,
      res,
      notReadyState(galaxyState),
      galaxyState?.jobState,
    );
  } catch (e) {
    console.log("Error responding to unavailable target: ", e);
    res.destroy();
  }
};

DynamicProxy.prototype.mapHealth = function () {
  const status = this.sessionMap?._status;
  if (!status) {
    return {
      stale: false,
      map: { source: this.sessionMap ? "static" : "headers" },
    };
  }
  const now = Date.now();
  const ageMs = status.lastLoaded ? now - status.lastLoaded : null;
  const lastLoadFailed =
    status.lastErrorAt !== null &&
    (status.lastLoaded === null || status.lastErrorAt >= status.lastLoaded);
  const maxAgeMs = Math.max(3 * (this.pollingInterval || 0), 30000);
  const pollingStale =
    status.source === "postgresql" &&
    this.pollingInterval > 0 &&
    (ageMs === null || ageMs > maxAgeMs);
  return {
    stale: lastLoadFailed || pollingStale,
    map: {
      source: status.source,
      last_loaded:
        status.lastLoaded && new Date(status.lastLoaded).toISOString(),
      age_s: ageMs === null ? null : Math.round(ageMs / 1000),
      last_error: status.lastError,
      last_error_at:
        status.lastErrorAt && new Date(status.lastErrorAt).toISOString(),
    },
  };
};

// Reports on the proxy itself, for monitoring. It is reachable by anyone who can reach the proxy, so it must not
// include the sessions database URL, session keys or tokens, or error messages that could carry any of them.
DynamicProxy.prototype.handleHealth = function (req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    res.end();
    return;
  }
  const { stale, map } = this.mapHealth();
  const body = JSON.stringify({
    status: stale ? "stale" : "ok",
    version: packageInfo.version,
    uptime_s: Math.round((Date.now() - this.startTime) / 1000),
    sessions: this.sessionMap ? Object.keys(this.sessionMap).length : null,
    map,
    galaxy: this.galaxy ? this.galaxy.status() : { url_configured: false },
  });
  res.writeHead(stale ? 503 : 200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(req.method === "HEAD" ? undefined : body);
};

DynamicProxy.prototype.listen = function (args_) {
  const args = args_ || {};
  const port = this.port || 8000;
  const ip = args.ip || "localhost";
  if (this.debug) {
    console.log("Listening on " + ip + ":" + port);
  }
  this.proxy_server.listen(port, ip);
};

DynamicProxy.prototype.close = function () {
  this.proxy.close();
  this.proxy_server.close();
};

exports.DynamicProxy = DynamicProxy;
