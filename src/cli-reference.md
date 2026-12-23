# trailcache CLI リファレンス

すべて `node bin/trailcache.mjs <command> ...` で実行する（以下 `trailcache` と略記）。
`<SID>@<RUN>` はシナリオIDと run_id（例: `S1@2026-12-11T10-00-00-sample-spec`）。
成功時は終了コード 0、失敗時は 1。出力はそのまま読める短いテキスト。

## 探索

```
trailcache begin    <SID>@<RUN> [--no-replay] [--part N]            # 最初に1回。過去に成功した操作があれば先に再生する（全部通れば finish 不要）
                                       # 仕様に初期化の方法があれば、先にアプリのデータを初期状態に戻す（ほかの探索・テストの使用中は行わない。結果は「アプリのデータ」に出る）
                                       # begin に載るルール・コマンドは、どのシナリオにも要るものと、シナリオの文面から要ると分かるものだけ。
                                       #   残り（新しいタブ・ダイアログ・iframe・ブラウザの戻る など）は、必要になった時点でコマンドの結果の末尾に「## ルール」として 1 回だけ付く
trailcache begin    <SID>@<RUN> --rules <名前,…|all>               # begin に載せていないルール・コマンドの説明を表示する（表示するだけ。名前は begin の「ほかのルール・コマンド」）
trailcache goto     <SID>@<RUN> <path> [--direct] --step N             # 開始画面を開く。手順の途中は画面のリンクで移る（同じ行き先のリンクがあると断られる。仕様が URL を開くと書く手順だけ --direct）
trailcache nav      <SID>@<RUN> back|forward|reload|offline|online --step N   # ブラウザの戻る・進む・再読み込み（画面の中の「戻る」ボタンは act click）・通信を切る / 戻す
trailcache act      <SID>@<RUN> <action> <locator> [--value V] [--within "<locator>"] [--frame "<locator>"] [--dialog accept|dismiss] [--prompt "入力"] --step N
             # action: click | dblclick | rightclick | fill | type | press | select | check | uncheck | hover | upload | drag | seek（画面マップの canvas の穴に使い方）
             #   rightclick は右クリック（編集・削除などが右クリックのメニューにだけあるアプリ。カーソルを合わせて出るボタンに無ければ試す）
             #   press・type は locator を省略するとフォーカスのある所にキーを送る・文字を打つ（中が見えない部品。snapshot の注記を見る）。upload の --value は複数ならカンマ区切り。drag は --to "<locator>"
trailcache check    <SID>@<RUN> <kind> [<locator>] [--value V] [--within "<locator>"] [--frame "<locator>"] --step N [--expected K]
             # kind: visible | hidden | contains_text | has_text | has_value | count | url_contains | title_contains
             #       dialog_message（--value: 直前のダイアログの文言に含まれる文字列） | page_closed（--value: 閉じたはずのページ名 page1 など）
             #       download_name / download_contains（--value: 直前のダウンロードのファイル名 / 中身に含まれる文字列）
             # --not: 否定。contains_text / has_text / has_value / url_contains / title_contains / download_* で使える
trailcache snapshot <SID>@<RUN> [<locator>] [--frame "<locator>"]   # locator で範囲を絞る（省略時 body。iframe の中も載る）
trailcache probe    <SID>@<RUN> <locator> [--frame "<locator>"]     # 一致件数と候補を見る（操作しない。全フレームを横断して探す）
trailcache tab      <SID>@<RUN> [<page>] [--close]                 # ページの一覧 / <page> に切り替え / --close で閉じる
trailcache tab      <SID>@<RUN> --new --step N                     # 同じブラウザに新しいタブ（空白）を開いて切り替える。開く画面は goto（URL を打って開くのと同じ）
             #   cookie（ログイン状態）・localStorage は共有し、sessionStorage・画面の状態は引き継がない。最後のページは閉じられないので、
             #   「タブを閉じて開き直す」は tab --new → tab page --close（元のタブ）→ goto <path> の順に行う
trailcache tab      <SID>@<RUN> --user <seed> --step N             # 別のブラウザ（ログイン状態を共有しない）でその利用者としてログインし、そのページに切り替える
             #   2 人の利用者を同時に動かす手順（一方の画面を開いたまま、もう一方が操作する）で使う。同じブラウザの新しいタブは同じ利用者になる
trailcache wait     <SID>@<RUN> <秒> --step N                      # 何もせずに待つ。仕様が時間の経過を求める手順（「70 秒待つ」「放置してログインを切らす」）だけに使う
             #   1 回 90 秒まで。長い待ちは続けて実行する（続けた wait は記録が 1 つにまとまる）。テストには waitForTimeout として残り、制限時間が延びる
             #   表示を待つのには使わない（act・check は自動で待つ）
trailcache undo     <SID>@<RUN> [N]                                # 直近 N 件（既定1）を記録から外す（ブラウザの状態は戻らない）
trailcache bridge   <SID>@<RUN> <N> replace|insert|skip "仕様は「…」、画面は「…」"   # 手順 N を補って続ける（TRAILCACHE_BRIDGE=1 のときだけ）
             #   replace: 仕様の操作の代わりに同じ目的の別の操作 / insert: 仕様に無い操作を足す / skip: 仕様の操作をしない
             #   先に仕様どおりの操作を --step N で試して失敗している必要がある。宣言の後の --step N の操作が補った操作。宣言は undo で外せる
trailcache steps    <SID>@<RUN>                                    # 記録した操作の一覧（番号は edit で使う）
trailcache edit     <SID>@<RUN> replace N[-M] | insert N | delete N[-M]   # 途中の操作だけ直す。手前まで再生して止まるので、変える操作を act / check で行い resume-replay（delete は残りも再生）
trailcache resume-replay <SID>@<RUN> [SKIP]                        # 引き継ぎ中: 代わりの操作が成功したら、前回の残りを LLM なしで再生（SKIP: 残りの先頭を自分で済ませた件数）
trailcache use-seed  <SID>@<RUN> <name> [--step N]                 # seed を再生する。--step N は手順の途中（テストには await seeds['<name>'](page); と記録される）
             #   手順の途中でログイン画面が出ていれば、入口を開き直さずにそこへ入力する（ログイン後の画面はアプリに任せる。元の画面に戻るアプリの戻り先を保つ）。
             #   テストには await seeds['<name>'](page, { here: true }); と記録される（ログイン後にいつもの画面に着いたときは here を付けない）
trailcache save-seed <SID>@<RUN> <name> --covers "ログイン済み"       # 前提（step 0）を満たした今の状態を保存（covers は「、」かカンマ区切り）
             #   保存の前に、サーバーが seed の関数（tests/seeds/index.ts）をテストと同じく Playwright で 2 回続けて実行して確かめる。
             #   前提を満たせなければ保存しない（記録した操作は残る）。1 回目で落ちる: 操作の後の待ちが足りない（探索の道具は待つが、テストのコードは待たない）か、
             #   今のブラウザの状態（ログイン済み・前の操作で変わったデータ）に頼っている。2 回目で落ちる: 実行のたびにデータが変わる
             #   （件数・合計を確かめている、同じものを 2 度は作れない）。TRAILCACHE_EXCLUSIVE_LOGIN=1（seed の exclusive）の利用者は確かめない
trailcache batch    <SID>@<RUN> <<'EOF'                             # 1行1コマンド（SID@RUN は省略）。失敗した行で止まる（check の失敗では、続く check までは実行）
act fill label=件名 --value 交通費 --step 2
act click role=button name=申請する --step 2
check visible text=申請しました --step 2 --expected 1
finish feasible --summary "…"
EOF
trailcache finish   <SID>@<RUN> <feasibility> --summary "要約（1〜2文）"   # 最後に必ず1回（標準入力は使わない）
             #   --step-result "3:blocked:クーポン入力欄が無い"   --expected-result "1:not_checked:手順3ができないため"   （ok でないものだけ。番号:status:理由）
             #   --assume "置いた前提"   --question "人間に確認したいこと"   （何度でも）
```

