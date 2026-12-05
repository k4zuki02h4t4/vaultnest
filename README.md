# VaultNest

[![MIT license](https://img.shields.io/badge/license-MIT-blue?style=for-the-badge)](LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white&style=for-the-badge)](https://discord.gg/)
<a href='https://ko-fi.com/Q7R42BNLUM' target='_blank'><img height='28' style='border:0px;height:28px;' src='https://storage.ko-fi.com/cdn/kofi4.png?v=6' border='0' alt='Buy Me a Coffee at ko-fi.com' /></a>
<a href="https://www.buymeacoffee.com/k4zuki02h4t4" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-violet.png" alt="Buy Me a Coffee" height='28' border='0' style="border:0px;height:28px" ></a>

English | [日本語](README-jp.md)

Vault Nest is a community plugin for Obsidian that syncs your vault with Dropbox. It works on both desktop and mobile. A Dropbox account is required to use it.

When you edit a note, Vault Nest syncs it automatically. If the same file was edited on two devices, it merges the changes when they do not overlap. When the changes cannot be merged, it keeps both versions as a conflict copy instead of deleting one. If a sync would delete many files at once, Vault Nest asks you first, and it stops syncing rather than risk losing your notes. Keeping your notes safe comes first.

> **Software in development (version 0.4.2)**
> If you try it, back up your vault first.

## Features

- Dropbox sync: Vault Nest uses only its App Folder (`Apps/VaultNest Obsidian/`) in Dropbox. It never asks for access to the rest of your Dropbox
- One folder per vault: inside the App Folder, each vault syncs into a folder named after the vault, so one Dropbox account can sync several vaults
- Automatic sync: Vault Nest syncs when Obsidian starts, a few seconds after you stop editing, when you come back to the app, and every 30 seconds while the app stays open
- Three-way merge: if the same Markdown file was edited on several devices, changes that do not overlap are merged automatically. Frontmatter (the settings block at the top of a file) is merged key by key
- Conflict copies: edits that cannot be merged are kept as a conflict copy. Neither version is deleted
- Undo copies: before a merge — and before a delete the provider cannot undo — Vault Nest keeps the previous version as a plain file in the plugin's own folder (`.obsidian/plugins/vaultnest/versions`), never synced, so you can undo by hand. Copies are kept for 30 days and pruned to at most 20 per file and side, 200 MB in total; a copy identical to the newest one is not stored twice
- Mass deletion guard: a sync that would delete 20 or more files, or more than 10% of all files, asks for your confirmation first
- No mixing up vaults: a marker file (`.vaultnest.json`) in the remote folder ties it to one vault, so Vault Nest never syncs a folder that belongs to another vault. If the folder is emptied or disappears, sync stops instead of deleting local files
- Tokens stored safely: Dropbox access tokens are stored only in Obsidian's SecretStorage. They are never written to files in your vault
- Desktop and mobile: the same plugin runs on Obsidian for desktop and for mobile
- English and Japanese: the interface follows Obsidian's display language

## Requirements

- Obsidian 1.15.1 or later
- A Dropbox account (required — Vault Nest cannot sync without one)

## Installation

Vault Nest is not in the community plugin directory yet, so installation is manual.

1. Download `main.js` and `manifest.json` from the [latest release](https://github.com/k4zuki02h4t4/vaultnest/releases/latest)
2. Create the folder `.obsidian/plugins/vaultnest/` in your vault and put both files in it
3. In Obsidian, open Settings > Community plugins and turn on Vault Nest

## Building

You need Node.js and npm.

```sh
git clone https://github.com/k4zuki02h4t4/vaultnest.git
cd vaultnest
npm ci
npm run build
```

`npm run build` type-checks the code and produces `main.js`.

Commands used often during development:

| Command | What it does |
| --- | --- |
| `npm run dev` | Watches for changes and rebuilds `main.js` |
| `npm test` | Runs the tests |
| `npm run typecheck` | Runs the type check only |

## How to use

### 1. Connect Dropbox

1. Open Settings > Vault Nest in Obsidian
2. Press "Connect" under "Dropbox connection"
3. Dropbox opens in your browser. Approve the access
4. You are sent back to Obsidian, and the connection is complete

The approval only covers the App Folder. Your Dropbox password is never given to the plugin.

### 2. Syncing

After connecting, syncing is automatic.

- When you edit, Vault Nest syncs about 2 seconds after you stop typing (and at least once a minute while you keep typing)
- It also syncs when Obsidian opens and when you return to the app
- While Obsidian stays open, it syncs every 30 seconds
- To sync right away, use the sync icon in the ribbon or the "Sync now" command in the command palette

The first sync compares the local and remote files and brings them together. It never deletes anything.

Files sync into the folder named after your vault inside the App Folder (for example, `Apps/VaultNest Obsidian/Personal/`). Two vaults with the same name share one folder, so rename a vault if you want to keep them separate.

If you are updating from version 0.1.x, the first sync moves the files that were at the top of the App Folder into the vault's folder. Until that move is done, do not sync with an old version on another device. Updating every device to 0.2.0 or later soon is the safe path.

### 3. Settings

| Setting | What it does |
| --- | --- |
| Dropbox connection | Connects Dropbox. Disconnecting also revokes the approval on the Dropbox side |
| Automatic sync | Turns automatic sync on or off |
| Pause sync on this device | Coexistence mode, for a device where another method (the Dropbox app, Dropsync, ...) already syncs this vault |
| Debug log | Records detailed logs on this device (off by default). Logs never contain tokens and never leave the device |

### 4. When sync stops

When Vault Nest stops syncing for safety, a notice explains why. The settings page offers recovery actions for each situation.

- Reset the link: forgets this device's sync state and links again from scratch. Nothing is deleted, and the next sync only merges and copies
- Trust this device's files: for when you really did delete many files on this device. The current local files become the truth, and the deletions are reflected to other devices (the mass deletion confirmation still applies)
- Repair the marker file: rewrites the remote marker file (`.vaultnest.json`) as this vault's marker when it can no longer be read

If you connected a folder that belongs to a different vault, do not use these actions. Disconnect instead.

## Network use and privacy

- Vault Nest talks only to Dropbox. It uses the Dropbox API to send and receive your files, and the Dropbox website for the sign-in approval
- Your files travel between your devices through the App Folder in your own Dropbox account. They are not sent anywhere else
- Vault Nest has no telemetry. It collects no usage data, on the device or on a server, and it shows no ads
- Vault Nest reads and writes only files inside your vault. It does not open files elsewhere on your device
- The plugin is free. Donations are voluntary and do not unlock any features

For details, see the [privacy policy](docs/privacy-policy.html).

## Current limitations

- Dropbox is the only sync destination. The design allows more providers later (Google Drive is the next candidate)
- The `.obsidian` folder is not synced, so settings and plugin setups stay per device
- The file size limit is 50 MB by default
- Encryption is not implemented yet. It is planned as an option you can turn on or off in a later version

## Donations

If you want to support development, you can use GitHub Sponsors, Ko-fi, or Buy Me a Coffee from the buttons at the top. Donations are gifts with nothing in return, and they make no difference to the plugin's features.

## Third-party software

Vault Nest bundles [node-diff3](https://www.npmjs.com/package/node-diff3) (MIT License) for three-way merges. Its diff code comes from Project Synchrotron. Copyright (c) 2006, 2008 Tony Garnock-Jones and LShift Ltd.; copyright (c) 2019-2026 Bryan Housel.

## License

[MIT License](LICENSE)

Vault Nest is a community plugin. It is not affiliated with Obsidian or Dropbox.
