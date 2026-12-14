# 設計: ハーネス由来の会話の話者帰属（コンバーター・レジストリと再整列）

- 状態: 承認済み（2026-12-13）。図で読む版は同じフォルダの speaker-attribution.html
- 対象: nd-cloud `apps/memory`（変換・保存・再整列）、`apps/mcp` と loom-plugins（表示のみ）、gateway（外部 ID 連携）
- 動機: Orca のボット／ワーカーのセッションでは、Orca が規則文・アイテム一覧・Slack の複数人の発言をひとつの user ターンに詰めて送る。いまの Loom はそれを丸ごと「グラフ所有者の発言」として保存・索引しており、誰が何を言ったかが失われ、規則文が本人の言葉として回収される。

---

## 0. 要約

1. プラグインは今まで通り「生の記録」を上げるだけ。変換はサーバーの取り込み時（`apps/memory`）に行う。
2. 変換規則（コンバーター）は全テナント共通のレジストリに置く。キーは「ハーネス名＋バージョン範囲」。共有されるのは規則だけで、会話データ・事後解析のサンプルはテナントから出ない。
3. 検出は複数のシグナルを組み合わせて候補を絞り、**コンバーター自身の検証に通った記録だけ**を変換する。通らなければ「未同定」。
4. コンバーターの出力は span の列だけ。`kind`（human | agent | harness）と `text` は必須、`sender` は「無い」か「namespace・id・表示名がすべて揃っている」かのどちらか。チャンネル・スレッド・重複・本人判定はコアの仕事。
5. 本人判定は検証済みの外部 ID 連携（Slack でサインイン／OIDC）だけで行う。プロンプトやハーネス設定から所有者を推測しない。
6. 未同定の user ターンは「話者不明の span 1 つ」として保存する。所有者の発言にはしない。索引はする（理由は §6）。
7. **最重要**: 後からコンバーターを定義したときの再整列は、「未同定（または明示的に廃止したバージョンの出力）・指紋一致・新コンバーターの検証が通る」記録だけを、ターン単位で原子的に置き換える。dry run → 適用 → バージョン単位のロールバック。下流（トピック・知識・関係・埋め込み）は影響セッションだけ作り直す。
8. 捕捉しているエージェント自身（ボット名など）は**セッション単位**（既存の `sessions.agent_id` → `agents`）。user ターンの中に現れる他のボットは、sender 付きの `agent` span。
9. 外部 ID（Slack・GitHub・X・email）はエンティティの別表 `entity_identities`（グラフ内で名前空間＋id が一意、検証の強さ verified / asserted / inferred と出所付き）に持つ。sender はこの表でエンティティに解決し、未知の id は新しい person エンティティになる。本人 ＝ 本人エンティティが verified の ID を持つこと。後から ID が連携されたときの付け替えも §7 と同じく範囲を限って行う（§11）。

---

## 1. 現状（調査結果）

| 場所 | いまの動き |
|---|---|
| loom-plugins `src/agent/collector.ts` | トランスクリプト／フックの 1 行を生のまま `content` に載せ、`actorOf()` で user / assistant / tool / system を決める。`actor_label` は送らない。メタデータは `capture_origin`・`record_type`・`client_context` |
| loom-plugins `src/agent/client-context.ts` | フック環境から `orca-worker` / `orca-bot` / `orca-chat` / `orca-terminal` を判定（`ORCA_*` 環境変数、`~/.orca/bots` 配下の cwd）。ボット名は読まない |
| nd-cloud `routes/ingest.ts` | `actor_type` は user / assistant / tool / system / participant、任意の `actor_label`（≤200）を受け付ける（会議の取り込み用に既にある） |
| nd-cloud `capture-text.ts` | 生 JSON から読める本文を `content_annotated` に抜く。Orca の包み全体がそのまま user の本文になる |
| nd-cloud `session-skip.ts` + `ingest.ts` の SQL | 短い Orca ボットのセグメントを飛ばす判定で「人の発言」を `actor_type='user' AND type='message'` で数える。participant は数えない |
| nd-cloud `session-read.ts` / `read.ts` / `transcript.ts` | `actor_label` を返し、read_session は `label [role]` と表示する |
| 回収カード（`/retrieve/query`、プラグインの recall-lines） | `actor_type` だけ。ラベルが出ない |
| ワーカー描画 `episode-render.ts` | `label="…"` と `agent="<sessions.agent_id の名前>"` を出す。**行は `e.id` 順** |
| スキーマ | `episodes.actor_agent_id`（未使用）、`sessions.agent_id` → `agents(graph_id,id,name)`、チーム グラフのスタブ（`source_graph_id`/`source_episode_id`）、`topic_episodes`・`knowledge_episodes`・`episode_tags`・`entities.grounded_by_episode` |

外部 ID（Slack など）とユーザーを結ぶテーブルは、gateway にまだない。

---

## 2. 用語

