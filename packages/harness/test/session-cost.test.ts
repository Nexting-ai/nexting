// The session cost estimator is the app's cost model v0.4, brought in unchanged. These reference cases were
// produced by the app's copy (3840 inputs were compared and none differed); they pin the numbers here.
import { expect, test } from "vitest";
import { estimateSessionCost, sessionCostFacts, SESSION_COST_MODEL_VERSION } from "../src/index.js";

const GOLDEN = [
 {
  "input": {
   "engine": "codex",
   "model": null,
   "contextTokens": 0,
   "idleMs": 0,
   "prompt": "接着把导出功能的测试补完，边界情况都要覆盖。"
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 1,
   "cacheZone": "hot",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 27892,
    "contextReadTokens": 0,
    "promptTokens": 6,
    "expectedOutputTokens": 12624
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 27892,
    "contextReadTokens": 0,
    "promptTokens": 6,
    "expectedOutputTokens": 12624
   },
   "expectedResumeTokens": 27892,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 80511,
    "contextReadTokens": 67881,
    "promptTokens": 6,
    "expectedOutputTokens": 12624
   },
   "chosenAction": "resume_hot",
   "savingsTokens": 52619,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 },
 {
  "input": {
   "engine": "codex",
   "model": null,
   "contextTokens": 360000,
   "idleMs": 14400000,
   "prompt": "继续",
   "expectedSteps": 12
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 12,
   "cacheHitProbability": 0.1798,
   "cacheZone": "likely_cold",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 519279,
    "contextReadTokens": 432000,
    "promptTokens": 1,
    "expectedOutputTokens": 35885
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 833745,
    "contextReadTokens": 746466,
    "promptTokens": 1,
    "expectedOutputTokens": 35885
   },
   "expectedResumeTokens": 777204,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 155298,
    "contextReadTokens": 119412,
    "promptTokens": 1,
    "expectedOutputTokens": 35885
   },
   "chosenAction": "open_new",
   "savingsTokens": 621906,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 },
 {
  "input": {
   "engine": "codex",
   "model": "gpt-6.2-sol",
   "contextTokens": 360000,
   "idleMs": 14400000,
   "prompt": "refactor the sync module to be event driven",
   "cacheStateHint": "cold"
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 0,
   "cacheZone": "cold",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 207892,
    "contextReadTokens": 180000,
    "promptTokens": 11,
    "expectedOutputTokens": 12624
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 522358,
    "contextReadTokens": 494466,
    "promptTokens": 11,
    "expectedOutputTokens": 12624
   },
   "expectedResumeTokens": 522358,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 80511,
    "contextReadTokens": 67876,
    "promptTokens": 11,
    "expectedOutputTokens": 12624
   },
   "chosenAction": "open_new",
   "savingsTokens": 441847,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 },
 {
  "input": {
   "engine": "codex",
   "model": "gpt-6.2-astra",
   "contextTokens": 360000,
   "idleMs": 14400000,
   "prompt": "解释一下这个函数是什么意思",
   "contextHandoff": {
    "reliability": "verified_brief",
    "isSelfLocating": false
   }
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 0.2032,
   "cacheZone": "likely_cold",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 207892,
    "contextReadTokens": 180000,
    "promptTokens": 4,
    "expectedOutputTokens": 12624
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 522358,
    "contextReadTokens": 494466,
    "promptTokens": 4,
    "expectedOutputTokens": 12624
   },
   "expectedResumeTokens": 458459,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 99911,
    "contextReadTokens": 87283,
    "promptTokens": 4,
    "expectedOutputTokens": 12624
   },
   "chosenAction": "open_new",
   "savingsTokens": 358548,
   "briefGenerationCostTokens": 38000,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 },
 {
  "input": {
   "engine": "cc",
   "model": null,
   "contextTokens": 360000,
   "idleMs": 14400000,
   "prompt": "解释一下这个函数是什么意思"
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 0,
   "cacheZone": "cold",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 218426,
    "contextReadTokens": 180000,
    "promptTokens": 4,
    "expectedOutputTokens": 7890
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 873926,
    "contextReadTokens": 835500,
    "promptTokens": 4,
    "expectedOutputTokens": 7890
   },
   "expectedResumeTokens": 873926,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 124964,
    "contextReadTokens": 117070,
    "promptTokens": 4,
    "expectedOutputTokens": 7890
   },
   "chosenAction": "open_new",
   "savingsTokens": 748962,
   "evidenceTier": "projected_unmeasured"
  }
 },
 {
  "input": {
   "engine": "cc",
   "model": "gpt-6.2-sol",
   "contextTokens": 360000,
   "idleMs": 14400000,
   "prompt": "接着把导出功能的测试补完，边界情况都要覆盖。",
   "expectedSteps": 12
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 12,
   "cacheHitProbability": 0,
   "cacheZone": "cold",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 553616,
    "contextReadTokens": 432000,
    "promptTokens": 6,
    "expectedOutputTokens": 22428
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 1209116,
    "contextReadTokens": 1087500,
    "promptTokens": 6,
    "expectedOutputTokens": 22428
   },
   "expectedResumeTokens": 1209116,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 223554,
    "contextReadTokens": 201120,
    "promptTokens": 6,
    "expectedOutputTokens": 22428
   },
   "chosenAction": "open_new",
   "savingsTokens": 985562,
   "evidenceTier": "projected_unmeasured"
  }
 },
 {
  "input": {
   "engine": "cc",
   "model": "gpt-6.2-astra",
   "contextTokens": 360000,
   "idleMs": 3660000,
   "prompt": "继续",
   "cacheStateHint": "cold"
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 0,
   "cacheZone": "cold",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 218426,
    "contextReadTokens": 180000,
    "promptTokens": 1,
    "expectedOutputTokens": 7890
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 873926,
    "contextReadTokens": 835500,
    "promptTokens": 1,
    "expectedOutputTokens": 7890
   },
   "expectedResumeTokens": 873926,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 124964,
    "contextReadTokens": 117073,
    "promptTokens": 1,
    "expectedOutputTokens": 7890
   },
   "chosenAction": "open_new",
   "savingsTokens": 748962,
   "evidenceTier": "projected_unmeasured"
  }
 },
 {
  "input": {
   "engine": "cursor",
   "model": null,
   "contextTokens": 360000,
   "idleMs": 3660000,
   "prompt": "refactor the sync module to be event driven",
   "contextHandoff": {
    "reliability": "verified_brief",
    "isSelfLocating": false
   }
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 0.6466,
   "cacheZone": "uncertain",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 207892,
    "contextReadTokens": 180000,
    "promptTokens": 11,
    "expectedOutputTokens": 12624
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 522358,
    "contextReadTokens": 494466,
    "promptTokens": 11,
    "expectedOutputTokens": 12624
   },
   "expectedResumeTokens": 319024,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 99911,
    "contextReadTokens": 87276,
    "promptTokens": 11,
    "expectedOutputTokens": 12624
   },
   "chosenAction": "open_new",
   "savingsTokens": 219113,
   "briefGenerationCostTokens": 38000,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 },
 {
  "input": {
   "engine": "cursor",
   "model": "gpt-6.2-sol",
   "contextTokens": 360000,
   "idleMs": 3660000,
   "prompt": "refactor the sync module to be event driven"
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 0.6466,
   "cacheZone": "uncertain",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 207892,
    "contextReadTokens": 180000,
    "promptTokens": 11,
    "expectedOutputTokens": 12624
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 522358,
    "contextReadTokens": 494466,
    "promptTokens": 11,
    "expectedOutputTokens": 12624
   },
   "expectedResumeTokens": 319024,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 80511,
    "contextReadTokens": 67876,
    "promptTokens": 11,
    "expectedOutputTokens": 12624
   },
   "chosenAction": "open_new",
   "savingsTokens": 238513,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 },
 {
  "input": {
   "engine": "cursor",
   "model": "gpt-6.2-astra",
   "contextTokens": 360000,
   "idleMs": 3660000,
   "prompt": "解释一下这个函数是什么意思",
   "expectedSteps": 12
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 12,
   "cacheHitProbability": 0.6669,
   "cacheZone": "uncertain",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 519279,
    "contextReadTokens": 432000,
    "promptTokens": 4,
    "expectedOutputTokens": 35885
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 833745,
    "contextReadTokens": 746466,
    "promptTokens": 4,
    "expectedOutputTokens": 35885
   },
   "expectedResumeTokens": 624028,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 155298,
    "contextReadTokens": 119409,
    "promptTokens": 4,
    "expectedOutputTokens": 35885
   },
   "chosenAction": "open_new",
   "savingsTokens": 468730,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 },
 {
  "input": {
   "engine": "grok",
   "model": null,
   "contextTokens": 360000,
   "idleMs": 3660000,
   "prompt": "接着把导出功能的测试补完，边界情况都要覆盖。",
   "cacheStateHint": "cold"
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 0,
   "cacheZone": "cold",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 207892,
    "contextReadTokens": 180000,
    "promptTokens": 6,
    "expectedOutputTokens": 12624
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 522358,
    "contextReadTokens": 494466,
    "promptTokens": 6,
    "expectedOutputTokens": 12624
   },
   "expectedResumeTokens": 522358,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 80511,
    "contextReadTokens": 67881,
    "promptTokens": 6,
    "expectedOutputTokens": 12624
   },
   "chosenAction": "open_new",
   "savingsTokens": 441847,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 },
 {
  "input": {
   "engine": "grok",
   "model": "gpt-6.2-sol",
   "contextTokens": 360000,
   "idleMs": 1200000,
   "prompt": "继续",
   "contextHandoff": {
    "reliability": "verified_brief",
    "isSelfLocating": false
   }
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 0.8668,
   "cacheZone": "warm",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 207892,
    "contextReadTokens": 180000,
    "promptTokens": 1,
    "expectedOutputTokens": 12624
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 522358,
    "contextReadTokens": 494466,
    "promptTokens": 1,
    "expectedOutputTokens": 12624
   },
   "expectedResumeTokens": 249779,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 99911,
    "contextReadTokens": 87286,
    "promptTokens": 1,
    "expectedOutputTokens": 12624
   },
   "chosenAction": "open_new",
   "savingsTokens": 149868,
   "briefGenerationCostTokens": 38000,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 },
 {
  "input": {
   "engine": "grok",
   "model": "gpt-6.2-astra",
   "contextTokens": 360000,
   "idleMs": 1200000,
   "prompt": "继续"
  },
  "want": {
   "modelVersion": "empirical-v0.4",
   "expectedSteps": 5,
   "cacheHitProbability": 0.8756,
   "cacheZone": "warm",
   "resumeHot": {
    "action": "resume_hot",
    "estimatedTokens": 207892,
    "contextReadTokens": 180000,
    "promptTokens": 1,
    "expectedOutputTokens": 12624
   },
   "resumeCold": {
    "action": "resume_cold",
    "estimatedTokens": 522358,
    "contextReadTokens": 494466,
    "promptTokens": 1,
    "expectedOutputTokens": 12624
   },
   "expectedResumeTokens": 247012,
   "openNew": {
    "action": "open_new",
    "estimatedTokens": 80511,
    "contextReadTokens": 67886,
    "promptTokens": 1,
    "expectedOutputTokens": 12624
   },
   "chosenAction": "open_new",
   "savingsTokens": 166501,
   "evidenceTier": "empirical_codex_sol_medium"
  }
 }
] as const;

