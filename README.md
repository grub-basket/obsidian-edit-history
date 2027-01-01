# Obsidian Edit History Plugin

This plugin saves each edit done to a note into edit history files, the edits can later be diffed or copied.

> **About this fork.** This is a maintained fork of [antoniotejada/obsidian-edit-history](https://github.com/antoniotejada/obsidian-edit-history). Upstream has been quiet since its 0.3.0 release, so this fork combines the fixes offered there as pull requests (#44, #45, #51, #52 and others) with a few additions, such as a "History folder" setting that keeps all history files in one folder inside the vault. The `main` branch is the fork; `master` mirrors upstream. To install with [BRAT](https://github.com/TfTHacker/obsidian42-brat), add `grub-basket/obsidian-edit-history`. Changes are listed under [Versions](#versions) below.

![image](https://github.com/user-attachments/assets/e02be307-6945-46af-a8c0-02adbc48212d)

This is similar to the [File Recovery](https://help.obsidian.md/Plugins/File+recovery) core plugin with the following advantages:
- Can keep edit history of any type of file, selectable via settings
- Opensource edit history file format
- History files are kept inside the vault, so they sync with it
- History files can be externally accessed, examined or copied
- History files can be backed up by external means
- Efficient compressed diff storage so it can be enabled without limits (number of edits, interval between edits max edit age...)
- Transparent storage size, easy to see how much the edit history for a given vault or note is taking

## Features

- Browse previous edits
- Choose edit by calendar view or by timeline view
- Diff one edit against a previous one
- Prev/Next button or keyboard diff navigation
- Timeline, side by side, top by bottom, or inline diff view
- Manually copy and paste a previous edit or parts of a previous edit
- Limit edit history frequency (set maximum interval of seconds between edits to save to the history file)
- Limit the edit history of each note by number, age or size of the edits, removing older ones
- See the edits made on all your devices, if the history files are synced
- The edit history follows the note when it's renamed or moved. If the note is deleted, its history is hidden at once, and erased after 7 days in case the note comes back (or once no other file has its old name). If it was deleted outside of Obsidian or while Obsidian was closed, the history is hidden but not erased, since the note may just have been moved (except what versions before this one saved)
- Keep edit history for all files or just for the file types picked in the settings, with the file types found in the vault offered as one-click chips
- Optionally scan the vault daily or weekly and get notified when files with new extensions appear
- Don't keep edit history for those filepaths containing the substrings specified in the settings


## Usage

- Modify the plugin settings as desired
- Edit notes as usual, edits will be saved to its edit history, as specified in the settings
- An edit can be manually saved by invoking the command *Edit History: Save current edit in the Edit History*
- Click on the clock ribbon icon or invoke the command *Edit History: Open Edit History For This File*
  - A dialog box with an activity calendar and a drop down of the stored edits will pop up. The year of the calendar is given by the year of the currently selected drop down option
  - Navigate through the different edits by picking from the drop down or clicking on the calendar
  - Insertions are shown as green, deletions as red
  - Copy the current edit with the Copy button
  - Navigate through diffs in this edit via keyboard or the Previous/Next buttons

## The edit history files

History is saved in the folder set in the "History folder" setting, "Edit History" by default. Each device has a folder of its own in there, such as "Mac-k3x9f2", and only ever writes in that one. So sync tools never have to choose between two versions of a file. Each device reads the folders of all the others to show the whole history of a note.

With Obsidian Sync, turn on "Sync all other types" on every device for the history files to sync.

A device folder has these files:

- `recent.edth`: the latest edits of all notes. Once it's over 128 KB it's closed, and a new one is started
- `1.edth`, `2.edth`...: closed files. Small ones are combined into larger ones
- `note-1.edth`...: large notes get their own files
- `events.edth`: which notes were renamed, deleted, locked or unlocked, and when

Each device also keeps a copy of its `recent.edth` and `events.edth` outside the vault, in the app's own data, to repair them if it stops while saving.

Don't edit these files, or delete only some of them. If a device finds that its own files were changed or are missing, it starts a new folder and leaves the old one as it is. To free storage use the limits in the settings. Deleting the whole history folder is safe, but it erases all history.

Earlier versions of the plugin saved one .edtz file per note. Those are still shown together with the new history, but nothing is added to them, and the limits in the settings don't apply to them.

While there are any, the settings have a "History from earlier versions" section with three buttons:
- Import copies them to the new history files, then reads everything back and compares every edit. Doing it on one device is enough: if two do it before they sync, the history takes up twice the space, though it's shown once. The .edtz files stay.
- Check tells how many are imported, and changes nothing.
- Remove checks them again and, after asking, deletes the ones that are fully imported. They go to the trash, or wherever Obsidian is set to put deleted files. Update the plugin on all your devices and let the import sync before doing this.

Files that are damaged, even in part, or whose note isn't in the vault are listed and left alone. So are the ones of notes that another device renamed or deleted, until that syncs. If one is still skipped after that, import on the other device. Edits over the limits in the settings aren't imported, and go away with the .edtz file when it's removed.

### Encrypted notes

A plugin that encrypts notes has to ask this one first, or their history stays readable. The plugin has to support it, see [src/api.ts](src/api.ts). When it does:

- The history of the note goes into an .edtz file next to it, which is encrypted with the note, and is removed from the history files of that device.
- Your other devices remove it from theirs once the history files sync and Obsidian is open there. Until then it can still be read on them.
- Edits that hadn't synced when the note was locked are kept, unencrypted, in the history files of the device where they were made. They're hidden while the note is locked, and shown again when it's unlocked.
- When the note is unlocked its history comes back with the .edtz file. It's shown from there, and moved back to the history files once Obsidian has been open for about half an hour. Then the .edtz file is deleted.

What isn't covered:

- The names and folders of notes stay readable in the history files.
- Folders of devices you don't use anymore, including the one this device had before reinstalling Obsidian. Only the device that made them removes history from them.
- Originals left in the old folder after changing the "History folder" setting, if they couldn't be moved. You're told when that happens: delete them yourself.
- A device that goes offline for more than half an hour right while another one encrypts a note, with Obsidian open. It can take the history for that of an unlocked note and keep it. Encrypting the note again removes it.
- Copies made before: versions kept by Obsidian Sync, the File Recovery core plugin, and backups.

### Format

An .edth file is a zip file with diffs using [diff-match-patch](https://github.com/google/diff-match-patch), and an `index.json` telling which entries belong to which note.

The most recent version of each note in a file is always stored in full, so it does not depend on the note or on other files.

This most recent version may not be the latest version of the note if a non-zero time between edits was set.

Each entry in the file is in a folder per note, and named after the UTC epoch in seconds at which time the edit was made, encoded as chars, and ending in "$" if the entry is stored in full, otherwise stored as a diff.

## Versions

[Github releases](https://github.com/antoniotejada/obsidian-edit-history/releases)

### 0.4.0 (fork)
- Changed: history is now saved in a few files per device, in the history folder, instead of one file per note. Two devices never write the same file, so no history is lost to sync conflicts, and there are far fewer files to sync. Update the plugin on all your devices: older versions don't show the new history.
- Changed: with "History folder" empty, history now goes to "Edit History" instead of next to each note. Existing .edtz files stay where they are and are still shown.
- Changed: the history of a deleted note is hidden at once and erased after 7 days (or once no other file has its old name), instead of erased at once. It comes back if the note does. If no device saw the note being deleted, its history is only hidden. An .edtz file is still deleted at once with its note, but once imported its history is kept those 7 days too.
- Added: buttons in the settings to import the .edtz files of earlier versions, check them, and remove the ones imported.
- Added: plugins that encrypt notes can have the history encrypted with each note. [Stashpad](https://github.com/grub-basket/SP) does from version 0.736.0: update it on all your devices before this plugin.
- Fixed: an edit in the same second as the previous one wasn't saved.

### 0.3.3 (fork)
- Fixed: replacing an emoji with a similar one (eg 😀 with 😁) stopped the history of that note. That save and the ones after it weren't stored.
- Fixed: using "Save current edit in the edit history" after replacing a note with an older copy of the file could make older versions show the wrong text. The older copy is now stored as the newest version.
- Known limit: a note replaced with an older copy isn't saved automatically until its next edit. Use the command to save it at once.

### 0.3.2 (fork)
- Fixed: with Obsidian Sync on, almost none of your own edits were saved to the history. The "Pause during Obsidian Sync" option skipped every change while Sync was busy, and Sync becomes busy the moment you edit a note.
- That option is now "Skip changes synced from other devices" (on by default). It skips only the changes Sync downloads from your other devices, which are saved on the device that made them. If you had turned the old option off, turn the new one off again.
- Known limits: restoring a version from Obsidian Sync's own version history isn't saved to the edit history, and if two devices edit the same note at nearly the same time, Sync may keep only one device's history file.

### [0.3.1](https://github.com/grub-basket/obsidian-edit-history/releases/tag/0.3.1) (fork)
- New "History folder" setting: keep all history files in one vault folder (mirroring the note folders) instead of next to each note. Changing it moves the existing history files without overwriting anything, and renaming the folder in the file explorer is followed. Useful for notes in shared or mounted folders.
- A notice (once per folder) when a history file can't be saved, instead of history silently stopping.
- History handling is serialized per note, fixing lost history when edits and renames happen quickly ([#45](https://github.com/antoniotejada/obsidian-edit-history/pull/45)).
- Corrupt or externally changed history files are handled safely ([#44](https://github.com/antoniotejada/obsidian-edit-history/pull/44)).
- The status bar follows the active tab and shows clearer states ([#51](https://github.com/antoniotejada/obsidian-edit-history/pull/51)).
- No "attempted to load NodeJS package: stream" warning on mobile ([#52](https://github.com/antoniotejada/obsidian-edit-history/pull/52)).
- Apostrophes and slashes display correctly in the diff view.
- `.base` and `.canvas` files are tracked by default; file type chips in the settings, and a periodic scan (weekly by default, can be turned off) that tells you about new file types in the vault.
- History capture pauses while Obsidian Sync is syncing (a setting, on by default).
- Building no longer copies the plugin into every vault; installing into a vault is opt-in (`EDIT_HISTORY_VAULT=<vault folder>`).

### [0.3.0](https://github.com/antoniotejada/obsidian-edit-history/releases/tag/0.3.0) (2025-08-03)
- Implemented #6 note path substring blacklist
- Fixed #28 empty edit history files being when minMsBetweenEdits is infinity (manual saving)

### [0.2.2](https://github.com/antoniotejada/obsidian-edit-history/releases/tag/0.2.2) (2025-03-25)
- Shades bugfix for timeline
- Added timeline progress report

### [0.2.1](https://github.com/antoniotejada/obsidian-edit-history/releases/tag/0.2.1) (2025-03-09)
- Performance bugfix for timeline diff view
- Calendar expand/collapse and other tweaks for small displays (mobile)

### [0.2.0](https://github.com/antoniotejada/obsidian-edit-history/releases/tag/0.2.0) (2025-02-25)
- Implemented #8 https://github.com/antoniotejada/obsidian-edit-history/issues/8
  - Added side by side, top by bottom, inline, and timeline diff view and settings
- Other assorted enhancements to diff view:
  - Added calendar view
  - Added previous/next diff navigation
  - Added whitespace display in diff view and settings
  - Made diff view larger and lines breakable
  - Added display of current diff index
  - Choose edit date by timeline/slider/calendar view
  - Added keyboard navigation

### [0.1.3](https://github.com/antoniotejada/obsidian-edit-history/releases/tag/0.1.3) (2023-08-11)
- Added versions section to README.md

### [0.1.2](https://github.com/antoniotejada/obsidian-edit-history/releases/tag/0.1.2) (2023-08-11)
- Fix for #4 https://github.com/antoniotejada/obsidian-edit-history/issues/4

### [0.1.1](https://github.com/antoniotejada/obsidian-edit-history/releases/tag/0.1.1) (2023-06-23)
- Changes to comply with plugin submission guidelines

### [0.1.0](https://github.com/antoniotejada/obsidian-edit-history/releases/tag/0.1.2) (2023-06-17)
- First fully functional version

## TODO
- Allow specifying the edit history root folder?
- Restore a given edit
- Diff one edit against another arbitrary edit
- Abstract out/refactor access to the edit history file
- Edit History File management:
  - find orphaned files
  - per file/vault statistics
  - merge/remove edits
  - ...