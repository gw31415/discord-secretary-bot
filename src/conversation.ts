import type { APIMessage } from "discord-api-types/v10";
import type { Store, WasmModule } from "./db.ts";
import type { CompilerLanguage, SourceFile } from "./wasm/compiler.ts";
import type { CompileResult, FreshModule } from "./wasm/registry.ts";
import { formatMessage } from "./agent/tools.ts";
import type { WasmTools } from "./agent/tools.ts";
import { imageRefs } from "./agent/images.ts";
import type { ImageRef } from "./agent/images.ts";
import { resolveWebAccess } from "./agent/web.ts";
import { Inbox, ReplyFailed } from "./agent/respond.ts";
import { CLIENT_ERROR, isTransient } from "./agent/retry.ts";
import { ImageBox } from "./agent/attachments.ts";
import type { ImageTools } from "./agent/attachments.ts";
import type { Attachment } from "./plan/types.ts";
import type { RespondInput, RespondResult } from "./agent/respond.ts";
import type { Judgement } from "./agent/judge.ts";
import type { ChooseInput, ReactionChoice } from "./agent/react.ts";
import { CONFIDENCE_THRESHOLD } from "./agent/judge.ts";
import { PROVIDERS, chatModelFor, findChatModel, judgeModelFor, judgeRef } from "./llm/models.ts";
import { llmCoder } from "./agent/coder.ts";
import { decideFor } from "./agent/decide.ts";
import { toUploadable } from "./media.ts";
import type { JudgeModel } from "./llm/models.ts";
import { setupStatus } from "./llm/panel.ts";
import type { Reader, ReadScope } from "./discord/reader.ts";
import type { ContinueRequest, WidenRequest } from "./discord/widen.ts";
import type { ProposeInput } from "./plan/service.ts";
import type { Plan } from "./plan/types.ts";
import { draftOf } from "./plan/types.ts";
import type { Rule, RuleRun } from "./rules/types.ts";
import { SETTINGS_COMMAND_ID } from "./discord/commands.ts";
import { settingsCommand } from "./discord/labels.ts";
import { errorMessage } from "./errors.ts";
import { sentence, truncate } from "./text.ts";

// Conversation mode: wake on a mention, answer messages addressed to the bot,
// and fall asleep after a quiet period. One session per channel (a thread is
// its own channel). Replies use the speaker's key, model and permissions.

export const SESSION_MS = 5 * 60_000;
export const CONTEXT_MESSAGES = 30;
export const MAX_MESSAGES_PER_REPLY = 500;
/** Reactions on bot messages older than this are not taken as answers. */
export const REACTION_REPLY_WINDOW_MS = 24 * 60 * 60_000;
const DISCORD_LIMIT = 2000;

