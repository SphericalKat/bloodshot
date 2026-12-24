import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BLOODSHOT = fileURLToPath(new URL("../bloodshot", import.meta.url));

type Rgb = [number, number, number];
interface RectSpec {
  x: number;
  y: number;
  w: number;
  h: number;
  color: Rgb;
}
interface ImageSpec {
  name: string;
  w: number;
  h: number;
  bg: Rgb;
  rects: RectSpec[];
}
interface Expect {
  kind: "blank" | "clean" | "low-contrast" | "clipped" | "navbar" | "inset" | "alignment" | "aligned" | "theme" | "bg-mismatch" | "invalid-bg" | "blank-theme" | "min-contrast-pass";
  rule?: string;
  edge?: string;
  measured?: number;
  theme?: string;
}
interface Action {
  id: string;
  image: ImageSpec;
  args: string[];
  expect: Expect;
}
interface LintRect {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface LintFinding {
  rule: string;
  severity: string;
  message: string;
  rect: LintRect | null;
  measured: number | null;
  threshold: number | null;
}
interface LintResult {
  passed: boolean;
  width: number;
  height: number;
  findings: LintFinding[];
}
interface Reply {
  action: Action;
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  result: LintResult | null;
  parseError: string | null;
  spawnError: string | null;
}

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const GRAY: Rgb = [128, 128, 128];
const INK: Rgb = [26, 26, 26];
const DARK_BG: Rgb = [18, 18, 18];
const DARK_CARD_BG: Rgb = [16, 16, 16];
const LIGHT_GRAY: Rgb = [220, 220, 220];
const DARK_GRAY: Rgb = [28, 28, 28];

function solid(name: string, w: number, h: number, color: Rgb): ImageSpec {
  return { name, w, h, bg: color, rects: [] };
}
function withRects(name: string, w: number, h: number, bg: Rgb, rects: RectSpec[]): ImageSpec {
  return { name, w, h, bg, rects };
}
function act(id: string, image: ImageSpec, args: string[], expect: Expect): Action {
  return { id, image, args, expect };
}

const cardLight = withRects("card-light", 120, 80, WHITE, [{ x: 30, y: 20, w: 60, h: 40, color: INK }]);
const cardDark = withRects("card-dark", 120, 80, DARK_BG, [{ x: 30, y: 20, w: 60, h: 40, color: [240, 240, 240] }]);
const textAligned = withRects("text-aligned", 120, 80, WHITE, [
  { x: 30, y: 35, w: 10, h: 12, color: INK },
  { x: 46, y: 35, w: 10, h: 12, color: INK },
  { x: 62, y: 35, w: 10, h: 12, color: INK },
]);
// Baseline-aligned glyph-like blocks: same bottom edge, different cap heights.
const textBaseline = withRects("text-baseline", 120, 80, WHITE, [
  { x: 30, y: 42, w: 8, h: 10, color: INK },
  { x: 44, y: 38, w: 8, h: 14, color: INK },
  { x: 58, y: 42, w: 8, h: 10, color: INK },
  { x: 72, y: 40, w: 8, h: 12, color: INK },
]);
const lowGray = withRects("low-gray", 120, 80, WHITE, [{ x: 40, y: 30, w: 40, h: 20, color: LIGHT_GRAY }]);
const lowDark = withRects("low-dark", 120, 80, DARK_CARD_BG, [{ x: 40, y: 30, w: 40, h: 20, color: DARK_GRAY }]);
const clippedLeft = withRects("clipped-left", 120, 80, WHITE, [{ x: 0, y: 30, w: 20, h: 20, color: INK }]);
const clippedRight = withRects("clipped-right", 120, 80, WHITE, [{ x: 100, y: 30, w: 20, h: 20, color: INK }]);
const clippedTop = withRects("clipped-top", 120, 80, WHITE, [{ x: 40, y: 0, w: 20, h: 20, color: INK }]);
const clippedBottom = withRects("clipped-bottom", 120, 80, WHITE, [{ x: 40, y: 60, w: 20, h: 20, color: INK }]);
const navbar = withRects("navbar", 120, 80, WHITE, [{ x: 0, y: 0, w: 120, h: 24, color: INK }]);
const insetTop = withRects("inset-top", 120, 80, WHITE, [{ x: 40, y: 1, w: 30, h: 12, color: INK }]);
const insetLeft = withRects("inset-left", 120, 80, WHITE, [{ x: 1, y: 30, w: 12, h: 20, color: INK }]);
const insetBottom = withRects("inset-bottom", 120, 80, WHITE, [{ x: 40, y: 67, w: 30, h: 12, color: INK }]);
const insetRight = withRects("inset-right", 120, 80, WHITE, [{ x: 107, y: 30, w: 12, h: 20, color: INK }]);
const misaligned2 = withRects("misaligned-2", 120, 80, WHITE, [
  { x: 20, y: 40, w: 30, h: 20, color: INK },
  { x: 70, y: 42, w: 30, h: 20, color: INK },
]);
const misaligned3 = withRects("misaligned-3", 120, 80, WHITE, [
  { x: 20, y: 40, w: 30, h: 20, color: INK },
  { x: 70, y: 43, w: 30, h: 20, color: INK },
]);
const misaligned4 = withRects("misaligned-4", 120, 80, WHITE, [
  { x: 20, y: 40, w: 30, h: 20, color: INK },
  { x: 70, y: 44, w: 30, h: 20, color: INK },
]);
const alignedButtons = withRects("aligned-buttons", 120, 80, WHITE, [
  { x: 20, y: 40, w: 30, h: 20, color: INK },
  { x: 70, y: 40, w: 30, h: 20, color: INK },
]);

const ACTIONS: Action[] = [
  act("blank-1-white", solid("blank-1-white", 1, 1, WHITE), [], { kind: "blank" }),
  act("blank-2-black", solid("blank-2-black", 2, 2, BLACK), [], { kind: "blank" }),
  act("blank-16-gray", solid("blank-16-gray", 16, 16, GRAY), [], { kind: "blank" }),
  act("blank-64-white", solid("blank-64-white", 64, 64, WHITE), [], { kind: "blank" }),
  act("blank-64-black", solid("blank-64-black", 64, 64, BLACK), [], { kind: "blank" }),
  act("blank-64-gray", solid("blank-64-gray", 64, 64, GRAY), [], { kind: "blank" }),
  act("card-light", cardLight, [], { kind: "clean" }),
  act("card-dark", cardDark, [], { kind: "clean" }),
  act("text-aligned", textAligned, [], { kind: "clean" }),
  act("text-baseline", textBaseline, [], { kind: "aligned" }),
  act("low-gray", lowGray, [], { kind: "low-contrast", measured: 4.5 }),
  act("low-dark", lowDark, [], { kind: "low-contrast", measured: 4.5 }),
  act("low-gray-min-contrast-1", lowGray, ["--min-contrast", "1.0"], { kind: "min-contrast-pass" }),
  act("clipped-left", clippedLeft, [], { kind: "clipped", edge: "left" }),
  act("clipped-right", clippedRight, [], { kind: "clipped", edge: "right" }),
  act("clipped-top", clippedTop, [], { kind: "clipped", edge: "top" }),
  act("clipped-bottom", clippedBottom, [], { kind: "clipped", edge: "bottom" }),
  act("navbar-top", navbar, [], { kind: "navbar" }),
  act("inset-top-1px", insetTop, [], { kind: "inset" }),
  act("inset-left-1px", insetLeft, [], { kind: "inset" }),
  act("inset-bottom-1px", insetBottom, [], { kind: "inset" }),
  act("inset-right-1px", insetRight, [], { kind: "inset" }),
  act("misaligned-2px", misaligned2, [], { kind: "alignment", measured: 2 }),
  act("misaligned-3px", misaligned3, [], { kind: "alignment", measured: 3 }),
  act("misaligned-4px", misaligned4, [], { kind: "alignment", measured: 4 }),
  act("aligned-buttons", alignedButtons, [], { kind: "aligned" }),
  act("theme-dark-on-white", cardLight, ["--expect-theme", "dark"], { kind: "theme", theme: "dark" }),
  act("theme-light-on-black", cardDark, ["--expect-theme", "light"], { kind: "theme", theme: "light" }),
  act("bg-match-white", cardLight, ["--expect-bg", "#ffffff"], { kind: "clean" }),
  act("bg-mismatch", cardLight, ["--expect-bg", "#112233"], { kind: "bg-mismatch" }),
  act("bg-invalid", cardLight, ["--expect-bg", "zzz"], { kind: "invalid-bg" }),
  act("blank-theme-dark-white", solid("blank-theme-dark-white", 64, 64, WHITE), ["--expect-theme", "dark"], { kind: "blank-theme" }),
];

function writePpm(dir: string, image: ImageSpec): string {
  const header = Buffer.from(`P6\n${image.w} ${image.h}\n255\n`, "ascii");
  const pixels = Buffer.alloc(image.w * image.h * 3);
  for (let y = 0; y < image.h; y++) {
    for (let x = 0; x < image.w; x++) {
      const i = (y * image.w + x) * 3;
      pixels[i] = image.bg[0];
      pixels[i + 1] = image.bg[1];
      pixels[i + 2] = image.bg[2];
    }
  }
  for (const rect of image.rects) {
    for (let y = rect.y; y < rect.y + rect.h; y++) {
      for (let x = rect.x; x < rect.x + rect.w; x++) {
        const i = (y * image.w + x) * 3;
        pixels[i] = rect.color[0];
        pixels[i + 1] = rect.color[1];
        pixels[i + 2] = rect.color[2];
      }
    }
  }
  const path = join(dir, `${image.name}.ppm`);
  writeFileSync(path, Buffer.concat([header, pixels]));
  return path;
}

const lintHost = host<{ dir: string; last: string | null }, Action, Reply, { last: string | null }>({
  open() {
    return { dir: mkdtempSync(join(tmpdir(), "bloodshot-lint-tear-")), last: null };
  },
  act(app, action) {
    app.last = action.id;
    const path = writePpm(app.dir, action.image);
    const run = spawnSync(BLOODSHOT, ["lint", path, ...action.args, "--json"], { encoding: "utf8" });
    let result: LintResult | null = null;
    let parseError: string | null = null;
    const stdout = run.stdout ?? "";
    const stderr = run.stderr ?? "";
    if (stdout.trim().length > 0) {
      try {
        result = JSON.parse(stdout) as LintResult;
      } catch (e) {
        parseError = String(e);
      }
    }
    return {
      action,
      status: run.status,
      signal: run.signal,
      stdout,
      stderr,
      result,
      parseError,
      spawnError: run.error ? String(run.error) : null,
    };
  },
  observe(app) {
    return { last: app.last };
  },
  close(app) {
    rmSync(app.dir, { recursive: true, force: true });
  },
});

function checkFinite(value: unknown, path: string): void {
  if (typeof value === "number") {
    assert(Number.isFinite(value), "json-numbers-finite", `${path} is ${value}`);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => checkFinite(v, `${path}[${i}]`));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) checkFinite(v, `${path}.${k}`);
  }
}