locator の書き方（スペースを含む値は引用符で囲む）:

```
role=button name=ログイン          role=link "name=カート 0" exact
label=メールアドレス               placeholder=検索     testid=cart-count     text=合計     css=.price
nth=0  （複数一致時の最後の手段）     title=配送日時の指定
--within "role=article name=ワイヤレスイヤホン"     # 親要素で絞り込む
--frame "title=配送日時の指定"                       # iframe の中の要素（snapshot の「iframe の中 [--frame ...]」をそのまま使う）
--frame "css=iframe >> css=iframe[name=menu]"        # 入れ子の iframe は外側から " >> " でつなぐ（2 段まで）
```

- `name=` / `text=` / `label=` は既定で**部分一致**（大文字小文字を区別しない）。`exact` で完全一致。件数などで文言が変わる要素は部分一致のまま、値は check で確かめる
- check の `has_text` は**ロケーターに当たった要素の文言全体**との完全一致、`contains_text` は部分一致。値を確かめるなら testid やその値だけを持つ要素を優先する
- 選択欄（select）で選ばれている値は `has_value`（option の value と比べる。未選択は `--value ""`）。select への文言の check は選択肢すべてと比べるので断られる
- status（--step-result / --expected-result）: ok | blocked | ambiguous | not_checked | mismatch
- **コマンドは 1 回ごとに数秒かかる。続けて行うと決まっているものは batch で 1 回にまとめる**: use-seed と開始画面の goto / 同じ画面の入力とボタン / 操作とその期待結果の check / 同じ画面の check 全部 / 最後の check と finish。
  最後の操作による画面の変化は結果に出る。次の操作のロケーターがまだ分からない（初めての画面に移る）所で区切る
