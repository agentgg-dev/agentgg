import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { codexBinary } from "../src/providers/codex-session.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
const arch = Object.getOwnPropertyDescriptor(process, "arch") as PropertyDescriptor;
let prefix: string;

beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  Object.defineProperty(process, "arch", { ...arch, value: "x64" });
  // require.resolve returns real paths: /private/var on macOS, long names on Windows.
  prefix = realpathSync.native(mkdtempSync(join(tmpdir(), "agentgg-codex-bin-")));
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  Object.defineProperty(process, "arch", arch);
  rmSync(prefix, { recursive: true, force: true });
});

function touch(...parts: string[]): string {
  const file = join(prefix, ...parts);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "{}");
  return file;
}

// The npm global layout on Windows: the codex.cmd shim sits beside node_modules.
function npmInstall(): string {
  touch("codex.cmd");
  touch("node_modules", "@openai", "codex", "package.json");
  const platformPkg = [
    "node_modules",
    "@openai",
    "codex",
    "node_modules",
    "@openai",
    "codex-win32-x64",
  ];
  touch(...platformPkg, "package.json");
  return touch(...platformPkg, "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
}

it("starts the native binary behind the npm shim on PATH", () => {
  const exe = npmInstall();
  expect(codexBinary({ Path: prefix })).toBe(exe);
});

it("resolves an AGENTGG_CODEX_BIN that names the npm shim", () => {
  const exe = npmInstall();
  expect(codexBinary({ AGENTGG_CODEX_BIN: join(prefix, "codex.cmd") })).toBe(exe);
});

it("uses a standalone codex.exe on PATH and keeps an explicit executable", () => {
  const exe = touch("codex.exe");
  expect(codexBinary({ PATH: prefix })).toBe(exe);
  expect(codexBinary({ AGENTGG_CODEX_BIN: "D:\\tools\\codex.exe", PATH: prefix })).toBe(
    "D:\\tools\\codex.exe",
  );
});

it("falls back to the bare command when PATH has no Codex install", () => {
  touch("codex.cmd");
  expect(codexBinary({ PATH: prefix })).toBe("codex");
});
