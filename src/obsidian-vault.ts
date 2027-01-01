import { App, normalizePath, Platform, TAbstractFile, TFile, TFolder } from "obsidian";
import { HISTORY_FILE_EXT } from "./history-file";
import { DeviceStorage, HistoryVault, HistoryWriteError } from "./history-store";
import { logError, logWarn } from "./log";
import { NOTE_FILE_EXT } from "./note-file-import";

// How long after a file is deleted Obsidian may take to tell
const DELETE_EVENT_DELAY = 60 * 1000;

export function isHistoryFile(filename: string): boolean {
    return filename.endsWith(HISTORY_FILE_EXT) || filename.endsWith(NOTE_FILE_EXT);
}

export class ObsidianVault implements HistoryVault {
    constructor(private readonly app: App) {}

    getFiles(): TFile[] {
        return this.app.vault.getFiles();
    }

    getFile(path: string): TFile | null {
        const file = this.app.vault.getAbstractFileByPath(path);
        return (file instanceof TFile) ? file : null;
    }

    folderExists(path: string): boolean {
        return this.app.vault.getAbstractFileByPath(path) instanceof TFolder;
    }

    async readText(path: string): Promise<string> {
        return await this.app.vault.read(this.getExisting(path));
    }

    async read(path: string): Promise<ArrayBuffer> {
        return await this.app.vault.readBinary(this.getExisting(path));
    }

    async write(path: string, data: ArrayBuffer): Promise<void> {
        const file = this.getFile(path);
        try {
            if (file != null) {
                await this.app.vault.modifyBinary(file, data);
                return;
            }
            // createBinary won't create the folder. Ignore errors, let
            // createBinary fail if there was a problem
            await this.app.vault.createFolder(path.substring(0, path.lastIndexOf("/"))).catch(() => null);
            // Returns null for files that Obsidian doesn't index, that couldn't
            // be found again
            if (await this.app.vault.createBinary(path, data) == null) {
                throw new Error("Obsidian doesn't see files in \"" + path + "\"");
            }
        } catch (e) {
            throw new HistoryWriteError(e);
        }
    }

    async remove(path: string): Promise<void> {
        await this.app.vault.delete(this.getExisting(path));
    }

    async trash(path: string): Promise<void> {
        const file = this.getExisting(path);
        const fileManager = this.app.fileManager as any;
        if (typeof fileManager.trashFile != "function") {
            // Obsidian before 1.6.6
            await this.app.vault.trash(file, true);
        } else if (await fileManager.trashFile(file) === false) {
            // The system trash refused it, eg in a network drive. Since 1.15.1
            // the file stays where it was
            await this.app.vault.trash(file, false);
        }
    }

    private getExisting(path: string): TFile {
        const file = this.getFile(path);
        if (file == null) {
            throw new Error("File not found: " + path);
        }
        return file;
    }
}

/**
 * Uses the local storage of this vault on this device
 */
export class ObsidianDeviceStorage implements DeviceStorage {
    constructor(private readonly app: App) {}

    load(key: string): any {
        const app = this.app as any;
        if (app.loadLocalStorage) {
            return app.loadLocalStorage("edit-history-" + key);
        }
        // Obsidian before 1.8.7
        return JSON.parse(window.localStorage.getItem(this.getFullKey(key)) ?? "null");
    }

    save(key: string, value: any) {
        const app = this.app as any;
        if (app.saveLocalStorage) {
            app.saveLocalStorage("edit-history-" + key, value);
        } else {
            window.localStorage.setItem(this.getFullKey(key), JSON.stringify(value));
        }
    }

    // Local storage is small, and saved to disk some time later
    async saveDurable(values: Record<string, any>, onlyThese = false): Promise<void> {
        await this.useDatabase("readwrite", store => {
            if (onlyThese) {
                store.clear();
            }
            Object.keys(values).forEach(key => (values[key] != null) ? store.put(values[key], key) : store.delete(key));
        });
    }

    async loadDurable(key: string): Promise<any> {
        return await this.useDatabase("readonly", store => store.get(key)) ?? null;
    }

    private async useDatabase(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest | void): Promise<any> {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = window.indexedDB.open((this.app as any).appId + "-edit-history", 2);
            request.onupgradeneeded = () => { request.result.createObjectStore("values"); };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try {
            return await new Promise((resolve, reject) => {
                const transaction = (db as any).transaction("values", mode, { durability: "strict" }) as IDBTransaction;
                const request = use(transaction.objectStore("values"));
                transaction.oncomplete = () => resolve(request ? request.result : undefined);
                transaction.onabort = () => reject(transaction.error);
            });
        } finally {
            db.close();
        }
    }