- PowerShell では `<<'EOF'` が使えない。日本語を含む入力は UTF-8 のファイルで渡す（`--scenarios <file>` / `--users <file>`、classify・batch は `--file <file>`）か、
  先に `$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)` を実行する（しないと日本語が ? になり、CLI は受け付けない）
- ログインすると業務の画面が別ウィンドウで開くアプリでは、そのウィンドウを操作中のまま save-seed する。再生の後はそのウィンドウが最初のページ（page）になる
  （テストには page = await seeds['<name>'](page); と記録される）
## 秘密の値（env:NAME）

値に `env:NAME` と書くと、環境変数 NAME への参照になる（利用者の JSON の password・seed-login --password・act --value・仕様の文面）。

- 入力する瞬間だけ環境変数の中身を入れる。記録（探索の結果・seed・リプレイ）には `env:NAME` のまま、テストのコードは `process.env.NAME!` になる
- 画面のスナップショット（入力欄の中身が出る）・コマンドの出力・ログ・テストの出力に中身が出たら `env:NAME` に置き換える
- 秘密の値を入力したセッションのトレースは残さない。trailcache が実行する生成テストもトレースを取らない（--trace=off）
- CLI は使った環境変数（名前を知識の置き場所の secret-names.json に覚える）を毎回サーバーに渡す。サーバーの起動後に設定・変えた値も使える
- 設定されていなければ入力せず「環境変数 NAME が設定されていません」を返す。生成テストを自分で実行するとき（npx playwright test）も同じ環境変数が要る
- 仕様・`--users`・`seed-login --password` に平文で書かれたパスワードも、見つけたら `env:TRAILCACHE_PASSWORD_<利用者>` に置き換える。値は `.trailcache/secrets.json`（コミットしない）だけに置き、
  同じ名前の環境変数があればそちらを使う。`trailcache init` が作る playwright.config.ts はこのファイルを読む。CI など別の環境では、同じ名前の環境変数を設定する
