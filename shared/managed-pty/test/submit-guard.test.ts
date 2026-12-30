import assert from "node:assert/strict";
import test from "node:test";
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  buildSemanticPromptSteps,
  createMouseSeqGuard,
  createPromptStepWriter,
  createSubmitSafeWriter,
  MANAGED_PTY_LIMITS,
  ManagedPtyError,
  sanitizeBracketedPastePayload,
  validatePromptAttachmentPath,
  wrapBracketedPaste,
} from "../src/index.js";

test("sanitizeBracketedPastePayload strips embedded and nested bracketed paste markers", () => {
  assert.equal(
    sanitizeBracketedPastePayload(`safe${BRACKETED_PASTE_END}inject${BRACKETED_PASTE_START}tail`),
    "safeinjecttail",
  );
  // Nested bypass attempt that would re-form ESC[201~ after a single pass
  assert.equal(
    sanitizeBracketedPastePayload("\x1b[\x1b[201~201~boom"),
    "boom",
  );
  assert.equal(
    wrapBracketedPaste(`hello${BRACKETED_PASTE_END}world`),
    `${BRACKETED_PASTE_START}helloworld${BRACKETED_PASTE_END}`,
  );
});

test("validatePromptAttachmentPath preserves raw spaces and rejects control characters", () => {
  const spaced = "/Users/alice/My Screenshots/Frame 01 (final).png";
  assert.equal(validatePromptAttachmentPath(spaced), spaced);

  for (const bad of ["", "   ", "/tmp/a\0b.png", "/tmp/a\nb.png", "/tmp/a\rb.png"]) {
    assert.throws(
      () => validatePromptAttachmentPath(bad),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_attachment_path",
      `Expected invalid_attachment_path for ${JSON.stringify(bad)}`,
    );
  }
});

test("buildSemanticPromptSteps normalizes CRLF/CR inside bracketed paste and keeps submit CR outside", () => {
  const steps = buildSemanticPromptSteps({
    text: "first\r\nsecond\rthird",
    bracketedPaste: true,
    submit: true,
    submitDelayMs: 120,
  });

  assert.deepEqual(steps, [
    { data: `${BRACKETED_PASTE_START}first\nsecond\nthird${BRACKETED_PASTE_END}` },
    { data: "\r", delayBeforeMs: 120 },
  ]);
});

test("buildSemanticPromptSteps handles bracketed & at-style attachments, pacing, and limits", () => {
  const steps = buildSemanticPromptSteps({
    text: "compare these",
    attachments: [
      { path: "/Users/me/My Files/img 1.png" },
      { path: "/Users/me/My Files/img\x1b[201~2.png", style: "bracketed" },
      { path: "/repo/src/main.ts", style: "at" },
    ],
    bracketedPaste: true,
    submit: true,
    attachmentDelayMs: 35,
    submitDelayMs: 140,
  });

  assert.deepEqual(steps, [
    { data: `${BRACKETED_PASTE_START}/Users/me/My Files/img 1.png${BRACKETED_PASTE_END} ` },
    {
      data: `${BRACKETED_PASTE_START}/Users/me/My Files/img2.png${BRACKETED_PASTE_END} `,
      delayBeforeMs: 35,
    },
    { data: "@/repo/src/main.ts ", delayBeforeMs: 35 },
    { data: `${BRACKETED_PASTE_START}compare these${BRACKETED_PASTE_END}`, delayBeforeMs: 35 },
    { data: "\r", delayBeforeMs: 140 },
  ]);

  // Empty text + attachments + submit still delays CR after attachment
  const attachOnly = buildSemanticPromptSteps({
    text: "",
    attachments: [{ path: "/tmp/shot 1.png" }],
    bracketedPaste: true,
    submit: true,
    submitDelayMs: 150,
  });
  assert.deepEqual(attachOnly, [
    { data: `${BRACKETED_PASTE_START}/tmp/shot 1.png${BRACKETED_PASTE_END} ` },
    { data: "\r", delayBeforeMs: 150 },
  ]);

  // Empty text + no attachments + submit: false -> empty steps
  assert.deepEqual(
    buildSemanticPromptSteps({ text: "", bracketedPaste: true, submit: false }),
    [],
  );

  // > maxAttachmentsPerPrompt throws too_many_attachments
  const tooMany = Array.from(
    { length: MANAGED_PTY_LIMITS.maxAttachmentsPerPrompt + 1 },
    (_, i) => ({ path: `/tmp/file-${i}.png` }),
  );
  assert.throws(
    () =>
      buildSemanticPromptSteps({
        text: "hi",
        attachments: tooMany,
        bracketedPaste: true,
        submit: true,
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "too_many_attachments",
  );
});

test("buildSemanticPromptSteps in plain mode matches submit-safe CR splitting and inter-segment timing", () => {
  const steps = buildSemanticPromptSteps({
    text: "line1\rline2",
    bracketedPaste: false,
    submit: true,
    submitDelayMs: 150,
  });
  assert.deepEqual(steps, [
    { data: "line1" },
    { data: "\r", delayBeforeMs: 150 },
    { data: "line2", delayBeforeMs: 30 },
    { data: "\r", delayBeforeMs: 150 },
  ]);

  const plainWithAt = buildSemanticPromptSteps({
    text: "check it",
    attachments: [{ path: "/repo/a.ts", style: "at" }],
    bracketedPaste: false,
    submit: true,
    attachmentDelayMs: 40,
    submitDelayMs: 150,
  });
  assert.deepEqual(plainWithAt, [
    { data: "@/repo/a.ts " },
    { data: "check it", delayBeforeMs: 40 },
    { data: "\r", delayBeforeMs: 150 },
  ]);
});

test("createPromptStepWriter serializes steps, honors delays, and aborts when mayWrite becomes false", async () => {
  const writes: Array<{ data: string; at: number }> = [];
  const start = Date.now();
  const writer = createPromptStepWriter((data) => {
    writes.push({ data, at: Date.now() - start });
    return true;
  });

  let allowed = true;
  const p1 = writer(
    [
      { data: "first" },
      { data: "second", delayBeforeMs: 25 },
    ],
    () => allowed,
  );
  const p2 = writer(
    [
      { data: "third" },
      { data: "should_not_write", delayBeforeMs: 40 },
    ],
    () => allowed,
  );

  assert.equal(await p1, true);
  // Flip allowed to false shortly after "third" starts sleeping
  setTimeout(() => {
    allowed = false;
  }, 10);
  assert.equal(await p2, false);

  assert.deepEqual(
    writes.map((w) => w.data),
    ["first", "second", "third"],
  );
  assert.ok(writes[1]!.at - writes[0]!.at >= 15, "Expected delayBeforeMs between steps");
});

test("Legacy createSubmitSafeWriter and createMouseSeqGuard remain backward compatible", async () => {
  const written: string[] = [];
  const submitWriter = createSubmitSafeWriter((chunk) => {
    written.push(chunk);
  }, 15);
  assert.equal(await submitWriter("hello\r"), true);
  assert.deepEqual(written, ["hello", "\r"]);

  const mouseOut: string[] = [];
  const guard = createMouseSeqGuard((d) => mouseOut.push(d), { flushMs: 20 });
  guard.push("abc\x1b[<64;10;");
  assert.deepEqual(mouseOut, ["abc"]);
  guard.push("5Mxyz");
  assert.deepEqual(mouseOut, ["abc", "\x1b[<64;10;5Mxyz"]);
  guard.flush();
});
