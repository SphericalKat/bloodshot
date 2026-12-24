import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

const BLOODSHOT = fileURLToPath(new URL("../bloodshot", import.meta.url));

type RGB = [number, number, number];

interface Fill {
  x: number;
  y: number;
  w: number;
  h: number;
  c: RGB;
}

interface ImgSpec {
  w: number;
  h: number;
  bg: RGB;
  fills: Fill[];
}

interface MaskSpec {
  x: number;
  y: number;
  w: number;
  h: number;
  label?: string;
}

interface RectJson {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface JsonResult {
  passed: boolean;
  dimension_mismatch: boolean;
  expected_w: number;
  expected_h: number;
  actual_w: number;
  actual_h: number;
  total_pixels: number;
  compared_pixels: number;
  masked_pixels: number;
  mismatched_pixels: number;
  mismatch_pct: number;
  mean_delta_e: number;
  max_delta_e: number;
  overall_dirty: RectJson | null;
  dirty_regions: RectJson[];
  shift: { dx: number; dy: number; confidence: number } | null;
  summary: string;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  json: JsonResult | null;
}

interface Reply {
  runs: RunResult[];
}

type Act =
  | { kind: "identity"; a: ImgSpec; flags: string[] }
  | { kind: "symmetry"; a: ImgSpec; b: ImgSpec; flags: string[] }
  | { kind: "shift"; a: ImgSpec; b: ImgSpec; dx: number; dy: number; flags: string[] }
  | {
      kind: "mask";
      a: ImgSpec;
      b: ImgSpec;
      masks: MaskSpec[];
      rawMasks?: string[];
      expectation: "pass" | "fail" | "usage";
      expectedMasked: number;
      expectedMismatched: number;
      flags: string[];
    }
  | { kind: "dim"; a: ImgSpec; b: ImgSpec; flags: string[] }
  | {
      kind: "flag";
      a: ImgSpec;
      b: ImgSpec;
      flags: string[];
      expectCode: 0 | 1 | 2;
      expectPassed?: boolean;
      expectShiftNull?: boolean;
      expectMismatchedPositive?: boolean;
      expectExactMismatch?: number;
      why: string;
    }
  | { kind: "usage"; a: ImgSpec; b: ImgSpec; rawArgs: string[]; why: string };

interface App {
  dir: string;
  seq: number;
}

const BG_DARK: RGB = [30, 40, 50];
const BG_LIGHT: RGB = [245, 245, 245];
const FG_GOLD: RGB = [220, 200, 80];
const FG_RED: RGB = [220, 30, 30];
const FG_GREEN: RGB = [30, 200, 90];

function solid(w: number, h: number, bg: RGB): ImgSpec {
  return { w, h, bg, fills: [] };
}

function block(w: number, h: number, bg: RGB, fill: Fill): ImgSpec {
  return { w, h, bg, fills: [fill] };
}

function encodePpm(spec: ImgSpec): Uint8Array {
  const px = new Uint8Array(spec.w * spec.h * 3);
  for (let i = 0; i < spec.w * spec.h; i++) {
    px[i * 3] = spec.bg[0];
    px[i * 3 + 1] = spec.bg[1];
    px[i * 3 + 2] = spec.bg[2];
  }
  for (const f of spec.fills) {
    for (let y = Math.max(0, f.y); y < Math.min(spec.h, f.y + f.h); y++) {
      for (let x = Math.max(0, f.x); x < Math.min(spec.w, f.x + f.w); x++) {
        const i = (y * spec.w + x) * 3;
        px[i] = f.c[0];
        px[i + 1] = f.c[1];
        px[i + 2] = f.c[2];
      }
    }
  }
  const head = `P6\n${spec.w} ${spec.h}\n255\n`;
  const out = new Uint8Array(head.length + px.length);
  for (let i = 0; i < head.length; i++) out[i] = head.charCodeAt(i);
  out.set(px, head.length);
  return out;
}

function writeImage(app: App, spec: ImgSpec): string {
  const name = `img_${app.seq++}.ppm`;
  const path = join(app.dir, name);
  writeFileSync(path, encodePpm(spec));
  return path;
}

function runBloodshot(args: string[]): RunResult {
  const r = spawnSync(BLOODSHOT, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const stdout = r.stdout ?? "";
  const stderr = r.stderr ?? "";
  let json: JsonResult | null = null;
  try {
    const parsed = JSON.parse(stdout);
    if (parsed && typeof parsed === "object") json = parsed as JsonResult;
  } catch {
    json = null;
  }
  return { code: r.status ?? -1, stdout, stderr, json };
}

function runPair(app: App, a: ImgSpec, b: ImgSpec, flags: string[]): RunResult {
  const pa = writeImage(app, a);
  const pb = writeImage(app, b);
  return runBloodshot(["diff", pa, pb, "--json", ...flags]);
}

function formatMask(m: MaskSpec): string {
  const base = `${m.x},${m.y},${m.w},${m.h}`;
  return m.label === undefined ? base : `${base}:${m.label}`;
}

const cli = host<App, Act, Reply>({
  open: () => ({ dir: mkdtempSync(join(tmpdir(), "bloodshot-tear-")), seq: 0 }),
  act(app, action): Reply {
    switch (action.kind) {
      case "identity":
        return { runs: [runPair(app, action.a, action.a, action.flags)] };
      case "symmetry": {
        const pa = writeImage(app, action.a);
        const pb = writeImage(app, action.b);
        const forward = runBloodshot(["diff", pa, pb, "--json", ...action.flags]);
        const reverse = runBloodshot(["diff", pb, pa, "--json", ...action.flags]);
        return { runs: [forward, reverse] };
      }
      case "shift": {
        const pa = writeImage(app, action.a);
        const pb = writeImage(app, action.b);
        const forward = runBloodshot(["diff", pa, pb, "--json", ...action.flags]);
        const reverse = runBloodshot(["diff", pb, pa, "--json", ...action.flags]);
        return { runs: [forward, reverse] };
      }
      case "mask": {
        const pa = writeImage(app, action.a);
        const pb = writeImage(app, action.b);
        const maskValues = action.rawMasks ?? action.masks.map(formatMask);
        const maskArgs: string[] = [];
        for (const value of maskValues) maskArgs.push("--mask", value);
        return { runs: [runBloodshot(["diff", pa, pb, "--json", ...action.flags, ...maskArgs])] };
      }
      case "dim": {
        const pa = writeImage(app, action.a);
        const pb = writeImage(app, action.b);
        const forward = runBloodshot(["diff", pa, pb, "--json", ...action.flags]);
        const reverse = runBloodshot(["diff", pb, pa, "--json", ...action.flags]);
        return { runs: [forward, reverse] };
      }
      case "flag":
        return { runs: [runPair(app, action.a, action.b, action.flags)] };
      case "usage": {
        const pa = writeImage(app, action.a);
        const pb = writeImage(app, action.b);
        const args = action.rawArgs.map((arg) => {
          if (arg === "$A") return pa;
          if (arg === "$B") return pb;
          if (arg === "$MISSING") return join(app.dir, "missing-file.ppm");
          return arg;
        });
        return { runs: [runBloodshot(["diff", ...args])] };
      }
    }
  },
  close(app) {
    rmSync(app.dir, { recursive: true, force: true });
  },
});

function assertUsage(r: RunResult, context: string): void {
  assert(r.code === 2, "usage-exit-code", `${context}: expected exit 2, got ${r.code}; stdout=${r.stdout.slice(0, 160)} stderr=${r.stderr.slice(0, 160)}`);
  assert(r.stderr.trim().length > 0 && r.stderr.trim().startsWith("error:"), "usage-error-message", `${context}: stderr missing error prefix: ${JSON.stringify(r.stderr.slice(0, 160))}`);
  assert(r.stdout.trim() === "", "usage-no-stdout", `${context}: exit 2 wrote stdout: ${JSON.stringify(r.stdout.slice(0, 160))}`);
  assert(r.json === null, "usage-no-json", `${context}: exit 2 wrote parseable JSON`);
}

function assertFiniteJson(r: RunResult, context: string): void {
  assert(!/NaN|Infinity/.test(r.stdout), "json-no-nonfinite-token", `${context}: stdout contains NaN/Infinity: ${r.stdout.slice(0, 200)}`);
  assert(r.json !== null, "json-parses", `${context}: exit ${r.code} stdout is not JSON: ${r.stdout.slice(0, 200)}`);
  const j = r.json;
  const numbers: Array<[string, number]> = [
    ["expected_w", j.expected_w],
    ["expected_h", j.expected_h],
    ["actual_w", j.actual_w],
    ["actual_h", j.actual_h],
    ["total_pixels", j.total_pixels],
    ["compared_pixels", j.compared_pixels],
    ["masked_pixels", j.masked_pixels],
    ["mismatched_pixels", j.mismatched_pixels],
    ["mismatch_pct", j.mismatch_pct],
    ["mean_delta_e", j.mean_delta_e],
    ["max_delta_e", j.max_delta_e],
  ];
  for (const [field, value] of numbers) {
    assert(typeof value === "number" && Number.isFinite(value), "json-finite-numbers", `${context}: ${field}=${value}`);
  }
  assert(typeof j.passed === "boolean" && typeof j.dimension_mismatch === "boolean", "json-shape", `${context}: boolean fields missing`);
  assert(Array.isArray(j.dirty_regions), "json-shape", `${context}: dirty_regions is not an array`);
  assert(j.mismatched_pixels >= 0 && j.compared_pixels >= 0 && j.masked_pixels >= 0, "json-shape", `${context}: negative pixel count`);
  if (j.shift !== null) {
    assert(
      Number.isFinite(j.shift.dx) &&
        Number.isFinite(j.shift.dy) &&
        Number.isFinite(j.shift.confidence) &&
        j.shift.confidence >= 0 &&
        j.shift.confidence <= 1,
      "json-finite-numbers",
      `${context}: invalid shift ${JSON.stringify(j.shift)}`,
    );
  }
}

function assertExitContract(r: RunResult, context: string): void {
  assert(r.code === 0 || r.code === 1 || r.code === 2, "exit-code-domain", `${context}: unexpected exit code ${r.code}`);
  if (r.code === 2) {
    assertUsage(r, context);
    return;
  }
  assertFiniteJson(r, context);
  const j = r.json;
  assert(r.code === 0 ? j.passed === true : j.passed === false, "exit-code-matches-passed", `${context}: exit ${r.code} but passed=${j.passed}`);
  assert(r.stderr.trim() === "", "success-stderr-empty", `${context}: exit ${r.code} wrote stderr: ${JSON.stringify(r.stderr.slice(0, 160))}`);
}

function assertSymmetryStats(forward: RunResult, reverse: RunResult, context: string): void {
  assertExitContract(forward, `${context} forward`);
  assertExitContract(reverse, `${context} reverse`);
  const f = forward.json;
  const r = reverse.json;
  assert(f.passed === r.passed, "symmetry-passed", `${context}: passed forward=${f.passed} reverse=${r.passed}`);
  assert(f.mismatched_pixels === r.mismatched_pixels, "symmetry-mismatch-pixels", `${context}: mismatched forward=${f.mismatched_pixels} reverse=${r.mismatched_pixels}`);
  assert(f.mismatch_pct === r.mismatch_pct, "symmetry-mismatch-pct", `${context}: mismatch_pct forward=${f.mismatch_pct} reverse=${r.mismatch_pct}`);
  assert(f.max_delta_e === r.max_delta_e, "symmetry-max-delta-e", `${context}: max_delta_e forward=${f.max_delta_e} reverse=${r.max_delta_e}`);
  assert(f.mean_delta_e === r.mean_delta_e, "symmetry-mean-delta-e", `${context}: mean_delta_e forward=${f.mean_delta_e} reverse=${r.mean_delta_e}`);
  assert(
    JSON.stringify(f.dirty_regions) === JSON.stringify(r.dirty_regions),
    "symmetry-dirty-regions",
    `${context}: dirty regions forward=${JSON.stringify(f.dirty_regions)} reverse=${JSON.stringify(r.dirty_regions)}`,
  );
  if (f.shift === null || r.shift === null) {
    assert(
      f.shift === null && r.shift === null,
      "symmetry-shift-presence",
      `${context}: shift forward=${JSON.stringify(f.shift)} reverse=${JSON.stringify(r.shift)}`,
    );
  } else {
    assert(
      f.shift.dx === -r.shift.dx && f.shift.dy === -r.shift.dy,
      "symmetry-shift-sign",
      `${context}: shift forward=(${f.shift.dx},${f.shift.dy}) reverse=(${r.shift.dx},${r.shift.dy})`,
    );
  }
}

function assertIdentity(r: RunResult, context: string): void {
  assertExitContract(r, context);
  const j = r.json;
  assert(r.code === 0 && j.passed === true, "identity-passed", `${context}: exit=${r.code} passed=${j.passed}`);
  assert(j.mismatched_pixels === 0, "identity-zero-mismatch", `${context}: mismatched=${j.mismatched_pixels}`);
  assert(j.dirty_regions.length === 0 && j.overall_dirty === null, "identity-zero-dirty", `${context}: dirty=${JSON.stringify(j.dirty_regions)} overall=${JSON.stringify(j.overall_dirty)}`);
  assert(j.max_delta_e === 0 && j.mean_delta_e === 0, "identity-zero-delta-e", `${context}: mean=${j.mean_delta_e} max=${j.max_delta_e}`);
  assert(j.shift === null, "identity-no-shift", `${context}: shift=${JSON.stringify(j.shift)}`);
}

function assertShiftRecovered(forward: RunResult, reverse: RunResult, dx: number, dy: number, context: string): void {
  assertExitContract(forward, `${context} forward`);
  assertExitContract(reverse, `${context} reverse`);
  const f = forward.json;
  const r = reverse.json;
  assert(
    f.shift !== null && r.shift !== null,
    "shift-detected",
    `${context}: expected (${dx},${dy}); forward=${JSON.stringify(f.shift)} reverse=${JSON.stringify(r.shift)}`,
  );
  assert(f.shift.dx === dx && f.shift.dy === dy, "shift-forward-vector", `${context}: expected (${dx},${dy}), got (${f.shift.dx},${f.shift.dy})`);
  assert(r.shift.dx === -dx && r.shift.dy === -dy, "shift-reverse-vector", `${context}: expected (${-dx},${-dy}), got (${r.shift.dx},${r.shift.dy})`);
  assert(f.shift.confidence >= 0.5 && r.shift.confidence >= 0.5, "shift-confidence", `${context}: confidence forward=${f.shift.confidence} reverse=${r.shift.confidence}`);
  assertSymmetryStats(forward, reverse, context);
}

function assertMaskResult(r: RunResult, action: Extract<Act, { kind: "mask" }>, context: string): void {
  if (action.expectation === "usage") {
    assertUsage(r, context);
    return;
  }
  assertExitContract(r, context);
  const j = r.json;
  if (action.expectation === "pass") {
    assert(r.code === 0 && j.passed === true, "mask-pass-exit", `${context}: exit=${r.code} passed=${j.passed}`);
    assert(j.mismatched_pixels === 0, "mask-zero-mismatch", `${context}: mismatched=${j.mismatched_pixels}`);
    assert(j.max_delta_e === 0 && j.mean_delta_e === 0, "mask-zero-delta-e", `${context}: mean=${j.mean_delta_e} max=${j.max_delta_e}`);
    assert(j.dirty_regions.length === 0 && j.overall_dirty === null, "mask-zero-dirty", `${context}: dirty=${JSON.stringify(j.dirty_regions)}`);
    assert(j.shift === null, "mask-no-shift", `${context}: shift=${JSON.stringify(j.shift)}`);
    assert(j.masked_pixels === action.expectedMasked, "mask-count", `${context}: expected masked=${action.expectedMasked}, got ${j.masked_pixels}`);
    assert(j.compared_pixels === j.total_pixels - j.masked_pixels, "mask-compared-count", `${context}: compared=${j.compared_pixels} total=${j.total_pixels} masked=${j.masked_pixels}`);
  } else {
    assert(r.code === 1 && j.passed === false, "mask-fail-exit", `${context}: exit=${r.code} passed=${j.passed}`);
    assert(j.masked_pixels === action.expectedMasked, "mask-count", `${context}: expected masked=${action.expectedMasked}, got ${j.masked_pixels}`);
    assert(j.mismatched_pixels === action.expectedMismatched, "mask-mismatched-count", `${context}: expected mismatched=${action.expectedMismatched}, got ${j.mismatched_pixels}`);
  }
}

function assertDimResult(r: RunResult, expectedW: number, expectedH: number, actualW: number, actualH: number, context: string): void {
  assertExitContract(r, context);
  const j = r.json;
  assert(r.code === 1 && j.passed === false, "dimension-mismatch-exit", `${context}: exit=${r.code} passed=${j.passed}`);
  assert(j.dimension_mismatch === true, "dimension-mismatch-flag", `${context}: dimension_mismatch=${j.dimension_mismatch}`);
  assert(
    j.expected_w === expectedW && j.expected_h === expectedH && j.actual_w === actualW && j.actual_h === actualH,
    "dimension-mismatch-dims",
    `${context}: expected ${expectedW}x${expectedH} vs ${actualW}x${actualH}, json=${j.expected_w}x${j.expected_h} vs ${j.actual_w}x${j.actual_h}`,
  );
  assert(
    j.mismatched_pixels === 0 && j.compared_pixels === 0 && j.masked_pixels === 0 && j.dirty_regions.length === 0 && j.shift === null,
    "dimension-mismatch-zeroes",
    `${context}: mismatched=${j.mismatched_pixels} compared=${j.compared_pixels} masked=${j.masked_pixels} dirty=${JSON.stringify(j.dirty_regions)} shift=${JSON.stringify(j.shift)}`,
  );
}

function assertFlagResult(r: RunResult, action: Extract<Act, { kind: "flag" }>, context: string): void {
  if (action.expectCode === 2) {
    assertUsage(r, context);
    return;
  }
  assertExitContract(r, context);
  const j = r.json;
  assert(r.code === action.expectCode, "flag-exit-code", `${context} (${action.why}): expected exit ${action.expectCode}, got ${r.code}`);
  if (action.expectPassed !== undefined) {
    assert(j.passed === action.expectPassed, "flag-passed", `${context} (${action.why}): expected passed=${action.expectPassed}, got ${j.passed}`);
  }
  if (action.expectShiftNull) {
    assert(j.shift === null, "flag-shift-null", `${context} (${action.why}): expected null shift, got ${JSON.stringify(j.shift)}`);
  }
  if (action.expectMismatchedPositive) {
    assert(j.mismatched_pixels > 0, "flag-mismatched-positive", `${context} (${action.why}): expected mismatched > 0, got ${j.mismatched_pixels}`);
  }
  if (action.expectExactMismatch !== undefined) {
    assert(j.mismatched_pixels === action.expectExactMismatch, "flag-exact-mismatch", `${context} (${action.why}): expected mismatched=${action.expectExactMismatch}, got ${j.mismatched_pixels}`);
  }
}

function rectContains(m: MaskSpec, x: number, y: number): boolean {
  return x >= m.x && y >= m.y && x < m.x + m.w && y < m.y + m.h;
}

function maskCounts(w: number, h: number, masks: MaskSpec[], mutation: RectJson): { masked: number; uncovered: number } {
  let masked = 0;
  let uncovered = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const isMasked = masks.some((m) => rectContains(m, x, y));
      if (isMasked) masked++;
      const inMutation = x >= mutation.x && y >= mutation.y && x < mutation.x + mutation.w && y < mutation.y + mutation.h;
      if (inMutation && !isMasked) uncovered++;
    }
  }
  return { masked, uncovered };
}