- 見つけるのは「メール / パスワード」「パスワード: 値」「パスワードに 値 を入力」「パスワード」列の表など決まった書き方だけ。確実に隠すには、仕様に `env:NAME` と書く
- `TRAILCACHE_PLAIN_PASSWORDS=1` で置き換えない（平文のまま記録する）。スクリーンショットの中の文字は置き換えられない

## 二段階認証

TRAILCACHE_OTP（確認コードの取得元）が設定されていて、シナリオが確認コードを扱うときは、begin にこの使い方が出る。

```
trailcache otp <SID>@<RUN> mark <宛先> --step N    # ログインボタンを押す前に、受信箱の今の中身を覚える（TOTP では要らない）
trailcache otp <SID>@<RUN> fill <宛先> --step N    # 押した後の確認コードの画面で、新しく届いたコードを入れて送る（入力欄・送るボタンは画面から見つける。
                                                 # 見つからなければ fill <宛先> <入力欄の locator> --submit "<locator>"）
```

受信箱を開いてコードを読む操作は記録しない。テストには otp.codes / otp.fill（tests/seeds/index.ts）として残り、実行のたびに新しいコードを取る。

## 引き継ぎ

```
             # --intent "..." は省略できる（操作の内容から自動で付く）
trailcache act      <SID>@<RUN> <action> <locator> [--value V] [--within "<locator>"] [--frame "<locator>"] [--dialog accept|dismiss] [--prompt "入力"] --step N
             # action: click | dblclick | rightclick | fill | type（--value の文字を 1 文字ずつ打つ） | press | select | check | uncheck | hover | upload（--value ファイル） | drag（--to "<locator>"）
trailcache check    <SID>@<RUN> <kind> [<locator>] [--value V] [--within "<locator>"] [--frame "<locator>"] --step N [--expected K]
             # kind: visible | hidden | contains_text | has_text | has_value | count | url_contains | title_contains | dialog_message | page_closed
             #       | download_name | download_contains
             # --not: 否定（含まれない・一致しない）。contains_text / has_text / has_value / url_contains / title_contains / download_* で使える
trailcache nav      <SID>@<RUN> back|forward|reload|offline|online --step N   # ブラウザの戻る・進む・再読み込み（画面の中の「戻る」ボタンは act click）・通信を切る / 戻す
trailcache tab      <SID>@<RUN> [<page>] [--close]                 # ページ（タブ・ウィンドウ）の一覧 / 切り替え / クローズ
trailcache probe    <SID>@<RUN> <locator>                          # 一致件数と候補を見る（操作しない。全フレームを横断して探す）
trailcache snapshot <SID>@<RUN> [<locator>]                        # 範囲を絞って画面を見る
trailcache undo     <SID>@<RUN> [N]                                # 直近 N 件の記録を外す
trailcache edit     <SID>@<RUN> replace|insert|delete N  # 途中の操作だけ直す（番号は steps <SID>@<RUN>）
trailcache resume-replay <SID>@<RUN> [SKIP]                        # 前回の残りを再生（SKIP: 自分で済ませた「前回の残り」の件数。失敗した操作の代わりは数えない）
trailcache use-seed <SID>@<RUN> <name> --step N                    # 手順の途中のログインを seed の再生で行う
trailcache finish   <SID>@<RUN> <feasibility> --summary "要約"      # 最後に1回（標準入力は使わない）。結果は記録から埋まる。ok でないものだけ
             #   --step-result "3:blocked:理由" / --expected-result "2:not_checked:理由" / --question "前回の探索から画面が変わった: …"
```

locator の書き方（キーごとに区切る。role の値はロール名だけ）:

```
act click role=link name=詳細を見る --within "role=article name=USB-Cケーブル" --step 2
check has_text role=link "name=カート 3" exact --value "カート 3" --step 3 --expected 1
label=数量    testid=cart-total    text=合計    placeholder=検索
```

