import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";

test("web search is enabled unless WEB_SEARCH is exactly off", (t) => {
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = {
    MASTER_KEY: Buffer.alloc(32).toString("base64"),
    DISCORD_TOKEN: "test",
    DISCORD_APPLICATION_ID: "1",
    WASM_COMPILER_SOCKET: "",
  };

  assert.equal(loadConfig().webSearch, true);
  process.env.WEB_SEARCH = "off";
  assert.equal(loadConfig().webSearch, false);
  for (const value of ["", "on", "OFF", " off ", "false"]) {
    process.env.WEB_SEARCH = value;
    assert.equal(loadConfig().webSearch, true, JSON.stringify(value));
  }
});