- **生記録（raw）**: プラグインが上げた 1 行（いまの `episodes` 行で `capture_origin` が `transcript`/`hook`）。不変。
- **ターン**: 変換の単位。生記録 1 行（分割された大きな記録は `record_id` が同じ複数行をまとめて 1 ターン）。
- **span**: コンバーターの出力 1 要素。保存時は「派生エピソード」1 行になる。
- **コンバーター**: `(harness, version_range, converter_version)` で識別される純関数。
- **帰属状態**: 生記録ごとに `converted` / `unidentified` / `not_applicable`（assistant・tool・system 行など変換対象外）。

---

## 3. コンバーター・レジストリ

### 3.1 置き場所と共有範囲

- 新しい共有テーブル `harness_converters`（`graph_id` を持たない唯一の種類のテーブル）。
  - `id`（例 `orca.slack-envelope`）、`version`（整数、単調増加）、`harness`（例 `orca`）、`harness_range`（semver 範囲、例 `>=1.472 <2`）、`state`（`draft` / `active` / `superseded` / `retired`）、`superseded_by`、`fingerprint_spec`（§4 の指紋の定義）、`approved_by`、`approved_at`、`code_ref`。
- 変換ロジック本体はサーバーのコードに置く（`apps/memory/src/converters/<id>/v<version>.ts`）。テーブルは「どれが有効か」と承認記録だけを持つ。理由: 任意コードを DB に入れない、レビューと CI を通す、過去のバージョンを再実行できるように残す。
- **共有されるのは規則だけ**。テーブルにも、コンバーターのテストフィクスチャにも、実テナントの会話は入れない。フィクスチャは合成データか、ハーネス作者が公開している書式例から作る。

### 3.2 コンバーターの契約

```ts
type Kind = "human" | "agent" | "harness";
interface Sender { namespace: string; id: string; display_name: string } // 3 つ全部必須
interface Span { kind: Kind; text: string; sender?: Sender }              // sender は「無い」か「完全」か

interface Converter {
  id: string; version: number;
  /** 記録がこの書式であることの検証。false なら変換しない（部分適用もしない） */
  validate(turn: RawTurn): boolean;
  /** validate が true の記録だけで呼ばれる。span の text を連結しても元の本文の外の文字は作らない */
  convert(turn: RawTurn): Span[];
}
```

規則:

- `kind` と `text` は必須。`text` は空にしない（空になる span は出さない）。
- `sender` は 3 項目すべて揃ったときだけ付ける。表示名がない（例 `<@U040UQHQ3FD>` だけ）なら `display_name` に id をそのまま入れるのではなく、**sender を付けない**か、ハーネスが別の行で名前を出しているならそれを使う。部分的な null は作らない。
- `harness` の span は sender を持たない。
- コンバーターがやらないこと: チャンネル・スレッド・メッセージ id の抽出、新規か再送の文脈かの判定、重複除去、本人判定。これらはコア（§5）。
- `convert` は決定的（同じ入力 → 同じ出力）でなければならない。再整列と冪等性の前提。
- `validate` が true なのに `convert` が例外や空配列を返したら、その記録は未同定扱いにして、コンバーターの不具合として計数する。

### 3.3 Orca の例（参考）

`[Orca: Slack · … · from <@U…|名前> (your owner)]` の下の `<<< … >>>` は `human` + sender `{namespace:"slack:<team>", id:"U…", display_name:"名前"}`。`[Orca: posted in the thread by the bot X]` の下は `agent` + sender（Slack 上のボット）。`[Orca: your live work now …]` などその他の `[Orca …]` 行・ブロック・地の文は `harness`。`(your owner)` という文字列は**使わない**（本人判定はコアが外部 ID で行う、§5.2）。

---

## 4. 検出

1. **シグナルを集める**（生記録とセッションから。どれも単独では決めない）
   - プラグインが申告する `client_context`（`orca-bot` など）と、プラグインが追加で上げるハーネス情報（§9.1: `harness_name`・`harness_version`。Orca が環境変数で渡す）
   - 記録の `cwd`（`~/.orca/bots/` 配下か）
   - 記録の `version`（Claude Code のバージョン。トランスクリプトの各行が持つ）
   - 本文の書式指紋（§4.2）
2. **候補を絞る**: `harness` と `harness_version` が `harness_range` に入る `active` なコンバーター。バージョンが不明なら、そのハーネスの `active` なもの全部が候補。
3. **採用**: 候補ごとに `validate(turn)` を実行し、通ったものが 1 つだけならそれを採用する。0 なら未同定。2 つ以上通ったら**曖昧として未同定**にし、計数する（どちらかを推測しない）。
4. **未同定の記録にも指紋を必ず保存する**。後の再整列の選択に使う。

### 4.2 指紋（fingerprint）

