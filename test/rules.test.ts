import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PermissionFlagsBits as P } from "discord-api-types/v10";
import { Store } from "../src/db.ts";
import { GuildCache } from "../src/discord/cache.ts";
import { normalizeSteps } from "../src/plan/validate.ts";
import { AdminDenied, RuleAdmin } from "../src/rules/admin.ts";
import { allowProblems, allowShapeProblems, missingPermissions } from "../src/rules/allow.ts";
import { RuleEngine } from "../src/rules/engine.ts";
import { MAX_BATCH } from "../src/rules/triggers.ts";
import { parseRuleCustomId } from "../src/rules/panel.ts";
import { DEFAULT_LIMITS } from "../src/rules/types.ts";
import type { RuleDefinition } from "../src/rules/types.ts";
import { GUILD, makeGuild, MOD_ROLE, SELF } from "./helpers.ts";

const POST_GENERAL = {
  op: "POST /channels/{channel}/messages",
  path: { channel: { enum: ["10"] } },
  body: { type: "object", properties: { content: { type: "string" } }, additionalProperties: false },
  maxStepsPerRun: 2,
};

test("steps must fit an allow entry, within its count", () => {
  const steps = (drafts: any[]) => normalizeSteps(drafts, GUILD, "p");
  assert.deepEqual(allowProblems(steps([{ op: "POST /channels/{channel}/messages", path: { channel: "10" }, body: { content: "hi" } }]), [POST_GENERAL]), []);
  assert.match(allowProblems(steps([{ op: "POST /channels/{channel}/messages", path: { channel: "12" }, body: { content: "hi" } }]), [POST_GENERAL]).join(), /範囲外/);
  assert.match(allowProblems(steps([{ op: "DELETE /channels/{channel}", path: { channel: "10" } }]), [POST_GENERAL]).join(), /範囲外/);
  const three = steps([1, 2, 3].map((i) => ({ op: "POST /channels/{channel}/messages", path: { channel: "10" }, body: { content: String(i) } })));
  assert.match(allowProblems(three, [POST_GENERAL]).join(), /1回に2件まで/);
  // A value from an earlier step passes until it is known.
  const withRef = steps([
    { op: "POST /guilds/{guild}/channels", body: { name: "x" } },
    { op: "POST /channels/{channel}/messages", path: { channel: { $ref: "steps.s1.result.id" } }, body: { content: "hi" } },
  ]);
  assert.deepEqual(allowProblems(withRef, [{ op: "POST /guilds/{guild}/channels" }, POST_GENERAL]), []);
});

test("an allow list is checked for shape and for the permissions it needs", () => {
  assert.match(allowShapeProblems([]).join(), /1つもありません/);
  assert.match(allowShapeProblems([{ op: "POST /guilds/{guild}/webhooks" }]).join(), /対応していない操作/);
  assert.match(allowShapeProblems([{ op: "DELETE /channels/{channel}", body: {} }]).join(), /本文を取りません/);
  assert.match(allowShapeProblems([{ op: "DELETE /channels/{channel}", path: { user: {} } }]).join(), /不明なパスパラメータ/);
  assert.deepEqual(allowShapeProblems([POST_GENERAL]), []);
  // Conditions on the target need an operation that has one.
  assert.match(allowShapeProblems([{ op: "POST /guilds/{guild}/channels", target: {} }]).join(), /対象の条件を付けられません/);
  assert.deepEqual(allowShapeProblems([{ op: "DELETE /channels/{channel}", target: { properties: { name: { pattern: "^📞" } } } }]), []);

  const guild = makeGuild();
  // Everyone may post in #general; the staff channel is hidden from regular members.
  assert.deepEqual(missingPermissions(guild, guild.members.get("3")!, [POST_GENERAL]), []);
  assert.deepEqual(missingPermissions(guild, guild.members.get("3")!, [{ ...POST_GENERAL, path: { channel: { enum: ["11"] } } }]), ["ViewChannel"]);
  // Unpinned, it is judged server-wide; nickname changes need Manage Nicknames.
  assert.deepEqual(missingPermissions(guild, guild.members.get("3")!, [{ op: "PATCH /guilds/{guild}/members/{user}", body: { type: "object", properties: { nick: {} } } }]), ["ManageNicknames"]);
});

function world(now = { t: 1_000_000 }, threadMembers: string[] = [], deps: Partial<ConstructorParameters<typeof RuleEngine>[0]> = {}) {
  const store = new Store(":memory:", randomBytes(32));
  const cache = new GuildCache(GUILD);
  cache.guild = makeGuild();
  const caches = { get: (id: string | undefined) => (id === GUILD ? cache : undefined) };
  const admin = new RuleAdmin({ store, caches, selfId: () => SELF, now: () => now.t });
  const runs: any[] = [];
  const notices: string[] = [];
  const seen: any[] = [];
  let result: () => Promise<any> = async () => ({ plan: { id: "p1" }, status: "succeeded", reason: null });
  let code: () => any = () => ({ ok: true, value: { steps: [{ op: "POST /channels/{channel}/messages", path: { channel: "10" }, body: { content: "hi" } }] }, logs: [] });
  const engine = new RuleEngine({
    store,
    caches,
    planner: { runForRule: async (input) => (runs.push(input), result()) },
    selfId: () => SELF,
    now: () => now.t,
    makeReader: () => ({ get: async () => null }) as never,
    threadMember: async (threadId, userId) => threadMembers.includes(`${threadId}/${userId}`),
    notifyOwner: async (_u, content) => void notices.push(content),
    guildName: () => "実験室",
    log: () => {},
    run: async (_code, bindings) => (seen.push(bindings), code()),
    ...deps,
  });
  const definition: RuleDefinition = {
    name: "挨拶",
    sourcePrompt: "投稿に返事して",
    trigger: { event: "MESSAGE_CREATE" },
    allow: [POST_GENERAL],
    program: { kind: "js", code: "return plan([])" },
    summary: null,
    limits: DEFAULT_LIMITS,
  };
  return {
    store, cache, admin, engine, runs, notices, now, definition, seen,
    setResult: (f: () => Promise<any>) => (result = f),
    setCode: (f: () => any) => (code = f),
  };
}

const message = (channel: string, author: string, id = "700") => ({ id, channel_id: channel, guild_id: GUILD, content: "hello", author: { id: author } });

