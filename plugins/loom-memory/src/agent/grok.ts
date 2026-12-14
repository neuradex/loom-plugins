import type { JsonRecord } from "./collector.js";

/**
 * Grok (grok 2.0.21 で実測) のフックと Claude Code のフックの違いをここにまとめる。
 *
 * - 標準入力は camelCase のキー (hookEventName, sessionId, …) に加えて Claude の snake_case の
 *   別名 (hook_event_name, session_id, transcript_path, …) も送る。Claude は camelCase を送らない
 *   ので、両方そろっていれば Grok と判断できる。
 * - UserPromptSubmit の許可応答の標準出力は捨てられる (additionalContext も systemMessage も
 *   モデルに届かない)。SessionStart も systemMessage しか読まない。モデルに届くのは PreToolUse /
 *   PostToolUse の hookSpecificOutput.additionalContext。そこで想起は UserPromptSubmit で取得して
 *   保存し、同じターンで実際に走った最初のツールの PostToolUse(Failure) で渡す (PreToolUse の分は
 *   承認の拒否や deny で捨てられることがある)。
 * - SessionStart と UserPromptSubmit には transcript_path が無い。ツールイベントと Stop / SessionEnd
 *   には ~/.grok/agent-host/projects/<cwd>/agent-transcripts/<id>/<id>.jsonl が付く。
 * - トランスクリプトにはツールの結果が書かれない。結果は PostToolUse の tool_response にしか無い。
 * - サブエージェント内のイベントは subagentType を持つ。
 */
export function isGrokHook(input: JsonRecord): boolean {
	return typeof input.hookEventName === "string" && typeof input.sessionId === "string";
}

/** サブエージェント内のイベントか。親ターンの想起を横取りさせず、子のプロンプトで想起もしない。 */
export function isGrokSubagent(input: JsonRecord): boolean {
	return typeof input.subagentType === "string" && input.subagentType !== "";
}

/** Grok のセッションごとの想起の状態 (今のターン・ターンごとの receipt・ツール呼び出しの持ち主・預かり) のキー。 */
export const grokStateKey = (session: string) => `grokRecall:${session}`;

/** camelCase の重複を落とした PostToolUse の観測記録。トランスクリプトに無いツール結果を残すためのもの。
 * toolResult と tool_response、toolInput と tool_input は同じ値なので、片方だけで記録が 2 倍になる。 */
const DUPLICATES = new Set(["hookEventName", "sessionId", "transcriptPath", "permissionMode", "toolName", "toolInput",
	"toolResult", "toolUseId", "durationMs", "errorDetails", "isInterrupt"]);
export function grokToolObservation(input: JsonRecord): JsonRecord {
	return Object.fromEntries(Object.entries(input).filter(([key]) => !DUPLICATES.has(key)));
}
