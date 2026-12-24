import {
  assert,
  choice,
  generated,
  g,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bloodshot", import.meta.url));

type SeqPattern =
  | "zero"
  | "one"
  | "identical"
  | "identical-quiet"
  | "flash"
  | "flash-tiny"
  | "stutter"
  | "stutter-suffix"
  | "shift"
  | "one-pixel"
  | "mixed"
  | "corrupt-gif"
  | "truncated-gif"
  | "truncated-ppm"
  | "loop";

type GifPattern =
  | "gif-simple"
  | "gif-disposal"
  | "gif-disposal-zero"
  | "gif-disposal-keep"
  | "gif-transparent"
  | "gif-lct"
  | "gif-single"
  | "gif-empty"
  | "gif-truncated"
  | "gif-garbage-lzw";

type DiffMode = "identical" | "patch" | "full" | "masked";
type LintStyle = "white" | "black" | "gray" | "gradient" | "checker";

type Action =
  | { kind: "sequence"; pattern: SeqPattern }
  | { kind: "gif"; pattern: GifPattern }
  | {
      kind: "crop";
      w: number;
      h: number;
      x: number;
      y: number;
      rw: number;
      rh: number;
      pad: number;
    }
  | { kind: "crop-extreme"; pattern: "max-rect" | "overflow-w" | "negative" | "zero" }
  | {
      kind: "diff";
      ew: number;
      eh: number;
      aw: number;
      ah: number;
      mode: DiffMode;
    }
  | { kind: "lint"; w: number; h: number; style: LintStyle };

interface PngInfo {
  sig: string;
  ihdr: string;
  w: number;
  h: number;
}

interface RunResult {
  code: number;
  signal: string | null;
  stdout: string;
  stderr: string;
}

interface SeqReply extends RunResult {
  kind: "sequence";
  pattern: SeqPattern | GifPattern;
  json: any | null;
}

interface CropReply extends RunResult {
  kind: "crop";
  pattern: string;
  png: PngInfo | null;
  params: {
    w: number;
    h: number;
    x: number;
    y: number;
    rw: number;
    rh: number;
    pad: number;
  } | null;
}

interface DiffReply extends RunResult {
  kind: "diff";
  mode: DiffMode;
  params: { ew: number; eh: number; aw: number; ah: number; sameDims: boolean };
  heat: PngInfo | null;
  side: PngInfo | null;
  crops: { name: string; png: PngInfo | null }[];
}

interface LintReply extends RunResult {
  kind: "lint";
  style: LintStyle;
  params: { w: number; h: number };
  out: PngInfo | null;
}

type Reply = SeqReply | CropReply | DiffReply | LintReply;

interface App {
  dir: string;
  n: number;
}

const cli = host<App, Action, Reply, {}>({
  open: () => ({ dir: mkdtempSync(join(tmpdir(), "bloodshot-tear-")), n: 0 }),
  act: (app, a) => runCase(app, a),
  observe: () => ({}),
  close: (app) => rmSync(app.dir, { recursive: true, force: true }),
});

export default test<Action, undefined, { cli: typeof cli }>({
  id: "sequence-ppm",
  maxSteps: 1,
  hosts: { cli },
  choices(): Choice<Action>[] {
    return [
      choice<Action>({ kind: "sequence", pattern: "zero" }),
      choice<Action>({ kind: "sequence", pattern: "one" }),
      choice<Action>({ kind: "sequence", pattern: "identical" }, 2),
      choice<Action>({ kind: "sequence", pattern: "identical-quiet" }),
      choice<Action>({ kind: "sequence", pattern: "flash" }, 3),
      choice<Action>({ kind: "sequence", pattern: "flash-tiny" }, 2),
      choice<Action>({ kind: "sequence", pattern: "stutter" }, 3),
      choice<Action>({ kind: "sequence", pattern: "stutter-suffix" }, 2),
      choice<Action>({ kind: "sequence", pattern: "shift" }, 2),
      choice<Action>({ kind: "sequence", pattern: "one-pixel" }, 2),
      choice<Action>({ kind: "sequence", pattern: "mixed" }, 2),
      choice<Action>({ kind: "sequence", pattern: "corrupt-gif" }),
      choice<Action>({ kind: "sequence", pattern: "truncated-gif" }),
      choice<Action>({ kind: "sequence", pattern: "truncated-ppm" }),
    ];
  },
  act(w, a) {
    w.hosts.cli.send(a);
  },
  reply(_w, _sent, reply) {
    const r = reply as Reply;
    switch (r.kind) {
      case "sequence":
        checkSeq(r);
        break;
      case "crop":
        checkCrop(r);
        break;
      case "diff":
        checkDiff(r);
        break;
      case "lint":
        checkLint(r);
        break;
    }
  },
});

export const gifSequence = test<Action, undefined, { cli: typeof cli }>({
  id: "gif-sequence",
  maxSteps: 1,
  hosts: { cli },
  choices(): Choice<Action>[] {
    return [
      choice<Action>({ kind: "gif", pattern: "gif-simple" }, 2),
      choice<Action>({ kind: "gif", pattern: "gif-disposal" }, 6),
      choice<Action>({ kind: "gif", pattern: "gif-disposal-zero" }, 4),
      choice<Action>({ kind: "gif", pattern: "gif-disposal-keep" }, 2),
      choice<Action>({ kind: "gif", pattern: "gif-transparent" }, 3),
      choice<Action>({ kind: "gif", pattern: "gif-lct" }, 2),
      choice<Action>({ kind: "gif", pattern: "gif-single" }),
      choice<Action>({ kind: "gif", pattern: "gif-empty" }),
      choice<Action>({ kind: "gif", pattern: "gif-truncated" }),
      choice<Action>({ kind: "gif", pattern: "gif-garbage-lzw" }),
    ];
  },
  act(w, a) {
    w.hosts.cli.send(a);
  },
  reply(_w, _sent, reply) {
    const r = reply as Reply;
    if (r.kind === "sequence") checkSeq(r);
  },
});

export const cropRender = test<Action, undefined, { cli: typeof cli }>({
  id: "crop-render",
  maxSteps: 1,
  hosts: { cli },
  choices(): Choice<Action>[] {
    return [
      generated<Action>(
        "crop:random",
        g.object({
          kind: g.constant("crop" as const),
          w: g.int(1, 20),
          h: g.int(1, 20),
          x: g.int(0, 25),
          y: g.int(0, 25),
          rw: g.int(0, 25),
          rh: g.int(0, 25),
          pad: g.element([0, 1, 2, 3, 5, 8, 1000]),
        }),
        20,
      ),
      choice<Action>({ kind: "crop", w: 1, h: 1, x: 0, y: 0, rw: 1, rh: 1, pad: 1000 }, 3),
      choice<Action>({ kind: "crop", w: 12, h: 10, x: 11, y: 9, rw: 1, rh: 1, pad: 0 }, 2),
      choice<Action>({ kind: "crop", w: 12, h: 10, x: 0, y: 0, rw: 1, rh: 1, pad: 0 }, 2),
      choice<Action>({ kind: "crop-extreme", pattern: "max-rect" }, 2),
      choice<Action>({ kind: "crop-extreme", pattern: "overflow-w" }),
      choice<Action>({ kind: "crop-extreme", pattern: "negative" }),
      choice<Action>({ kind: "crop-extreme", pattern: "zero" }, 2),
    ];
  },
  act(w, a) {
    w.hosts.cli.send(a);
  },
  reply(_w, _sent, reply) {
    const r = reply as Reply;
    if (r.kind === "crop") checkCrop(r);
  },
});

export const diffRender = test<Action, undefined, { cli: typeof cli }>({
  id: "diff-render",
  maxSteps: 1,
  hosts: { cli },
  choices(): Choice<Action>[] {
    return [
      generated<Action>(
        "diff:random",
        g.object({
          kind: g.constant("diff" as const),
          ew: g.int(1, 12),
          eh: g.int(1, 12),
          aw: g.int(1, 12),
          ah: g.int(1, 12),
          mode: g.frequency<DiffMode>(
            [1, g.constant("identical")],
            [2, g.constant("patch")],
            [2, g.constant("full")],
            [1, g.constant("masked")],
          ),
        }),
        20,
      ),
      choice<Action>({ kind: "diff", ew: 1, eh: 1, aw: 1, ah: 1, mode: "patch" }, 3),
      choice<Action>({ kind: "diff", ew: 1, eh: 1, aw: 1, ah: 1, mode: "identical" }, 2),
      choice<Action>({ kind: "diff", ew: 1, eh: 1, aw: 1, ah: 1, mode: "full" }, 2),
      choice<Action>({ kind: "diff", ew: 1, eh: 1, aw: 1, ah: 1, mode: "masked" }, 2),
      choice<Action>({ kind: "diff", ew: 2, eh: 2, aw: 2, ah: 2, mode: "full" }, 2),
      choice<Action>({ kind: "diff", ew: 2, eh: 2, aw: 2, ah: 2, mode: "identical" }, 1),
      choice<Action>({ kind: "diff", ew: 2, eh: 2, aw: 2, ah: 2, mode: "masked" }, 2),
      choice<Action>({ kind: "diff", ew: 1, eh: 1, aw: 2, ah: 2, mode: "full" }, 2),
      choice<Action>({ kind: "diff", ew: 2, eh: 2, aw: 1, ah: 1, mode: "patch" }, 2),
      choice<Action>({ kind: "diff", ew: 4, eh: 3, aw: 3, ah: 4, mode: "masked" }, 2),
      choice<Action>({ kind: "diff", ew: 3, eh: 3, aw: 3, ah: 3, mode: "masked" }, 2),
    ];
  },
  act(w, a) {
    w.hosts.cli.send(a);
  },
  reply(_w, _sent, reply) {
    const r = reply as Reply;
    if (r.kind === "diff") checkDiff(r);
  },
});

export const lintRender = test<Action, undefined, { cli: typeof cli }>({
  id: "lint-render",
  maxSteps: 1,
  hosts: { cli },
  choices(): Choice<Action>[] {
    return [
      generated<Action>(
        "lint:random",
        g.object({
          kind: g.constant("lint" as const),
          w: g.int(1, 16),
          h: g.int(1, 16),
          style: g.element<LintStyle>(["white", "black", "gray", "gradient", "checker"]),
        }),
        20,
      ),
      choice<Action>({ kind: "lint", w: 1, h: 1, style: "white" }, 2),
      choice<Action>({ kind: "lint", w: 1, h: 1, style: "black" }, 2),
      choice<Action>({ kind: "lint", w: 2, h: 2, style: "white" }, 2),
      choice<Action>({ kind: "lint", w: 2, h: 2, style: "checker" }, 2),
      choice<Action>({ kind: "lint", w: 1, h: 4, style: "gradient" }, 1),
      choice<Action>({ kind: "lint", w: 4, h: 1, style: "gradient" }, 1),
    ];
  },
  act(w, a) {
    w.hosts.cli.send(a);
  },
  reply(_w, _sent, reply) {
    const r = reply as Reply;
    if (r.kind === "lint") checkLint(r);
  },
});

export const loopNoop = test<Action, undefined, { cli: typeof cli }>({
  id: "sequence-loop-noop",
  maxSteps: 1,
  hosts: { cli },
  choices(): Choice<Action>[] {
    return [choice<Action>({ kind: "sequence", pattern: "loop" })];
  },
  act(w, a) {
    w.hosts.cli.send(a);
  },
  reply(_w, _sent, reply) {
    const r = reply as Reply;
    if (r.kind === "sequence") checkSeq(r);
  },
});

function runCase(app: App, a: Action): Reply {
  const d = join(app.dir, `case-${app.n}`);
  app.n += 1;
  mkdirSync(d, { recursive: true });
  const exec = (args: string[]): RunResult => {
    const r = spawnSync(BIN, args, { encoding: "utf8", timeout: 30000 });
    return {
      code: r.status ?? -1,
      signal: r.signal ?? null,
      stdout: (r.stdout ?? "").replaceAll(app.dir, "<tmp>"),
      stderr: (r.stderr ?? "").replaceAll(app.dir, "<tmp>"),
    };
  };
  switch (a.kind) {
    case "sequence":
      return runSeqPpm(d, a.pattern, exec);
    case "gif":
      return runGif(d, a.pattern, exec);
    case "crop": {
      const img = join(d, "img.ppm");
      writePpm(img, a.w, a.h, (x, y) => [
        (x * 7) % 256,
        (y * 11) % 256,
        ((x + y) * 5) % 256,
      ]);
      const out = join(d, "out.png");
      const r = exec([
        "crop",
        img,
        `${a.x},${a.y},${a.rw},${a.rh}`,
        "--pad",
        String(a.pad),
        "--out",
        out,
      ]);
      return {
        kind: "crop",
        pattern: "random",
        png: pngInfo(out),
        params: { w: a.w, h: a.h, x: a.x, y: a.y, rw: a.rw, rh: a.rh, pad: a.pad },
        ...r,
      };
    }
    case "crop-extreme": {
      const img = join(d, "img.ppm");
      writePpm(img, 12, 10, (x, y) => [x * 10, y * 10, (x + y) * 5]);
      const out = join(d, "out.png");
      let rect = "0,0,1,1";
      let pad = "0";
      if (a.pattern === "max-rect") {
        rect = "4294967295,4294967295,4294967295,4294967295";
        pad = "4294967295";
      } else if (a.pattern === "overflow-w") {
        rect = "0,0,4294967296,1";
      } else if (a.pattern === "negative") {
        rect = "-1,0,2,2";
      } else if (a.pattern === "zero") {
        rect = "0,0,0,0";
      }
      const r = exec(["crop", img, rect, "--pad", pad, "--out", out]);
      return {
        kind: "crop",
        pattern: a.pattern,
        png: pngInfo(out),
        params: null,
        ...r,
      };
    }
    case "diff": {
      const { ew, eh, aw, ah, mode } = a;
      const sameDims = ew === aw && eh === ah;
      const e = join(d, "e.ppm");
      const act = join(d, "a.ppm");
      writePpm(e, ew, eh, () => [30, 30, 30]);
      if (mode === "identical") {
        writePpm(act, aw, ah, () => [30, 30, 30]);
      } else if (mode === "patch" && sameDims) {
        writePpm(act, aw, ah, (x, y) =>
          x === aw - 1 && y === ah - 1 ? [255, 255, 255] : [30, 30, 30],
        );
      } else {
        writePpm(act, aw, ah, () => [220, 220, 220]);
      }
      const heat = join(d, "heat.png");
      const side = join(d, "side.png");
      const cropsDir = join(d, "crops");
      const args = [
        "diff",
        e,
        act,
        "--out-diff",
        heat,
        "--out-side-by-side",
        side,
        "--out-crops-dir",
        cropsDir,
      ];
      if (mode === "masked" && sameDims) args.push("--mask", `0,0,${ew},${eh}`);
      const r = exec(args);
      const crops = existsSync(cropsDir)
        ? readdirSync(cropsDir)
            .sort()
            .map((name) => ({ name, png: pngInfo(join(cropsDir, name)) }))
        : [];
      return {
        kind: "diff",
        mode,
        params: { ew, eh, aw, ah, sameDims },
        heat: pngInfo(heat),
        side: pngInfo(side),
        crops,
        ...r,
      };
    }
    case "lint": {
      const img = join(d, "img.ppm");
      const out = join(d, "annotated.png");
      writePpm(img, a.w, a.h, lintPixel(a.style));
      const r = exec(["lint", img, "--out-annotated", out]);
      return {
        kind: "lint",
        style: a.style,
        params: { w: a.w, h: a.h },
        out: pngInfo(out),
        ...r,
      };
    }
  }
}

function runSeqPpm(
  d: string,
  pattern: SeqPattern,
  exec: (args: string[]) => RunResult,
): SeqReply {
  const p = (name: string) => join(d, name);
  if (pattern === "zero") return parseSeq(pattern, exec(["sequence"]));
  const dark = p("dark.ppm");
  writePpm(dark, 8, 8, () => [20, 20, 20]);
  if (pattern === "one") return parseSeq(pattern, exec(["sequence", dark]));
  if (pattern === "identical" || pattern === "identical-quiet") {
    const dark2 = p("dark2.ppm");
    writePpm(dark2, 8, 8, () => [20, 20, 20]);
    const args = ["sequence", dark, dark2, "--json"];
    if (pattern === "identical") args.push("--expect-change");
    return parseSeq(pattern, exec(args));
  }
  if (pattern === "flash" || pattern === "flash-tiny") {
    const size = pattern === "flash-tiny" ? 1 : 8;
    const a = p("flash-a.ppm");
    const b = p("flash-b.ppm");
    const c = p("flash-c.ppm");
    writePpm(a, size, size, () => [20, 20, 20]);
    writePpm(b, size, size, () => [255, 255, 255]);
    writePpm(c, size, size, () => [20, 20, 20]);
    return parseSeq(pattern, exec(["sequence", a, b, c, "--json"]));
  }
  if (pattern === "stutter" || pattern === "stutter-suffix") {
    const a = p("st-a.ppm");
    const b = p("st-b.ppm");
    const c = p("st-c.ppm");
    writePpm(a, 16, 16, () => [20, 20, 20]);
    writePpm(b, 16, 16, (x, y) =>
      x >= 2 && x < 6 && y >= 2 && y < 6 ? [255, 255, 255] : [20, 20, 20],
    );
    writePpm(c, 16, 16, (x, y) =>
      x >= 9 && x < 13 && y >= 9 && y < 13 ? [255, 255, 255] : [20, 20, 20],
    );
    const paths =
      pattern === "stutter" ? [a, b, b, b, b, c] : [a, b, c, c, c, c];
    return parseSeq(
      pattern,
      exec(["sequence", ...paths, "--stutter-frames", "3", "--json"]),
    );
  }
  if (pattern === "shift") {
    const s1 = p("shift1.ppm");
    const s2 = p("shift2.ppm");
    writePpm(s1, 40, 40, (_x, y) => (y < 20 ? [255, 255, 255] : [20, 20, 20]));
    writePpm(s2, 40, 40, (_x, y) => (y >= 20 ? [255, 255, 255] : [20, 20, 20]));
    return parseSeq(pattern, exec(["sequence", s1, s2, "--json"]));
  }
  if (pattern === "one-pixel") {
    const a = p("op-a.ppm");
    const b = p("op-b.ppm");
    writePpm(a, 4, 4, () => [20, 20, 20]);
    writePpm(b, 4, 4, (x, y) =>
      x === 2 && y === 1 ? [255, 255, 255] : [20, 20, 20],
    );
    return parseSeq(pattern, exec(["sequence", a, b, "--expect-change", "--json"]));
  }
  if (pattern === "mixed") {
    const a = p("mixed-a.ppm");
    const b = p("mixed-b.ppm");
    writePpm(a, 4, 4, () => [20, 20, 20]);
    writePpm(b, 4, 6, () => [20, 20, 20]);
    return parseSeq(pattern, exec(["sequence", a, b]));
  }
  if (pattern === "corrupt-gif") {
    const bad = p("bad.gif");
    writeFileSync(bad, Buffer.from("GIF89a this is not a valid gif at all"));
    return parseSeq(pattern, exec(["sequence", bad]));
  }
  if (pattern === "truncated-gif") {
    const trunc = p("trunc.gif");
    writeFileSync(
      trunc,
      Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 4, 0, 4, 0, 0x80, 0, 0]),
    );
    return parseSeq(pattern, exec(["sequence", trunc]));
  }
  if (pattern === "truncated-ppm") {
    const short = p("short.ppm");
    writeFileSync(short, Buffer.from("P6\n4 4\n255\n" + "x".repeat(10)));
    return parseSeq(pattern, exec(["sequence", short, short]));
  }
  // loop: A -> B -> A, every consecutive pair changes 4/256 pixels (6.25%).
  const a = p("loop-a.ppm");
  const b = p("loop-b.ppm");
  writePpm(a, 16, 16, () => [20, 20, 20]);
  writePpm(b, 16, 16, (x, y) =>
    x >= 2 && x < 6 && y >= 2 && y < 6 ? [255, 255, 255] : [20, 20, 20],
  );
  return parseSeq(pattern, exec(["sequence", a, b, a, "--expect-change", "--json"]));
}