test("an event in a private thread runs only the rules of its members or of those who manage threads", async () => {
  const w = world(undefined, ["14/2"]);
  const outsider = w.admin.save(GUILD, "3", w.definition);
  const member = w.admin.save(GUILD, "2", { ...w.definition, name: "挨拶2" });
  const owner = w.admin.save(GUILD, "1", { ...w.definition, name: "挨拶3" });
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("14", "5"));
  await w.engine.idle();
  // "3" sees the parent channel but is not in the thread; the server owner manages threads.
  assert.deepEqual(w.runs.map((r) => r.rule.id).sort(), [member.id, owner.id].sort());
  assert.equal(w.store.runs.recentRuleRuns(outsider.id, 1).length, 0);
  // A public thread follows its parent.
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("13", "5", "701"));
  await w.engine.idle();
  assert.equal(w.runs.filter((r) => r.rule.id === outsider.id).length, 1);
});

test("a matching event runs the rule as its owner; the bot's own events and hidden channels do not", async () => {
  const w = world();
  const rule = w.admin.save(GUILD, "1", w.definition);
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3"));
  await w.engine.idle();
  assert.equal(w.runs.length, 1);
  assert.equal(w.runs[0].actorId, "1");
  assert.equal(w.runs[0].rule.id, rule.id);
  assert.equal(w.store.runs.recentRuleRuns(rule.id, 1)[0]!.outcome, "executed");

  // The bot's own message is ignored.
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", SELF, "701"));
  // Other events do not match the trigger.
  w.engine.dispatch("GUILD_MEMBER_ADD", GUILD, { guild_id: GUILD, user: { id: "5" } });
  await w.engine.idle();
  assert.equal(w.runs.length, 1);

  // A regular member's rule does not see the staff channel.
  const memberRule = w.admin.save(GUILD, "3", w.definition);
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("11", "2", "702"));
  await w.engine.idle();
  assert.deepEqual(w.runs.map((r) => r.actorId), ["1", "1"]);
  assert.equal(w.store.runs.recentRuleRuns(memberRule.id, 5).length, 0);
});

test("a change the bot just made does not set off rules unless they opt in", async () => {
  const w = world();
  w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "GUILD_MEMBER_UPDATE" }, allow: [{ op: "PUT /guilds/{guild}/members/{user}/roles/{role}" }] });
  const plan = { guildId: GUILD } as any;
  w.engine.noteWrite(plan, { id: "s1", kind: "call", op: "PUT /guilds/{guild}/members/{user}/roles/{role}", pathParams: { guild: GUILD, user: "3", role: MOD_ROLE }, idempotencyKey: "x" }, undefined);
  w.engine.dispatch("GUILD_MEMBER_UPDATE", GUILD, { guild_id: GUILD, user: { id: "3" }, roles: [MOD_ROLE] });
  await w.engine.idle();
  assert.equal(w.runs.length, 0);
  // Later, the same kind of change by someone else fires.
  w.now.t += 60_000;
  w.engine.dispatch("GUILD_MEMBER_UPDATE", GUILD, { guild_id: GUILD, user: { id: "3" }, roles: [] });
  await w.engine.idle();
  assert.equal(w.runs.length, 1);
});

test("only the voice move the bot made is skipped; the member's own moves right after still fire", async () => {
  const w = world();
  w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "VOICE_STATE_UPDATE" }, allow: [{ op: "PATCH /guilds/{guild}/members/{user}" }] });
  const plan = { guildId: GUILD } as any;
  const voice = (channel: string | null, before: string | null) => ({ guild_id: GUILD, user_id: "3", channel_id: channel, before_channel_id: before });
  w.engine.noteWrite(plan, { id: "s1", kind: "call", op: "PATCH /guilds/{guild}/members/{user}", pathParams: { guild: GUILD, user: "3" }, body: { channel_id: "10" }, idempotencyKey: "x" }, undefined);
  // The move the bot made.
  w.engine.dispatch("VOICE_STATE_UPDATE", GUILD, voice("10", "11"));
  await w.engine.idle();
  assert.equal(w.runs.length, 0);
  // Leaving a few seconds later is the member's own doing.
  w.now.t += 3_000;
  w.engine.dispatch("VOICE_STATE_UPDATE", GUILD, voice(null, "10"));
  await w.engine.idle();
  assert.equal(w.runs.length, 1);
  // A server mute by the bot keeps them in place and is skipped; muting themselves is not.
  w.engine.noteWrite(plan, { id: "s2", kind: "call", op: "PATCH /guilds/{guild}/members/{user}", pathParams: { guild: GUILD, user: "3" }, body: { mute: true }, idempotencyKey: "y" }, undefined);
  w.engine.dispatch("VOICE_STATE_UPDATE", GUILD, voice("10", "10"));
  w.engine.dispatch("VOICE_STATE_UPDATE", GUILD, voice("10", "10"));
  await w.engine.idle();
  assert.equal(w.runs.length, 2);
});

test("runs are rate limited, and failures in a row switch the rule off and tell its owner", async () => {
  const w = world();
  const rule = w.admin.save(GUILD, "1", { ...w.definition, limits: { perMinute: 2, maxConsecutiveFailures: 3 } });
  for (let i = 0; i < 4; i++) w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", String(800 + i)));
  await w.engine.idle();
  assert.equal(w.runs.length, 2);
  assert.equal(w.store.runs.recentRuleRuns(rule.id, 10).filter((r) => r.outcome === "rate_limited").length, 1);
  // The events past the limit are not dropped: they run once, together, when the limit allows.
  w.engine.flushDebounced();
  await w.engine.idle();
  assert.equal(w.runs.length, 3);
  assert.deepEqual(w.seen.at(-1).batch.map((b: any) => b.event.id), ["802", "803"]);

  w.now.t += 61_000;
  w.setCode(() => ({ ok: false, error: "TypeError: boom", logs: [] }));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "900"));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "901"));
  await w.engine.idle();
  w.now.t += 61_000;
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "902"));
  await w.engine.idle();
  const stopped = w.store.rules.getRule(rule.id)!;
  assert.equal(stopped.enabled, false);
  assert.match(stopped.disabledReason!, /3回続けて失敗/);
  assert.match(w.notices[0]!, /boom/);
  assert.equal(w.notices[0], `実験室 のルール「${rule.name}」が3回続けて失敗したので止めました。\n最後のエラー: TypeError: boom\n直したら \`/settings\` の「ルール」から再開できます。`);
});

test("the emergency stop halts every rule, and a departing owner's rules switch off", async () => {
  const w = world();
  const rule = w.admin.save(GUILD, "1", w.definition);
  assert.throws(() => w.admin.halt(GUILD, "3"), AdminDenied);
  w.admin.halt(GUILD, "1");
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3"));
  await w.engine.idle();
  assert.equal(w.runs.length, 0);
  w.admin.resume(GUILD, "1");
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "701"));
  await w.engine.idle();
  assert.equal(w.runs.length, 1);

  w.engine.ownerLeft(GUILD, "1");
  assert.equal(w.store.rules.getRule(rule.id)!.enabled, false);
  assert.match(w.store.rules.getRule(rule.id)!.disabledReason!, /作成者がサーバーを抜けた/);
});