function identityAction(s: number): Act {
  const v = s % 5;
  if (v === 0) return { kind: "identity", a: solid(16, 16, BG_DARK), flags: [] };
  if (v === 1) return { kind: "identity", a: block(32, 32, BG_DARK, { x: 4, y: 6, w: 10, h: 8, c: FG_GOLD }), flags: [] };
  if (v === 2) return { kind: "identity", a: block(48, 48, BG_LIGHT, { x: 12, y: 10, w: 16, h: 14, c: FG_RED }), flags: ["--max-delta-e", "0"] };
  if (v === 3) return { kind: "identity", a: block(32, 32, BG_DARK, { x: 4, y: 6, w: 10, h: 8, c: FG_GOLD }), flags: ["--mask", "0,0,32,32"] };
  return { kind: "identity", a: block(32, 32, BG_DARK, { x: 4, y: 6, w: 10, h: 8, c: FG_GOLD }), flags: ["--max-shift", "1000"] };
}

function symmetryAction(s: number): Act {
  const v = s % 4;
  if (v === 0) {
    const a = block(32, 32, BG_DARK, { x: 4, y: 6, w: 12, h: 10, c: FG_GOLD });
    const b = block(32, 32, BG_DARK, { x: 8, y: 4, w: 12, h: 10, c: FG_GOLD });
    return { kind: "symmetry", a, b, flags: [] };
  }
  if (v === 1) {
    const a = block(32, 32, BG_DARK, { x: 4, y: 6, w: 12, h: 10, c: FG_GOLD });
    const b: ImgSpec = { ...a, fills: [...a.fills, { x: 9, y: 10, w: 5, h: 4, c: FG_RED }] };
    return { kind: "symmetry", a, b, flags: ["--max-delta-e", "0"] };
  }
  if (v === 2) {
    const a = block(48, 48, BG_LIGHT, { x: 8, y: 8, w: 20, h: 16, c: FG_RED });
    const b: ImgSpec = { ...a, fills: [...a.fills, { x: 12, y: 12, w: 8, h: 8, c: FG_GREEN }] };
    return { kind: "symmetry", a, b, flags: ["--mask", "0,0,48,48"] };
  }
  const a = block(32, 32, BG_DARK, { x: 2, y: 2, w: 8, h: 8, c: FG_GOLD });
  const b: ImgSpec = { ...a, fills: [...a.fills, { x: 10, y: 10, w: 8, h: 8, c: FG_RED }] };
  return { kind: "symmetry", a, b, flags: ["--max-mismatch-pct", "100"] };
}

