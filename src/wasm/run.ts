import type { Execution, ToolContext, Tools } from "wasmsandbox";
import { sandbox } from "./module.ts";
import { checkDecideInput, MAX_DECIDES_PER_RUN, MAX_QUESTIONS } from "../agent/decide.ts";
import { MAX_IMAGES_PER_RUN } from "../canvas-prelude.ts";
import type { SandboxBindings, SandboxLimits, SandboxResult } from "../sandbox.ts";
import { errorMessage } from "../errors.ts";

/** judge() or rank() without a judge model; for a command, the model of whoever ran it. */
export const NO_DECIDE = "判定モデル(または言語モデル)が設定されていないので judge・rank は使えません(`/settings` の「モデル」で選べます)";

/** The bindings with an image-taking function, for modules that draw with their own libraries. */
export interface WasmBindings extends SandboxBindings {
  /** Keeps an image the module made and returns its id ("img1", ...). */
  image?: (data: Buffer, name: string) => Promise<string>;
}

/** A module to run and the bytes it reads on stdin ahead of the run's input. */
export interface Program {
  module: WebAssembly.Module;
  prefix?: Uint8Array;
  /** The JS engine, which may also use the host functions its own preludes need (canvas, measure). */
  engine?: boolean;
}

// V8 compiles a module's functions the first time they are called, so a
// module's first run takes 5 to 70 ms more than the next ones (more for big
// modules such as Go's). Once per module, a run with a made-up input and a
// host that refuses every request does that before the first event. Whatever
// it writes is thrown away, and it can reach nothing: every request fails.
const WARM_TIME_MS = 2_000;
const warmed = new WeakSet<WebAssembly.Module>();
let warming: Promise<void> = Promise.resolve();

/** Runs the program once, in the background and one module at a time, so its first real run is not its slowest. */
export function warmUp(program: Program): Promise<void> {
  if (warmed.has(program.module)) return warming;
  warmed.add(program.module);
  const input = new TextEncoder().encode(JSON.stringify({ guild: "0", actor: { kind: "user", userId: "0" }, eventName: null, event: null, batch: [], params: null, state: null }));
  const stdin = program.prefix ? Buffer.concat([program.prefix, input]) : input;
  warming = warming.then(() => sandbox.run(program.module, { stdin, wallTimeMs: WARM_TIME_MS }).then(() => undefined, () => undefined));
  return warming;
}

/** What an uploaded module reads on stdin. */
export function wasmInput(bindings: SandboxBindings): string {
  return JSON.stringify({
    guild: bindings.guildId,
    actor: bindings.actor,
    eventName: bindings.eventName ?? null,
    event: bindings.event ?? null,
    batch: bindings.batch ?? null,
    params: bindings.params ?? null,
    state: bindings.state === undefined ? null : bindings.state,
  });
}

/**
 * Runs a rule's program once. The output is one JSON document on stdout,
 * { steps?, state?, reply?, response?, later? }, the same for JS and uploaded modules.
 */
export async function runModule(program: Program, bindings: WasmBindings, limits: SandboxLimits): Promise<SandboxResult> {
  const input = new TextEncoder().encode(wasmInput(bindings));
  const stdin = program.prefix ? Buffer.concat([program.prefix, input]) : input;
  let run: Execution;
  try {
    run = await sandbox.run(program.module, { stdin, tools: hostTools(bindings, limits, program.engine), wallTimeMs: limits.wallTimeMs });
  } catch (e) {
    return { ok: false, error: errorMessage(e), logs: [] };
  }
  const { logs } = run;
  // A failed run's last line on stderr is its error.
  if (run.exitCode !== 0) return { ok: false, error: logs.at(-1)?.slice(0, 500) ?? `終了コード ${run.exitCode} で終わりました`, logs: logs.slice(0, -1) };
  const text = run.stdout.toString("utf8").trim();
  if (!text) return { ok: true, value: null, logs };
  let out: unknown;
  try {
    out = JSON.parse(text);
  } catch {
    return { ok: false, error: `標準出力がJSONではありません: ${text.slice(0, 200)}`, logs };
  }
  if (out === null) return { ok: true, value: null, logs };
  if (typeof out !== "object" || Array.isArray(out)) return { ok: false, error: "標準出力は { \"steps\": [...] } の形のJSONにしてください", logs };
  const o = out as { steps?: unknown; state?: unknown; reply?: unknown; response?: unknown; later?: unknown };
  if (o.reply !== undefined && o.reply !== null) {
    if (!bindings.reply) return { ok: false, error: "reply はコマンドの実行のときだけ使えます", logs };
    bindings.reply(String(o.reply));
  }
  if (o.response !== undefined && o.response !== null) {
    if (!bindings.respond) return { ok: false, error: "respond は INTERACTION_CREATE の実行のときだけ使えます", logs };
    bindings.respond(o.response);
  }
  if (o.later !== undefined && o.later !== null) {
    if (!bindings.later) return { ok: false, error: "later はルールの実行のときだけ使えます", logs };
    if (!Array.isArray(o.later)) return { ok: false, error: "later は秒数か cron の式の配列 [600, \"0 9 * * *\", ...] にしてください", logs };
    try {
      for (const when of o.later as unknown[]) bindings.later(typeof when === "string" ? when : Number(when));
    } catch (e) {
      return { ok: false, error: errorMessage(e), logs };
    }
  }
  return {
    ok: true,
    value: o.steps === undefined ? null : { steps: o.steps },
    ...(bindings.state !== undefined && Object.hasOwn(o, "state") ? { state: { value: o.state ?? null } } : {}),
    logs,
  };
}

