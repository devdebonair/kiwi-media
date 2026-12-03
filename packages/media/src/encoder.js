import { execFile } from "node:child_process";

// How video that has to be re-encoded gets its H.264: on an NVIDIA GPU (NVENC) where this machine has a working
// one, otherwise on the CPU (libx264). Anything that fails on the GPU before producing output is run again on the CPU.
export const SOFTWARE = "libx264";
export const NVENC = "h264_nvenc";

const RETRY_MS = 10 * 60_000;
let found = null;

// A listed encoder says nothing about the hardware or driver behind it, so a few frames are actually encoded.
const encodes = encoder => new Promise(resolve => {
  execFile("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=256x256:d=0.2", "-pix_fmt", "yuv420p", "-c:v", encoder, "-f", "null", "-"],
    { timeout: 15_000 }, error => resolve(!error));
});

// The encoder to try first. A working GPU is remembered; a missing one is looked for again later, since the driver
// may only have been busy. KIWI_VIDEO_ENCODER=libx264 keeps everything on the CPU.
export async function videoEncoder({ env = process.env, probe = encodes, now = Date.now } = {}) {
  if (env.KIWI_VIDEO_ENCODER === SOFTWARE) return SOFTWARE;
  if (probe !== encodes) return await probe(NVENC) ? NVENC : SOFTWARE;
  if (!found || (found.expires && found.expires < now())) {
    const entry = found = { expires: 0, encoder: null };
    entry.encoder = probe(NVENC).then(works => { if (!works) entry.expires = now() + RETRY_MS; return works ? NVENC : SOFTWARE; });
  }
  return found.encoder;
}

// Before the input: decode on the GPU too where it can. ffmpeg quietly decodes on the CPU what the card cannot
// (10-bit H.264, for one).
export const decodeArgs = encoder => encoder === NVENC ? ["-hwaccel", "cuda"] : [];

// The two quality settings give about the same picture and size (SSIM measured on 1080p anime). NVENC's quality
// numbers run on a different scale from libx264's CRF.
export function encodeArgs(encoder = SOFTWARE, { forcedKeyframes = false } = {}) {
  if (encoder === SOFTWARE) return ["-c:v", SOFTWARE, "-preset", "veryfast", "-crf", "23"];
  // Forced keyframes must be IDR frames for each HLS segment to start cleanly.
  return ["-c:v", encoder, "-preset", "p4", "-rc", "vbr", "-cq", "29", "-b:v", "0", ...(forcedKeyframes ? ["-forced-idr", "1"] : [])];
}
