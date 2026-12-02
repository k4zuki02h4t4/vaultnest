export type Locale = "en" | "ja";

const en = {
  "command.syncNow": "Sync now",
  "settings.debugLog": "Debug log",
  "settings.debugLog.desc":
    "Write detailed debug logs on this device. Logs never leave the device and never contain tokens.",
  "settings.connection": "Dropbox connection",
  "settings.connect": "Connect",
  "settings.disconnect": "Disconnect",
  "settings.autoSync": "Automatic sync",
  "settings.paused": "Pause sync on this device",
  "settings.paused.desc":
    "Coexistence mode: use this when another method (the Dropbox app, Dropsync, ...) already syncs this vault on this device.",
  "notice.notConnected": "Vault nest: no storage provider is connected yet.",
  "notice.authOpened":
    "Vault nest: finish the authorization in your browser. You will be sent back here automatically.",
  "notice.authDenied": "Vault nest: authorization was cancelled or denied.",
  "notice.authLinkStale":
    "Vault nest: that authorization link is no longer active. Press Connect and try again.",
  "notice.connected": "Vault nest: Dropbox connected.",
  "notice.authFailed": "Vault nest: authorization failed. Please try again.",
  "notice.disconnected": "Vault nest: Dropbox disconnected.",
  "notice.revokeFailed":
    "Vault nest: the authorization could not be revoked at Dropbox. To be sure, remove VaultNest Obsidian in Dropbox Settings > Connected apps.",
  "notice.halted": "Vault nest: sync stopped for safety",
  "notice.deferredView":
    "Vault Nest: sync is waiting for '{name}', which is open in a view that cannot be saved automatically. Open it in the normal editor, or close that view, to let sync continue.",
  "notice.deferredEditor":
    "Vault Nest: sync is waiting for '{name}', which is being edited somewhere that cannot be saved automatically (for example, inside a canvas). Finish editing there to let sync continue.",
  "notice.deferredSaveFailed":
    "Vault Nest: sync is waiting for '{name}': saving the open editor failed.",
  "modal.massDeletion.title": "This sync deletes many files",
  "modal.cancel": "Cancel sync",
  "modal.continue": "Continue",
  "settings.resetLink": "Reset the link to the remote folder",
  "settings.resetLink.desc":
    "For when sync stays halted: forgets this device's sync state and links again from scratch. Nothing is deleted; the next sync only merges and copies.",
  "settings.resetLink.button": "Reset link",
  "settings.trustLocal": "Trust this device's files",
  "settings.trustLocal.desc":
    "For when you really did delete many files on this device: treats the current local files as the truth, so the deletions are reflected to other devices. The mass-deletion confirmation still applies.",
  "settings.trustLocal.button": "Trust this device",
  "settings.trustLocal.confirm":
    "Files that are missing on this device will be deleted on the remote and on other devices after one more confirmation. Files whose content differs become conflict copies, so no edit is overwritten. Continue?",
  "notice.linkReset": "Vault nest: link reset. The next sync will re-link safely.",
  "notice.resolutionRefused":
    "Vault nest: this action is not available for the current stop reason. If the remote folder belongs to a different vault, disconnect instead.",
  "notice.resolutionFailed": "Vault nest: the action failed. Please try again.",
  "notice.markerRepaired": "Vault nest: marker repaired. Sync will resume.",
  "notice.busy": "Vault nest: busy with another action. Try again in a moment.",
  "notice.markerUnsupported":
    "Vault nest: this folder was written by a newer version. Update the plugin to sync it.",
  "notice.invalidVaultName":
    "Vault nest: this vault's name cannot be used as a folder name in Dropbox. Rename the vault to sync.",
  "notice.layoutForeignRoot":
    "Vault nest: files belonging to another vault (or left at the top level by an older version) are at the top of the Dropbox app folder. Sync stopped for safety. To continue, move them into a folder named after their own vault in Dropbox, or delete them. If they are this vault's files from an older version, update Vault nest on a device that already syncs this vault and let it move them.",
  "notice.layoutRenamed":
    "Vault nest: this vault's synced files were found under a different folder name in Dropbox. The vault may have been renamed. Sync stopped for safety. Folder found",
  "notice.layoutMigrated":
    "Vault nest: your synced files in Dropbox were moved into a folder named after this vault.",
  "notice.layoutBlocked":
    "Vault nest: a name conflict in Dropbox blocks moving your files into this vault's folder. Sync stopped for safety. Check the app folder in Dropbox for a file or folder with a conflicting name, including inside any '.vaultnest-migrating' folder there.",
  "settings.repairMarker": "Repair the marker file",
  "settings.repairMarker.desc":
    "For when sync stops because the remote marker file (.vaultnest.json) is unreadable: rewrites it as this vault's marker.",
  "settings.repairMarker.button": "Repair marker",
} as const;

export type MessageKey = keyof typeof en;