- 本文から内容を抜いた「骨格」のハッシュ。例: 各行を「`[Harness: <見出しの固定部分>]`」「`<<<`」「`>>>`」「本文行」の記号に置き換え、ID・時刻・名前・数値を正規化してから、見出しの固定部分の集合をソートしてハッシュする。
- 保存するのは `{scheme: "line-shape/1", hash, headers: [...固定部分の短い ID...]}`。**会話の中身は指紋に入れない**（指紋はテナントの外に出ても会話が復元できない形にする。ただし §6.3 の事後解析でもテナントの外へは出さない）。
- 指紋スキームはバージョン付き。スキームを変えたら古い指紋を再計算するバッチを先に流す（生記録から再計算できる）。

---

## 5. コア（コンバーターの外で行うこと）

### 5.1 span → 派生エピソード

| span | actor_type | actor_label | 備考 |
|---|---|---|---|
| human、sender が所有者の検証済み ID と一致 | `user` | sender.display_name | 本人 |
| human、それ以外の sender | `participant` | sender.display_name | 名前付きの他人 |
| human、sender なし | `participant` | なし | 「誰か人」 |
| agent、sender あり | `participant`（※） | sender.display_name | 他のボット。※ §8 で `speaker_kind` 列が入るまでの対応 |
| harness | `system` | なし | type は `harness_text`（新しい種類。索引しない、§5.4） |
| 未同定ターン全体 | `participant` | なし | `speaker_kind=unknown`。§6 |

- 派生エピソードの `content` は span の text（平文）。`capture_origin` は `derived`。`capture-text.ts` の対象外になる。
- `metadata.sender = {namespace, id}`、`metadata.derivation`（§7.1）。
- `created_at` は生記録のものを引き継ぐ。並びは §7.6。

### 5.2 本人判定

- gateway に `user_external_identities(user_id, namespace, external_id, verified_at, method)` を新設。登録は「Slack でサインイン」（OpenID Connect）だけ。ワークスペースへのボットのインストールは要求しない。`namespace` は `slack:<team_id>`。これがアカウント単位（グラフをまたぐ）の検証済み ID で、各グラフのエンティティにはここから投影する（§11）。
- 判定: sender を §11 の `entity_identities` で引き、行き先がそのグラフの本人エンティティ（`entity:user`）で、かつその ID が `verified` なら本人（`user`）。それ以外は `participant`。
- **ハーネスの設定（bot.json の members など）やプロンプトの文言（`your owner`）から所有者を推測しない**。ID 連携がまだのユーザーでは、本人の Slack 発言も `participant`（名前付き）になる。これは正しい既定値で、連携した時点で §7 の再判定（本人判定だけのやり直し）で `user` に変わる。
- チーム グラフ: 原文は個人グラフに残りスタブがチームに行くいまの仕組みのまま。ただし本人判定は「捕捉した人の検証済み ID」と比べるので、チーム グラフでは誰の視点の「本人」かが曖昧になる。そこで派生エピソードに `metadata.captured_by = <捕捉したユーザー>` を必ず入れ、チーム側の表示では `user` を「捕捉者本人」と読む（チーム全体の「本人」という概念は作らない）。

### 5.3 重複除去

- Orca はスレッドの過去発言を毎回文脈として送り直す。同じ Slack 発言が二重に届くこともある。
- コアは派生エピソードの冪等キーを `derived:<graph>:<session>:<sender.namespace>:<sender.id>:sha256(text)` にする（sender なしなら kind と text だけ）。同じセッションで同じ人の同じ本文は 1 行になる。
- 代償: 同じ人が同じセッションで全く同じ短文（「了解」など）を 2 回言うと 1 回に潰れる。許容する（記憶として失う情報はほぼない）。新規か再送かを区別したくなったら、それはハーネスが申告すべき情報で、コンバーターの契約には入れない。

### 5.4 索引・回収・判定への載り方

- `human`/`agent` の派生行: いまの `message` と同じく索引・回収・セグメント化の対象。
- `harness` の派生行: `recall-channel.ts` の未配信種別に `harness_text` を足す（`capture_record` と同じ扱い。保存はするが索引・回収はしない。ワーカー描画は本文なしのマーカー）。
- 変換済みの生記録（帰属状態 `converted`）: 索引・回収・描画から外す（原本として残すだけ）。いまは `type='message'` で入っているので、§8 の列で除外する。
- session-skip の「人の発言」: `actor_type IN ('user','participant') AND type='message'` に広げる（未同定の span も人として数える＝取りこぼさない側に倒す）。

---

## 6. 未同定のハーネス

### 6.1 保存

- 生記録はそのまま（不変）。帰属状態 `unidentified`、指紋を保存。
- user ターン全体を **話者不明の span 1 つ** として派生行にする: `participant`、ラベルなし、`speaker_kind=unknown`。**所有者の発言としては保存しない**。

### 6.2 索引するか

**仮に索引する**（回収にも出す）。理由:

