import { FileStat, VaultFile } from "./history-store";

export const NOTE_FILE_EXT = ".edtz";

/**
 * A history file of an earlier version, that kept one per note
 */
export interface NoteFile {
    path: string;
    stat: FileStat;
    // null if it can't be told which note it belongs to
    notePath: string | null;
}

/**
 * - imported: all its versions are in the history files of the devices too
 * - pending: some aren't
 * - noNote: its note isn't in the vault, or can't be told
 * - unreadable: it's damaged, even if only in part, or empty
 * - noteUnreadable: some aren't imported, because its note can't be read now
 * - noteMoving: some aren't imported, because another device renamed or deleted its
 *   note and that hasn't synced yet
 * - removed: it was imported, and it's in the trash now
 * - notRemoved: it's imported, but it couldn't be moved to the trash
 * - gone: it was moved or deleted in the meantime
 */
export type NoteFileState = "imported" | "pending" | "noNote" | "unreadable" | "noteUnreadable" | "noteMoving" | "removed" | "notRemoved" | "gone";

export interface NoteFileResult {
    path: string;
    state: NoteFileState;
    versions: number;
    // How many of them the limits in the settings don't allow to keep. They
    // aren't imported
    overLimits: number;
}

/**
 * They can be next to each note, or in the history folder with the same folders
 * as the notes.
 *
 * @return all there are in the vault
 */
export function findNoteFiles(files: VaultFile[], rootFolder: string, hasFile: (path: string) => boolean): NoteFile[] {
    return files.filter(({ path }) => path.endsWith(NOTE_FILE_EXT)).map(({ path, stat }) => {
        const alongside = path.slice(0, -NOTE_FILE_EXT.length);
        const candidates = [alongside];
        if (alongside.startsWith(rootFolder + "/")) {
            candidates.push(alongside.slice(rootFolder.length + 1));
        }
        const found = candidates.filter(hasFile);
        return { path, stat: { mtime: stat.mtime, size: stat.size }, notePath: (found.length == 1) ? found[0] : null };
    });
}

/**
 * @return the files to go on with, at least one unless there are none left. Two
 *         of the same note never go together: what's missing from the second one
 *         is only known once the first one is done
 */
export function takeBatch(files: NoteFile[], maxSize: number, maxCount: number): NoteFile[] {
    const batch: NoteFile[] = [];
    const notes = new Set<string>();
    let size = 0;
    for (const file of files) {
        if ((batch.length > 0) && ((size + file.stat.size > maxSize) || (batch.length >= maxCount))) {
            break;
        }
        if (file.notePath != null) {
            if (notes.has(file.notePath)) {
                continue;
            }
            notes.add(file.notePath);
        }
        batch.push(file);
        size += file.stat.size;
    }
    return batch;
}
