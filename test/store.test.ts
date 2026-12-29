import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, seal } from "../src/crypto.ts";
import { Store } from "../src/db.ts";
import { findChatModel, isMustThinkError, judgeRef, lightestThinking, llm, selectableModels } from "../src/llm/models.ts";
import { ButtonStyle } from "discord-api-types/v10";
import { CUSTOM_ID, keyModal, parseCustomId, renderPanel, setupStatus, typedModelId, typedModelModal } from "../src/llm/panel.ts";
import { SETTINGS_HOME_ID } from "../src/rules/panel.ts";
import { TRIGGERS, triggerEvents } from "../src/rules/triggers.ts";
import type { Rule } from "../src/rules/types.ts";

const master = randomBytes(32);

test("sealed secrets open only with the same master key and owner", () => {
  const sealed = seal(master, "sk-secret", "u1:anthropic");
  assert.equal(open(master, sealed, "u1:anthropic"), "sk-secret");
  assert.throws(() => open(master, sealed, "u2:anthropic"));
  assert.throws(() => open(randomBytes(32), sealed, "u1:anthropic"));
});

test("keys are stored encrypted and summarized by last four characters", () => {
  const store = new Store(":memory:", master);
  store.settings.setApiKey("u1", "anthropic", "sk-ant-abcdefgh1234");
  const raw = store.db.prepare("SELECT ciphertext FROM api_keys").get() as { ciphertext: Buffer };
  assert.ok(!raw.ciphertext.toString("latin1").includes("sk-ant"));
  assert.equal(store.settings.getApiKey("u1", "anthropic"), "sk-ant-abcdefgh1234");
  assert.deepEqual(store.settings.listKeys("u1"), [{ provider: "anthropic", last4: "1234" }]);
  assert.equal(store.settings.deleteApiKey("u1", "anthropic"), true);
  assert.equal(store.settings.getApiKey("u1", "anthropic"), undefined);
});

test("setup needs a key and the language model; the judge model is optional", () => {
  const store = new Store(":memory:", master);
  assert.equal(setupStatus(store.settings, "u1").complete, false);
  store.settings.setApiKey("u1", "anthropic", "sk-ant-abcdefgh1234");
  assert.deepEqual(setupStatus(store.settings, "u1").missing, ["言語モデル"]);
  store.settings.setModel("u1", "response", { provider: "anthropic", model: "claude-sonnet-5-6" });
  assert.equal(setupStatus(store.settings, "u1").complete, true);
  assert.deepEqual(judgeRef(store.settings.getSettings("u1")), { provider: "anthropic", model: "claude-sonnet-5-6" }, "the language model judges");
  store.settings.setModel("u1", "judge", { provider: "anthropic", model: "claude-haiku-5-5" });
  assert.equal(setupStatus(store.settings, "u1").complete, true);
  assert.equal(judgeRef(store.settings.getSettings("u1"))!.model, "claude-haiku-5-5");
  store.settings.deleteApiKey("u1", "anthropic");
  assert.equal(setupStatus(store.settings, "u1").complete, false, "models without their provider's key do not count");
});

test("the model select menus stay within Discord's 25 options", () => {
  const store = new Store(":memory:", master);
  store.settings.setApiKey("u1", "anthropic", "sk-ant-abcdefgh1234");
  store.settings.setApiKey("u1", "typesafe", "ts-abcdefgh5678");
  const panel = JSON.stringify(renderPanel(store.settings, "u1", undefined, "models"));
  for (const match of panel.matchAll(/"options":\[(.*?)\]\}/g)) {
    assert.ok((match[1]!.match(/"value"/g) ?? []).length <= 25);
  }
  assert.match(panel, /llm:model:response/);
  assert.match(panel, /llm:model:judge/);
});