function maskAction(s: number): Act {
  const W = 32;
  const H = 32;
  const a = block(W, H, BG_DARK, { x: 2, y: 2, w: 12, h: 10, c: FG_GOLD });
  const mutation: RectJson = { x: 8, y: 8, w: 6, h: 6 };
  const b: ImgSpec = { ...a, fills: [...a.fills, { ...mutation, c: FG_RED }] };
  const v = s % 10;
  const usage = (rawMasks: string[]): Act => ({
    kind: "mask",
    a,
    b,
    masks: [],
    rawMasks,
    expectation: "usage",
    expectedMasked: 0,
    expectedMismatched: 0,
    flags: [],
  });
  if (v === 7) return usage(["0,0,0,0"]);
  if (v === 8) return usage(["1,2,3"]);
  if (v === 9) return usage(["-1,0,5,5"]);
  let masks: MaskSpec[];
  if (v === 0) masks = [{ x: 8, y: 8, w: 6, h: 6 }];
  else if (v === 1) masks = [{ x: 0, y: 0, w: W, h: H }];
  else if (v === 2) masks = [{ x: 6, y: 6, w: 100, h: 100 }];
  else if (v === 3) masks = [{ x: 7, y: 7, w: 8, h: 8 }, { x: 9, y: 9, w: 6, h: 6 }, { x: 8, y: 8, w: 4, h: 4 }];
  else if (v === 4) masks = [{ x: 100, y: 100, w: 5, h: 5 }];
  else if (v === 5) masks = [{ x: 8, y: 8, w: 3, h: 3 }];
  else masks = [{ x: 8, y: 8, w: 6, h: 6, label: "widget" }];
  const counts = maskCounts(W, H, masks, mutation);
  return {
    kind: "mask",
    a,
    b,
    masks,
    expectation: counts.uncovered === 0 ? "pass" : "fail",
    expectedMasked: counts.masked,
    expectedMismatched: counts.uncovered,
    flags: [],
  };
}

