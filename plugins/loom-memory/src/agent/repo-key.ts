/**
 * recall に添える保存庫キー。`git remote get-url origin` の出力から、ホストとパスだけを
 * `host/…/repo` (全体を小文字、末尾の .git なし) の形で取り出す。
 *
 * remote の URL には資格情報が入ることがある (`https://user:token@…`、`?token=…`、
 * `ssh://user:password@…`、scp 形式の `user:password@host:path`)。キーにはユーザー名、
 * パスワード、ポート、クエリ、フラグメントを一切残さない。スキームの大文字小文字も問わない。
 *
 * 形は Loom サーバーの保存庫キーの正規化と同じにしている。サーバーは受け取った値を同じ規則で
 * 正規化し直すので、URL をそのまま送っていたときと同じ保存庫は同じキーになる。
 *
 * ローカルパス (絶対・相対・file:)、Windows のドライブパス、規則に合わない値は null を返す。
 * そのときは workspace を送らない。機械をまたいで同じ保存庫を指す名前ではないからである。
 */

/** サーバーが受け付けるキーの長さの上限。超えるキーは送らない。 */
export const MAX_REPO_KEY_LENGTH = 200;

/** 保存庫キーとして扱う URL のスキーム。file: は含めない。 */
const URL_SCHEME = /^(?:git\+)?(?:ssh|https?|git|ftps?):\/\//i;
/** スキームの付いた値すべて。上の一覧にないスキームは scp 形式として読み直さず、キーを作らない。 */
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
/**
 * git の scp 形式 `[user[:password]@]host:path`。ユーザー情報にもホストにも @ / ? # を含めない。
 * ユーザー情報に ? や # を許すと、`host:repo?x=a@evil:秘密` の `host:repo?x=a@` がユーザー情報として
 * 読まれ、クエリの中身がホストと経路になってしまう。
 */
const SCP_LIKE = /^(?:[^@/?#\s]+@)?([^:/?#\s@]+):(.+)$/;
/** ホスト名の形 (小文字化した後に検査する)。 */
const HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
/** Windows のドライブパス (`C:/…`、`C:\…`、スラッシュのないドライブ相対の `C:repo`)。scp 形式に見えるがローカルパスである。 */
const DRIVE_PATH = /^[a-z]:/i;

export function repoKey(remote: string): string | null {
	const value = remote.trim();
	if (!value || /\s/.test(value) || value.includes("\\") || DRIVE_PATH.test(value) || /^file:/i.test(value)) return null;
	let host: string;
	let path: string;
	if (!URL_SCHEME.test(value) && ANY_SCHEME.test(value)) return null;
	if (URL_SCHEME.test(value)) {
		let url: URL;
		try { url = new URL(value.replace(/^git\+/i, "")); } catch { return null; }
		// hostname はユーザー名・パスワード・ポートを含まず、pathname はクエリ・フラグメントを含まない。
		host = url.hostname;
		path = url.pathname;
	} else {
		const scp = SCP_LIKE.exec(value);
		if (!scp) return null;
		// ホストの後ろに @ が残るなら、@ や / や ? や # を含むパスワードがホストより前にあったか、
		// クエリ・フラグメントに @ がある。どこまでが資格情報か決められないので、キーを作らない。
		if (scp[2]!.includes("@")) return null;
		host = scp[1]!;
		// scp 形式に URL のような ? や # が付いていても、その先は送らない。
		path = scp[2]!.split(/[?#]/, 1)[0]!;
	}
	host = host.toLowerCase();
	if (!HOST.test(host)) return null;
	const segments = path.split("/").filter(segment => segment.length > 0);
	if (segments.length === 0 || segments.some(segment => segment === "." || segment === "..")) return null;
	const name = segments[segments.length - 1]!.replace(/\.git$/i, "");
	if (!name) return null;
	segments[segments.length - 1] = name;
	const key = [host, ...segments].join("/").toLowerCase();
	return key.length > MAX_REPO_KEY_LENGTH ? null : key;
}