test("every selectable model is offered, with unique custom ids, within the component limit", () => {
  const store = new Store(":memory:", master);
  store.settings.setApiKey("u1", "anthropic", "sk-ant-abcdefgh1234");
  store.settings.setApiKey("u1", "typesafe", "ts-abcdefgh5678");
  store.settings.setApiKey("u1", "zai", "glm-abcdefgh9012");
  store.settings.setApiKey("u1", "openai", "sk-proj-abcdefgh7890");
  store.settings.setApiKey("u1", "openrouter", "sk-or-abcdefgh1357");
  // A warning line is the most the web section ever adds.
  store.settings.setModel("u1", "response", { provider: "zai", model: selectableModels("zai", "response")[0]!.id });
  store.settings.setWebTool("u1", "tavily");
  store.settings.setModel("u1", "code", { provider: "anthropic", model: selectableModels("anthropic", "code")[0]!.id });
  const models = renderPanel(store.settings, "u1", undefined, "models");
  const roles = renderPanel(store.settings, "u1", undefined, "roles");
  assert.match(JSON.stringify(renderPanel(store.settings, "u1", undefined, "lookup")), /Tavilyのキーがない/);
  const selects: { custom_id: string; options: { value: string }[] }[] = [];
  let components = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const c = node as { type?: number; custom_id?: string; options?: { value: string }[]; components?: unknown };
    if (typeof c.type === "number") components++;
    if (c.type === 3) selects.push(c as (typeof selects)[number]);
    if (c.type === 1 && Array.isArray(c.components)) assert.ok(c.components.length <= 5, "action row over five components");
    walk(c.components);
  };
  for (const panel of [models, roles]) {
    components = 0;
    const before = selects.length;
    walk(panel.components);
    assert.ok(components <= 40, `${components} components`);
    const ids = selects.slice(before).map((s) => s.custom_id);
    assert.equal(new Set(ids).size, ids.length);
  }
  // Discord rejects a select whose options repeat a value (gpt-6-luna is both a chat model and a classifier).
  for (const s of selects) assert.equal(new Set(s.options.map((o) => o.value)).size, s.options.length, s.custom_id);
  const offered = (role: string) =>
    new Set(selects.filter((s) => s.custom_id.startsWith(`llm:model:${role}:`)).flatMap((s) => s.options.map((o) => o.value)));
  const code = selects.filter((s) => s.custom_id.startsWith("llm:model:code:")).flatMap((s) => s.options.map((o) => o.value));
  assert.equal(code[0], "none");
  assert.equal(code.length, 1 + selectableModels("anthropic", "code").length + selectableModels("zai", "code").length + selectableModels("openai", "code").length + 1, "and the OpenRouter entry");
  assert.equal(code.at(-1), "typed");
  for (const role of ["response", "judge", "addressee"] as const) {
    for (const provider of ["anthropic", "typesafe", "zai", "openai"] as const) {
      for (const m of selectableModels(provider, role)) assert.ok(offered(role).has(`${provider}/${m.id}`), `${role} ${provider}/${m.id}`);
    }
  }
  assert.ok(offered("response").has("anthropic/claude-opus-5-5"));
  assert.ok(offered("judge").has("typesafe/jev-latest"), "Jev is offered for judgment");
  assert.ok(offered("judge").has("openai/gpt-6-luna"), "the Decisions API is offered for judgment");
  assert.ok(!offered("response").has("openai/gpt-4"), "old OpenAI models stay out of the menus");
  assert.ok(!offered("response").has("typesafe/jev-latest"), "a classifier cannot answer");
  assert.ok(offered("reaction").has("typesafe/jev-latest"), "Jev is offered for reactions");
  const reaction = selects.filter((s) => s.custom_id.startsWith("llm:model:reaction:")).flatMap((s) => s.options.map((o) => o.value));
  assert.equal(reaction[0], "none");
});