test("who may see, switch off and delete rules follows Discord permissions", () => {
  const w = world();
  const guild = w.cache.guild!;
  const own = w.admin.save(GUILD, "3", w.definition);
  const ownerRule = w.admin.save(GUILD, "1", w.definition);

  // A regular member sees only their own; the moderator (View Audit Log) sees all.
  assert.deepEqual(w.admin.list(GUILD, "3").map((r) => r.id), [own.id]);
  assert.equal(w.admin.list(GUILD, "2").length, 2);
  assert.throws(() => w.admin.get(GUILD, "3", ownerRule.id), AdminDenied);

  // Switching off someone else's rule needs Manage Server and the rule's permissions.
  assert.throws(() => w.admin.setEnabled(GUILD, "2", own.id, false), AdminDenied);
  guild.roles.set(MOD_ROLE, { id: MOD_ROLE, permissions: P.ViewAuditLog | P.ManageGuild | P.ViewChannel | P.SendMessages, position: 1 });
  assert.equal(w.admin.setEnabled(GUILD, "2", own.id, false).enabled, false);
  assert.match(w.store.rules.getRule(own.id)!.disabledReason!, /<@2> が止めました/);
  // Only the owner turns it back on or deletes it.
  assert.throws(() => w.admin.setEnabled(GUILD, "2", own.id, true), AdminDenied);
  assert.throws(() => w.admin.remove(GUILD, "2", own.id), AdminDenied);
  assert.equal(w.admin.setEnabled(GUILD, "3", own.id, true).enabled, true);
  w.admin.remove(GUILD, "3", own.id);
  assert.equal(w.store.rules.getRule(own.id), undefined);

  // Owning a rule needs its permissions: a regular member cannot own one that kicks.
  assert.throws(() => w.admin.save(GUILD, "3", { ...w.definition, allow: [{ op: "DELETE /guilds/{guild}/members/{user}" }] }), /メンバーをキック/);
  // A new version replaces the definition and is counted.
  const v2 = w.admin.save(GUILD, "1", { ...w.definition, name: "挨拶2" }, ownerRule.id);
  assert.equal(v2.version, 2);
  assert.equal(v2.name, "挨拶2");
  assert.ok(w.store.log.auditEntries({ guildId: GUILD, limit: 20 }).some((e) => e.action === "rule.approve" && e.detail.version === 2));
});

test("rule custom ids round-trip and refuse unknown actions", () => {
  assert.deepEqual(parseRuleCustomId("rule:open:"), { action: "open", arg: "" });
  assert.deepEqual(parseRuleCustomId("rule:disable:abc123"), { action: "disable", arg: "abc123" });
  assert.equal(parseRuleCustomId("rule:save:abc"), null);
  assert.equal(parseRuleCustomId("plan:run:abc:12345678"), null);
});

test("a madeInRun field takes only a value from an earlier step of the same run", () => {
  const allow = [
    { op: "POST /guilds/{guild}/channels", body: { properties: { name: { pattern: "^📞" }, type: { const: 2 } }, additionalProperties: false }, maxStepsPerRun: 1 },
    { op: "PATCH /guilds/{guild}/members/{user}", body: { properties: { channel_id: { madeInRun: true } }, required: ["channel_id"], additionalProperties: false }, maxStepsPerRun: 1 },
  ];
  assert.deepEqual(allowShapeProblems(allow), []);
  const room = { op: "POST /guilds/{guild}/channels", id: "room", body: { name: "📞1", type: 2 } };
  const move = (channel: unknown) => normalizeSteps([room, { op: "PATCH /guilds/{guild}/members/{user}", path: { user: "3" }, body: { channel_id: channel } }], GUILD, "p");
  // Moving into the room this run makes fits, at proposal and once the id is known.
  const steps = move({ $ref: "steps.room.result.id" });
  assert.deepEqual(allowProblems(steps, allow), []);
  const resolved = { ...steps[1]!, body: { channel_id: "777" } };
  assert.deepEqual(allowProblems([resolved], allow, undefined, [steps[1]!]), []);
  // A fixed channel does not, nor does a resolved value without its ref.
  assert.equal(allowProblems(move("555"), allow).length, 1);
  assert.equal(allowProblems([resolved], allow).length, 1);
  // Nor does leaving the required field out, or adding another field.
  assert.equal(allowProblems(normalizeSteps([{ op: "PATCH /guilds/{guild}/members/{user}", path: { user: "3" }, body: { nick: "x" } }], GUILD, "p"), allow).length, 1);
});

test("one rule can fire on several triggers, and its code sees which one", async () => {
  const w = world();
  const rule = w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "MESSAGE_CREATE", events: ["MESSAGE_UPDATE"] } });
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "901"));
  w.engine.dispatch("MESSAGE_UPDATE", GUILD, message("10", "3", "901"));
  w.engine.dispatch("MESSAGE_DELETE", GUILD, { id: "901", channel_id: "10", guild_id: GUILD });
  await w.engine.idle();
  assert.equal(w.runs.length, 2);
  assert.deepEqual(w.seen.map((b) => b.eventName), ["MESSAGE_CREATE", "MESSAGE_UPDATE"]);
  assert.equal(w.store.runs.recentRuleRuns(rule.id, 5).length, 2);
  // Unknown or too many triggers are refused.
  assert.throws(() => w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "MESSAGE_CREATE", events: ["NOPE"] } }), /NOPE/);
  assert.throws(() => w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "MESSAGE_CREATE", events: ["MESSAGE_UPDATE", "MESSAGE_DELETE", "CHANNEL_CREATE", "CHANNEL_UPDATE", "CHANNEL_DELETE"] } }), /5種類まで/);
});

test("cron schedules are read in their time zone", async () => {
  const { parseCron, scheduleProblems } = await import("../src/rules/schedule.ts");
  // 2026-10-22T19:00Z is 04:00 on Friday the 23rd in Tokyo.
  const before = new Date("2026-10-22T18:59:30Z");
  const next = (cron: string, tz = "Asia/Tokyo") => parseCron(cron, tz).nextRun(before)?.toISOString();
  assert.equal(next("0 4 * * *"), "2026-10-22T19:00:00.000Z");
  assert.equal(next("0 4 * * *", "UTC"), "2026-10-23T04:00:00.000Z");
  assert.equal(next("*/10 * * * 5"), "2026-10-22T19:00:00.000Z");
  assert.equal(next("@daily"), "2026-10-23T15:00:00.000Z");
  assert.match(scheduleProblems("61 * * * *", undefined).join(), /読めません/);
  assert.match(scheduleProblems("* * *", undefined).join(), /5つの欄/);
  // Seconds would run it more than once a minute.
  assert.match(scheduleProblems("* * * * * *", undefined).join(), /5つの欄/);
  assert.match(scheduleProblems("0 4 30 2 *", undefined).join(), /当てはまる日時がありません/);
  assert.match(scheduleProblems("0 4 * * *", "Mars/Base").join(), /timezone/);
  assert.match(scheduleProblems(undefined, undefined).join(), /schedule/);
});

