const http = require("http"),
  httpProxy = require("http-proxy");
const { respondNotReady, writeSocketStatus } = require("./pages");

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
  this.galaxyLink = options.galaxyLink;
  // How long a request without a session waits for one to appear, to cover the time a new session takes to reach
  // the map (PostgreSQL is polled) before the proxy calls the Interactive Tool unavailable.
  this.unavailableGraceMs =
    options.unavailableGraceMs ?? this.sessionMap?._maxLagMs ?? 0;

  var log_errors = function (handler) {
    return async function (req) {
      try {
        return await handler.apply(dynamicProxy, arguments);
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
  this.proxy_server.on("upgrade", log_errors(dynamicProxy.handleWs));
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

DynamicProxy.prototype.sessionFor = function (key, token) {
  const session = Object.hasOwn(this.sessionMap, key)
    ? this.sessionMap[key]
    : null;
  return session?.token && session.token == token ? session : null;
};

// A session's target, or null if its row has no host or port yet: proxying to it would go to localhost:80.
const validTarget = function (target) {
  return target && target.host && Number.isInteger(target.port) ? target : null;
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

DynamicProxy.prototype.routeForRequest = function (request) {
  // Return the session for a request (null if the map has none, or there is no map), the proxy target if there is
  // one, and for path-based requests the path split into prefix, key, token and the rest.
  let key;
  let token;
  let pathSplit = null;

  if (this.proxyPathPrefix && request.url.startsWith(this.proxyPathPrefix)) {
    // extract key and token from path if path-based
    const rest_path = request.url.substring(this.proxyPathPrefix.length);
    console.assert(rest_path.startsWith("/"));
    pathSplit = rest_path.split("/");
    key = pathSplit[1];
    token = pathSplit[2];
  } else {
    // extract key and token from subdomain if domain-based
    const req_host = request.headers.host || "";
    key = req_host.substring(0, req_host.indexOf("-"));
    token = req_host.substring(
      req_host.indexOf("-") + 1,
      req_host.indexOf("."),
    );
  }

  if (!this.sessionMap) {
    return {
      session: null,
      target: this.targetFromHeaders(request),
      pathSplit,
    };
  }
  const session = this.sessionFor(key, token);
  return { session, target: session && validTarget(session.target), pathSplit };
};

// Waits up to unavailableGraceMs for a session to appear for a request that has none.
DynamicProxy.prototype.resolveRoute = async function (request) {
  const deadline = Date.now() + this.unavailableGraceMs;
  let route = this.routeForRequest(request);
  while (this.sessionMap && !route.session && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    route = this.routeForRequest(request);
  }
  if (!route.target && this.debug) {
    console.log(
      "No target found for " +
        request.headers.host +
        " " +
        request.method +
        " " +
        request.url,
    );
  }
  return route;
};

// Removes the entry point's path from a path-based request's URL, and adds it to a header, as its session asks.
DynamicProxy.prototype.rewritePath = function (request, route) {
  const { pathSplit, session } = route;
  if (!pathSplit) {
    return;
  }
  console.log(
    `Using proxyPathPrefix: ${this.proxyPathPrefix} for url: ${request.url}`,
  );
  const target_inject_header = session?.requires_path_in_header_named;
  if (target_inject_header) {
    request.headers[target_inject_header] = [
      this.proxyPathPrefix,
      pathSplit[1],
      pathSplit[2],
    ].join("/");
  }
  if (!session?.requires_path_in_url) {
    request.url = "/" + pathSplit.slice(3).join("/");
  }
};

// The state of an Interactive Tool the proxy could not reach, for a route without a target. A session without a
// usable target is still being set up.
const notReadyState = function (route) {
  return route.session ? "starting" : "unavailable";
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

DynamicProxy.prototype.handleProxyRequest = async function (req, res) {
  var othis = this;
  const route = await this.resolveRoute(req);
  var target = route.target;
  if (!target) {
    respondNotReady(req, res, notReadyState(route), this.galaxyLink);
    return;
  }
  this.rewritePath(req, route);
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
        `Proxy error for ${target.host}:${target.port}: ${e.code || e}`,
      );
      if (res.headersSent) {
        // the target failed partway through its response
        res.destroy();
      } else {
        // the session exists, so the tool isn't listening yet or its job is finishing
        respondNotReady(req, res, "starting", othis.galaxyLink);
      }
    },
  );
};

DynamicProxy.prototype.handleWs = async function (req, socket, head) {
  // the server stops handling errors on an upgraded socket
  socket.on("error", (e) => {
    console.log(`WebSocket client error: ${e.code || e}`);
  });
  const route = await this.resolveRoute(req);
  var target = route.target;
  if (!target) {
    writeSocketStatus(socket, notReadyState(route));
    return;
  }
  this.rewritePath(req, route);
  if (this.debug) {
    console.log(
      "PROXY WS " + req.url + " to " + target.host + ":" + target.port,
    );
  }
  this.rewriteRequest(req);
  target = this.configureForward(req, target);
  this.proxy.ws(
    req,
    socket,
    head,
    {
      target: target,
    },
    function (e) {
      console.log(
        `Proxy WS error for ${target.host}:${target.port}: ${e.code || e}`,
      );
      // once the upgrade has been answered, http-proxy just closes the socket
      if (socket.bytesWritten === 0) {
        writeSocketStatus(socket, "starting");
      }
    },
  );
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
