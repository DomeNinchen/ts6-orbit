import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { loudnessFilter, parseEbur128Summary, LoudnessStore, measureFile } from "./loudness.js";
import { pcmArgs } from "./pipeline.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

test("a loud track is turned down by a plain gain", () => {
  assert.equal(loudnessFilter({ lufs: -8.25, truePeakDb: 2.1 }, -16), "volume=-7.75dB");
});

test("a quiet track whose peaks would pass -1.5 dBTP gets the limiter", () => {
  // Rubinstein/Chopin from the stage-0 measurement: +7.27 dB would put the peaks at +3.4 dBTP
  assert.equal(loudnessFilter({ lufs: -23.27, truePeakDb: -3.9 }, -16), "volume=7.27dB,alimiter=limit=0.8414:level=false");
});

test("a quiet track with headroom is raised without a limiter", () => {
  assert.equal(loudnessFilter({ lufs: -18.3, truePeakDb: -6 }, -16), "volume=2.30dB");
});

test("a track already on target, silence and broken values get no filter", () => {
  assert.equal(loudnessFilter({ lufs: -16.02, truePeakDb: -3 }, -16), null);
  assert.equal(loudnessFilter({ lufs: -100, truePeakDb: -100 }, -16), null);
  assert.equal(loudnessFilter({ lufs: -Infinity, truePeakDb: -Infinity }, -16), null);
  assert.equal(loudnessFilter({ lufs: NaN, truePeakDb: 0 }, -16), null);
});

test("the target is the bot's own setting", () => {
  assert.equal(loudnessFilter({ lufs: -8, truePeakDb: -1 }, -23), "volume=-15.00dB");
});

test("parses ffmpeg's ebur128 summary", () => {
  const stderr = `[Parsed_ebur128_0 @ 0x55] t: 9.9  TARGET:-23 LUFS    M: -18.1 S: -18.0     I: -18.0 LUFS       LRA:   0.0 LU  TPK: -14.9 -14.9 dBFS
[Parsed_ebur128_0 @ 0x55] Summary:

  Integrated loudness:
    I:         -18.0 LUFS
    Threshold: -28.0 LUFS

  Loudness range:
    LRA:         0.0 LU
    Threshold:   0.0 LUFS
    LRA low:     0.0 LUFS
    LRA high:    0.0 LUFS

  True peak:
    Peak:      -14.9 dBFS
`;
  assert.deepEqual(parseEbur128Summary(stderr), { lufs: -18, truePeakDb: -14.9 });
  assert.equal(parseEbur128Summary("no summary here"), null);
  assert.deepEqual(parseEbur128Summary("Summary:\n I: -inf LUFS\n True peak:\n    Peak: -inf dBFS"), { lufs: -Infinity, truePeakDb: -Infinity });
});

test("switched off, the decoder arguments are exactly the ones used before", () => {
  const before = ["-i", "/music/a.opus", "-f", "s16le", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2", "-loglevel", "error", "pipe:1"];
  assert.deepEqual(pcmArgs(["-i", "/music/a.opus"]), before);
  assert.deepEqual(pcmArgs(["-i", "/music/a.opus"], null), before);
  assert.deepEqual(pcmArgs(["-i", "/music/a.opus"], "volume=-3.00dB").slice(0, 4), ["-i", "/music/a.opus", "-af", "volume=-3.00dB"]);
});

function fakePrisma() {
  const rows = new Map<string, any>();
  return {
    rows,
    audioLoudness: {
      findUnique: async ({ where }: any) => rows.get(where.key) ?? null,
      upsert: async ({ where, create, update }: any) => { rows.set(where.key, rows.has(where.key) ? { ...rows.get(where.key), ...update } : create); },
    },
  } as any;
}

function sineFile(dir: string, name: string, volume: number): string {
  const file = path.join(dir, name);
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=f=440:d=6,volume=${volume}`, "-ac", "2", file]);
  assert.equal(r.status, 0, r.stderr?.toString());
  return file;
}

test("a database error while a station is measured in the background is logged, not thrown at the process", async () => {
  let reads = 0;
  const findUnique = async () => { if (++reads > 1) throw new Error("database is locked"); return null; };
  const store = new LoudnessStore({ audioLoudness: { findUnique } } as any);
  assert.equal(await store.filterFor({ id: "r", title: "r", filePath: "", source: "radio", streamUrl: "https://example.com/r" }, -16), null);
  await new Promise((r) => setTimeout(r, 20)); // an unhandled rejection would fail the test here
  assert.equal(reads, 2);
});

test("real ffmpeg: measuring, storing, reusing, and re-measuring a replaced file", { skip: !hasFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loudness-"));
  try {
    const file = sineFile(dir, "a.wav", 0.5);
    const m = await measureFile(file);
    // ffmpeg's sine is 1/8 full scale, halved = 1/16, and -ac 2 puts the mono center into each channel at -3 dB;
    // stereo sine of amplitude A per channel: 20*log10(A) - 0.69 -> 20*log10(0.0625*0.7071) - 0.69 = -27.8 LUFS
    assert.ok(m && Math.abs(m.lufs - -27.8) < 0.5, `expected about -27.8 LUFS, got ${m?.lufs}`);
    const prisma = fakePrisma();
    const store = new LoudnessStore(prisma);
    const first = await store.forFile(file);
    assert.equal(prisma.rows.get(file).lufs, first!.lufs);
    prisma.rows.get(file).lufs = 99; // a stored value is used as it is, not measured again
    assert.equal((await store.forFile(file))!.lufs, 99);
    const later = new Date(Date.now() + 5000);
    sineFile(dir, "a.wav", 0.05);
    fs.utimesSync(file, later, later);
    const replaced = await store.forFile(file);
    // 10x quieter = 20 dB lower
    assert.ok(Math.abs(replaced!.lufs - (first!.lufs - 20)) < 1, `a replaced file is measured again, got ${replaced!.lufs}`);
    assert.equal(await store.forFile(path.join(dir, "missing.wav")), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("real ffmpeg: no filter is bit-identical, the filter brings the track to the target", { skip: !hasFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loudness-"));
  try {
    const file = sineFile(dir, "b.wav", 0.05);
    const decode = (args: string[]) => spawnSync("ffmpeg", args, { maxBuffer: 64 * 1024 * 1024 }).stdout as Buffer;
    const plain = decode(["-i", file, "-f", "s16le", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2", "-loglevel", "error", "pipe:1"]);
    assert.ok(plain.length > 0);
    assert.ok(decode(pcmArgs(["-i", file])).equals(plain), "switched off must not change a single sample");

    const m = (await measureFile(file))!;
    const normalized = decode(pcmArgs(["-i", file], loudnessFilter(m, -16)));
    const raw = path.join(dir, "out.raw");
    fs.writeFileSync(raw, normalized);
    const r = spawnSync("ffmpeg", ["-nostdin", "-hide_banner", "-f", "s16le", "-ar", "48000", "-ac", "2", "-i", raw, "-af", "ebur128=peak=true", "-f", "null", "-"]);
    const out = parseEbur128Summary(r.stderr.toString())!;
    assert.ok(Math.abs(out.lufs - -16) < 0.5, `normalized to about -16 LUFS, got ${out.lufs}`);
    assert.ok(out.truePeakDb <= -1.3, `peaks stay below the ceiling, got ${out.truePeakDb}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