test("trigger settings are checked together", async () => {
  const { triggerProblems } = await import("../src/rules/triggers.ts");
  assert.deepEqual(triggerProblems({ event: "CHANNEL_CREATE", events: ["SCHEDULE"], schedule: "0 4 * * *", debounceSeconds: 5, includeBotOrigin: "other_rules" }), []);
  assert.match(triggerProblems({ event: "CHANNEL_CREATE", schedule: "0 4 * * *" }).join(), /SCHEDULE と一緒/);
  assert.match(triggerProblems({ event: "SCHEDULE" }).join(), /schedule/);
  assert.match(triggerProblems({ event: "CHANNEL_CREATE", debounceSeconds: 0 }).join(), /debounce_seconds/);
});

/** Timers on the test's clock: moving it forward wakes them in time order, each with the clock at its time. */
function clockTimers(now: { t: number }) {
  const timers: Array<{ fn: () => void; at: number; cleared: boolean }> = [];
  const pending = () => timers.filter((t) => !t.cleared);
  return {
    pending,
    setTimer: (fn: () => void, ms: number) => (timers.push({ fn, at: now.t + ms, cleared: false }), timers.at(-1)),
    clearTimer: (handle: unknown) => void (handle && ((handle as { cleared: boolean }).cleared = true)),
    advanceTo: (to: number) => {
      for (let next = pending().sort((a, b) => a.at - b.at)[0]; next && next.at <= to; next = pending().sort((a, b) => a.at - b.at)[0]) {
        next.cleared = true;
        now.t = next.at;
        next.fn();
      }
      now.t = to;
    },
  };
}

test("SCHEDULE rules run from one timer, kept in step with the rules, with the scheduled time as the event", async () => {
  // 03:59:30 in Tokyo.
  const now = { t: Date.parse("2026-10-22T18:59:30Z") };
  const clock = clockTimers(now);
  const w = world(now, [], { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const rule = w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "SCHEDULE", schedule: "0 4 * * *" } });
  const other = w.admin.save(GUILD, "1", { ...w.definition, name: "別の時刻", trigger: { event: "SCHEDULE", schedule: "30 4 * * *", timezone: "UTC" } });
  w.engine.syncSchedules(GUILD);
  w.engine.syncSchedules(GUILD); // nothing changed: still the one timer
  assert.deepEqual(clock.pending().map((t) => new Date(t.at).toISOString()), ["2026-10-22T19:00:00.000Z"]);
  clock.advanceTo(Date.parse("2026-10-22T19:00:30Z"));
  await w.engine.idle();
  assert.equal(w.runs.length, 1);
  assert.equal(w.runs[0].rule.id, rule.id);
  assert.equal(w.seen[0].eventName, "SCHEDULE");
  assert.equal(w.seen[0].event.scheduled_at, "2026-10-22T19:00:00.000Z");
  assert.equal(w.seen[0].batch.length, 1);
  // The dry run makes the same kind of event without a sample.
  const { syntheticEvent } = await import("../src/rules/triggers.ts");
  assert.equal(syntheticEvent("SCHEDULE", GUILD, rule.trigger, w.now.t)!.timezone, "Asia/Tokyo");
  // A rule switched off no longer fires at its time (04:30 UTC); the other keeps its own.
  w.store.rules.setRuleEnabled(other.id, false, "test");
  w.engine.syncSchedules(GUILD);
  clock.advanceTo(Date.parse("2026-10-23T05:00:00Z"));
  await w.engine.idle();
  assert.equal(w.runs.length, 1);
  clock.advanceTo(Date.parse("2026-10-23T19:00:00Z"));
  await w.engine.idle();
  assert.deepEqual(w.runs.map((r) => r.rule.id), [rule.id, rule.id]);
  // A rule switched off before its timer hears of it does nothing when its time comes.
  w.store.rules.setRuleEnabled(rule.id, false, "test");
  clock.advanceTo(Date.parse("2026-10-24T19:00:00Z"));
  await w.engine.idle();
  assert.equal(w.runs.length, 2);
  w.engine.stopSchedules();
  assert.deepEqual(clock.pending(), []);
});

test("a SCHEDULE rule fires once per time: never twice in a minute, and not on a timer that wakes early", async () => {
  const now = { t: Date.parse("2026-10-22T10:00:10Z") };
  const clock = clockTimers(now);
  const w = world(now, [], { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "SCHEDULE", schedule: "* * * * *", timezone: "UTC" } });
  w.engine.syncSchedules(GUILD);
  // A timer that wakes before its time (the timers' clock and the wall clock drift apart) goes back to sleep.
  const first = clock.pending()[0]!;
  first.cleared = true;
  now.t = first.at - 5;
  first.fn();
  assert.equal(clock.pending()[0]!.at, first.at);
  for (let t = now.t; t <= Date.parse("2026-10-22T10:05:30Z"); t += 7_000) {
    clock.advanceTo(t);
    // Rules changing meanwhile re-arm the timer but fire nothing by themselves.
    w.engine.syncSchedules(GUILD);
  }
  await w.engine.idle();
  assert.deepEqual(
    w.seen.map((b) => b.event.scheduled_at),
    ["10:01", "10:02", "10:03", "10:04", "10:05"].map((m) => `2026-10-22T${m}:00.000Z`),
  );
});

test("SCHEDULE times across a daylight saving change are croner's, once a day", async () => {
  for (const [schedule, from, expected] of [
    // 1:30 comes twice when New York falls back; it fires the first time only.
    ["30 1 * * *", "2026-10-31T00:00:00Z", ["2026-10-31T05:30:00.000Z", "2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z"]],
    // 2:30 does not exist when it springs forward; it fires at 3:30 that day.
    ["30 2 * * *", "2026-03-07T00:00:00Z", ["2026-03-07T07:30:00.000Z", "2026-03-08T07:30:00.000Z", "2026-03-09T06:30:00.000Z"]],
  ] as const) {
    const now = { t: Date.parse(from) };
    const clock = clockTimers(now);
    const w = world(now, [], { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "SCHEDULE", schedule, timezone: "America/New_York" } });
    w.engine.syncSchedules(GUILD);
    clock.advanceTo(Date.parse(from) + 3 * 24 * 60 * 60_000 - 60_000);
    await w.engine.idle();
    assert.deepEqual(w.seen.map((b) => b.event.scheduled_at), expected, schedule);
    w.engine.stopSchedules();
  }
});

