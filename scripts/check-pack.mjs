import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

const outputDirectory = mkdtempSync(join(tmpdir(), "openclaw-codex-voice-pack-"));
const packed = execFileSync("pnpm", ["pack", "--pack-destination", outputDirectory, "--json"], {
  encoding: "utf8",
});
const { filename } = JSON.parse(packed);
const archivePath = isAbsolute(filename) ? filename : join(outputDirectory, filename);
const listing = execFileSync("tar", ["-tzf", archivePath], {
  encoding: "utf8",
})
  .trim()
  .split("\n")
  .sort();
const expected = [
  "package/LICENSE",
  "package/README.md",
  "package/THIRD_PARTY_NOTICES.md",
  "package/dist/index.d.ts",
  "package/dist/index.js",
  "package/dist/realtime-bridge.d.ts",
  "package/dist/realtime-bridge.js",
  "package/dist/webrtc-audio-buffer.d.ts",
  "package/dist/webrtc-audio-buffer.js",
  "package/dist/webrtc-audio-peer.d.ts",
  "package/dist/webrtc-audio-peer.js",
  "package/openclaw.plugin.json",
  "package/package.json",
].sort();

if (JSON.stringify(listing) !== JSON.stringify(expected)) {
  throw new Error(`Unexpected package contents:\n${listing.join("\n")}`);
}

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
if (manifest.version !== "0.1.0") {
  throw new Error(`Unexpected package version: ${manifest.version}`);
}
