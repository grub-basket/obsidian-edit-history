import { App, normalizePath, TFile } from "obsidian";
import type { NoteFileHistory } from "./device-history-store";
import { HistoryChain } from "./history-chain";
import { logDbg, logInfo } from "./log";
import { NOTE_FILE_EXT } from "./note-file-import";

/**
 * The history saved by earlier versions: one file per note, either next to the
 * note or in a folder mirroring the note folders. Nothing is added to it.
 */
export class VaultNoteFileHistory implements NoteFileHistory {
    /**
     * @param getRootFolder returns the folder holding the history files, or ""
     *        for next to each note
     */
    constructor(private readonly app: App, private readonly getRootFolder: () => string) {}

    private getFilepath(notePath: string): string {
        return normalizePath(this.getRootFolder() + "/" + notePath + NOTE_FILE_EXT);
    }

    private getFile(notePath: string): TFile | null {
        const file = this.app.vault.getAbstractFileByPath(this.getFilepath(notePath));
        return (file instanceof TFile) ? file : null;
    }

    async open(notePath: string): Promise<HistoryChain | null> {
        const file = this.getFile(notePath);
        return (file == null) ? null : await HistoryChain.load(await this.app.vault.readBinary(file));
    }

    async getLastSaveTime(notePath: string): Promise<number | null> {
        return this.getFile(notePath)?.stat.mtime ?? null;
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
        const file = this.getFile(oldPath);
        if (file == null) {
            return;
        }
        const newFilepath = this.getFilepath(newPath);
        logInfo("Renaming edit history file", file.path, "to", newFilepath);
        if (!isAlongside) {
            // In the history folder the note's new parent may not have
            // a mirror folder yet
            const dirpath = newFilepath.substring(0, newFilepath.lastIndexOf("/"));
            await this.app.vault.createFolder(dirpath).catch(() => null);
        }
        await this.app.vault.rename(file, newFilepath);
    }

    async deleteNote(notePath: string): Promise<void> {
        const file = this.getFile(notePath);
        if (file != null) {
            logInfo("Deleting edit history file", file.path);
            // XXX Should this trash instead of delete? (the Obsidian
            //     setting under Files and Links allows choosing between
            //     system trash, obsidian trash and delete)
            await this.app.vault.delete(file);
        }
    }
}
