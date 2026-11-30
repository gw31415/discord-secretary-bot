import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import layout from "./secrets.json" with { type: "json" };

// The backup unit. This one Worker binds the R2 bucket (database copies and
// each .env with its secret values left out) and the Secrets Store secrets
// (DISCORD_TOKEN, MASTER_KEY of each environment, and the two access tokens).
// See ../deploy/backup.
const store = (name: string) =>
	bindings.secretsStoreSecret({ storeId: layout.storeId, secretName: `${layout.prefix}_${name}` });

export default defineConfig({
	worker: {
		name: "discord-secretary-bot-backup",
		compatibilityDate: "2026-10-23",
		entrypoint,
		env: {
			BACKUPS: bindings.r2({ name: "discord-secretary-bot-backup" }),
			// PROD_MASTER_KEY, PROD_DISCORD_TOKEN, DEV_MASTER_KEY, ...
			...Object.fromEntries(
				layout.envs.flatMap((e) =>
					layout.envSecrets.map((k) => [`${e.toUpperCase()}_${k}`, store(`${e}_${k}`)]),
				),
			),
			// The server's upload credential (also kept in /etc/discord-secretary-bot/backup-token).
			UPLOAD_TOKEN: store("UPLOAD_TOKEN"),
			// Random and not kept anywhere; replaced only while restoring.
			RESTORE_TOKEN: store("RESTORE_TOKEN"),
		},
	},
});
