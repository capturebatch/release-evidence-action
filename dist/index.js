// src/run.ts
import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
var COMMENT_MARKER = "<!-- capturebatch-release-evidence -->";
var LABEL_MAX = 60;
var POLL_START_MS = 5000;
var POLL_MAX_MS = 30000;
var POLL_FACTOR = 1.5;

class ActionError extends Error {
}
function defaultDeps() {
  return {
    env: process.env,
    fetch: globalThis.fetch.bind(globalThis),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: (line) => process.stdout.write(`${line}
`),
    appendFile: (path, data) => appendFileSync(path, data, "utf8"),
    readFile: (path) => readFileSync(path, "utf8")
  };
}
function escapeCommandData(value) {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

class Io {
  deps;
  constructor(deps) {
    this.deps = deps;
  }
  input(name) {
    const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
    return (this.deps.env[key] ?? "").trim();
  }
  boolInput(name, fallback) {
    const raw = this.input(name).toLowerCase();
    if (raw === "")
      return fallback;
    if (["true", "yes", "1", "on"].includes(raw))
      return true;
    if (["false", "no", "0", "off"].includes(raw))
      return false;
    throw new ActionError(`Input "${name}" must be true or false.`);
  }
  mask(value) {
    if (value)
      this.deps.log(`::add-mask::${escapeCommandData(value)}`);
  }
  info(message) {
    this.deps.log(message);
  }
  warning(message) {
    this.deps.log(`::warning::${escapeCommandData(message)}`);
  }
  error(message) {
    this.deps.log(`::error::${escapeCommandData(message)}`);
  }
  setOutput(name, value) {
    const file = this.deps.env.GITHUB_OUTPUT;
    if (!file) {
      this.deps.log(`${name}=${value}`);
      return;
    }
    const delimiter = `ghadelimiter_${randomUUID()}`;
    this.deps.appendFile(file, `${name}<<${delimiter}
${value}
${delimiter}
`);
  }
  summary(markdown) {
    const file = this.deps.env.GITHUB_STEP_SUMMARY;
    if (file)
      this.deps.appendFile(file, markdown);
  }
}
function parseHookUrl(raw) {
  if (!raw)
    throw new ActionError('Input "hook-url" is required. Pass it from a secret, for example secrets.CAPTUREBATCH_HOOK_URL.');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ActionError('Input "hook-url" is not a valid URL. Copy the Run hook URL from your collection in the CaptureBatch account app.');
  }
  if (url.protocol !== "https:")
    throw new ActionError('Input "hook-url" must start with https://.');
  return raw.replace(/\/+$/, "").replace(/\/runs$/, "");
}
function parseTimeout(raw) {
  if (raw === "")
    return 20;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0)
    throw new ActionError('Input "timeout-minutes" must be a positive number.');
  return minutes;
}
async function readJson(response) {
  try {
    const body = await response.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}
function str(value) {
  return typeof value === "string" && value !== "" ? value : undefined;
}
function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function toState(body, fallbackId) {
  const runId = str(body.runId) ?? fallbackId;
  if (!runId)
    throw new ActionError("CaptureBatch returned a response without a run ID.");
  const status = body.status === "running" || body.status === "completed" ? body.status : "queued";
  return {
    runId,
    status,
    total: num(body.total),
    succeeded: num(body.succeeded),
    failed: num(body.failed),
    changed: num(body.changed),
    createdAt: str(body.createdAt),
    finishedAt: str(body.finishedAt),
    runUrl: str(body.runUrl),
    compareUrl: str(body.compareUrl)
  };
}
function notFound() {
  return new ActionError("CaptureBatch did not find this run hook. Check the CAPTUREBATCH_HOOK_URL secret; the hook may have been regenerated or the collection deleted.");
}
async function startRun(deps, io, hookUrl, label, deadline) {
  const body = label ? JSON.stringify({ label }) : "{}";
  for (let attempt = 0;attempt < 2; attempt++) {
    let response;
    try {
      response = await deps.fetch(`${hookUrl}/runs`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "capturebatch-release-evidence-action" },
        body
      });
    } catch {
      throw new ActionError("Could not reach CaptureBatch to start the run.");
    }
    const json = await readJson(response);
    if (response.status === 202 || response.status === 200 || response.status === 201)
      return toState(json);
    if (response.status === 409 && str(json.runId)) {
      io.info(`A run is already in progress for this collection; following run ${json.runId}.`);
      return toState({ ...json, status: "running" });
    }
    if (response.status === 429 && attempt === 0) {
      const seconds = Math.max(1, Math.ceil(num(json.retryAfterSeconds) ?? 60));
      if (deps.now() + seconds * 1000 > deadline) {
        throw new ActionError(`CaptureBatch asked to wait ${seconds}s before the next run, which is longer than timeout-minutes allows.`);
      }
      io.info(`CaptureBatch asked to wait ${seconds}s before starting another run; retrying once.`);
      await deps.sleep(seconds * 1000);
      continue;
    }
    if (response.status === 429)
      throw new ActionError("CaptureBatch is still rate limiting runs for this collection. Try again later.");
    if (response.status === 404)
      throw notFound();
    if (response.status === 403) {
      throw new ActionError(`CaptureBatch refused the run: ${str(json.message) ?? "this account cannot start runs right now"}.`);
    }
    if (response.status === 400) {
      throw new ActionError(`CaptureBatch rejected the request: ${str(json.message) ?? str(json.error) ?? "bad request"}. Check that label is at most ${LABEL_MAX} characters.`);
    }
    throw new ActionError(`CaptureBatch returned HTTP ${response.status} when starting the run.`);
  }
  throw new ActionError("CaptureBatch could not start the run.");
}
async function pollRun(deps, io, hookUrl, start, deadline) {
  const statusUrl = `${hookUrl}/runs/${encodeURIComponent(start.runId)}`;
  let state = start;
  let delay = POLL_START_MS;
  while (true) {
    const remaining = deadline - deps.now();
    if (remaining <= 0)
      return { state, timedOut: true };
    await deps.sleep(Math.min(delay, remaining));
    delay = Math.min(POLL_MAX_MS, Math.round(delay * POLL_FACTOR));
    let response;
    try {
      response = await deps.fetch(statusUrl, { headers: { "user-agent": "capturebatch-release-evidence-action" } });
    } catch {
      io.info("Could not reach CaptureBatch; retrying.");
      continue;
    }
    if (response.status === 404)
      throw notFound();
    if (response.status === 403) {
      const json = await readJson(response);
      throw new ActionError(`CaptureBatch refused the status request: ${str(json.message) ?? "not allowed"}.`);
    }
    if (!response.ok) {
      io.info(`CaptureBatch returned HTTP ${response.status} for the run status; retrying.`);
      continue;
    }
    const next = toState(await readJson(response), state.runId);
    state = { ...state, ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) };
    if (state.total !== undefined) {
      io.info(`Run ${state.runId}: ${state.status}, ${state.succeeded ?? 0}/${state.total} captured, ${state.failed ?? 0} failed.`);
    } else {
      io.info(`Run ${state.runId}: ${state.status}.`);
    }
    if (state.status === "completed")
      return { state, timedOut: false };
  }
}
function cell(value) {
  return value === undefined ? "–" : String(value);
}
function escapeMarkdown(text) {
  return text.replace(/[\\`*_{}[\]()#+!|<>]/g, (c) => `\\${c}`);
}
function renderSummary(state, label, note) {
  const lines = ["### CaptureBatch Release Evidence", ""];
  if (label)
    lines.push(`**Label:** ${escapeMarkdown(label)}`, "");
  lines.push(`**Status:** ${state.status}${note ? ` (${note})` : ""}`, "");
  lines.push("| Total | Succeeded | Failed | Changed |", "| ---: | ---: | ---: | ---: |");
  lines.push(`| ${cell(state.total)} | ${cell(state.succeeded)} | ${cell(state.failed)} | ${cell(state.changed)} |`, "");
  const links = [];
  if (state.runUrl)
    links.push(`[Open run](${state.runUrl})`);
  if (state.compareUrl)
    links.push(`[Compare and evidence pack](${state.compareUrl})`);
  if (links.length)
    lines.push(links.join(" · "), "");
  return `${lines.join(`
`)}
`;
}
function pullRequestNumber(deps) {
  const path = deps.env.GITHUB_EVENT_PATH;
  if (!path)
    return;
  try {
    const event = JSON.parse(deps.readFile(path));
    const pr = event?.pull_request?.number ?? (event?.issue?.pull_request ? event.issue.number : undefined);
    return typeof pr === "number" ? pr : undefined;
  } catch {
    return;
  }
}
async function upsertPrComment(deps, io, token, body) {
  const number = pullRequestNumber(deps);
  const repo = deps.env.GITHUB_REPOSITORY;
  if (!number || !repo) {
    io.warning("comment-on-pr is enabled but this workflow run is not for a pull request; skipping the comment.");
    return "skipped";
  }
  if (!token) {
    io.warning("comment-on-pr is enabled but github-token is empty; skipping the comment.");
    return "skipped";
  }
  const api = (deps.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": "capturebatch-release-evidence-action",
    "x-github-api-version": "2022-11-28"
  };
  const fullBody = `${COMMENT_MARKER}
${body}`;
  try {
    let existingId;
    for (let page = 1;page <= 10 && existingId === undefined; page++) {
      const list = await deps.fetch(`${api}/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`, { headers });
      if (!list.ok)
        throw new Error(`HTTP ${list.status}`);
      const comments = await list.json();
      existingId = comments.find((c) => typeof c.body === "string" && c.body.includes(COMMENT_MARKER))?.id;
      if (comments.length < 100)
        break;
    }
    const response = existingId ? await deps.fetch(`${api}/repos/${repo}/issues/comments/${existingId}`, { method: "PATCH", headers, body: JSON.stringify({ body: fullBody }) }) : await deps.fetch(`${api}/repos/${repo}/issues/${number}/comments`, { method: "POST", headers, body: JSON.stringify({ body: fullBody }) });
    if (!response.ok)
      throw new Error(`HTTP ${response.status}`);
    return existingId ? "updated" : "created";
  } catch (error) {
    io.warning(`Could not post the pull request comment (${error instanceof Error ? error.message : "unknown error"}). Check that the job has pull-requests: write permission.`);
    return "skipped";
  }
}
function writeOutputs(io, state) {
  io.setOutput("run-id", state.runId);
  io.setOutput("status", state.status);
  io.setOutput("changed", state.status === "completed" && state.changed !== undefined ? String(state.changed) : "");
  io.setOutput("run-url", state.runUrl ?? "");
  io.setOutput("compare-url", state.compareUrl ?? "");
}
async function run(deps = defaultDeps()) {
  const io = new Io(deps);
  const rawHook = io.input("hook-url");
  io.mask(rawHook);
  try {
    const hookUrl = parseHookUrl(rawHook);
    if (hookUrl !== rawHook)
      io.mask(hookUrl);
    const token = io.input("github-token");
    io.mask(token);
    const label = io.input("label");
    if (label.length > LABEL_MAX)
      throw new ActionError(`Input "label" must be at most ${LABEL_MAX} characters.`);
    const wait = io.boolInput("wait", true);
    const timeoutMinutes = parseTimeout(io.input("timeout-minutes"));
    const failOnChange = io.boolInput("fail-on-change", false);
    const commentOnPr = io.boolInput("comment-on-pr", false);
    const deadline = deps.now() + timeoutMinutes * 60000;
    const started = await startRun(deps, io, hookUrl, label, deadline);
    io.info(`CaptureBatch run ${started.runId} started.`);
    let state = started;
    let timedOut = false;
    if (wait) {
      const result = await pollRun(deps, io, hookUrl, started, deadline);
      state = result.state;
      timedOut = result.timedOut;
    }
    writeOutputs(io, state);
    const note = timedOut ? `still ${state.status} after ${timeoutMinutes} min` : wait ? undefined : "not waiting for completion";
    const summary = renderSummary(state, label, note);
    io.summary(summary);
    if (commentOnPr) {
      const outcome = await upsertPrComment(deps, io, token, summary);
      if (outcome !== "skipped")
        io.info(`Pull request comment ${outcome}.`);
    }
    if (timedOut) {
      io.error(`CaptureBatch run ${state.runId} did not finish within ${timeoutMinutes} minutes. It keeps running; open the run in the CaptureBatch app.`);
      return 1;
    }
    if (failOnChange && state.status === "completed" && (state.changed ?? 0) > 0) {
      io.error(`${state.changed} page(s) changed compared with the previous run.`);
      return 1;
    }
    return 0;
  } catch (error) {
    const message = error instanceof ActionError ? error.message : `Unexpected error while running the CaptureBatch action: ${error instanceof Error ? error.message : String(error)}`;
    io.error(rawHook ? message.split(rawHook).join("***") : message);
    return 1;
  }
}

// src/index.ts
run().then((code) => {
  process.exitCode = code;
}, () => {
  process.stdout.write(`::error::Unexpected error while running the CaptureBatch action.
`);
  process.exitCode = 1;
});