test("custom ids parse into panel actions and reject unknown models", () => {
  assert.deepEqual(parseCustomId("llm:key:anthropic"), { kind: "openKeyModal", provider: "anthropic" });
  assert.deepEqual(parseCustomId("llm:read:scope", ["always"]), { kind: "selectReadScope", scope: "always" });
  assert.equal(parseCustomId("llm:read:scope", ["everything"]), null);
  assert.deepEqual(parseCustomId("llm:model:judge:anthropic:0", ["anthropic/claude-haiku-5-5"]), {
    kind: "selectModel", role: "judge", provider: "anthropic", model: "claude-haiku-5-5",
  });
  assert.equal(parseCustomId("llm:model:judge", ["anthropic/not-a-model"]), null);
  assert.equal(parseCustomId("llm:model:judge:typesafe:0", ["typesafe/jev-latest"])?.kind, "selectModel");
  assert.equal(parseCustomId("llm:model:response:typesafe:0", ["typesafe/jev-latest"]), null);
  assert.equal(parseCustomId("llm:key:mistral"), null);
  // OpenRouter models are typed in: its option in each role's select opens a modal
  // (as the buttons and the select on older panels do).
  assert.deepEqual(parseCustomId("llm:model:code:all:0:abc", ["typed"]), { kind: "openTypedModelModal", role: "code" });
  assert.deepEqual(parseCustomId("llm:typed:code"), { kind: "openTypedModelModal", role: "code" });
  assert.deepEqual(parseCustomId("llm:typed:role", ["judge"]), { kind: "openTypedModelModal", role: "judge" });
  assert.equal(parseCustomId("llm:typed:role", ["boss"]), null);
  assert.deepEqual(parseCustomId("llm:typedmodal:response"), { kind: "submitTypedModel", role: "response" });
  assert.equal(parseCustomId("llm:model:judge:all:0", ["openrouter/~typesafe/jev-latest"])?.kind, "selectModel");
  assert.deepEqual(parseCustomId("llm:key:set", ["openai"]), { kind: "openKeyModal", provider: "openai" });
  assert.deepEqual(parseCustomId("llm:key:delete", ["tavily"]), { kind: "deleteKey", provider: "tavily" });
  assert.equal(parseCustomId("llm:key:delete", ["mistral"]), null);
  // OpenAI: chat models for answers, and the Decisions API (gpt-6-luna) for judgment.
  assert.equal(parseCustomId("llm:model:response:all:0", ["openai/gpt-6-sol"])?.kind, "selectModel");
  assert.equal(parseCustomId("llm:model:judge:all:0", ["openai/gpt-6-luna"])?.kind, "selectModel");
  assert.deepEqual(parseCustomId("llm:key:tavily"), { kind: "openKeyModal", provider: "tavily" });
  assert.deepEqual(parseCustomId("llm:web:tool", ["tavily"]), { kind: "selectWeb", tool: "tavily" });
  assert.equal(parseCustomId("llm:web:tool", ["bing"]), null);
  assert.equal(parseCustomId("llm:model:response:tavily:0", ["tavily/search"]), null);
  assert.equal(parseCustomId("plan:run:1"), null);
  // The code model is optional: one select across providers, led by "leave it to the response model".
  assert.deepEqual(parseCustomId("llm:model:code:all:0", ["none"]), { kind: "clearModel", role: "code" });
  assert.equal(parseCustomId("llm:model:code:all:0", ["typesafe/jev-latest"]), null);
  assert.equal(parseCustomId("llm:model:code:all:0", ["zai/glm-5.4"])?.kind, "selectModel");
  // The reaction model is optional too, and takes a classifier.
  assert.deepEqual(parseCustomId("llm:model:reaction:all:0", ["none"]), { kind: "clearModel", role: "reaction" });
  // The judge model may be left to the language model; the language model may not.
  assert.deepEqual(parseCustomId("llm:model:judge:all:0", ["none"]), { kind: "clearModel", role: "judge" });
  assert.equal(parseCustomId("llm:model:response:all:0", ["none"]), null);
  assert.deepEqual(parseCustomId("llm:page:models"), { kind: "page", page: "models" });
  assert.equal(parseCustomId("llm:page:secret"), null);
  assert.equal(parseCustomId("llm:model:reaction:all:0", ["typesafe/jev-latest"])?.kind, "selectModel");
});