    // The key that loadLocalStorage uses too, so it's still found after
    // updating Obsidian
    private getFullKey(key: string): string {
        return (this.app as any).appId + "-edit-history-" + key;
    }
}

/**
 * Tells apart what's deleted in the app, by the user or a plugin, from files
 * that just went away. Obsidian reports both the same.
 */
export class DeleteWatcher {
    // When each file or folder was deleted, by path
    private readonly deleted = new Map<string, number>();

    /**
     * @return a function to stop
     */
    start(app: App): () => void {
        // Moving to the system trash doesn't go through the vault
        const stops = [this.watch(app.vault, "delete"), this.watch(app.vault, "trash"), this.watch(app.fileManager, "trashFile")];
        return () => stops.forEach(stop => stop());
    }

    private watch(owner: any, name: string): () => void {
        const original = owner[name];
        if (typeof original != "function") {
            // Obsidian before 1.6.6 has no trashFile
            return () => undefined;
        }
        const isOwn = Object.prototype.hasOwnProperty.call(owner, name);
        const deleted = this.deleted;
        let isActive = true;
        const wrapper = function (this: any, file: TAbstractFile, ...args: any[]) {
            if (isActive && (file != null)) {
                deleted.set(file.path, Date.now());
            }
            return original.call(this, file, ...args);
        };
        owner[name] = wrapper;
        return () => {
            isActive = false;
            // Another plugin may have replaced it since
            if (owner[name] != wrapper) {
                return;
            }
            if (isOwn) {
                owner[name] = original;
            } else {
                delete owner[name];
            }
        };
    }

    /**
     * @return whether a file that's gone, or a folder it was in, was deleted in
     *         the app just now
     */
    isDeleted(path: string): boolean {
        const now = Date.now();
        this.deleted.forEach((time, other) => {
            if (now - time > DELETE_EVENT_DELAY) {
                this.deleted.delete(other);
            }
        });
        return Array.from(this.deleted.keys()).some(other => (path == other) || path.startsWith(other + "/"));
    }
}

/**
 * @return what kind of device this is, to tell their history folders apart
 */
export function getDeviceName(): string {
    return Platform.isIosApp ? (Platform.isTablet ? "iPad" : "iPhone") :
        Platform.isAndroidApp ? "Android" :
        Platform.isMacOS ? "Mac" :
        Platform.isWin ? "Windows" : "Linux";
}

export interface MoveResult {
    moved: number;
    copied: number;
    skipped: string[];
    failed: string[];
}

/**
 * @return the history files to move when the history folder changes from
 *         oldFolder to newFolder, as [file, new path] pairs
 */
export function planFolderMoves(app: App, oldFolder: string, newFolder: string): [TFile, string][] {
    const prefix = oldFolder + "/";
    return app.vault.getFiles()
        .filter(file => isHistoryFile(file.name) && file.path.startsWith(prefix))
        .map(file => [file, normalizePath(newFolder + "/" + file.path.slice(prefix.length))]);
}

/**
 * Move history files as planned by planFolderMoves. Never overwrites: a
 * history file already at the destination is left where it was.
 */
export async function moveFiles(app: App, moves: [TFile, string][]): Promise<MoveResult> {
    const result: MoveResult = { moved: 0, copied: 0, skipped: [], failed: [] };
    for (const [file, newPath] of moves) {
        if (app.vault.getAbstractFileByPath(newPath) != null) {
            result.skipped.push(file.path);
            continue;
        }
        await app.vault.createFolder(newPath.substring(0, newPath.lastIndexOf("/"))).catch(() => null);
        try {
            await app.vault.rename(file, newPath);
            result.moved++;
        } catch (e) {
            // A rename can be refused, eg Folder Bridge doesn't move
            // files out of a mounted folder. Copy instead and leave the
            // original in place
            logWarn("Can't move history file, copying instead", file.path, e);
            try {
                await app.vault.createBinary(newPath, await app.vault.readBinary(file));
                result.copied++;
            } catch (e2) {
                logError("Can't copy history file", file.path, e2);
                result.failed.push(file.path);
            }
        }
    }
    return result;
}
