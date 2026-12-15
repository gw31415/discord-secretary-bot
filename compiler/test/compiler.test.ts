import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadLanguages, parseCompileRequest, RequestError } from "wasmsandbox/compiler";

const LANGUAGES = fileURLToPath(new URL("../languages/", import.meta.url));

test("reads every language directory", () => {
  const languages = loadLanguages(LANGUAGES);
  assert.deepEqual([...languages.keys()], ["c", "go", "moonbit", "nim", "python", "rust", "zig"]);
  for (const l of languages.values()) {
    assert.ok(l.abi.includes("secretary/1"), l.id);
    assert.match(l.fingerprint, /^[0-9a-f]{16}$/);
    assert.ok(l.entry.every((e) => l.paths.test(e)));
  }
});

test("requests carry source files only, at the paths the language allows", () => {
  const languages = loadLanguages(LANGUAGES);
  const ok = (language: string, ...paths: string[]) => parseCompileRequest({ language, files: paths.map((path) => ({ path, content: "x" })) }, languages);
  const refused = (language: string, ...paths: string[]) => assert.throws(() => ok(language, ...paths), RequestError, paths.join(","));
  assert.equal(ok("rust", "src/main.rs", "src/util/mod.rs").optimize, "size");
  assert.equal(ok("go", "main.go", "util/strings.go").files.length, 2);
  assert.equal(ok("c", "main.cpp", "lib/thing.h").abi, "secretary/1");
  // Build settings and anything that runs while building.
  refused("rust", "src/main.rs", "Cargo.toml");
  refused("rust", "src/main.rs", "build.rs");
  refused("rust", "src/main.rs", ".cargo/config.toml");
  refused("go", "main.go", "go.mod");
  refused("c", "main.c", "Makefile");
  // Ways out of the job directory.
  refused("c", "main.c", "../main.c");
  refused("c", "/etc/main.c");
  refused("go", "main.go", "a/../../b.go");
  // The entry is required.
  refused("rust", "src/lib.rs");
  assert.throws(() => parseCompileRequest({ language: "cobol", files: [] }, languages), /cobol/);
  assert.throws(() => parseCompileRequest({ language: "c", files: [{ path: "main.c", content: "x".repeat(300 * 1024) }] }, languages), /256KB/);
  assert.throws(() => parseCompileRequest({ language: "c", files: [{ path: "main.c", content: "" }, { path: "main.c", content: "" }] }, languages), /二度/);
  assert.throws(() => parseCompileRequest({ language: "c", abi: "secretary/9", files: [{ path: "main.c", content: "" }] }, languages), /abi/);
});