- 未同定には「ハーネスを使っていない普通の会話」は入らない（ハーネスのシグナルがない記録は変換対象外で、いままで通り `user`）。入るのは「ハーネスらしいが書式が分からない」ものだけで、その中には人の指示が含まれている。止めると、コンバーターができるまで（数日〜数週間）その指示が記憶から消える。
- 害は「誰の言葉か分からない」ことで、それは `[unknown]` と表示して回収カードにも出せば利用側が割り引ける。いまの害（規則文が本人の言葉になる）より小さい。
- 再整列で行ごと置き換えるので、仮の索引は後で正しく消える（§7.5）。
- 例外: 指紋がレジストリの「既知の規則文だけのターン」と一致するもの（ハーネスの定型の通知など）は索引しない。

### 6.3 事後解析 → 登録 → 遡及

1. テナント内で、指紋ごとの未同定件数を集計する（件数と指紋だけ、本文なし）。
2. 運用者が対象の指紋を選ぶ。そのテナントの中で LLM に数件のサンプルを見せ、コンバーター案（コード）と合成フィクスチャを出させる。**サンプルはテナントの外に出さない**。生成物（コードと合成フィクスチャ）に実データが混じっていないかを人がレビューする。
3. 人が承認 → `draft` で登録 → CI（合成フィクスチャ）→ `active`。
4. 遡及（§7）。

---

## 7. 再整列（最重要）

目的: コンバーターが後から定義・更新されたとき、**変わるべき範囲だけが変わり、それ以外は 1 行も変わらない**。

### 7.1 来歴の記録

すべての派生行の `metadata.derivation`:

```json
{ "raw_episode_ids": [123, 124], "record_id": "<プラグインの record_id>",
  "converter": "orca.slack-envelope", "converter_version": 3,   // 未同定なら "converter": "unidentified"
  "fingerprint": { "scheme": "line-shape/1", "hash": "…" },
  "span_index": 0, "span_count": 4, "run_id": "<変換を行った実行の id>" }
```

生記録側には帰属状態・指紋・現在の派生の `run_id`（§8 の列）。これで「どの生記録が、どのコンバーターの、どのバージョンで、いつの実行で今の形になったか」が一意に分かる。

### 7.2 対象の選び方（backfill selection）

新しいコンバーター `C@v` について、対象は次をすべて満たす生記録のターンだけ:

1. 帰属状態が `unidentified`、**または** 現在の派生が `C'@v'` で、`C'@v'` がレジストリ上で明示的に `superseded`（`superseded_by = C@v`）になっている。
2. 保存済みの指紋が `C@v` の `fingerprint_spec` と一致する。
3. その記録の上で `C@v.validate` が通る（**記録ごとに**実行する。指紋一致は絞り込みに使うだけ）。

これ以外（他のコンバーターで変換済みで、そのバージョンが廃止されていないもの、変換対象外のもの、検証が通らないもの）は**読みもしない・書きもしない**。

### 7.3 置き換え（原子的・冪等）

- 単位はターン（生記録 1 行、分割記録なら同じ `record_id` の全行）。
- 1 ターンを 1 トランザクションで:
  1. 生記録の行をロック（`SELECT … FOR UPDATE`）し、§7.2 の 1 を再確認する（同時に別の実行が変えていないか）。
  2. 新しい span 列を計算し、新しい派生行の集合を作る。
  3. **既存の派生行と新しい集合を比べ、同じならなにもしない**（冪等。2 回流しても 2 回目は 0 件）。
  4. 違えば: 古い派生行を論理削除（`replaced_by_run`）し、新しい派生行を挿入し、生記録の帰属状態・`run_id` を更新する。チーム グラフのスタブも同じトランザクションで差し替える。
  5. 変更を `derivation_changes(run_id, graph_id, session_id, raw_episode_id, old_ids, new_ids)` に記録する（ロールバックと下流の作り直しに使う）。
- 生記録の `content` は一切変えない。
- 冪等キーは §5.3 の内容ハッシュなので、同じ span が同じセッションにすでにあれば挿入は既存行に寄る。

### 7.4 dry run → 適用 → ロールバック

- **dry run**: テナントごとに、対象ターン数、検証が通らなかった数、置き換えで増える／消える行数、影響セッション数、本人／他人／agent／harness の件数の変化、そして数件の差分サンプル（旧の表示 → 新の表示）を出す。サンプルはそのテナントの運用画面でだけ見る。
- **適用**: dry run の `run_id` と対象集合のハッシュを渡して実行する。実行時の集合が dry run とずれていたら（その間に新しい記録が来たなど）、差分だけを報告して止まる。
- **ロールバック**: `C@v` を `retired` にし、`derivation_changes` を逆順に適用する（新しい行を論理削除し、古い行を戻す）。`C@v` 以後に別のコンバーターが同じターンを置き換えていれば、そのターンはロールバックしない（最新の状態を壊さない）。

### 7.5 下流の作り直し

影響セッション = `derivation_changes` に現れる `session_id` の集合（チーム グラフのスタブ側も、スタブの `session_id` で同様に）。そのセッションについてだけ:

