// プラグインの版はここだけで決める。値は .claude-plugin/plugin.json から読み、ビルド時に dist へ
// 埋め込む (実行時にファイルを読まない)。他の版の表記 (Codex の plugin.json、二つのマーケット
// カタログ) がこれと違えば scripts/validate.mjs と test/agent-version.test.ts が失敗する。
import manifest from "../../.claude-plugin/plugin.json" with { type: "json" };

export const PLUGIN_VERSION: string = manifest.version;