test("when the wall clock jumps past several SCHEDULE times, the rule fires once, then keeps its schedule", async () => {
  const now = { t: Date.parse("2026-10-22T10:00:30Z") };
  const clock = clockTimers(now);
  const w = world(now, [], { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "SCHEDULE", schedule: "0 * * * *", timezone: "UTC" } });
  w.engine.syncSchedules(GUILD);
  // The clock moves five hours on while the timer sleeps; the timer then wakes as usual.
  const sleeping = clock.pending()[0]!;
  now.t = Date.parse("2026-10-22T15:10:00Z");
  sleeping.cleared = true;
  sleeping.fn();
  await w.engine.idle();
  assert.deepEqual(w.seen.map((b) => b.event.scheduled_at), ["2026-10-22T15:10:00.000Z"]);
  clock.advanceTo(Date.parse("2026-10-22T16:30:00Z"));
  await w.engine.idle();
  assert.deepEqual(w.seen.map((b) => b.event.scheduled_at), ["2026-10-22T15:10:00.000Z", "2026-10-22T16:00:00.000Z"]);
});

test("adding, changing, stopping and deleting SCHEDULE rules re-arms the one timer", async () => {
  // 03:55 in Tokyo.
  const now = { t: Date.parse("2026-10-22T18:55:00Z") };
  const clock = clockTimers(now);
  const w = world(now, [], { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const wakes = () => clock.pending().map((t) => new Date(t.at).toISOString().slice(11, 16));
  const four = w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "SCHEDULE", schedule: "0 4 * * *" } });
  w.engine.syncSchedules(GUILD);
  assert.deepEqual(wakes(), ["19:00"]);
  const early = w.admin.save(GUILD, "1", { ...w.definition, name: "早い", trigger: { event: "SCHEDULE", schedule: "58 3 * * *" } });
  w.engine.syncSchedules(GUILD);
  assert.deepEqual(wakes(), ["18:58"]);
  w.store.rules.updateRuleDefinition(early.id, { ...early, trigger: { event: "SCHEDULE", schedule: "57 3 * * *" } }, early.version + 1);
  w.engine.syncSchedules(GUILD);
  assert.deepEqual(wakes(), ["18:57"]);
  w.store.rules.setRuleEnabled(early.id, false, "test");
  w.engine.syncSchedules(GUILD);
  assert.deepEqual(wakes(), ["19:00"]);
  w.store.rules.deleteRule(four.id);
  w.engine.syncSchedules(GUILD);
  assert.deepEqual(wakes(), []);
  clock.advanceTo(Date.parse("2026-10-22T20:00:00Z"));
  await w.engine.idle();
  assert.equal(w.runs.length, 0);
});

test("the SCHEDULE timer sleeps at most ten minutes at once", () => {
  const now = { t: Date.parse("2026-10-22T10:00:00Z") };
  const clock = clockTimers(now);
  const w = world(now, [], { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "SCHEDULE", schedule: "0 4 * * *", timezone: "UTC" } });
  w.engine.syncSchedules(GUILD);
  assert.deepEqual(clock.pending().map((t) => t.at - now.t), [10 * 60_000]);
  w.engine.stopSchedules();
});

test("a debounced rule runs once on the whole batch, at the latest after five periods", async () => {
  const timers: Array<{ fn: () => void; at: number; cleared: boolean }> = [];
  const w = world();
  (w.engine.deps as any).setTimer = (fn: () => void, ms: number) => {
    const t = { fn, at: w.now.t + ms, cleared: false };
    timers.push(t);
    return t;
  };
  (w.engine.deps as any).clearTimer = (t: any) => t && (t.cleared = true);
  const advance = (ms: number) => {
    w.now.t += ms;
    for (const t of timers) if (!t.cleared && t.at <= w.now.t) (t.cleared = true), t.fn();
  };
  w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "CHANNEL_UPDATE", debounceSeconds: 2 } });
  const update = (id: string) => w.engine.dispatch("CHANNEL_UPDATE", GUILD, { id, guild_id: GUILD, name: "x", type: 0, permission_overwrites: [] });
  update("10");
  advance(1000);
  update("13");
  advance(1500);
  await w.engine.idle();
  assert.equal(w.runs.length, 0);
  advance(600);
  await w.engine.idle();
  assert.equal(w.runs.length, 1);
  assert.deepEqual(w.seen[0].batch.map((b: any) => b.event.id), ["10", "13"]);
  assert.equal(w.seen[0].event.id, "13");
  // A steady stream still runs within five periods of its first event.
  for (let i = 0; i < 12; i++) {
    update("10");
    advance(1000);
  }
  await w.engine.idle();
  assert.equal(w.runs.length, 2);
});

test("a debounced rule drops no event: a batch of MAX_BATCH runs at once, and runs past the limit wait in order", async () => {
  const w = world();
  (w.engine.deps as any).setTimer = () => null;
  (w.engine.deps as any).clearTimer = () => undefined;
  w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "MESSAGE_CREATE", debounceSeconds: 60 }, limits: { perMinute: 1, maxConsecutiveFailures: 3 } });
  const total = MAX_BATCH * 2 + 5;
  for (let i = 0; i < total; i++) w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", String(10_000 + i)));
  await w.engine.idle();
  // The first full batch ran without waiting for a quiet moment; the second waits for the limit.
  assert.equal(w.runs.length, 1);
  assert.equal(w.seen[0].batch.length, MAX_BATCH);
  w.engine.flushDebounced();
  await w.engine.idle();
  w.engine.flushDebounced();
  await w.engine.idle();
  const ids = w.seen.flatMap((s: any) => s.batch.map((b: any) => Number(b.event.id) - 10_000));
  assert.deepEqual(ids, Array.from({ length: total }, (_, i) => i));
  assert.ok(w.seen.every((s: any) => s.batch.length <= MAX_BATCH));
});

test("other_rules fires on other writers' changes but not on the rule's own", async () => {
  const w = world();
  const sitemap = w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "CHANNEL_UPDATE", includeBotOrigin: "other_rules" } });
  const update = { id: "10", guild_id: GUILD, name: "x", type: 0, permission_overwrites: [] };
  const write = (rule: string | undefined) =>
    w.engine.noteWrite({ guildId: GUILD, ...(rule ? { rule: { id: rule } } : {}) } as any, { op: "PATCH /channels/{channel}", pathParams: { channel: "10" } } as any, {});
  write(sitemap.id);
  w.engine.dispatch("CHANNEL_UPDATE", GUILD, update);
  await w.engine.idle();
  assert.equal(w.runs.length, 0);
  write("sorter");
  w.engine.dispatch("CHANNEL_UPDATE", GUILD, update);
  write(undefined); // from a conversation's plan
  w.engine.dispatch("CHANNEL_UPDATE", GUILD, update);
  await w.engine.idle();
  assert.equal(w.runs.length, 2);
  // The bot's own posts cannot be told apart, so they never fire it.
  w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "MESSAGE_CREATE", includeBotOrigin: "other_rules" } });
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", SELF, "703"));
  await w.engine.idle();
  assert.equal(w.runs.length, 2);
});

