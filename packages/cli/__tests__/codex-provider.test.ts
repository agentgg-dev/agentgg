import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { diagnoseScanError } from "../src/diagnostics.js";
import { codexObject } from "../src/providers/codex-session.js";
import { UsageMeter } from "../src/usage-meter.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

// Exercise the actual stdio protocol without a CLI installation or workspace subscription.
function mockCli(accountType: string, answer = '{"value":"reviewed"}') {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    kill: vi.fn(() => stdout.end()),
  });
  const requests: string[] = [];
  const emit = (message: unknown) => stdout.write(`${JSON.stringify(message)}\n`);
  const onThreadStart = vi.fn();
  const onToolResponse = vi.fn();
  createInterface({ input: stdin }).on("line", (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (method) requests.push(method);
    switch (method) {
      case "initialize":
        emit({ id, result: {} });
        break;
      case "account/read":
        emit({ id, result: { account: { type: accountType } } });
        break;
      case "config/read":
        emit({ id, result: { config: { mcp_servers: { external: {} } } } });
        break;
      case "thread/start":
        onThreadStart(params);
        emit({ id, result: { model: "workspace-model", thread: { id: "thread" } } });
        break;
      case "turn/start":
        emit({ id, result: {} });
        emit({
          id: 91,
          method: "item/tool/call",
          params: { callId: "read-1", tool: "Read", arguments: { path: "main.js" } },
        });
        break;
      default:
        if (id !== 91) break;
        onToolResponse(result);
        emit({
          method: "thread/tokenUsage/updated",
          params: {
            tokenUsage: { total: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 } },
          },
        });
        emit({
          method: "item/completed",
          params: { item: { type: "agentMessage", phase: "final_answer", text: answer } },
        });
        emit({ method: "turn/completed", params: { turn: { status: "completed" } } });
    }
  });
  vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => child.emit("spawn"));
    return child as unknown as ChildProcess;
  });
  return { requests, onThreadStart, onToolResponse };
}

const schema = z.object({ value: z.string() });
const tools = {
  Read: { parameters: z.object({ path: z.string() }), execute: () => "source text" },
};

it("requires workspace auth before sending a scan prompt, even with API keys in the environment", async () => {
  const cli = mockCli("apiKey");
  vi.stubEnv("OPENAI_API_KEY", "test-api-key");
  vi.stubEnv("CODEX_API_KEY", "test-codex-key");
  const error = await codexObject("review", schema, {}).catch((err) => err);
  expect(diagnoseScanError(error)?.fatal).toBe(true);
  expect(error.message).toMatch(/codex login/);
  expect(cli.requests).not.toContain("thread/start");
  const [, , opts] = vi.mocked(spawn).mock.calls[0];
  expect(opts?.env).not.toHaveProperty("OPENAI_API_KEY");
  expect(opts?.env).not.toHaveProperty("CODEX_API_KEY");
});

it("dispatches file reads, validates the final answer, and meters the workspace-selected model", async () => {
  const cli = mockCli("chatgpt");
  const meter = new UsageMeter("", "codex");
  const record = vi.spyOn(meter, "record").mockImplementation(() => {});
  await expect(codexObject("review", schema, { tools, maxToolCalls: 1, meter })).resolves.toEqual({
    value: "reviewed",
  });
  const [thread] = cli.onThreadStart.mock.calls[0];
  expect(thread).toMatchObject({
    ephemeral: true,
    environments: [],
    sandbox: "read-only",
    config: { mcp_servers: { external: { enabled: false } } },
  });
  expect(thread).not.toHaveProperty("model");
  expect(cli.onToolResponse).toHaveBeenCalledWith({
    success: true,
    contentItems: [{ type: "inputText", text: "source text" }],
  });
  expect(record).toHaveBeenCalledWith(
    { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 },
    "workspace-model",
  );
});

it("fails a malformed completion instead of recording a clean scan", async () => {
  mockCli("chatgpt", "{}");
  await expect(codexObject("review", schema, { tools, maxToolCalls: 1 })).rejects.toThrow();
});
