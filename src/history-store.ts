import { App, normalizePath, TFile } from "obsidian";
import { HistoryChain, HistoryLimits } from "./history-chain";
import { logDbg, logError, logInfo, logWarn } from "./log";

export const EDIT_HISTORY_FILE_EXT = ".edtz";

/**
 * The vault refused to write a history file, as opposed to the history being
 * unreadable. reason is the vault's own error
 */
export class HistoryWriteError extends Error {
    constructor(readonly reason: unknown) {
        super("Can't write edit history");
    }
}

/**
 * Where the history of the notes is kept. Everything is looked up by note
 * path, so callers don't know about history files. Calls that write must be
 * serialized by the caller.
 */
export interface HistoryStore {
    /**
     * @return the history of the note, or null if it has none. Rejects if it
     *         can't be read
     */
    open(notePath: string): Promise<HistoryChain | null>;

    /**
     * @return when the history of the note was last written as an epoch in
     *         milliseconds, or null if it has none
     */
    getLastSaveTime(notePath: string): number | null;

    /**
     * @return the number of versions the note has now, or null if there was
     *         nothing to save. Rejects with HistoryWriteError if the vault
     *         can't take the history
     */
    addVersion(notePath: string, text: string, mtime: number, limits: HistoryLimits): Promise<number | null>;

    renameNote(oldPath: string, newPath: string): Promise<void>;
    deleteNote(notePath: string): Promise<void>;
}

export interface MoveResult {
    moved: number;
    copied: number;
    skipped: string[];
    failed: string[];
}

/**
 * Keeps one history file per note, either next to the note or in a history
 * folder mirroring the note folders.
 */
export class NoteFileHistoryStore implements HistoryStore {
    /**
     * @param getRootFolder returns the folder holding the history files, or ""
     *        for next to each note
     */
    constructor(private readonly app: App, private readonly getRootFolder: () => string) {}

    private getFilepath(notePath: string): string {
        return normalizePath(this.getRootFolder() + "/" + notePath + EDIT_HISTORY_FILE_EXT);
    }

    private getFile(notePath: string): TFile | null {
        const file = this.app.vault.getAbstractFileByPath(this.getFilepath(notePath));
        return (file instanceof TFile) ? file : null;
    }

    async open(notePath: string): Promise<HistoryChain | null> {
        const file = this.getFile(notePath);
        return (file == null) ? null : await HistoryChain.load(await this.app.vault.readBinary(file));
    }

    getLastSaveTime(notePath: string): number | null {
        return this.getFile(notePath)?.stat.mtime ?? null;
    }

    async addVersion(notePath: string, text: string, mtime: number, limits: HistoryLimits): Promise<number | null> {
        const filepath = this.getFilepath(notePath);
        const file = this.app.vault.getAbstractFileByPath(filepath);
        if ((file != null) && !(file instanceof TFile)) {
            logError("Edit history file is not a file", filepath);
            return null;
        }

        const chain = (await this.open(notePath)) ?? HistoryChain.empty();
        if (!(await chain.addVersion(text, mtime, limits))) {
            return null;
        }
        const data = await chain.toData();
        if (file != null) {
            await this.app.vault.modifyBinary(file, data).catch((e) => { throw new HistoryWriteError(e); });
        } else {
            // The directory may not exist if history files are not saved
            // alongside notes, and createBinary won't create the directory,
            // so create it here. Do it unconditionally for simplicity and
            // ignore errors, let createBinary fail if there was a problem

            // XXX Obsidian has issues with directories starting with "." :
            //     - createBinary succeeds in creating the binary in a
            //       directory starting with "." but returns null instead of a TFile
            //     - createFolder succeeds in creating a folder starting with "."
            //     - getAbstractFileByPath of a path starting with "." returns null
            const dirpath = filepath.substring(0, filepath.lastIndexOf("/")+1);
            logInfo("Conservatively creating dir", dirpath);
            await this.app.vault.createFolder(dirpath).catch(() => null);
            const created = await this.app.vault.createBinary(filepath, data).catch((e) => { throw new HistoryWriteError(e); });
            if (created == null) {
                logError("Can't create edit history file", filepath);
                return null;
            }
        }
        return chain.getEditFilenames().length;
    }

