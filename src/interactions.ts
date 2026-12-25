import type { API } from "@discordjs/core";
import { InteractionType } from "discord-api-types/v10";
import type { APIInteraction } from "discord-api-types/v10";
import type { Store } from "./db.ts";
import { modalValue } from "./discord/modal.ts";
import { WEB_TOOLS, webToolAvailable } from "./agent/web.ts";
import { findModel, judgesOnly, KEY_PROVIDERS, PROVIDERS } from "./llm/models.ts";
import { keyModal, parseCustomId, readScopeLabel, renderPanel, roleLabel, typedModelId, typedModelModal } from "./llm/panel.ts";
import type { ModelRole, PanelPage } from "./llm/panel.ts";
import { asUpdate, replyEphemeral, selectedValues, userIdOf } from "./discord/respond.ts";
import type { ProviderId } from "./llm/models.ts";

type InteractionStores = Pick<Store, "settings" | "log">;

// Interactions arrive over the Gateway (no HTTP endpoint). Each must be answered
// within 3 seconds; everything here is a local DB operation, so no defer is needed.

function panelUpdate(store: InteractionStores, userId: string, notice: string | undefined, page: PanelPage) {
  return asUpdate(renderPanel(store.settings, userId, notice, page));
}

/** A press on a control this bot no longer draws: the screen is older than the bot. */
const STALE = "この画面は古くなっています。開き直してください。";

/** A model by the name the panel's menus show; one without a name (as on OpenRouter) by its id. */
function modelName(role: ModelRole, provider: ProviderId, model: string): string {
  return findModel(role, provider, model)?.name || model;
}

/** The language and judge models are the basics; the rest override them for one use. */
function pageOf(role: ModelRole): PanelPage {
  return role === "response" || role === "judge" ? "models" : "roles";
}

// LLM settings belong to the person, not the server, so the panel is the same in every server.
export async function handleInteraction(api: API, store: InteractionStores, interaction: APIInteraction): Promise<void> {
  const userId = userIdOf(interaction);
  if (!userId) return;
  const actor = { kind: "user" as const, userId, via: "panel" as const };

  if (interaction.type === InteractionType.ApplicationCommand && interaction.data.name === "settings") {
    await api.interactions.reply(interaction.id, interaction.token, renderPanel(store.settings, userId));
    return;
  }

  if (interaction.type === InteractionType.MessageComponent) {
    const values = selectedValues(interaction);
    const action = parseCustomId(interaction.data.custom_id, values);
    if (!action) {
      await replyEphemeral(api, interaction, STALE);
      return;
    }
    switch (action.kind) {
      case "page":
        await api.interactions.updateMessage(interaction.id, interaction.token, panelUpdate(store, userId, undefined, action.page));
        return;
      case "openKeyModal":
        await api.interactions.createModal(interaction.id, interaction.token, keyModal(action.provider));
        return;
      case "deleteKey": {
        store.settings.deleteApiKey(userId, action.provider);
        store.log.audit(actor, "llm.key.delete", { provider: action.provider });
        await api.interactions.updateMessage(
          interaction.id,
          interaction.token,
          panelUpdate(store, userId, `${KEY_PROVIDERS[action.provider].label}のキーを削除しました`, "keys"),
        );
        return;
      }
      case "selectModel": {
        const hasKey = store.settings.listKeys(userId).some((k) => k.provider === action.provider);
        let notice: string;
        if (hasKey) {
          store.settings.setModel(userId, action.role, { provider: action.provider, model: action.model });
          store.log.audit(actor, "llm.model.set", { role: action.role, provider: action.provider, model: action.model });
          notice = `${roleLabel(action.role)}モデルを ${modelName(action.role, action.provider, action.model)} にしました`;
        } else {
          notice = `${PROVIDERS[action.provider].label}のキーが登録されていません`;
        }
        await api.interactions.updateMessage(interaction.id, interaction.token, panelUpdate(store, userId, notice, pageOf(action.role)));
        return;
      }
      case "clearModel": {
        store.settings.setModel(userId, action.role, null);
        store.log.audit(actor, "llm.model.set", { role: action.role, provider: null, model: null });
        const notice = { judge: "判定には言語モデルを使います", addressee: "宛先の判定には判定モデルを使います", code: "コードは言語モデルが書きます", reaction: "リアクションは判定モデルが選びます" }[action.role];
        await api.interactions.updateMessage(interaction.id, interaction.token, panelUpdate(store, userId, notice, pageOf(action.role)));
        return;
      }
      case "openTypedModelModal": {
        const current = store.settings.getSettings(userId)[action.role];
        await api.interactions.createModal(interaction.id, interaction.token, typedModelModal(action.role, current?.provider === "openrouter" ? current.model : undefined));
        return;
      }
      case "selectWeb": {
        if (!webToolAvailable(action.tool, userId)) {
          await api.interactions.updateMessage(interaction.id, interaction.token, panelUpdate(store, userId, "このWebツールは使えません", "lookup"));
          return;
        }
        store.settings.setWebTool(userId, action.tool);
        store.log.audit(actor, "llm.web.set", { tool: action.tool });
        await api.interactions.updateMessage(
          interaction.id,
          interaction.token,
          panelUpdate(store, userId, `Webツールを「${WEB_TOOLS[action.tool].label}」にしました`, "lookup"),
        );
        return;
      }
      case "selectReadScope": {
        store.settings.setReadScope(userId, action.scope);
        store.log.audit(actor, "llm.read_scope.set", { scope: action.scope });
        await api.interactions.updateMessage(
          interaction.id,
          interaction.token,
          panelUpdate(store, userId, `読み取りの範囲を「${readScopeLabel(action.scope)}」にしました`, "lookup"),
        );
        return;
      }
      default:
        return;
    }
  }

  if (interaction.type === InteractionType.ModalSubmit) {
    const action = parseCustomId(interaction.data.custom_id);
    if (action?.kind === "submitTypedModel") {
      const model = typedModelId(action.role, modalValue(interaction, "model") ?? "");
      let notice: string;
      if (!store.settings.listKeys(userId).some((k) => k.provider === "openrouter")) {
        notice = "OpenRouterのキーが登録されていません";
      } else if (!findModel(action.role, "openrouter", model)) {
        notice = `OpenRouterに「${model.slice(0, 90)}」という${judgesOnly(action.role) ? "" : "会話用の"}モデルは見つかりません。openrouter.ai/models のIDを確かめてください`;
      } else {
        store.settings.setModel(userId, action.role, { provider: "openrouter", model });
        store.log.audit(actor, "llm.model.set", { role: action.role, provider: "openrouter", model });
        notice = `${roleLabel(action.role)}モデルを ${modelName(action.role, "openrouter", model)} にしました`;
      }
      await api.interactions.updateMessage(interaction.id, interaction.token, panelUpdate(store, userId, notice, pageOf(action.role)));
      return;
    }
    if (action?.kind !== "submitKey") {
      await replyEphemeral(api, interaction, STALE);
      return;
    }
    const key = modalValue(interaction, "key")?.trim();
    if (!key) {
      await replyEphemeral(api, interaction, "処理できませんでした。もう一度試してください。");
      return;
    }
    store.settings.setApiKey(userId, action.provider, key);
    store.log.audit(actor, "llm.key.set", { provider: action.provider }); // never the key itself
    await api.interactions.updateMessage(
      interaction.id,
      interaction.token,
      panelUpdate(store, userId, `${KEY_PROVIDERS[action.provider].label}のキーを保存しました`, "keys"),
    );
  }
}
