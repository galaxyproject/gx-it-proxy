const fs = require("fs");
const sqlite3 = require("sqlite3");
const watchFile = require("node-watch");

let postgresClient;
try {
  postgresClient = require("pg-native");
} catch {
  // pg-native not installed or cannot be loaded
  postgresClient = null;
}

// A load replaces the map's sessions only if it succeeds: a failed load logs the error and keeps
// the previous sessions, so that a database hiccup does not make every Interactive Tool unavailable.
var replaceSessions = function (map, newSessions) {
  for (var oldSession in map) {
    if (!(oldSession in newSessions)) {
      delete map[oldSession];
    }
  }
  for (var newSession in newSessions) {
    map[newSession] = newSessions[newSession];
  }
};

var logLoadError = function (path, err) {
  console.error(
    `Error loading sessions from ${path}, keeping previous sessions:`,
    err.message,
  );
};

var updateFromJson = function (path, map) {
  try {
    loadFromJson(path, map);
  } catch (err) {
    logLoadError(path, err);
  }
};

var loadFromJson = function (path, map) {
  var content = fs.readFileSync(path, "utf8");
  var keyToSession = JSON.parse(content);
  var newSessions = {};
  for (var key in keyToSession) {
    let info = keyToSession[key]?.info;
    if (info) {
      info = JSON.parse(info);
    }
    newSessions[key] = {
      target: {
        host: keyToSession[key]["host"],
        port: parseInt(keyToSession[key]["port"]),
        requires_path_in_url: info?.requires_path_in_url,
        requires_path_in_header_named: info?.requires_path_in_header_named,
      },
    };
  }
  replaceSessions(map, newSessions);
};
/*
CREATE TABLE gxitproxy
                                 (key text,
                                  key_type text,
                                  token text,
                                  host text,
                                  port integer,
                                  info text,
                                  PRIMARY KEY (key, key_type)
                                  );
INSERT INTO "gxitproxy" VALUES('e3c1915314cbd610','interactivetoolentrypoint','d76ec842e77049059753b0d40992d15f','132.230.68.22',1033,NULL);
INSERT INTO "gxitproxy" VALUES('d24902ddec2e97f1','interactivetoolentrypoint','bea3a5bb3d4b4c6c8bcb7579e023bf66','132.230.68.22',1035,NULL);

*/

var updateFromSqlite = function (path, map) {
  var newSessions = {};
  var rowError = null;
  var loadSessions = function (err) {
    if (err) {
      logLoadError(path, err);
      return;
    }
    db.each(
      "SELECT key, key_type, token, host, port, info FROM gxitproxy",
      function (err, row) {
        if (err) {
          rowError = rowError || err;
          return;
        }
        var key = row["key"];
        var info = row["info"];
        if (info) {
          info = JSON.parse(info);
        }
        newSessions[key] = {
          target: { host: row["host"], port: parseInt(row["port"]) },
          key_type: row["key_type"],
          token: row["token"],
          requires_path_in_url: info?.requires_path_in_url,
          requires_path_in_header_named: info?.requires_path_in_header_named,
        };
      },
      finish,
    );
  };

  var finish = function (err) {
    db.close();
    err = err || rowError;
    if (err) {
      logLoadError(path, err);
    } else {
      replaceSessions(map, newSessions);
    }
  };

  var db = new sqlite3.Database(path, loadSessions);
};

var updateFromPostgres = function (path, map) {
  if (!postgresClient) {
    console.error(
      "Error: pg-native is not installed. Cannot update from PostgreSQL database.",
    );
    process.exit(1);
  }
  var db = new postgresClient();
  try {
    db.connectSync(path);
    replaceSessions(map, loadFromPostgres(db));
  } catch (err) {
    logLoadError("PostgreSQL", err);
  } finally {
    try {
      db.end();
    } catch {
      // the connection was never made
    }
  }
};

var loadFromPostgres = function (db) {
  var loadedSessions = {};

  var queryResult = db.querySync(
    "SELECT key, key_type, token, host, port, info FROM gxitproxy",
  );
  for (var row of queryResult) {
    let info = row.info;
    if (info) {
      info = JSON.parse(info);
    }
    loadedSessions[row.key] = {
      target: { host: row.host, port: parseInt(row.port) },
      key_type: row.key_type,
      token: row.token,
      requires_path_in_url: info?.requires_path_in_url,
      requires_path_in_header_named: info?.requires_path_in_header_named,
    };
  }
  return loadedSessions;
};

var watchPostgres = function (path, loadMap, pollingInterval) {
  if (!postgresClient) {
    console.error(
      "Error: pg-native is not installed. Cannot watch PostgreSQL database.",
    );
    process.exit(1);
  }
  // poll the database every `pollingInterval` seconds
  var timer = null;
  if (pollingInterval > 0) {
    timer = setInterval(loadMap, pollingInterval);
  }

  // watch changes using PostgresSQL asynchronous notifications
  // (https://www.postgresql.org/docs/16/libpq-notify.html)
  var db = new postgresClient();
  // polling, if enabled, still picks up changes when listening fails
  db.on("error", function (err) {
    console.error("Stopped listening for session changes:", err.message);
    // without this, the client keeps reading the dead connection and emits an error for every read
    db.end();
  });
  db.connect(path, function (err) {
    if (err) {
      console.error("Cannot listen for session changes:", err.message);
      return;
    }

    db.on("notification", function (_msg) {
      loadMap(path, loadMap);
    });
    db.query("LISTEN gxitproxy", function (err, _res) {
      if (err) {
        console.error("Cannot listen for session changes:", err.message);
      }
    });
  });
  // requires creating a notification function and a trigger for the gxitproxy
  // table on the database (see README.md for more details)
  // delivery of notifications is not guaranteed, therefore, combining polling
  // with asynchronous notifications is strongly recommended
  return {
    close: function () {
      clearInterval(timer);
      db.end();
    },
  };
};

var mapFor = function (path, pollingInterval) {
  var map = {};
  var loadMap;
  var watch;
  if (path.endsWith(".sqlite")) {
    loadMap = function () {
      updateFromSqlite(path, map);
    };
    watch = watchFile;
  } else if (path.startsWith("postgresql://")) {
    loadMap = function () {
      updateFromPostgres(path, map);
    };
    watch = function (path, loadMap) {
      return watchPostgres(path, loadMap, pollingInterval);
    };
  } else {
    loadMap = function () {
      updateFromJson(path, map);
    };
    watch = watchFile;
  }
  console.log("Watching path " + path);
  // The longest a new session can take to reach the map: PostgreSQL is polled, and so are sqlite files on macOS.
  // Elsewhere files are watched, but the reload that follows still takes a moment.
  var maxLagMs = 1000;
  if (path.startsWith("postgresql://")) {
    maxLagMs = (pollingInterval || 0) + 1000;
  } else if (path.endsWith(".sqlite") && process.platform === "darwin") {
    maxLagMs = 3000;
  }
  Object.defineProperty(map, "_maxLagMs", { value: maxLagMs });
  loadMap();
  if (path.endsWith(".sqlite") && process.platform === "darwin") {
    fs.watchFile(path, { interval: 2000 }, loadMap);
    Object.defineProperty(map, "_stop", {
      value: function () {
        fs.unwatchFile(path, loadMap);
      },
      configurable: true,
    });
  } else {
    var watcher = watch(path, loadMap);
    Object.defineProperty(map, "_stop", {
      value: function () {
        watcher.close();
      },
      configurable: true,
    });
  }
  return map;
};

exports.mapFor = mapFor;