const GIF_PAL: [number, number, number][] = [
  [255, 255, 255],
  [0, 0, 0],
  [255, 0, 0],
];

function runGif(
  d: string,
  pattern: GifPattern,
  exec: (args: string[]) => RunResult,
): SeqReply {
  const path = join(d, "case.gif");
  const fill = (n: number, v: number) => new Array<number>(n).fill(v);
  if (pattern === "gif-simple") {
    writeFileSync(
      path,
      buildGif(4, 4, GIF_PAL, [
        { left: 0, top: 0, w: 4, h: 4, indices: fill(16, 0), disposal: 1 },
        { left: 0, top: 0, w: 4, h: 4, indices: fill(16, 1), disposal: 1 },
      ]),
    );
  } else if (
    pattern === "gif-disposal" ||
    pattern === "gif-disposal-zero" ||
    pattern === "gif-disposal-keep"
  ) {
    const middle: GifFrame =
      pattern === "gif-disposal"
        ? { left: 1, top: 1, w: 2, h: 2, indices: [1, 1, 1, 1], noGce: true }
        : pattern === "gif-disposal-zero"
          ? { left: 1, top: 1, w: 2, h: 2, indices: [1, 1, 1, 1], disposal: 0 }
          : { left: 1, top: 1, w: 2, h: 2, indices: [1, 1, 1, 1], disposal: 1 };
    writeFileSync(
      path,
      buildGif(4, 4, GIF_PAL, [
        { left: 0, top: 0, w: 4, h: 4, indices: fill(16, 0), disposal: 2 },
        middle,
        { left: 0, top: 0, w: 1, h: 1, indices: [2], noGce: true },
      ]),
    );
  } else if (pattern === "gif-transparent") {
    writeFileSync(
      path,
      buildGif(4, 4, GIF_PAL, [
        { left: 0, top: 0, w: 4, h: 4, indices: fill(16, 0), disposal: 1 },
        {
          left: 1,
          top: 1,
          w: 2,
          h: 2,
          indices: [2, 1, 2, 1],
          transparent: 1,
          disposal: 1,
        },
      ]),
    );
  } else if (pattern === "gif-lct") {
    writeFileSync(
      path,
      buildGif(2, 2, GIF_PAL, [
        {
          left: 0,
          top: 0,
          w: 2,
          h: 2,
          indices: [0, 1, 0, 1],
          localPalette: [
            [255, 0, 0],
            [0, 255, 0],
          ],
          disposal: 1,
        },
        { left: 0, top: 0, w: 2, h: 2, indices: [1, 1, 1, 1], disposal: 1 },
      ]),
    );
  } else if (pattern === "gif-single") {
    writeFileSync(
      path,
      buildGif(4, 4, GIF_PAL, [
        { left: 0, top: 0, w: 4, h: 4, indices: fill(16, 0), disposal: 1 },
      ]),
    );
  } else if (pattern === "gif-empty") {
    writeFileSync(
      path,
      Buffer.concat([
        Buffer.from("GIF89a"),
        Buffer.from([4, 0, 4, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, 0x3b]),
      ]),
    );
  } else if (pattern === "gif-truncated") {
    writeFileSync(
      path,
      Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 4, 0, 4, 0, 0x80, 0, 0]),
    );
  } else {
    // gif-garbage-lzw: structurally valid header/descriptor, garbage LZW payload.
    const parts: Buffer[] = [];
    parts.push(Buffer.from("GIF89a", "ascii"));
    const lsd = Buffer.alloc(7);
    lsd.writeUInt16LE(4, 0);
    lsd.writeUInt16LE(4, 2);
    lsd[4] = 0x80;
    parts.push(lsd);
    parts.push(Buffer.from([255, 255, 255, 0, 0, 0]));
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(4, 5);
    desc.writeUInt16LE(4, 7);
    parts.push(desc);
    parts.push(Buffer.from([2, 4, 0xff, 0xff, 0xff, 0xff, 0, 0x3b]));
    writeFileSync(path, Buffer.concat(parts));
  }
  return parseSeq(pattern, exec(["sequence", path, "--json"]));
}

