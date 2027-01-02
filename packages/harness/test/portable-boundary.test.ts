// The portable part of the core must stay loadable anywhere: nothing in it may import from outside its folder,
// from Node, or from a package, and it must not reach for the process or the file system.
import { execFileSync } from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "rolldown/utils";
import { expect, test } from "vitest";
import { redactTextDeepV2, detectUnredactedSecretsDeepV2, redactValueDeepV2 } from "../src/portable/index.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "portable");

function scan(file: string, text: string, visit: (node: Record<string, any>) => void) {
  const ast = parseSync(file, text, { lang: "ts" });
  expect(ast.errors).toEqual([]);
  function walk(value: unknown) {
    if (!value || typeof value !== "object") return;
    if ("type" in value) visit(value);
    for (const child of Object.values(value)) walk(child);
  }
  walk(ast.program);
}

// Validate module specifiers on syntax nodes. The relevance dictionary also
// contains the word "import", which is data and has no module dependency.
function checkPortableFile(file: string, text: string, files: readonly string[]) {
  scan(file, text, node => {
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type) && node.source) {
      expect(node.source.value, file + " imports " + node.source.value).toMatch(/^\.\/[a-z0-9-]+\.js$/);
      expect(files).toContain(node.source.value.replace(/^\.\//, "").replace(/\.js$/, ".ts"));
      if (file === "contracts-v2.ts") {
        if (node.importKind !== "type") {
          expect(node.source.value).toBe("./engines.js");
          for (const spec of node.specifiers) expect(["ENGINE_NAME", "isSchedulerEngine", "SchedulerEngineId"]).toContain(spec.imported.name);
        }
        expect(["./engines.js", "./session-cost.js", "./handoff.js"]).toContain(node.source.value);
      }
    }
    if (["ImportExpression", "TSImportType", "TSImportEqualsDeclaration"].includes(node.type)) throw Error("dynamic dependency");
    if (node.type === "Identifier" && ["process", "require", "globalThis", "fetch", "Deno", "Bun", "window"].includes(node.name))
      throw Error(file + " accesses " + node.name);
  });
  expect(text, file).not.toMatch(/\bprocess\.|\brequire\(|child_process|\.kill\(/);
}

test("the portable boundary checks real dependencies even when literal data mentions imports", () => {
  const check = (source: string) => checkPortableFile("sample.ts", source, ["facts.ts"]);
  check('export const words = ["import", "from", "data_export_import"]; export * from "./facts.js";');
  for (const source of [
    'import "node:fs";',
    'export * from "facts.js";',
    'import type { Fact } from "./facts.ts";',
    'export { value } from "../facts.js";',
    'export { value } from "./missing.js";',
    'const mod = import("./facts.js");',
    'type Fact = import("./facts.js").Fact;',
    'const pid = process.pid;',
  ]) expect(() => check(source), source).toThrow();
});

test("portable files import only their siblings and use nothing of the host", () => {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));
  expect(files.sort()).toEqual([
    "agent-facts.ts",
    "agent-perception.ts",
    "attribution.ts",
    "blind-eval.ts",
    "case-redactor.ts",
    "codex-shadow.ts",
    "consent.ts",
    "contracts-v2.ts",
    "decisions.ts",
    "engines.ts",
    "estimate.ts",
    "events.ts",
    "handoff.ts",
    "index.ts",
    "local-preference.ts",
    "relevance.ts",
    "session-cost.ts",
    "shadow-eval.ts",
    "stats-envelope.ts",
    "supervision.ts",
    "task-card.ts",
    "user-intent-handoff.ts",
    "user-intent-language.ts",
    "user-intent.ts",
    "verification-08.ts",
  ]);
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    checkPortableFile(file, text, files);
  }
});

test("portable sources compile in an empty directory without host declarations", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "planning-portable-"));
  try {
    fs.cpSync(dir, temp, { recursive: true });
    fs.writeFileSync(path.join(temp, "tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "ES2022", lib: ["ES2022"], types: [], module: "ESNext", moduleResolution: "Bundler" },
    }));
    execFileSync(path.resolve(dir, "../../node_modules/.bin/tsc"), ["--noEmit", "--strict"], { cwd: temp });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 30000);