interface ShiftCase {
  w: number;
  h: number;
  bg: RGB;
  rect: RectJson;
  c: RGB;
  dx: number;
  dy: number;
  flags: string[];
}

const SHIFT_CASES: ShiftCase[] = [
  { w: 64, h: 64, bg: BG_DARK, rect: { x: 26, y: 26, w: 12, h: 12 }, c: FG_GOLD, dx: 8, dy: 0, flags: [] },
  { w: 64, h: 64, bg: BG_DARK, rect: { x: 26, y: 26, w: 12, h: 12 }, c: FG_GOLD, dx: -8, dy: 0, flags: [] },
  { w: 64, h: 64, bg: BG_DARK, rect: { x: 26, y: 26, w: 12, h: 12 }, c: FG_GOLD, dx: 0, dy: 8, flags: [] },
  { w: 48, h: 48, bg: BG_DARK, rect: { x: 10, y: 12, w: 16, h: 14 }, c: FG_GOLD, dx: 5, dy: -4, flags: [] },
  { w: 48, h: 48, bg: BG_DARK, rect: { x: 14, y: 14, w: 12, h: 12 }, c: FG_GOLD, dx: 2, dy: 0, flags: [] },
  { w: 48, h: 48, bg: BG_DARK, rect: { x: 14, y: 14, w: 12, h: 12 }, c: FG_GOLD, dx: -2, dy: 0, flags: [] },
  { w: 48, h: 48, bg: BG_DARK, rect: { x: 14, y: 14, w: 12, h: 12 }, c: FG_GOLD, dx: 0, dy: 2, flags: [] },
  { w: 32, h: 32, bg: BG_LIGHT, rect: { x: 8, y: 8, w: 12, h: 12 }, c: FG_RED, dx: 1, dy: -1, flags: [] },
  { w: 32, h: 32, bg: BG_DARK, rect: { x: 8, y: 8, w: 12, h: 12 }, c: FG_GOLD, dx: 4, dy: 3, flags: [] },
  { w: 64, h: 64, bg: BG_DARK, rect: { x: 20, y: 20, w: 12, h: 12 }, c: FG_GOLD, dx: 5, dy: -3, flags: [] },
  { w: 64, h: 64, bg: BG_DARK, rect: { x: 20, y: 20, w: 12, h: 12 }, c: FG_GOLD, dx: 8, dy: 0, flags: ["--max-shift", "1000"] },
  { w: 48, h: 48, bg: BG_DARK, rect: { x: 14, y: 14, w: 12, h: 12 }, c: FG_GOLD, dx: 5, dy: 4, flags: ["--max-shift", "16"] },
];