function rules(r: LintResult): string[] {
  return r.findings.map((f) => f.rule);
}

export default test<Action, undefined, { lint: typeof lintHost }>({
  id: "bloodshot-lint-reference-free",
  description: "Reference-free visual lint on synthetic PPM screenshots",
  maxSteps: 6,
  hosts: { lint: lintHost },
  choices(): Choice<Action>[] {
    return ACTIONS.map((a) => choice(a));
  },
  act(w, a) {
    w.hosts.lint.send(a);
  },
  reply(w, sent, raw) {
    const reply = raw as Reply;
    const a = reply.action;
    const e = a.expect;
    const label = a.id;

    assert(reply.spawnError === null, "bloodshot-spawns", `${label}: ${reply.spawnError}`);
    assert(reply.signal === null, "bloodshot-no-signal", `${label}: signal ${reply.signal}`);

    if (e.kind === "invalid-bg") {
      assert(reply.status === 2, "invalid-bg-exit-2", `${label}: exit ${reply.status}, stderr=${reply.stderr}`);
      assert(reply.stdout.trim() === "", "invalid-bg-no-stdout", `${label}: stdout=${reply.stdout}`);
      assert(reply.stderr.includes("not a valid hex"), "invalid-bg-error-message", `${label}: stderr=${reply.stderr}`);
      return;
    }

    assert(reply.parseError === null, "lint-json-parses", `${label}: ${reply.parseError}; stdout=${reply.stdout}`);
    assert(reply.result !== null, "lint-json-present", `${label}: exit ${reply.status}, stdout=${reply.stdout}, stderr=${reply.stderr}`);
    const r = reply.result as LintResult;
    checkFinite(r, `${label}.result`);

    const expectedStatus = r.passed ? 0 : 1;
    assert(reply.status === expectedStatus, "exit-code-matches-passed", `${label}: exit=${reply.status} passed=${r.passed}`);
    assert(r.width === a.image.w && r.height === a.image.h, "result-dimensions-match", `${label}: got ${r.width}x${r.height}, want ${a.image.w}x${a.image.h}`);

    for (const f of r.findings) {
      if (f.rect !== null) {
        const rc = f.rect;
        assert(Number.isInteger(rc.x) && Number.isInteger(rc.y) && Number.isInteger(rc.w) && Number.isInteger(rc.h), "rect-integer", `${label}/${f.rule}: ${JSON.stringify(rc)}`);
        assert(rc.x >= 0 && rc.y >= 0 && rc.w > 0 && rc.h > 0, "rect-positive-inside", `${label}/${f.rule}: ${JSON.stringify(rc)}`);
        assert(rc.x + rc.w <= r.width && rc.y + rc.h <= r.height, "rect-within-image", `${label}/${f.rule}: ${JSON.stringify(rc)} in ${r.width}x${r.height}`);
      }
      if (f.measured !== null) assert(Number.isFinite(f.measured), "measured-finite", `${label}/${f.rule}: ${f.measured}`);
      if (f.threshold !== null) assert(Number.isFinite(f.threshold), "threshold-finite", `${label}/${f.rule}: ${f.threshold}`);
    }

    const rs = rules(r);
    switch (e.kind) {
      case "blank": {
        assert(!r.passed, "blank-fails", `${label}: passed=true findings=${JSON.stringify(rs)}`);
        assert(rs.includes("blank-screen"), "blank-screen-reported", `${label}: findings=${JSON.stringify(rs)}`);
        assert(!rs.includes("low-contrast") && !rs.includes("edge-clipping") && !rs.includes("alignment"), "blank-skips-content-rules", `${label}: findings=${JSON.stringify(rs)}`);
        break;
      }
      case "blank-theme": {
        assert(!r.passed, "blank-theme-fails", `${label}: passed=true`);
        assert(rs.includes("blank-screen"), "blank-theme-blank-screen", `${label}: findings=${JSON.stringify(rs)}`);
        assert(rs.includes("theme-palette"), "blank-theme-theme-palette", `${label}: findings=${JSON.stringify(rs)}`);
        break;
      }
      case "clean":
      case "aligned": {
        const prefix = e.kind === "aligned" ? "baseline-text" : "clean";
        assert(!rs.includes("blank-screen"), `${prefix}-no-blank`, `${label}: findings=${JSON.stringify(rs)}`);
        assert(!rs.includes("low-contrast"), `${prefix}-no-low-contrast`, `${label}: findings=${JSON.stringify(rs)}`);
        assert(!rs.includes("edge-clipping"), `${prefix}-no-edge-clipping`, `${label}: findings=${JSON.stringify(rs)}`);
        assert(!rs.includes("alignment"), `${prefix}-no-alignment`, `${label}: findings=${JSON.stringify(rs)}`);
        assert(r.passed && rs.length === 0, `${prefix}-passes`, `${label}: passed=${r.passed} findings=${JSON.stringify(r.findings)}`);
        break;
      }
      case "navbar": {
        assert(!rs.includes("edge-clipping"), "navbar-no-edge-clipping", `${label}: findings=${JSON.stringify(r.findings)}`);
        assert(r.passed && rs.length === 0, "navbar-passes", `${label}: passed=${r.passed} findings=${JSON.stringify(r.findings)}`);
        break;
      }
      case "inset": {
        assert(!rs.includes("edge-clipping"), "inset-no-edge-clipping", `${label}: findings=${JSON.stringify(r.findings)}`);
        assert(r.passed && rs.length === 0, "inset-passes", `${label}: passed=${r.passed} findings=${JSON.stringify(r.findings)}`);
        break;
      }
      case "low-contrast": {
        assert(!r.passed, "low-contrast-fails", `${label}: passed=true`);
        const lows = r.findings.filter((f) => f.rule === "low-contrast");
        assert(lows.length > 0, "low-contrast-reported", `${label}: findings=${JSON.stringify(rs)}`);
        for (const f of lows) {
          assert(f.severity === "Error", "low-contrast-severity-error", `${label}: ${f.severity}`);
          assert(f.measured !== null && f.measured < (e.measured ?? 4.5), "low-contrast-ratio-below-min", `${label}: measured=${f.measured}`);
          assert(f.threshold === 4.5, "low-contrast-threshold-default", `${label}: threshold=${f.threshold}`);
          assert(f.rect !== null && f.rect.w > 0 && f.rect.h > 0, "low-contrast-rect-present", `${label}: rect=${JSON.stringify(f.rect)}`);
        }
        break;
      }
      case "min-contrast-pass": {
        assert(r.passed && rs.length === 0, "min-contrast-relaxed-passes", `${label}: passed=${r.passed} findings=${JSON.stringify(r.findings)}`);
        break;
      }
      case "clipped": {
        assert(!r.passed, "clipped-fails", `${label}: passed=true`);
        const clips = r.findings.filter((f) => f.rule === "edge-clipping");
        assert(clips.length > 0, "clipped-edge-reported", `${label}: findings=${JSON.stringify(rs)}`);
        const expectedFragment = `at the ${e.edge} edge`;
        const match = clips.find((f) => f.message.includes(expectedFragment));
        assert(match !== undefined, "clipped-edge-side-matches", `${label}: expected ${e.edge}, got ${JSON.stringify(clips.map((f) => f.message))}`);
        if (match && match.rect) {
          const rc = match.rect;
          if (e.edge === "left") assert(rc.x === 0, "clipped-rect-on-left-border", `${label}: ${JSON.stringify(rc)}`);
          if (e.edge === "right") assert(rc.x + rc.w === a.image.w, "clipped-rect-on-right-border", `${label}: ${JSON.stringify(rc)}`);
          if (e.edge === "top") assert(rc.y === 0, "clipped-rect-on-top-border", `${label}: ${JSON.stringify(rc)}`);
          if (e.edge === "bottom") assert(rc.y + rc.h === a.image.h, "clipped-rect-on-bottom-border", `${label}: ${JSON.stringify(rc)}`);
        }
        break;
      }
      case "alignment": {
        assert(!r.passed, "alignment-fails", `${label}: passed=true`);
        const aligns = r.findings.filter((f) => f.rule === "alignment");
        assert(aligns.length > 0, "alignment-reported", `${label}: findings=${JSON.stringify(rs)}`);
        for (const f of aligns) {
          assert(f.severity === "Warning", "alignment-severity-warning", `${label}: ${f.severity}`);
          assert(f.measured === e.measured, "alignment-measured-offset", `${label}: measured=${f.measured}, want ${e.measured}`);
        }
        break;
      }
      case "theme": {
        assert(!r.passed, "theme-fails", `${label}: passed=true`);
        assert(rs.includes("theme-palette"), "theme-palette-reported", `${label}: findings=${JSON.stringify(rs)}`);
        const tf = r.findings.find((f) => f.rule === "theme-palette");
        assert(tf !== undefined && tf.severity === "Error", "theme-palette-error", `${label}: ${JSON.stringify(tf)}`);
        assert(tf !== undefined && tf.measured !== null && tf.threshold !== null, "theme-measured-threshold-present", `${label}: ${JSON.stringify(tf)}`);
        if (tf && e.theme === "dark") assert(tf.message.includes("too light for a dark theme"), "theme-dark-message", `${label}: ${tf.message}`);
        if (tf && e.theme === "light") assert(tf.message.includes("too dark for a light theme"), "theme-light-message", `${label}: ${tf.message}`);
        break;
      }
      case "bg-mismatch": {
        assert(!r.passed, "bg-mismatch-fails", `${label}: passed=true`);
        assert(rs.includes("theme-palette"), "bg-mismatch-reported", `${label}: findings=${JSON.stringify(rs)}`);
        const tf = r.findings.find((f) => f.rule === "theme-palette");
        assert(tf !== undefined && tf.message.includes("background color does not match"), "bg-mismatch-message", `${label}: ${JSON.stringify(tf)}`);
        break;
      }
    }
  },
});
