# VaultNest

[![MIT license](https://img.shields.io/badge/license-MIT-blue?style=for-the-badge)](LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white&style=for-the-badge)](https://discord.gg/)
<a href='https://ko-fi.com/Q7R42BNLUM' target='_blank'><img height='28' style='border:0px;height:28px;' src='https://storage.ko-fi.com/cdn/kofi4.png?v=6' border='0' alt='Buy Me a Coffee at ko-fi.com' /></a>
<a href="https://www.buymeacoffee.com/k4zuki02h4t4" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-violet.png" alt="Buy Me a Coffee" height='28' border='0' style="border:0px;height:28px" ></a>

[English](README.md) | 日本語

Vault Nest は、Obsidian の vault を Dropbox と同期するコミュニティプラグインです。PC とモバイルの両方で動きます。利用には Dropbox のアカウントが必要です。

編集すると自動で同期します。複数の端末で同じファイルを編集した場合は、重なる部分がなければ自動でマージし、まとめられない場合はどちらも消さず、競合コピーとして残します。一度に大量のファイルが消えるような同期では、実行前に確認を求めます。安全のため、同期そのものを止めることもあります。大切なノートを失わないことを、いちばん大事にしています。

> **開発中のソフトウェアです（バージョン 0.4.2）**
> 試す場合は、必ず vault のバックアップを取ってから使ってください。

## 特徴

- Dropbox 同期：Dropbox の App Folder（`アプリ/VaultNest Obsidian/`）だけを使うので、Dropbox 全体へのアクセスは求めません
- vault ごとのフォルダ：App Folder の中に vault 名のフォルダを作り、その中だけを同期します。1つの Dropbox アカウントで複数の vault を同期できます
- 自動同期：Obsidian の起動時、編集が止まってから数秒後、アプリに戻ってきたとき、開いたままのときは30秒ごとに同期します
- 3方向マージ：同じ Markdown ファイルを複数端末で編集しても、重ならない変更は自動でまとめます。frontmatter（ファイルの先頭に書く設定部分）も項目ごとにマージします
- 競合コピー：自動でまとめられない編集は、どちらかを消すのではなく競合コピーとして残します
- 取り消し用の控え：マージの前と、同期先が元に戻せない削除の前に、前の版をプラグイン専用フォルダ（`.obsidian/plugins/vaultnest/versions`）へ平文のファイルとして残します。同期はされません。手作業で元に戻すための控えです。保持は30日までで、整理のときに1ファイルの片側につき20件、全体で200MBまでに減らします。最新の控えと同じ内容は二重に残しません
- 大量削除ガード：20件以上、または全体の10%を超える削除を含む同期は、実行前に確認します
- vault の取り違え防止：リモートフォルダに目印ファイル（`.vaultnest.json`）を置き、別の vault のフォルダとは同期しません。フォルダが消えたり空になったりした場合は、ローカルのファイルを消したりせず、同期を止めます
- トークンの安全な保管：Dropbox のアクセストークンは Obsidian の SecretStorage にだけ保存し、vault 内のファイルには書きません
- PC・モバイル両対応：同じプラグインがデスクトップ版とモバイル版の Obsidian で動きます
- 英語・日本語対応：Obsidian の表示言語に合わせて UI が切り替わります

## 動作環境

- Obsidian 1.15.1 以上
- Dropbox アカウント（必須です。アカウントがないと同期できません）

## インストール

現在は手動インストールのみです。

1. [最新のリリース](https://github.com/k4zuki02h4t4/vaultnest/releases/latest)から `main.js` と `manifest.json` をダウンロードします
2. vault の `.obsidian/plugins/vaultnest/` フォルダを作り、`main.js` と `manifest.json` を置きます
3. Obsidian の「設定 > コミュニティプラグイン」で Vault Nest を有効にします

## ビルド方法

必要なものは Node.js と npm です。

```sh
git clone https://github.com/k4zuki02h4t4/vaultnest.git
cd vaultnest
npm ci
npm run build
```

`npm run build` で型チェックが走り、プラグイン本体の `main.js` が生成されます。

開発時によく使うコマンド:

| コマンド | 内容 |
| --- | --- |
| `npm run dev` | 変更を監視して `main.js` を自動で再生成します |
| `npm test` | テストを実行します |
| `npm run typecheck` | 型チェックだけを実行します |

## 使用方法

### 1. Dropbox に接続する

1. Obsidian の「設定 > Vault Nest」を開きます
2. 「Dropbox 接続」の「接続する」を押します
3. ブラウザで Dropbox の認可画面が開くので、アクセスを許可します
4. 自動で Obsidian に戻り、接続が完了します

認可には Dropbox の App Folder へのアクセスだけを使います。パスワードがプラグインに渡ることはありません。

### 2. 同期する

接続が終われば、あとは自動で同期されます。

- 編集すると、入力が止まってから約2秒後に同期します（入力中も最大60秒に1回は同期します）
- Obsidian を開いたときや、Obsidian の画面に戻ったときにも同期します
- Obsidian を開いたままのときは、30秒ごとに同期します
- いますぐ同期したいときは、リボンの同期アイコンか、コマンドパレットの「今すぐ同期」を使います

初めての同期では、ローカルとリモートのファイルを突き合わせて取り込みます。このとき削除は行われません。

同期先は、App Folder の中の vault 名のフォルダ（例：`アプリ/VaultNest Obsidian/Personal/`）です。同じ名前の vault は同じフォルダを使うので、別々の vault として扱いたいときは vault の名前を変えてください。

バージョン 0.1.x から更新した場合は、初回の同期で App Folder の直下にあったファイルが vault 名のフォルダへ自動で移動します。移動が終わるまでは、他の端末で旧バージョンのまま同期しないでください。どの端末も早めに 0.2.0 以降へ更新しておくと安心です。

### 3. 設定項目

| 項目 | 内容 |
| --- | --- |
| Dropbox 接続 | Dropbox に接続します。接続を解除すると、Dropbox 側の認可も取り消します |
| 自動同期 | 自動同期のオン・オフを切り替えます |
| この端末では同期を止める | 共存モードです。この端末では Dropbox アプリや Dropsync など別の方法で同期している場合に使います |
| デバッグログ | この端末に詳細なログを記録します（初期設定はオフ）。ログにトークンは含まれず、端末の外に出ることもありません |

### 4. 同期が止まったとき

安全のために同期を止めた場合は、通知に理由が表示されます。設定画面には、状況に応じた復旧用の操作があります。

- 同期を修復：この端末の同期情報を消去し、いちから同期し直します。ファイルは何も削除されず、次回の同期では統合とコピーが行われます
- この端末のファイルを正とする：この端末で本当に大量のファイルを消した場合に使います。現在のローカルを正として、削除を他の端末にも反映します（大量削除の確認はそのまま行われます）
- 目印ファイルを修復：リモートの目印ファイル（`.vaultnest.json`）が読めなくなったときに、この vault の目印として書き直します

別の vault のフォルダに接続してしまった場合は、これらの操作ではなく接続を解除してください。

## ネットワークの利用とプライバシー

- 通信先は Dropbox だけです。ファイルの送受信には Dropbox の API を、サインインの認可には Dropbox の Web サイトを使います
- ファイルは、自分の Dropbox アカウントの App Folder を経由して端末間でやり取りします。他の場所へ送ることはありません
- テレメトリはありません。利用状況データは、端末側・サーバー側のどちらでも集めません。広告も表示しません
- 読み書きするのは vault 内のファイルだけです。vault の外にあるファイルを開くことはありません
- プラグインは無料です。寄付は任意で、寄付によって使える機能が増えることはありません

詳しくは[プライバシーポリシー](docs/privacy-policy.html)を見てください。

## 現在の制限

- 同期先は Dropbox のみです。他のプロバイダ（次の候補は Google Drive）を増やせる設計にはなっています
- `.obsidian` フォルダは同期しません（設定やプラグイン構成は端末ごとに分かれます）
- 同期できるファイルサイズの上限は初期設定で 50 MB です
- 暗号化は未実装です（将来のバージョンで、オン・オフできる機能として追加する予定です）

## 寄付

開発を応援したい場合は、上のボタンから GitHub Sponsors / Ko-fi / Buy Me a Coffee を利用できます。見返りのない純粋な寄付で、プラグインの機能に差はつきません。

## 利用しているソフトウェア

3方向マージのために、[node-diff3](https://www.npmjs.com/package/node-diff3)（MIT License）を同梱しています。その diff のコードは Project Synchrotron が出どころです。著作権表示は次のとおりです。

> Copyright (c) 2006, 2008 Tony Garnock-Jones and LShift Ltd.
> Copyright (c) 2019-2026 Bryan Housel

## ライセンス

[MIT License](LICENSE)

Vault Nest はコミュニティプラグインです。Obsidian や Dropbox の公式プラグインではありません。