function parseSeq(pattern: SeqPattern | GifPattern, r: RunResult): SeqReply {
  let json: any = null;
  if (r.code === 0 || r.code === 1) {
    try {
      json = JSON.parse(r.stdout);
    } catch {
      json = null;
    }
  }
  return { kind: "sequence", pattern, json, ...r };
}

function checkSeq(r: SeqReply): void {
  const p = r.pattern;
  const errorPatterns = new Set<string>([
    "zero",
    "one",
    "mixed",
    "corrupt-gif",
    "truncated-gif",
    "truncated-ppm",
    "gif-single",
    "gif-empty",
    "gif-truncated",
  ]);
  if (errorPatterns.has(p)) {
    assert(r.signal === null, `seq-no-signal:${p}`, `signal ${r.signal}`);
    assert(
      r.code === 2,
      `seq-exit-2:${p}`,
      `expected exit 2, got ${r.code}; stderr: ${r.stderr.slice(0, 200)}`,
    );
    assert(
      r.stdout.trim() === "",
      `seq-stdout-empty-on-error:${p}`,
      `stdout: ${r.stdout.slice(0, 200)}`,
    );
    assert(
      r.stderr.startsWith("error:"),
      `seq-stderr-on-error:${p}`,
      `stderr: ${r.stderr.slice(0, 200)}`,
    );
    return;
  }
  assert(r.signal === null, `seq-no-signal:${p}`, `signal ${r.signal}`);
  if (p === "gif-garbage-lzw") {
    assert(
      r.code === 0 || r.code === 1 || r.code === 2,
      `seq-garbage-graceful:${p}`,
      `exit ${r.code}, stderr ${r.stderr.slice(0, 200)}`,
    );
    if (r.code === 2) {
      assert(
        r.stderr.startsWith("error:"),
        `seq-garbage-stderr:${p}`,
        r.stderr.slice(0, 200),
      );
    }
    return;
  }
  assert(
    r.json !== null,
    `seq-json:${p}`,
    `exit ${r.code}, stdout ${r.stdout.slice(0, 200)}, stderr ${r.stderr.slice(0, 200)}`,
  );
  const j = r.json;
  const findings = (j.findings ?? []) as {
    rule: string;
    frame_start: number;
    frame_end: number;
    measured: number | null;
  }[];
  const deltas = (j.deltas ?? []) as {
    changed_pct: number;
    mean_luminance: number;
    dirty_rect: { x: number; y: number; w: number; h: number } | null;
  }[];
  const rules = findings.map((f) => f.rule);

  if (p === "identical") {
    assert(r.code === 1, `seq-exit:${p}`, `got ${r.code}`);
    assert(j.passed === false, `seq-failed:${p}`, `passed ${j.passed}`);
    assert(j.frame_count === 2, `seq-frames:${p}`, `got ${j.frame_count}`);
    assert(
      findings.length === 1 && rules[0] === "no-op",
      `seq-noop-rule:${p}`,
      `findings: ${JSON.stringify(findings)}`,
    );
    assert(
      findings[0].frame_start === 0 && findings[0].frame_end === 1,
      `seq-noop-range:${p}`,
      JSON.stringify(findings[0]),
    );
    assert(deltas.length === 1 && deltas[0].changed_pct === 0, `seq-noop-delta:${p}`);
    return;
  }
  if (p === "identical-quiet") {
    assert(r.code === 0, `seq-exit:${p}`, `got ${r.code}`);
    assert(j.passed === true && findings.length === 0, `seq-quiet-pass:${p}`, JSON.stringify(j));
    return;
  }
  if (p === "flash" || p === "flash-tiny") {
    assert(r.code === 1, `seq-exit:${p}`, `got ${r.code}`);
    assert(j.passed === false, `seq-failed:${p}`);
    assert(j.frame_count === 3, `seq-frames:${p}`, `got ${j.frame_count}`);
    assert(
      findings.length === 1 && rules[0] === "flicker",
      `seq-flicker-rule:${p}`,
      JSON.stringify(findings),
    );
    assert(
      findings[0].frame_start === 0 && findings[0].frame_end === 2,
      `seq-flicker-range:${p}`,
      JSON.stringify(findings[0]),
    );
    return;
  }
  if (p === "stutter" || p === "stutter-suffix") {
    const start = p === "stutter" ? 1 : 2;
    const end = p === "stutter" ? 4 : 5;
    assert(r.code === 1, `seq-exit:${p}`, `got ${r.code}`);
    assert(j.passed === false, `seq-failed:${p}`);
    assert(j.frame_count === 6, `seq-frames:${p}`, `got ${j.frame_count}`);
    assert(
      findings.length === 1 && rules[0] === "stutter",
      `seq-stutter-rule:${p}`,
      JSON.stringify(findings),
    );
    assert(
      findings[0].frame_start === start && findings[0].frame_end === end,
      `seq-stutter-range:${p}`,
      `expected ${start}..${end}, got ${JSON.stringify(findings[0])}`,
    );
    assert(
      findings[0].measured === 4,
      `seq-stutter-measured:${p}`,
      `got ${findings[0].measured}`,
    );
    return;
  }
  if (p === "shift") {
    assert(r.code === 1, `seq-exit:${p}`, `got ${r.code}`);
    assert(j.passed === false, `seq-failed:${p}`);
    const jump = findings.find((f) => f.rule === "layout-jump");
    assert(jump !== undefined, `seq-layout-jump-rule:${p}`, JSON.stringify(findings));
    assert(
      jump.frame_start === 0 && jump.frame_end === 1,
      `seq-layout-jump-range:${p}`,
      JSON.stringify(jump),
    );
    return;
  }
  if (p === "one-pixel") {
    assert(r.code === 0, `seq-exit:${p}`, `got ${r.code}; ${r.stderr.slice(0, 200)}`);
    assert(j.passed === true && findings.length === 0, `seq-one-pixel-pass:${p}`, JSON.stringify(j));
    assert(
      Math.abs(deltas[0].changed_pct - 6.25) < 1e-6,
      `seq-one-pixel-delta:${p}`,
      `got ${deltas[0].changed_pct}`,
    );
    return;
  }
  if (p === "loop") {
    assert(
      r.code === 0,
      `seq-loop-exit:${p}`,
      `visible A->B->A loop must pass --expect-change, got exit ${r.code}; findings: ${JSON.stringify(findings)}`,
    );
    assert(
      !rules.includes("no-op"),
      `seq-loop-not-noop:${p}`,
      `visible loop reported as no-op: ${JSON.stringify(findings)}`,
    );
    return;
  }
  if (p === "gif-simple") {
    assert(r.code === 1, `seq-exit:${p}`, `got ${r.code}`);
    assert(j.passed === false && j.frame_count === 2, `seq-gif-simple-shape:${p}`, JSON.stringify(j));
    assert(j.width === 4 && j.height === 4, `seq-gif-dims:${p}`);
    assert(
      Math.abs(deltas[0].changed_pct - 100) < 1e-6,
      `seq-gif-simple-delta:${p}`,
      `got ${deltas[0].changed_pct}`,
    );
    assert(
      Math.abs(deltas[0].mean_luminance) < 1e-6,
      `seq-gif-simple-lum:${p}`,
      `got ${deltas[0].mean_luminance}`,
    );
    assert(rules.includes("layout-jump"), `seq-gif-simple-jump:${p}`, JSON.stringify(findings));
    return;
  }
  if (
    p === "gif-disposal" ||
    p === "gif-disposal-zero" ||
    p === "gif-disposal-keep"
  ) {
    assert(
      r.code === 0,
      `seq-gif-disposal-exit:${p}`,
      `expected exit 0, got ${r.code}; findings: ${JSON.stringify(findings)}`,
    );
    assert(j.passed === true, `seq-gif-disposal-pass:${p}`, JSON.stringify(findings));
    assert(
      j.frame_count === 3 && j.width === 4 && j.height === 4,
      `seq-gif-disposal-shape:${p}`,
      JSON.stringify(j),
    );
    assert(deltas.length === 2, `seq-gif-disposal-deltas:${p}`, `got ${deltas.length}`);
    assert(
      Math.abs(deltas[0].changed_pct - 25) < 1e-6,
      `seq-gif-disposal-delta0:${p}`,
      `got ${deltas[0].changed_pct}`,
    );
    assert(
      Math.abs(deltas[1].changed_pct - 6.25) < 1e-6,
      `seq-gif-disposal-delta1:${p}`,
      `frame 1 must be kept before frame 2 (expected 6.25% changed, got ${deltas[1].changed_pct}%)`,
    );
    assert(
      deltas[1].dirty_rect !== null &&
        deltas[1].dirty_rect.x === 0 &&
        deltas[1].dirty_rect.y === 0 &&
        deltas[1].dirty_rect.w === 1 &&
        deltas[1].dirty_rect.h === 1,
      `seq-gif-disposal-dirty:${p}`,
      `expected dirty rect {0,0,1,1}, got ${JSON.stringify(deltas[1].dirty_rect)}`,
    );
    assert(
      Math.abs(deltas[1].mean_luminance - 0.7007875) < 1e-4,
      `seq-gif-disposal-lum:${p}`,
      `got ${deltas[1].mean_luminance}`,
    );
    assert(
      findings.length === 0,
      `seq-gif-disposal-findings:${p}`,
      JSON.stringify(findings),
    );
    return;
  }
  if (p === "gif-transparent") {
    assert(
      r.code === 0,
      `seq-gif-transparent-exit:${p}`,
      `expected exit 0, got ${r.code}; findings: ${JSON.stringify(findings)}`,
    );
    assert(j.passed === true && j.frame_count === 2, `seq-gif-transparent-shape:${p}`, JSON.stringify(j));
    assert(
      Math.abs(deltas[0].changed_pct - 12.5) < 1e-6,
      `seq-gif-transparent-delta:${p}`,
      `got ${deltas[0].changed_pct}`,
    );
    assert(
      deltas[0].dirty_rect !== null &&
        deltas[0].dirty_rect.x === 1 &&
        deltas[0].dirty_rect.y === 1 &&
        deltas[0].dirty_rect.w === 1 &&
        deltas[0].dirty_rect.h === 2,
      `seq-gif-transparent-dirty:${p}`,
      JSON.stringify(deltas[0].dirty_rect),
    );
    return;
  }
  if (p === "gif-lct") {
    assert(r.code === 1, `seq-exit:${p}`, `got ${r.code}`);
    assert(j.passed === false && j.frame_count === 2, `seq-gif-lct-shape:${p}`, JSON.stringify(j));
    assert(j.width === 2 && j.height === 2, `seq-gif-lct-dims:${p}`, JSON.stringify(j));
    assert(
      Math.abs(deltas[0].changed_pct - 100) < 1e-6,
      `seq-gif-lct-delta:${p}`,
      `got ${deltas[0].changed_pct}`,
    );
    return;
  }
  assert(false, `seq-unhandled-pattern:${p}`);
}

