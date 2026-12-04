import { z } from "zod";
import { buildDedupePrompt, LlmDedup } from "../deduper.js";
import {
  buildAgentPrompt,
  buildExcludePrompt,
  buildPreconditionPrompt,
  buildReconPrompt,
  type Detector,
  findingsInsideRoot,
  hydrateFinding,
  LlmFinding,
  PreconditionCheck,
  ReconResult,
  repairFindingPath,
  SuggestExcludesResult,
} from "../detect.js";
import { buildTools, type ToolLoopPhase } from "../detectors/vercel-agent.js";
import { buildFixPrompt, LlmFix } from "../fixer.js";
import { logWarn } from "../log.js";
import { asCvssScore, buildScorePrompt, LlmScore } from "../scoring.js";
import type { UsageMeter } from "../usage-meter.js";
import {
  asValidationField,
  buildScopeValidatePrompt,
  buildValidatePrompt,
  LlmValidation,
} from "../validator.js";
import { codexObject } from "./codex-session.js";
import type { ProviderModule } from "./types.js";

const StaticDetection = z.object({ findings: z.array(LlmFinding.omit({ poc: true })) });

export const codexModule: ProviderModule = {
  name: "codex",
  label: "Codex (ChatGPT workspace sign-in)",
  description: "Run static scans with the signed-in Codex CLI",
  defaultModel: "default",
  acceptedFlags: [],
  async collectCredentials({ inputs }) {
    if (inputs.apiKey || inputs.oauthToken)
      throw new Error(
        "The codex provider uses your Codex workspace sign-in. Omit credential flags.",
      );
    return { provider: "codex", codex: { model: inputs.model }, schemaVersion: 1 };
  },
  formatForList(cfg) {
    return cfg.codex
      ? `codex       auth=ChatGPT workspace  model=${cfg.codex.model ?? "Codex default"}`
      : null;
  },
  redact: (cfg) => cfg,
  buildDetector(config, options): Detector {
    const selected = options.model ?? config.codex?.model;
    const model = selected === "default" ? undefined : selected;
    let meter: UsageMeter | undefined;
    function fileTools(
      root: string | undefined,
      args: { excludePatterns?: string[]; maxFileSizeKb?: number },
      phase: ToolLoopPhase,
      maxToolCalls = options.validateMaxTurns ?? 50,
    ) {
      if (!root) return {};
      return {
        tools: buildTools({
          cwd: root,
          exclude: args.excludePatterns,
          maxFileSizeKb: args.maxFileSizeKb,
          verbose: options.verbose ?? false,
          phase,
          label: `codex:${phase}`,
        }),
        maxToolCalls,
      };
    }
    function run<S extends z.AnyZodObject>(
      prompt: string,
      schema: S,
      signal?: AbortSignal,
      fileAccess?: ReturnType<typeof fileTools>,
    ) {
      return codexObject(prompt, schema, {
        model,
        effort: options.effort,
        signal,
        meter,
        ...fileAccess,
      });
    }
    return {
      name: "codex",
      attachUsageMeter(value) {
        meter = value;
      },
      recon(args) {
        return run(
          buildReconPrompt(args),
          ReconResult,
          args.signal,
          fileTools(args.rootDir, args, "recon", args.maxTurns),
        );
      },
      suggestExcludes: (args) => run(buildExcludePrompt(args), SuggestExcludesResult, args.signal),
      checkPrecondition: (args) =>
        run(buildPreconditionPrompt(args), PreconditionCheck, args.signal),
      async runAgent(args) {
        const result = await run(
          buildAgentPrompt(args, true),
          StaticDetection,
          args.signal,
          fileTools(args.rootDir, args, "detect", args.maxTurns),
        );
        const repaired = result.findings.map((f) =>
          repairFindingPath({ ...f, poc: "" }, args.rootDir, args.candidates),
        );
        const findings = findingsInsideRoot(repaired, args.rootDir, (path) =>
          logWarn(`[codex] discarded a finding outside the repository: ${path}`),
        );
        return findings.map((f) =>
          hydrateFinding(f, args.agent, args.candidates[0]?.filePath ?? "(unknown)"),
        );
      },
      async validateFinding(args) {
        const validationPrompt = [
          args.validationPrompt,
          "Base your verdict on the source evidence, reachability and mitigating controls. Cite the relevant code.",
        ]
          .filter(Boolean)
          .join("\n");
        return asValidationField(
          await run(
            buildValidatePrompt({ ...args, validationPrompt }),
            LlmValidation,
            args.signal,
            fileTools(args.root, args, "validate"),
          ),
        );
      },
      async validateFindingByScope(args) {
        return asValidationField(
          await run(buildScopeValidatePrompt(args), LlmValidation, args.signal),
        );
      },
      async scoreFinding(args) {
        return asCvssScore(await run(buildScorePrompt(args), LlmScore, args.signal));
      },
      async dedupeFindings(args) {
        return (await run(buildDedupePrompt(args), LlmDedup, args.signal)).clusters;
      },
      async suggestFix(args) {
        return (
          await run(buildFixPrompt(args), LlmFix, args.signal, fileTools(args.root, args, "fix"))
        ).fix;
      },
    };
  },
};