/**
 * A route may carry its query ("/channels/1/messages?limit=1"), as code often
 * writes it; it is moved into the query, where an explicit value wins.
 */
export function splitRoute(route: string, query: Record<string, unknown>): { route: string; query: Record<string, unknown> } {
  const at = route.indexOf("?");
  if (at < 0) return { route, query };
  return { route: route.slice(0, at), query: { ...Object.fromEntries(new URLSearchParams(route.slice(at + 1))), ...query } };
}

/**
 * Creates tools with fresh quota counters for one invocation.
 * The public ABI is get, judge, rank, renderMath, convertImage, image and
 * runWasm (docs/wasm.md); canvas and measure serve the JS engine's createCanvas.
 * A module run with runWasm reaches the same bindings and limits, all but runWasm.
 */
export function hostTools(bindings: WasmBindings, limits: SandboxLimits, engine = false): Tools {
  let gets = 0;
  let decides = 0;
  let images = 0;
  const image = (what: string) => {
    if (++images <= MAX_IMAGES_PER_RUN) return;
    throw new Error(what === "attachImage" ? `attachImage は1回の実行で${MAX_IMAGES_PER_RUN}回までです` : `画像を作れるのは1回の実行で${MAX_IMAGES_PER_RUN}枚までです(${what})`);
  };
  const decide = async (state: unknown, questions: unknown) => {
    if (!bindings.decide) throw new Error(NO_DECIDE);
    if (++decides > MAX_DECIDES_PER_RUN) throw new Error(`judge・rank は1回の実行で${MAX_DECIDES_PER_RUN}回までです`);
    const input = checkDecideInput(state, questions);
    return bindings.decide(input.state, input.questions);
  };
  const name = (v: unknown) => (v === undefined || v === null ? "" : String(v));
  const fns: Record<string, (r: Record<string, any>, context: ToolContext) => Promise<unknown>> = {
    async get(r) {
      if (++gets > limits.maxGets) throw new Error(`discord.get は1回の実行で${limits.maxGets}回までです`);
      if (typeof r.route !== "string") throw new Error("get には route(文字列)が必要です");
      const { route, query } = splitRoute(r.route, (r.query ?? {}) as Record<string, unknown>);
      return (await bindings.get(route, query)) ?? null;
    },
    async judge(r) {
      return decide(r.state ?? {}, r.questions ?? {});
    },
    async rank(r) {
      const items = r.items;
      if (!Array.isArray(items) || items.length === 0) return [];
      if (items.length > MAX_QUESTIONS) throw new Error(`rank は1回に${MAX_QUESTIONS}件までです`);
      const scale = Array.isArray(r.levels) ? r.levels : ["まったく当てはまらない", "あまり当てはまらない", "どちらとも言えない", "よく当てはまる", "とてもよく当てはまる"];
      const questions = Object.fromEntries(items.map((_, i) => [`item${i}`, { type: "score", instructions: `${String(r.instructions)}(対象は state.items[${i}])`, criteria: scale }]));
      const answers = (await decide({ items }, questions)) as Record<string, { score: number }>;
      return items.map((item, i) => ({ item, score: answers[`item${i}`]!.score })).sort((a, b) => b.score - a.score);
    },
  };
  // The native canvas library loads on the first drawing, not with the sandbox.
  const engineFns: typeof fns = {
    async canvas(r) {
      if (!bindings.attach) throw new Error("createCanvas・attachImage はここでは使えません");
      image("attachImage");
      const { renderCanvas } = await import("../canvas.ts");
      return bindings.attach(renderCanvas(r.width, r.height, r.ops), name(r.name));
    },
    async measure(r) {
      if (!bindings.attach) throw new Error("measureText はここでは使えません");
      const { measureText } = await import("../canvas.ts");
      return measureText(String(r.font ?? ""), String(r.text ?? ""));
    },
  };
  const publicFns: typeof fns = {
    async renderMath(r) {
      if (!bindings.media) throw new Error("renderMath はここでは使えません");
      image("renderMath");
      return bindings.media.math(String(r.tex ?? ""), r.options ?? {}, name(r.name));
    },
    async convertImage(r) {
      if (!bindings.media) throw new Error("convertImage はここでは使えません");
      image("convertImage");
      return bindings.media.convert(r.source ?? null, r.options ?? {}, name(r.name));
    },
    async image(r) {
      if (!bindings.image) throw new Error("image はここでは使えません");
      if (typeof r.data !== "string") throw new Error("image には data(画像のBase64)が必要です");
      image("image");
      return bindings.image(Buffer.from(r.data, "base64"), name(r.name));
    },
  };
  // The module it runs reads what run_wasm's would and has the time left.
  const nestedFns = { ...fns, ...publicFns };
  publicFns.runWasm = async (r, context) => {
    if (!bindings.wasm) throw new Error("runWasm はここでは使えません");
    if (typeof r.module !== "string") throw new Error("runWasm には module(モジュール名か sha256)が必要です");
    if (r.stdin !== undefined && r.stdin !== null && typeof r.stdin !== "string") throw new Error("runWasm の stdin は文字列にしてください");
    const module = await bindings.wasm(r.module);
    const stdin = r.stdin ?? wasmInput({ ...bindings, eventName: null, event: r.input ?? null, batch: undefined, params: null, state: null });
    const run = await context.run(module, { stdin: new TextEncoder().encode(stdin), tools: nestedFns });
    return { exitCode: run.exitCode, stdout: run.stdout.toString("utf8"), logs: run.logs };
  };
  Object.assign(fns, publicFns);
  if (engine) Object.assign(fns, engineFns);
  return fns;
}
