import { describe, expect, it, vi } from "vitest";
import { createBridgeMediaUploader } from "../src/media-hydrator.js";

// Real run: the self-hosted relay answered the object lifetime in
// epoch milliseconds. The lifetime checks here use Date.parse and the phone
// decodes it as text, so one tool image froze the phone's conversation view.
describe("media upload result from a self-hosted relay", () => {
  it.each([
    ["epoch milliseconds", Date.parse("2027-01-01T05:00:00.000Z")],
    ["ISO time", "2027-01-01T05:00:00.000Z"],
  ])("reads the relay's %s as ISO time", async (_label, expiresAt) => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: "m1", url: "https://relay.example.test/selfhost/media/m1/c", expiresAt, size: 4 }), { status: 201 }));
    const uploader = createBridgeMediaUploader({ bridgeUrl: "wss://relay.example.test/cc-bridge/connect", token: "t", engine: "cc", fetchImpl: fetchImpl as unknown as typeof fetch });
    const media = await uploader.upload({ source: "data_uri", dataBase64: Buffer.from("data").toString("base64"), filename: "note.bin", mimeType: "application/octet-stream" }, "s1");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(media.expiresAt).toBe("2027-01-01T05:00:00.000Z");
    // The relay echoes neither name nor type; phones open only known image types.
    expect(media.filename).toBe("note.bin");
    expect(media.mimeType).toBe("application/octet-stream");
  });
});