function checkCrop(r: CropReply): void {
  assert(r.signal === null, `crop-no-signal:${r.pattern}`, `signal ${r.signal}`);
  if (r.params !== null) {
    const { w, h, x, y, rw, rh, pad } = r.params;
    const x0 = Math.max(0, x - pad);
    const y0 = Math.max(0, y - pad);
    const x1 = Math.min(w, x + rw + pad);
    const y1 = Math.min(h, y + rh + pad);
    const invalid = rw === 0 || rh === 0 || x0 >= x1 || y0 >= y1;
    const detail = JSON.stringify({ w, h, x, y, rw, rh, pad });
    if (invalid) {
      assert(r.code === 2, `crop-exit:${r.pattern}`, `expected exit 2 for ${detail}, got ${r.code}`);
      assert(
        r.stderr.startsWith("error:"),
        `crop-stderr:${r.pattern}`,
        `stderr: ${r.stderr.slice(0, 200)} for ${detail}`,
      );
      return;
    }
    assert(r.code === 0, `crop-exit:${r.pattern}`, `expected exit 0 for ${detail}, got ${r.code}: ${r.stderr.slice(0, 200)}`);
    assert(r.png !== null, `crop-png-exists:${r.pattern}`, `no PNG for ${detail}`);
    assert(r.png.sig === "89504e47", `crop-png-sig:${r.pattern}`, `got ${r.png.sig} for ${detail}`);
    assert(r.png.ihdr === "IHDR", `crop-png-ihdr:${r.pattern}`, `got ${r.png.ihdr} for ${detail}`);
    assert(
      r.png.w === x1 - x0,
      `crop-png-width:${r.pattern}`,
      `expected width ${x1 - x0}, got ${r.png.w} for ${detail}`,
    );
    assert(
      r.png.h === y1 - y0,
      `crop-png-height:${r.pattern}`,
      `expected height ${y1 - y0}, got ${r.png.h} for ${detail}`,
    );
    return;
  }
  if (r.pattern === "max-rect") {
    assert(r.code === 0, `crop-extreme-exit:${r.pattern}`, `got ${r.code}: ${r.stderr.slice(0, 200)}`);
    assert(r.png !== null && r.png.sig === "89504e47" && r.png.ihdr === "IHDR", `crop-extreme-png:${r.pattern}`);
    assert(
      r.png.w === 12 && r.png.h === 10,
      `crop-extreme-dims:${r.pattern}`,
      `expected 12x10, got ${r.png.w}x${r.png.h}`,
    );
    return;
  }
  assert(r.code === 2, `crop-extreme-exit:${r.pattern}`, `expected exit 2, got ${r.code}`);
  assert(
    r.stderr.startsWith("error:"),
    `crop-extreme-stderr:${r.pattern}`,
    `stderr: ${r.stderr.slice(0, 200)}`,
  );
}