test("an allow entry can put conditions on the channel a step acts in", () => {
  const entry = { op: "POST /channels/{channel}/messages", channel: { properties: { parent_id: { const: "500" } }, required: ["parent_id"] } };
  assert.deepEqual(allowShapeProblems([entry]), []);
  assert.match(allowShapeProblems([{ op: "POST /guilds/{guild}/channels", channel: {} }]).join(), /チャンネルの条件/);
  const steps = normalizeSteps([{ op: "POST /channels/{channel}/messages", path: { channel: "10" }, body: { content: "x" } }], GUILD, "p");
  assert.deepEqual(allowProblems(steps, [entry], undefined, undefined, new Map([["s1", { id: "10", parent_id: "500" }]])), []);
  assert.match(allowProblems(steps, [entry], undefined, undefined, new Map([["s1", { id: "10", parent_id: "501" }]])).join(), /範囲外/);
  assert.match(allowProblems(steps, [entry], undefined, undefined, new Map([["s1", null]])).join(), /範囲外/);
});

test("reaction operations take an emoji, not an id, in their path", () => {
  const op = "PUT /channels/{channel}/messages/{message}/reactions/{emoji}/@me";
  assert.equal(normalizeSteps([{ op, path: { channel: "10", message: "1", emoji: "👍" } }], GUILD, "p").length, 1);
  assert.equal(normalizeSteps([{ op, path: { channel: "10", message: "1", emoji: "ok_hand:123" } }], GUILD, "p").length, 1);
  for (const emoji of ["..", "a/b", "", "%F0"]) assert.throws(() => normalizeSteps([{ op, path: { channel: "10", message: "1", emoji } }], GUILD, "p"), /emoji/);
});

test("a rule carries its state to the next run, but only from runs that went through", async () => {
  const w = world();
  const rule = w.admin.save(GUILD, "1", w.definition);
  let next: any = { ok: true, value: null, state: { value: { count: 1 } }, logs: [] };
  w.setCode(() => next);
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "710"));
  await w.engine.idle();
  assert.equal(w.seen[0].state, null);
  assert.deepEqual(w.store.rules.getRuleState(rule.id), { count: 1 });
  // A rejected run keeps the state it started from.
  next = { ok: true, value: { steps: [{ op: "DELETE /channels/{channel}", path: { channel: "10" } }] }, state: { value: { count: 2 } }, logs: [] };
  w.setResult(async () => {
    const { PlanRejected } = await import("../src/plan/validate.ts");
    throw new PlanRejected(["範囲外"]);
  });
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "711"));
  await w.engine.idle();
  assert.deepEqual(w.seen[1].state, { count: 1 });
  assert.deepEqual(w.store.rules.getRuleState(rule.id), { count: 1 });
  // Too large is an error, and nothing is kept.
  next = { ok: true, value: null, state: { value: "x".repeat(20_000) }, logs: [] };
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "712"));
  await w.engine.idle();
  assert.match(w.store.runs.recentRuleRuns(rule.id, 1)[0]!.error ?? "", /setState/);
  assert.deepEqual(w.store.rules.getRuleState(rule.id), { count: 1 });
  w.store.rules.setRuleState(rule.id, null);
  assert.equal(w.store.rules.getRuleState(rule.id), null);
});

test("runs go side by side unless they must wait: serial_by, debounce or state", async () => {
  const { serialKey } = await import("../src/rules/engine.ts");
  const js = (code: string, trigger: object = {}) => ({ id: "r", trigger: { event: "MESSAGE_CREATE", ...trigger }, program: { kind: "js" as const, code } });
  const event = { author: { id: "3" }, user_id: "4" };
  assert.equal(serialKey(js("return null"), event), null);
  assert.equal(serialKey(js("setState(1); return null"), event), "r");
  assert.equal(serialKey({ ...js(""), program: { kind: "wasm", sha256: "x" } }, event), "r");
  assert.equal(serialKey(js("return null", { debounceSeconds: 5 }), event), "r");
  assert.equal(serialKey(js("return null", { serialBy: "rule" }), event), "r");
  assert.equal(serialKey(js("return null", { serialBy: "author.id" }), event), "r\u00003");
  assert.equal(serialKey(js("return null", { serialBy: "missing" }), event), "r");
  const { triggerProblems } = await import("../src/rules/triggers.ts");
  assert.deepEqual(triggerProblems({ event: "MESSAGE_CREATE", serialBy: "member.user.id" }), []);
  assert.match(triggerProblems({ event: "MESSAGE_CREATE", serialBy: "a b" }).join(), /serial_by/);

  // Runs with the same key wait for each other; the rest do not.
  const w = world();
  const rule = w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "MESSAGE_CREATE", serialBy: "author.id" } });
  const gates: Array<() => void> = [];
  const started: string[] = [];
  w.setResult(async () => {
    started.push("run");
    await new Promise<void>((r) => gates.push(r));
    return { plan: { id: "p" }, status: "succeeded", reason: null };
  });
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "701"));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "702"));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "4", "703"));
  await new Promise((r) => setTimeout(r, 50));
  // Author 3's second message waits for the first; author 4's runs at once.
  assert.equal(started.length, 2);
  while (gates.length) gates.shift()!();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(started.length, 3);
  while (gates.length) gates.shift()!();
  await w.engine.idle();
  assert.equal(w.store.runs.recentRuleRuns(rule.id, 5).length, 3);
});

test("a run checks again that its owner holds what the rule allows, before the code runs", async () => {
  const w = world();
  const rule = w.admin.save(GUILD, "2", { ...w.definition, allow: [{ op: "DELETE /channels/{channel}/messages/{message}" }] });
  // The moderator loses the role that let them delete messages.
  w.cache.guild!.members.set("2", { userId: "2", roleIds: [], bot: false });
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3"));
  await w.engine.idle();
  assert.equal(w.seen.length, 0);
  assert.equal(w.runs.length, 0);
  const run = w.store.runs.recentRuleRuns(rule.id, 1)[0]!;
  assert.equal(run.outcome, "rejected");
  assert.match(run.error!, /ルールの作成者が持っていません: メッセージの管理/);
  // It counts toward switching the rule off: the problem is the rule's own.
  assert.equal(w.store.rules.getRule(rule.id)!.consecutiveFailures, 1);
});