test("the audit log keeps actions without secrets", () => {
  const store = new Store(":memory:", master);
  store.log.audit({ kind: "user", userId: "u1", via: "panel" }, "llm.key.set", { provider: "anthropic" });
  const row = store.db.prepare("SELECT action, detail_json FROM audit_log").get() as { action: string; detail_json: string };
  assert.equal(row.action, "llm.key.set");
  assert.equal(row.detail_json, '{"provider":"anthropic"}');
});

test("models that cannot turn thinking off get their lightest level", () => {
  const base = findChatModel("anthropic", "claude-haiku-5-5")!;
  const thinkingOnly = { ...base, reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", high: "high" } };
  assert.equal(lightestThinking(thinkingOnly), "low");
  assert.equal(lightestThinking({ ...base, reasoning: true, thinkingLevelMap: { off: "none", high: "high" } }), undefined);
  assert.equal(lightestThinking(base), undefined);
});

test("keys and settings of providers the bot dropped are ignored", () => {
  const store = new Store(":memory:", master);
  store.settings.setApiKey("u1", "anthropic", "sk-ant-abcdefgh1234");
  store.db.prepare("INSERT INTO api_keys (user_id, provider, ciphertext, wrapped_dek, last4, created_at) VALUES ('u1', 'opencode-go', x'00', x'00', 'abcd', 0)").run();
  store.db.prepare("INSERT INTO user_settings (user_id, default_provider, default_model) VALUES ('u1', 'opencode-go', 'glm-5.3')").run();
  assert.deepEqual(store.settings.listKeys("u1").map((k) => k.provider), ["anthropic"]);
  assert.equal(store.settings.getSettings("u1").response, null);
  assert.doesNotThrow(() => renderPanel(store.settings, "u1"));
});

test("a Tavily key alone does not complete setup, and the web tool defaults to the model's own", () => {
  const store = new Store(":memory:", master);
  store.settings.setApiKey("u1", "tavily", "tvly-abcdefgh3456");
  assert.ok(setupStatus(store.settings, "u1").missing.includes("APIキー"));
  assert.equal(store.settings.getSettings("u1").web, "auto");
  store.settings.setWebTool("u1", "tavily");
  assert.equal(store.settings.getSettings("u1").web, "tavily");
  assert.doesNotMatch(JSON.stringify(renderPanel(store.settings, "u1")), /llm:model:response:tavily/);
  // What is missing is said on the home page only.
  assert.match(JSON.stringify(renderPanel(store.settings, "u1")), /⚠️ まだ設定していないものがあります: APIキー、言語モデル/);
  assert.doesNotMatch(JSON.stringify(renderPanel(store.settings, "u1", undefined, "keys")), /まだ設定していない/);
});

test("OpenRouter models are typed in, and the one chosen is shown in its role's menu", () => {
  const store = new Store(":memory:", master);
  store.settings.setApiKey("u1", "anthropic", "sk-ant-abcdefgh1234");
  store.settings.setApiKey("u1", "openrouter", "sk-or-abcdefgh1357");
  const before = JSON.stringify(renderPanel(store.settings, "u1", undefined, "models"));
  const typedOption = (page: "models" | "roles", role: string) => {
    let found = false;
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== "object") return;
      const c = node as { custom_id?: string; options?: Array<{ value: string }>; components?: unknown };
      if (c.custom_id?.startsWith(`llm:model:${role}:`) && c.options?.some((o) => o.value === "typed")) found = true;
      walk(c.components);
    };
    walk(renderPanel(store.settings, "u1", undefined, page).components);
    return found;
  };
  for (const role of ["response", "judge"]) assert.ok(typedOption("models", role), role);
  for (const role of ["addressee", "code", "reaction"]) assert.ok(typedOption("roles", role), role);
  assert.doesNotMatch(before, /"openrouter\//, "hundreds of models stay out of the menus");
  store.settings.setModel("u1", "response", { provider: "openrouter", model: "anthropic/claude-sonnet-5" });
  const after = renderPanel(store.settings, "u1", undefined, "models");
  const values: Array<{ value: string; default?: boolean; label?: string }> = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const c = node as { custom_id?: string; options?: Array<{ value: string; default?: boolean; label?: string }>; components?: unknown };
    if (c.custom_id?.startsWith("llm:model:response:")) values.push(...(c.options ?? []));
    walk(c.components);
  };
  walk(after.components);
  assert.deepEqual(values.filter((o) => o.value.startsWith("openrouter/")), [{ value: "openrouter/anthropic/claude-sonnet-5", default: true, label: values.find((o) => o.value.startsWith("openrouter/"))!.label, description: "OpenRouter · anthropic/claude-sonnet-5" } as never]);
  assert.ok(setupStatus(store.settings, "u1").missing.every((m) => !m.startsWith("言語")));
  // OpenRouter's own routers keep their prefix; a pasted "openrouter/" before another id is dropped.
  assert.equal(typedModelId("response", "openrouter/free"), "openrouter/free");
  assert.equal(typedModelId("response", " openrouter/auto "), "openrouter/auto");
  assert.equal(typedModelId("response", "openrouter/anthropic/claude-sonnet-5"), "anthropic/claude-sonnet-5");
  // The modal holds the model typed before, so it can be changed.
  const modal = JSON.stringify(typedModelModal("response", "anthropic/claude-sonnet-5"));
  assert.match(modal, /"value":"anthropic\/claude-sonnet-5"/);
  assert.doesNotMatch(JSON.stringify(typedModelModal("judge")), /"value"/);
});

