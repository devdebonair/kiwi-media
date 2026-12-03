import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { decodeArgs, encodeArgs, NVENC, SOFTWARE, videoEncoder } from "../src/encoder.js";
import { createHlsSessions, startRemux } from "../src/stream.js";

test("the GPU is used only when it can really encode, and can be switched off", async () => {
  assert.equal(await videoEncoder({ env: {}, probe: async () => true }), NVENC);
  assert.equal(await videoEncoder({ env: {}, probe: async () => false }), SOFTWARE);
  assert.equal(await videoEncoder({ env: { KIWI_VIDEO_ENCODER: "libx264" }, probe: () => assert.fail("not looked for") }), SOFTWARE);
  assert.deepEqual(decodeArgs(SOFTWARE), []);
  assert.ok(encodeArgs(NVENC, { forcedKeyframes: true }).includes("-forced-idr"));
});

// An encoder ffmpeg does not have fails the way a missing or busy GPU does: at once, with no output.
test("an encoder that cannot start hands the stream to the CPU", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kiwi-encoder-"));
  const sessions = createHlsSessions({ directory: join(directory, "hls") });
  try {
    const input = join(directory, "in.mp4"), output = join(directory, "out.mp4");
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:d=2", "-f", "lavfi", "-i", "sine=duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", input]);
    const reasons = [], onFallback = reason => reasons.push(reason);
    const job = startRemux({ input, video: "transcode", encoder: "no_such_encoder", onFallback });
    await writeFile(output, await buffer(job.stream));
    assert.equal(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", output]).toString().trim(), "h264");
    const { id } = await sessions.start({ input, video: "transcode", encoder: "no_such_encoder", onFallback });
    assert.match(await readFile(sessions.file(id, "index.m3u8"), "utf8"), /#EXTINF/);
    assert.equal(reasons.length, 2);
  } finally { sessions.closeAll(); await rm(directory, { recursive: true, force: true }); }
});
