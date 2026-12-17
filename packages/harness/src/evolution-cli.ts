// CLI subcommands for local auto-evolution consent, feedback attribution, preference management,
// shadow evaluation, local case redaction, and transparent learning data clearing.

import fs from "node:fs";
import path from "node:path";
import { LocalEvolutionStore } from "./evolution-store.js";
import {
  prepareCaseContributionSubmission,
  redactFailureCaseLocally,
  type CaseContributionAction,
  type RawFailureCaseInput,
} from "./portable/case-redactor.js";
import {
  buildConsentPreview,
  DEFAULT_CONSENT_NOTICE_V1,
  formatConsentScopeKey,
  getAccountConsent,
  type ConsentScopeKey,
  type EvolutionConsentTier,
} from "./portable/consent.js";
import { extractDesensitizedFeatures } from "./portable/local-preference.js";
import { summarizeShadowPairedMetrics, type ShadowObservation } from "./portable/shadow-eval.js";
import {
  evaluateBlindHoldout,
  formatBlindEvalReportMarkdown,
  type BlindHoldoutDataset,
} from "./portable/blind-eval.js";
import type { DecisionAuditBundle } from "./portable/attribution.js";

export const EVOLUTION_CLI_HELP = [
  "  nexting-harness consent status|preview|set|disable-sharing|disable-all [--account <id>] [--device <id>] [--project <id>] [--tier <off|local_only|share_stats>] [--notice <ver>] [--store-dir <dir>] [--json]",
  "  nexting-harness feedback record --bundle <file.json> --account <id> --device <id> --project <id> [--correction-id <id>] [--preferred-text <text>] [--rejected-text <text>] [--task-text <text>] [--store-dir <dir>] [--json]",
  "  nexting-harness preferences list|revoke|rollback --account <id> --device <id> --project <id> [--correction-id <id>] [--reason <text>] [--store-dir <dir>] [--json]",
  "  nexting-harness shadow status|evaluate --account <id> --device <id> --project <id> [--observations <file.json>] [--candidate-version <ver>] [--store-dir <dir>] [--json]",
  "  nexting-harness blind-eval --dataset <file.json> [--min-clusters <n>] [--iterations <n>] [--format <markdown|json>] [--json]",
  "  nexting-harness redact-case --input <file.json> --account <id> --device <id> --project <id> [--action <not_clicked|preview_cancelled|confirm_once>] [--store-dir <dir>] [--json]",
  "  nexting-harness clear-learning --account <id> [--request-id <id>] [--store-dir <dir>] [--json]",
].join("\n");

function parseFlagArgs(args: readonly string[]): { positional: string[]; flags: Map<string, string | boolean> } {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (!cur.startsWith("--")) {
      positional.push(cur);
      continue;
    }
    const key = cur.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { positional, flags };
}

const strFlag = (flags: Map<string, string | boolean>, key: string, fallback = ""): string => {
  const v = flags.get(key);
  return typeof v === "string" ? v.trim() : fallback;
};

const boolFlag = (flags: Map<string, string | boolean>, key: string): boolean => flags.get(key) === true;

function readScope(flags: Map<string, string | boolean>): ConsentScopeKey {
  return {
    accountScopeId: strFlag(flags, "account", "local-account"),
    deviceScopeId: strFlag(flags, "device", "local-device"),
    projectScopeId: strFlag(flags, "project", "default-project"),
  };
}