test("runtime converts host requests and plans through named mappers", () => {
  const bridge = "../../../bridge/cc-bridge/src/selfhost/";
  const boundaries = [
    ["../scheduler/kernel.ts", "planFromHost", "proposalFromPlan", "attachApprovalGrantAndResume"],
    ["../scheduler/planner.ts", "planDeterministicExecutionV2"],
    ["../dispatch.ts", "verifyBridgeAdmissionPrecondition", "validateStepApprovalGrant7Checks"],
    [bridge + "planning-host.ts", "localBudget", "sha256Hex"],
    [bridge + "scheduler-runtime.ts", "createPlanningHost", "computePortableUsage1x8x", "verifyBridgeAdmissionPrecondition"],
  ];
  for (const [file, ...required] of boundaries) {
    const calls = new Set<string>();
    scan(file, fs.readFileSync(path.join(dir, file), "utf8"), node => {
      if (node.type === "CallExpression" && node.arguments.length) calls.add(node.callee.name);
      if (["TSAsExpression", "TSTypeAssertion"].includes(node.type))
        expect(["ExecutionPlanV2", "StructuredIntentFrom03", "PlannerContextFromHost", "AuthorizedStepExecutionContractV2",
          "PortableCandidateSnapshot", "PortableShadowAdviceSummary"]).not.toContain(node.typeAnnotation.typeName?.name ?? "");
    });
    for (const name of required) expect(calls.has(name), file + " must call " + name).toBe(true);
  }
});

test("public metering and contract comments contain no private repository references or dated review notes", () => {
  for (const file of ["../codex-shadow.ts", "estimate.ts", "contracts-v2.ts"]) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    for (const comment of parseSync(file, source, { lang: "ts" }).comments) {
      expect(comment.value).not.toMatch(/\b[\w-]+-dev\b|#\d{3,}|\d{4}-\d{2}-\d{2}|\/Users\/|\/home\//i);
    }
  }
});

const tscBin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", ".bin", "tsc");
test("portable folder compiles standalone in an empty temp directory under strict tsc", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portable-tsc-check-"));
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));
    for (const file of files) {
      fs.copyFileSync(path.join(dir, file), path.join(tmpDir, file));
    }
    const tsconfigPath = path.join(tmpDir, "tsconfig.json");
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2023",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            exactOptionalPropertyTypes: false,
            noUncheckedIndexedAccess: true,
          },
          include: ["./*.ts"],
        },
        null,
        2,
      ),
    );
    execFileSync(tscBin, ["-p", tsconfigPath], { encoding: "utf8", stdio: "pipe" });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("portable compiles with ES2022 types alone", () => {
  const compiler = new URL("./bin/tsc", import.meta.resolve("typescript/package.json"));
  const project = new URL("./tsconfig.portable.json", import.meta.url);
  execFileSync(process.execPath, [fileURLToPath(compiler), "-p", fileURLToPath(project)], { stdio: "inherit" });
});

test.each(["SECRET_KEY_BASE", "privateKeyPem", "DB_PASSWORD_1", "apiKey2", "accessTokenHash",
  "PRIVATE_KEY_TEXT", "clientSecret1", "PASSWORD_BACKUP"])("credential segments include %s", key => {
  const input = { [key]: "test_marker" };
  expect(redactValueDeepV2(input, [])).toEqual({ [key]: "[REDACTED:env_secret]" });
  expect(detectUnredactedSecretsDeepV2(JSON.stringify(input))).toContain("env_secret");
});

test("pricing, counts and boolean token flags retain values and spelling", () => {
  const billing = { pricePerToken: 0.1, totalCostPerToken: 1, isToken: true, usesToken: false, hasAccessToken: true,
    tokenCount: 2, tokenUsage: 7, tokenPrice: 3, inputTokens: 6, outputTokens: 7, tokenCost: 5, costPerInputToken: 1 };
  const raw = JSON.stringify(billing, null, 2);
  expect(redactValueDeepV2(billing, [])).toEqual(billing);
  expect(redactTextDeepV2(raw)).toEqual({ text: raw, redactions: [] });
});

test("encoded credentials preserve surrounding escapes, spacing and numeric spelling", () => {
  const raw = 'note "Authorization: Bearer\\\\u0020test_marker" then "Basic\\ttest_marker" id=9007199254740993';
  const safe = redactTextDeepV2(raw);
  expect(safe.text).toBe(raw.replaceAll("test_marker", "[REDACTED:bearer_token]"));
  expect(detectUnredactedSecretsDeepV2(safe.text)).toEqual([]);
  expect(detectUnredactedSecretsDeepV2("password=\x60unfinished")).toContain("env_secret");
});
