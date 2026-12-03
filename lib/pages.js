// Responses for requests the proxy cannot pass to an Interactive Tool. The HTML page is self-contained and reflects
// nothing from the request: the only values in it are the state and a job state from Galaxy's fixed set of names.

const STATE_HEADER = "X-GxIT-Proxy-State";
const JOB_STATE_HEADER = "X-GxIT-Job-State";

// Status code, and whether the page keeps polling, for each state.
const STATES = {
  starting: { status: 503, waiting: true },
  stopping: { status: 503, waiting: true },
  unknown: { status: 503, waiting: true },
  ended: { status: 410, waiting: false },
  "not-found": { status: 404, waiting: false },
};

const messages = function (state, jobState) {
  switch (state) {
    case "starting":
      return [
        "This Interactive Tool is starting.",
        "It will open automatically when it is ready.",
      ];
    case "stopping":
      return ["This Interactive Tool is stopping.", ""];
    case "ended":
      return [
        "This Interactive Tool has ended.",
        (jobState ? `Job state: ${jobState}. ` : "") +
          "You can close this tab.",
      ];
    case "not-found":
      return ["No Interactive Tool was found at this address.", ""];
    default:
      return [
        "This Interactive Tool is starting or stopping.",
        "If it is starting, it will open automatically when it is ready.",
      ];
  }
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
const pageScript = function (messages, stateHeader, jobStateHeader, states) {
  let delay = 2000;
  let timer = null;
  const title = document.getElementById("title");
  const detail = document.getElementById("detail");
  const spinner = document.getElementById("spinner");

  const render = function (state, jobState) {
    const [titleText, detailText] = messages(state, jobState);
    title.textContent = titleText;
    detail.textContent = detailText;
    spinner.hidden = !states[state]?.waiting;
  };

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
    const state = response.headers.get(stateHeader);
    if (!state) {
      location.reload();
      return;
    }
    render(state, response.headers.get(jobStateHeader));
    if (states[state]?.waiting) {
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

const renderPage = function (state, jobState) {
  const [titleText, detailText] = messages(state, jobState);
  const waiting = STATES[state].waiting;
  const script = waiting
    ? `<script>(${pageScript.toString()})(${messages.toString()}, ${JSON.stringify(STATE_HEADER)}, ` +
      `${JSON.stringify(JOB_STATE_HEADER)}, ${JSON.stringify(STATES)});</script>` +
      `<noscript><meta http-equiv="refresh" content="10"></noscript>`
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
  p { margin: 0; color: #58607a; line-height: 1.5; }
  #spinner { width: 2.5rem; height: 2.5rem; margin: 0 auto; border-radius: 50%;
             border: 0.25rem solid #d5d9e2; border-top-color: #25537b; animation: spin 1s linear infinite; }
  #spinner[hidden] { display: none; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { #spinner { animation-duration: 3s; } }
</style>
</head>
<body>
<main>
<div id="spinner" role="status" aria-label="Waiting"${waiting ? "" : " hidden"}></div>
<h1 id="title">${escapeHtml(titleText)}</h1>
<p id="detail">${escapeHtml(detailText)}</p>
</main>
${script}
</body>
</html>
`;
};

// Writes the response for a request that could not be proxied, as HTML for browsers loading a page and as one line
// of text for everything else.
const respondNotReady = function (req, res, state, jobState) {
  const { status } = STATES[state];
  const headers = {
    [STATE_HEADER]: state,
    "Cache-Control": "no-store",
  };
  if (jobState) {
    headers[JOB_STATE_HEADER] = jobState;
  }
  if (status === 503) {
    headers["Retry-After"] = "5";
  }
  let body;
  if (req.method === "GET" && /\btext\/html\b/.test(req.headers.accept || "")) {
    headers["Content-Type"] = "text/html; charset=utf-8";
    body = renderPage(state, jobState);
  } else {
    headers["Content-Type"] = "text/plain; charset=utf-8";
    body = messages(state, jobState).filter(Boolean).join(" ") + "\n";
  }
  res.writeHead(status, headers);
  res.end(req.method === "HEAD" ? undefined : body);
};

exports.respondNotReady = respondNotReady;
exports.renderPage = renderPage;
exports.STATE_HEADER = STATE_HEADER;
exports.STATES = STATES;
