// Off-site backup for the bot: one Worker ties the database copies (R2) and
// each environment's .env (Worker secrets) together.
//
//   PUT /db/<env>?commit=<sha>  UPLOAD_TOKEN   store a gzipped SQLite copy
//   GET /env/<env>/digest       UPLOAD_TOKEN   SHA-256 of the stored .env (drift check)
//   GET /db/<env>               RESTORE_TOKEN  list stored copies, newest first
//   GET /db/<env>/latest        RESTORE_TOKEN  newest copy
//   GET /db/<env>/<name>        RESTORE_TOKEN  one copy
//   GET /env/<env>              RESTORE_TOKEN  the stored .env
//
// RESTORE_TOKEN is set to a random value that nobody keeps. To restore, set a
// new one with `cf workers secrets update` (needs the Cloudflare login) and use it.
import { env } from "cloudflare:workers";

const ENVS = { prod: () => env.PROD_ENV, dev: () => env.DEV_ENV } as const;
type Name = keyof typeof ENVS;

const NAME_RE = /^[0-9TZ-]+-[0-9a-f]{7,40}\.db\.gz$/;

async function authorized(req: Request, secret: string): Promise<boolean> {
	const got = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
	if (!secret || !got) return false;
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(got)),
		crypto.subtle.digest("SHA-256", enc.encode(secret)),
	]);
	return crypto.subtle.timingSafeEqual(a, b);
}

async function sha256(text: string): Promise<string> {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const text = (body: string, status = 200) =>
	new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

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
		const parts = new URL(req.url).pathname.split("/").filter(Boolean);
		const [kind, which, rest] = parts;
		if (parts.length < 2 || !(which in ENVS)) return text("not found\n", 404);
		const name = which as Name;

		if (req.method === "PUT" && kind === "db" && parts.length === 2) {
			if (!(await authorized(req, env.UPLOAD_TOKEN))) return text("unauthorized\n", 401);
			const commit = new URL(req.url).searchParams.get("commit") ?? "";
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

		if (req.method !== "GET") return text("method not allowed\n", 405);

		if (kind === "env" && rest === "digest" && parts.length === 3) {
			if (!(await authorized(req, env.UPLOAD_TOKEN))) return text("unauthorized\n", 401);
			const value = ENVS[name]();
			return value ? text(`${await sha256(value)}\n`) : text("not set\n", 404);
		}

		if (!(await authorized(req, env.RESTORE_TOKEN))) return text("unauthorized\n", 401);

		if (kind === "env" && parts.length === 2) {
			const value = ENVS[name]();
			return value ? text(value) : text("not set\n", 404);
		}

		if (kind === "db" && parts.length === 2) {
			const copies = await listCopies(name);
			return text(copies.map((o) => `${o.key.split("/").pop()}\t${o.size}`).join("\n") + "\n");
		}

		if (kind === "db" && parts.length === 3) {
			if (rest === "latest") {
				const [newest] = await listCopies(name);
				return newest ? sendCopy(newest.key) : text("no copies\n", 404);
			}
			if (NAME_RE.test(rest)) return sendCopy(`${name}/db/${rest}`);
		}

		return text("not found\n", 404);
	},
} satisfies ExportedHandler;