const ja: Record<MessageKey, string> = {
  "command.syncNow": "今すぐ同期",
  "settings.debugLog": "デバッグログ",
  "settings.debugLog.desc":
    "この端末に詳細なデバッグログを記録します。ログが端末の外に出ることはなく、トークンは含まれません。",
  "settings.connection": "Dropbox 接続",
  "settings.connect": "接続する",
  "settings.disconnect": "接続を解除",
  "settings.autoSync": "自動同期",
  "settings.paused": "この端末では同期を止める",
  "settings.paused.desc":
    "共存モード: この端末では Dropbox アプリや Dropsync など別の方法でこの vault を同期している場合に使います。",
  "notice.notConnected": "Vault nest: まだストレージが接続されていません。",
  "notice.authOpened":
    "Vault nest: ブラウザで認可を完了してください。自動でこちらに戻ります。",
  "notice.authDenied": "Vault nest: 認可がキャンセルされたか拒否されました。",
  "notice.authLinkStale":
    "Vault nest: その認可リンクはもう有効ではありません。「接続する」を押してもう一度お試しください。",
  "notice.connected": "Vault nest: Dropbox に接続しました。",
  "notice.authFailed": "Vault nest: 認可に失敗しました。もう一度お試しください。",
  "notice.disconnected": "Vault nest: Dropbox の接続を解除しました。",
  "notice.revokeFailed":
    "Vault nest: Dropbox 側で認可を取り消せませんでした。確実にするには、Dropbox の設定 > 接続済みアプリで VaultNest Obsidian を削除してください。",
  "notice.halted": "Vault nest: 安全のため同期を停止しました",
  "notice.deferredView":
    "Vault nest: 「{name}」は自動で保存できないビューで開かれているため、同期が待っています。通常のエディタで開き直すか、そのビューを閉じると同期が進みます。",
  "notice.deferredEditor":
    "Vault nest: 「{name}」は自動で保存できない場所（キャンバスの中など）で編集中のため、同期が待っています。その編集を終えると同期が進みます。",
  "notice.deferredSaveFailed":
    "Vault nest: 「{name}」を開いているエディタの保存に失敗したため、同期が待っています。",
  "modal.massDeletion.title": "この同期では多くのファイルが削除されます",
  "modal.cancel": "同期を中止",
  "modal.continue": "続行する",
  "settings.resetLink": "リモートフォルダとのリンクをリセット",
  "settings.resetLink.desc":
    "同期が止まったままのとき用です。この端末の同期状態を忘れて、最初からリンクし直します。何も削除されず、次の同期はマージとコピーだけを行います。",
  "settings.resetLink.button": "リンクをリセット",
  "settings.trustLocal": "この端末のファイルを正とする",
  "settings.trustLocal.desc":
    "この端末で本当に大量のファイルを消したとき用です。現在のローカルを正として、削除を他の端末にも反映します。大量削除の確認はそのまま行われます。",
  "settings.trustLocal.button": "この端末を正とする",
  "settings.trustLocal.confirm":
    "この端末に無いファイルは、もう一度確認したうえで、リモートと他の端末から削除されます。内容が異なるファイルは競合コピーになるので、編集が上書きされることはありません。続けますか？",
  "notice.linkReset": "Vault nest: リンクをリセットしました。次の同期で安全に再リンクします。",
  "notice.resolutionRefused":
    "Vault nest: 現在の停止理由ではこの操作は使えません。リモートフォルダが別の vault のものの場合は、接続を解除してください。",
  "notice.resolutionFailed": "Vault nest: 操作に失敗しました。もう一度お試しください。",
  "notice.markerRepaired": "Vault nest: 目印ファイルを修復しました。同期を再開します。",
  "notice.busy": "Vault nest: 別の処理を実行中です。少し待ってからもう一度お試しください。",
  "notice.markerUnsupported":
    "Vault nest: このフォルダは新しいバージョンで書かれています。同期するにはプラグインを更新してください。",
  "notice.invalidVaultName":
    "Vault nest: この vault の名前は Dropbox のフォルダ名として使えません。同期するには vault の名前を変えてください。",
  "notice.layoutForeignRoot":
    "Vault nest: Dropbox のアプリフォルダ直下に、別の vault のファイル（または旧バージョンが直下に置いたファイル）があります。安全のため同期を止めました。続けるには、Dropbox でそのファイルを本来の vault 名のフォルダへ移動するか、削除してください。この vault のファイルを旧バージョンが置いた場合は、この vault を同期している端末で Vault nest を更新すると、その端末がファイルを移動します。",
  "notice.layoutRenamed":
    "Vault nest: この vault の同期済みファイルが、Dropbox で別のフォルダ名の下に見つかりました。vault の名前が変わった可能性があります。安全のため同期を止めています。見つかったフォルダ",
  "notice.layoutMigrated":
    "Vault nest: Dropbox の同期済みファイルを、この vault 名のフォルダへ移動しました。",
  "notice.layoutBlocked":
    "Vault nest: Dropbox 側の名前の競合で、この vault のフォルダへファイルを移せません。安全のため同期を止めました。Dropbox のアプリフォルダに、名前がぶつかるファイルやフォルダがないか確認してください。「.vaultnest-migrating」フォルダの中も確認してください。",
  "settings.repairMarker": "目印ファイルを修復",
  "settings.repairMarker.desc":
    "リモートの目印ファイル（.vaultnest.json）が読めなくて同期が止まっているとき用です。この vault の目印として書き直します。",
  "settings.repairMarker.button": "目印を修復",
};

const dicts: Record<Locale, Record<MessageKey, string>> = { en, ja };

/**
 * Pick the UI locale from the host app's language. The caller passes
 * Obsidian's configured language (getLanguage()): navigator.language
 * follows the operating system instead, so reading it here would
 * ignore the language the user picked inside Obsidian.
 */
export function detectLocale(appLanguage?: string): Locale {
  const lang = (appLanguage ?? globalThis.navigator?.language ?? "en").toLowerCase();
  return lang.startsWith("ja") ? "ja" : "en";
}

export function t(locale: Locale, key: MessageKey): string {
  return dicts[locale][key] ?? en[key];
}