1. 埋め込み・OpenSearch: 消した行の文書を削除し、新しい行を索引する（既存の episode 索引ジョブ）。
2. トピック: そのセッションの `topic_episodes` で古い行を参照していたトピックを再セグメント化の対象にする。`queue:segment_session` をセッション全体の範囲で積み直す（§7.6 の並びで）。
3. 知識: `knowledge_episodes` で古い行を根拠にしていた知識を「根拠差し替え待ち」にし、再抽出の結果で置き換える。根拠が消えるだけの知識は即削除しない（既存の retract 手順で）。
4. 関係・エンティティ: `entities.grounded_by_episode` が古い行のものと、そのセッションのトピックから抽出された関係を再抽出する（participant の「私」が名前のエンティティに向く、という既存の規則がここで効く）。

影響セッション以外のトピック・知識・関係には触れない。

### 7.6 並び順

ワーカー描画（`episode-render.ts`）とセグメント化は `e.id` の順・範囲で動く。遡及で入る派生行は id が大きいので、そのままだと会話の末尾に並ぶ。対策:

- 派生行に `order_key = (生記録の id, span_index)` を持たせ、描画・セッション読み出し・セグメント化の範囲を「セッション + order_key」で決める。取り込み時の変換でも同じ規則にする（取り込み時と遡及で並びが変わらない）。
- これは描画 SQL とセグメント ジョブの範囲指定の変更を伴う（§8）。

---

## 8. 既存の列への対応と、マイグレーションが要るもの

| 要素 | いまの列で足りるか | 対応 |
|---|---|---|
| 人の話者名 | 足りる | `actor_label` |
| 本人／他人 | 足りる | `actor_type` user / participant |
| sender の namespace・id | 一応足りる | `metadata.sender`。検索・本人判定の再計算に使うので**式インデックス**を追加（マイグレーション） |
| 話者の種類 human / agent / harness / unknown | 足りない | `episodes.speaker_kind` を追加（マイグレーション）。それまでは `actor_type` と `type` の組み合わせで表す（§5.1） |
| 派生の来歴 | 足りない | `episodes.derived_from_episode_id`（bigint）、`episodes.derivation`（jsonb）、`episodes.order_key`（マイグレーション） |
| 生記録の帰属状態・指紋 | 足りない | `episodes.attribution_state`、`episodes.fingerprint`（マイグレーション）。部分インデックス `(graph_id, fingerprint) WHERE attribution_state='unidentified'` |
| 変換済み生記録を索引・回収から外す | 足りない | `attribution_state='converted'` を回収・索引・描画の WHERE に足す |
| harness の本文 | 足りる | `type='harness_text'` を `recall-channel.ts` の未配信種別に追加（マイグレーション不要） |
| 論理削除・置き換え | 足りない | `episodes.replaced_by_run`、`derivation_changes` テーブル（マイグレーション） |
| コンバーター登録 | 足りない | `harness_converters`（共有テーブル、マイグレーション） |
| 外部 ID | 足りない | gateway に `user_external_identities`（マイグレーション）と Slack OIDC のサインイン |
| 捕捉者 | 一応足りる | `metadata.captured_by` |
| session-skip | SQL 変更 | `ingest.ts` の `FILTER (WHERE actor_type='user' …)` を user / participant に |
| 回収カードの話者 | API 変更 | `/retrieve/query` の結果に `actor_label`（と `speaker_kind`）を足し、apps/mcp とプラグインの recall-lines が表示する |

---

## 9. エージェントの身元（ボット名など）

**結論: セッション単位の項目にする。span の契約には入れない。**

- 捕捉しているエージェント（その transcript の assistant）は記録ごとに変わらない。セッションの属性で、既存の `sessions.agent_id` → `agents(name)` にそのまま入る。ワーカー描画はすでに `agent="…"` を出している。
- span の `agent` は「user ターンの中に現れる**他の**エージェント」（Slack スレッドの別ボットなど）用で、sender で表す。
- assistant 行に `actor_label` を毎行入れることはしない（セッションの属性を行に複製すると、名前が変わったときに過去行がずれる）。read_session と回収カードは表示時に `sessions → agents` を引いて `Loom Bmax [assistant]` のように出す。

### 9.1 セッションの身元をどう渡すか

- ハーネスが環境変数で渡す汎用の項目: `LOOM_HARNESS`（例 `orca`）、`LOOM_HARNESS_VERSION`、`LOOM_AGENT_ID`、`LOOM_AGENT_NAME`、`LOOM_AGENT_ROLE`（`bot` / `worker`）。Orca 固有の `ORCA_*` を Loom が読むのは、`client-context.ts` がいまやっている範囲（後方互換）にとどめる。
- プラグインはフック時に読み、`/ingest/session-end` と各エピソードのメタデータで申告する（いまの `client_context` と同じ道）。サーバーが `agents` と `sessions.agent_id` を upsert する。
- この項目は**検出のシグナル**（§4）にも使うが、本人判定には使わない。

