import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { deflateSync } from "node:zlib";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Model: persistent `./bloodshot mcp` child over line-delimited stdio.
// State tracks only what the server does not expose: MCP initialization phase,
// the next request id, and ids we are still waiting to see echoed.
// Every action is followed by a sentinel `ping`; the response to that ping is
// a deterministic barrier, so silence for notifications needs no wall-clock wait.
// ---------------------------------------------------------------------------

const BLOODSHOT = fileURLToPath(new URL("../bloodshot", import.meta.url));
const FIX_DIR = fileURLToPath(new URL("./.tear-fixtures", import.meta.url));
const READ_TIMEOUT_MS = 4000;
const ENFORCE_LIFECYCLE = true;

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2024-11-05"] as const;
const REQUIRED_TOOLS = ["bloodshot_diff", "bloodshot_lint", "bloodshot_sequence", "bloodshot_crop"] as const;

type IdVal = string | number | null;
type ToolKind = (typeof REQUIRED_TOOLS)[number] | "unknown";

interface ToolMeta {
  tool: ToolKind;
  mode: "valid" | "tool_error";
  expectPassed?: boolean;
  outFiles?: string[];
  expectedOutPath?: string;
}

type Expect =
  | { kind: "none"; silenceName: string }
  | {
      kind: "single";
      id: IdVal;
      outcome: "result" | "error" | "either";
      expectedErrorCode?: number;
      tool?: ToolMeta;
    }
  | { kind: "batch"; ids: IdVal[] };

type MethodClass = "initialize" | "tools_list" | "tools_call" | "ping" | "notification" | "other";

interface Action {
  tag: string;
  line: string;
  expect: Expect;
  sentinelId: number;
  nextIdAfter: number;
  pendingIds: IdVal[];
  methodClass: MethodClass;
  requestedVersion?: string | null;
  supportedVersion?: boolean;
  notificationOutPath?: string;
}

interface Reply {
  observed: string[];
  sentinelRaw: string | null;
  sentinelParsed: unknown;
  completed: boolean;
  failure: string;
  timedOut: boolean;
  eof: boolean;
  alive: boolean;
  exitCode: number | null;
}

interface State {
  initialized: boolean;
  nextId: number;
  pending: IdVal[];
}

interface Snap {
  alive: boolean;
  exitCode: number | null;
  stderr: string;
  queuedLines: number;
  partialBytes: number;
}

// ---------------------------------------------------------------------------
// Fixtures: tiny synthetic PPMs and real RGBA PNGs (built with node:zlib).
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, data.length);
  const typeBytes = new TextEncoder().encode(type);
  const crcBytes = new Uint8Array(4);
  new DataView(crcBytes.buffer).setUint32(0, crc32(concatBytes(typeBytes, data)));
  return concatBytes(len, typeBytes, data, crcBytes);
}

function makePng(w: number, h: number, pixel: (x: number, y: number) => [number, number, number, number]): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = new Uint8Array(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 4);
    raw[row] = 0; // filter none
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = pixel(x, y);
      const at = row + 1 + x * 4;
      raw[at] = r;
      raw[at + 1] = g;
      raw[at + 2] = b;
      raw[at + 3] = a;
    }
  }
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return concatBytes(sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", new Uint8Array(0)));
}

function makePpm(w: number, h: number, pixel: (x: number, y: number) => [number, number, number]): Uint8Array {
  const header = new TextEncoder().encode(`P6\n${w} ${h}\n255\n`);
  const body = new Uint8Array(w * h * 3);
  let at = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = pixel(x, y);
      body[at++] = r;
      body[at++] = g;
      body[at++] = b;
    }
  }
  return concatBytes(header, body);
}

function writeFixtures(): void {
  rmSync(FIX_DIR, { recursive: true, force: true });
  mkdirSync(join(FIX_DIR, "out"), { recursive: true });

  const ppm = (name: string, w: number, h: number, pixel: (x: number, y: number) => [number, number, number]) =>
    writeFileSync(join(FIX_DIR, name), makePpm(w, h, pixel));
  const png = (name: string, w: number, h: number, pixel: (x: number, y: number) => [number, number, number, number]) =>
    writeFileSync(join(FIX_DIR, name), makePng(w, h, pixel));

  const red: [number, number, number] = [220, 40, 40];
  const blue: [number, number, number] = [30, 60, 220];
  const green: [number, number, number] = [30, 180, 70];

  // 4x4 PPM pair differing only in the 2x2 block at (1,1).
  ppm("expected.ppm", 4, 4, (x, y) => (x >= 1 && x < 3 && y >= 1 && y < 3 ? green : red));
  ppm("actual.ppm", 4, 4, (x, y) => (x >= 1 && x < 3 && y >= 1 && y < 3 ? blue : red));
  ppm("same.ppm", 4, 4, (x, y) => (x >= 1 && x < 3 && y >= 1 && y < 3 ? green : red));

  // Real RGBA PNG pair.
  png("expected.png", 4, 4, (x, y) => (x === 1 && y === 1 ? [0, 200, 50, 255] : [240, 240, 240, 255]));
  png("actual.png", 4, 4, (x, y) => (x === 1 && y === 1 ? [200, 0, 200, 255] : [240, 240, 240, 255]));

  // Blank light screen for lint findings.
  ppm("blank.ppm", 8, 8, () => [240, 240, 240]);

  // Moving 2x2 green block on a red 8x8 background.
  const frame = (name: string, bx: number) =>
    ppm(name, 8, 8, (x, y) => (x >= bx && x < bx + 2 && y >= 2 && y < 4 ? green : red));
  frame("frame0.ppm", 1);
  frame("frame1.ppm", 3);
  frame("frame2.ppm", 5);

  writeFileSync(join(FIX_DIR, "corrupt.png"), "this is not a png");
}

// ---------------------------------------------------------------------------
// Child process plumbing.
// ---------------------------------------------------------------------------

type ReadResult = { kind: "line"; line: string } | { kind: "timeout" } | { kind: "eof" };

class LineReader {
  private decoder = new TextDecoder();
  private buf = "";
  private waiters: Array<(r: ReadResult) => void> = [];
  lines: string[] = [];
  closed = false;

  push(chunk: Uint8Array): void {
    this.buf += this.decoder.decode(chunk, { stream: true });
    let idx = this.buf.indexOf("\n");
    while (idx >= 0) {
      let line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const waiter = this.waiters.shift();
      if (waiter) waiter({ kind: "line", line });
      else this.lines.push(line);
      idx = this.buf.indexOf("\n");
    }
  }

  end(): void {
    this.buf += this.decoder.decode();
    this.closed = true;
    while (this.waiters.length > 0) this.waiters.shift()!({ kind: "eof" });
  }