function shiftAction(s: number): Act {
  const c = SHIFT_CASES[s % SHIFT_CASES.length];
  const a = block(c.w, c.h, c.bg, { x: c.rect.x, y: c.rect.y, w: c.rect.w, h: c.rect.h, c: c.c });
  const b = block(c.w, c.h, c.bg, { x: c.rect.x + c.dx, y: c.rect.y + c.dy, w: c.rect.w, h: c.rect.h, c: c.c });
  return { kind: "shift", a, b, dx: c.dx, dy: c.dy, flags: c.flags };
}

function dimAction(s: number): Act {
  const v = s % 5;
  if (v === 0) return { kind: "dim", a: solid(16, 16, BG_DARK), b: solid(16, 17, BG_DARK), flags: [] };
  if (v === 1) return { kind: "dim", a: solid(1, 1, [0, 0, 0]), b: solid(32, 32, BG_DARK), flags: [] };
  if (v === 2) return { kind: "dim", a: solid(32, 32, BG_DARK), b: solid(16, 16, BG_DARK), flags: ["--max-mismatch-pct", "100"] };
  if (v === 3) return { kind: "dim", a: solid(1, 1, [0, 0, 0]), b: solid(1, 2, [0, 0, 0]), flags: [] };
  return { kind: "dim", a: solid(16, 16, BG_DARK), b: solid(17, 16, BG_DARK), flags: ["--mask", "0,0,100,100"] };
}