test("the settings panel moves between its pages with buttons, each well within Discord's limits", () => {
  const store = new Store(":memory:", master);
  for (const [p, k] of [["anthropic", "sk-ant-abcdefgh1234"], ["typesafe", "ts-abcdefgh5678"], ["zai", "glm-abcdefgh9012"], ["tavily", "tvly-abcdefgh3456"], ["openai", "sk-proj-abcdefgh7890"], ["openrouter", "sk-or-abcdefgh1357"]] as const) store.settings.setApiKey("u1", p, k);
  store.settings.setModel("u1", "response", { provider: "anthropic", model: "claude-sonnet-5-6" });
  const count = (node: unknown): number => Array.isArray(node) ? node.reduce((n, c) => n + count(c), 0) : node && typeof node === "object" ? (typeof (node as { type?: unknown }).type === "number" ? 1 : 0) + count((node as { components?: unknown }).components) : 0;
  const home = JSON.stringify(renderPanel(store.settings, "u1"));
  assert.match(home, /llm:page:keys/);
  assert.match(home, /llm:page:models/);
  assert.match(home, /判定モデル\*\*: 言語モデルと同じ/);
  assert.match(home, /読み取りの範囲\*\*: 毎回確認する/);
  assert.match(JSON.stringify(renderPanel(store.settings, "u1", undefined, "lookup")), /llm:read:scope/);
  assert.match(JSON.stringify(renderPanel(store.settings, "u1", undefined, "lookup")), /llm:web:tool/);
  assert.match(JSON.stringify(renderPanel(store.settings, "u1", undefined, "roles")), /llm:model:addressee:/);
  assert.deepEqual(parseCustomId("llm:page:advanced"), { kind: "page", page: "roles" }, "panels opened before the move");
  assert.doesNotMatch(JSON.stringify(renderPanel(store.settings, "u1", undefined, "models")), /llm:model:(addressee|code|reaction):/);
  assert.doesNotMatch(home, /llm:model:/);
  const keys = JSON.stringify(renderPanel(store.settings, "u1", undefined, "keys"));
  assert.match(keys, /llm:key:set/);
  assert.match(keys, /llm:page:home/);
  for (const page of ["home", "keys", "models", "roles", "lookup"] as const) assert.ok(count(renderPanel(store.settings, "u1", undefined, page).components) <= 40, page);
  // Discord rejects a message whose components share a custom_id.
  for (const page of ["home", "keys", "models", "roles", "lookup"] as const) {
    const ids = [...JSON.stringify(renderPanel(store.settings, "u1", undefined, page)).matchAll(/"custom_id":"([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, `duplicate custom_id on ${page}`);
  }
  // The rules are a section of the panel, and their panel leads back here.
  assert.match(home, /rule:home:/);
  assert.equal(SETTINGS_HOME_ID, CUSTOM_ID.page("home"));
  const rows = (renderPanel(store.settings, "u1", undefined, "keys").components[0] as { components: Array<{ type: number; components?: Array<{ type: number }> }> }).components.filter((c) => c.type === 1 && c.components!.every((b) => b.type === 2));
  assert.ok(rows.every((r) => r.components!.length <= 3));
});

test("a person who chose Claude's web tools moves to the response model's standard", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  const path = join(dir, "bot.db");
  const before = new Store(path, master);
  before.settings.setWebTool("u1", "tavily");
  before.db.prepare("UPDATE user_settings SET web_tool = 'anthropic' WHERE user_id = 'u1'").run();
  before.db.close();
  const after = new Store(path, master);
  assert.equal(after.db.prepare("SELECT web_tool FROM user_settings WHERE user_id = 'u1'").pluck().get(), "auto");
  assert.equal(after.settings.getSettings("u1").web, "auto");
  after.db.close();
  rmSync(dir, { recursive: true });
});

test("OpenRouter models that must think are retried once with the lightest level and remembered", async () => {
  const model = llm.getModels("openrouter").find((m) => m.reasoning && m.api === "openai-completions" && !m.thinkingLevelMap)!;
  const bodies: { reasoning?: { effort?: string } }[] = [];
  const fetch = async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (body.reasoning?.effort === "none") {
      return new Response(JSON.stringify({ error: { message: "Reasoning is mandatory for this endpoint and cannot be disabled.", code: 400 } }), { status: 400, headers: { "content-type": "application/json" } });
    }
    const chunk = { id: "x", object: "chat.completion.chunk", created: 0, model: model.id, choices: [{ index: 0, delta: { role: "assistant", content: "はい" }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const context = { messages: [{ role: "user" as const, content: "こんにちは", timestamp: Date.now() }] };
  const first = await llm.completeSimple(model, context, { apiKey: "k", fetch, maxRetries: 0 } as never);
  assert.equal(first.stopReason, "stop", first.errorMessage);
  assert.deepEqual(bodies.map((b) => b.reasoning?.effort), ["none", "minimal"]);
  assert.equal(lightestThinking(model), "minimal");
  await llm.completeSimple(model, context, { apiKey: "k", fetch, maxRetries: 0 } as never);
  assert.deepEqual(bodies.map((b) => b.reasoning?.effort), ["none", "minimal", "minimal"]);
  assert.ok(isMustThinkError('400: {"message":"Reasoning is mandatory for this endpoint and cannot be disabled."}'));
});

test("enabledRules picks the same rules, in the same order, as filtering every rule by triggerEvents", () => {
  const store = new Store(":memory:", master);
  const names = [...Object.keys(TRIGGERS), "UNKNOWN_EVENT", ""];
  // A fixed pseudo-random sequence, so a failure can be replayed.
  let seed = 7;
  const random = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), Math.floor(seed / 65536) % n);
  const pick = () => names[random(names.length)]!;
  for (let i = 0; i < 300; i++) {
    const guildId = random(4) === 0 ? "other" : "g";
    const trigger: Rule["trigger"] = { event: pick() };
    const shape = random(4);
    if (shape === 1) trigger.events = [];
    if (shape === 2) trigger.events = Array.from({ length: 1 + random(4) }, pick);
    if (shape === 3) trigger.events = [trigger.event, pick()];
    store.rules.insertRule({
      id: `r${i}`,
      guildId,
      ownerId: "u",
      name: `r${i}`,
      sourcePrompt: "",
      trigger,
      allow: [],
      program: { kind: "js", code: "" },
      summary: null,
      limits: {} as Rule["limits"],
      version: 1,
      enabled: random(3) !== 0,
      consecutiveFailures: 0,
      disabledReason: null,
      // Repeated times, so ties keep their order too.
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, random(50))).toISOString(),
      updatedAt: "",
    });
  }
  for (const guildId of ["g", "other", "none"]) {
    for (const event of names) {
      const expected = store.rules.listRules(guildId).filter((r) => r.enabled && triggerEvents(r.trigger).includes(event));
      assert.deepEqual(store.rules.enabledRules(guildId, event), expected, `${guildId} ${event}`);
    }
  }
  assert.ok(names.filter((e) => store.rules.enabledRules("g", e).length > 1).length > 10, "the sample covers most events");
});