export interface ConversationDeps {
  store: Store;
  selfId: () => string;
  botName: () => string;
  now: () => number;
  /** False turns the web off for everyone, whatever each person chose in /llm. */
  webSearch: boolean;
  fetchBefore: (channelId: string, beforeId: string, limit: number) => Promise<APIMessage[]>;
  /** replyToId is null for follow-up posts, which read as a natural series. */
  /** Posts one message; `files` are PNGs uploaded with it. */
  sendReply: (channelId: string, replyToId: string | null, content: string, files?: Array<{ name: string; data: Buffer }>) => Promise<void>;
  /** Tools that make or fetch images for the reply; none are wired yet. */
  imageTools?: ImageTools;
  sendDm: (userId: string, content: string) => Promise<void>;
  typing: (channelId: string) => Promise<void>;
  makeReader: (scope: ReadScope) => Reader;
  respond: (input: RespondInput) => Promise<RespondResult>;
  judge: (input: { model: JudgeModel; apiKey: string; botName: string; transcript: string[]; message: string }) => Promise<Judgement>;
  /** Puts the bot's reaction on a message. Absent means the bot answers in words only. */
  react?: (channelId: string, messageId: string, emoji: string) => Promise<void>;
  /** The reaction model's choice: words, a reaction, or (for a reaction) nothing. */
  chooseReaction?: (input: ChooseInput) => Promise<ReactionChoice>;
  fetchMessage?: (channelId: string, messageId: string) => Promise<APIMessage>;
  /** Posts an approval dialog for writes. Absent keeps conversations read-only. */
  propose?: (input: ProposeInput) => Promise<Plan>;
  /** Event rules, proposed inside plans. Absent means the agent cannot propose them. */
  rules?: {
    list: (guildId: string, ownerId: string, shareable: Set<string>) => Array<{ rule: Rule; shown: boolean; state?: unknown }>;
    runs: (guildId: string, ownerId: string, ruleId: string, shareable: Set<string>, limit: number) => RuleRun[] | null;
    /** Uploaded Wasm modules, which are the person's own (not the server's). */
    wasm?: {
      list: (ownerId: string) => WasmModule[];
      upload: (ownerId: string, name: string, bytes: Uint8Array) => Promise<{ module: WasmModule; replaced: number }>;
      /** A module the person may run: their own by name, or one from someone in the server by sha256. */
      load: (ownerId: string, guildId: string, ref: string) => Promise<{ module: WebAssembly.Module; name: string; sha256: string }>;
      /** Building from source; absent without the compiler service. */
      compiler?: {
        languages: () => CompilerLanguage[];
        guide: (language: string) => Promise<string>;
        compile: (ownerId: string, language: string, files: SourceFile[], optimize: "size" | "speed") => Promise<CompileResult>;
        fresh: (ownerId: string, ref: string) => FreshModule;
        keep: (ownerId: string, name: string, ref: string) => Promise<{ module: WasmModule; replaced: number }>;
      };
    };
  };
  /** Asks the speaker, with buttons, to let one reply read up to their own permissions. Absent keeps reads to the channel's audience. */
  askWiden?: (input: WidenRequest) => Promise<boolean>;
  /** Asks the speaker whether a reply may go on past its turn limit. */
  askContinue?: (input: ContinueRequest) => Promise<boolean>;
  /** A conversation woke or was extended. */
  onAwake?: () => void;
  log: (message: string, error?: unknown) => void;
}

/** A message from a server channel; the Gateway adds the guild it came from. */
export type GuildMessage = APIMessage & { guild_id: string };

/** MESSAGE_REACTION_ADD, as far as conversations read it. */
export interface ReactionAdd {
  user_id: string;
  channel_id: string;
  message_id: string;
  guild_id?: string;
  message_author_id?: string;
  emoji: { id?: string | null; name?: string | null };
  member?: { nick?: string | null; user?: { username?: string; global_name?: string | null; bot?: boolean } };
}

/** When a message was sent, from its snowflake id. */
function sentAt(id: string): number {
  return Number(BigInt(id) >> 22n) + 1_420_070_400_000;
}

export type Decision =
  | { kind: "ignore" }
  | { kind: "notify-unregistered" }
  | { kind: "reply"; wake: boolean }
  | { kind: "judge"; wake: boolean };

/** The DM to someone who has not set up; with the command's id, /settings is a link that opens it. */
export function setupNotice(settingsCommandId?: string): string {
  return `このBotと話すには、サーバーで ${settingsCommand(settingsCommandId)} を実行して、APIキーと言語モデルを設定してください。`;
}

/**
 * Why a reply could not be made: a 4xx is the key's or the model's, which /settings fixes; anything else in short.
 * A 4xx names the provider and quotes what it said, since one status means different things
 * (Z.AI answers 429 both for a rate limit and for a plan with no balance left).
 */
export function replyFailure(reason: string, settingsCommandId?: string, providerLabel = "LLM"): string {
  if (isTransient(reason)) return "LLMとの通信が切れて答えられませんでした。少し待ってから話しかけてください。";
  const status = CLIENT_ERROR.exec(reason)?.[1];
  if (status) {
    const said = providerMessage(reason.replace(CLIENT_ERROR, ""));
    const quote = said ? `「${truncate(said, 120)}」` : "";
    return `応答を作れませんでした(${providerLabel} のエラー ${status}${quote})。${settingsCommand(settingsCommandId)} のキーとモデルを確かめてください。`;
  }
  return `応答を作れませんでした。${sentence(truncate(reason.trim(), 100))}`;
}

/** The provider's own words from an error body: its JSON `message` or `error` when it sent JSON, else the text. */
function providerMessage(body: string): string {
  const text = body.replace(/^\s*:?\s*/, "").trim();
  try {
    const parsed: unknown = JSON.parse(text);
    const found = messageIn(parsed);
    if (found !== undefined) return found.replace(/\s+/g, " ").trim();
  } catch {
    // Not JSON: the text is the message.
  }
  return text.replace(/\s+/g, " ");
}

