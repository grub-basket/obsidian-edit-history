import { HistoryChain } from "./history-chain";

/**
 * How much history to keep of each note, Infinity for no limit
 */
export interface HistoryLimits {
    maxEdits: number;
    maxEditAgeMs: number;
    // Maximum compressed size in bytes
    maxSizeBytes: number;
}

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
 * path, so callers don't know about history files.
 */
export interface HistoryStore {
    /**
     * @return the history of the note, or null if it has none. It isn't
     *         affected by later changes. Rejects if it can't be read
     */
    open(notePath: string): Promise<HistoryChain | null>;

    /**
     * @return the number of versions the note has. Faster than opening it, but
     *         the odd version that changes nothing is counted too
     */
    countVersions(notePath: string): Promise<number>;

    /**
     * @return when the note was last saved to the history as an epoch in
     *         milliseconds, or null if it wasn't
     */
    getLastSaveTime(notePath: string): Promise<number | null>;

    /**
     * @return the number of versions the note has now, or null if there was
     *         nothing to save. Rejects with HistoryWriteError if the vault
     *         can't take the history
     */
    addVersion(notePath: string, text: string, mtime: number, limits: HistoryLimits): Promise<number | null>;

    renameNote(oldPath: string, newPath: string): Promise<void>;

    /**
     * @param file what the deleted file was like
     */
    deleteNote(notePath: string, file: DeletedFile): Promise<void>;
}

export interface FileStat {
    mtime: number;
    size: number;
}

export interface DeletedFile extends FileStat {
    // When it was deleted
    time: number;
    // Whether it was deleted in the app. If not it may have been moved, or be
    // back later, eg if the drive it's in is unplugged
    isInApp: boolean;
}

/**
 * The part of an Obsidian file that's needed here
 */
export interface VaultFile {
    path: string;
    stat: FileStat;
}

/**
 * What the history needs from the vault
 */
export interface HistoryVault {
    getFiles(): VaultFile[];
    getFile(path: string): VaultFile | null;
    folderExists(path: string): boolean;
    readText(path: string): Promise<string>;
    read(path: string): Promise<ArrayBuffer>;
    /**
     * Create or overwrite a file, and the folders to it. Rejects with
     * HistoryWriteError
     */
    write(path: string, data: ArrayBuffer): Promise<void>;
    remove(path: string): Promise<void>;
    /**
     * Remove a file the way the user chose for deleted files
     */
    trash(path: string): Promise<void>;
}

/**
 * Remembers things on this device only, never synced
 */
export interface DeviceStorage {
    load(key: string): any;
    save(key: string, value: any): void;
    /**
     * Save several things at once, all or none. Slower, but once it resolves
     * they're kept even if the device stops right after, and they can be large.
     * null to remove one
     *
     * @param onlyThese remove everything else that was saved like this
     */
    saveDurable(values: Record<string, any>, onlyThese?: boolean): Promise<void>;
    loadDurable(key: string): Promise<any>;
}