test("the estimator gives the app's numbers on the reference cases", () => {
  expect(GOLDEN.length).toBe(13);
  for (const g of GOLDEN) expect(JSON.parse(JSON.stringify(estimateSessionCost(g.input as never)))).toEqual(g.want);
  expect(SESSION_COST_MODEL_VERSION).toBe("empirical-v0.4");
});

test("a hot session is cheaper to carry on in than a cold one, and a big cold context can cost more than starting again", () => {
  const base = { engine: "codex" as const, model: "gpt-6.2-sol", prompt: "接着把导出功能的测试补完，边界情况都要覆盖。" };
  const hot = estimateSessionCost({ ...base, contextTokens: 180_000, idleMs: 2 * 60_000 });
  const cold = estimateSessionCost({ ...base, contextTokens: 180_000, idleMs: 6 * 3_600_000 });
  expect(hot.resumeHot.estimatedTokens).toBeLessThan(hot.resumeCold.estimatedTokens);
  expect(hot.cacheHitProbability).toBeGreaterThan(cold.cacheHitProbability);
  expect([hot.cacheZone, cold.cacheZone]).toEqual(["hot", "cold"]);
  expect(() => estimateSessionCost({ ...base, contextTokens: -1, idleMs: 0 })).toThrow(RangeError);
});

test("the facts are one plain line per open session, say what the numbers rest on, and choose nothing", () => {
  const now = 1_780_000_000_000;
  const lines = sessionCostFacts({ now, prompt: "接着把导出功能的测试补完", sessions: [
    { engine: "codex", title: "做导出功能", model: "gpt-6.2-sol", contextTokens: 180_000, lastActivityAt: now - 40 * 60_000 },
    { engine: "cc", title: "一个标题特别特别长的会话用来看看会不会被截断到二十四个字以内", contextTokens: 90_000, lastActivityAt: now - 3 * 3_600_000 },
  ] });
  expect(lines.length).toBe(2);
  expect(lines[0]).toMatch(/^Codex「做导出功能」（上下文 18\.0 万，40 分钟没动，.+）：接着它做，缓存热时约 .+ 折算 token、凉了约 .+；新开一个约 .+。按实测校准$/);
  expect(lines[1]).toMatch(/…」（上下文 9\.0 万，180 分钟没动，缓存已经凉了）.+按推算，这一家没实测过$/);
  for (const l of lines) expect(l).not.toMatch(/建议|应该|推荐|选/);
  expect(sessionCostFacts({ now, prompt: "x", sessions: [] })).toEqual([]);
});
