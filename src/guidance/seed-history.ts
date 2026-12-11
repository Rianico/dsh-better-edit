/**
 * Historical seed ledger: the identity of every guidance body shipped from
 * v0.2.1 onward, so an old compiled default classifies "refresh", not "preserve".
 *
 * Provenance: each body was rendered from that tag's own `src/prompts.ts` plus
 * its `order` default (`src/guidance/resolve.ts`, or `src/guidance.ts` before
 * the v0.3.0 split) via `git show`; the v0.2.1 body is that tag's fenced
 * `EDIT_GUIDANCE`, the bytes `0.2.1`–`0.3.0` seed. Bodies were projected with
 * the v1 projection and hashed with `seedHash` from `./seed.js`; seeding never
 * depended on the preset id, so bodies are keyed by `<tag>/<file>` and every
 * preset maps to the same per-file array.
 */
import type { GuidanceFile } from "./seed.js";

const READ_HISTORY: readonly string[] = [
  "2365d8f5cc324776bb5ce1f1e07d071e6048472f4692ed9ae34282725c6f300d",
  "db5610063ac32cabe64cd50db50e98df6198b25e9e0a95924edb99a57ca7d9a3",
  "26af6f4e56e2bdecdbe840355753fd11d11e87288d1aa492b69e25bcc758066c",
  "6ef12232f2c060412eff4c0702d842efc8b79c610158dacc51eafc5cfac905bb",
  "aad5701eda51f72d76309d3fcb8f551a86fd5e18bd10d5bd2a59f5b3d036f866",
  "00deea359ed053b2671d954e97fb63217f7aaf4ecbca8f8ed5ce316e21edad1c",
];

const EDIT_HISTORY: readonly string[] = [
  "e580f4a65bc443784239241e4acb3be28ba4b109fb3983019d248f8302706485",
  "4f452892e9cc90740ed436c313648b6b733957af781fde2169edd57ddac9e3db",
  "5b9e9e0163242730b5b731b236da63ac5f9b7d2b3092df2bc25a47c44e5fd51b",
  "5304264b819a027ad953e2d6ebd0f90c6f7a4be2ce20357198e31d1b3f0dca40",
  "080040c2e9d653506ce57eb945b8e4d3e9227aa5c45587531976edf547c37691",
  "bef02978358bdcbe2039686b008596f13cbaedf15345c27dc5a010400eddc126",
  "c451f4590d63a7227a386af5afb5264ce7793a4d5684165d281c741626fc9b0d",
  "b2b4a0eb5ec31f7bb9274d6016c859e01bdaa3bb02aa3fe4938fb345bbd224c6",
  "7b56ffe92a5852438ab40e59c8ddcd9047d0e6b92a0f69568fdcf4acfa0135d1",
  "6598fb677d96bcfaf1393a5d0fccb77376240c017eec1581a5b17c5455b55965",
  "ff0c39c382f408eb0d0be7afb6901ecc6bf2b755e40da2337fdae5aae671d238",
  "79df738b3424e7ebd5b9bbe596a7bbffbf3b4827cdb611abd33b9b22a842eefa",
  "10ea02e3c6f65dab6a187e7041605e62a25556e76238309909e69c4093147ecc",
  "8937f9d4a06f7a59e1e87cd8570dd4a75324df49cfacfd5c179218f2f97b8c69",
  "e5f802e7f1dcb6863237a848814d2940ab167f0e6906a57a50684e93ceb5dc75",
  "6c78bfa11fb383cf9b9a07dba36d2c1f8f32cdcc18d7f0a7ba4d22a17b76f44a",
  "44cea6e334bb32454b0cc0d0559c21dc48a5555329f3978dad2acf66bd336526",
];

const UNDO_HISTORY: readonly string[] = [
  "9b78d9fafd525b52dc1760e8e43c4bc3c48c3843a6300601d9ffa4081f0f20dd",
  "b89f7f9ac230f167837d4be9904e74d5b2811c33ed64d02e0faf9c589b149416",
  "7ccc18acd258dc659bd84c6cbe6b201ac0959b7bd530da847b357ab42682d3c4",
  "771a24976b077495e5971e6bb454aeba231debc8eba2ae7c32e9211c08736cee",
];

/** Presets the plugin seeds; mirrors `DEFAULT_PRESETS` in `./materialize.js`. */
type SeededPreset = "standard" | "ptc" | "minimal" | "cordis";

/** Section files a seeded guidance directory carries. */
type SeededFileName = "read.md" | "edit.md" | "undo_last_edit.md";

/** The 12 seeded override-file keys, as a closed union. */
type SeededKey = `${SeededPreset}/${SeededFileName}`;

/**
 * Every hash this plugin has ever seeded, per override file. Presets share the
 * same per-file array because seeding never depended on the preset id.
 *
 * The `satisfies` clause proves the literal carries all 12 seeded keys; the
 * annotation keeps the lookup surface keyed by {@link GuidanceFile}.
 */
export const KNOWN_HISTORICAL_SEEDS: Readonly<Record<GuidanceFile, readonly string[]>> = {
  "standard/read.md": READ_HISTORY,
  "standard/edit.md": EDIT_HISTORY,
  "standard/undo_last_edit.md": UNDO_HISTORY,
  "ptc/read.md": READ_HISTORY,
  "ptc/edit.md": EDIT_HISTORY,
  "ptc/undo_last_edit.md": UNDO_HISTORY,
  "minimal/read.md": READ_HISTORY,
  "minimal/edit.md": EDIT_HISTORY,
  "minimal/undo_last_edit.md": UNDO_HISTORY,
  "cordis/read.md": READ_HISTORY,
  "cordis/edit.md": EDIT_HISTORY,
  "cordis/undo_last_edit.md": UNDO_HISTORY,
} satisfies Record<SeededKey, readonly string[]>;