function checkDiff(r: DiffReply): void {
  const { ew, eh, aw, ah, sameDims } = r.params;
  const expectPass = sameDims && (r.mode === "identical" || r.mode === "masked");
  const expectCode = expectPass ? 0 : 1;
  const expectCrops = sameDims && !expectPass;
  const maxW = Math.max(ew, aw);
  const maxH = Math.max(eh, ah);
  const detail = JSON.stringify({ ew, eh, aw, ah, mode: r.mode });
  assert(r.signal === null, `diff-no-signal:${r.mode}`, `signal ${r.signal}`);
  assert(
    r.code === expectCode,
    `diff-exit:${r.mode}`,
    `expected exit ${expectCode}, got ${r.code} for ${detail}; stderr ${r.stderr.slice(0, 200)}`,
  );
  const first = r.stdout.split("\n")[0];
  assert(
    first === (expectCode === 0 ? "PASS" : "FAIL"),
    `diff-report:${r.mode}`,
    `expected ${expectCode === 0 ? "PASS" : "FAIL"} report, got ${first} for ${detail}`,
  );
  assert(r.heat !== null, `diff-heat-exists:${r.mode}`, `no heatmap PNG for ${detail}`);
  assert(
    r.heat.sig === "89504e47" && r.heat.ihdr === "IHDR",
    `diff-heat-png:${r.mode}`,
    `sig ${r.heat.sig} ihdr ${r.heat.ihdr} for ${detail}`,
  );
  assert(
    r.heat.w === maxW && r.heat.h === maxH,
    `diff-heat-dims:${r.mode}`,
    `expected ${maxW}x${maxH}, got ${r.heat.w}x${r.heat.h} for ${detail}`,
  );
  assert(r.side !== null, `diff-side-exists:${r.mode}`, `no side-by-side PNG for ${detail}`);
  assert(
    r.side.sig === "89504e47" && r.side.ihdr === "IHDR",
    `diff-side-png:${r.mode}`,
    `sig ${r.side.sig} ihdr ${r.side.ihdr} for ${detail}`,
  );
  assert(
    r.side.w === ew + aw + maxW && r.side.h === maxH,
    `diff-side-dims:${r.mode}`,
    `expected ${ew + aw + maxW}x${maxH}, got ${r.side.w}x${r.side.h} for ${detail}`,
  );
  if (expectCrops) {
    assert(
      r.crops.length >= 1,
      `diff-crops-present:${r.mode}`,
      `expected at least one crop PNG for ${detail}`,
    );
  } else {
    assert(
      r.crops.length === 0,
      `diff-crops-absent:${r.mode}`,
      `expected no crops for ${detail}, got ${r.crops.map((c) => c.name).join(",")}`,
    );
  }
  for (const c of r.crops) {
    assert(
      c.png !== null && c.png.sig === "89504e47" && c.png.ihdr === "IHDR",
      `diff-crop-png:${r.mode}`,
      `${c.name} for ${detail}`,
    );
    assert(
      c.png.w > 0 && c.png.w <= aw && c.png.h > 0 && c.png.h <= ah,
      `diff-crop-dims:${r.mode}`,
      `${c.name} is ${c.png.w}x${c.png.h} for ${detail}`,
    );
  }
}