test("old rule runs are deleted through the started_at index, and newer ones stay", () => {
  const store = new Store(":memory:", master);
  const plan = store.db.prepare("EXPLAIN QUERY PLAN DELETE FROM rule_runs WHERE started_at < ?").all("x") as Array<{ detail: string }>;
  assert.ok(plan.some((row) => row.detail.includes("rule_runs_started")), JSON.stringify(plan));
  const insert = store.db.prepare("INSERT INTO rule_runs (rule_id, rule_version, event_id, outcome, started_at) VALUES ('r', 1, 'e', 'executed', ?)");
  insert.run("2026-01-01T00:00:00.000Z");
  insert.run("2026-03-01T00:00:00.000Z");
  store.runs.deleteRuleRunsBefore(new Date("2026-02-01T00:00:00.000Z"));
  assert.deepEqual(store.db.prepare("SELECT started_at FROM rule_runs").pluck().all(), ["2026-03-01T00:00:00.000Z"]);
});

test("a kept program's used_at is written at most once a day", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00.000Z") });
  const store = new Store(":memory:", master);
  const usedAt = () => store.db.prepare("SELECT used_at FROM js_bytecode WHERE key = 'k'").pluck().get();
  store.bytecode.setBytecode("k", Buffer.from("b"));
  t.mock.timers.tick(60 * 60_000);
  assert.deepEqual(store.bytecode.getBytecode("k"), Buffer.from("b"));
  store.bytecode.touchBytecode("k");
  assert.equal(usedAt(), "2026-01-01T00:00:00.000Z");
  t.mock.timers.tick(24 * 60 * 60_000);
  store.bytecode.touchBytecode("k");
  assert.equal(usedAt(), "2026-01-02T01:00:00.000Z");
  t.mock.timers.tick(60_000);
  store.bytecode.getBytecode("k");
  assert.equal(usedAt(), "2026-01-02T01:00:00.000Z");
});