export function runEvolutionCommand(
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  writeOut: (line: string) => void,
  writeErr: (line: string) => void,
): number {
  const { positional, flags } = parseFlagArgs(args);
  if (boolFlag(flags, "help") || args.includes("-h")) {
    writeOut(EVOLUTION_CLI_HELP);
    return 0;
  }

  const storeDir = strFlag(flags, "store-dir") || undefined;
  const asJson = boolFlag(flags, "json");
  const store = new LocalEvolutionStore({ ...(storeDir ? { dir: storeDir } : {}), env });

  try {
    if (cmd === "consent") {
      const sub = positional[0] ?? "status";
      const scope = readScope(flags);
      if (sub === "preview") {
        const preview = buildConsentPreview(DEFAULT_CONSENT_NOTICE_V1);
        writeOut(asJson ? JSON.stringify(preview, null, 2) : `${preview.notice.summary}\nOptions: ${preview.options.map(o => o.tier).join(" | ")}`);
        return 0;
      }
      if (sub === "status") {
        store.initializeAccount(scope.accountScopeId);
        const rec = getAccountConsent(store.snapshot().consent, scope.accountScopeId);
        writeOut(asJson ? JSON.stringify(rec, null, 2) : `account=${scope.accountScopeId} tier=${rec?.tier ?? "off"} notice=${rec?.noticeVersion ?? "none"} pendingReconsent=${rec?.pendingReconsent ?? false}`);
        return 0;
      }
      if (sub === "set") {
        const tier = strFlag(flags, "tier") as EvolutionConsentTier;
        if (tier !== "off" && tier !== "local_only" && tier !== "share_stats") {
          writeErr("Error: --tier must be off, local_only, or share_stats");
          return 2;
        }
        const noticeVersion = strFlag(flags, "notice", DEFAULT_CONSENT_NOTICE_V1.version);
        const res = store.selectConsent({
          accountScopeId: scope.accountScopeId,
          action: "select_tier",
          tier,
          noticeVersion,
          projectScopes: [scope],
        });
        writeOut(asJson ? JSON.stringify({ accepted: res.accepted, reason: res.reason, voidedPendingBatches: res.voidPendingStatsBatches }, null, 2) : `${res.accepted ? "OK" : "BLOCKED"}: ${res.reason}`);
        return res.accepted ? 0 : 1;
      }
      if (sub === "disable-sharing") {
        const res = store.selectConsent({ accountScopeId: scope.accountScopeId, action: "disable_sharing" });
        writeOut(asJson ? JSON.stringify({ accepted: res.accepted, reason: res.reason, voidedPendingBatches: res.voidPendingStatsBatches }, null, 2) : `OK: ${res.reason}`);
        return 0;
      }
      if (sub === "disable-all") {
        const res = store.selectConsent({ accountScopeId: scope.accountScopeId, action: "disable_all" });
        writeOut(asJson ? JSON.stringify({ accepted: res.accepted, reason: res.reason, voidedPendingBatches: res.voidPendingStatsBatches }, null, 2) : `OK: ${res.reason}`);
        return 0;
      }
      writeErr(`Unknown consent subcommand: ${sub}`);
      return 2;
    }

    if (cmd === "feedback") {
      const sub = positional[0] ?? "record";
      if (sub !== "record") { writeErr(`Unknown feedback subcommand: ${sub}`); return 2; }
      const bundleFile = strFlag(flags, "bundle");
      if (!bundleFile) { writeErr("Error: --bundle <file.json> is required"); return 2; }
      const bundle = JSON.parse(fs.readFileSync(path.resolve(bundleFile), "utf8")) as DecisionAuditBundle;
      const scope = readScope(flags);
      const correctionId = strFlag(flags, "correction-id") || undefined;
      const prefText = strFlag(flags, "preferred-text");
      const rejText = strFlag(flags, "rejected-text");
      const taskText = strFlag(flags, "task-text");
      const res = store.recordAttributionAndCorrection({
        scope,
        bundle,
        ...(correctionId ? { correctionId } : {}),
        ...(prefText ? { preferredSessionFeatures: extractDesensitizedFeatures({ text: prefText }).featureTokens } : {}),
        ...(rejText ? { rejectedSessionFeatures: extractDesensitizedFeatures({ text: rejText }).featureTokens } : {}),
        ...(taskText ? { taskFeatures: extractDesensitizedFeatures({ text: taskText }).featureTokens } : {}),
      });
      writeOut(asJson ? JSON.stringify(res, null, 2) : `earliestFault=${res.report.earliestFaultNode} faultCode=${res.report.faultCode} correctionAccepted=${res.correctionAccepted}`);
      return 0;
    }

    if (cmd === "preferences") {
      const sub = positional[0] ?? "list";
      const scope = readScope(flags);
      const scopeKey = formatConsentScopeKey(scope);
      if (sub === "list") {
        const snap = store.snapshot().preferences;
        const items = snap.corrections.filter(c => c.scopeKey === scopeKey);
        const activation = snap.scopeModes[scopeKey] ?? null;
        writeOut(asJson ? JSON.stringify({ scopeKey, activation, corrections: items }, null, 2) : `scope=${scopeKey} mode=${activation?.mode ?? "disabled"} corrections=${items.length}`);
        return 0;
      }
      if (sub === "revoke") {
        const correctionId = strFlag(flags, "correction-id");
        if (!correctionId) { writeErr("Error: --correction-id is required"); return 2; }
        const removed = store.revokeCorrection(scope, correctionId);
        writeOut(asJson ? JSON.stringify({ scopeKey, correctionId, removed }, null, 2) : `revoked=${removed} correctionId=${correctionId}`);
        return removed ? 0 : 1;
      }
      if (sub === "rollback") {
        const reason = strFlag(flags, "reason", "cli_manual_rollback");
        const activation = store.rollbackScope(scope, reason);
        writeOut(asJson ? JSON.stringify({ scopeKey, activation }, null, 2) : `rolled_back policyVersion=${activation.policyVersion} reason=${activation.rollbackReason}`);
        return 0;
      }
      writeErr(`Unknown preferences subcommand: ${sub}`);
      return 2;
    }

    if (cmd === "shadow") {
      const sub = positional[0] ?? "status";
      const scope = readScope(flags);
      const scopeKey = formatConsentScopeKey(scope);
      if (sub === "status") {
        const activation = store.snapshot().preferences.scopeModes[scopeKey] ?? null;
        writeOut(asJson ? JSON.stringify({ scopeKey, activation }, null, 2) : `scope=${scopeKey} mode=${activation?.mode ?? "disabled"} version=${activation?.policyVersion ?? "generic"}`);
        return 0;
      }
      if (sub === "evaluate") {
        const obsFile = strFlag(flags, "observations");
        if (!obsFile) { writeErr("Error: --observations <file.json> is required"); return 2; }
        const observations = JSON.parse(fs.readFileSync(path.resolve(obsFile), "utf8")) as ShadowObservation[];
        const summary = summarizeShadowPairedMetrics(observations);
        const candidatePolicyVersion = strFlag(flags, "candidate-version", "local-pref-v1:cand");
        const gateRes = store.evaluateAutoApplyGate({ scope, candidatePolicyVersion, summary });
        writeOut(asJson ? JSON.stringify({ summary, action: gateRes.action, reason: gateRes.reason, activation: gateRes.activation }, null, 2) : `verdict=${summary.verdict} action=${gateRes.action} netGainPct=${summary.netGainPct ?? "null"}`);
        return 0;
      }
      writeErr(`Unknown shadow subcommand: ${sub}`);
      return 2;
    }

    if (cmd === "blind-eval") {
      const datasetFile = strFlag(flags, "dataset");
      if (!datasetFile) { writeErr("Error: --dataset <file.json> is required"); return 2; }
      const raw = JSON.parse(fs.readFileSync(path.resolve(datasetFile), "utf8")) as BlindHoldoutDataset;
      const minClustersStr = strFlag(flags, "min-clusters");
      const iterStr = strFlag(flags, "iterations");
      const minClusters = minClustersStr ? Number(minClustersStr) : undefined;
      const bootstrapIterations = iterStr ? Number(iterStr) : undefined;
      const report = evaluateBlindHoldout(raw, {
        guardrails: {
          ...(minClusters !== undefined && Number.isFinite(minClusters) ? { minClusters } : {}),
          ...(bootstrapIterations !== undefined && Number.isFinite(bootstrapIterations) ? { bootstrapIterations } : {}),
        },
      });
      const fmt = strFlag(flags, "format", asJson ? "json" : "markdown");
      writeOut(fmt === "json" || asJson ? JSON.stringify(report, null, 2) : formatBlindEvalReportMarkdown(report));
      return report.verdict === "dataset_invalid" || report.verdict === "redline_blocked" || report.verdict === "regressed" ? 1 : 0;
    }

    if (cmd === "redact-case") {
      const inputFile = strFlag(flags, "input");
      if (!inputFile) { writeErr("Error: --input <file.json> is required"); return 2; }
      const raw = JSON.parse(fs.readFileSync(path.resolve(inputFile), "utf8")) as RawFailureCaseInput;
      const scope = readScope(flags);
      const action = (strFlag(flags, "action", "not_clicked") as CaseContributionAction);
      const draft = redactFailureCaseLocally(raw);
      const submission = prepareCaseContributionSubmission({
        draft,
        consentState: store.snapshot().consent,
        scope,
        userAction: action,
      });
      writeOut(asJson ? JSON.stringify({ draft, submission }, null, 2) : `submitted=${submission.submitted} hasResidualRisk=${draft.hasResidualRisk} blockedReason=${submission.blockedReason ?? "none"}`);
      return submission.blockedReason === "org_policy_blocked" || submission.blockedReason === "residual_sensitive_risk" ? 1 : 0;
    }

    if (cmd === "clear-learning") {
      const scope = readScope(flags);
      const requestId = strFlag(flags, "request-id", `clr_${Date.now()}`);
      const report = store.clearLearningData({ accountScopeId: scope.accountScopeId, requestId });
      writeOut(asJson ? JSON.stringify(report, null, 2) : `cleared allDeleted=${report.allDeleted} localSamples=${report.localLearningData.removedSamples} localCorrections=${report.localLearningData.removedCorrections} voidedBatches=${report.pendingStatsBatches.voidedCount}`);
      return 0;
    }

    writeErr(`Unknown evolution command: ${cmd}`);
    return 2;
  } catch (err) {
    writeErr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