test("a run that starts late drops the events its owner can no longer see", async () => {
  const timers: Array<{ fn: () => void }> = [];
  const w = world();
  (w.engine.deps as any).setTimer = (fn: () => void) => (timers.push({ fn }), timers.at(-1));
  (w.engine.deps as any).clearTimer = () => {};
  w.admin.save(GUILD, "2", { ...w.definition, trigger: { event: "MESSAGE_CREATE", debounceSeconds: 2 } });
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("11", "3", "701"));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "702"));
  // Before the quiet moment comes, the owner loses the role that showed them #staff.
  w.cache.guild!.members.set("2", { userId: "2", roleIds: [], bot: false });
  timers.at(-1)!.fn();
  await w.engine.idle();
  assert.equal(w.seen.length, 1);
  assert.deepEqual(w.seen[0].batch.map((b: any) => b.event.id), ["702"]);

  // With nothing left it can see, it does not run at all.
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "703"));
  w.cache.guild!.members.set("2", { userId: "2", roleIds: [], bot: false });
  w.cache.guild!.channels.set("10", { ...w.cache.guild!.channels.get("10")!, overwrites: [{ id: "2", type: 1, allow: 0n, deny: P.ViewChannel }] });
  timers.at(-1)!.fn();
  await w.engine.idle();
  assert.equal(w.seen.length, 1);
});

test("later() runs the rule again as TIMER at its time, kept only from runs that went through", async () => {
  const w = world({ t: Date.parse("2026-10-27T10:00:05Z") });
  const rule = w.admin.save(GUILD, "1", w.definition);
  const start = w.now.t;
  w.setCode(() => (w.seen.at(-1).eventName === "TIMER" ? { ok: true, value: null, logs: [] } : (w.seen.at(-1).later(600), { ok: true, value: null, logs: [] })));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "720"));
  await w.engine.idle();
  assert.equal(w.store.timers.countRuleTimers(rule.id), 1);
  // Not yet.
  w.engine.runTimers([GUILD], start + 300_000);
  await w.engine.idle();
  assert.equal(w.seen.length, 1);
  w.engine.runTimers([GUILD], start + 660_000);
  await w.engine.idle();
  assert.equal(w.seen.length, 2);
  assert.equal(w.seen[1].eventName, "TIMER");
  assert.equal(w.seen[1].event.due_at, new Date(start + 600_000).toISOString());
  assert.equal(w.seen[1].event.chain, 1);
  assert.equal(w.seen[1].actor.userId, "1");
  assert.equal(w.store.timers.countRuleTimers(rule.id), 0);
  // A failed run keeps no request.
  w.setCode(() => (w.seen.at(-1).later(600), { ok: false, error: "boom", logs: [] }));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "721"));
  await w.engine.idle();
  assert.equal(w.store.timers.countRuleTimers(rule.id), 0);
  // TIMER is not a trigger to name.
  const { triggerProblems } = await import("../src/rules/triggers.ts");
  assert.match(triggerProblems({ event: "TIMER" }).join(), /later/);
});

test("later() has limits, so a rule cannot keep itself going forever", async () => {
  const w = world({ t: Date.parse("2026-10-27T10:00:05Z") });
  const rule = w.admin.save(GUILD, "1", w.definition);
  // Failures in a row would switch the rule off; each check starts it again.
  const errors = () => (w.store.rules.setRuleEnabled(rule.id, true, null), w.store.runs.recentRuleRuns(rule.id, 1)[0]!.error ?? "");
  for (const seconds of [30, 8 * 24 * 60 * 60, Number.NaN]) {
    w.setCode(() => (w.seen.at(-1).later(seconds), { ok: true, value: null, logs: [] }));
    w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", `73${seconds}`));
    await w.engine.idle();
    assert.match(errors(), /later/);
  }
  w.setCode(() => {
    for (let i = 0; i < 11; i++) w.seen.at(-1).later(600);
    return { ok: true, value: null, logs: [] };
  });
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "740"));
  await w.engine.idle();
  assert.match(errors(), /10回/);
  assert.equal(w.store.timers.countRuleTimers(rule.id), 0);

  // Each TIMER run asks again: the chain stops at its tenth run.
  w.setCode(() => (w.seen.at(-1).later(60), { ok: true, value: null, logs: [] }));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "741"));
  await w.engine.idle();
  let t = w.now.t;
  for (let i = 0; i < 15; i++) {
    t += 61_000;
    w.now.t = t;
    w.engine.sweep();
    w.engine.runTimers([GUILD], t);
    await w.engine.idle();
  }
  const timers = w.seen.filter((b) => b.eventName === "TIMER");
  assert.equal(timers.length, 10);
  assert.equal(timers.at(-1).event.chain, 10);
  assert.match(errors(), /続けて予約できるのは10回/);
  assert.equal(w.store.timers.countRuleTimers(rule.id), 0);

  // At most 100 waiting per rule.
  w.store.timers.addRuleTimers(rule.id, GUILD, null, Array.from({ length: 95 }, () => ({ dueAt: t + 3_600_000, chain: 1 })));
  w.setCode(() => {
    for (let i = 0; i < 6; i++) w.seen.at(-1).later(600);
    return { ok: true, value: null, logs: [] };
  });
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "742"));
  await w.engine.idle();
  assert.match(errors(), /100件/);
  assert.equal(w.store.timers.countRuleTimers(rule.id), 95);
  // Deleting the rule drops what it waits for.
  w.admin.remove(GUILD, "1", rule.id);
  assert.equal(w.store.timers.countRuleTimers(rule.id), 0);
});

test("a TIMER run acts as whoever the run that asked acted as, and a stopped rule's requests are dropped", async () => {
  const w = world({ t: Date.parse("2026-10-27T10:00:05Z") });
  const rule = w.admin.save(GUILD, "1", { ...w.definition, trigger: { event: "MESSAGE_REACTION_ADD" } });
  w.store.timers.addRuleTimers(rule.id, GUILD, "3", [{ dueAt: w.now.t, chain: 1 }]);
  w.engine.runTimers([GUILD], w.now.t + 60_000);
  await w.engine.idle();
  assert.equal(w.seen[0].eventName, "TIMER");
  assert.equal(w.seen[0].actor.userId, "3");
  assert.equal(w.runs[0].actorId, "3");
  w.store.timers.addRuleTimers(rule.id, GUILD, null, [{ dueAt: w.now.t, chain: 1 }]);
  w.store.rules.setRuleEnabled(rule.id, false, "test");
  w.engine.runTimers([GUILD], w.now.t + 120_000);
  await w.engine.idle();
  assert.equal(w.seen.length, 1);
  assert.equal(w.store.timers.countRuleTimers(rule.id), 0);
});