    async renameNote(oldPath: string, newPath: string): Promise<void> {
        const isAlongside = (this.getRootFolder() == "");
        // Since Obsidian will move the folder contents when a folder is
        // moved, only move the history file when the note is renamed or
        // moved to a different parent (or if history files are kept in
        // their own directory)
        // Otherwise, moving the edit history file would cause Obsidian to
        // throw a benign error when it tries to move the edit history file
        // and finds it's not there anymore.
        const getNameAndParent = (path: string) => path.split("/").slice(-2).join("/");
        if (isAlongside && (getNameAndParent(oldPath) == getNameAndParent(newPath))) {
            logDbg("Not moving edit history, expected to be moved later alongside parent folder");
            return;
        }

        // Rename the edit history file if any
        const filepath = this.getFilepath(oldPath);
        const file = this.app.vault.getAbstractFileByPath(filepath);
        if (file == null) {
            return;
        }
        const newFilepath = this.getFilepath(newPath);
        logInfo("Renaming edit history file", filepath, "to", newFilepath);
        if (!isAlongside) {
            // In the history folder the note's new parent may not have
            // a mirror folder yet
            const dirpath = newFilepath.substring(0, newFilepath.lastIndexOf("/"));
            await this.app.vault.createFolder(dirpath).catch(() => null);
        }
        await this.app.vault.rename(file, newFilepath);
    }

    async deleteNote(notePath: string): Promise<void> {
        const filepath = this.getFilepath(notePath);
        const file = this.app.vault.getAbstractFileByPath(filepath);
        if (file != null) {
            logInfo("Deleting edit history file", filepath);
            // XXX Should this trash instead of delete? (the Obsidian
            //     setting under Files and Links allows choosing between
            //     system trash, obsidian trash and delete)
            await this.app.vault.delete(file);
        }
    }

    /**
     * @return the history files to move when the history folder changes from
     *         oldFolder to newFolder, as [file, new path] pairs
     */
    planFolderMoves(oldFolder: string, newFolder: string): [TFile, string][] {
        const prefix = (oldFolder == "") ? "" : oldFolder + "/";
        const moves: [TFile, string][] = [];
        for (const file of this.app.vault.getFiles()) {
            if (!file.path.endsWith(EDIT_HISTORY_FILE_EXT) || !file.path.startsWith(prefix)) {
                continue;
            }
            const notePath = file.path.slice(prefix.length, file.path.length - EDIT_HISTORY_FILE_EXT.length);
            // When the history files are next to the notes, only those whose
            // note exists are known to be "alongside" ones: a history file
            // left behind in an old history folder (eg one that couldn't be
            // moved out) would otherwise be nested inside the new one
            if ((oldFolder == "") && (this.app.vault.getAbstractFileByPath(notePath) == null)) {
                continue;
            }
            const newPath = normalizePath(newFolder + "/" + notePath + EDIT_HISTORY_FILE_EXT);
            if (newPath != file.path) {
                moves.push([file, newPath]);
            }
        }
        return moves;
    }

    /**
     * Move history files as planned by planFolderMoves. Never overwrites: a
     * history file already at the destination is left where it was.
     */
    async moveFiles(moves: [TFile, string][]): Promise<MoveResult> {
        const result: MoveResult = { moved: 0, copied: 0, skipped: [], failed: [] };
        for (const [file, newPath] of moves) {
            if (this.app.vault.getAbstractFileByPath(newPath) != null) {
                result.skipped.push(file.path);
                continue;
            }
            const dirpath = newPath.substring(0, newPath.lastIndexOf("/"));
            if (dirpath != "") {
                await this.app.vault.createFolder(dirpath).catch(() => null);
            }
            try {
                await this.app.vault.rename(file, newPath);
                result.moved++;
            } catch (e) {
                // A rename can be refused, eg Folder Bridge doesn't move
                // files out of a mounted folder. Copy instead and leave the
                // original in place
                logWarn("Can't move history file, copying instead", file.path, e);
                try {
                    await this.app.vault.createBinary(newPath, await this.app.vault.readBinary(file));
                    result.copied++;
                } catch (e2) {
                    logError("Can't copy history file", file.path, e2);
                    result.failed.push(file.path);
                }
            }
        }
        return result;
    }
}
