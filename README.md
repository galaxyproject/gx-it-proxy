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

## Unavailable Interactive Tools

When a request can't be proxied (there is no session for it, or its target
refuses the connection), the proxy responds with the Interactive Tool's state
instead of a bare error. Browsers loading a page get an HTML page. While the
tool is starting or stopping, that page shows a spinner and opens the tool
once it answers. All other requests get one line of plain text. Every such
response carries an `X-GxIT-Proxy-State` header, which responses from an
Interactive Tool itself never have:

| `X-GxIT-Proxy-State` | status | meaning |
|---|---|---|
| `starting` | 503 | Galaxy has the tool's job queued or running. If the proxy has its session, the tool isn't listening yet. |
| `stopping` | 503 | The tool was stopped, or its job is being stopped or deleted. |
| `ended` | 410 | The tool's job has ended. `X-GxIT-Job-State` gives the job's state. |
| `not-found` | 404 | Galaxy has no Interactive Tool with this key and token. |
| `unknown` | 503 | Galaxy could not be asked (see `--galaxyUrl`), so the tool may be starting or stopping. |

503 responses include `Retry-After: 5`.

The proxy asks Galaxy for the state through Galaxy's
`/api/entry_points/{key}/proxy_state` API, which is new in Galaxy 27.0. To
enable this, pass `--galaxyUrl`, preferably as an address internal to the
deployment:

```console
$ npx @galaxyproject/gx-it-proxy --sessions test.sqlite --port 8001 --galaxyUrl http://localhost:8080
```

Don't set `--galaxyUrl` for Galaxy versions older than 27.0: every lookup
would fail and be logged, and the state would still be `unknown`. Answers are
cached for five seconds per Interactive Tool.

## Health

`GET /_gx_it_proxy/health`, on any host, is handled by the proxy itself and
never proxied. It returns JSON for monitoring:

```json
{
  "status": "ok",
  "version": "0.2.3",
  "uptime_s": 3600,
  "sessions": 12,
  "map": {"source": "postgresql", "last_loaded": "2026-12-03T12:00:00.000Z", "age_s": 2, "last_error": null, "last_error_at": null},
  "galaxy": {"url_configured": true, "last_ok": "2026-12-03T11:59:58.000Z", "last_error": null, "last_error_at": null}
}
```

The status is `503` and `"status": "stale"` when the last attempt to load
sessions failed. For PostgreSQL with polling enabled, it is also stale when
sessions haven't loaded for three polling intervals (and at least 30 seconds).
A failed load keeps the previous sessions. Errors are reported by name or
code only, never by message, since messages can carry database hosts or users.
Failed Galaxy lookups are reported but don't make the proxy stale.