function flagAction(s: number): Act {
  const base = block(16, 16, BG_DARK, { x: 2, y: 2, w: 6, h: 6, c: FG_GOLD });
  const grayBase = solid(16, 16, [100, 100, 100]);
  const grayOne = block(16, 16, [100, 100, 100], { x: 2, y: 2, w: 6, h: 6, c: [101, 100, 100] });
  const moved = block(32, 32, BG_DARK, { x: 4, y: 4, w: 10, h: 10, c: FG_GOLD });
  const movedB = block(32, 32, BG_DARK, { x: 8, y: 4, w: 10, h: 10, c: FG_GOLD });
  const one1 = solid(1, 1, [0, 0, 0]);
  const one2 = solid(1, 1, [255, 255, 255]);
  const cases: Act[] = [
    { kind: "flag", a: base, b: base, flags: ["--max-delta-e", "0"], expectCode: 0, expectPassed: true, expectShiftNull: true, why: "exact identity" },
    { kind: "flag", a: grayBase, b: grayOne, flags: ["--max-delta-e", "0"], expectCode: 1, expectPassed: false, expectExactMismatch: 36, why: "exact 1-channel diff" },
    { kind: "flag", a: grayBase, b: grayOne, flags: [], expectCode: 0, expectPassed: true, expectExactMismatch: 0, why: "tolerant ignores 1-channel diff" },
    { kind: "flag", a: base, b: moved, flags: ["--max-delta-e", "-1"], expectCode: 2, why: "negative max-delta-e" },
    { kind: "flag", a: base, b: moved, flags: ["--max-delta-e", "1e999"], expectCode: 2, why: "overflow max-delta-e" },
    { kind: "flag", a: moved, b: movedB, flags: ["--max-mismatch-pct", "0"], expectCode: 1, expectPassed: false, why: "zero mismatch tolerance" },
    { kind: "flag", a: moved, b: movedB, flags: ["--max-mismatch-pct", "100"], expectCode: 0, expectPassed: true, expectMismatchedPositive: true, why: "full mismatch tolerance" },
    { kind: "flag", a: moved, b: movedB, flags: ["--max-mismatch-pct", "-1"], expectCode: 2, why: "negative mismatch pct" },
    { kind: "flag", a: moved, b: movedB, flags: ["--max-mismatch-pct", "100.1"], expectCode: 2, why: "mismatch pct above 100" },
    { kind: "flag", a: moved, b: movedB, flags: ["--max-shift", "0"], expectCode: 1, expectPassed: false, expectShiftNull: true, why: "max-shift zero disables shift" },
    { kind: "flag", a: one1, b: one2, flags: ["--max-shift", "1000"], expectCode: 1, expectPassed: false, expectShiftNull: true, expectExactMismatch: 1, why: "1x1 image max-shift 1000" },
    { kind: "flag", a: moved, b: movedB, flags: ["--max-shift", "4294967296"], expectCode: 2, why: "max-shift overflow" },
    { kind: "flag", a: moved, b: movedB, flags: ["--max-shift", "-1"], expectCode: 2, why: "negative max-shift" },
    { kind: "flag", a: base, b: base, flags: ["--bogus"], expectCode: 2, why: "unknown option" },
    { kind: "flag", a: base, b: base, flags: ["--mask", "0,0,0,0"], expectCode: 2, why: "zero-size mask" },
    { kind: "flag", a: base, b: base, flags: ["--mask", "nope"], expectCode: 2, why: "malformed mask" },
    { kind: "flag", a: base, b: moved, flags: ["--max-delta-e", "nan"], expectCode: 2, why: "nan max-delta-e" },
    { kind: "flag", a: base, b: moved, flags: ["--max-mismatch-pct", "inf"], expectCode: 2, why: "inf mismatch pct" },
    { kind: "flag", a: one1, b: one2, flags: ["--max-shift", "0"], expectCode: 1, expectPassed: false, expectShiftNull: true, why: "1x1 max-shift zero" },
  ];
  return cases[s % cases.length];
}