test("the settings pages say each thing once, name models rather than ids, and keep the moves gray", () => {
  const store = new Store(":memory:", master);
  store.settings.setApiKey("u1", "anthropic", "sk-ant-abcdefgh1234");
  store.settings.setApiKey("u1", "tavily", "tvly-abcdefgh5678");
  const model = selectableModels("anthropic", "response")[0]!;
  store.settings.setModel("u1", "response", { provider: "anthropic", model: model.id });
  const buttons = (view: { components: unknown[] }): Array<{ label: string; style: number }> => {
    const found: Array<{ label: string; style: number }> = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== "object") return;
      const c = node as { type?: number; label?: string; style?: number; components?: unknown };
      if (c.type === 2) found.push({ label: c.label!, style: c.style! });
      walk(c.components);
    };
    walk(view.components);
    return found;
  };
  const home = renderPanel(store.settings, "u1");
  const homeText = JSON.stringify(home);
  assert.match(homeText, /"## 設定"/);
  assert.doesNotMatch(homeText, /あなたにだけ見えています/);
  assert.match(homeText, new RegExp(`${model.name}\\(`));
  assert.doesNotMatch(homeText, new RegExp(`${model.id}\\(`));
  // Moving between screens is gray; nothing on the settings pages asks for an action.
  assert.ok(buttons(home).every((b) => b.style === ButtonStyle.Secondary), JSON.stringify(buttons(home)));
  const keys = JSON.stringify(renderPanel(store.settings, "u1", undefined, "keys"));
  assert.match(keys, /Tavily · 末尾 `/);
  // Keys not registered are offered only in the select.
  assert.doesNotMatch(keys, /未登録|OpenAI · /);
  assert.match(keys, /OpenAIのキーを登録する/);
  assert.doesNotMatch(keys, /Webツール\)/);
  assert.match(JSON.stringify(keyModal("anthropic")), /Claude API のキー/);
  assert.doesNotMatch(JSON.stringify(keyModal("anthropic")), /placeholder/);
  const models = JSON.stringify(renderPanel(store.settings, "u1", undefined, "models"));
  // A page holds its own settings: what each model is for is in docs/settings.md, and the moves are on the home page only.
  assert.match(models, /"\*\*判定モデル\*\*\\n-# 軽いモデルが向いています"/);
  assert.doesNotMatch(models, /Botがあなたのキーで使うモデルです|返事を書く|judge\(\)/);
  for (const page of ["keys", "models", "roles", "lookup"] as const) {
    const view = renderPanel(store.settings, "u1", undefined, page);
    assert.deepEqual(buttons(view).map((b) => b.label).filter((l) => l !== "用途別のモデル"), ["← 設定のトップへ"], page);
    assert.doesNotMatch(JSON.stringify(view), /設定は済んで|まだ設定していない/, page);
  }
  assert.deepEqual(buttons(home).map((b) => b.label), ["APIキー", "モデル", "ハーネス", "ルール", "コマンド", "Wasm"]);
  assert.doesNotMatch(homeText, /設定は済んで/);
});

test("settings, conversations, metadata and audit writes share one transaction", () => {
  const store = new Store(":memory:", master);
  try {
    store.meta.setMeta("run", "old");
    assert.throws(() => store.transaction(() => {
      store.settings.setReadScope("u1", "always");
      store.conversations.saveConversation({ channelId: "c1", startedBy: "u1", awakeUntil: 100 });
      store.transaction(() => store.meta.setMeta("run", "new"));
      store.log.audit({ kind: "system" }, "test");
      assert.equal(store.meta.getMeta("run"), "new");
      assert.equal(store.settings.getSettings("u1").readScope, "always");
      assert.equal(store.conversations.awakeUntil(0), 100);
      assert.equal(store.db.prepare("SELECT count(*) FROM audit_log").pluck().get(), 1);
      throw new Error("rollback");
    }), /rollback/);
    assert.equal(store.meta.getMeta("run"), "old");
    assert.equal(store.settings.getSettings("u1").readScope, "ask");
    assert.equal(store.conversations.getConversation("c1"), undefined);
    assert.equal(store.db.prepare("SELECT count(*) FROM audit_log").pluck().get(), 0);
  } finally {
    store.close();
  }
});

test("settings statements read fresh rows and bind the current user on every call", () => {
  const db = new Store(":memory:", master);
  try {
    const settings = db.settings;
    settings.setReadScope("a", "always");
    settings.setReadScope("b", "ask");
    assert.equal(settings.getSettings("a").readScope, "always");
    assert.equal(settings.getSettings("b").readScope, "ask");
    db.db.prepare("UPDATE user_settings SET read_scope = ? WHERE user_id = ?").run("ask", "a");
    assert.equal(settings.getSettings("a").readScope, "ask");
    assert.equal(settings.getSettings("c").readScope, "ask");
  } finally {
    db.close();
  }
});