function checkLint(r: LintReply): void {
  const detail = JSON.stringify(r.params);
  assert(r.signal === null, `lint-no-signal:${r.style}`, `signal ${r.signal}`);
  assert(
    r.code === 0 || r.code === 1,
    `lint-exit:${r.style}`,
    `expected exit 0 or 1, got ${r.code} for ${detail}: ${r.stderr.slice(0, 200)}`,
  );
  const first = r.stdout.split("\n")[0];
  assert(
    first === (r.code === 0 ? "PASS" : "FAIL"),
    `lint-report:${r.style}`,
    `report ${first} for exit ${r.code} (${detail})`,
  );
  assert(r.stderr === "", `lint-stderr:${r.style}`, r.stderr.slice(0, 200));
  assert(r.out !== null, `lint-png-exists:${r.style}`, `no annotated PNG for ${detail}`);
  assert(
    r.out.sig === "89504e47" && r.out.ihdr === "IHDR",
    `lint-png:${r.style}`,
    `sig ${r.out.sig} ihdr ${r.out.ihdr} for ${detail}`,
  );
  assert(
    r.out.w === r.params.w && r.out.h === r.params.h,
    `lint-png-dims:${r.style}`,
    `expected ${r.params.w}x${r.params.h}, got ${r.out.w}x${r.out.h} for ${detail}`,
  );
}

