import test from "node:test";
import assert from "node:assert/strict";
import { budget, findChatModel, selectableModels } from "../src/llm/models.ts";

for (const id of ["claude-sonnet-5-6", "claude-opus-5-6"]) {
  test(id + " uses adaptive thinking with room for a summary", () => {
    const model = findChatModel("anthropic", id);
    assert.ok(model);
    assert.ok(selectableModels("anthropic", "response").some(m => m.id === id));
    assert.equal(model.thinkingLevelMap?.off, null);
    assert.deepEqual(budget(model, { thinking: 3000, plain: 600 }), { reasoning: "low", maxTokens: 3000 });
  });
}