test("later() needs no polling: one timer sleeps until the earliest request and runs it", async () => {
  const sleeps: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const now = { t: Date.parse("2026-10-27T10:00:05Z") };
  const w = world(now, [], {
    guildIds: () => [GUILD],
    setTimer: (fn, ms) => (sleeps.push({ fn, ms, cleared: false }), sleeps.at(-1)),
    clearTimer: (handle) => void ((handle as { cleared: boolean } | null) && ((handle as { cleared: boolean }).cleared = true)),
  });
  w.admin.save(GUILD, "1", w.definition);
  w.setCode(() => (w.seen.at(-1).eventName === "TIMER" ? { ok: true, value: null, logs: [] } : (w.seen.at(-1).later(w.seen.length === 1 ? 600 : 120), { ok: true, value: null, logs: [] })));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "750"));
  await w.engine.idle();
  assert.deepEqual(sleeps.map((s) => [s.ms, s.cleared]), [[600_000, false]]);
  // An earlier request wakes it sooner.
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "751"));
  await w.engine.idle();
  assert.deepEqual(sleeps.map((s) => [s.ms, s.cleared]), [[600_000, true], [120_000, false]]);
  now.t += 120_000;
  sleeps.at(-1)!.fn();
  await w.engine.idle();
  assert.equal(w.seen.filter((b) => b.eventName === "TIMER").length, 1);
  // Then it sleeps until the other one.
  assert.equal(sleeps.at(-1)!.ms, 480_000);
});

test("later() takes a cron expression too, and runs at its next match only, once", async () => {
  // 03:59:30 in Tokyo.
  const w = world({ t: Date.parse("2026-10-22T18:59:30Z") });
  const rule = w.admin.save(GUILD, "1", w.definition);
  w.setCode(() => (w.seen.at(-1).eventName === "TIMER" ? { ok: true, value: null, logs: [] } : (w.seen.at(-1).later("0 4 * * *"), { ok: true, value: null, logs: [] })));
  w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", "760"));
  await w.engine.idle();
  assert.equal(w.store.timers.nextRuleTimerDue([GUILD]), Date.parse("2026-10-22T19:00:00Z"));
  w.now.t = Date.parse("2026-10-22T19:00:00Z");
  w.engine.runTimers([GUILD]);
  await w.engine.idle();
  assert.equal(w.seen.filter((b) => b.eventName === "TIMER").length, 1);
  // Once: nothing waits for the next day.
  assert.equal(w.store.timers.countRuleTimers(rule.id), 0);
  const errors = () => (w.store.rules.setRuleEnabled(rule.id, true, null), w.store.runs.recentRuleRuns(rule.id, 1)[0]!.error ?? "");
  for (const [cron, reason] of [["0 4 30 2 *", /当てはまる日時がありません/], ["* * * * * *", /5つの欄/], ["0 4 1 1 *", /7日より先/]] as const) {
    w.setCode(() => (w.seen.at(-1).later(cron), { ok: true, value: null, logs: [] }));
    w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", `76${cron.length}${cron.at(-3)}`));
    await w.engine.idle();
    assert.match(errors(), reason);
  }
});

test("later() takes ISO 8601 durations and date-times, read in the rule's time zone", async () => {
  const w = world({ t: Date.parse("2026-10-27T10:00:00Z") });
  const rule = w.admin.save(GUILD, "1", w.definition);
  const due = async (when: string) => {
    w.store.rules.setRuleEnabled(rule.id, true, null);
    const before = w.store.timers.countRuleTimers(rule.id);
    w.setCode(() => (w.seen.at(-1).later(when), { ok: true, value: null, logs: [] }));
    w.engine.dispatch("MESSAGE_CREATE", GUILD, message("10", "3", `77${w.seen.length}`));
    await w.engine.idle();
    if (w.store.timers.countRuleTimers(rule.id) === before) return w.store.runs.recentRuleRuns(rule.id, 1)[0]!.error;
    const [timer] = w.store.timers.takeDueRuleTimers(GUILD, Number.MAX_SAFE_INTEGER);
    return new Date(timer!.dueAt).toISOString();
  };
  assert.equal(await due("PT10M"), "2026-10-27T10:10:00.000Z");
  assert.equal(await due("P1DT2H"), "2026-10-28T12:00:00.000Z");
  // No offset: Tokyo time.
  assert.equal(await due("2026-10-28T09:00"), "2026-10-28T00:00:00.000Z");
  assert.equal(await due("2026-10-28T09:00Z"), "2026-10-28T09:00:00.000Z");
  assert.match((await due("PT10S")) ?? "", /1分〜7日/);
  assert.match((await due("P8D")) ?? "", /1分〜7日/);
  assert.match((await due("2026-10-26T09:00+09:00")) ?? "", /今より後/);
  assert.match((await due("2026-13-01")) ?? "", /読めません/);
  assert.match((await due("PXM")) ?? "", /読めません/);
});

test("later() reads the other ISO 8601 forms: week and ordinal dates, basic format, a time alone, intervals and repeats", async () => {
  const { isoNext } = await import("../src/rules/schedule.ts");
  // 19:00 in Tokyo on Tuesday 2026-10-27 (day 300, week 44).
  const now = Date.parse("2026-10-27T10:00:00Z");
  const at = (text: string) => {
    const due = isoNext(text, "Asia/Tokyo", now);
    return due === null ? null : new Date(due).toISOString();
  };
  const nine = "2026-10-28T00:00:00.000Z"; // 09:00 on the 28th in Tokyo
  assert.equal(at("2026-W44-3T09:00"), nine);
  assert.equal(at("2026-301T09:00"), nine);
  assert.equal(at("20261028T0900"), nine);
  assert.equal(at("20261028T000000Z"), nine);
  assert.equal(at("21:30"), "2026-10-27T12:30:00.000Z");
  assert.equal(at("T21:30"), "2026-10-27T12:30:00.000Z");
  assert.equal(at("09:00"), null); // today's 09:00 has passed
  // An interval runs at its start, in any of its forms.
  assert.equal(at("2026-10-28T09:00/PT1H"), nine);
  assert.equal(at("2026-10-28T09:00/2026-10-28T10:00"), nine);
  assert.equal(at("2026-10-28T09:00/10:00"), nine);
  assert.equal(at("PT1H/2026-10-28T10:00"), nine);
  // A repeat runs at its next start only.
  assert.equal(at("R/2026-10-01T09:00/P1D"), nine);
  assert.equal(at("R3/2026-10-26T09:00/P1D"), nine);
  assert.equal(at("R2/2026-10-26T09:00/P1D"), null); // its two starts have passed
  assert.equal(at("R/P1D/2026-10-30T09:00"), nine);
  assert.equal(at("R0/2026-10-28T09:00/P1D"), null);
  assert.throws(() => at("2026-10-28T09:00/PT0S"), /読めません/);
  assert.throws(() => at("R/2026-10-28T09:00"), /読めません/);
  assert.throws(() => at("tomorrow"), /読めません/);
});
