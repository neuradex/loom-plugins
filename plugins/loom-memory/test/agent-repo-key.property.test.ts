/**
 * repoKey の性質検査。同じ保存庫を指す remote は、どの表記でも、どんな資格情報・ポート・
 * クエリ・フラグメント・大文字小文字が付いていても、資格情報のない https 表記と同じキーになる
 * (保存庫キーは変わらない)。そしてキーには資格情報の文字が一つも入らない。
 */
import { expect, it } from "vitest";
import fc from "fast-check";
import { MAX_REPO_KEY_LENGTH, repoKey } from "../src/agent/repo-key.js";

const label = fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,10}[a-z0-9])?$/);
// 数字だけのホストは URL が IPv4 として書き換える (0 → 0.0.0.0) ので、最後のラベルは英字で始める。
const host = fc.tuple(fc.array(label, { maxLength: 2 }), fc.stringMatching(/^[a-z][a-z0-9-]{0,10}[a-z0-9]$/))
	.map(([parts, top]) => [...parts, top].join("."));
const segment = fc.stringMatching(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,12}$/).filter(s => s !== "." && s !== ".." && !/\.git$/i.test(s));
// 資格情報は区切り文字を含まない印付きの文字列にして、キーに出たかどうかを確実に見分ける。
const secret = fc.stringMatching(/^[A-Za-z0-9]{6,16}$/).map(s => `SECRET${s}`);

it("gives every spelling of a repository the same key, without credentials", () => {
	fc.assert(fc.property(
		host, fc.array(segment, { minLength: 1, maxLength: 4 }), fc.boolean(), secret,
		fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
		fc.constantFrom("https", "http", "ssh", "git+ssh", "git", "scp"),
		fc.constantFrom("none", "user", "password", "token"),
		fc.constantFrom("none", "query", "fragment"), fc.boolean(),
		(h, path, dotGit, token, port, form, userinfo, suffix, upper) => {
			const repoPath = `${path.join("/")}${dotGit ? ".git" : ""}`;
			const expected = [h, ...path].join("/").toLowerCase();
			const credentials = { none: "", user: "git@", password: `git:${token}@`, token: `${token}@` }[userinfo];
			const tail = { none: "", query: `?token=${token}`, fragment: `#${token}` }[suffix];
			let remote: string;
			if (form === "scp") remote = `${credentials}${h}:${repoPath}${tail}`;
			else remote = `${upper ? form.toUpperCase() : form}://${credentials}${h}${port ? `:${port}` : ""}/${repoPath}${tail}`;
			const key = repoKey(remote);
			if (expected.length > MAX_REPO_KEY_LENGTH) return expect(key).toBeNull();
			expect(key).toBe(expected);
			expect(key).not.toContain("SECRET".toLowerCase());
			expect(repoKey(`https://${h}/${repoPath}`)).toBe(key);
		}), { numRuns: 500 });
});