function messageIn(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  return messageIn(record.message) ?? messageIn(record.error);
}

interface ChannelContext {
  /** Every recent message, oldest first, so the model can follow the conversation. */
  transcript: string[];
  /** Recent human messages only, the reference for how long and how casual a reply is. */
  styleSamples: string[];
}

const STYLE_SAMPLES = 15;

/**
 * Human messages to imitate. Bots and webhooks are filtered out here, not by
 * instruction, so the bot's own long answers never set the tone.
 */
export function styleSamples(messages: Pick<APIMessage, "author" | "webhook_id" | "content">[]): string[] {
  return messages
    .filter((m) => !m.author.bot && !m.webhook_id && m.content.trim())
    .map((m) => m.content.trim())
    .slice(-STYLE_SAMPLES);
}

/** The context the reply is written in: the messages before it, newest first from the API. */
function contextOf(before: APIMessage[]): ChannelContext {
  return { transcript: before.map(formatMessage).reverse(), styleSamples: styleSamples([...before].reverse()) };
}

/** The Wasm tools as the agent sees them: bound to the speaker, who owns the modules. */
function speakerWasm(wasm: NonNullable<NonNullable<ConversationDeps["rules"]>["wasm"]>, speaker: string, guildId: string): WasmTools {
  const { compiler } = wasm;
  return {
    list: () => wasm.list(speaker),
    upload: (name, bytes) => wasm.upload(speaker, name, bytes),
    load: (ref) => wasm.load(speaker, guildId, ref),
    ...(compiler
      ? {
          compiler: {
            languages: () => compiler.languages(),
            guide: (language) => compiler.guide(language),
            compile: (language, files, optimize) => compiler.compile(speaker, language, files, optimize),
            fresh: (ref) => compiler.fresh(speaker, ref),
            keep: (name, ref) => compiler.keep(speaker, name, ref),
          },
        }
      : {}),
  };
}

/** Splits a reply into posts: first at the model's own breaks, then at Discord's length limit. */
export function splitForDiscord(text: string, limit = DISCORD_LIMIT): string[] {
  return text.split(/^[ \t]*<next>[ \t]*$/m).flatMap((part) => splitByLength(part, limit));
}

