const fs = require("fs");
const sqlite3 = require("sqlite3");
const watchFile = require("node-watch");
const { errorName } = require("./util");

let postgresClient;
try {
  postgresClient = require("pg-native");
} catch {
  // pg-native not installed or cannot be loaded
  postgresClient = null;
}

// Each load replaces the map's sessions only if it succeeds, and records the outcome in the map's _status for the
// proxy's health report. A failed load keeps the previous sessions.
var recordLoad = function (status, err) {
  if (err) {
    console.error(
      `Error loading sessions from ${status.source}: `,
      err.message,
    );
    status.lastError = errorName(err);
    status.lastErrorAt = Date.now();
  } else {
    status.lastLoaded = Date.now();
  }
};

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

var updateFromJson = function (path, map, status) {
  try {
    loadFromJson(path, map);
  } catch (err) {
    recordLoad(status, err);
    return;
  }
  recordLoad(status, null);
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

var updateFromSqlite = function (path, map, status) {
  var newSessions = {};
  var rowError = null;
  var loadSessions = function (err) {
    if (err) {
      recordLoad(status, err);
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
    if (!err) {
      replaceSessions(map, newSessions);
    }
    recordLoad(status, err);
  };

  var db = new sqlite3.Database(path, loadSessions);
};

var updateFromPostgres = function (path, map, status) {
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
    recordLoad(status, err);
    return;
  } finally {
    try {
      db.end();
    } catch {
      // the connection was never made
    }
  }
  recordLoad(status, null);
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
  if (pollingInterval > 0) {
    setInterval(loadMap, pollingInterval);
  }

  // watch changes using PostgresSQL asynchronous notifications
  // (https://www.postgresql.org/docs/16/libpq-notify.html)
  var db = new postgresClient();
  db.connect(path, function (err) {
    if (err) {
      throw err;
    }

    db.on("notification", function (_msg) {
      loadMap(path, loadMap);
    });
    db.query("LISTEN gxitproxy", function (err, _res) {
      if (err) {
        throw err;
      }
    });
  });
  // requires creating a notification function and a trigger for the gxitproxy
  // table on the database (see README.md for more details)
  // delivery of notifications is not guaranteed, therefore, combining polling
  // with asynchronous notifications is strongly recommended
};

var mapFor = function (path, pollingInterval) {
  var map = {};
  var loadMap;
  var watch;
  var status = {
    source: null,
    lastLoaded: null,
    lastError: null,
    lastErrorAt: null,
  };
  Object.defineProperty(map, "_status", { value: status });
  if (path.endsWith(".sqlite")) {
    status.source = "sqlite";
    loadMap = function () {
      updateFromSqlite(path, map, status);
    };
    watch = watchFile;
  } else if (path.startsWith("postgresql://")) {
    status.source = "postgresql";
    loadMap = function () {
      updateFromPostgres(path, map, status);
    };
    watch = function (path, loadMap) {
      return watchPostgres(path, loadMap, pollingInterval);
    };
  } else {
    status.source = "json";
    loadMap = function () {
      updateFromJson(path, map, status);
    };
    watch = watchFile;
  }
  console.log("Watching path " + path);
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