---

## 10. 既存の PR との重なりと、PR の順番

重なり:

- nd-cloud #612（OAuth の秘匿化）、#613（リフレッシュトークン）: どちらも `apps/memory/src/routes/ingest.ts` を変える。本設計も `ingest.ts`（session-skip の SQL、取り込み時変換の呼び出し）を変える。
- loom-plugins #5: `dist/cli.js` を含む。プラグインを変えると CI の都合で `dist/cli.js` の再生成が必ず要るので、どの PR でも重なる（`hooks.ts`・`store.ts` も #5 が触る）。

提案する順番（それぞれ独立に出せて、前が入らないと後ろが意味を持たない順）:

1. **nd-cloud A — 表示と判定の下準備**（#612/#613 が入った後に）: session-skip に participant を数えさせる、`/retrieve/query` に `actor_label` を返させる、`harness_text` を未配信種別に足す。小さく、既存データに影響しない。
2. **loom-plugins B — 表示**: 回収カードに話者を出す、read_session に agent 名。#5 の後か、#5 と `dist/cli.js` を再生成で解消できる時点で。
3. **nd-cloud C — スキーマ**: §8 のマイグレーション（列・`harness_converters`・`derivation_changes`・インデックス）。データは書かない。
4. **nd-cloud D — 変換エンジン**: 検出・指紋・コア（§5）、取り込み時変換、未同定の扱い（§6.1–6.2）。コンバーターは 0 件で入れる（全部未同定になるのを本番で計測）。
5. **loom-plugins E — セッションの身元**: `LOOM_*` 環境変数の申告（§9.1）。
6. **Orca 側 — 環境変数を出す**（Orca のリポジトリ）。
7. **nd-cloud F — 再整列**: dry run / 適用 / ロールバック / 下流の作り直し、並び順（§7）。
8. **nd-cloud G — 最初のコンバーター** `orca.slack-envelope@1`（合成フィクスチャ付き）、dry run → 承認 → 遡及。
9. **nd-cloud I — エンティティの外部 ID**（§11）: `entity_identities`、`episodes.actor_entity_id`、merge の移し替え、split、clone/export/reset への追加。D（変換エンジン）が sender を解決するのに使うので、D より前か同時に入れる。
10. **gateway H — Slack でサインイン**（`user_external_identities`）と、検証済み ID のグラフへの投影。入ったら §11.6 の「後からの連携」の遡及を流す。GitHub・X の OAuth 連携も同じ表に足す。

---

## 11. エンティティの外部 ID（Slack・GitHub・X など）

### 11.1 いまのエンティティ（nd-cloud 調査結果）

- `entities(graph_id, id, name, kind, meta, summary, grounded_by_episode, …)`。主キーは `(graph_id, id)` で、**エンティティはグラフ単位**。全グラフ共通の実体はない。例外として組み込みグラフ（`SYSTEM_GRAPH_ID = 00000000-…`）の行があり、`/entities/resolve-batch` で一致すると自分のグラフに複製される。
- 作るのはワーカー（relation-extractor）の `entity_hints` → `/entities/resolve-batch`（`entity-resolve.ts`）。重複判定は**名前の正規化と別名タグ**だけ（埋め込み類似は未移植、編集距離は撤去済み）。外部 ID で引く道はない。
- 本人は `entity:user`（組み込みの "User" を resolve して複製したもの）。user ターンの「私」はここに向く。participant ターンの「私」は `label` と同じ名前のエンティティに向き、無ければ関係を作らない（relation-extractor の I RESOLUTION）。
- 統合は `/entities/merge`（ontology-fixer・curator が呼ぶ）。タグ・親子・`semantic_edges` の参照を target に移して source を消す。**分割の操作はない**。
- エピソードとエンティティを直接結ぶ列はない（`entities.grounded_by_episode` は「最初に根拠になった行」1 つだけ）。話者は `actor_label`（文字列）でしかつながっていない。
- `meta` jsonb に `url` などを入れる慣習はあるが、外部アカウントの表現はない。

### 11.2 方針: 別表 `entity_identities`

エンティティの `meta` に緩く持たせるのではなく、別表にする（コーディネーター案に賛成）。理由: (1) 一意制約（同じグラフで同じ外部 ID は 1 エンティティだけ）を DB で守れる、(2) 統合・分割で行単位に移せる、(3) 検証の強さと出所を行ごとに持てる、(4) チーム グラフでの見せ方を ID ごとに変えられる。