値は既定で部分一致（`exact` で完全一致）。空白を含む値は `"name=カート 3"` のようにそのキーだけ引用符で囲む。status: ok | blocked | ambiguous | not_checked

## 生成

```
trailcache gen-input <SID>@<RUN> [--full]     # 生成ルール・探索結果・検証済みコードのドラフトを表示
                                       # 既存のテストがあり、仕分け（triage）で落ちたか探索し直して操作が変わったシナリオでは、
                                       # 変わった操作の差分だけを表示する（Edit で直す。書き直さない）。--full で全文
trailcache test      <SID>@<RUN>              # trailcache/tests/generated/<SID>.spec.ts を実行（先に Write/Edit でファイルを作る）
                                       # 通し実行（test-all）で失敗したテストは、前に実行されるテストと続けて実行して確かめる
trailcache gen-end   <SID>@<RUN> failed --notes "..."   # 失敗のまま打ち切るとき（成功は test が自動記録）
trailcache draft     <SID>@<RUN>              # LLM なしでドラフトを保存（blocked は test.fixme）
trailcache pom [--rename]                     # 画面マップの検証済みロケーターから Page Object（trailcache/tests/pages）を作り直す（gen-input / draft も自動で実行）
                                       # --rename: 保存済みのメンバー名を今の命名規則で付け直し、生成テストの参照も書き換える
```

## 親（オーケストレーター）

