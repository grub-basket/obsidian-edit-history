# Obsidian Edit History Plugin

This plugin saves each edit done to a note into a edit history file, the edits can later be diffed or copied.

> **About this fork.** This is a maintained fork of [antoniotejada/obsidian-edit-history](https://github.com/antoniotejada/obsidian-edit-history). Upstream has been quiet since its 0.3.0 release, so this fork combines the fixes offered there as pull requests (#44, #45, #51, #52 and others) with a few additions, such as a "History folder" setting that keeps all history files in one folder inside the vault. The `main` branch is the fork; `master` mirrors upstream. To install with [BRAT](https://github.com/TfTHacker/obsidian42-brat), add `grub-basket/obsidian-edit-history`. Changes are listed under [Versions](#versions) below.

![image](https://github.com/user-attachments/assets/e02be307-6945-46af-a8c0-02adbc48212d)

This is similar to the [File Recovery](https://help.obsidian.md/Plugins/File+recovery) core plugin with the following advantages:
- Can keep edit history of any type of file, selectable via settings
- Opensource edit history file format
- History files are kept independently per vault and file
- History files can be externally accessed, examined, copied around, or deleted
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
- Limit edit history file size by number of edits (keep less than a number of edits in the file, removing older ones)
- Limit edit history file size by age of edits (remove edits older than a given time from the history file)
- The edit history file is automatically managed when modifications are done to the note under Obsidian
  - renamed when the note is renamed (including folder changes).
  - deleted when the note is deleted
- Edit history files can be safely deleted outside of Obsidian in order to free storage.
- Keep edit history files for all files or just for the file types picked in the settings, with the file types found in the vault offered as one-click chips
- Optionally scan the vault daily or weekly and get notified when files with new extensions appear
- Don't keep edit history files for those filepaths containing the substrings specified in the settings


## Usage

- Modify the plugin settings as desired
- Edit notes as usual, edits will be saved in the Edit History File for that note, as specified in the settings
- An edit can be manually saved by invoking the command *Edit History: Save current edit in the Edit History*
- Click on the clock ribbon icon or invoke the command *Edit History: Open Edit History For This File*
  - A dialog box with an activity calendar and a drop down of the stored edits will pop up. The year of the calendar is given by the year of the currently selected drop down option
  - Navigate through the different edits by picking from the drop down or clicking on the calendar
  - Insertions are shown as green, deletions as red
  - Copy the current edit with the Copy button
  - Navigate through diffs in this edit via keyboard or the Previous/Next buttons

## The edit history file

The plugin creates one edit history (.edtz) file per note, in the same folder as the note. 

### Format

The edit history file is a zip file with diffs using [diff-match-patch](https://github.com/google/diff-match-patch).

The most recent version of the note is always stored in full in the zip file, so the edit history file does not depend on the note.

This most recent version may not be the latest version of the note if a non-zero time between edits was set.

Each entry in the file is named after the UTC epoch in seconds at which time the edit was made, encoded as chars, and ending in "$" if the entry is stored in full, otherwise stored as a diff.

## Versions

[Github releases](https://github.com/antoniotejada/obsidian-edit-history/releases)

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