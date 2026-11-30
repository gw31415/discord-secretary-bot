import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The backup unit: the R2 bucket for database copies and the secrets for each
// environment's .env belong to this one Worker. See ../deploy/backup.
export default defineConfig({
	worker: {
		name: "discord-secretary-bot-backup",
		compatibilityDate: "2026-10-23",
		entrypoint,
		env: {
			BACKUPS: bindings.r2({ name: "discord-secretary-bot-backup" }),
			// The whole .env of each environment (DISCORD_TOKEN, MASTER_KEY, ...).
			PROD_ENV: bindings.secret(),
			DEV_ENV: bindings.secret(),
			// The server's upload credential (also kept in /etc/discord-secretary-bot/backup-token).
			UPLOAD_TOKEN: bindings.secret(),
			// Random and not kept anywhere; replace it when you need to restore.
			RESTORE_TOKEN: bindings.secret(),
		},
	},
});
