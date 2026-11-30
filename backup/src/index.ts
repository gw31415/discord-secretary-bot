// Off-site backup for the bot. One Worker ties together the database copies
// and each .env with its secret values blanked (R2), and the secret values
// themselves (Secrets Store: DISCORD_TOKEN, MASTER_KEY of each environment).
//
//   PUT /db/<env>?commit=<sha>  UPLOAD_TOKEN   store a gzipped SQLite copy
//   PUT /env/<env>/template     UPLOAD_TOKEN   store the .env with secret values blanked
//   GET /env/<env>/digest       UPLOAD_TOKEN   SHA-256 of the rebuilt .env (drift check)
//   GET /db/<env>               RESTORE_TOKEN  list stored copies, newest first
//   GET /db/<env>/latest        RESTORE_TOKEN  newest copy
//   GET /db/<env>/<name>        RESTORE_TOKEN  one copy
//   GET /env/<env>              RESTORE_TOKEN  the .env, secrets filled back in
//
// RESTORE_TOKEN holds a random value that nobody keeps. `deploy/backup restore`
// sets a one-off value in the Secrets Store and replaces it again afterwards.
import { env } from "cloudflare:workers";
import layout from "../secrets.json" with { type: "json" };

type Name = "prod" | "dev";
const isName = (s: string | undefined): s is Name => (layout.envs as string[]).includes(s ?? "");

const NAME_RE = /^[0-9TZ-]+-[0-9a-f]{7,40}\.db\.gz$/;
const LINE_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

async function secret(binding: string): Promise<string> {
	const b = (env as unknown as Record<string, SecretsStoreSecret | undefined>)[binding];
	try {
		return (await b?.get()) ?? "";
	} catch {
		return "";
	}
}

async function authorized(req: Request, binding: "UPLOAD_TOKEN" | "RESTORE_TOKEN"): Promise<boolean> {
	const got = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
	const want = await secret(binding);
	if (!want || !got) return false;
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(got)),
		crypto.subtle.digest("SHA-256", enc.encode(want)),
	]);
	return crypto.subtle.timingSafeEqual(a, b);
}

async function sha256(text: string): Promise<string> {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const text = (body: string, status = 200) =>
	new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

const templateKey = (name: Name) => `${name}/env.template`;

// The .env as it was on the server: the template from R2 with each secret
// line filled from the Secrets Store. null when something is missing.
async function rebuildEnv(name: Name): Promise<string | null> {
	const obj = await env.BACKUPS.get(templateKey(name));
	if (!obj) return null;
	const lines = (await obj.text()).split("\n");
	for (const [i, line] of lines.entries()) {
		const m = LINE_RE.exec(line);
		if (!m || !layout.envSecrets.includes(m[1]!)) continue;
		const value = await secret(`${name.toUpperCase()}_${m[1]}`);
		if (!value) return null;
		lines[i] = `${m[1]}=${value}`;
	}
	return lines.join("\n");
}

async function listCopies(name: Name): Promise<R2Object[]> {
	const out: R2Object[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.BACKUPS.list({ prefix: `${name}/db/`, cursor });
		out.push(...page.objects);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return out.sort((a, b) => (a.key < b.key ? 1 : -1));
}

async function sendCopy(key: string): Promise<Response> {
	const obj = await env.BACKUPS.get(key);
	if (!obj) return text("not found\n", 404);
	return new Response(obj.body, {
		headers: {
			"content-type": "application/gzip",
			"content-disposition": `attachment; filename="${key.split("/").pop()}"`,
			etag: obj.httpEtag,
		},
	});
}

export default {
	async fetch(req) {
		const url = new URL(req.url);
		const parts = url.pathname.split("/").filter(Boolean);
		const [kind, which, rest] = parts;
		if (!isName(which)) return text("not found\n", 404);
		const name = which;

		if (req.method === "PUT") {
			if (!(await authorized(req, "UPLOAD_TOKEN"))) return text("unauthorized\n", 401);
			if (kind === "db" && parts.length === 2) {
				const commit = url.searchParams.get("commit") ?? "";
				if (!/^[0-9a-f]{7,40}$/.test(commit)) return text("commit= is required\n", 400);
				if (!req.body) return text("empty body\n", 400);
				const stamp = new Date().toISOString().replace(/[:.]/g, "-");
				const key = `${name}/db/${stamp}-${commit}.db.gz`;
				await env.BACKUPS.put(key, req.body, {
					httpMetadata: { contentType: "application/gzip" },
					customMetadata: { commit },
				});
				return text(`${key}\n`, 201);
			}
			if (kind === "env" && rest === "template" && parts.length === 3) {
				const body = await req.text();
				// Never let a secret value into R2.
				for (const line of body.split("\n")) {
					const m = LINE_RE.exec(line);
					if (m && layout.envSecrets.includes(m[1]!) && m[2] !== "")
						return text(`${m[1]} must be blank in the template\n`, 400);
				}
				await env.BACKUPS.put(templateKey(name), body, {
					httpMetadata: { contentType: "text/plain; charset=utf-8" },
				});
				return text(`${templateKey(name)}\n`, 201);
			}
			return text("not found\n", 404);
		}

		if (req.method !== "GET") return text("method not allowed\n", 405);

		if (kind === "env" && rest === "digest" && parts.length === 3) {
			if (!(await authorized(req, "UPLOAD_TOKEN"))) return text("unauthorized\n", 401);
			const value = await rebuildEnv(name);
			return value === null ? text("incomplete\n", 404) : text(`${await sha256(value)}\n`);
		}

		if (!(await authorized(req, "RESTORE_TOKEN"))) return text("unauthorized\n", 401);

		if (kind === "env" && parts.length === 2) {
			const value = await rebuildEnv(name);
			return value === null ? text("incomplete\n", 404) : text(value);
		}

		if (kind === "db" && parts.length === 2) {
			const copies = await listCopies(name);
			return text(copies.map((o) => `${o.key.split("/").pop()}\t${o.size}`).join("\n") + "\n");
		}

		if (kind === "db" && parts.length === 3 && rest) {
			if (rest === "latest") {
				const [newest] = await listCopies(name);
				return newest ? sendCopy(newest.key) : text("no copies\n", 404);
			}
			if (NAME_RE.test(rest)) return sendCopy(`${name}/db/${rest}`);
		}

		return text("not found\n", 404);
	},
} satisfies ExportedHandler;