function splitByLength(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export class Conversations {
  readonly deps: ConversationDeps;
  /** `${channelId}:${userId}` -> time until which the setup DM is not repeated. */
  readonly #notified = new Map<string, number>();
  /** Per-channel promise chain so messages in one channel are handled in order. */
  readonly #queues = new Map<string, Promise<void>>();
  /** The answer being worked on in each channel, which takes in its speaker's follow-ups and edits. */
  readonly #working = new Map<string, { speaker: string; messageIds: Set<string>; inbox: Inbox }>();

  constructor(deps: ConversationDeps) {
    this.deps = deps;
  }

  /**
   * A mention, including a reply that pings the bot: Discord lists the replied-to
   * author in `mentions` only when the reply's mention is left on.
   */
  isDirect(message: APIMessage): boolean {
    const self = this.deps.selfId();
    return message.mentions.some((u) => u.id === self);
  }

  /** A reply to the bot with its mention turned off: judged like any other message, even while asleep. */
  #quietReply(message: APIMessage): boolean {
    return message.referenced_message?.author.id === this.deps.selfId();
  }

  /** Deterministic triage. Only the "judge" outcome costs an LLM call. */
  decide(message: APIMessage): Decision {
    const { store } = this.deps;
    if (message.author.bot || message.webhook_id) return { kind: "ignore" };
    const direct = this.isDirect(message);
    const conv = store.getConversation(message.channel_id);
    const awake = conv !== undefined && conv.awakeUntil > this.deps.now();
    if (!direct && !awake && !this.#quietReply(message)) return { kind: "ignore" };

    if (!setupStatus(store, message.author.id).complete) {
      // Unregistered speakers are never judged; a mention gets one DM per session.
      if (!direct) return { kind: "ignore" };
      const key = `${message.channel_id}:${message.author.id}`;
      if ((this.#notified.get(key) ?? 0) > this.deps.now()) return { kind: "ignore" };
      return { kind: "notify-unregistered" };
    }
    if (direct) return { kind: "reply", wake: !awake };
    // Judged with the speaker's own key and model, so nobody pays for others' messages.
    return { kind: "judge", wake: !awake };
  }

  handle(message: GuildMessage): Promise<void> {
    const working = this.#working.get(message.channel_id);
    if (working && !message.author.bot && !message.webhook_id && message.author.id === working.speaker) {
      if (working.inbox.deliver(`[追いコメント] ${formatMessage(message)}`)) {
        working.messageIds.add(message.id);
        return Promise.resolve();
      }
    }
    return this.#enqueue(message.channel_id, () => this.#process(message)).catch((e) =>
      this.deps.log(`メッセージ ${message.id} の処理に失敗`, e),
    );
  }

  async #process(message: GuildMessage): Promise<void> {
    const decision = this.decide(message);
    switch (decision.kind) {
      case "ignore":
        return;
      case "notify-unregistered": {
        const conv = this.deps.store.getConversation(message.channel_id);
        const until = Math.max(conv?.awakeUntil ?? 0, this.deps.now() + SESSION_MS);
        this.#notified.set(`${message.channel_id}:${message.author.id}`, until);
        // A refused DM (privacy settings) is ignored by design.
        await this.deps.sendDm(message.author.id, setupNotice(this.deps.store.getMeta(SETTINGS_COMMAND_ID))).catch(() => undefined);
        return;
      }
      case "judge": {
        const context = await this.#context(message);
        if (!(await this.#addressed(context.transcript, message))) return;
        return this.#reply(message, context, decision.wake);
      }
      case "reply":
        return this.#reply(message, await this.#context(message), decision.wake);
    }
  }

  /**
   * An edit to a message the bot is still answering reaches the agent. Edits to
   * anything else are already current wherever history is read.
   */
  edited(message: Pick<APIMessage, "id" | "channel_id"> & Partial<APIMessage>): void {
    const working = this.#working.get(message.channel_id);
    if (!working || !working.messageIds.has(message.id) || message.author?.id !== working.speaker || message.content === undefined) return;
    working.inbox.deliver(`[編集] 次の発言が編集されました。今の内容: ${formatMessage(message as APIMessage)}`);
  }

  async #context(message: GuildMessage): Promise<ChannelContext> {
    return contextOf(await this.deps.fetchBefore(message.channel_id, message.id, CONTEXT_MESSAGES));
  }

  /** Keeps the channel's conversation awake for another session from now. */
  #extend(channelId: string): void {
    const latest = this.deps.store.getConversation(channelId);
    if (latest) this.deps.store.saveConversation({ ...latest, awakeUntil: this.deps.now() + SESSION_MS });
    this.deps.onAwake?.();
  }

  async #addressed(transcript: string[], message: GuildMessage): Promise<boolean> {
    const { store } = this.deps;
    const speaker = message.author.id;
    const found = judgeModelFor(store, speaker, (s) => s.addressee ?? judgeRef(s));
    if (!found) return false; // The speaker's setup broke; stay quiet rather than guess.
    const verdict = await this.deps.judge({
      model: found.model,
      apiKey: found.apiKey,
      botName: this.deps.botName(),
      transcript,
      // The bot's message may be older than the transcript; show what is being answered.
      message: message.referenced_message
        ? `${formatMessage(message)}\n(返信先の発言: ${formatMessage(message.referenced_message)})`
        : formatMessage(message),
    });
    return verdict.addressed && verdict.confidence >= CONFIDENCE_THRESHOLD;
  }

  async #reply(message: GuildMessage, context: ChannelContext, wake: boolean): Promise<void> {
    const { store } = this.deps;
    const speaker = message.author.id;
    const conv = store.getConversation(message.channel_id);
    store.saveConversation({
      channelId: message.channel_id,
      startedBy: wake || !conv ? speaker : conv.startedBy,
      awakeUntil: this.deps.now() + SESSION_MS,
    });
    this.deps.onAwake?.();
    if (await this.#reactInstead(message, context)) {
      this.#extend(message.channel_id);
      return;
    }
    await this.#answer({
      guildId: message.guild_id,
      channelId: message.channel_id,
      replyToId: message.id,
      speaker,
      context,
      target: formatMessage(message),
      // The replied-to message is in the same channel, so its images may be shown here too.
      images: [...imageRefs(message), ...(message.referenced_message ? imageRefs(message.referenced_message) : [])],
      messageIds: [message.id],
      audit: { channelId: message.channel_id, messageId: message.id },
    });

    // Extend the session from the moment the reply went out.
    this.#extend(message.channel_id);
  }

  /** The speaker's reaction model, or without one their judge model (or language model). */
  #reactionModel(userId: string): { model: JudgeModel; apiKey: string; label: string } | null {
    const { store } = this.deps;
    const found = judgeModelFor(store, userId, (s) => s.reaction ?? judgeRef(s));
    return found && { model: found.model, apiKey: found.apiKey, label: `${found.ref.provider}/${found.ref.model}` };
  }

  /** With a reaction model, a message that only needs a reaction gets one instead of words. */
  async #reactInstead(message: GuildMessage, context: ChannelContext): Promise<boolean> {
    const { deps } = this;
    if (!deps.react || !deps.chooseReaction) return false;
    const chooser = this.#reactionModel(message.author.id);
    if (!chooser) return false;
    const choice = await deps.chooseReaction({ model: chooser.model, apiKey: chooser.apiKey, botName: deps.botName(), transcript: context.transcript, message: formatMessage(message), kind: "message" });
    if (choice.action !== "react" || !choice.emoji) return false;
    try {
      await deps.react(message.channel_id, message.id, choice.emoji);
    } catch (e) {
      deps.log(`リアクションに失敗したので文章で返します (${message.id})`, e);
      return false;
    }
    deps.store.audit({ kind: "user", userId: message.author.id, via: "conversation" }, "conversation.react", {
      channelId: message.channel_id,
      messageId: message.id,
      emoji: choice.emoji,
      model: chooser.label,
    });
    return true;
  }

  /**
   * Someone reacted to one of the bot's messages. A reaction can be an answer
   * (an OK to the bot's question), so the reaction model (or the judge model)
   * decides whether the bot goes on; most reactions need nothing.
   */
  reacted(data: ReactionAdd): Promise<void> {
    const self = this.deps.selfId();
    if (data.message_author_id !== self || data.user_id === self || data.member?.user?.bot) return Promise.resolve();
    if (this.deps.now() - sentAt(data.message_id) > REACTION_REPLY_WINDOW_MS) return Promise.resolve();
    const emoji = data.emoji.id ? `:${data.emoji.name}:` : (data.emoji.name ?? "?");
    const name = data.member?.nick ?? data.member?.user?.global_name ?? data.member?.user?.username ?? data.user_id;
    const line = `[リアクション] ${name}(${data.user_id}) がBotの発言 [${data.message_id}] に ${emoji} を付けました`;
    const working = this.#working.get(data.channel_id);
    if (working && working.speaker === data.user_id && working.inbox.deliver(line)) return Promise.resolve();
    return this.#enqueue(data.channel_id, () => this.#processReaction(data, line)).catch((e) =>
      this.deps.log(`リアクション ${data.message_id} の処理に失敗`, e),
    );
  }

  async #processReaction(data: ReactionAdd, line: string): Promise<void> {
    const { deps } = this;
    const { store } = deps;
    const guildId = data.guild_id;
    if (!guildId || !deps.chooseReaction || !deps.fetchMessage) return;
    // Unregistered people get no DM for a reaction; only a mention invites them.
    if (!setupStatus(store, data.user_id).complete) return;
    const chooser = this.#reactionModel(data.user_id);
    if (!chooser) return;
    const [reacted, before] = await Promise.all([deps.fetchMessage(data.channel_id, data.message_id), deps.fetchBefore(data.channel_id, data.message_id, CONTEXT_MESSAGES)]);
    const transcript = [...before.map(formatMessage).reverse(), formatMessage(reacted)];
    const choice = await deps.chooseReaction({ model: chooser.model, apiKey: chooser.apiKey, botName: deps.botName(), transcript, message: line, kind: "reaction" });
    if (choice.action !== "reply") return;

    const conv = store.getConversation(data.channel_id);
    const awake = conv !== undefined && conv.awakeUntil > deps.now();
    store.saveConversation({ channelId: data.channel_id, startedBy: awake ? conv!.startedBy : data.user_id, awakeUntil: deps.now() + SESSION_MS });
    deps.onAwake?.();
    await this.#answer({
      guildId,
      channelId: data.channel_id,
      replyToId: data.message_id,
      speaker: data.user_id,
      context: { transcript, styleSamples: styleSamples([...before].reverse()) },
      target: `${line}。これはその発言への返事(OK・NG・選択など)です。リアクションの意味を発言の内容から読み取り、続きをしてください。`,
      images: [],
      audit: { channelId: data.channel_id, messageId: data.message_id, reaction: line },
    });
    this.#extend(data.channel_id);
  }

  /**
   * The dialog's 修正 button: the agent reworks the plan from the person's
   * instruction, and its new proposal takes over the same dialog.
   */
  revise(input: { plan: Plan; channelId: string; messageId: string; instruction: string }): Promise<void> {
    const { plan } = input;
    const speaker = plan.actor.userId;
    if (!setupStatus(this.deps.store, speaker).complete) {
      return Promise.reject(new Error("/settings の設定が済んでいません"));
    }
    const run = async () => {
      const context = contextOf(await this.deps.fetchBefore(input.channelId, input.messageId, CONTEXT_MESSAGES));
      const current = plan.steps.map(draftOf);
      const name = plan.labels[speaker] ?? speaker;
      await this.#answer({
        guildId: plan.guildId,
        channelId: input.channelId,
        replyToId: input.messageId,
        speaker,
        context,
        target: [
          `[修正依頼] ${name}(${speaker}): 承認待ちの変更案 ${plan.id} を次のとおり直して、propose_plan で出し直してください。`,
          `直してほしいこと: ${input.instruction}`,
          `今の案: ${JSON.stringify(current)}`,
        ].join("\n"),
        images: [],
        replaces: plan.id,
        audit: { channelId: input.channelId, messageId: input.messageId, revises: plan.id },
      });
    };
    return this.#enqueue(input.channelId, run);
  }

  #enqueue(channelId: string, task: () => Promise<void>): Promise<void> {
    const next = (this.#queues.get(channelId) ?? Promise.resolve()).then(task);
    const settled = next.catch(() => undefined);
    this.#queues.set(channelId, settled);
    void settled.finally(() => {
      if (this.#queues.get(channelId) === settled) this.#queues.delete(channelId);
    });
    return next;
  }

  async #answer(input: {
    guildId: string;
    channelId: string;
    replyToId: string;
    speaker: string;
    context: ChannelContext;
    target: string;
    images: ImageRef[];
    replaces?: string;
    /** The messages this answer is for, whose edits it should take in. */
    messageIds?: string[];
    audit: Record<string, unknown>;
  }): Promise<void> {
    const { store } = this.deps;
    const { speaker, channelId } = input;
    const settings = store.getSettings(speaker);
    const ref = settings.response!;
    const model = findChatModel(ref.provider, ref.model)!;
    const apiKey = store.getApiKey(speaker, ref.provider)!;
    const code = chatModelFor(store, speaker, (s) => s.code);
    const codeRef = code?.ref;
    // A coding model whose key was removed falls back to the response model.
    const coder = code ? llmCoder(code.model, code.apiKey) : undefined;
    const web = this.deps.webSearch
      ? resolveWebAccess(settings.web, ref.provider, (p) => store.getApiKey(speaker, p), speaker)
      : null;
    const reader = this.deps.makeReader({ guildId: input.guildId, channelId, speakerId: speaker });
    // Asked only when the agent finds it needs more than the channel's audience may see.
    let widened: "always" | "button" | "refused" | undefined;
    const askWiden = this.deps.askWiden;
    const widen = askWiden
      ? async (reason: string) => {
          if (store.getSettings(speaker).readScope === "always") {
            widened = "always";
            return true;
          }
          const allowed = await askWiden({ channelId, replyToId: input.replyToId, speakerId: speaker, reason });
          widened = allowed ? "button" : "refused";
          return allowed;
        }
      : undefined;

    await this.deps.typing(channelId).catch(() => undefined);
    const keepTyping = () => setInterval(() => void this.deps.typing(channelId).catch(() => undefined), 8000);
    let typing = keepTyping();
    let typingStopped = false;
    const inbox = new Inbox();
    this.#working.set(channelId, { speaker, messageIds: new Set(input.messageIds ?? []), inbox });
    // The first post answers the message; the rest follow it as a series.
    let replyTo: string | null = input.replyToId;
    const images = new ImageBox();
    // Images go with the last part; a reply that is only images still gets posted.
    const post = async (content: string, files: Attachment[] = []) => {
      const parts = splitForDiscord(content);
      if (parts.length === 0 && files.length > 0) parts.push("");
      const converted = await toUploadable(files.map((f) => ({ name: f.name, data: Buffer.from(f.data, "base64") })));
      for (const [i, part] of parts.entries()) {
        const uploads = i === parts.length - 1 ? converted : [];
        await this.deps.sendReply(channelId, replyTo, part, uploads.length > 0 ? uploads : undefined);
        replyTo = null;
      }
    };
    let progress = 0;
    let text: string;
    let detail: Record<string, unknown> = { ...input.audit, model: `${ref.provider}/${ref.model}`, ...(coder ? { codeModel: `${codeRef!.provider}/${codeRef!.model}` } : {}), web: web?.kind ?? null };
    try {
      const result = await this.deps.respond({
        model,
        apiKey,
        reader,
        botName: this.deps.botName(),
        transcript: input.context.transcript,
        styleSamples: input.context.styleSamples,
        target: input.target,
        images: input.images,
        web,
        inbox,
        coder,
        decide: decideFor(store, speaker),
        ...(this.deps.react ? { react: (emoji: string) => this.deps.react!(channelId, input.replyToId, emoji) } : {}),
        widen,
        ...(this.deps.askContinue ? { askContinue: (turns: number) => this.deps.askContinue!({ channelId, replyToId: input.replyToId, speakerId: speaker, turns }) } : {}),
        onProgress: async (content) => {
          await post(content);
          // Restarted so the next tick comes a full interval after this one, not right on top of it.
          if (!typingStopped) {
            clearInterval(typing);
            typing = keepTyping();
          }
          await this.deps.typing(channelId).catch(() => undefined);
        },
        propose: this.deps.propose
          ? async (drafts, code, rules) => {
              const plan = await this.deps.propose!({
                guildId: input.guildId,
                channelId,
                replyToId: input.replyToId,
                actorId: speaker,
                drafts,
                shareable: reader.shareable(),
                ...(code ? { code } : {}),
                ...(input.replaces ? { replaces: input.replaces } : {}),
                ...(rules ? { rules, reader, request: input.target } : {}),
                images: images.all(),
              });
              images.take(Object.keys(plan.attachments ?? {}));
              return plan;
            }
          : undefined,
        attachments: images,
        ...(this.deps.imageTools ? { imageTools: this.deps.imageTools } : {}),
        rules: this.deps.rules
          ? {
              list: () => this.deps.rules!.list(input.guildId, speaker, reader.shareable()),
              runs: (ruleId, limit) => this.deps.rules!.runs(input.guildId, speaker, ruleId, reader.shareable(), limit),
              ...(this.deps.rules.wasm ? { wasm: speakerWasm(this.deps.rules.wasm, speaker, input.guildId) } : {}),
            }
          : undefined,
      });
      progress = result.progress;
      // A reaction alone is an answer.
      text = result.text || (progress > 0 || result.reactions?.length || images.forReply().length > 0 ? "" : "うまく答えを作れませんでした。言い方を変えてもう一度聞いてください。");
      detail = { ...detail, ...(result.reactions?.length ? { reactions: result.reactions } : {}), progress: result.progress, turns: result.turns, toolCalls: result.toolCalls, ...(result.toolErrors?.length ? { toolErrors: result.toolErrors } : {}), ...(result.retries ? { retries: result.retries } : {}), messagesRead: reader.messagesRead };
    } catch (e) {
      const reason = errorMessage(e);
      this.deps.log(`応答の生成に失敗 (${input.replyToId})`, e);
      text = replyFailure(reason, store.getMeta(SETTINGS_COMMAND_ID), PROVIDERS[ref.provider].label);
      detail = {
        ...detail,
        error: reason.slice(0, 500),
        ...(e instanceof ReplyFailed ? { turns: e.turns, toolCalls: e.toolCalls, retries: e.retries } : {}),
      };
    } finally {
      typingStopped = true;
      clearInterval(typing);
      if (this.#working.get(channelId)?.inbox === inbox) this.#working.delete(channelId);
    }

    if (widened) detail = { ...detail, widened };
    const attached = images.forReply();
    if (attached.length > 0) detail = { ...detail, images: attached.map((a) => a.name) };
    await post(text, attached);
    store.audit({ kind: "user", userId: speaker, via: "conversation" }, "conversation.reply", detail);
  }

  sweep(): void {
    const now = this.deps.now();
    this.deps.store.deleteExpiredConversations(now);
    for (const [key, until] of this.#notified) if (until <= now) this.#notified.delete(key);
  }
}