function usageAction(s: number): Act {
  const a = block(16, 16, BG_DARK, { x: 2, y: 2, w: 6, h: 6, c: FG_GOLD });
  const b = block(16, 16, BG_DARK, { x: 2, y: 2, w: 6, h: 6, c: FG_RED });
  const cases: Act[] = [
    { kind: "usage", a, b, rawArgs: ["$MISSING", "$B", "--json"], why: "missing expected file" },
    { kind: "usage", a, b, rawArgs: ["$A", "$B", "$B", "--json"], why: "three image paths" },
    { kind: "usage", a, b, rawArgs: ["$A", "--json"], why: "missing actual path" },
    { kind: "usage", a, b, rawArgs: ["$A", "$B", "--mask"], why: "missing mask value" },
  ];
  return cases[s % cases.length];
}

export default test<Act, undefined, { cli: typeof cli }>({
  id: "bloodshot-perceptual-diff",
  maxSteps: 10,
  hosts: { cli },
  choices(w): Choice<Act>[] {
    const s = w.step;
    return [
      choice(identityAction(s)),
      choice(symmetryAction(s)),
      choice(maskAction(s)),
      choice(shiftAction(s)),
      choice(dimAction(s)),
      choice(flagAction(s)),
      choice(usageAction(s)),
    ];
  },
  act(w, action) {
    w.hosts.cli.send(action);
  },
  reply(w, sent, raw) {
    const reply = raw as Reply;
    const action = sent.action;
    const step = `step ${sent.step}`;
    switch (action.kind) {
      case "identity":
        assertIdentity(reply.runs[0], `${step} identity`);
        break;
      case "symmetry":
        assertSymmetryStats(reply.runs[0], reply.runs[1], `${step} symmetry`);
        break;
      case "shift":
        assertShiftRecovered(reply.runs[0], reply.runs[1], action.dx, action.dy, `${step} shift (${action.dx},${action.dy})`);
        break;
      case "mask":
        assertMaskResult(reply.runs[0], action, `${step} mask`);
        break;
      case "dim":
        assertDimResult(reply.runs[0], action.a.w, action.a.h, action.b.w, action.b.h, `${step} dim forward`);
        assertDimResult(reply.runs[1], action.b.w, action.b.h, action.a.w, action.a.h, `${step} dim reverse`);
        break;
      case "flag":
        assertFlagResult(reply.runs[0], action, `${step} flag`);
        break;
      case "usage":
        assertUsage(reply.runs[0], `${step} usage (${action.why})`);
        break;
    }
  },
});
