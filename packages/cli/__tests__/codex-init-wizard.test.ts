import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadUserConfig } from "@agentgg/core";
import { select } from "@inquirer/prompts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runInit } from "../src/commands/init.js";
import { codexModule } from "../src/providers/codex.js";

vi.mock("@inquirer/prompts", async (original) => ({
  ...(await original<typeof import("@inquirer/prompts")>()),
  select: vi.fn(),
}));

let env: { AGENTGG_HOME: string };
beforeEach(() => {
  env = { AGENTGG_HOME: mkdtempSync(join(tmpdir(), "agentgg-codex-setup-")) };
  vi.mocked(select).mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(env.AGENTGG_HOME, { recursive: true, force: true });
});

function stubTerminal(isTTY: boolean) {
  vi.spyOn(process, "stdin", "get").mockReturnValue(
    Object.create(process.stdin, { isTTY: { value: isTTY } }),
  );
  vi.spyOn(process, "stdout", "get").mockReturnValue(
    Object.create(process.stdout, { isTTY: { value: isTTY } }),
  );
}

it.each([
  true,
  false,
])("offers both Codex pickers in a terminal (explicit provider: %s)", async (explicitProvider) => {
  stubTerminal(true);
  vi.spyOn(codexModule, "listModels").mockResolvedValue(["gpt-6.2-astra"]);
  const picker = vi.mocked(select);
  if (!explicitProvider) picker.mockResolvedValueOnce("codex");
  picker.mockResolvedValueOnce("gpt-6.2-astra").mockResolvedValueOnce("max");
  await runInit(explicitProvider ? { provider: "codex" } : {}, env);
  expect(picker).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "Default model:",
      choices: expect.arrayContaining([expect.objectContaining({ value: "gpt-6.2-astra" })]),
    }),
  );
  expect(picker).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "Default Codex reasoning effort:",
      choices: expect.arrayContaining([
        expect.objectContaining({ name: "max (Extra High)", value: "max" }),
      ]),
    }),
  );
  expect(loadUserConfig(env)?.codex).toEqual({ model: "gpt-6.2-astra", effort: "max" });
});

it("prompts only for a missing option and allows returning to workspace effort", async () => {
  stubTerminal(true);
  await runInit({ provider: "codex", model: "gpt-6.2-astra", effort: "max" }, env);
  expect(select).not.toHaveBeenCalled();
  vi.mocked(select).mockResolvedValueOnce("default");
  await runInit({ provider: "codex", model: "gpt-6.2-astra" }, env);
  expect(select).toHaveBeenCalledTimes(1);
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ default: "max" }));
  expect(loadUserConfig(env)?.codex).toEqual({ model: "gpt-6.2-astra" });
});

it("retains saved defaults without prompting when stdin and stdout are not terminals", async () => {
  stubTerminal(false);
  await runInit({ provider: "codex", model: "gpt-6.2-astra", effort: "max" }, env);
  await runInit({ provider: "codex" }, env);
  expect(select).not.toHaveBeenCalled();
  expect(loadUserConfig(env)?.codex).toEqual({ model: "gpt-6.2-astra", effort: "max" });
});
