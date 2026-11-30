// Create or update Secrets Store secrets without putting a value on a command
// line: node sync-secrets.mjs <values.json>, where values.json maps a suffix
// (e.g. "prod_MASTER_KEY", "RESTORE_TOKEN") to its value. Each secret is
// named "<prefix>_<suffix>" (see secrets.json). Needs the cf login.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const layout = JSON.parse(readFileSync(join(here, "secrets.json"), "utf8"));
const values = JSON.parse(readFileSync(process.argv[2], "utf8"));

const cf = (...args) =>
	execFileSync("npx", ["--no-install", "cf", ...args], {
		cwd: here,
		encoding: "utf8",
		// cf prints result_info on stderr; it is part of the thrown error on failure.
		stdio: ["ignore", "pipe", "pipe"],
	});
// List output is a "result_info: ..." line followed by a JSON array.
const parseList = (out) => JSON.parse(out.slice(out.indexOf("[")));

const existing = new Map(
	parseList(
		cf("secrets-store", "secrets", "list", "--store-id", layout.storeId, "--search", layout.prefix, "--per-page", "100"),
	).map((s) => [s.name, s.id]),
);

const dir = mkdtempSync(join(tmpdir(), "dsb-secrets-"));
try {
	for (const [suffix, value] of Object.entries(values)) {
		const name = `${layout.prefix}_${suffix}`;
		if (typeof value !== "string" || value === "") throw new Error(`${name}: empty value`);
		const body = join(dir, "body.json");
		const id = existing.get(name);
		if (id) {
			writeFileSync(body, JSON.stringify({ value }), { mode: 0o600 });
			cf("secrets-store", "secrets", "edit", id, "--store-id", layout.storeId, "--body", `@${body}`);
		} else {
			const comment = "discord-secretary-bot backup (deploy/backup)";
			writeFileSync(body, JSON.stringify([{ name, value, scopes: ["workers"], comment }]), { mode: 0o600 });
			cf("secrets-store", "secrets", "create", layout.storeId, "--body", `@${body}`);
		}
		rmSync(body);
		console.log(`${id ? "updated" : "created"} ${name}`);
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
