import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store } from "../src/agent/store.js";
import { validateConfig } from "../src/agent/config.js";
import { handleHook } from "../src/agent/hooks.js";

// recall のたびに Loom へ送る workspace.repo の検査。git remote の URL に入った資格情報が
// 一字でも送信本文に残らないこと、そして同じ保存庫は同じキーになることを確かめる。
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function fixture() {
	const home = mkdtempSync(join(tmpdir(), "loom-workspace-repo-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
	const store = new Store(home, validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" })); cleanup.push(() => store.close());
	const transcript = join(home, "session.jsonl"); writeFileSync(transcript, "");
	const bodies: string[] = [];
	const fetcher = (async (url, init) => {
		if (new URL(String(url)).pathname === "/retrieve") bodies.push(init!.body as string);
		return Response.json({ candidate_lines: [], candidates: [] });
	}) as typeof fetch;
	let n = 0;
	/** origin を remote に持つ git 作業ディレクトリを作る (remote が null なら origin なし)。 */
	const repo = (remote: string | null) => {
		const dir = join(home, `repo-${n++}`); mkdirSync(dir);
		execFileSync("git", ["init", "-q"], { cwd: dir });
		if (remote !== null) execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
		return dir;
	};
	let prompts = 0;
	/** cwd で 1 プロンプトを送り、そのとき /retrieve に出た本文を返す。 */
	const send = async (cwd: string | undefined) => {
		const prompt = `prompt ${prompts++}`;
		const input = { session_id: `session-${prompt}`, transcript_path: transcript, hook_event_name: "UserPromptSubmit", prompt,
			...(cwd === undefined ? {} : { cwd }) };
		await handleHook(store, input, fetcher);
		// 同時に送ったプロンプトの本文が混ざらないよう、プロンプトの文で自分の本文を探す。
		const mine = bodies.filter(body => JSON.parse(body).text === prompt);
		expect(mine).toHaveLength(1);
		return mine[0]!;
	};
	const sent = async (remote: string | null) => {
		const body = await send(repo(remote));
		return { raw: body, workspace: JSON.parse(body).workspace as { repo: string } | undefined };
	};
	return { home, repo, send, sent };
}

const SECRET = "ghp_SECRETtoken0123456789abcdef";

describe("workspace.repo sent with each recall", () => {
	// 正常: 資格情報のない 3 表記は、どれも同じ host/path キーになる。
	it.each([
		["https://github.com/acme/widgets.git"],
		["git@github.com:acme/widgets.git"],
		["ssh://git@github.com/acme/widgets.git"],
		["https://github.com/acme/widgets"],
	])("sends only host and path for %s", async (remote) => {
		const f = fixture();
		expect((await f.sent(remote)).workspace).toEqual({ repo: "github.com/acme/widgets" });
	});

	// 権限 (資格情報): URL のどこに入っても送らない。保存庫キーは残す。
	it.each([
		[`https://github.com/acme/widgets.git?token=${SECRET}`, "query"],
		[`https://github.com/acme/widgets.git#${SECRET}`, "fragment"],
		[`HTTPS://user:${SECRET}@github.com/acme/widgets.git`, "uppercase scheme with user and token"],
		[`Http://${SECRET}@github.com/acme/widgets.git`, "mixed-case scheme with a bare token"],
		[`https://user:${SECRET}@github.com/acme/widgets.git`, "lowercase scheme with user and token"],
		[`ssh://git:${SECRET}@github.com/acme/widgets.git`, "ssh:// with a password"],
		[`git+ssh://git:${SECRET}@github.com:2222/acme/widgets.git`, "git+ssh:// with a password and port"],
		[`git:${SECRET}@github.com:acme/widgets.git`, "scp form with a password"],
		[`git@github.com:acme/widgets.git?token=${SECRET}`, "scp form with a query"],
	])("drops credentials in %s (%s)", async (remote) => {
		const f = fixture(); const { raw, workspace } = await f.sent(remote);
		expect(raw).not.toContain(SECRET);
		expect(raw).not.toMatch(/token|user:|git:/i);
		expect(workspace).toEqual({ repo: "github.com/acme/widgets" });
	});

	// 境界値: ポート・末尾スラッシュ・大文字・.git・入れ子パス・長さ上限。
	it.each([
		["https://GitHub.com:8443/Acme/Widgets.GIT/", "github.com/acme/widgets"],
		["ssh://git@gitlab.example.com:2222/group/sub/project.git", "gitlab.example.com/group/sub/project"],
		["git@10.0.0.5:team/app.git", "10.0.0.5/team/app"],
		// URL の . と .. は URL として解決される (サーバーの正規化と同じ)。
		["https://github.com/acme/../widgets", "github.com/widgets"],
		[`https://github.com/acme/${"r".repeat(170)}`, `github.com/acme/${"r".repeat(170)}`],
	])("normalizes the edge case %s", async (remote, key) => {
		const f = fixture();
		expect((await f.sent(remote)).workspace).toEqual({ repo: key });
	});

	// 境界値・失敗: 保存庫キーにならない値は workspace ごと省く (recall 自体は続ける)。
	it.each([
		["/srv/git/widgets.git", "absolute local path"],
		["../widgets", "relative local path"],
		["widgets", "bare directory name"],
		["vendor/widgets", "relative path that looks like host/path"],
		["file:///srv/git/widgets.git", "file URL"],
		["C:/repos/widgets", "Windows drive path"],
		["https://github.com/", "host without a path"],
		["https://github.com/.git", "empty repository name"],
		["git@github.com:acme/../widgets.git", "dot segments in the scp form"],
		[`https://github.com/acme/${"r".repeat(200)}`, "longer than the server accepts"],
		["https://[::1]/acme/widgets.git", "IPv6 host"],
	])("omits workspace for %s (%s)", async (remote) => {
		const f = fixture();
		expect((await f.sent(remote)).workspace).toBeUndefined();
	});

	// 権限 (資格情報): scp 形式の読み違いで資格情報がキーになる表記。キーを作らず workspace ごと省く。
	it.each([
		// 知らないスキームは scp 形式として読まない。
		[`custom://user:${SECRET}@github.com/acme/widgets.git`, "unknown scheme with user info"],
		[`custom://github.com/acme/${SECRET}`, "unknown scheme without user info"],
		// scp 形式のクエリ・フラグメントの中の @host: を、ホストと秘密の入った経路として読み直さない。
		[`github.com:widgets.git?x=a@evil.example:${SECRET}`, "scp query holding @host:"],
		[`github.com:widgets.git#a@evil.example:${SECRET}`, "scp fragment holding @host:"],
		// scp 形式のパスワードに @ や / が入っても、パスワードをキーにしない。
		[`git:p@ss${SECRET}@github.com:acme/widgets.git`, "scp password with @"],
		[`git:se/cret${SECRET}@github.com:acme/widgets.git`, "scp password with /"],
		// スラッシュのないドライブ相対パスはローカルパスである。
		["C:fake-secret/repo.git", "drive-relative path"],
		[`C:${SECRET}`, "drive-relative path with a token"],
		[`C:Users/${SECRET}/widgets`, "drive-relative nested path"],
	])("sends no key for %s (%s)", async (remote) => {
		const f = fixture(); const { raw, workspace } = await f.sent(remote);
		expect(workspace).toBeUndefined();
		// キーは小文字にされるので、大文字小文字を区別せずに探す。
		expect(raw.toLowerCase()).not.toContain(SECRET.toLowerCase());
		expect(raw).not.toContain("fake-secret");
	});

	// 失敗: git の外・origin なし・cwd なし・存在しない cwd でも recall は届く。
	it("omits workspace when there is no repository, no origin or no cwd", async () => {
		const f = fixture();
		const plain = join(f.home, "plain"); mkdirSync(plain);
		expect(JSON.parse(await f.send(plain)).workspace).toBeUndefined();
		expect((await f.sent(null)).workspace).toBeUndefined();
		expect(JSON.parse(await f.send(undefined)).workspace).toBeUndefined();
		expect(JSON.parse(await f.send(join(f.home, "missing"))).workspace).toBeUndefined();
	});

	// 権限: 読めないディレクトリでは git が失敗する。その場合も workspace を省いて recall は続ける。
	it.skipIf(process.getuid?.() === 0)("omits workspace when the directory cannot be read", async () => {
		const f = fixture(); const dir = f.repo("https://github.com/acme/widgets.git");
		chmodSync(dir, 0o000); cleanup.push(() => chmodSync(dir, 0o755));
		expect(JSON.parse(await f.send(dir)).workspace).toBeUndefined();
	});

	// 同時実行と順序: 別の保存庫で同時に来たプロンプトは、それぞれ自分のキーだけを送る。
	it("keeps each concurrent prompt's own key", async () => {
		const f = fixture();
		const a = f.repo(`https://user:${SECRET}@github.com/acme/one.git`);
		const b = f.repo(`git@gitlab.com:acme/two.git?token=${SECRET}`);
		const [ra, rb] = await Promise.all([f.send(a), f.send(b)]);
		expect(JSON.parse(ra).workspace).toEqual({ repo: "github.com/acme/one" });
		expect(JSON.parse(rb).workspace).toEqual({ repo: "gitlab.com/acme/two" });
		expect(ra + rb).not.toContain(SECRET);
	});

	// 再試行: 同じ保存庫で同じプロンプトを送り直しても、同じキーで、資格情報は出ない。
	it("sends the same key when the prompt is sent again", async () => {
		const f = fixture(); const dir = f.repo(`HTTPS://user:${SECRET}@github.com/acme/widgets.git`);
		const first = await f.send(dir); const second = await f.send(dir);
		expect(JSON.parse(first).workspace).toEqual(JSON.parse(second).workspace);
		expect(first + second).not.toContain(SECRET);
	});
});