function pngInfo(path: string): PngInfo | null {
  if (!existsSync(path)) return null;
  const b = readFileSync(path);
  if (b.length < 24) {
    return { sig: b.subarray(0, 4).toString("hex"), ihdr: "", w: -1, h: -1 };
  }
  return {
    sig: b.subarray(0, 4).toString("hex"),
    ihdr: b.subarray(12, 16).toString("ascii"),
    w: b.readUInt32BE(16),
    h: b.readUInt32BE(20),
  };
}

function writePpm(
  path: string,
  w: number,
  h: number,
  px: (x: number, y: number) => [number, number, number],
): void {
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, gr, b] = px(x, y);
      const i = (y * w + x) * 3;
      buf[i] = r;
      buf[i + 1] = gr;
      buf[i + 2] = b;
    }
  }
  writeFileSync(path, Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`), buf]));
}

function lintPixel(
  style: LintStyle,
): (x: number, y: number) => [number, number, number] {
  if (style === "white") return () => [255, 255, 255];
  if (style === "black") return () => [0, 0, 0];
  if (style === "gray") return () => [128, 128, 128];
  if (style === "checker") {
    return (x, y) => ((x + y) % 2 === 0 ? [255, 255, 255] : [0, 0, 0]);
  }
  return (x, y) => [(x * 37) % 256, (y * 53) % 256, ((x + y) * 29) % 256];
}

interface GifFrame {
  left: number;
  top: number;
  w: number;
  h: number;
  indices: number[];
  disposal?: number;
  transparent?: number;
  noGce?: boolean;
  localPalette?: [number, number, number][];
}

function buildGif(
  width: number,
  height: number,
  palette: [number, number, number][],
  frames: GifFrame[],
): Buffer {
  const parts: Buffer[] = [];
  parts.push(Buffer.from("GIF89a", "ascii"));
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  const bits = paletteBits(palette.length);
  lsd[4] = 0x80 | (bits - 1);
  parts.push(lsd);
  const entries = 1 << bits;
  for (let i = 0; i < entries; i++) {
    parts.push(Buffer.from(palette[i] ?? [0, 0, 0]));
  }
  for (const f of frames) {
    if (!f.noGce) {
      const gce = Buffer.alloc(8);
      gce[0] = 0x21;
      gce[1] = 0xf9;
      gce[2] = 4;
      const disposal = f.disposal ?? 0;
      const hasTrans = f.transparent !== undefined ? 1 : 0;
      gce[3] = ((disposal & 7) << 2) | hasTrans;
      gce[6] = f.transparent ?? 0;
      parts.push(gce);
    }
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(f.left, 1);
    desc.writeUInt16LE(f.top, 3);
    desc.writeUInt16LE(f.w, 5);
    desc.writeUInt16LE(f.h, 7);
    const local = f.localPalette;
    const fbits = local ? paletteBits(local.length) : bits;
    if (local) desc[9] = 0x80 | (fbits - 1);
    parts.push(desc);
    if (local) {
      const fentries = 1 << fbits;
      for (let i = 0; i < fentries; i++) {
        parts.push(Buffer.from(local[i] ?? [0, 0, 0]));
      }
    }
    const minCodeSize = Math.max(2, fbits);
    parts.push(Buffer.from([minCodeSize]));
    parts.push(lzwFixed(f.indices, minCodeSize));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

function paletteBits(count: number): number {
  let bits = 1;
  while (1 << bits < count) bits++;
  return bits;
}

function lzwFixed(indices: number[], minCodeSize: number): Buffer {
  const codeSize = minCodeSize + 1;
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  const codes: number[] = [clear];
  for (const idx of indices) {
    codes.push(idx);
    codes.push(clear);
  }
  codes.push(eoi);
  const bytes: number[] = [];
  let acc = 0;
  let accBits = 0;
  for (const c of codes) {
    acc |= c << accBits;
    accBits += codeSize;
    while (accBits >= 8) {
      bytes.push(acc & 0xff);
      acc >>= 8;
      accBits -= 8;
    }
  }
  if (accBits > 0) bytes.push(acc & 0xff);
  const parts: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += 255) {
    const chunk = bytes.slice(i, i + 255);
    parts.push(Buffer.from([chunk.length]));
    parts.push(Buffer.from(chunk));
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}