  next(timeoutMs: number): Promise<ReadResult> {
    if (this.lines.length > 0) return Promise.resolve({ kind: "line", line: this.lines.shift()! });
    if (this.closed) return Promise.resolve({ kind: "eof" });
    return new Promise((resolve) => {
      let done = false;
      const waiter = (r: ReadResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve({ kind: "timeout" });
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  get partialBytes(): number {
    return this.buf.length;
  }
}

interface McpApp {
  child: any;
  reader: LineReader;
  stderrText: string;
  stdoutDone: Promise<void>;
  stderrDone: Promise<void>;
  exitCode: number | null;
  exitPromise: Promise<number>;
  lock: Promise<void>;
}

async function pumpStdout(reader: LineReader, stream: ReadableStream<Uint8Array>): Promise<void> {
  const r = stream.getReader();
  try {
    while (true) {
      const { done, value } = await r.read();
      if (done) break;
      if (value) reader.push(value);
    }
  } catch {
    // stream closed with the child; EOF is reported below
  } finally {
    reader.end();
    r.releaseLock();
  }
}

async function pumpStderr(app: McpApp): Promise<void> {
  const r = app.child.stderr.getReader();
  const dec = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await r.read();
      if (done) break;
      if (value) app.stderrText += dec.decode(value, { stream: true });
    }
  } catch {
    // ignore
  } finally {
    app.stderrText += dec.decode();
    r.releaseLock();
  }
}

function withLock<T>(app: McpApp, fn: () => Promise<T>): Promise<T> {
  const next = app.lock.then(fn, fn);
  app.lock = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const mcpHost = host<McpApp, Action, Reply, Snap>({
  open() {
    writeFixtures();
    const child = Bun.spawn([BLOODSHOT, "mcp"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    });
    const reader = new LineReader();
    const app: McpApp = {
      child,
      reader,
      stderrText: "",
      stdoutDone: Promise.resolve(),
      stderrDone: Promise.resolve(),
      exitCode: null,
      exitPromise: Promise.resolve(0),
      lock: Promise.resolve(),
    };
    app.stdoutDone = pumpStdout(reader, child.stdout as ReadableStream<Uint8Array>);
    app.stderrDone = pumpStderr(app);
    app.exitPromise = child.exited.then((code: number) => {
      app.exitCode = code;
      return code;
    });
    return app;
  },

  async act(app, action) {
    return await withLock(app, async () => {
      const sentinel = JSON.stringify({ jsonrpc: "2.0", id: action.sentinelId, method: "ping" });
      const payload = `${action.line}\n${sentinel}\n`;
      let failure = "";
      try {
        app.child.stdin.write(payload);
        await app.child.stdin.flush();
      } catch (e) {
        failure = `write failed: ${String(e)}`;
      }

      const observed: string[] = [];
      let sentinelRaw: string | null = null;
      let sentinelParsed: unknown = undefined;
      let completed = false;
      let timedOut = false;
      let eof = false;

      if (failure === "") {
        while (true) {
          const res = await app.reader.next(READ_TIMEOUT_MS);
          if (res.kind === "eof") {
            eof = true;
            failure = "stdout reached EOF before sentinel response";
            break;
          }
          if (res.kind === "timeout") {
            timedOut = true;
            failure = `timed out waiting for response to sentinel ping ${action.sentinelId}`;
            break;
          }
          const line = res.line;
          let parsed: unknown;
          let ok = false;
          try {
            parsed = JSON.parse(line);
            ok = true;
          } catch {
            // keep the raw line so the reply hook reports non-JSON stdout
          }
          if (
            ok &&
            isObj(parsed) &&
            Object.prototype.hasOwnProperty.call(parsed, "id") &&
            (parsed.id === action.sentinelId || parsed.id === String(action.sentinelId))
          ) {
            sentinelRaw = line;
            sentinelParsed = parsed;
            completed = true;
            break;
          }
          observed.push(line);
        }
      }

      const exitCode = app.child.exitCode ?? app.exitCode;
      return {
        observed,
        sentinelRaw,
        sentinelParsed,
        completed,
        failure,
        timedOut,
        eof,
        alive: exitCode === null,
        exitCode,
      };
    });
  },

  observe(app): Snap {
    const exitCode = app.child.exitCode ?? app.exitCode;
    return {
      alive: exitCode === null,
      exitCode,
      stderr: app.stderrText,
      queuedLines: app.reader.lines.length,
      partialBytes: app.reader.partialBytes,
    };
  },

  async close(app) {
    try {
      await app.child.stdin.end();
    } catch {
      // child may already have exited
    }
    const code = await Promise.race([
      app.exitPromise,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 3000)),
    ]);
    if (code === "timeout") {
      app.child.kill();
      await app.exitPromise.catch(() => 0);
      throw new Error("close:clean-exit: server did not exit after stdin EOF");
    }
    await Promise.race([
      Promise.all([app.stdoutDone, app.stderrDone]),
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ]);
    if (code !== 0) throw new Error(`close:clean-exit: server exited with code ${code}`);
    if (app.stderrText !== "") throw new Error(`close:stderr-clean: server wrote stderr: ${app.stderrText}`);
    if (app.reader.lines.length > 0) throw new Error(`close:no-extra-stdout: ${app.reader.lines.length} extra lines`);
    if (app.reader.partialBytes > 0) throw new Error(`close:stdout-line-buffered-clean: ${app.reader.partialBytes} trailing bytes`);
  },
});

// ---------------------------------------------------------------------------
// Small validation helpers.
// ---------------------------------------------------------------------------

function isObj(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasOwn(o: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, key);
}

function sameId(a: unknown, b: IdVal): boolean {
  if (a === null || b === null) return a === b;
  return typeof a === typeof b && a === b;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function preview(v: unknown): string {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.slice(0, 160);
}

function isEnvelope(o: unknown): o is Record<string, any> {
  if (!isObj(o)) return false;
  if (o.jsonrpc !== "2.0") return false;
  if (!hasOwn(o, "id")) return false;
  const hasResult = hasOwn(o, "result");
  const hasError = hasOwn(o, "error");
  if (hasResult === hasError) return false;
  if (hasError) {
    const e = o.error;
    if (!isObj(e)) return false;
    if (typeof e.code !== "number") return false;
    if (typeof e.message !== "string") return false;
  }
  return true;
}

function isRect(v: unknown): boolean {
  return (
    isObj(v) &&
    typeof v.x === "number" &&
    typeof v.y === "number" &&
    typeof v.w === "number" &&
    typeof v.h === "number"
  );
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function validateInitializeResult(res: unknown, a: Action): void {
  assert(isObj(res), "initialize-result-schema", "initialize result is not an object");
  assert(
    typeof res.protocolVersion === "string" && (SUPPORTED_VERSIONS as readonly string[]).includes(res.protocolVersion),
    "initialize-result-schema",
    `protocolVersion must be a supported version, got ${JSON.stringify(res.protocolVersion)}`,
  );
  const expected =
    typeof a.requestedVersion === "string" && a.supportedVersion ? a.requestedVersion : "2025-11-25";
  assert(
    res.protocolVersion === expected,
    "initialize-version-negotiation",
    `requested ${JSON.stringify(a.requestedVersion)} expected ${expected}, got ${JSON.stringify(res.protocolVersion)}`,
  );
  assert(isObj(res.capabilities), "initialize-result-schema", "capabilities must be an object");
  assert(isObj(res.capabilities.tools), "initialize-result-schema", "capabilities.tools must be an object");
  assert(isObj(res.serverInfo), "initialize-result-schema", "serverInfo must be an object");
  assert(typeof res.serverInfo.name === "string", "initialize-result-schema", "serverInfo.name must be a string");
  assert(typeof res.serverInfo.version === "string", "initialize-result-schema", "serverInfo.version must be a string");
}

function validateToolsListResult(res: unknown): void {
  assert(isObj(res), "tools-list-schema", "tools/list result is not an object");
  assert(Array.isArray(res.tools), "tools-list-schema", "tools/list result.tools is not an array");
  const tools = res.tools as unknown[];
  const names = tools.map((t) => (isObj(t) ? t.name : undefined));
  for (const required of REQUIRED_TOOLS) {
    assert(names.includes(required), "tools-list-schema", `tools/list missing ${required}`);
  }
  for (const t of tools) {
    assert(isObj(t), "tools-list-schema", "tool entry is not an object");
    assert(typeof t.name === "string" && t.name.length > 0, "tools-list-schema", "tool name must be a string");
    assert(typeof t.description === "string", "tools-list-schema", `tool ${t.name} description must be a string`);
    assert(isObj(t.inputSchema) && t.inputSchema.type === "object", "tools-list-schema", `tool ${t.name} inputSchema must be an object schema`);
    assert(Array.isArray(t.inputSchema.required), "tools-list-schema", `tool ${t.name} inputSchema.required must be an array`);
  }
}

function validateDiffPayload(obj: unknown): void {
  assert(isObj(obj), "tool-result-schema", "diff payload is not an object");
  assert(typeof obj.passed === "boolean", "tool-result-schema", "diff.passed must be boolean");
  for (const key of [
    "expected_w",
    "expected_h",
    "actual_w",
    "actual_h",
    "total_pixels",
    "compared_pixels",
    "masked_pixels",
    "mismatched_pixels",
  ]) {
    assert(isFiniteNumber(obj[key]), "tool-result-schema", `diff.${key} must be a finite number`);
  }
  for (const key of ["mismatch_pct", "mean_delta_e", "max_delta_e"]) {
    assert(isFiniteNumber(obj[key]), "tool-result-schema", `diff.${key} must be a finite number`);
  }
  assert(Array.isArray(obj.dirty_regions), "tool-result-schema", "diff.dirty_regions must be an array");
  for (const r of obj.dirty_regions) assert(isRect(r), "tool-result-schema", "diff.dirty_regions entry must be a rect");
  assert(obj.overall_dirty === null || isRect(obj.overall_dirty), "tool-result-schema", "diff.overall_dirty must be null or rect");
  assert(obj.shift === null || isObj(obj.shift), "tool-result-schema", "diff.shift must be null or object");
  if (isObj(obj.shift)) {
    assert(isFiniteNumber(obj.shift.dx) && isFiniteNumber(obj.shift.dy) && isFiniteNumber(obj.shift.confidence), "tool-result-schema", "diff.shift fields must be numbers");
  }
  assert(typeof obj.summary === "string", "tool-result-schema", "diff.summary must be a string");
}

function validateLintPayload(obj: unknown): void {
  assert(isObj(obj), "tool-result-schema", "lint payload is not an object");
  assert(typeof obj.passed === "boolean", "tool-result-schema", "lint.passed must be boolean");
  assert(isFiniteNumber(obj.width) && isFiniteNumber(obj.height), "tool-result-schema", "lint dimensions must be numbers");
  assert(Array.isArray(obj.findings), "tool-result-schema", "lint.findings must be an array");
  for (const f of obj.findings) {
    assert(isObj(f), "tool-result-schema", "lint finding must be an object");
    assert(typeof f.rule === "string" && typeof f.severity === "string" && typeof f.message === "string", "tool-result-schema", "lint finding fields must be strings");
    assert(f.rect === undefined || f.rect === null || isRect(f.rect), "tool-result-schema", "lint finding rect must be null or rect");
    assert(f.measured === undefined || f.measured === null || isFiniteNumber(f.measured), "tool-result-schema", "lint finding measured must be null or number");
  }
}

function validateSequencePayload(obj: unknown): void {
  assert(isObj(obj), "tool-result-schema", "sequence payload is not an object");
  assert(typeof obj.passed === "boolean", "tool-result-schema", "sequence.passed must be boolean");
  assert(isFiniteNumber(obj.frame_count) && isFiniteNumber(obj.width) && isFiniteNumber(obj.height), "tool-result-schema", "sequence dimensions must be numbers");
  assert(Array.isArray(obj.deltas), "tool-result-schema", "sequence.deltas must be an array");
  for (const d of obj.deltas) {
    assert(isObj(d), "tool-result-schema", "sequence delta must be an object");
    for (const key of ["from_frame", "to_frame", "changed_pct", "mean_delta_e", "max_delta_e", "mean_luminance"]) {
      assert(isFiniteNumber(d[key]), "tool-result-schema", `sequence delta.${key} must be a number`);
    }
    assert(d.dirty_rect === undefined || d.dirty_rect === null || isRect(d.dirty_rect), "tool-result-schema", "sequence delta.dirty_rect must be null or rect");
  }
  assert(Array.isArray(obj.findings), "tool-result-schema", "sequence.findings must be an array");
  for (const f of obj.findings) {
    assert(isObj(f) && typeof f.rule === "string" && typeof f.message === "string", "tool-result-schema", "sequence finding must have rule and message strings");
    assert(isFiniteNumber(f.frame_start) && isFiniteNumber(f.frame_end), "tool-result-schema", "sequence finding frame bounds must be numbers");
  }
}

function validateCropPayload(obj: unknown): void {
  assert(isObj(obj), "tool-result-schema", "crop payload is not an object");
  assert(typeof obj.out_path === "string", "tool-result-schema", "crop.out_path must be a string");
}

function validateToolCallResult(result: unknown, meta: ToolMeta | undefined): void {
  assert(isObj(result), "tool-result-schema", "tool result is not an object");
  assert(Array.isArray(result.content) && result.content.length > 0, "tool-result-schema", "tool result.content must be a non-empty array");
  assert(typeof result.isError === "boolean", "tool-result-schema", "tool result.isError must be boolean");
  const first = result.content[0];
  assert(isObj(first) && first.type === "text" && typeof first.text === "string", "tool-result-schema", "tool content[0] must be a text item");
  const text = first.text as string;
  assert(meta !== undefined, "tool-result-schema", "missing tool metadata");

  if (meta!.mode === "tool_error") {
    assert(result.isError === true, "tool-error-isError", `expected isError true for ${meta!.tool}, got ${result.isError}`);
    assert(text.length > 0, "tool-error-message", "tool error text must not be empty");
    return;
  }

  assert(result.isError === false, "tool-call-succeeds", `tool ${meta!.tool} returned isError true: ${text}`);
  let decoded: unknown = null;
  let decodedOk = false;
  try {
    decoded = JSON.parse(text);
    decodedOk = true;
  } catch {
    // reported below
  }
  assert(decodedOk, "tool-result-schema", `tool content text is not JSON: ${text.slice(0, 200)}`);
  switch (meta!.tool) {
    case "bloodshot_diff":
      validateDiffPayload(decoded);
      break;
    case "bloodshot_lint":
      validateLintPayload(decoded);
      break;
    case "bloodshot_sequence":
      validateSequencePayload(decoded);
      break;
    case "bloodshot_crop":
      validateCropPayload(decoded);
      break;
    default:
      assert(false, "tool-result-schema", `unexpected valid tool kind ${meta!.tool}`);
  }
  if (meta!.outFiles) {
    for (const f of meta!.outFiles) assert(existsSync(f), "tool-output-file-exists", `expected output file ${f}`);
  }
  if (meta!.expectedOutPath !== undefined) {
    assert(isObj(decoded) && decoded.out_path === meta!.expectedOutPath, "tool-result-schema", `crop out_path expected ${meta!.expectedOutPath}, got ${isObj(decoded) ? decoded.out_path : "?"}`);
  }
  if (meta!.expectPassed !== undefined) {
    assert(isObj(decoded) && decoded.passed === meta!.expectPassed, "tool-passed-flag", `expected passed=${meta!.expectPassed}, got ${isObj(decoded) ? decoded.passed : "?"}`);
  }
}

// ---------------------------------------------------------------------------
// Action generators.
// ---------------------------------------------------------------------------

function reqLine(id: IdVal, method: string, params?: unknown, includeParams = false): string {
  const o: Record<string, unknown> = { jsonrpc: "2.0", id, method };
  if (includeParams || params !== undefined) o.params = params;
  return JSON.stringify(o);
}

function noteLine(method: string, params?: unknown, includeParams = false): string {
  const o: Record<string, unknown> = { jsonrpc: "2.0", method };
  if (includeParams || params !== undefined) o.params = params;
  return JSON.stringify(o);
}

function buildChoices(w: { state: State }): Choice<Action>[] {
  const base = w.state.nextId;
  const out: Choice<Action>[] = [];
  const fix = (name: string) => join(FIX_DIR, name);

  const addSilence = (s: {
    tag: string;
    line: string;
    methodClass: MethodClass;
    silenceName: string;
    weight?: number;
    notificationOutPath?: string;
  }) => {
    const sentinelId = base;
    out.push(
      choice<Action>(
        {
          tag: s.tag,
          line: s.line,
          expect: { kind: "none", silenceName: s.silenceName },
          sentinelId,
          nextIdAfter: base + 1,
          pendingIds: [],
          methodClass: s.methodClass,
          notificationOutPath: s.notificationOutPath,
        },
        s.weight ?? 1,
      ),
    );
  };

  const addSingle = (s: {
    tag: string;
    methodClass: MethodClass;
    id: IdVal;
    line: string;
    outcome: "result" | "error" | "either";
    expectedErrorCode?: number;
    tool?: ToolMeta;
    requestedVersion?: string | null;
    supportedVersion?: boolean;
    weight?: number;
    pendingId?: boolean;
  }) => {
    const sentinelId = base + 1;
    out.push(
      choice<Action>(
        {
          tag: s.tag,
          line: s.line,
          expect: {
            kind: "single",
            id: s.id,
            outcome: s.outcome,
            expectedErrorCode: s.expectedErrorCode,
            tool: s.tool,
          },
          sentinelId,
          nextIdAfter: sentinelId + 1,
          pendingIds: (s.pendingId ?? s.id !== null) ? [s.id] : [],
          methodClass: s.methodClass,
          requestedVersion: s.requestedVersion,
          supportedVersion: s.supportedVersion,
        },
        s.weight ?? 1,
      ),
    );
  };

  const addBatch = (
    tag: string,
    items: Array<
      | { kind: "request"; method: string; params?: unknown; id?: IdVal }
      | { kind: "notification"; method: string; params?: unknown }
      | { kind: "invalid"; raw: string }
    >,
    weight = 1,
  ) => {
    let next = base;
    const parts: string[] = [];
    const ids: IdVal[] = [];
    const pending: IdVal[] = [];
    for (const it of items) {
      if (it.kind === "invalid") {
        parts.push(it.raw);
        ids.push(null);
      } else if (it.kind === "notification") {
        parts.push(noteLine(it.method, it.params));
      } else {
        let id: IdVal;
        if (it.id !== undefined) id = it.id;
        else {
          id = next;
          next += 1;
        }
        parts.push(reqLine(id, it.method, it.params));
        ids.push(id);
        if (id !== null) pending.push(id);
      }
    }
    const sentinelId = next;
    out.push(
      choice<Action>(
        {
          tag,
          line: `[${parts.join(",")}]`,
          expect: { kind: "batch", ids },
          sentinelId,
          nextIdAfter: sentinelId + 1,
          pendingIds: pending,
          methodClass: "other",
        },
        weight,
      ),
    );
  };

  const addTool = (s: {
    tag: string;
    toolName: string;
    argumentsJson?: unknown;
    includeArguments?: boolean;
    argumentsRaw?: string;
    toolMeta?: ToolMeta;
    outcome?: "result" | "error";
    expectedErrorCode?: number;
    weight?: number;
    id?: IdVal;
  }) => {
    const id: IdVal = s.id ?? base;
    let line: string;
    if (s.argumentsRaw !== undefined) {
      line = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"tools/call","params":{"name":${JSON.stringify(s.toolName)},"arguments":${s.argumentsRaw}}}`;
    } else {
      const params: Record<string, unknown> = { name: s.toolName };
      if (s.includeArguments !== false) params.arguments = s.argumentsJson;
      line = reqLine(id, "tools/call", params);
    }
    addSingle({
      tag: s.tag,
      methodClass: "tools_call",
      id,
      line,
      outcome: s.outcome ?? "result",
      expectedErrorCode: s.expectedErrorCode,
      tool: s.toolMeta,
      weight: s.weight ?? 1,
    });
  };

  // --- initialize: supported, unsupported, missing, wrong-typed params, duplicates ---
  const initParams = (version: string) => ({
    protocolVersion: version,
    capabilities: {},
    clientInfo: { name: "tear", version: "1.0" },
  });
  for (const v of ["2025-11-25", "2025-06-18", "2024-11-05", "2025-03-26", "1999-01-01", ""]) {
    addSingle({
      tag: `init:${v || "empty"}`,
      methodClass: "initialize",
      id: base,
      line: reqLine(base, "initialize", initParams(v)),
      outcome: "either",
      requestedVersion: v,
      supportedVersion: (SUPPORTED_VERSIONS as readonly string[]).includes(v),
      weight: 2,
    });
  }
  addSingle({
    tag: "init:missing-protocolVersion",
    methodClass: "initialize",
    id: base,
    line: reqLine(base, "initialize", { capabilities: {} }),
    outcome: "either",
    requestedVersion: null,
    supportedVersion: false,
  });
  addSingle({
    tag: "init:no-params",
    methodClass: "initialize",
    id: base,
    line: reqLine(base, "initialize"),
    outcome: "either",
    requestedVersion: null,
    supportedVersion: false,
  });
  addSingle({
    tag: "init:array-params",
    methodClass: "initialize",
    id: base,
    line: reqLine(base, "initialize", []),
    outcome: "either",
    requestedVersion: null,
    supportedVersion: false,
  });
  addSingle({
    tag: "init:number-protocolVersion",
    methodClass: "initialize",
    id: base,
    line: reqLine(base, "initialize", { protocolVersion: 123 }),
    outcome: "either",
    requestedVersion: null,
    supportedVersion: false,
  });
  addSingle({
    tag: "init:null-protocolVersion",
    methodClass: "initialize",
    id: base,
    line: reqLine(base, "initialize", { protocolVersion: null }),
    outcome: "either",
    requestedVersion: null,
    supportedVersion: false,
  });
  addSingle({
    tag: "init:escaped-protocolVersion",
    methodClass: "initialize",
    id: base,
    line: `{"jsonrpc":"2.0","id":${base},"method":"initialize","params":{"protocolVersion":"2025-11-2\\u0035"}}`,
    outcome: "either",
    requestedVersion: "2025-11-25",
    supportedVersion: true,
  });

  // --- notifications and empty lines (must be silent) ---
  addSilence({
    tag: "notify:initialized",
    methodClass: "notification",
    line: noteLine("notifications/initialized"),
    silenceName: "notification-silent",
    weight: 2,
  });
  addSilence({
    tag: "notify:initialized-params",
    methodClass: "notification",
    line: noteLine("notifications/initialized", {}),
    silenceName: "notification-silent",
  });
  addSilence({
    tag: "notify:unknown",
    methodClass: "notification",
    line: noteLine("notifications/cancelled", { requestId: 1 }),
    silenceName: "notification-silent",
  });
  addSilence({
    tag: "notify:tools-call",
    methodClass: "notification",
    line: noteLine("tools/call", {
      name: "bloodshot_crop",
      arguments: {
        image_path: fix("expected.ppm"),
        rect: "0,0,1,1",
        out_path: fix(`out/notif_${base}.png`),
      },
    }),
    silenceName: "notification-silent",
    notificationOutPath: fix(`out/notif_${base}.png`),
  });
  addSilence({
    tag: "notify:initialize",
    methodClass: "notification",
    line: noteLine("initialize", initParams("2025-11-25")),
    silenceName: "notification-silent",
  });
  addSilence({ tag: "empty:blank", methodClass: "other", line: "", silenceName: "empty-line-silent" });
  addSilence({ tag: "empty:spaces", methodClass: "other", line: "   \t ", silenceName: "empty-line-silent" });
  addSilence({ tag: "empty:cr", methodClass: "other", line: "\r", silenceName: "empty-line-silent" });

  // --- ping (valid ids, params shapes, escapes) ---
  addSingle({ tag: "ping:int", methodClass: "ping", id: base, line: reqLine(base, "ping"), outcome: "result", weight: 2 });
  addSingle({ tag: "ping:string", methodClass: "ping", id: `s${base}`, line: reqLine(`s${base}`, "ping"), outcome: "result" });
  addSingle({ tag: "ping:null-id", methodClass: "ping", id: null, line: reqLine(null, "ping"), outcome: "result" });
  addSingle({ tag: "ping:params-object", methodClass: "ping", id: base, line: reqLine(base, "ping", {}), outcome: "result" });
  addSingle({ tag: "ping:params-array", methodClass: "ping", id: base, line: reqLine(base, "ping", []), outcome: "result" });
  addSingle({
    tag: "ping:extra-field",
    methodClass: "ping",
    id: base,
    line: JSON.stringify({ jsonrpc: "2.0", id: base, method: "ping", _meta: { trace: "x" } }),
    outcome: "result",
  });
  addSingle({
    tag: "ping:escaped-method",
    methodClass: "ping",
    id: base,
    line: `{"jsonrpc":"2.0","id":${base},"method":"p\\u0069ng"}`,
    outcome: "result",
  });
  addSingle({
    tag: "ping:escaped-string-id",
    methodClass: "ping",
    id: 'a"b\\c\nd',
    line: JSON.stringify({ jsonrpc: "2.0", id: 'a"b\\c\nd', method: "ping" }),
    outcome: "result",
  });
  addSingle({
    tag: "ping:unicode-string-id",
    methodClass: "ping",
    id: "😀é",
    line: JSON.stringify({ jsonrpc: "2.0", id: "😀é", method: "ping" }),
    outcome: "result",
  });

  // --- invalid JSON-RPC envelopes ---
  addSingle({
    tag: "ping:params-null",
    methodClass: "other",
    id: base,
    line: reqLine(base, "ping", null),
    outcome: "error",
    expectedErrorCode: -32600,
  });
  addSingle({
    tag: "ping:params-string",
    methodClass: "other",
    id: base,
    line: reqLine(base, "ping", "x"),
    outcome: "error",
    expectedErrorCode: -32600,
  });
  addSingle({
    tag: "ping:bool-id",
    methodClass: "other",
    id: null,
    line: `{"jsonrpc":"2.0","id":true,"method":"ping"}`,
    outcome: "error",
    pendingId: false,
  });
  addSingle({
    tag: "ping:fractional-id",
    methodClass: "other",
    id: null,
    line: `{"jsonrpc":"2.0","id":1.5,"method":"ping"}`,
    outcome: "error",
    pendingId: false,
  });
  addSingle({
    tag: "ping:array-id",
    methodClass: "other",
    id: null,
    line: `{"jsonrpc":"2.0","id":[1],"method":"ping"}`,
    outcome: "error",
    pendingId: false,
  });
  addSingle({
    tag: "ping:duplicate-jsonrpc",
    methodClass: "other",
    id: base,
    line: `{"jsonrpc":"2.0","id":${base},"method":"ping","jsonrpc":"2.0"}`,
    outcome: "error",
    expectedErrorCode: -32600,
  });
  addSingle({
    tag: "ping:duplicate-id",
    methodClass: "other",
    id: null,
    line: `{"jsonrpc":"2.0","id":${base},"method":"ping","id":${base + 1}}`,
    outcome: "error",
    pendingId: false,
  });
  addSingle({
    tag: "ping:missing-jsonrpc",
    methodClass: "other",
    id: base,
    line: `{"id":${base},"method":"ping"}`,
    outcome: "error",
    expectedErrorCode: -32600,
  });

  // --- unknown methods ---
  addSingle({
    tag: "unknown:int-id",
    methodClass: "other",
    id: base,
    line: reqLine(base, "bogus"),
    outcome: "error",
    expectedErrorCode: -32601,
  });
  addSingle({
    tag: "unknown:string-id",
    methodClass: "other",
    id: `s${base}`,
    line: reqLine(`s${base}`, ""),
    outcome: "error",
    expectedErrorCode: -32601,
  });
  addSingle({
    tag: "unknown:escaped-id",
    methodClass: "other",
    id: 'q"uote',
    line: JSON.stringify({ jsonrpc: "2.0", id: 'q"uote', method: "not/a/method" }),
    outcome: "error",
    expectedErrorCode: -32601,
  });

  // --- malformed JSON and invalid top-level values ---
  addSingle({
    tag: "malformed:not-json",
    methodClass: "other",
    id: null,
    line: "{not json",
    outcome: "error",
    expectedErrorCode: -32700,
    pendingId: false,
  });
  addSingle({
    tag: "malformed:truncated",
    methodClass: "other",
    id: null,
    line: `{"jsonrpc":"2.0","id":${base},"method":"ping"`,
    outcome: "error",
    expectedErrorCode: -32700,
    pendingId: false,
  });
  addSingle({
    tag: "malformed:trailing",
    methodClass: "other",
    id: null,
    line: `{"jsonrpc":"2.0","id":${base},"method":"ping"} trailing`,
    outcome: "error",
    expectedErrorCode: -32700,
    pendingId: false,
  });
  addSingle({
    tag: "malformed:primitive-number",
    methodClass: "other",
    id: null,
    line: "123",
    outcome: "error",
    expectedErrorCode: -32600,
    pendingId: false,
  });
  addSingle({
    tag: "malformed:primitive-null",
    methodClass: "other",
    id: null,
    line: "null",
    outcome: "error",
    expectedErrorCode: -32600,
    pendingId: false,
  });
  addSingle({
    tag: "malformed:empty-batch",
    methodClass: "other",
    id: null,
    line: "[]",
    outcome: "error",
    expectedErrorCode: -32600,
    pendingId: false,
  });
  addSingle({
    tag: "malformed:invalid-utf8-ish-string",
    methodClass: "other",
    id: null,
    line: `{"jsonrpc":"2.0","id":${base},"method":"ping","params":{"x":"\\ud800"}}`,
    outcome: "error",
    expectedErrorCode: -32700,
    pendingId: false,
  });

  // --- batches ---
  addBatch(
    "batch:notifications-only",
    [
      { kind: "notification", method: "notifications/initialized" },
      { kind: "notification", method: "notifications/cancelled", params: { requestId: 1 } },
    ],
    2,
  );
  addBatch("batch:mixed", [
    { kind: "request", method: "ping" },
    { kind: "notification", method: "notifications/initialized" },
    { kind: "request", method: "tools/list" },
    { kind: "invalid", raw: "1" },
    { kind: "request", method: "bogus" },
    { kind: "request", method: "ping", id: null },
  ]);
  addBatch("batch:invalid-elements-only", [
    { kind: "invalid", raw: "1" },
    { kind: "invalid", raw: "null" },
    { kind: "invalid", raw: '"x"' },
    { kind: "invalid", raw: "[]" },
  ]);
  addBatch("batch:requests-only", [
    { kind: "request", method: "ping" },
    { kind: "request", method: "ping", id: `s${base}` },
    { kind: "request", method: "ping", id: null },
    { kind: "request", method: "nope" },
  ]);
  addBatch("batch:nested", [{ kind: "invalid", raw: `[{"jsonrpc":"2.0","id":${base},"method":"ping"}]` }]);

  // --- tools/list (valid after init; lifecycle requires rejection before init) ---
  addSingle({
    tag: "tools/list:no-params",
    methodClass: "tools_list",
    id: base,
    line: reqLine(base, "tools/list"),
    outcome: "either",
    weight: 3,
  });
  addSingle({
    tag: "tools/list:params-object",
    methodClass: "tools_list",
    id: `s${base}`,
    line: reqLine(`s${base}`, "tools/list", {}),
    outcome: "either",
    weight: 2,
  });

  // --- tools/call valid cases ---
  addTool({
    tag: "tool:diff:ppm",
    toolName: "bloodshot_diff",
    argumentsJson: {
      expected_path: fix("expected.ppm"),
      actual_path: fix("actual.ppm"),
      out_diff_path: fix("out/diff.png"),
      out_side_by_side_path: fix("out/side.png"),
      out_crops_dir: fix("out/crops"),
    },
    toolMeta: {
      tool: "bloodshot_diff",
      mode: "valid",
      expectPassed: false,
      outFiles: [fix("out/diff.png"), fix("out/side.png")],
    },
    weight: 3,
  });
  addTool({
    tag: "tool:diff:same",
    toolName: "bloodshot_diff",
    argumentsJson: { expected_path: fix("expected.ppm"), actual_path: fix("same.ppm") },
    toolMeta: { tool: "bloodshot_diff", mode: "valid", expectPassed: true },
    weight: 2,
  });
  addTool({
    tag: "tool:diff:png",
    toolName: "bloodshot_diff",
    argumentsJson: {
      expected_path: fix("expected.png"),
      actual_path: fix("actual.png"),
      out_diff_path: fix("out/diff.png"),
    },
    toolMeta: { tool: "bloodshot_diff", mode: "valid", expectPassed: false, outFiles: [fix("out/diff.png")] },
    weight: 2,
  });
  addTool({
    tag: "tool:diff:masked",
    toolName: "bloodshot_diff",
    argumentsJson: {
      expected_path: fix("expected.ppm"),
      actual_path: fix("actual.ppm"),
      masks: ["1,1,2,2:block"],
    },
    toolMeta: { tool: "bloodshot_diff", mode: "valid", expectPassed: true },
  });
  addTool({
    tag: "tool:diff:options",
    toolName: "bloodshot_diff",
    argumentsJson: {
      expected_path: fix("expected.ppm"),
      actual_path: fix("actual.ppm"),
      max_delta_e: 0,
      max_mismatch_pct: 100,
      max_shift: 4294967295,
      masks: ["0,0,1,1:corner"],
    },
    toolMeta: { tool: "bloodshot_diff", mode: "valid", expectPassed: true },
  });
  addTool({
    tag: "tool:diff:extra-field",
    toolName: "bloodshot_diff",
    argumentsJson: {
      expected_path: fix("expected.ppm"),
      actual_path: fix("actual.ppm"),
      unknown_field: { nested: true },
    },
    toolMeta: { tool: "bloodshot_diff", mode: "valid", expectPassed: false },
  });
  addTool({
    tag: "tool:lint:blank",
    toolName: "bloodshot_lint",
    argumentsJson: { image_path: fix("blank.ppm") },
    toolMeta: { tool: "bloodshot_lint", mode: "valid", expectPassed: false },
    weight: 3,
  });
  addTool({
    tag: "tool:lint:options",
    toolName: "bloodshot_lint",
    argumentsJson: {
      image_path: fix("expected.ppm"),
      expect_theme: "light",
      expect_bg: "#ffffff",
      min_contrast: 4.5,
      out_annotated_path: fix("out/lint.png"),
    },
    toolMeta: { tool: "bloodshot_lint", mode: "valid", outFiles: [fix("out/lint.png")] },
    weight: 2,
  });
  addTool({
    tag: "tool:sequence:moving",
    toolName: "bloodshot_sequence",
    argumentsJson: {
      paths: [fix("frame0.ppm"), fix("frame1.ppm"), fix("frame2.ppm")],
      expect_change: true,
      flash_threshold: 0.2,
      stutter_frames: 2,
    },
    toolMeta: { tool: "bloodshot_sequence", mode: "valid", expectPassed: true },
    weight: 3,
  });
  addTool({
    tag: "tool:sequence:still",
    toolName: "bloodshot_sequence",
    argumentsJson: {
      paths: [fix("expected.ppm"), fix("same.ppm")],
      expect_change: true,
    },
    toolMeta: { tool: "bloodshot_sequence", mode: "valid", expectPassed: false },
  });
  addTool({
    tag: "tool:crop:valid",
    toolName: "bloodshot_crop",
    argumentsJson: {
      image_path: fix("expected.ppm"),
      rect: "1,1,2,2",
      out_path: fix("out/crop.png"),
      pad: 1,
    },
    toolMeta: {
      tool: "bloodshot_crop",
      mode: "valid",
      outFiles: [fix("out/crop.png")],
      expectedOutPath: fix("out/crop.png"),
    },
    weight: 3,
  });
  addTool({
    tag: "tool:crop:edge",
    toolName: "bloodshot_crop",
    argumentsJson: {
      image_path: fix("expected.ppm"),
      rect: "0,0,4,4",
      out_path: fix("out/crop_edge.png"),
      pad: 0,
    },
    toolMeta: {
      tool: "bloodshot_crop",
      mode: "valid",
      outFiles: [fix("out/crop_edge.png")],
      expectedOutPath: fix("out/crop_edge.png"),
    },
  });

  // --- tools/call tool errors (isError: true) ---
  const toolErr = (tool: ToolKind) => ({ tool, mode: "tool_error" as const });
  addTool({ tag: "tool:diff:missing-args", toolName: "bloodshot_diff", argumentsJson: {}, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:missing-actual", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("expected.ppm") }, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:bad-number", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("expected.ppm"), actual_path: fix("actual.ppm"), max_delta_e: "nope" }, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:negative-delta", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("expected.ppm"), actual_path: fix("actual.ppm"), max_delta_e: -0.5 }, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:bad-pct", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("expected.ppm"), actual_path: fix("actual.ppm"), max_mismatch_pct: 101 }, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:bad-mask", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("expected.ppm"), actual_path: fix("actual.ppm"), masks: ["1,2"] }, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:masks-not-array", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("expected.ppm"), actual_path: fix("actual.ppm"), masks: "bad" }, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:negative-shift", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("expected.ppm"), actual_path: fix("actual.ppm"), max_shift: -1 }, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:shift-overflow", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("expected.ppm"), actual_path: fix("actual.ppm"), max_shift: 4294967296 }, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:missing-file", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("missing.png"), actual_path: fix("expected.ppm") }, toolMeta: toolErr("bloodshot_diff") });
  addTool({ tag: "tool:diff:corrupt-file", toolName: "bloodshot_diff", argumentsJson: { expected_path: fix("corrupt.png"), actual_path: fix("expected.ppm") }, toolMeta: toolErr("bloodshot_diff") });

  addTool({ tag: "tool:lint:missing-args", toolName: "bloodshot_lint", argumentsJson: {}, toolMeta: toolErr("bloodshot_lint") });
  addTool({ tag: "tool:lint:missing-file", toolName: "bloodshot_lint", argumentsJson: { image_path: fix("missing.png") }, toolMeta: toolErr("bloodshot_lint") });
  addTool({ tag: "tool:lint:bad-theme", toolName: "bloodshot_lint", argumentsJson: { image_path: fix("expected.ppm"), expect_theme: "neon" }, toolMeta: toolErr("bloodshot_lint") });
  addTool({ tag: "tool:lint:bad-bg", toolName: "bloodshot_lint", argumentsJson: { image_path: fix("expected.ppm"), expect_bg: "#ggg" }, toolMeta: toolErr("bloodshot_lint") });
  addTool({ tag: "tool:lint:zero-contrast", toolName: "bloodshot_lint", argumentsJson: { image_path: fix("expected.ppm"), min_contrast: 0 }, toolMeta: toolErr("bloodshot_lint") });
  addTool({ tag: "tool:lint:negative-contrast", toolName: "bloodshot_lint", argumentsJson: { image_path: fix("expected.ppm"), min_contrast: -1 }, toolMeta: toolErr("bloodshot_lint") });
  addTool({ tag: "tool:lint:wrong-type-path", toolName: "bloodshot_lint", argumentsJson: { image_path: 123 }, toolMeta: toolErr("bloodshot_lint") });
  addTool({ tag: "tool:lint:null-arguments", toolName: "bloodshot_lint", argumentsRaw: "null", toolMeta: toolErr("bloodshot_lint") });
  addTool({ tag: "tool:lint:missing-arguments", toolName: "bloodshot_lint", includeArguments: false, toolMeta: toolErr("bloodshot_lint") });

  addTool({ tag: "tool:sequence:missing-args", toolName: "bloodshot_sequence", argumentsJson: {}, toolMeta: toolErr("bloodshot_sequence") });
  addTool({ tag: "tool:sequence:empty-paths", toolName: "bloodshot_sequence", argumentsJson: { paths: [] }, toolMeta: toolErr("bloodshot_sequence") });
  addTool({ tag: "tool:sequence:paths-not-array", toolName: "bloodshot_sequence", argumentsJson: { paths: "bad" }, toolMeta: toolErr("bloodshot_sequence") });
  addTool({ tag: "tool:sequence:single-frame", toolName: "bloodshot_sequence", argumentsJson: { paths: [fix("expected.ppm")] }, toolMeta: toolErr("bloodshot_sequence") });
  addTool({ tag: "tool:sequence:zero-flash", toolName: "bloodshot_sequence", argumentsJson: { paths: [fix("frame0.ppm"), fix("frame1.ppm")], flash_threshold: 0 }, toolMeta: toolErr("bloodshot_sequence") });
  addTool({ tag: "tool:sequence:negative-stutter", toolName: "bloodshot_sequence", argumentsJson: { paths: [fix("frame0.ppm"), fix("frame1.ppm")], stutter_frames: -1 }, toolMeta: toolErr("bloodshot_sequence") });
  addTool({ tag: "tool:sequence:bad-bool", toolName: "bloodshot_sequence", argumentsJson: { paths: [fix("frame0.ppm"), fix("frame1.ppm")], expect_change: "yes" }, toolMeta: toolErr("bloodshot_sequence") });
  addTool({ tag: "tool:sequence:missing-file", toolName: "bloodshot_sequence", argumentsJson: { paths: [fix("missing.ppm"), fix("frame1.ppm")] }, toolMeta: toolErr("bloodshot_sequence") });

  addTool({ tag: "tool:crop:missing-args", toolName: "bloodshot_crop", argumentsJson: {}, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:crop:missing-rect", toolName: "bloodshot_crop", argumentsJson: { image_path: fix("expected.ppm"), out_path: fix("out/crop_bad.png") }, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:crop:bad-rect", toolName: "bloodshot_crop", argumentsJson: { image_path: fix("expected.ppm"), rect: "abc", out_path: fix("out/crop_bad.png") }, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:crop:negative-rect", toolName: "bloodshot_crop", argumentsJson: { image_path: fix("expected.ppm"), rect: "-1,0,1,1", out_path: fix("out/crop_bad.png") }, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:crop:zero-rect", toolName: "bloodshot_crop", argumentsJson: { image_path: fix("expected.ppm"), rect: "0,0,0,1", out_path: fix("out/crop_bad.png") }, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:crop:short-rect", toolName: "bloodshot_crop", argumentsJson: { image_path: fix("expected.ppm"), rect: "1,2,3", out_path: fix("out/crop_bad.png") }, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:crop:negative-pad", toolName: "bloodshot_crop", argumentsJson: { image_path: fix("expected.ppm"), rect: "0,0,1,1", out_path: fix("out/crop_bad.png"), pad: -1 }, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:crop:overflow-pad", toolName: "bloodshot_crop", argumentsJson: { image_path: fix("expected.ppm"), rect: "0,0,1,1", out_path: fix("out/crop_bad.png"), pad: 4294967296 }, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:crop:outside-image", toolName: "bloodshot_crop", argumentsJson: { image_path: fix("expected.ppm"), rect: "100,100,2,2", out_path: fix("out/crop_bad.png") }, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:crop:missing-file", toolName: "bloodshot_crop", argumentsJson: { image_path: fix("missing.ppm"), rect: "0,0,1,1", out_path: fix("out/crop_bad.png") }, toolMeta: toolErr("bloodshot_crop") });
  addTool({ tag: "tool:unknown", toolName: "bloodshot_nope", argumentsJson: {}, toolMeta: toolErr("unknown") });

  // --- tools/call protocol errors (JSON-RPC -32602) ---
  addSingle({
    tag: "tools/call:no-params",
    methodClass: "tools_call",
    id: base,
    line: `{"jsonrpc":"2.0","id":${base},"method":"tools/call"}`,
    outcome: "error",
    expectedErrorCode: -32602,
  });
  addSingle({
    tag: "tools/call:empty-params",
    methodClass: "tools_call",
    id: base,
    line: reqLine(base, "tools/call", {}),
    outcome: "error",
    expectedErrorCode: -32602,
  });
  addSingle({
    tag: "tools/call:array-params",
    methodClass: "tools_call",
    id: base,
    line: reqLine(base, "tools/call", []),
    outcome: "error",
    expectedErrorCode: -32602,
  });
  addSingle({
    tag: "tools/call:non-string-name",
    methodClass: "tools_call",
    id: base,
    line: reqLine(base, "tools/call", { name: 123, arguments: {} }),
    outcome: "error",
    expectedErrorCode: -32602,
  });
  addTool({
    tag: "tools/call:array-arguments",
    toolName: "bloodshot_lint",
    argumentsRaw: "[]",
    outcome: "error",
    expectedErrorCode: -32602,
  });
  addTool({
    tag: "tools/call:string-arguments",
    toolName: "bloodshot_lint",
    argumentsRaw: '"bad"',
    outcome: "error",
    expectedErrorCode: -32602,
  });

  return out;
}

// ---------------------------------------------------------------------------
// Test declaration.
// ---------------------------------------------------------------------------

export default test<Action, State, { mcp: typeof mcpHost }>({
  id: "bloodshot-mcp-stdio",
  description: "Live bloodshot mcp stdio server: framing, JSON-RPC ids, notifications, batches, tools, lifecycle.",
  maxSteps: 18,
  hosts: { mcp: mcpHost },
  state: () => ({ initialized: false, nextId: 1, pending: [] }),

  choices(w): Choice<Action>[] {
    return buildChoices(w);
  },

  act(w, a) {
    w.state.nextId = a.nextIdAfter;
    w.state.pending.push(...a.pendingIds, a.sentinelId);
    w.hosts.mcp.send(a);
  },

  reply(w, sent, reply) {
    const a = sent.action;
    const r = reply as Reply;
    const wasInit = w.state.initialized;

    // Process-level and framing invariants.
    assert(r.alive, "process-alive", `server exited early with code ${r.exitCode} after ${a.tag}`);

    const parsedObserved: unknown[] = [];
    for (const line of r.observed) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        assert(false, "stdout-valid-json", `stdout line is not JSON: ${JSON.stringify(line.slice(0, 200))}`);
      }
      parsedObserved.push(parsed);
    }

    assert(r.completed, "sentinel-response-received", `${r.failure}; observed=${JSON.stringify(r.observed)}`);
    assert(r.sentinelParsed !== undefined, "sentinel-valid-json", `sentinel line not JSON: ${JSON.stringify(r.sentinelRaw)}`);
    const sentinel = r.sentinelParsed;
    assert(isEnvelope(sentinel), "sentinel-valid-jsonrpc", `bad sentinel envelope: ${JSON.stringify(sentinel)}`);
    assert(sameId(sentinel.id, a.sentinelId), "sentinel-id-matches", `sentinel id expected ${a.sentinelId}, got ${JSON.stringify(sentinel.id)}`);
    assert(hasOwn(sentinel, "result") && deepEqualJson(sentinel.result, {}), "ping-result-empty", `sentinel ping result expected {}, got ${JSON.stringify(sentinel.result ?? sentinel.error)}`);

    if (a.expect.kind === "none") {
      assert(
        parsedObserved.length === 0,
        a.expect.silenceName,
        `expected no response for ${a.tag}, got ${JSON.stringify(r.observed)}`,
      );
      if (a.notificationOutPath !== undefined) {
        assert(!existsSync(a.notificationOutPath), "notification-no-side-effect", `notification wrote ${a.notificationOutPath}`);
      }
    } else if (a.expect.kind === "batch") {
      const expectedIds = a.expect.ids;
      if (expectedIds.length === 0) {
        assert(parsedObserved.length === 0, "notification-batch-silent", `expected no response for ${a.tag}, got ${JSON.stringify(r.observed)}`);
      } else {
        assert(parsedObserved.length === 1, "batch-response-count", `expected one batch response line, got ${parsedObserved.length}: ${JSON.stringify(r.observed)}`);
        const arr = parsedObserved[0];
        assert(Array.isArray(arr), "batch-response-array", `batch response is not an array: ${JSON.stringify(arr)}`);
        assert(arr.length === expectedIds.length, "batch-response-length", `expected ${expectedIds.length} batch responses, got ${arr.length}`);
        for (let i = 0; i < expectedIds.length; i++) {
          const item = arr[i];
          assert(isEnvelope(item), "batch-response-envelope", `batch item ${i} is not a valid JSON-RPC response: ${JSON.stringify(item)}`);
          assert(
            sameId(item.id, expectedIds[i]!),
            "batch-response-id-matches",
            `batch item ${i} id expected ${JSON.stringify(expectedIds[i])}, got ${JSON.stringify(item.id)}`,
          );
        }
      }
    } else {
      // Single request response.
      const exp = a.expect;
      assert(parsedObserved.length === 1, "single-response-count", `expected one response for ${a.tag}, got ${parsedObserved.length}: ${JSON.stringify(r.observed)}`);
      const resp = parsedObserved[0];
      assert(isEnvelope(resp), "response-valid-jsonrpc", `invalid JSON-RPC response for ${a.tag}: ${JSON.stringify(resp)}`);
      assert(sameId(resp.id, exp.id), "response-id-matches", `id expected ${JSON.stringify(exp.id)}, got ${JSON.stringify(resp.id)} for ${a.tag}`);
      const hasResult = hasOwn(resp, "result");
      const hasError = hasOwn(resp, "error");

      if (a.methodClass === "initialize") {
        if (wasInit) {
          if (ENFORCE_LIFECYCLE) {
            assert(hasError && !hasResult, "initialize-once", `duplicate initialize returned a result: ${preview(resp.result)}`);
          }
          if (hasResult) validateInitializeResult(resp.result, a);
          else assert(hasError, "initialize-error-shape", "initialize response has neither result nor error");
        } else {
          assert(hasResult && !hasError, "initialize-succeeds", `first initialize failed: ${JSON.stringify(resp.error)}`);
          validateInitializeResult(resp.result, a);
          w.state.initialized = true;
        }
      } else if (a.methodClass === "tools_list") {
        if (!wasInit && ENFORCE_LIFECYCLE) {
          assert(hasError && !hasResult, "tools-list-requires-initialize", `tools/list before initialize returned a result: ${preview(resp.result)}`);
        } else if (wasInit) {
          assert(hasResult && !hasError, "tools-list-succeeds", `tools/list after initialize failed: ${JSON.stringify(resp.error)}`);
          validateToolsListResult(resp.result);
        } else if (hasResult) {
          validateToolsListResult(resp.result);
        } else {
          assert(hasError, "tools-list-response-shape", "tools/list response has neither result nor error");
        }
      } else if (a.methodClass === "tools_call") {
        if (!wasInit && ENFORCE_LIFECYCLE) {
          assert(hasError && !hasResult, "tools-call-requires-initialize", `tools/call before initialize returned a result: ${preview(resp.result)}`);
        }
        if (hasResult) {
          assert(exp.outcome !== "error", "response-is-error", `expected JSON-RPC error for ${a.tag}, got result`);
          if (wasInit || !ENFORCE_LIFECYCLE) validateToolCallResult(resp.result, exp.tool);
        } else {
          assert(hasError, "tools-call-response-shape", "tools/call response has neither result nor error");
          if (wasInit) {
            if (exp.outcome === "error") {
              assert(
                exp.expectedErrorCode === undefined || resp.error.code === exp.expectedErrorCode,
                "error-code-matches",
                `expected error code ${exp.expectedErrorCode}, got ${resp.error.code}`,
              );
            } else {
              assert(false, "tools-call-returns-result", `expected tool result for ${a.tag}, got error ${JSON.stringify(resp.error)}`);
            }
          }
        }
      } else {
        if (exp.outcome === "result") {
          assert(hasResult && !hasError, "response-is-result", `expected result for ${a.tag}, got error ${JSON.stringify(resp.error)}`);
        } else if (exp.outcome === "error") {
          assert(hasError && !hasResult, "response-is-error", `expected error for ${a.tag}, got result ${preview(resp.result)}`);
          assert(
            exp.expectedErrorCode === undefined || resp.error.code === exp.expectedErrorCode,
            "error-code-matches",
            `expected error code ${exp.expectedErrorCode}, got ${resp.error.code}`,
          );
        }
        if (a.methodClass === "ping" && hasResult) {
          assert(deepEqualJson(resp.result, {}), "ping-result-empty", `ping result expected {}, got ${preview(resp.result)}`);
        }
      }
    }

    // Clear the pending ids this action completed.
    const removeKeys = new Set<string>();
    for (const id of a.pendingIds) removeKeys.add(`${typeof id}:${String(id)}`);
    removeKeys.add(`number:${a.sentinelId}`);
    w.state.pending = w.state.pending.filter((id) => !removeKeys.has(`${typeof id}:${String(id)}`));
  },

  check(w) {
    const snap = w.snapshots.mcp;
    assert(snap.alive === true, "process-alive", `server exited early with code ${snap.exitCode}`);
    assert(snap.stderr === "", "stderr-clean", `server wrote stderr: ${snap.stderr}`);
    assert(snap.queuedLines === 0, "no-unsolicited-stdout", `server wrote ${snap.queuedLines} unsolicited stdout line(s)`);
    assert(snap.partialBytes === 0, "stdout-line-buffered-clean", `server left ${snap.partialBytes} trailing stdout byte(s)`);
    assert(w.state.pending.length === 0, "no-pending-ids", `pending ids left: ${JSON.stringify(w.state.pending)}`);
  },
});
