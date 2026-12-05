export type Locale = "en" | "ja";

const en = {
  "command.syncNow": "Sync now",
  "settings.debugLog": "Debug log",
  "settings.debugLog.desc":
    "Write detailed debug logs. The logs stay on this device and contain no account credentials.",
  "settings.connection": "Dropbox connection",
  "settings.connect": "Connect",
  "settings.disconnect": "Disconnect",
  "settings.autoSync": "Automatic sync",
  "settings.paused": "Pause sync on this device",
  "settings.paused.desc":
    "Use this when another tool (such as the Dropbox app or Dropsync) already syncs this vault on this device, so the vault is not synced twice.",
  "notice.notConnected": "Vault Nest: not connected yet. Connect to Dropbox in the settings.",
  "notice.authOpened":
    "Vault Nest: finish the authorization in your browser. You will be sent back here automatically.",
  "notice.authDenied": "Vault Nest: authorization was cancelled or denied.",
  "notice.authLinkStale":
    "Vault Nest: that authorization link is no longer active. Press Connect and try again.",
  "notice.connected": "Vault Nest: Dropbox connected.",
  "notice.authFailed": "Vault Nest: authorization failed. Please try again.",
  "notice.authFollowUpFailed":
    "Vault Nest: authorization succeeded, but updating the settings afterwards failed. Reopen the settings to check the state.",
  "notice.disconnected": "Vault Nest: Dropbox disconnected.",
  "notice.revokeFailed":
    "Vault Nest: the authorization could not be revoked at Dropbox. To be safe, remove VaultNest Obsidian in Dropbox Settings > Connected apps.",
  "notice.halted": "Vault Nest: sync stopped for safety",
  "notice.deferredView":
    "Vault Nest: sync is waiting for '{name}', which is open in a view that cannot be saved automatically. Open it in the normal editor, or close that view, to let sync continue.",
  "notice.deferredEditor":
    "Vault Nest: sync is waiting for '{name}', which is being edited somewhere that cannot be saved automatically (for example, inside a canvas). Finish editing there to let sync continue.",
  "notice.deferredSaveFailed":
    "Vault Nest: sync is waiting for '{name}', which the open editor could not save.",
  "modal.massDeletion.title": "This sync needs your confirmation",
  "modal.massDeletion.intro":
    "Vault Nest did not see these changes happen in this vault. They come from the other side, or from a scan that may be incomplete. Deletions you made in this vault yourself are not counted here, but they go ahead too if you continue.",
  "modal.massDeletion.local":
    "{count} files in this vault would be deleted because they are gone from Dropbox. Each one is moved to the trash after a copy is saved in Vault Nest's version folder (kept for up to 30 days). If a copy cannot be saved, that file is left in place.",
  "modal.massDeletion.remote":
    "{count} files in Dropbox would be deleted because they look missing in this vault.",
  "modal.massDeletion.witnessed":
    "{count} more files in Dropbox would be deleted because you deleted them in this vault. These are not counted above.",
  "modal.massDeletion.emptiedLocal":
    "{count} files that had content are now empty in this vault. Their copies in Dropbox would be overwritten with the empty content.",
  "modal.massDeletion.emptiedRemote":
    "{count} files that had content are now empty in Dropbox. Their copies in this vault would be overwritten with the empty content.",
  "modal.massDeletion.footer":
    "If you did not expect this, choose Cancel. Nothing is changed.",
  "modal.cancel": "Cancel",
  "modal.continue": "Continue",
  "settings.resetLink": "Reset the link to the Dropbox folder",
  "settings.resetLink.desc":
    "For when sync stays stopped: forgets what this device knows about past syncs and links again from scratch. Nothing is deleted; the next sync only merges and copies.",
  "settings.resetLink.button": "Reset link",
  "settings.trustLocal": "Trust this device's files",
  "settings.trustLocal.desc":
    "For when you really did delete many files on this device: treats the current local files as the truth, so the deletions are applied to other devices too. The mass-deletion confirmation still applies.",
  "settings.trustLocal.button": "Trust this device",
  "settings.trustLocal.confirm":
    "Files that are missing on this device will be deleted in Dropbox and on other devices after one more confirmation. Files whose content differs become conflict copies, so no edit is overwritten. Continue?",
  "notice.linkReset": "Vault Nest: link reset. The next sync will re-link safely.",
  "notice.resolutionRefused":
    "Vault Nest: this action does not fix what stopped the sync. If the Dropbox folder belongs to a different vault, disconnect instead.",
  "notice.resolutionFailed": "Vault Nest: the action failed. Please try again.",
  "notice.markerRepaired": "Vault Nest: marker repaired. Sync will resume.",
  "notice.busy": "Vault Nest: busy with another action. Try again in a moment.",
  "settings.busy.connect": "Connecting to Dropbox…",
  "settings.busy.scope-upgrade": "Updating the Dropbox connection…",
  "settings.busy.disconnect": "Disconnecting from Dropbox…",
  "settings.busy.sharing-enable": "Turning on note sharing. Checking your notes…",
  "settings.busy.sharing-resume": "Resuming note sharing. Checking your notes…",
  "settings.busy.sharing-disable": "Turning off note sharing…",
  "settings.busy.reset-link": "Resetting the link to Dropbox…",
  "settings.busy.trust-local": "Applying this device's state…",
  "settings.busy.repair-marker": "Repairing the marker file…",
  "settings.busy.restore-marker": "Restoring the sharing marker…",
  "settings.busy.trigger-key": "Changing the property name…",
  "settings.busy.approve-batch": "Applying the approved changes…",
  "settings.busy.list-shares": "Loading shared links…",
  "settings.busy.revoke-all": "Revoking all shared links…",
  "notice.markerUnsupported":
    "Vault Nest: the synced folder in Dropbox was written by a newer version of Vault Nest. Update Vault Nest to sync it.",
  "notice.invalidVaultName":
    "Vault Nest: this vault's name cannot be used as a folder name in Dropbox. Rename the vault to sync.",
  "notice.layoutForeignRoot":
    "Vault Nest: files that do not belong to this vault are at the top of Vault Nest's folder in Dropbox, so sync stopped for safety. In Dropbox, move them into a folder named after their own vault, or delete them. If they are this vault's files left by an older version, update Vault Nest on a device that already syncs this vault; it will move them.",
  "notice.layoutRenamed":
    "Vault Nest: this vault's synced files were found under a different folder name in Dropbox. The vault may have been renamed. Sync stopped for safety. Folder found",
  "notice.layoutMigrated":
    "Vault Nest: your synced files in Dropbox were moved into a folder named after this vault.",
  "notice.layoutBlocked":
    "Vault Nest: a name conflict in Dropbox blocks moving your files into this vault's folder. Sync stopped for safety. Check Vault Nest's folder in Dropbox for a file or folder with a conflicting name, including inside any '.vaultnest-migrating' folder there.",
  "settings.repairMarker": "Repair the marker file",
  "settings.repairMarker.desc":
    "For when sync stops because the marker file in Dropbox (.vaultnest.json) is unreadable: rewrites it as this vault's marker.",
  "settings.repairMarker.button": "Repair marker",
  "settings.sharing.heading": "Note sharing links",
  "settings.support.heading": "Support",
  "settings.sharing.enable": "Share notes with public links",
  "settings.sharing.enable.desc":
    "Creates a Dropbox link for each note whose '{key}' property is true, and writes the link to the note's sharelink property. Turning this off does not revoke existing links: they stay public. To revoke them, use \"Revoke all links\" below before turning this off.",
  "settings.sharing.encryption": "Sharing is unavailable while encryption is on.",
  "settings.sharing.triggerKey": "Property that marks notes to share",
  "settings.sharing.triggerKey.desc":
    "Notes with this property set to true are shared. All devices that sync this vault use the same name. If you also use Obsidian Publish, choose a different name.",
  "settings.sharing.triggerKey.apply": "Apply",
  "settings.sharing.triggerKey.confirmTitle": "Change the property that marks notes to share",
  "settings.sharing.triggerKey.confirmBody":
    "With the name '{key}': {create} notes get a new link, {revoke} links are revoked, and {unpublish} notes get '{key}: false'. Continue?",
  "settings.sharing.list": "Shared notes",
  "settings.sharing.list.desc":
    "Links on this vault's files. Links Vault Nest does not manage are only listed here; remove them in Dropbox. A link on a parent folder keeps a note visible even after the note's own link is revoked; Vault Nest does not manage folder links.",
  "settings.sharing.list.load": "Load list",
  "settings.sharing.list.managed": "Managed",
  "settings.sharing.list.unmanaged": "Not managed (remove in Dropbox)",
  "settings.sharing.list.empty": "No links.",
  "settings.sharing.pending.create": "Waiting for approval: create links for {count} notes",
  "settings.sharing.pending.destructive":
    "Waiting for approval: revoke links or set the property to false for {count} notes",
  "settings.sharing.pending.approve": "Approve",
  "settings.sharing.revokeAll": "Revoke all links",
  "settings.sharing.revokeAll.desc":
    "Revokes every link Vault Nest manages, pauses sharing on every device of this vault, and turns sharing off on this device.",
  "settings.sharing.revokeAll.button": "Revoke all",
  "settings.sharing.revokeAll.confirm":
    "Sharing is paused for the whole vault first, and every device follows it. Then every link Vault Nest manages is revoked, and sharelink is removed from those notes. Continue?",
  "settings.sharing.paused": "Sharing is paused for this vault.",
  "settings.sharing.resume": "Resume sharing",
  "settings.sharing.scopeMissing":
    "The Dropbox connection is missing the sharing permission. Reconnect, signing in with the same Dropbox account you connected first, and allow every permission Dropbox asks for.",
  "settings.sharing.reauth": "Reconnect to Dropbox",
  "settings.sharing.markerLost":
    "This vault's sharing settings were removed, probably by a device running an older version of Vault Nest. Sharing is stopped.",
  "settings.sharing.markerRestore": "Restore settings",
  "modal.sharing.enable.title": "Turn on note sharing",
  "modal.sharing.enable.body":
    "• Anyone who has a link can read the note. Revoking a link cannot take back what was already read or saved.\n• Every sync publishes the latest content, including comments (%% … %%) and properties.\n• If you delete a link in Dropbox, the note's '{key}' becomes false and sharelink is removed.\n• If you add a link to a note's file in Dropbox and the note has no sharelink, Vault Nest picks it up: '{key}' becomes true and sharelink is written. To stop sharing, set '{key}' to false and keep sharelink (the link is revoked), or delete the link in Dropbox.\n• If you use Obsidian Publish or a similar tool with the same property name, choose a different name: a removed link sets the property to false, which also takes the note off that site, and a link picked up from Dropbox sets it to true, which publishes the note there.",
  "modal.sharing.reauth.body":
    "This is a one-time reconnect. Your current Dropbox connection was made before sharing permissions were included in the connect step, so Vault Nest needs to connect once more. Your browser will open next. Sign in with the same Dropbox account you connected first, and allow every permission Dropbox asks for. After this, turning on sharing needs no further sign-in.",
  "modal.sharing.preview.title": "First sharing run on this device",
  "modal.sharing.preview.body":
    "The first run creates {create} new links, keeps {adopt} existing links, picks up {adoptPublish} Dropbox links that Vault Nest was not tracking (setting '{key}' to true on those notes), revokes {revoke} links, sets '{key}' to false on {unpublish} notes, and removes sharelink from {remove} notes.",
  "modal.disconnect.title": "Disconnect Dropbox",
  "modal.disconnect.body":
    "After disconnecting, Vault Nest can no longer revoke the links it created. Revoke all links first?",
  "modal.disconnect.revokeFirst": "Revoke all, then disconnect",
  "modal.disconnect.only": "Disconnect only",
  "notice.sharing.created": "Vault Nest: created share links for {count} notes{names}.",
  "notice.sharing.revoked": "Vault Nest: revoked the share links of {count} notes{names}.",
  "notice.sharing.unresolved":
    "Vault Nest: {count} notes{names} still have a share link that could not be revoked, because the notes' sharing properties could not be read. The link stays active until the properties are fixed or the link is deleted in Dropbox.",
  "notice.sharing.unpublished":
    "Vault Nest: the Dropbox links of {count} notes{names} no longer exist, so '{key}' was set to false. This happens when a link is deleted in Dropbox, and sometimes after a note is renamed or duplicated. To share a note again, set '{key}' back to true.",
  "notice.sharing.adoptedPublished":
    "Vault Nest: {count} notes{names} had Dropbox share links that Vault Nest was not tracking. Vault Nest picked them up: '{key}' was set to true, and these notes are now shared through Vault Nest. If you also use Obsidian Publish or a similar tool with the same property name, these notes are now published there too. To avoid that, choose a different property name in the Vault Nest settings. To stop sharing a note, set '{key}' to false and keep its sharelink, or delete the link in Dropbox.",
  "notice.sharing.invalid":
    "Vault Nest: the '{key}' value of '{name}' could not be read as true or false. Sharing skips this note.",
  "notice.sharing.nonPublic":
    "Vault Nest: the link of '{name}' is not public (for example, because of a team policy). The link is used as-is.",
  "notice.sharing.failing":
    "Vault Nest: creating a link for '{name}' keeps failing. Sharing may be restricted for this account.",
  "notice.sharing.pending":
    "Vault Nest: {count} sharing changes are waiting for your approval in the settings.",
  "notice.sharing.missingScope":
    "Vault Nest: sharing stopped because the Dropbox connection does not include the sharing permission. Open the settings and reconnect to Dropbox once.",
  "notice.sharing.markerLost":
    "Vault Nest: sharing stopped because the vault's sharing settings were removed, probably by a device running an older version of Vault Nest. Open the settings to restore them. This can happen again until every device runs a current version.",
  "notice.sharing.accountChanged":
    "Vault Nest: you signed in with a different Dropbox account, or the account could not be confirmed. Sharing was not turned on, and the connection was not changed.",
  "notice.sharing.connectFirst":
    "Vault Nest: Dropbox is not connected. Connect to Dropbox in the settings first, then turn on sharing.",
  "notice.sharing.accountUnknown":
    "Vault Nest: this connection has no stored account ID, so it cannot be upgraded safely. Disconnect Dropbox once in the settings and connect again, signing in with the same account. After that, turning on sharing needs no further sign-in.",
  "notice.sharing.scopeNotGranted":
    "Vault Nest: Dropbox did not grant the sharing permission, so sharing stays off. Try again from the sharing settings, and allow every permission Dropbox asks for.",
  "notice.sharing.enabled": "Vault Nest: note sharing is on.",
  "notice.sharing.disabled":
    "Vault Nest: sharing is off on this device. Existing links stay public, and this device no longer revokes them. To revoke them, delete them in Dropbox, or turn sharing back on and use \"Revoke all links\" in the settings.",
  "notice.sharing.markerPending":
    "Vault Nest: the vault's sharing settings could not be saved right now. They will be saved on the next sync.",
  "notice.sharing.revokeAllFailed":
    "Vault Nest: the pause could not be saved, so nothing was revoked. Try again when you are online.",
  "notice.sharing.revokeAllDone":
    "Vault Nest: revoked {count} links. Sharing is paused for this vault and off on this device.",
  "notice.sharing.revokeAllIncomplete":
    "Vault Nest: revoked {count} links, but some could not be revoked. Later syncs will retry the rest, and sharing stays paused for this vault until they are revoked. Dropbox stays connected so the remaining links can still be revoked.",
  "notice.sharing.pauseKept":
    "Vault Nest: sharing stays paused. After you chose to resume, sharing for this vault was paused again — for example by \"Revoke all links\" on another device — so the resume was not applied. To resume, use \"Resume sharing\" in the settings.",
  "notice.sharing.markerRestored": "Vault Nest: the sharing settings were restored.",
  "notice.sharing.unavailable": "Vault Nest: sharing is not available for this connection.",
  "notice.sharing.invalidKey":
    "Vault Nest: that property name cannot be used. Use a name without spaces, line breaks, ':' or '#'.",
} as const;

