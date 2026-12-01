import { describe, expect, test } from "bun:test";
import { COMMENT_MARKER, run, type Deps } from "../src/run";

const HOOK = "https://mcp.capturebatch.com/hooks/collections/tok_secret123";
const RUN_URL = "https://app.capturebatch.com/runs/r1";
const COMPARE_URL = "https://app.capturebatch.com/compare/r1";

type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

interface Call {
  url: string;
  method: string;
  body?: string;
  headers?: Record<string, string>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function harness(inputs: Record<string, string>, handlers: Handler[], extraEnv: Record<string, string> = {}, files: Record<string, string> = {}) {
  let clock = 1_000_000;
  const calls: Call[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const written: Record<string, string> = {};
  const env: Record<string, string> = { GITHUB_OUTPUT: "/out", GITHUB_STEP_SUMMARY: "/summary", ...extraEnv };
  const defaults: Record<string, string> = { "hook-url": HOOK, label: "", wait: "true", "timeout-minutes": "20", "fail-on-change": "false", "comment-on-pr": "false", "github-token": "ghs_token" };
  for (const [k, v] of Object.entries({ ...defaults, ...inputs })) env[`INPUT_${k.toUpperCase()}`] = v;
  let index = 0;
  const deps: Deps = {
    env,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined, headers: init?.headers as Record<string, string> | undefined });
      const handler = handlers[index++];
      if (!handler) throw new Error(`unexpected fetch ${url}`);
      return handler(url, init);
    }) as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    log: (line) => logs.push(line),
    appendFile: (path, data) => {
      written[path] = (written[path] ?? "") + data;
    },
    readFile: (path) => {
      if (!(path in files)) throw new Error("missing");
      return files[path];
    },
  };
  const outputs = () => {
    const result: Record<string, string> = {};
    const re = /^([\w-]+)<<(ghadelimiter_[\w-]+)\n([\s\S]*?)\n\2\n/gm;
    for (const m of (written["/out"] ?? "").matchAll(re)) result[m[1]] = m[3];
    return result;
  };
  return { deps, calls, logs, sleeps, written, outputs, handlersUsed: () => index };
}

const started = () => json(202, { runId: "r1", status: "queued", runUrl: RUN_URL, statusUrl: `${HOOK}/runs/r1` });
const running = () => json(200, { runId: "r1", status: "running", total: 4, succeeded: 1, failed: 0, changed: 0, createdAt: "2026-12-01T00:00:00Z", runUrl: RUN_URL });
const completedWith = (changed: number) => () =>
  json(200, { runId: "r1", status: "completed", total: 4, succeeded: 3, failed: 1, changed, createdAt: "2026-12-01T00:00:00Z", finishedAt: "2026-12-01T00:02:00Z", runUrl: RUN_URL, compareUrl: COMPARE_URL });
const completed = completedWith(2);

function allText(h: ReturnType<typeof harness>): string {
  return [...h.logs, ...Object.values(h.written)].join("\n");
}

function assertHookNeverPrinted(h: ReturnType<typeof harness>) {
  const nonMask = h.logs.filter((l) => !l.startsWith("::add-mask::"));
  for (const line of [...nonMask, ...Object.values(h.written)]) {
    expect(line).not.toContain("tok_secret123");
  }
}

describe("start, poll and complete", () => {
  test("starts a run, polls with backoff until completed and writes outputs and summary", async () => {
    const h = harness({ label: "after release" }, [started, running, running, completed]);
    const code = await run(h.deps);
    expect(code).toBe(0);
    expect(h.calls[0]).toMatchObject({ url: `${HOOK}/runs`, method: "POST", body: JSON.stringify({ label: "after release" }) });
    expect(h.calls.slice(1).map((c) => c.url)).toEqual([`${HOOK}/runs/r1`, `${HOOK}/runs/r1`, `${HOOK}/runs/r1`]);
    expect(h.sleeps).toEqual([5000, 7500, 11250]);
    expect(h.outputs()).toEqual({ "run-id": "r1", status: "completed", changed: "2", "run-url": RUN_URL, "compare-url": COMPARE_URL });
    const summary = h.written["/summary"];
    expect(summary).toContain("### CaptureBatch Release Evidence");
    expect(summary).toContain("**Label:** after release");
    expect(summary).toContain("| Total | Succeeded | Failed | Changed |");
    expect(summary).toContain("| 4 | 3 | 1 | 2 |");
    expect(summary).toContain(`[Open run](${RUN_URL})`);
    expect(summary).toContain(`[Compare and evidence pack](${COMPARE_URL})`);
    assertHookNeverPrinted(h);
  });

  test("sends an empty JSON body when no label is set", async () => {
    const h = harness({}, [started, completed]);
    expect(await run(h.deps)).toBe(0);
    expect(h.calls[0].body).toBe("{}");
  });

  test("backoff is capped at 30 seconds", async () => {
    const handlers = [started, ...Array.from({ length: 8 }, () => running), completed];
    const h = harness({}, handlers);
    expect(await run(h.deps)).toBe(0);
    expect(Math.max(...h.sleeps)).toBe(30000);
  });

  test("retries transient status errors", async () => {
    const h = harness({}, [started, () => json(502, {}), () => { throw new TypeError("fetch failed"); }, completed]);
    expect(await run(h.deps)).toBe(0);
    expect(h.outputs().status).toBe("completed");
  });

  test("wait false returns right after starting", async () => {
    const h = harness({ wait: "false" }, [started]);
    expect(await run(h.deps)).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.outputs()).toEqual({ "run-id": "r1", status: "queued", changed: "", "run-url": RUN_URL, "compare-url": "" });
    expect(h.written["/summary"]).toContain("not waiting for completion");
  });

  test("fail-on-change fails when pages changed", async () => {
    const h = harness({ "fail-on-change": "true" }, [started, completedWith(3)]);
    expect(await run(h.deps)).toBe(1);
    expect(h.logs).toContain("::error::3 page(s) changed compared with the previous run.");
    expect(h.outputs().changed).toBe("3");
  });

  test("fail-on-change passes when nothing changed", async () => {
    const h = harness({ "fail-on-change": "true" }, [started, completedWith(0)]);
    expect(await run(h.deps)).toBe(0);
  });
});

