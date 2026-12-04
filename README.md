# A dynamic configurable reverse proxy for use within Galaxy

## Invoking

This project can be invoked from ``lib/main.js`` script in the source or
installed and invoked through its [published package](https://www.npmjs.com/package/@galaxyproject/gx-it-proxy) via npm or npx.

```console
$ npx @galaxyproject/gx-it-proxy --version
$ npx @galaxyproject/gx-it-proxy --sessions test.sqlite --port 8001  # use SQLite
$ npx @galaxyproject/gx-it-proxy --sessions test.json --port 8001    # use a JSON file
$ npx @galaxyproject/gx-it-proxy --sessions postgresql:///galaxy?host=/var/run/postgresql --port 8001  # use PostgreSQL
```

## Double Proxy

To double-proxy (e.g. from Galaxy to a remote proxy that proxies to the application):

```console
host1$ ./lib/main.js --sessions test.sqlite --forwardIP host2 --forwardPort 8001
host2$ ./lib/main.js --port 8001
```

## Sessions

The proxy loads sessions from the file or database passed with the `--sessions`
option. SQLite and JSON files are watched and reloaded on every change.
PostgreSQL databases are polled every five seconds by default. The polling
interval can be configured via the `--pollingInterval` option (in ms).

Faster updates for PostgreSQL databases are possible via
[PostgreSQL asynchronous notifications](https://www.postgresql.org/docs/16/libpq-notify.html).
To enable them, create a PostgreSQL trigger that sends a
NOTIFY message to the channel `gxitproxy` every time the table `gxitproxy`
changes. 

```SQL
CREATE OR REPLACE FUNCTION notify_gxitproxy()
RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('gxitproxy', 'Table "gxitproxy" changed');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER gxitproxy_notify
AFTER INSERT OR UPDATE OR DELETE ON gxitproxy
FOR EACH ROW EXECUTE FUNCTION notify_gxitproxy();
```

Although it is possible to disable polling using `--pollingInterval 0`, it is
strongly discouraged, as the delivery of asynchronous notifications is not
guaranteed.

## Unreachable Interactive Tools

When the proxy can't pass a request on, it says why instead of returning a bare
502. It knows only its session map, and never asks Galaxy. Browsers loading a
page get an HTML page. All other requests get one line of plain text, and
WebSocket upgrades get only a status line. Every such response carries an
`X-GxIT-Proxy-State` header, which responses from an Interactive Tool never
have:

| `X-GxIT-Proxy-State` | status | meaning |
|---|---|---|
| `starting` | 503 | There is a session, but its target refuses the connection (or has no host yet), and hasn't answered before: the tool isn't listening yet. The page polls and opens the tool once it answers. |
| `unresponsive` | 503 | There is a session whose target answered before, but now refuses the connection: its container exited or its app crashed, and Galaxy may be finishing the job. The page keeps polling, opens the tool if it comes back, and says it isn't running once Galaxy removes the session. The proxy remembers which targets answered only in memory, so after a restart it says `starting` instead. |
| `unavailable` | 404 | There is no session for this key and token. The tool was stopped or has ended, or never existed. |

Galaxy adds a session before it hands the Interactive Tool's URL to anyone, but
the proxy may not have loaded it yet. A request without a session therefore
waits for one to appear before it is answered with `unavailable`: for
PostgreSQL, which is polled, up to the polling interval plus one second; for
sqlite and JSON files, which are watched, one second (three for sqlite on
macOS, where the file is polled every two seconds).

`--galaxyLink <url>` adds a "Back to Galaxy" link to the page. The proxy never
requests this URL.