```
entity_identities
  graph_id        uuid      not null
  namespace       text      not null   -- slack:<team_id> | github | x | email | …（小文字固定の語彙）
  external_id     text      not null   -- 名前空間の中で不変な id（Slack の U…、GitHub の数値 id、X の数値 id）
  entity_id       text      not null   -- (graph_id, entity_id) → entities、統合で付け替える
  display_name    text      not null   -- 最後に見た表示名（変わったら更新、履歴は別名タグへ）
  handle          text                 -- @laptise のような可変の名前。id ではない
  verification    text      not null   -- verified | asserted | inferred
  source          text      not null   -- oauth:slack | oauth:github | converter:<id>@<v> | importer:<name> | extractor
  linked_by       uuid                 -- 連携した Loom ユーザー（verified なら本人、asserted なら捕捉者）
  first_episode_id bigint              -- 最初にこの ID が現れた派生行
  run_id          text                 -- これを作った変換／再整列の実行
  created_at, updated_at
  PRIMARY KEY (graph_id, namespace, external_id)
  INDEX (graph_id, entity_id)
```

- **id はハンドルではなく不変の id** を使う（GitHub・X はハンドルを変えられる）。ハンドルは `handle` に入れて検索用にする。
- `verification` の意味と強さ: `verified`（そのアカウントの持ち主が OAuth／OIDC でサインインして証明した）> `asserted`（ハーネスやインポーターが「この発言はこの ID から」と申告した。持ち主の証明ではない）> `inferred`（本文から LLM などが推測した。例「Kim の GitHub は laptise」）。
- `inferred` は**話者の解決に使わない**。表示と統合候補の提示だけ。
- 本人判定は `verified` だけ（§5.2）。`asserted` が本人エンティティを指すことはない。

### 11.3 sender の解決（コンバーターの契約は変えない）

コンバーターは今まで通り `sender {namespace, id, display_name}` を出すだけ。コアが:

1. `entity_identities` を `(graph, namespace, id)` で引く。
   - あれば、そのエンティティ。表示名が変わっていれば `display_name` を更新し、古い名前を別名タグにする。
   - 無ければ、**新しい person エンティティを作り**、`asserted`・`source=converter:<id>@<v>` で ID を付ける。
2. 名前だけで既存エンティティに**自動で付けない**。同じ名前の person エンティティがあり、そこに同じ名前空間の別 ID が付いていなければ、統合候補として記録する（curator か人が `/entities/merge` で統合する）。理由: 誤って付けると二人の事実が混ざり、分けるのは難しい。重複は統合で直せる。
3. 派生行に `actor_entity_id` を入れる（新しい列）。`actor_label` は表示用に残す。
4. 本人: 行き先が `entity:user` で ID が `verified` のときだけ `actor_type=user`。

relation-extractor の「participant の私 → label と同じ名前のエンティティ」は、`actor_entity_id` があればそれを使うように変える（名前の一致より確実。同名の別人を取り違えない）。

### 11.4 アカウント単位の検証済み ID とグラフへの投影

- 検証はアカウント単位（gateway の `user_external_identities`、§5.2）。Slack・GitHub・X の OAuth 連携がここに入る。
- グラフへの投影:
  - 個人グラフ: 所有者の検証済み ID を `entity:user` に `verified` で付ける。
  - チーム グラフ: メンバーの検証済み ID を、そのメンバーの person エンティティに `verified` で付ける（チーム グラフに「本人」は無い、§5.2）。投影するかはメンバーが名前空間ごとに選べる（§11.7）。
- 投影した行は、連携を解除したら消す（`verified` の行だけ。そこから作られた派生行の扱いは §11.6 の逆向き）。

### 11.5 統合と分割

**統合**（`/entities/merge` を拡張）:

- `entity_identities` の行を target に付け替える。主キーが `(graph, namespace, external_id)` なので衝突は起きない。
- 拒否する場合:
  - 両方が**別の Loom ユーザーの** `verified` ID を持つ（別人と証明されている）。
  - 片方が `entity:user` で、もう片方の ID が所有者の `verified` ではない（推測で本人にしない、§5.2）。
- 統合の後、両エンティティを指していた派生行の `actor_entity_id` を target に付け替える（行の中身は変わらないので、下流の作り直しは要らない。関係は既存の merge が付け替える）。

**分割**（新しい操作 `/entities/split`）:

- 入力: 元のエンティティと、新しいエンティティに移す ID の集合。
- 移した ID を `actor_entity_id` の根拠にしていた派生行だけを新しいエンティティに付け替える（行の `metadata.sender` で判定できる）。
- そのエンティティについての関係は、どちらの人の話か ID からは決まらないので、**影響を受けた派生行を含むトピックだけ**関係を再抽出する（§7.5 と同じく範囲を限る）。名前だけで付いた関係（ID の無い言及）は元に残す。
- 実行は §7 と同じ run・dry run・`derivation_changes`・ロールバックの仕組みで行う。

### 11.6 後から ID が連携されたとき（過去の行の再整列）

典型例: 所有者が後から「Slack でサインイン」する。それまで本人の Slack 発言は `participant`（名前付き）の別エンティティだった。

