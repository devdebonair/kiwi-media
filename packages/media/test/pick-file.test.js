import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.KIWI_DATA_DIR ||= mkdtempSync(join(tmpdir(), "kiwi-pick-"));
const { isExtraFile, pickFile } = await import("../src/torbox.js");

// The layout of a real season pack: episodes at the top, a Specials folder whose files reuse the numbers 01–06,
// creditless openings and endings, and logs.
const root = "[WBDP] Maken-Ki [BD][1080p-FLAC-FLAC]";
const pack = [
  { id: 1, name: `${root}/[WBDP] 01 - The Day of the Divine Contract [BD][1080p-FLAC-FLAC] [AA219AAE].mkv`, size: 1.7e9 },
  { id: 2, name: `${root}/[WBDP] 02 - Girls are Awesome [BD][1080p-FLAC-FLAC] [F06B9A75].mkv`, size: 1.6e9 },
  { id: 11, name: `${root}/[WBDP] 11 - Macaron's Limited Special Offer Day [BD][1080p-FLAC-FLAC] [7B452080].mkv`, size: 1.3e9 },
  { id: 20, name: `${root}/[WBDP] ED - 01 [BD][1080p-FLAC-FLAC] [368C4BB8].mkv`, size: 7e7 },
  { id: 21, name: `${root}/[WBDP] OP [BD][1080p-FLAC-FLAC] [72390FFA].mkv`, size: 7e7 },
  { id: 27, name: `${root}/Specials/[WBDP] 01 - Heart-Pounding! Maken-Hime! Secret Training 1 [BD][1080p-FLAC-FLAC] [5B92F103].mkv`, size: 3.6e8 },
  { id: 28, name: `${root}/Specials/[WBDP] 02 - Heart-Pounding! Maken-Hime! Secret Training 2 [BD][1080p-FLAC-FLAC] [EBFE121A].mkv`, size: 3.6e8 },
  { id: 40, name: `${root}/log/[WBDP] 02 - Girls are Awesome [BD][1080p-FLAC-FLAC] [F06B9A75].mkv.log`, size: 1400 },
];
const special = "[WBDP] 02 - Heart-Pounding! Maken-Hime! Secret Training 2 [BD][1080p-FLAC-FLAC] [EBFE121A].mkv";

test("an episode is found in a pack whose files drop the show name", () => {
  assert.equal(pickFile(pack, { type: "episode", season: 1, episode: 2, absolute: 2, isAnime: true })?.id, 2);
  assert.equal(pickFile(pack, { type: "episode", season: 1, episode: 2, absolute: null, isAnime: false })?.id, 2, "a first season's episode numbers count when there is no absolute number");
});

test("a regular episode never plays a special, even when the indexer points at one", () => {
  assert.equal(pickFile(pack, { type: "episode", season: 1, episode: 2, absolute: 2, isAnime: true }, { fileName: special })?.id, 2);
  // A pack holding only specials has nothing for a regular episode.
  assert.equal(pickFile(pack.filter(file => file.name.includes("/Specials/")), { type: "episode", season: 1, episode: 2, absolute: 2, isAnime: true }), null);
});

test("a special (season 0) can be played from the Specials folder", () => {
  assert.equal(pickFile(pack, { type: "episode", season: 0, episode: 2, absolute: null, isAnime: true }, { fileName: special })?.id, 28);
});

test("extras are recognized by folder or by an OP/ED/OVA tag, not by a word in an episode title", () => {
  assert.equal(isExtraFile(pack[0]), false);
  assert.equal(isExtraFile(pack[2]), false, "'Special Offer' is an episode title");
  for (const file of [pack[3], pack[4], pack[5]]) assert.equal(isExtraFile(file), true, file.name);
  for (const name of ["Show/NCOP/Show NCOP1.mkv", "[Group] Show - NCED 02 [1080p].mkv", "[Group] Show OVA 2 [1080p].mkv", "Show/Extras/Interview.mkv"]) assert.equal(isExtraFile({ name }), true, name);
  for (const name of ["[Group] Ed Edd n Eddy - 03 [1080p].mkv", "Show.S01E02.Specialist.1080p.mkv", "Show S01/Show.S01E05.1080p.mkv"]) assert.equal(isExtraFile({ name }), false, name);
});

test("a movie still plays when its only file sits in an oddly named folder", () => {
  assert.equal(pickFile([{ id: 1, name: "Bonus/Movie.2001.1080p.mkv", size: 5e9 }], { type: "movie", names: ["Movie"], year: 2001 })?.id, 1);
});