```
trailcache start  <spec.md> [--scenarios -|<file.json>] [--source dir,dir]
                                       # run を作る。まず LLM なしで仕様を読む（「## ID: タイトル / - 前提 / - 手順 / - 期待結果」の書式）。
                                       # 拡張子は問わない（UTF-8 のテキストなら .txt なども同じ）
                                       # 読み取れない箇所があるときだけ失敗するので、そのときはシナリオ JSON 配列を標準入力で渡す（--scenarios -）
                                       # Excel・Word・PDF・Shift_JIS など UTF-8 のテキストとして読めない仕様は、文面を使わない。
                                       #   シナリオと共通情報を JSON で渡す: {"context":"<対象URL・テストユーザーなど>","scenarios":[...],"users":[...]}
                                       # --scenarios があれば <spec.md> は省略できる（trailcache start --scenarios specs/x.json）
                                       # 全シナリオを見比べて共通操作の計画（plan）を作り、表示する
                                       # --source: 探索のヒントにする対象アプリのソース（既定: TRAILCACHE_SOURCE。"" で無効）
                                       # PowerShell では <<'EOF' が使えない。日本語を含む入力は、UTF-8 のファイルに保存して渡す（--scenarios <file> / --users <file>、classify・batch は --file <file>）か、パイプの前に $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) を実行する（しないと日本語が ? になる。CLI は文字化けした入力を受け付けない）
trailcache plan   <RUN> [--users -]           # LLM なし: 共通操作の計画（テストユーザー・共通の前提・手順の中のログイン・同じ手順で始まるシナリオ）と、
                                       # 今の状態から決めた探索の順番（seed を作るシナリオを先に。リプレイが複数失敗していれば 1 件だけ先に）を表示
                                       # テストユーザーが読み取れていない・違うときは JSON で渡して作り直す:
                                       #   [{"name":"sato","user":"sato@example.com","password":"…","labels":["佐藤"],"covers":"佐藤でログイン済み"}]
                                       # パスワードをファイルに残さないときは "password":"env:SATO_PASSWORD"（環境変数への参照。「秘密の値」の節）
trailcache prepare <RUN>                      # LLM なし: 探索の前に機械で済むことをまとめて行う
                                       #   仕分け（triage）→ リプレイ（replay）→ テストユーザーごとのログインの seed（seed-login）→ 画面マップ（crawl）→ 探索の順番
                                       # 画面マップができると、行き先の候補が複数ある手順（似た名前のリンクが同じ画面・フレームに並び、行き先が違う）を出す。
                                       #   仕様から決まらないものは、探索の前に利用者に確認して note で記録する
                                       # 機械で決められない所（推定でログインできない利用者 LOGIN-<name>・未分類のボタン MAP）だけ探索担当に任せる案内が出る。
                                       # 済んだらもう一度 prepare を実行すると続きから進む（triage 以下は個別のコマンドとしても使える）
# 時間のかかるコマンド（prepare / auto-gen / triage / replay / crawl / test-all）は 90 秒で応答を区切る:
#   終わっていなければ「RUNNING: …」を返し、サーバーで実行を続ける。同じコマンドをそのままもう一度実行すると、やり直さずに続きを待つ。
#   --wait <秒> で待つ秒数を変える（--wait 0 で最後まで待つ。既定は TRAILCACHE_CMD_WAIT_SEC = 90）
trailcache auto-gen <RUN> [--only S1,S3] [--all]
                                       # LLM なし: 機械で済む生成をまとめて行う。blocked は test.fixme、仕分けで broken は patch、
                                       # それ以外は検証済みの操作を並べたドラフト（手順ごとに test.step・データの初期化つき）を保存して実行し、通ればそのままテストにする
                                       # 「生成担当が必要:」に挙がったシナリオだけ trailcache-generator を起動する（gen-input は落ちた所だけを直す短い入力になる）
                                       # レビューの記録がある run では承認されたシナリオだけが対象（--all で全部）
trailcache triage <RUN>                       # LLM なし: 既存のテスト（仕様が前回と同じシナリオ）を1ワーカーで順に実行して仕分ける
                                       #   kept（通過）・fixme（前回 blocked のまま）→ 探索も生成もしない（replay も飛ばす）
                                       #   broken（失敗）→ replay / begin で失敗した操作だけ直し、patch で差分だけテストに当てる
                                       #   changed（仕様が前回と違う）・new（テストなし）→ 通常どおり探索・生成
trailcache patch  <SID>@<RUN>                 # LLM なし: 探索し直して変わった操作だけを既存のテストに当てて実行する
                                       # PATCHED PASSED なら生成担当は不要。当てられない・落ちるときは trailcache-generator を起動する
                                       #   （gen-input が差分だけの短い入力になる）
trailcache replay <RUN> [--only S1,S3]        # LLM なし: 過去に成功した検証済み操作を再生。通ったシナリオは探索済みになる
                                       # 対象の要素が見つからない操作は、置き換え表（trailcache/knowledge/substitutions.json）で代わりを試す（LLM なし）
                                       # 仕分けで kept / fixme のもの、この run で探索済みのものは飛ばす（--only で指定すれば再生する）
                                       # 失敗したシナリオは begin が失敗した操作の手前まで再生し、失敗した操作の修復だけを探索担当に任せる
trailcache seed-login <name> --user <id> --password <pw> [--covers "佐藤でログイン済み"] [--path /] [--run <RUN>]
                                       # --password env:SATO_PASSWORD: 環境変数の参照（「秘密の値」の節）。中身は seed・テストに残らない
                                       # 終わりのログアウト: 既定では、探索・クロール・seed の確認・生成テストはログアウトせずにブラウザを閉じる。
                                       #   同じ ID の同時ログインを断るアプリでは TRAILCACHE_LOGOUT=1 にすると、seed でログインした処理の終わり（と、ログインし直す前・
                                       #   手順の途中で利用者を切り替える前）にログアウトしてから閉じる。生成テストは afterEach でログアウトする（失敗した後も）。
                                       #   ログアウトの操作（「ログアウト」などの名前のリンク・ボタン）は seed-login・save-seed がログイン後の画面から見つけて seed に覚え、
                                       #   seed-login は押して確かめる。見つからない・違うときは trailcache/knowledge/seeds/<name>.json の logout.target を書く（メニューの中にある場合など）。
                                       #   seed ごとに変えるときは同じファイルに "logoutOnEnd": true / false（全体の設定より優先）。
                                       #   この仕組みが入る前に生成したテストには afterEach が無い（draft で作り直すと入る）
                                       # 同じ ID の同時ログイン: 既定では、並列の探索・クロールが同じ ID で同時にログインする。断るアプリ・前のログインを切るアプリでは
                                       #   TRAILCACHE_EXCLUSIVE_LOGIN=1 にすると、同じ利用者（同じ ID でログインする seed）を同時に 1 つの処理だけが使う:
                                       #   探索の順番（plan）は同じ利用者のシナリオを別の段に分け、use-seed・crawl・seed の確認は前の処理が終わる（finish する）まで待つ
                                       #   （探索担当の use-seed は 90 秒待って空かなければ「使用中」を返す）。seed ごとに変えるときは "exclusive": true / false。
                                       #   ふつうは TRAILCACHE_LOGOUT=1 と一緒に使う。生成テストの実行（test・test-all）は別プロセスなので、探索と同時に走らせない
                                       # LLM なし: ログイン画面の利用者名・パスワード欄とログインボタンを推定して操作し、ログイン済みの seed を作る
                                       # ログイン画面は --path（既定は baseURL のパス。http://host/app/ なら /app/）を開いて飛ばされた先。別ドメインの IdP なら TRAILCACHE_ALLOWED_ORIGINS に足す
                                       # ログインを始める場所が入口（baseURL）と違うアプリでは、TRAILCACHE_LOGIN_PATH（設定ファイルの loginPath。パスか完全な URL）に書く:
                                       #   seed-login と prepare のログインの seed はそこを開いて入力し（--path が優先）、ログインなしの crawl はそこも起点にする。
                                       #   別オリジンの URL なら、そのオリジンへの通信も許可される
                                       # 推定できないときは、--run があればその run にログインの仕事 LOGIN-<name> を用意する
                                       #   （trailcache-explorer を「LOGIN-<name>@<RUN> を探索してください。」で起動。begin にやり方が出る）。
                                       #   探索担当が save-seed して finish すると、サーバーが seed の関数を Playwright で 2 回実行して確かめる
                                       #   （ログインできなければ seed を残さない）。--run が無ければ失敗を返す
                                       # 作った seed は、seed の関数（tests/seeds/index.ts）をテストと同じく Playwright で 2 回続けて実行して確かめる
                                       #   （推定・ログインの仕事・prepare の既存の seed のどれも。通らなければ推定の失敗として扱い、seed を残さない）。
                                       #   同じ利用者を同時に使わない設定の seed は、その利用者の番を取ってから実行し、毎回ログアウトさせる
trailcache crawl  [--run <RUN>] [--seed sato,suzuki] [--start /products] [--max 20] [--no-probe] [--no-access]
                                       # 開始位置（--start）の既定は baseURL のパス（http://host/app/ なら /app/。サーバーの直下 / ではない）
                                       # --seed を付けた crawl は、seed の再生が終わった画面（ログイン後の画面）から始め、入口はその次にたどる
                                       #   （入口がログイン画面そのもののアプリ・ログインすると業務の画面が別の場所で開くアプリでも、ログイン後の画面が起点になる）
                                       # フレームで組んだ画面は、中のページも（入れ子のフレームも）画面としてたどる
                                       # ログイン後の画面を URL で直接開くとログインが切れる・ウィンドウが閉じるアプリ（画面を離れるとセッションを切る処理がある）では、
                                       #   気付いた時点でログインし直し、seed の再生が終わった画面からリンク・ボタンを押してたどる（LLM なし。画面マップの leaveGuard に覚え、
                                       #   次からは最初からそうする。押して行けない画面はたどれない。--start と、ほかの利用者の画面を開けるかの確認は使えない）
                                       # LLM なし: リンクをたどって画面マップ（trailcache/knowledge/screen-map.json）に画面・要素を追加
                                       # ボタンは trailcache/knowledge/buttons.json の判断で safe のものだけ押し（1画面 8 個まで）、画面遷移・新しいタブ・
                                       # 押して出た要素とリンクも足す。データが変わりそうな名前（送信・削除・ログアウトなど）は機械で押さないと決める
                                       # 決められなかったボタンがあれば「未分類のボタン N 個」と MAP@<RUN> が出る
                                       #   → trailcache-explorer を「MAP@<RUN> を探索してください。」で起動して分類させ、もう一度 crawl
                                       # --no-probe: ボタンを押さない（リンクだけ）
                                       # seed が 2 つ以上なら、ほかの利用者が見つけた画面を各利用者で開き直し、開けるか（開ける・制限あり・
                                       #   開けない・存在しない・別の画面に移る）を画面マップに記録する。begin の画面マップにも「開ける / 開けない」が出る
                                       #   --no-access: この確認をしない
                                       # 画面は業務ごとに分類する（URL の区切りごと。どの画面にも共通する先頭は飛ばす。名前はリンク・見出しから）。
                                       #   trailcache/knowledge/areas.json で決められる: {"areas":[{"label":"経費申請","paths":["/expenses","/print"]}]}
trailcache classify MAP@<RUN> <<'EOF'         # 探索担当がボタンを分類する（begin MAP@<RUN> の一覧の id。verdict: safe | side_effect | needs_input | unknown）
[{"id":"b1","verdict":"safe","reason":"詳細を開くだけ"}]
EOF
                                       # ファイルで渡すなら classify MAP@<RUN> --file <json>（PowerShell ではこちら）
                                       # --seed を複数指定すると利用者ごとにたどる（--max は seed ごと）。ID らしい区切り（12, EX-1016）は :id にまとめる
                                       # テナントの区切りは :scope、一覧から開く読める名前の詳細（/items/<名前> が 5 件以上）は :slug にまとめる（screen-map.json の params）
                                       # --run: 進み具合をその run に記録し、ダッシュボードの「画面遷移」でクロールから探索まで続けて見られる
                                       #        （省略時はクロールだけの run を作る）
trailcache map [<SID>@<RUN>] [--focus /cart] [--depth 1] [--all] [--nav]
                                       # 画面遷移図（Mermaid）を出力。既定は探索で通った遷移だけで、共通ナビは1つのノードにまとめる
                                       # <SID>@<RUN>: そのシナリオが通った画面の順路 / --focus: その画面から --depth 本以内だけ
                                       # --all: クローラーが見つけただけの遷移も点線で / --nav: 共通ナビも画面ごとの線にする
trailcache report <RUN>                       # 実現可能性レポート（report.md）を書き出し要約を表示
trailcache note   <SID>@<RUN> "補足"          # 探索の前に利用者に確かめたこと（行き先の候補が複数ある手順でどれを指すか、など）を記録する。
                                       # begin の「利用者からの補足」で探索担当に渡る（レビューと違い、生成してよいかには関わらない）。補足を省くと一覧
trailcache review <RUN>                       # レビュー結果の一覧（ダッシュボードでの承認・回答・コメント）
trailcache review <SID>@<RUN> approve|reexplore|exclude [--notes "..."]   # チャットで受けた判断を記録する
trailcache status <RUN>                       # シナリオごとの探索・レビュー・生成状況
trailcache test-all <RUN>                     # 生成したテストを全部、1ワーカーで順に実行する（通し実行）。前のテストの影響で落ちるテストを見つける
                                       # 失敗したシナリオは trailcache-generator を再び起動して直す（gen-input に失敗の内容が出る）
```

## サーバー・その他

```
trailcache server start|stop|status           # 常駐サーバー（ブラウザ保持 + ダッシュボード）。他のコマンドが自動起動する
trailcache explore|generate|pipeline ...      # Claude API 直結モード（要 ant auth login / ANTHROPIC_API_KEY）
trailcache help [explore|generate|orchestrate]
trailcache init --agent claude|codex|copilot|all [--base-url <URL>]   # 設定ファイルと、ツールごとのスキル・カスタムエージェントを書き出す
```