export type MessageKey = keyof typeof en;

const ja: Record<MessageKey, string> = {
  "command.syncNow": "今すぐ同期",
  "settings.debugLog": "デバッグログ",
  "settings.debugLog.desc":
    "詳細なデバッグログを書き出します。ログはこの端末だけに保存され、アカウントの認証情報は含まれません。",
  "settings.connection": "Dropbox に接続",
  "settings.connect": "接続",
  "settings.disconnect": "接続を解除",
  "settings.autoSync": "自動同期",
  "settings.paused": "この端末では同期を一時停止",
  "settings.paused.desc":
    "Dropbox アプリや Dropsync など、別のツールがこの端末でこの vault をすでに同期している場合に使います。vault が二重に同期されるのを防ぎます。",
  "notice.notConnected": "Vault Nest: まだ接続されていません。設定から Dropbox に接続してください。",
  "notice.authOpened":
    "Vault Nest: ブラウザで認証を完了してください。完了すると自動的にここへ戻ります。",
  "notice.authDenied": "Vault Nest: 認証がキャンセルまたは拒否されました。",
  "notice.authLinkStale":
    "Vault Nest: この認証リンクはもう有効ではありません。「接続」を押してやり直してください。",
  "notice.connected": "Vault Nest: Dropbox に接続しました。",
  "notice.authFailed": "Vault Nest: 認証に失敗しました。もう一度お試しください。",
  "notice.authFollowUpFailed":
    "Vault Nest: 認証は成功しましたが、その後の設定の更新に失敗しました。設定画面を開き直して状態を確認してください。",
  "notice.disconnected": "Vault Nest: Dropbox との接続を解除しました。",
  "notice.revokeFailed":
    "Vault Nest: Dropbox 側の認証を取り消せませんでした。念のため、Dropbox の設定 > 「接続済みのアプリ」から VaultNest Obsidian を削除してください。",
  "notice.halted": "Vault Nest: 安全のため同期を停止しました",
  "notice.deferredView":
    "Vault Nest: 同期は「{name}」を待っています。このファイルは自動保存できないビューで開かれています。通常のエディタで開き直すか、そのビューを閉じると同期が再開します。",
  "notice.deferredEditor":
    "Vault Nest: 同期は「{name}」を待っています。このファイルは自動保存できない場所（キャンバスの中など）で編集中です。そこでの編集を終えると同期が再開します。",
  "notice.deferredSaveFailed":
    "Vault Nest: 同期は「{name}」を待っています。開いているエディタがこのファイルを保存できませんでした。",
  "modal.massDeletion.title": "この同期には確認が必要です",
  "modal.massDeletion.intro":
    "次の変更は、この vault で行われたところを Vault Nest は見ていません。反対側から来た変更か、不完全かもしれないスキャンの結果です。この vault であなた自身が行った削除は、ここでは数えませんが、続行すればそのまま実行されます。",
  "modal.massDeletion.local":
    "Dropbox から無くなったため、この vault の {count} 個のファイルが削除されます。削除する前に、1つずつコピーを Vault Nest のバージョン用フォルダに保存し（最長30日間残ります）、そのあとゴミ箱に移します。コピーを保存できなかったファイルは、そのまま残ります。",
  "modal.massDeletion.remote":
    "この vault で見つからないため、Dropbox の {count} 個のファイルが削除されます。",
  "modal.massDeletion.witnessed":
    "この vault であなたが削除したため、Dropbox の {count} 個のファイルも削除されます。これらは上の数には含まれません。",
  "modal.massDeletion.emptiedLocal":
    "中身があった {count} 個のファイルが、この vault で空になっています。Dropbox 側のファイルが、空の内容で上書きされます。",
  "modal.massDeletion.emptiedRemote":
    "中身があった {count} 個のファイルが、Dropbox で空になっています。この vault 側のファイルが、空の内容で上書きされます。",
  "modal.massDeletion.footer":
    "心当たりがなければ、キャンセルを選んでください。何も変更されません。",
  "modal.cancel": "キャンセル",
  "modal.continue": "続行",
  "settings.resetLink": "Dropbox フォルダとのリンクをリセット",
  "settings.resetLink.desc":
    "同期が止まったまま動かないときに使います。この端末が覚えている過去の同期の情報を消去し、最初からリンクし直します。ファイルは何も削除されず、次回の同期では統合とコピーだけが行われます。",
  "settings.resetLink.button": "リンクをリセット",
  "settings.trustLocal": "この端末のファイルを信頼する",
  "settings.trustLocal.desc":
    "この端末上で実際に多数のファイルを削除した場合に使用します。現在のローカルファイルを正として扱い、削除内容をほかのデバイスにも反映します。多数のファイルを削除する際の確認は引き続き表示されます。",
  "settings.trustLocal.button": "この端末を信頼",
  "settings.trustLocal.confirm":
    "この端末にないファイルは、もう一度確認したうえで Dropbox とほかの端末から削除されます。内容が異なるファイルは競合コピーになるため、編集内容が上書きされることはありません。続行しますか？",
  "notice.linkReset": "Vault Nest: リンクをリセットしました。次回の同期で安全にリンクし直します。",
  "notice.resolutionRefused":
    "Vault Nest: この操作では、同期が止まった原因は解消されません。Dropbox のフォルダが別の vault のものである場合は、代わりに接続を解除してください。",
  "notice.resolutionFailed": "Vault Nest: 操作に失敗しました。もう一度お試しください。",
  "notice.markerRepaired": "Vault Nest: マーカーファイルを修復しました。同期を再開します。",
  "notice.busy": "Vault Nest: 別の処理を実行中です。しばらくしてからもう一度お試しください。",
  "settings.busy.connect": "Dropbox に接続しています…",
  "settings.busy.scope-upgrade": "Dropbox との接続を更新しています…",
  "settings.busy.disconnect": "Dropbox との接続を解除しています…",
  "settings.busy.sharing-enable": "ノートの共有をオンにしています。ノートを確認中です…",
  "settings.busy.sharing-resume": "ノートの共有を再開しています。ノートを確認中です…",
  "settings.busy.sharing-disable": "ノートの共有をオフにしています…",
  "settings.busy.reset-link": "Dropbox との紐づけをリセットしています…",
  "settings.busy.trust-local": "この端末の状態を反映しています…",
  "settings.busy.repair-marker": "マーカーファイルを修復しています…",
  "settings.busy.restore-marker": "共有マーカーを復元しています…",
  "settings.busy.trigger-key": "プロパティ名を変更しています…",
  "settings.busy.approve-batch": "承認した変更を反映しています…",
  "settings.busy.list-shares": "共有リンクを読み込んでいます…",
  "settings.busy.revoke-all": "共有リンクをすべて取り消しています…",
  "notice.markerUnsupported":
    "Vault Nest: Dropbox 内の同期フォルダは、より新しいバージョンの Vault Nest で書き込まれています。同期するには Vault Nest を更新してください。",
  "notice.invalidVaultName":
    "Vault Nest: この vault の名前は Dropbox のフォルダ名として使えません。同期するには vault の名前を変更してください。",
  "notice.layoutForeignRoot":
    "Vault Nest: Dropbox の Vault Nest フォルダの直下に、この vault のものではないファイルがあります。安全のため同期を停止しました。Dropbox 上で、それらのファイルをそれぞれの vault の名前のフォルダへ移動するか、削除してください。古いバージョンが残したこの vault のファイルである場合は、この vault をすでに同期している端末で Vault Nest を更新すると、自動的に移動されます。",
  "notice.layoutRenamed":
    "Vault Nest: この vault の同期ファイルが、Dropbox 内の別の名前のフォルダで見つかりました。vault の名前が変更された可能性があります。安全のため同期を停止しました。見つかったフォルダ",
  "notice.layoutMigrated":
    "Vault Nest: Dropbox 内の同期ファイルを、この vault の名前のフォルダへ移動しました。",
  "notice.layoutBlocked":
    "Vault Nest: Dropbox 内で名前が競合していて、ファイルをこの vault のフォルダへ移動できません。安全のため同期を停止しました。Dropbox の Vault Nest フォルダの中（「.vaultnest-migrating」フォルダの中も含む）に、競合する名前のファイルやフォルダがないか確認してください。",
  "settings.repairMarker": "マーカーファイルを修復",
  "settings.repairMarker.desc":
    "Dropbox 内のマーカーファイル（.vaultnest.json）が読み取れず同期が止まったときに使います。この vault のマーカーとして書き直します。",
  "settings.repairMarker.button": "マーカーを修復",
  "settings.sharing.heading": "ノートの共有リンク",
  "settings.support.heading": "サポート",
  "settings.sharing.enable": "公開リンクでノートを共有",
  "settings.sharing.enable.desc":
    "「{key}」プロパティが true のノートごとに Dropbox リンクを作成し、そのノートの sharelink プロパティにリンクを書き込みます。この設定をオフにしても既存のリンクは取り消されず、公開されたままになります。取り消すには、オフにする前に下の「すべてのリンクを取り消す」を使ってください。",
  "settings.sharing.encryption": "暗号化が有効な間は、共有は使えません。",
  "settings.sharing.triggerKey": "共有するノートを示すプロパティ",
  "settings.sharing.triggerKey.desc":
    "このプロパティが true のノートが共有されます。この vault を同期するすべての端末で同じ名前が使われます。Obsidian Publish も使っている場合は、別の名前にしてください。",
  "settings.sharing.triggerKey.apply": "適用",
  "settings.sharing.triggerKey.confirmTitle": "共有するノートを示すプロパティを変更",
  "settings.sharing.triggerKey.confirmBody":
    "名前を「{key}」にすると、{create} 件のノートに新しいリンクが作成され、{revoke} 件のリンクが取り消され、{unpublish} 件のノートに「{key}: false」が設定されます。続行しますか？",
  "settings.sharing.list": "共有中のノート",
  "settings.sharing.list.desc":
    "この vault のファイルに付いているリンクの一覧です。Vault Nest が管理していないリンクはここに表示されるだけなので、Dropbox 側で削除してください。親フォルダにリンクがあると、ノート自体のリンクを取り消してもノートは見えたままになります。フォルダのリンクは Vault Nest では管理しません。",
  "settings.sharing.list.load": "一覧を読み込む",
  "settings.sharing.list.managed": "管理中",
  "settings.sharing.list.unmanaged": "管理外（Dropbox で削除してください）",
  "settings.sharing.list.empty": "リンクはありません。",
  "settings.sharing.pending.create": "承認待ち: {count} 件のノートにリンクを作成",
  "settings.sharing.pending.destructive":
    "承認待ち: {count} 件のノートでリンクを取り消し、またはプロパティを false に変更",
  "settings.sharing.pending.approve": "承認",
  "settings.sharing.revokeAll": "すべてのリンクを取り消す",
  "settings.sharing.revokeAll.desc":
    "Vault Nest が管理しているすべてのリンクを取り消し、この vault のすべての端末で共有を一時停止したうえで、この端末の共有をオフにします。",
  "settings.sharing.revokeAll.button": "すべて取り消す",
  "settings.sharing.revokeAll.confirm":
    "まず vault 全体の共有が一時停止され、すべての端末がそれに従います。その後、Vault Nest が管理しているすべてのリンクが取り消され、該当するノートから sharelink が削除されます。続行しますか？",
  "settings.sharing.paused": "この vault の共有は一時停止中です。",
  "settings.sharing.resume": "共有を再開",
  "settings.sharing.scopeMissing":
    "今の Dropbox の接続には共有権限がありません。最初に接続したのと同じ Dropbox アカウントで接続し直し、Dropbox が求める権限をすべて許可してください。",
  "settings.sharing.reauth": "Dropbox に再接続",
  "settings.sharing.markerLost":
    "この vault の共有設定が削除されました。古いバージョンの Vault Nest が動いている端末によるものと考えられます。共有は停止しています。",
  "settings.sharing.markerRestore": "設定を復元",
  "modal.sharing.enable.title": "ノート共有をオンにする",
  "modal.sharing.enable.body":
    "• リンクを知っている人は誰でもノートを読めます。リンクを取り消しても、すでに読まれたり保存されたりした内容は取り戻せません。\n• 同期のたびに、コメント（%% … %%）やプロパティを含む最新の内容が公開されます。\n• Dropbox でリンクを削除すると、そのノートの「{key}」は false になり、sharelink は削除されます。\n• sharelink のないノートのファイルに Dropbox でリンクを作ると、Vault Nest がそのリンクを取り込み、「{key}」を true にして sharelink を書き込みます。共有をやめるには、「{key}」を false にして sharelink は残してください（リンクが取り消されます）。または Dropbox でリンクを削除してください。\n• Obsidian Publish などのツールで同じプロパティ名を使っている場合は、別の名前にしてください。リンクが削除されるとプロパティが false になり、そのサイトからもノートが取り下げられます。Dropbox で作ったリンクを取り込むと true になり、そのサイトにもノートが公開されます。",
  "modal.sharing.reauth.body":
    "1回だけの再接続です。今の接続は、共有権限なしで作られました。もう一度接続してください。このあとブラウザが開きます。最初に接続したのと同じ Dropbox アカウントでサインインし、Dropbox が求める権限をすべて許可してください。これ以降、共有をオンにしても、追加のサインインは要りません。",
  "modal.sharing.preview.title": "この端末で初めての共有実行",
  "modal.sharing.preview.body":
    "初回の実行では、{create} 件の新しいリンクを作成し、{adopt} 件の既存のリンクをそのまま引き継ぎ、Vault Nest が把握していない Dropbox の共有リンク {adoptPublish} 件を取り込んでそのノートの「{key}」を true にし、{revoke} 件のリンクを取り消し、{unpublish} 件のノートの「{key}」を false にし、{remove} 件のノートから sharelink を削除します。",
  "modal.disconnect.title": "Dropbox との接続を解除",
  "modal.disconnect.body":
    "接続を解除すると、Vault Nest は自分が作成したリンクを取り消せなくなります。先にすべてのリンクを取り消しますか？",
  "modal.disconnect.revokeFirst": "すべて取り消してから解除",
  "modal.disconnect.only": "解除のみ",
  "notice.sharing.created": "Vault Nest: {count} 件のノート{names}の共有リンクを作成しました。",
  "notice.sharing.revoked": "Vault Nest: {count} 件のノート{names}の共有リンクを取り消しました。",
  "notice.sharing.unresolved":
    "Vault Nest: {count} 件のノート{names}は、共有に関するプロパティを読み取れなかったため、共有リンクを取り消せませんでした。プロパティを直すか、Dropbox でリンクを削除するまで、そのリンクは有効なままです。",
  "notice.sharing.unpublished":
    "Vault Nest: {count} 件のノート{names}の Dropbox リンクが存在しなくなったため、「{key}」を false にしました。これは Dropbox でリンクが削除されたときのほか、ノートの名前変更や複製のあとに起こることがあります。もう一度共有するには、「{key}」を true に戻してください。",
  "notice.sharing.adoptedPublished":
    "Vault Nest: {count} 件のノート{names}に、Vault Nest が把握していない Dropbox の共有リンクがありました。これを取り込み、「{key}」を true にしました。これらのノートは Vault Nest で共有されます。Obsidian Publish などで同じプロパティ名を使っている場合は、そちらにも公開されます。避けるには、Vault Nest の設定でプロパティ名を変えてください。共有をやめるには、そのノートの「{key}」を false にして sharelink は残すか、Dropbox でリンクを削除してください。",
  "notice.sharing.invalid":
    "Vault Nest: 「{name}」の「{key}」の値を true / false として読み取れませんでした。このノートは共有の対象外になります。",
  "notice.sharing.nonPublic":
    "Vault Nest: 「{name}」のリンクは公開リンクではありません（チームのポリシーなどが原因です）。このリンクをそのまま使います。",
  "notice.sharing.failing":
    "Vault Nest: 「{name}」のリンク作成が失敗し続けています。このアカウントでは共有が制限されている可能性があります。",
  "notice.sharing.pending":
    "Vault Nest: {count} 件の共有の変更が、設定画面で承認を待っています。",
  "notice.sharing.missingScope":
    "Vault Nest: Dropbox の接続に共有権限が含まれていないため、共有を停止しました。設定を開いて、Dropbox に1回だけ再接続してください。",
  "notice.sharing.markerLost":
    "Vault Nest:  vault の共有設定が削除されたため、共有を停止しました。古いバージョンの Vault Nest が動いている端末によるものと考えられます。設定を開いて復元してください。すべての端末が最新バージョンになるまで、同じことが再発する可能性があります。",
  "notice.sharing.accountChanged":
    "Vault Nest: 別の Dropbox アカウントでサインインしたか、アカウントを確認できませんでした。共有はオンにならず、接続も変更されていません。",
  "notice.sharing.connectFirst":
    "Vault Nest: Dropbox に接続されていません。先に設定で Dropbox に接続してから、共有をオンにしてください。",
  "notice.sharing.accountUnknown":
    "Vault Nest: この接続には保存されたアカウント ID が無く、安全に更新できません。設定で Dropbox の接続を1回解除し、同じアカウントでもう一度接続してください。そのあとは、共有をオンにしても、追加のサインインは要りません。",
  "notice.sharing.scopeNotGranted":
    "Vault Nest: Dropbox から共有権限が許可されなかったため、共有はオフのままです。共有の設定からやり直し、Dropbox が求める権限をすべて許可してください。",
  "notice.sharing.enabled": "Vault Nest: ノート共有をオンにしました。",
  "notice.sharing.disabled":
    "Vault Nest: この端末の共有をオフにしました。既存のリンクは公開されたままで、この端末からは取り消されなくなります。取り消すには、Dropbox でリンクを削除するか、共有をオンに戻して設定の「すべてのリンクを取り消す」を使ってください。",
  "notice.sharing.markerPending":
    "Vault Nest:  vault の共有設定を今は保存できませんでした。次回の同期で保存されます。",
  "notice.sharing.revokeAllFailed":
    "Vault Nest: 一時停止を保存できなかったため、リンクは何も取り消されていません。オンラインの状態でもう一度お試しください。",
  "notice.sharing.revokeAllDone":
    "Vault Nest: {count} 件のリンクを取り消しました。この vault の共有は一時停止され、この端末の共有はオフになりました。",
  "notice.sharing.revokeAllIncomplete":
    "Vault Nest: {count} 件のリンクを取り消しましたが、一部は取り消せませんでした。残りは今後の同期で再試行され、すべて取り消されるまでこの vault の共有は一時停止のままです。残りのリンクを取り消せるように、Dropbox との接続は維持されます。",
  "notice.sharing.pauseKept":
    "Vault Nest: 共有は一時停止のままです。再開を選んだあとで、別の端末の「すべてのリンクを取り消す」などにより、この vault の共有が再び一時停止されたため、再開は適用されませんでした。再開するには、設定の「共有を再開」を使ってください。",
  "notice.sharing.markerRestored": "Vault Nest: 共有設定を復元しました。",
  "notice.sharing.unavailable": "Vault Nest: この接続では共有を利用できません。",
  "notice.sharing.invalidKey":
    "Vault Nest: そのプロパティ名は使えません。スペース、改行、「:」「#」を含まない名前にしてください。",
};

/** Exported for tests that compare the dictionaries. */
export const dicts: Record<Locale, Record<MessageKey, string>> = { en, ja };

/**
- Pick the UI locale from the host app's language. The caller passes
- Obsidian's configured language (getLanguage()): navigator.language
- follows the operating system instead, so reading it here would
- ignore the language the user picked inside Obsidian.
 */
export function detectLocale(appLanguage?: string): Locale {
  // activeWindow is an Obsidian global and is undefined under Node (tests).
  const navLanguage =
    typeof activeWindow !== "undefined" ? activeWindow.navigator?.language : undefined;
  const lang = (appLanguage ?? navLanguage ?? "en").toLowerCase();
  return lang.startsWith("ja") ? "ja" : "en";
}

export function t(locale: Locale, key: MessageKey): string {
  return dicts[locale][key] ?? en[key];
}

/** t() with "{name}" placeholders filled in. */
export function tf(locale: Locale, key: MessageKey, vars: Record<string, string | number>): string {
  let text = t(locale, key);
  for (const [k, v] of Object.entries(vars)) text = text.split(`{${k}}`).join(String(v));
  return text;
}
