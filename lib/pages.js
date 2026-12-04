// Responses for requests the proxy cannot pass on to an Interactive Tool. The proxy knows only its session map and
// what it has proxied: a session whose target refuses connections is "starting" (the tool isn't listening yet), or
// "unresponsive" if that target has answered before (its container exited or its app crashed, and Galaxy may be
// finishing the job). A request without a session is "unavailable" (the tool was stopped or has ended, or never
// existed). The page reflects nothing from the request.

const STATE_HEADER = "X-GxIT-Proxy-State";

const STATES = {
  starting: {
    status: 503,
    waiting: true,
    title: "This Interactive Tool isn't responding yet.",
    detail:
      "It is probably still starting. This page opens it as soon as it responds.",
  },
  unresponsive: {
    status: 503,
    waiting: true,
    title: "This Interactive Tool stopped responding.",
    detail:
      "It may have crashed or been stopped. This page opens it again if it comes back.",
  },
  unavailable: {
    status: 404,
    waiting: false,
    title: "This Interactive Tool isn't running.",
    detail: "It was stopped or has ended.",
  },
};

const escapeHtml = function (text) {
  return text.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );
};

/* global document, location */
// Runs in the browser. It polls the page's own URL: a response without the state header came from the Interactive
// Tool rather than the proxy, so the tool is up and the page reloads into it.
const pageScript = function (stateHeader, states) {
  let delay = 2000;
  let timer = null;
  const title = document.getElementById("title");
  const detail = document.getElementById("detail");
  const spinner = document.getElementById("spinner");

  const schedule = function () {
    clearTimeout(timer);
    if (!document.hidden) {
      timer = setTimeout(poll, delay);
      delay = Math.min(delay * 1.5, 15000);
    }
  };

  const poll = async function () {
    let response;
    try {
      response = await fetch(location.href, {
        method: "HEAD",
        cache: "no-store",
      });
    } catch {
      schedule();
      return;
    }
    const state = states[response.headers.get(stateHeader)];
    if (!state) {
      location.reload();
      return;
    }
    title.textContent = state.title;
    detail.textContent = state.detail;
    spinner.hidden = !state.waiting;
    if (state.waiting) {
      schedule();
    }
  };

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && !spinner.hidden) {
      delay = 2000;
      poll();
    }
  });
  schedule();
};

const renderPage = function (stateName, galaxyLink) {
  const state = STATES[stateName];
  const script = state.waiting
    ? `<script>(${pageScript.toString()})(${JSON.stringify(STATE_HEADER)}, ${JSON.stringify(STATES)});</script>` +
      `<noscript><meta http-equiv="refresh" content="10"></noscript>`
    : "";
  const link = galaxyLink
    ? `<p><a href="${escapeHtml(galaxyLink)}">Back to Galaxy</a></p>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Interactive Tool</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #f5f6f8; color: #2c3143; }
  main { max-width: 32rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; font-weight: 600; margin: 1.25rem 0 0.5rem; }
  p { margin: 0 0 1rem; color: #58607a; line-height: 1.5; }
  a { color: #25537b; }
  #spinner { width: 2.5rem; height: 2.5rem; margin: 0 auto; border-radius: 50%;
             border: 0.25rem solid #d5d9e2; border-top-color: #25537b; animation: spin 1s linear infinite; }
  #spinner[hidden] { display: none; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { #spinner { animation-duration: 3s; } }
</style>
</head>
<body>
<main>
<div id="spinner" role="status" aria-label="Waiting"${state.waiting ? "" : " hidden"}></div>
<h1 id="title">${state.title}</h1>
<p id="detail">${state.detail}</p>
${link}
</main>
${script}
</body>
</html>
`;
};

// Writes the response for a request that could not be proxied, as HTML for browsers loading a page and as one line
// of text for everything else.
const respondNotReady = function (req, res, stateName, galaxyLink) {
  const state = STATES[stateName];
  const headers = {
    [STATE_HEADER]: stateName,
    "Cache-Control": "no-store",
  };
  if (state.waiting) {
    headers["Retry-After"] = "5";
  }
  let body;
  if (req.method === "GET" && /\btext\/html\b/.test(req.headers.accept || "")) {
    headers["Content-Type"] = "text/html; charset=utf-8";
    body = renderPage(stateName, galaxyLink);
  } else {
    headers["Content-Type"] = "text/plain; charset=utf-8";
    body = `${state.title} ${state.detail}\n`;
  }
  res.writeHead(state.status, headers);
  res.end(req.method === "HEAD" ? undefined : body);
};

// A WebSocket upgrade has a bare socket rather than a response, and no use for a page.
const writeSocketStatus = function (socket, stateName) {
  const { status } = STATES[stateName];
  const text = status === 404 ? "Not Found" : "Service Unavailable";
  socket.end(
    `HTTP/1.1 ${status} ${text}\r\n${STATE_HEADER}: ${stateName}\r\n` +
      "Connection: close\r\nContent-Length: 0\r\n\r\n",
  );
};

exports.respondNotReady = respondNotReady;
exports.writeSocketStatus = writeSocketStatus;
exports.renderPage = renderPage;
exports.STATE_HEADER = STATE_HEADER;