describe("409 and 429", () => {
  test("409 follows the run already in progress", async () => {
    const h = harness({}, [() => json(409, { error: "run_in_progress", runId: "r1" }), completed]);
    expect(await run(h.deps)).toBe(0);
    expect(h.calls[1].url).toBe(`${HOOK}/runs/r1`);
    expect(h.outputs()["run-id"]).toBe("r1");
    expect(h.logs.some((l) => l.includes("already in progress"))).toBe(true);
  });

  test("429 waits retryAfterSeconds once and retries", async () => {
    const h = harness({}, [() => json(429, { error: "too_soon", retryAfterSeconds: 42 }), started, completed]);
    expect(await run(h.deps)).toBe(0);
    expect(h.sleeps[0]).toBe(42000);
    expect(h.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  test("a second 429 fails", async () => {
    const tooSoon = () => json(429, { error: "too_soon", retryAfterSeconds: 5 });
    const h = harness({}, [tooSoon, tooSoon]);
    expect(await run(h.deps)).toBe(1);
    expect(h.logs.some((l) => l.startsWith("::error::CaptureBatch is still rate limiting"))).toBe(true);
  });

  test("429 longer than the timeout fails without waiting", async () => {
    const h = harness({ "timeout-minutes": "1" }, [() => json(429, { error: "too_soon", retryAfterSeconds: 600 })]);
    expect(await run(h.deps)).toBe(1);
    expect(h.sleeps).toEqual([]);
  });
});

describe("errors", () => {
  test("404 fails with a clear message", async () => {
    const h = harness({}, [() => json(404, { error: "not_found" })]);
    expect(await run(h.deps)).toBe(1);
    expect(h.logs.some((l) => l.startsWith("::error::CaptureBatch did not find this run hook"))).toBe(true);
    assertHookNeverPrinted(h);
  });

  test("403 fails with the server message", async () => {
    const h = harness({}, [() => json(403, { error: "not_allowed", message: "Run hooks need an active plan" })]);
    expect(await run(h.deps)).toBe(1);
    expect(h.logs).toContain("::error::CaptureBatch refused the run: Run hooks need an active plan.");
  });

  test("404 while polling fails", async () => {
    const h = harness({}, [started, () => json(404, { error: "not_found" })]);
    expect(await run(h.deps)).toBe(1);
    expect(h.logs.some((l) => l.startsWith("::error::CaptureBatch did not find"))).toBe(true);
  });

  test("400 fails", async () => {
    const h = harness({}, [() => json(400, { error: "bad_request" })]);
    expect(await run(h.deps)).toBe(1);
    expect(h.logs.some((l) => l.startsWith("::error::CaptureBatch rejected the request"))).toBe(true);
  });

  test("missing hook-url fails before any request", async () => {
    const h = harness({ "hook-url": "" }, []);
    expect(await run(h.deps)).toBe(1);
    expect(h.calls).toHaveLength(0);
  });

  test("non-https hook-url fails", async () => {
    const h = harness({ "hook-url": "http://mcp.capturebatch.com/hooks/collections/tok_secret123" }, []);
    expect(await run(h.deps)).toBe(1);
    expect(h.calls).toHaveLength(0);
    assertHookNeverPrinted(h);
  });

  test("label longer than 60 characters fails", async () => {
    const h = harness({ label: "x".repeat(61) }, []);
    expect(await run(h.deps)).toBe(1);
    expect(h.calls).toHaveLength(0);
  });

  test("network failure on start fails without leaking the URL", async () => {
    const h = harness({}, [() => { throw new TypeError(`fetch failed ${HOOK}`); }]);
    expect(await run(h.deps)).toBe(1);
    assertHookNeverPrinted(h);
  });
});

describe("timeout", () => {
  test("stops polling at the deadline, writes outputs and fails", async () => {
    const handlers = Array.from({ length: 100 }, (_, i) => (i === 0 ? started : running));
    const h = harness({ "timeout-minutes": "1" }, handlers);
    expect(await run(h.deps)).toBe(1);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(60000);
    expect(h.outputs()).toMatchObject({ "run-id": "r1", status: "running", changed: "" });
    expect(h.written["/summary"]).toContain("still running after 1 min");
    expect(h.logs.some((l) => l.startsWith("::error::CaptureBatch run r1 did not finish within 1 minutes"))).toBe(true);
  });
});

describe("masking", () => {
  test("masks the hook URL and the github token first", async () => {
    const h = harness({}, [started, completed]);
    await run(h.deps);
    expect(h.logs[0]).toBe(`::add-mask::${HOOK}`);
    expect(h.logs).toContain("::add-mask::ghs_token");
    assertHookNeverPrinted(h);
    expect(allText(h).split("tok_secret123").length - 1).toBe(h.logs.filter((l) => l.startsWith("::add-mask::") && l.includes("tok_secret123")).length);
  });

  test("masks a hook URL with a trailing slash in both forms", async () => {
    const h = harness({ "hook-url": `${HOOK}/` }, [started, completed]);
    expect(await run(h.deps)).toBe(0);
    expect(h.logs).toContain(`::add-mask::${HOOK}/`);
    expect(h.logs).toContain(`::add-mask::${HOOK}`);
    expect(h.calls[0].url).toBe(`${HOOK}/runs`);
  });

  test("accepts the address as the app shows it, ending in /runs", async () => {
    const h = harness({ "hook-url": `${HOOK}/runs` }, [started, completed]);
    expect(await run(h.deps)).toBe(0);
    expect(h.calls[0].url).toBe(`${HOOK}/runs`);
    expect(h.calls[1].url).toBe(`${HOOK}/runs/r1`);
  });
});

describe("pull request comment", () => {
  const prEnv = { GITHUB_EVENT_PATH: "/event.json", GITHUB_REPOSITORY: "acme/site", GITHUB_API_URL: "https://api.github.com" };
  const prFiles = { "/event.json": JSON.stringify({ pull_request: { number: 7 } }) };

  test("creates a comment when none exists", async () => {
    const h = harness({ "comment-on-pr": "true" }, [started, completed, () => json(200, [{ id: 1, body: "hello" }]), () => json(201, { id: 99 })], prEnv, prFiles);
    expect(await run(h.deps)).toBe(0);
    expect(h.calls[2].url).toBe("https://api.github.com/repos/acme/site/issues/7/comments?per_page=100&page=1");
    expect(h.calls[3]).toMatchObject({ url: "https://api.github.com/repos/acme/site/issues/7/comments", method: "POST" });
    expect(h.calls[3].headers?.authorization).toBe("Bearer ghs_token");
    const body = JSON.parse(h.calls[3].body ?? "{}").body as string;
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain("| 4 | 3 | 1 | 2 |");
    expect(body).not.toContain("tok_secret123");
    expect(h.logs).toContain("Pull request comment created.");
  });

  test("updates the existing comment", async () => {
    const existing = [{ id: 5, body: "other" }, { id: 6, body: `${COMMENT_MARKER}\nold` }];
    const h = harness({ "comment-on-pr": "true" }, [started, completed, () => json(200, existing), () => json(200, { id: 6 })], prEnv, prFiles);
    expect(await run(h.deps)).toBe(0);
    expect(h.calls[3]).toMatchObject({ url: "https://api.github.com/repos/acme/site/issues/comments/6", method: "PATCH" });
    expect(h.logs).toContain("Pull request comment updated.");
  });

  test("skips with a warning outside pull requests", async () => {
    const h = harness({ "comment-on-pr": "true" }, [started, completed], { GITHUB_REPOSITORY: "acme/site" });
    expect(await run(h.deps)).toBe(0);
    expect(h.calls).toHaveLength(2);
    expect(h.logs.some((l) => l.startsWith("::warning::comment-on-pr is enabled but this workflow run is not for a pull request"))).toBe(true);
  });

  test("a failed comment is a warning, not a failure", async () => {
    const h = harness({ "comment-on-pr": "true" }, [started, completed, () => json(403, { message: "Resource not accessible" })], prEnv, prFiles);
    expect(await run(h.deps)).toBe(0);
    expect(h.logs.some((l) => l.startsWith("::warning::Could not post the pull request comment (HTTP 403)"))).toBe(true);
  });

  test("does not comment when comment-on-pr is false", async () => {
    const h = harness({}, [started, completed], prEnv, prFiles);
    expect(await run(h.deps)).toBe(0);
    expect(h.calls).toHaveLength(2);
  });
});
