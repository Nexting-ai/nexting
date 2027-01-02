/**
 * generate-audio — Calls OpenAI TTS API to generate speech audio from text.
 *
 * Env vars:
 *   TTS_API_KEY  — API key (falls back to IMAGE_API_KEY, then OPENAI_API_KEY)
 *   TTS_BASE_URL — Base URL (falls back to IMAGE_BASE_URL, OPENAI_BASE_URL, then https://api.openai.com)
 *   TTS_MODEL    — Model name (default: tts-1)
 *
 * Returns a local URL that the device can download/play.
 */

import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { ServerToolDef } from "./types.js";

const GENERATED_DIR = join(tmpdir(), "pinclaw-generated");

function ensureDir(): void {
  if (!existsSync(GENERATED_DIR)) {
    mkdirSync(GENERATED_DIR, { recursive: true });
  }
}

const tool: ServerToolDef = {
  name: "generate_audio",
  description:
    "Generate speech audio from text using OpenAI TTS. " +
    "Returns a URL to the audio file. " +
    "Use this when the user asks to generate audio, speech, narration, or voice output for specific text.",
  parameters: [
    {
      name: "text",
      type: "string",
      required: true,
      description: "The text to convert to speech",
    },
    {
      name: "voice",
      type: "string",
      required: false,
      description:
        '"alloy" (default), "echo", "fable", "onyx", "nova", or "shimmer"',
    },
    {
      name: "speed",
      type: "number",
      required: false,
      description: "Speed from 0.25 to 4.0 (default 1.0)",
    },
  ],
  async execute(params, context) {
    const apiKey =
      process.env.TTS_API_KEY ||
      process.env.IMAGE_API_KEY ||
      process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "TTS_API_KEY, IMAGE_API_KEY, or OPENAI_API_KEY not set. Add it to your environment to enable audio generation.",
      );
    }

    const text = params.text as string;
    if (!text) throw new Error("text is required");

    const voice = (params.voice as string) || "alloy";
    const speed = (params.speed as number) || 1.0;
    const baseUrl = (
      process.env.TTS_BASE_URL ||
      process.env.IMAGE_BASE_URL ||
      process.env.OPENAI_BASE_URL ||
      "https://api.openai.com"
    ).replace(/\/+$/, "");
    const model = process.env.TTS_MODEL || "tts-1";

    context.log.info(
      `[generate_audio] Generating audio`,
    );

    const response = await fetch(`${baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        input: text,
        voice,
        speed,
        response_format: "mp3",
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!response.ok) {
      await response.body?.cancel();
      context.log.error(
        `[generate_audio] API error: ${response.status}`,
      );
      throw new Error(
        `Audio generation failed (${response.status})`,
      );
    }

    ensureDir();
    const filename = `${randomUUID()}.mp3`;
    const filePath = join(GENERATED_DIR, filename);
    const buf = Buffer.from(await response.arrayBuffer());
    writeFileSync(filePath, buf);

    const sizeMB = (buf.length / 1024 / 1024).toFixed(2);
    context.log.info(
      `[generate_audio] Saved audio (${sizeMB} MB)`,
    );

    // Try cloud upload for remote accessibility, fall back to local URL
    const cloudUrl = await context.uploadMedia?.(filename, buf, "audio/mpeg");
    const audioUrl = cloudUrl || `/media/generated/${filename}`;

    return `Audio generated successfully.\nFile: ${filename}\nSize: ${sizeMB} MB\nURL: ${audioUrl}\n\nThe audio file has been generated and is available for download. Tell the user the audio was generated (voice: ${voice}, ${text.length} chars).\n\n[Audio: ${filename}](${audioUrl})`;
  },
};

export default tool;