1. **対象の選び方**（§7.2 と同じ考え方）: `metadata.sender` がその `(namespace, id)` と一致し、`actor_entity_id` がその ID の現在の行き先と違う派生行だけ。ほかの行は読みも書きもしない。
2. **置き換え**: 派生行の `actor_type`（participant → user）と `actor_entity_id` だけを変える。本文・span の切り方は変えない（コンバーターの再実行は要らない）。ターン単位でもなく**行単位**の更新で足りるが、同じ run に記録する。冪等（2 回目は 0 件）。
3. **エンティティ**: その ID を付けていた participant エンティティに他の ID が無ければ、`entity:user` へ統合する（§11.5 の統合。関係の付け替えは merge が行うので再抽出は要らない）。他の ID も付いていれば（＝同じエンティティに別人がいるかもしれない）、その ID だけを `entity:user` に移す分割をしてから、影響トピックの関係を再抽出する。
4. **下流**: トピック・埋め込みは本文が変わらないので作り直さない。actor_type が変わると「私」の解決が変わるので、**影響した行を含むトピックの関係だけ**再抽出する（3 の統合で済んだ場合は不要）。知識は、そのトピックから出たものだけ再確認する。
5. dry run（件数、影響セッション・トピック数、サンプル）→ 適用 → ロールバック（run 単位）。
6. 連携の解除はこの逆。`verified` の行を消し、`user` にした行を `participant` に戻す（解除前の asserted の行があればそれに戻る）。

### 11.7 チーム グラフでの ID の見え方

- 前提: 会話の原文は個人グラフにあり、チーム グラフはスタブ（いまの仕組み）。エンティティと `entity_identities` はチーム グラフにもそれぞれある。
- 名前空間ごとに既定の公開範囲を決める:
  - `github`・`x`（公開ハンドル）: チームのメンバーに見せる。
  - `slack:<team>`: その Slack ワークスペースに結び付いた組織のチーム グラフでは見せる。それ以外のグラフでは見せない。
  - `email` など個人情報: チーム グラフには**値を入れない**。グラフごとのソルト付きハッシュだけを入れ、一致判定はできるが読めないようにする。
- 自分の `verified` ID をチーム グラフに投影するかは、メンバーが名前空間ごとに選ぶ（既定: Slack はオン、GitHub はオン、X・email はオフ）。
- 第三者（Loom を使っていない人）の `asserted` ID は、捕捉した人の個人グラフに入る。チーム グラフに入るのは、スタブを通してその会話がチームと共有されたときだけで、そのときも §11.7 の公開範囲に従う。
- read_session の「他のメンバーの行は伏せる」（withheld）では、話者のエンティティと ID も伏せる（いまラベルを伏せているのと同じ）。
- エクスポート・clone・fork・memory-reset に `entity_identities` を加える（`export/tables.ts`、`clone/pg.ts`、`clone/refscan.ts`、`memory-reset.ts`）。加えないと、複製したグラフで本人判定が消える。

### 11.8 追加のマイグレーション（§8 に加えて）

| 変更 | 内容 |
|---|---|
| `entity_identities` 新設 | 上記。`(graph_id, entity_id)` → `entities` の外部キー（統合で付け替え、エンティティ削除で連鎖削除） |
| `episodes.actor_entity_id` | text、`(graph_id, actor_entity_id)` の索引。外部キーにはしない（エンティティの統合・削除で行が壊れないよう、`actor_agent_id` と同じ弱い参照） |
| `entity_merge_candidates` | 名前一致の統合候補（§11.3 の 2） |
| `/entities/merge` の変更 | ID の付け替え、拒否条件、`actor_entity_id` の付け替え |
| `/entities/split` 新設 | §11.5 |
| relation-extractor | participant の「私」を `actor_entity_id` で解決 |
| gateway `user_external_identities` | Slack・GitHub・X の OAuth 連携と、グラフへの投影の同意設定 |

## 12. 未決事項

- 指紋の具体的なスキーム（`line-shape/1`）が Orca 以外のハーネスでも働くか。Codex など他のハーネスの書式で試す必要がある。
- `participant` を agent（他のボット）にも使う暫定措置が、関係抽出の「私」解決でボットを人として扱わないか。`speaker_kind` の導入を早めるか。
- 未同定の仮索引の回収で、話者不明をどこまで割り引くか（ランキングの重み）。
- ID 連携していないユーザーで、本人の Slack 発言が `participant` 扱いになる期間の見え方（read_session で自分の名前が他人として出る）を UI でどう説明するか。
- コンバーター コードの置き場所をサーバーのリポジトリにすると、更新にはサーバーのデプロイが要る（プラグインのリリースは要らない）。これで要件 2 を満たすと判断しているが、より速い更新が要るなら宣言的な規則（正規表現と構造の DSL）に寄せる案もある。
- 同じ人が複数の Slack ワークスペースにいる場合、`slack:<team>` ごとに別 ID になる。`verified` で同じ Loom ユーザーに結べれば 1 エンティティにまとまるが、Loom を使っていない第三者は名前一致の候補止まりになる。
- `inferred` の ID（本文からの推測）を作るのを、relation-extractor にやらせるか、別の小さな抽出にするか。
