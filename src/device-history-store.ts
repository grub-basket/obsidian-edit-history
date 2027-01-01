import { ChainRef, DeviceFiles, getNewestTime, randomId } from "./device-files";
import { getEditEpoch } from "./edit-names";
import { HistoryChain, HistoryVersion } from "./history-chain";
import { ChainLocation, ChainStart, EventBody, EventIndex, getLogId, HistoryEvent, isMovePending, movePath, sortEvents } from "./history-events";
import { getCaptured, getLockInfo, LockInfo, mergeCaptured, packHistory } from "./history-lock";
import { mergeChains, mergeVersions } from "./history-merge";
import { DeletedFile, DeviceStorage, FileStat, HistoryLimits, HistoryStore, HistoryVault, VaultFile, HistoryWriteError } from "./history-store";
import { logError, logInfo, logWarn } from "./log";
import { NOTE_FILE_EXT, NoteFile, NoteFileResult } from "./note-file-import";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
// How many times what was just saved is read back, while it's damaged and saved
// again each time
const MAX_READ_BACKS = 3;
// How long a note has to be missing to be logged as deleted. When a rename
// syncs, or a note is locked, it's gone for a moment before the event arrives
const DELETE_DELAY = 10 * MINUTE;
// How long to wait before looking for a missing note somewhere else
const FIND_DELAY = MINUTE;
// How long to keep the history of a deleted note
const ERASE_DELAY = 7 * DAY;
// Shorter texts are too common to tell that two notes are the same
const MIN_MATCH_SIZE = 20;

// How long to wait before taking in the history of a note whose lock was
// interrupted here: it may still be being locked
const INTERRUPTED_LOCK_DELAY = 2 * MINUTE;
// The same for an unlocked note. It may also be one that another device is
// locking, and the rest of that has to sync first
const UNLOCK_DELAY = 30 * MINUTE;
// The same if it wasn't unlocked here for sure. Let the device that did it go
// first, or both would save it
const SYNCED_UNLOCK_DELAY = 60 * MINUTE;
// If it wasn't checked for this long the device was asleep, and what happened
// meanwhile may not have synced yet
const ASLEEP_TIME = 10 * MINUTE;
const NO_LIMITS: HistoryLimits = { maxEdits: Infinity, maxEditAgeMs: Infinity, maxSizeBytes: Infinity };

const MISSING_KEY = "missing";
const LOCKING_KEY = "locking";
// What the history file that's being written to lock a note had, by path, in
// case it stops half way: it may be the only history of the note. Null if there
// was no file
const OVERWRITTEN_KEY = "overwritten";

/**
 * The history kept in a file per note by earlier versions, until it's imported
 */
export type NoteFileHistory = Pick<HistoryStore, "open" | "getLastSaveTime" | "renameNote" | "deleteNote"> & {
    /**
     * @return where the file of the note is, if it has one
     */
    getFilepath(notePath: string): string;
};

/**
 * Since when a note isn't where its history says, by the clock of this device
 */
interface Missing {
    since: number;
    // Set if this device saw it being deleted, rather than just not there. If
    // it turns out to be somewhere else, it was renamed
    deleted?: DeletedFile & { path: string };
    // How many times it had been locked by then, as far as it was known here
    locks?: number;
}

interface LocatedChain extends ChainRef {
    location: ChainLocation;
}

function isLive({ location }: LocatedChain): boolean {
    return !location.locked && (location.deletedAt == null);
}

/**
 * @return whether it's most likely the same file. A rename made on another
 *         device can arrive as a delete and a new file, and the time is kept
 */
function isSameFile(a: FileStat | undefined, b: FileStat | undefined): boolean {
    // Some file systems only keep the seconds
    return (a != undefined) && (b != undefined) && (a.size >= MIN_MATCH_SIZE) && (a.size == b.size) && (Math.abs(a.mtime - b.mtime) < 1000);
}

/**
 * @return whether most of the text is the same, from the start and the end
 */
function isSimilar(a: string, b: string): boolean {
    const length = Math.min(a.length, b.length);
    let start = 0;
    while ((start < length) && (a[start] == b[start])) {
        start++;
    }
    let end = 0;
    while ((end < length - start) && (a[a.length - 1 - end] == b[b.length - 1 - end])) {
        end++;
    }
    return start + end > length / 2;
}

function getParent(path: string): string {
    return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
}

function getNewest<T extends { chain: HistoryChain }>(chains: T[]): T {
    return chains.reduce((a, b) => (getNewestTime(b.chain) > getNewestTime(a.chain)) ? b : a);
}

/**
 * @return the same for the same version in different chains, see mergeVersions
 */
function getVersionKey({ time, trueTime, text }: HistoryVersion): string {
    return (trueTime ?? time) + " " + text;
}

/**
 * @return the keys of all the versions that can be read, from a time on
 */
async function getVersionKeys(chain: HistoryChain, from = -Infinity): Promise<string[]> {
    return (await chain.getVersions(() => undefined)).filter(({ time }) => time >= from).map(getVersionKey);
}

async function getNewestText(chain: HistoryChain): Promise<string> {
    return await chain.getEditData(chain.getEditFilenames()[0]);
}

function groupByNote(chains: LocatedChain[]): Map<string, LocatedChain[]> {
    const notes = new Map<string, LocatedChain[]>();
    for (const chain of chains) {
        const list = notes.get(chain.start.note);
        if (list == undefined) {
            notes.set(chain.start.note, [chain]);
        } else {
            list.push(chain);
        }
    }
    return notes;
}

/**
 * @param edits the time and size of all the versions of a note
 * @return the time of the oldest one to keep. The newest one always is
 */
export function getKeepFrom(edits: { time: number, size: number }[], limits: HistoryLimits, now: number): number {
    let keepFrom = Infinity;
    let size = 0;
    edits.sort((a, b) => b.time - a.time).every((edit, i) => {
        size += edit.size;
        if ((i > 0) && ((i >= limits.maxEdits) || (now - edit.time > limits.maxEditAgeMs) || (size > limits.maxSizeBytes))) {
            return false;
        }
        keepFrom = edit.time;
        return true;
    });
    return keepFrom;
}

/**
 * Keeps the history in a few files per device, see DeviceFiles. Shows the
 * history of all the devices merged, and works out from their event logs which
 * note it belongs to.
 *
 * The logs can be wrong for a while, or for good, see locateChain. So they're
 * checked against the actual notes: see check, that has to be called every now
 * and then.
 */
export class DeviceHistoryStore implements HistoryStore {
    // Everything runs one at a time, in order
    private queue: Promise<unknown>;
    private index: { events: HistoryEvent[], index: EventIndex, locations: WeakMap<ChainStart, ChainLocation>, captured: Record<string, string> } | null = null;
    // Made from those chains and that index, liveAt only has the live ones
    private located: { chains: ChainRef[], index: EventIndex, all: LocatedChain[], liveAt: Map<string, LocatedChain[]> } | null = null;
    // When each note was last saved in this session, by note id. The name of a
    // version can have a later time if the clock was changed
    private readonly saveTimes = new Map<string, number>();
    // The time of the last version waiting to be saved, by path
    private readonly waitingSaves = new Map<string, number>();
    // By note id
    private missing: Record<string, Missing>;
    // The files known not to be a missing note, so they aren't read again
    private readonly mismatches = new Map<string, number>();
    // The last path in this session where both the logs and the vault had each
    // note, by note id. If another device logs something else, this is where
    // the note may still be
    private readonly present = new Map<string, string>();
    // When each file appeared in this session, by path
    private readonly created = new Map<string, number>();
    // The files next to a note known not to be from unlocking it, by path, with
    // their time
    private readonly otherNoteFiles = new Map<string, FileStat>();
    // When each file that may be from unlocking a note was first seen, by path
    private readonly unlockedFiles = new Map<string, { since: number, delay: number, stat?: FileStat }>();
    // Whether there may be files to repair, see OVERWRITTEN_KEY
    private mayBeOverwriting = true;
    private lastUnlockedCheck = -Infinity;
    private readonly startTime: number;
    // What couldn't be saved yet, see change
    private waiting: (() => Promise<unknown>)[] = [];
    private lastOpened: { key: string, sources: HistoryChain[], chain: HistoryChain | null } | null = null;

    /**
     * @param ready resolves when the vault has all its files. Without them this
     *        device would seem to have lost its own
     * @param noteFiles where there may be history from earlier versions
     * @param isTracked tells if a file is one to keep history of
     * @param onUnreadable called when the history of a note in noteFiles can't
     *        be read
     */
    constructor(
        ready: Promise<void>,
        private readonly files: DeviceFiles,
        private readonly vault: HistoryVault,
        private readonly noteFiles: NoteFileHistory[],
        private readonly storage: DeviceStorage,
        private readonly isTracked: (path: string) => boolean,
        private readonly onUnreadable: (notePath: string, error: unknown) => void,
        private readonly now: () => number
    ) {
        this.queue = ready;
        this.missing = storage.load(MISSING_KEY) ?? {};
        this.startTime = now();
    }

    /**
     * Run a task while nothing here is reading nor writing files
     */
    exclusive<T>(task: () => Promise<T>): Promise<T> {
        const result = this.queue.then(task);
        this.queue = result.catch(() => undefined);
        return result;
    }

    /**
     * Run a task that may write files. If the files of this device aren't all
     * there, or can't be read or written now, it's run later, in the same order.
     * Otherwise a rename or a delete would be lost, and mix up two notes.
     *
     * @return null if it wasn't run
     */
    private change<T>(task: () => Promise<T>): Promise<T | null> {
        return this.exclusive(async () => {
            try {
                await this.refresh();
            } catch (e) {
                logWarn("Can't read the history files, waiting to save", e);
                this.waiting.push(task);
                return null;
            }
            if (this.files.isIncomplete()) {
                logInfo("The history files are being moved, waiting to save");
                this.waiting.push(task);
                return null;
            }
            try {
                await this.runWaiting();
            } catch (e) {
                this.waiting.push(task);
                if (e instanceof HistoryWriteError) {
                    throw e;
                }
                logWarn("Can't read the history files, waiting to save", e);
                return null;
            }
            if ((this.waiting.length > 0) || this.files.isIncomplete()) {
                this.waiting.push(task);
                return null;
            }
            try {
                return await task();
            } catch (e) {
                if (e instanceof HistoryWriteError) {
                    this.waiting.push(task);
                }
                throw e;
            }
        });
    }

    private async runWaiting(): Promise<void> {
        while ((this.waiting.length > 0) && !this.files.isIncomplete()) {
            try {
                await this.waiting[0]();
            } catch (e) {
                if (e instanceof HistoryWriteError) {
                    // Try again later
                    throw e;
                }
                logError("Can't save a change that had to wait", e);
            }
            this.waiting.shift();
            await this.refresh();
        }
        if (this.waiting.length == 0) {
            this.waitingSaves.clear();
        }
    }

    private async refresh(mustRead: "all" | "written" | null = null): Promise<void> {
        await this.files.refresh(mustRead);
        await this.repairOverwritten();
        const taken = new Map<string, Set<string>>();
        for (const { start, location } of this.getLocated().filter(isLive)) {
            taken.set(location.path, (taken.get(location.path) ?? new Set()).add(start.note));
            // While the file where it was is still there, it isn't sure that
            // it's the one the logs say, see getKeptPath
            const last = this.present.get(start.note);
            if ((this.vault.getFile(location.path) != null) && (this.missing[start.note]?.deleted?.path != location.path) &&
                ((last == undefined) || (this.vault.getFile(last) == null))) {
                this.present.set(start.note, location.path);
            }
        }
        if (Object.keys(this.missing).length > 0) {
            groupByNote(this.getLocated()).forEach((chains, note) => {
                if ((this.missing[note] != undefined) && (this.countLocks(chains) > (this.missing[note].locks ?? Infinity))) {
                    // What was seen going away was the note being locked elsewhere
                    delete this.missing[note];
                }
            });
        }
        // Another note took its place, so what happens to that file isn't about
        // this one anymore
        this.present.forEach((path, note) => {
            if (taken.has(path) && !taken.get(path)!.has(note)) {
                this.present.delete(note);
            }
        });
    }

    open(notePath: string): Promise<HistoryChain | null> {
        return this.exclusive(async () => {
            const sources = await this.getSources(notePath);
            const last = this.lastOpened;
            if ((last != null) && (last.key == notePath) && (last.sources.length == sources.length) &&
                sources.every((source, i) => source == last.sources[i])) {
                return last.chain;
            }
            const chain = await mergeChains(sources, e => this.onUnreadable(notePath, e));
            this.lastOpened = { key: notePath, sources, chain };
            return chain;
        });
    }

    countVersions(notePath: string): Promise<number> {
        return this.exclusive(async () => this.countEdits(await this.getSources(notePath)));
    }

    getLastSaveTime(notePath: string): Promise<number | null> {
        return this.exclusive(async () => {
            // If they can't be read now addVersion has to be called anyway, to
            // save it later
            await this.refresh().catch(e => logWarn("Can't read the history files", e));
            const times = [this.waitingSaves.get(notePath) ?? -Infinity];
            for (const { start, chain } of await this.getChainsAt(notePath)) {
                times.push(this.saveTimes.get(start.note) ?? -Infinity, getNewestTime(chain));
            }
            for (const store of this.noteFiles) {
                times.push(await store.getLastSaveTime(notePath) ?? -Infinity);
            }
            // Ignore times in the future, from a device with a wrong clock.
            // They'd stop any saves until then
            const last = Math.max(...times.filter(time => time <= this.now()));
            return (last == -Infinity) ? null : last;
        });
    }

    async addVersion(notePath: string, text: string, mtime: number, limits: HistoryLimits): Promise<number | null> {
        const task = async () => {
            await this.settlePath(notePath, text);
            const chains = await this.getChainsAt(notePath, text);
            const others = await this.openNoteFiles(notePath);
            const all = [...chains, ...others.map(chain => ({ chain }))].filter(({ chain }) => chain.getEditFilenames().length > 0);
            let time = Math.floor(mtime / 1000) * 1000;
            if (all.length > 0) {
                const newest = getNewest(all).chain;
                if (await getNewestText(newest) == text) {
                    logInfo("No changes detected, ignoring");
                    return null;
                }
                // It has to be the newest one, also if the note was replaced
                // with an older file, the clocks of the devices are apart, or
                // it's saved twice in the same second
                time = Math.max(time, getNewestTime(newest) + 1000);
            }
            const edits = this.getEdits(all.map(({ chain }) => chain)).concat({ time, size: 0 });
            const { note, closed } = await this.files.addVersion(notePath, chains, { time, text }, getKeepFrom(edits, limits, this.now()));
            this.saveTimes.set(note, mtime);
            if (closed) {
                await this.applyLimits(limits);
            }
            return this.countEdits(await this.getSources(notePath));
        };
        try {
            return await this.change(task);
        } finally {
            if (this.waiting.includes(task)) {
                this.waitingSaves.set(notePath, mtime);
            }
        }
    }

    async renameNote(oldPath: string, newPath: string): Promise<void> {
        // Now, the folder may be deleted later if this has to wait
        const { from, to } = this.getRenamedFolder(oldPath, newPath);
        const waitingSave = this.waitingSaves.get(oldPath);
        if (waitingSave != undefined) {
            this.waitingSaves.delete(oldPath);
            this.waitingSaves.set(newPath, waitingSave);
        }
        const renamed = this.exclusive(async () => {
            for (const store of this.noteFiles) {
                await store.renameNote(oldPath, newPath)
                    .catch(e => logError("Can't rename the history file of", oldPath, "to", newPath, e));
            }
        });
        const logged = this.change(async () => {
            const moved: LocatedChain[] = [];
            const replaced: LocatedChain[] = [];
            const newPaths = new Set([newPath]);
            for (const chains of Array.from(groupByNote(this.getLocated().filter(isLive)).values())) {
                for (const chain of chains) {
                    const path = movePath(chain.location.path, from, to);
                    // The note itself may have been renamed again since
                    if ((path != null) && ((path == newPath) || (this.vault.getFile(path) != null))) {
                        // An earlier note deleted there isn't the one renamed
                        if (await this.isBack(chains, chain.location.path, undefined, path)) {
                            moved.push(chain);
                            this.present.set(chain.start.note, path);
                            delete this.missing[chain.start.note];
                        } else {
                            replaced.push(chain);
                        }
                        newPaths.add(path);
                    }
                }
            }
            // One that was seen being deleted at the new path isn't this one.
            // Otherwise leave it: it's most likely this same note, moved
            // already when another one in the folder was
            for (const chains of Array.from(groupByNote(this.getLocated().filter(isLive)).values())) {
                const { path } = chains[0].location;
                if (newPaths.has(path) && !(await this.isBack(chains, path))) {
                    replaced.push(...chains);
                }
            }
            this.storeMissing();
            await this.logDeleted(replaced);
            // Other devices may have history of the note that isn't here yet
            if ((moved.length > 0) || (this.files.hasOtherDevices() && ((this.vault.getFile(newPath) == null) || this.isTracked(newPath)) && !this.isLastRename(from, to))) {
                await this.files.log(this.files.getNextEvent({ type: "rename", from, to, notes: this.getPaths(moved) }));
            }
        });
        await Promise.all([renamed, logged]);
    }

    /**
     * The history is hidden, but not erased until later, see check. If the
     * note was deleted by locking it, its history is in the locked file
     */
    async deleteNote(notePath: string, file: DeletedFile): Promise<void> {
        const deleted = this.exclusive(async () => {
            // If it was just unlocked that file has all its history, and there
            // can be another note there by now
            const packedPath = notePath + NOTE_FILE_EXT;
            const isUnlocked = await this.isFromLock([packedPath]);
            if (isUnlocked && file.isInApp && (this.vault.getFile(notePath) == null)) {
                await this.refresh();
                await this.takeIn([packedPath], true).catch(e => logError("Can't save the history of a deleted note", notePath, e));
            }
            for (const store of this.noteFiles) {
                if (isUnlocked && (store.getFilepath(notePath) == packedPath)) {
                    continue;
                }
                await store.deleteNote(notePath, file)
                    .catch(e => logError("Can't delete the history file of", notePath, e));
            }
        });
        const logged = this.change(async () => {
            // Also if another device logged already that it was deleted or
            // renamed, unless the logs have another note there now
            const located = this.getLocated();
            const isTaken = located.some(chain => isLive(chain) && (chain.location.path == notePath));
            const wasHere = ({ start: { note }, location: { path } }: LocatedChain) => (this.missing[note]?.deleted == undefined) &&
                (this.present.get(note) == notePath) && (((path == notePath) && !isTaken) || (this.vault.getFile(path) == null));
            // Or if it was put back before this was handled
            const isBack = (note: string) => (this.vault.getFile(notePath) != null) && this.files.getEvents().some(event =>
                (event.type == "restore") && (event.notes[note] == notePath) && (event.time >= file.time));
            const lost = groupByNote(located.filter(chain => !chain.location.locked && !isBack(chain.start.note) &&
                ((isLive(chain) && (chain.location.path == notePath)) || wasHere(chain))));
            lost.forEach((chains, note) => {
                this.missing[note] = { since: file.time, deleted: { ...file, path: notePath }, locks: this.countLocks(chains) };
                // What was compared before knowing how it was
                Array.from(this.mismatches.keys()).filter(key => key.startsWith(note + " ")).forEach(key => this.mismatches.delete(key));
                this.present.delete(note);
            });
            this.present.forEach((path, note) => { if (path == notePath) { this.present.delete(note); } });
            // The new file may have come first
            await this.logRestored(await this.findNotes(lost, this.vault.getFiles().filter(({ stat }) => isSameFile(stat, file))));
            this.storeMissing();
        });
        await Promise.all([deleted, logged]);
    }

    /**
     * Has to be called as soon as a file appears, before noteCreated and any
     * task that was already waiting
     */
    fileCreated(path: string) {
        this.created.set(path, this.now());
    }

    /**
     * A file appeared: see if it's a missing note, before it's edited. It may
     * have been taken out of the trash, or renamed on another device
     */
    async noteCreated(notePath: string): Promise<void> {
        const created = this.vault.getFile(notePath)?.stat;
        const { mtime, size } = created ?? { mtime: 0, size: 0 };
        await this.change(async () => {
            const file = this.vault.getFile(notePath);
            // If this had to wait, there can be another note there now
            if ((created == undefined) || (file == null) || (file.stat.mtime != mtime) || (file.stat.size != size) || !this.isTracked(notePath)) {
                return;
            }
            const lost = new Map<string, LocatedChain[]>();
            for (const [note, chains] of Array.from(groupByNote(this.getLocated()))) {
                if (!chains.some(chain => isLive(chain) && (this.vault.getFile(chain.location.path) != null))) {
                    lost.set(note, chains);
                } else if ((this.missing[note] != undefined) && chains.some(chain => isLive(chain) && (chain.location.path == notePath)) &&
                    await this.isBack(chains, notePath)) {
                    delete this.missing[note];
                }
            }
            await this.logRestored(await this.findNotes(lost, [file]));
            this.storeMissing();
        });
    }

    /**
     * Compare the logs with the actual notes, to log deleted notes, find the
     * ones that were moved without this plugin noticing, and erase the history
     * of the ones deleted long ago.
     */
    check(): Promise<void> {
        return this.exclusive(async () => {
            await this.refresh();
            if (this.files.isIncomplete()) {
                return;
            }
            await this.runWaiting();
            await this.removeCaptured();
            await this.takeIn(this.getUnlockedFiles()).catch(e => logError("Can't save the history of unlocked notes", e));
            this.updateLocking();
            const now = this.now();
            const lost = new Map<string, LocatedChain[]>();
            const replaced: LocatedChain[] = [];
            const misplaced: Record<string, string> = {};
            const notes = groupByNote(this.getLocated());
            for (const [note, chains] of Array.from(notes)) {
                const home = chains.find(chain => isLive(chain) && (this.vault.getFile(chain.location.path) != null));
                if (home == undefined) {
                    this.missing[note] = this.missing[note] ?? { since: now, locks: this.countLocks(chains) };
                    lost.set(note, chains);
                } else if ((this.missing[note] != undefined) && !this.isMixedUp(chains) && !(await this.isBack(chains, home.location.path))) {
                    replaced.push(...chains);
                } else {
                    const path = await this.getKeptPath(chains);
                    if (path != null) {
                        this.missing[note] = this.missing[note] ?? { since: now, locks: this.countLocks(chains) };
                        misplaced[note] = path;
                    } else {
                        delete this.missing[note];
                    }
                }
            }
            // Its history may be back later, eg if a file was half synced
            Object.keys(this.missing).filter(note => !notes.has(note) && (now - this.missing[note].since >= ERASE_DELAY))
                .forEach(note => { delete this.missing[note]; });
            await this.logDeleted(replaced);

            const waited = (note: string, delay: number) => now - this.missing[note].since >= delay;
            const found = await this.findNotes(new Map(Array.from(lost).filter(([note, chains]) =>
                // A lock or a delete can arrive before the note goes away
                waited(note, chains.some(isLive) ? FIND_DELAY : DELETE_DELAY))), this.vault.getFiles());
            for (const [note, chains] of Array.from(lost)) {
                const path = await this.getKeptPath(chains);
                if ((found[note] == undefined) && (path != null)) {
                    misplaced[note] = path;
                }
            }
            for (const note of Object.keys(misplaced)) {
                if (waited(note, DELETE_DELAY) && !Object.values(found).includes(misplaced[note])) {
                    found[note] = misplaced[note];
                }
            }
            await this.logRestored(found);

            const deleted: LocatedChain[] = [];
            const expired = new Set<string>();
            for (const [note, chains] of Array.from(lost)) {
                const live = chains.filter(isLive);
                if (found[note] != undefined) {
                    continue;
                }
                if (live.length > 0) {
                    // If it wasn't deleted in the app, it may be that this
                    // device never had it, eg because it doesn't sync that
                    // folder, or that the folder isn't mounted
                    if (waited(note, DELETE_DELAY) && this.missing[note].deleted?.isInApp) {
                        deleted.push(...live);
                    } else if (waited(note, DELETE_DELAY) && live.some(({ own, location }) => own && this.folderExists(getParent(location.path)))) {
                        deleted.push(...live);
                    }
                } else if (this.missing[note].deleted?.isInApp && chains.some(({ location }) => location.isGuess)) {
                    // Now it's sure
                    deleted.push(...chains);
                } else if (waited(note, ERASE_DELAY) && this.canErase(chains)) {
                    expired.add(note);
                }
            }
            await this.logDeleted(deleted);
            if (expired.size > 0) {
                logInfo("Erasing the history of deleted notes", expired);
                await this.files.trim(({ start }) => expired.has(start.note) ? Infinity : -Infinity);
            }
            this.storeMissing();
        });
    }

    /**
     * Make sure that what's in memory is what's on disk, and that it's enough
     * to tell which note each chain is of. Throws if not.
     *
     * @param readAll read everything, not only what was written since it was
     *        last read
     */
    private async refreshFromDisk(readAll: boolean): Promise<void> {
        await this.readBack(readAll);
        const doubt = this.files.getDoubt();
        if (doubt != null) {
            throw new Error(doubt);
        }
    }

    private async readBack(readAll: boolean): Promise<void> {
        await this.refresh(readAll ? "all" : "written");
        // What's damaged is saved again, and that has to be read too
        for (let i = 0; this.files.hasUnchecked(); i++) {
            if (i == MAX_READ_BACKS) {
                throw new Error("The history files can't be read back as they were saved");
            }
            await this.refresh("written");
        }
    }

    /**
     * Before notes are locked: put the history of each one in a file next to
     * it, to be locked with it, and remove it from the files of this device. The
     * other devices do the same with theirs when they see it in the log.
     *
     * If it throws nothing was removed, or what was is in those files. Either
     * way call takeInUnlocked once the notes are locked, or if they weren't.
     */
    lockNotes(paths: string[]): Promise<void> {
        return this.exclusive(async () => {
            await this.refresh();
            if (!this.files.isIncomplete()) {
                await this.runWaiting();
            }
            if (this.files.isIncomplete() || (this.waiting.length > 0)) {
                throw new Error("The history files of this device are being moved, try again in a few minutes");
            }
            if (this.mayBeOverwriting) {
                throw new Error("A history file that was left half written can't be repaired");
            }
            // To take their history in again if this stops half way
            this.storage.save(LOCKING_KEY, Array.from(new Set([...this.getLocking(), ...paths])));
            const events: EventBody[] = [];
            const replaced: string[] = [];
            const written: { path: string, before: ArrayBuffer | null }[] = [];
            try {
                const logged = this.getIndex().getNotesByPath();
                for (const path of Array.from(new Set(paths))) {
                    const event = await this.packNote(path, logged.get(path) ?? [], written, replaced);
                    if (event != null) {
                        events.push(event);
                    }
                }
            } catch (e) {
                // Nothing was removed, so these would only be readable copies.
                // Undoing it can stop half way too
                this.mayBeOverwriting = true;
                const isSaved = await this.storage.saveDurable({ [OVERWRITTEN_KEY]: Object.fromEntries(written.map(({ path, before }) => [path, before])) })
                    .then(() => true, error => { logWarn("Can't undo the history files for locking", error); return false; });
                for (const { path, before } of isSaved ? written : []) {
                    await ((before != null) ? this.vault.write(path, before) : this.vault.remove(path))
                        .catch(error => logWarn("Can't undo the history file for locking", path, error));
                }
                throw e;
            }
            // If this fails it may have been logged or not, so leave the files
            await this.files.logAll(events);
            await this.removeCaptured();
            await this.files.clearCopies();
            for (const path of replaced) {
                await this.vault.remove(path);
            }
        });
    }

    /**
     * @param logged the ids of the notes that the logs have at that path. The
     *        history of some may not be here yet, and it's locked too
     * @param written the files written are added here, with what they had
     * @param replaced the files that aren't needed anymore are added here
     * @return what to log, null if the note has no history
     */
    private async packNote(path: string, logged: string[], written: { path: string, before: ArrayBuffer | null }[], replaced: string[]): Promise<EventBody | null> {
        const isTracked = this.isTracked(path);
        // It can be gone already, if an earlier try to lock it stopped half way
        if (isTracked && (this.vault.getFile(path) != null)) {
            await this.settlePath(path, await this.vault.readText(path));
        }
        const chains = await this.getChainsAt(path);
        const packedPath = path + NOTE_FILE_EXT;
        const files = Array.from(new Set(this.noteFiles.map(store => store.getFilepath(path))))
            .filter(file => this.vault.getFile(file) != null);
        // Another device may have history that isn't here yet. Then an empty file
        // tells which lock is undone
        const canBeElsewhere = isTracked && this.files.hasOtherDevices() && ((logged.length > 0) || (this.vault.getFile(path) != null));
        if ((chains.length == 0) && !canBeElsewhere && files.every(file => file == packedPath) && !(await this.isFromLock(files))) {
            // It's as it should be
            return null;
        }
        const id = randomId() + randomId();
        const locks = [id];
        const notes = new Set([...logged, ...chains.map(({ start }) => start.note)]);
        // After a crash a chain can be in two files
        const captured = chains.map(({ start, chain }) => ({ [getLogId(start)]: chain.getEditFilenames()[0] }));
        const earlier: Record<string, string>[] = [];
        const lists: HistoryVersion[][] = [];
        for (const { chain } of chains) {
            lists.push(await chain.getVersions());
        }
        let before: ArrayBuffer | null = null;
        for (const file of files) {
            const data = await this.vault.read(file);
            try {
                const chain = await HistoryChain.load(data, true);
                lists.push(await chain.getVersions());
                const info = getLockInfo(chain);
                info?.notes.forEach(note => notes.add(note));
                earlier.push(info?.captured ?? {});
                locks.push(...(info?.locks ?? []));
            } catch (e) {
                logWarn("Can't read the history file of a note to lock", file, e);
                throw new Error("The history in \"" + file + "\" can't be read, so it can't be locked with the note. Move that file out of the vault and try again");
            }
            if (file == packedPath) {
                before = data;
            } else {
                replaced.push(file);
            }
        }
        const data = await packHistory(mergeVersions(lists), { notes: Array.from(notes).sort(), captured: mergeCaptured([...captured, ...earlier, getCaptured(this.getLocksOf(notes))]), locks });
        written.push({ path: packedPath, before });
        await this.storage.saveDurable({ [OVERWRITTEN_KEY]: { [packedPath]: before } });
        await this.vault.write(packedPath, data);
        const keys = new Set(await getVersionKeys(await HistoryChain.load(await this.vault.read(packedPath), true)));
        if (!lists.every(list => list.every(version => keys.has(getVersionKey(version))))) {
            throw new Error("The history of \"" + path + "\" wasn't saved right, so it can't be locked with the note");
        }
        return { type: "lock", id, path, captured: mergeCaptured(captured), notes: Object.fromEntries(Array.from(notes).map(note => [note, path])) };
    }

    /**
     * Put back the history files that were left half written by locking
     */
    private async repairOverwritten(): Promise<void> {
        if (!this.mayBeOverwriting) {
            return;
        }
        try {
            const overwritten: Record<string, ArrayBuffer | null> = await this.storage.loadDurable(OVERWRITTEN_KEY) ?? {};
            for (const path of Object.keys(overwritten).filter(path => this.vault.getFile(path) != null)) {
                const isWhole = await HistoryChain.load(await this.vault.read(path), true).then(() => true, () => false);
                if (!isWhole) {
                    logWarn("Repairing a history file", path);
                    const before = overwritten[path];
                    await ((before != null) ? this.vault.write(path, before) : this.vault.remove(path));
                }
            }
            await this.storage.saveDurable({ [OVERWRITTEN_KEY]: null });
            this.mayBeOverwriting = false;
        } catch (e) {
            // It may work the next time
            logError("Can't repair the history files of notes that were being locked", e);
        }
    }

    /**
     * Remove from the files of this device what was locked with its note, here
     * or on another device. Has to be called when the logs change
     */
    applyLocks(): Promise<void> {
        return this.exclusive(async () => {
            await this.refresh();
            if (!this.files.isIncomplete()) {
                await this.removeCaptured();
            }
        });
    }

    /**
     * @return whether what seems another note at the same path can be this one,
     *         saved by a device that thought that it was still locked
     */
    private isMixedUp(chains: LocatedChain[]): boolean {
        return !this.missing[chains[0].start.note]?.deleted?.isInApp && (this.countLocks(chains) > 0);
    }

    private countLocks(chains: LocatedChain[]): number {
        return this.getIndex().countLocks(chains.map(({ start }) => start));
    }

    /**
     * @return whether any of those files is from locking its note before. Then
     *         other devices may be undoing that lock, so it takes a new one
     */
    private async isFromLock(files: string[]): Promise<boolean> {
        for (const file of files.filter(path => this.vault.getFile(path) != null)) {
            const chain = await HistoryChain.load(await this.vault.read(file), true).catch(() => null);
            if ((chain != null) && (getLockInfo(chain) != null)) {
                return true;
            }
        }
        return false;
    }

    private getLocksOf(notes: Set<string>): HistoryEvent[] {
        return this.files.getEvents().filter(event => (event.type == "lock") && Object.keys(event.notes).some(note => notes.has(note)));
    }

    private async removeCaptured(): Promise<void> {
        const isCaptured = (ref: ChainRef) => {
            const until = this.getCapturedUntil(ref);
            return ref.own && (until > -Infinity) && ref.chain.getEditFilenames().some(filename => getEditEpoch(filename) < until);
        };
        if (this.files.getChains().some(isCaptured)) {
            logInfo("Removing the history of locked notes");
            await this.files.trim(ref => this.getCapturedUntil(ref));
            if (!this.mayBeOverwriting) {
                await this.files.clearCopies();
            }
        }
    }

    /**
     * @return the time up to which the versions of a chain were locked with the
     *         note. If they're still there, they're about to be removed by the
     *         device that has them
     */
    private getCapturedUntil({ start }: ChainRef, captured = this.getLocations().captured): number {
        const newest = captured[getLogId(start)];
        return (newest != undefined) ? getEditEpoch(newest) + 1 : -Infinity;
    }

    /**
     * Has to be called when a file of a note appears, unless Obsidian Sync
     * brought it: it may be from unlocking it here
     */
    noteFileCreated(path: string) {
        this.unlockedFiles.set(path, { since: this.now(), delay: UNLOCK_DELAY });
    }

    /**
     * Save again the history of notes that couldn't be locked. If this stops
     * before, check does it later
     */
    takeInUnlocked(notePaths: string[]): Promise<void> {
        return this.exclusive(async () => {
            await this.refresh();
            if (!this.files.isIncomplete()) {
                await this.runWaiting();
                await this.takeIn(notePaths.map(path => path + NOTE_FILE_EXT));
                this.updateLocking();
            }
        });
    }

    /**
     * @return the notes that were being locked and may still have their history
     *         in the file to be locked
     */
    private getLocking(): string[] {
        return this.storage.load(LOCKING_KEY) ?? [];
    }

    private updateLocking() {
        const locking = this.getLocking();
        const left = locking.filter(path => this.vault.getFile(path + NOTE_FILE_EXT) != null);
        if (left.length < locking.length) {
            this.storage.save(LOCKING_KEY, (left.length > 0) ? left : null);
        }
    }

    /**
     * @return the files that may be from unlocking a note some time ago
     */
    private getUnlockedFiles(): string[] {
        const now = this.now();
        if (now - this.lastUnlockedCheck >= ASLEEP_TIME) {
            // A note that was seen just before it was deleted to lock it isn't
            // an unlocked one, so wait again
            this.unlockedFiles.forEach(seen => { if (seen.delay != INTERRUPTED_LOCK_DELAY) { seen.since = now; } });
        }
        this.lastUnlockedCheck = now;
        const locks = this.files.getEvents().filter(({ type }) => type == "lock").map(({ time }) => time);
        // Don't read all the files of earlier versions. The logs may not have
        // synced yet, so that's only for the ones that didn't just appear
        const from = Math.min(...locks) - DAY;
        // If the plugin was only restarted they may still be being locked, so
        // these wait too
        for (const path of this.getLocking().map(path => path + NOTE_FILE_EXT)) {
            if (!this.unlockedFiles.has(path)) {
                this.unlockedFiles.set(path, { since: now, delay: INTERRUPTED_LOCK_DELAY });
            }
        }
        const files = this.vault.getFiles().filter(({ path, stat }) => path.endsWith(NOTE_FILE_EXT) &&
            ((stat.mtime >= from) || this.unlockedFiles.has(path)) &&
            !isSameFile(this.otherNoteFiles.get(path), stat));
        const present = new Set(files.map(({ path }) => path));
        this.unlockedFiles.forEach((_, path) => { if (!present.has(path)) { this.unlockedFiles.delete(path); } });
        return files.filter(({ path, stat }) => {
            const seen = this.unlockedFiles.get(path) ?? { since: now, delay: SYNCED_UNLOCK_DELAY };
            if ((seen.stat != undefined) && !isSameFile(seen.stat, stat)) {
                // The note may be being locked again
                seen.since = now;
            }
            seen.stat = { ...stat };
            this.unlockedFiles.set(path, seen);
            return now - seen.since >= seen.delay;
        }).map(({ path }) => path);
    }

    /**
     * Move the history in those files to the ones of this device, and log that
     * the notes are back. The ones that aren't from a lock are left alone.
     *
     * @param isDeleted whether the notes were just deleted. Otherwise one that
     *        isn't there may not have arrived yet
     */
    private async takeIn(paths: string[], isDeleted = false): Promise<void> {
        const packed: { file: NoteFile, notes: string[] }[] = [];
        const restored: Record<string, string> = {};
        const locks: Record<string, string> = {};
        for (const path of paths) {
            const notePath = path.slice(0, -NOTE_FILE_EXT.length);
            const stat = this.vault.getFile(path)?.stat;
            if ((stat == undefined) || (!isDeleted && (this.vault.getFile(notePath) == null))) {
                continue;
            }
            let info: LockInfo | null = null;
            try {
                info = getLockInfo(await HistoryChain.load(await this.vault.read(path), true));
            } catch (e) {
                logWarn("Can't read a history file", path, e);
            }
            if (info == null) {
                this.otherNoteFiles.set(path, { ...stat });
                continue;
            }
            // If it's somewhere else too, this is a copy: another note
            const own = info.notes.filter(note => (restored[note] == undefined) && !this.getLocated().some(chain => isLive(chain) &&
                (chain.start.note == note) && (chain.location.path != notePath) && (this.vault.getFile(chain.location.path) != null)));
            const undone = info.locks.filter(id => (locks[id] == undefined) && !this.getIndex().isLockUndone(id));
            undone.forEach(id => { locks[id] = notePath; });
            for (const note of own) {
                // There may be no history left to tell where it was
                const location = this.getIndex().locateNote(note);
                if ((undone.length > 0) || ((location != null) && (location.locked || (location.deletedAt != null) || (location.path != notePath)))) {
                    restored[note] = notePath;
                }
            }
            own.forEach(note => { this.present.set(note, notePath); });
            packed.push({ file: { path, notePath, stat }, notes: own });
        }
        if (packed.length == 0) {
            return;
        }
        if (Object.keys(restored).length + Object.keys(locks).length > 0) {
            await this.files.logAll([{ type: "restore", notes: restored, locks }]);
            Object.keys(restored).forEach(note => { delete this.missing[note]; });
            this.storeMissing();
        }
        const chains: Parameters<DeviceFiles["addChains"]>[0] = [];
        for (const { file, notes } of packed) {
            const { missing } = await this.checkNoteFile(file, NO_LIMITS, isDeleted);
            if (missing != null) {
                // If another device saved it as another note since, use that
                // id. That device doesn't know that they're the same
                const [known] = (await this.getChainsAt(file.notePath!)).map(({ start }) => start.note).filter(id => !notes.includes(id)).sort();
                const note = known ?? notes.sort()[0];
                chains.push({ notePath: file.notePath!, note, chain: missing });
            }
        }
        if (chains.length > 0) {
            await this.files.addChains(chains);
        }
        // Only what's on disk for sure can be removed
        await this.readBack(false);
        for (const { file } of packed) {
            if ((await this.checkNoteFile(file, NO_LIMITS, isDeleted)).result.state == "imported") {
                // The note can be locked again, so don't leave it in the trash
                await this.vault.remove(file.path);
            }
        }
    }

    /**
     * Copy the history in files of earlier versions to the files of this
     * device, or remove the ones copied already. What isn't certain is left as
     * it is.
     *
     * If two devices import the same files before they sync, it's saved twice and
     * shown once. Dropping one of them isn't safe: the note can have a different
     * id in each, and then a delete may only be about one.
     *
     * @param files no two of the same note, see takeBatch
     * @param action check: only tell how they are
     * @param isFirst whether these are the first ones of a run. What's in memory
     *        isn't enough to remove anything, so everything is read again then
     * @param onFile called before each file. If it throws this stops
     * @return how each file is now
     */
    processNoteFiles(files: NoteFile[], action: "check" | "import" | "remove", limits: HistoryLimits, isFirst: boolean, onFile: () => void): Promise<NoteFileResult[]> {
        return this.exclusive(async () => {
            await this.refreshFromDisk(isFirst);
            if (!this.files.isIncomplete()) {
                await this.runWaiting();
                await this.refreshFromDisk(false);
            }
            if (this.files.isIncomplete() || (this.waiting.length > 0)) {
                throw new Error("The history files of this device are being moved, try again in a few minutes");
            }
            const results: NoteFileResult[] = [];
            const chains: Parameters<DeviceFiles["addChains"]>[0] = [];
            const events = (action == "import") ? sortEvents(this.files.getEvents()) : [];
            for (const file of files) {
                onFile();
                let { result, missing } = await this.checkNoteFile(file, limits);
                if ((action == "import") && (missing != null)) {
                    const notePath = file.notePath!;
                    const folder = file.path.slice(0, -(notePath + NOTE_FILE_EXT).length);
                    const getMoved = (path: string) => (this.vault.getFile(path) == null) ? null :
                        this.vault.getFile(folder + path + NOTE_FILE_EXT)?.stat ?? null;
                    if (isMovePending(notePath, events, this.files.getDeviceId(), getMoved)) {
                        results.push({ ...result, state: "noteMoving" });
                        continue;
                    }
                    const text = await this.vault.readText(notePath).catch(e => { logWarn("Can't read the note", notePath, e); return null; });
                    if (text == null) {
                        results.push({ ...result, state: "noteUnreadable" });
                        continue;
                    }
                    await this.settlePath(notePath, text);
                    ({ result, missing } = await this.checkNoteFile(file, limits));
                    if (missing != null) {
                        const note = (await this.getChainsAt(notePath)).map(({ start }) => start.note).sort()[0];
                        chains.push({ notePath, note, chain: missing });
                    }
                } else if ((action == "remove") && (result.state == "imported") && await this.isFromLock([file.path])) {
                    // The lock has to be undone too, or what other devices have
                    // of the note stays hidden
                    await this.takeIn([file.path]);
                    result.state = (this.vault.getFile(file.path) == null) ? "removed" : "notRemoved";
                } else if ((action == "remove") && (result.state == "imported")) {
                    try {
                        await this.vault.trash(file.path);
                        result.state = "removed";
                    } catch (e) {
                        logError("Can't remove the imported history file", file.path, e);
                        result.state = "notRemoved";
                    }
                }
                results.push(result);
            }
            if (chains.length == 0) {
                return results;
            }
            await this.files.addChains(chains);
            // Compare what was written with the originals
            await this.refreshFromDisk(false);
            for (let i = 0; i < files.length; i++) {
                if (results[i].state == "pending") {
                    results[i] = (await this.checkNoteFile(files[i], limits)).result;
                }
            }
            return results;
        });
    }

    /**
     * @return how the file is, and a chain with its versions that should be in
     *         the files of the devices and aren't, null if there are none
     */
    private async checkNoteFile({ path, notePath }: NoteFile, limits: HistoryLimits, isDeleted = false): Promise<{ result: NoteFileResult, missing: HistoryChain | null }> {
        const result: NoteFileResult = { path, state: "imported", versions: 0, overLimits: 0 };
        if (this.vault.getFile(path) == null) {
            return { result: { ...result, state: "gone" }, missing: null };
        }
        if ((notePath == null) || (!isDeleted && (this.vault.getFile(notePath) == null))) {
            return { result: { ...result, state: "noNote" }, missing: null };
        }
        let chain: HistoryChain;
        let versions: HistoryVersion[];
        try {
            chain = await HistoryChain.load(await this.vault.read(path), true);
            versions = await chain.getVersions();
            if ((versions.length == 0) && (getLockInfo(chain) != null)) {
                return { result, missing: null };
            }
            if (versions.length == 0) {
                throw new Error("There are no versions in it");
            }
        } catch (e) {
            logWarn("Can't import history file", path, e);
            return { result: { ...result, state: "unreadable" }, missing: null };
        }
        const saved = await this.getChainsAt(notePath);
        const keepFrom = getKeepFrom(this.getEdits([...saved.map(ref => ref.chain), chain]), limits, this.now());
        const wanted = versions.filter(({ time }) => time >= keepFrom);
        const keys = new Set<string>();
        const captured = mergeCaptured([this.getLocations().captured, getLockInfo(chain)?.captured ?? {}]);
        for (const ref of saved) {
            (await getVersionKeys(ref.chain, this.getCapturedUntil(ref, captured))).forEach(key => keys.add(key));
        }
        const missing = wanted.filter(version => !keys.has(getVersionKey(version)));
        result.versions = versions.length;
        result.overLimits = versions.length - wanted.length;
        if (missing.length == 0) {
            return { result, missing: null };
        }
        result.state = "pending";
        if (missing.length < wanted.length) {
            try {
                return { result, missing: await HistoryChain.fromVersions(missing) };
            } catch (e) {
                // Eg two in the same second
                logWarn("Can't import history file", path, e);
                return { result: { ...result, state: "unreadable" }, missing: null };
            }
        }
        chain.removeOlderThan(keepFrom);
        return { result, missing: chain };
    }

    /**
     * @return whether the text of a deleted note can go. Any doubt means no
     */
    private canErase(chains: LocatedChain[]): boolean {
        // If there's a file with its name, wait: if history arrived late, the
        // logs can say it's another note when it's this one
        return chains.every(({ location: { path, deletedAt, isGuess } }) =>
            (deletedAt != null) && !isGuess && (this.now() - deletedAt >= ERASE_DELAY) && (this.vault.getFile(path) == null)) &&
            !this.getIndex().isDoubtful(chains.map(({ start }) => start));
    }

    /**
     * Look for missing notes among the given files, by their time and either
     * their text, or the size if the text had changes that this device didn't
     * save. The text alone isn't enough: a note may still be the same as its
     * template, for example.
     *
     * @return the paths where they are now, by note id
     */
    private async findNotes(lost: Map<string, LocatedChain[]>, files: VaultFile[]): Promise<Record<string, string>> {
        const isSameTime = (note: string, { path, stat }: VaultFile) => {
            const { chain, location } = getNewest(lost.get(note)!);
            // It may not have the same time if it was taken from a backup
            return (path == location.path) || (Math.abs(getNewestTime(chain) - Math.floor(stat.mtime / 1000) * 1000) < 1000);
        };
        const bySize = new Map<number, string[]>();
        const byPath = new Map<string, string[]>();
        for (const [note, chains] of Array.from(lost)) {
            const { chain } = getNewest(chains);
            const size = chain.getEditTextSize(chain.getEditFilenames()[0]);
            if ((size != null) && (size >= MIN_MATCH_SIZE)) {
                bySize.set(size, (bySize.get(size) ?? []).concat(note));
            }
            const { size: deletedSize, path: deletedPath } = this.missing[note]?.deleted ?? {};
            if (deletedPath != undefined) {
                byPath.set(deletedPath, (byPath.get(deletedPath) ?? []).concat(note));
            }
            if ((deletedSize != undefined) && (deletedSize != size)) {
                bySize.set(deletedSize, (bySize.get(deletedSize) ?? []).concat(note));
            }
        }
        const found: Record<string, string> = {};
        if (bySize.size + byPath.size == 0) {
            return found;
        }
        const located = this.getLocated().filter(isLive);
        const matches = new Map<string, string[]>();
        for (const file of files) {
            for (const note of Array.from(new Set([...(bySize.get(file.stat.size) ?? []), ...(byPath.get(file.path) ?? [])]))) {
                // If this device never had it, it can't tell that it was moved
                // here: this may be a copy, and the note not have arrived yet
                const isKnown = lost.get(note)!.some(({ own }) => own) || this.present.has(note) || (this.missing[note]?.deleted != undefined);
                if (!isKnown && !lost.get(note)!.some(({ location }) => location.path == file.path)) {
                    continue;
                }
                const key = note + " " + file.path;
                const isMoved = this.isMoved(note, file);
                if (!isMoved && (this.mismatches.get(key) == file.stat.mtime)) {
                    continue;
                }
                // If the logs have another note there with that text it's that one
                const others = located.filter(({ start, location }) => (location.path == file.path) && (start.note != note));
                if ((isMoved || await this.isRestored(lost.get(note)!, file.path, file.stat) || await this.isOlderCopy(lost.get(note)!, file.path, file.stat) || (isSameTime(note, file) && await this.isSameNote(lost.get(note)!, file.path))) &&
                    ((others.length == 0) || await this.hasOtherText(others, file.path))) {
                    matches.set(note, (matches.get(note) ?? []).concat(file.path));
                } else {
                    this.mismatches.set(key, file.stat.mtime);
                }
            }
        }
        // Don't guess if there are several notes with that text
        matches.forEach((paths, note) => {
            const isShared = Array.from(matches).some(([other, otherPaths]) => (other != note) && (otherPaths[0] == paths[0]) &&
                (lost.get(other)![0].location.path != lost.get(note)![0].location.path));
            if ((paths.length == 1) && !isShared) {
                found[note] = paths[0];
            }
        });
        return found;
    }

    /**
     * Before saving a version, sort out notes that were at the path earlier
     */
    private async settlePath(path: string, text: string): Promise<void> {
        const kept: Record<string, string> = {};
        for (const [note, chains] of Array.from(groupByNote(this.getLocated()))) {
            const isUnlocked = chains.some(({ location }) => location.locked) && (this.present.get(note) == path) && this.getIndex().isLockOutdated(note);
            if (isUnlocked || (await this.getKeptPath(chains) == path)) {
                kept[note] = path;
            }
        }
        await this.logRestored(kept);
        const replaced: LocatedChain[] = [];
        for (const [note, chains] of Array.from(groupByNote(this.getLiveAt(path)))) {
            if (await this.isBack(chains, path, text)) {
                delete this.missing[note];
            } else {
                replaced.push(...chains);
            }
        }
        await this.logDeleted(replaced);
        this.storeMissing();
    }

    /**
     * @return where a note still is on this device, although another one logged
     *         it as deleted or renamed, eg because it was edited here in the
     *         meantime. null if it isn't, or it's where the logs say
     */
    private async getKeptPath(chains: LocatedChain[]): Promise<string | null> {
        const { start: { note }, location } = chains[0];
        if ((this.missing[note]?.deleted != undefined) || chains.some(chain => chain.location.locked)) {
            return null;
        }
        const home = chains.find(chain => isLive(chain) && (this.vault.getFile(chain.location.path) != null))?.location.path;
        const kept = this.present.get(note) ?? (((home == undefined) && chains.some(({ own }) => own)) ? location.path : undefined);
        if ((home != undefined) && ((kept == undefined) || (kept == home))) {
            // If it was edited here before knowing that another device deleted
            // it, that delete is only about what was saved earlier
            const isWhole = chains.every(chain => isLive(chain) && (chain.location.path == home));
            const isSplit = chains.some(chain => isLive(chain) && (chain.location.path != home) && (this.vault.getFile(chain.location.path) != null));
            // If it wasn't seen there before, it may be another note that isn't
            // in the logs yet
            return (isWhole || isSplit || ((kept == undefined) && !(await this.looksLike(chains, home)))) ? null : home;
        }
        if ((kept == undefined) || (this.vault.getFile(kept) == null) ||
            (this.getLiveAt(kept).length > 0)) {
            return null;
        }
        // If there are files at both paths, there may be two notes that were
        // created with the same name on two devices, and one was renamed
        const isKept = ((home == undefined) && this.present.has(note)) ||
            (await this.looksLike(chains, kept) && ((home == undefined) || !(await this.looksLike(chains, home))));
        return isKept ? kept : null;
    }

    private async looksLike(chains: LocatedChain[], path: string): Promise<boolean> {
        try {
            return isSimilar(await getNewestText(getNewest(chains).chain), await this.vault.readText(path));
        } catch (e) {
            logWarn("Can't compare the note with its history", path, e);
            return false;
        }
    }

    /**
     * @param filePath where the file is now, if it was renamed
     * @return false if the note was deleted, and what's at the path is a new
     *         one with the same name
     */
    private async isBack(chains: LocatedChain[], path: string, text?: string, filePath = path): Promise<boolean> {
        const deleted = this.missing[chains[0].start.note]?.deleted;
        const stat = this.vault.getFile(filePath)?.stat;
        return (deleted == undefined) || (deleted.path != path) || ((text == undefined) && (stat != undefined) &&
            (isSameFile(deleted, stat) || await this.isRestored(chains, filePath, stat) || await this.isOlderCopy(chains, filePath, stat))) ||
            await this.isSameNote(chains, filePath, text);
    }

    /**
     * @return whether the file has the newest version of a missing note. If the
     *         note was deleted and its text is short, eg empty like any new
     *         note, it has to have the same time too
     */
    private async isSameNote(chains: LocatedChain[], path: string, text?: string): Promise<boolean> {
        const deleted = this.missing[chains[0].start.note]?.deleted;
        const stat = this.vault.getFile(path)?.stat;
        if ((deleted != undefined) && ((text ?? "").length < MIN_MATCH_SIZE) &&
            ((stat == undefined) || ((stat.size < MIN_MATCH_SIZE) && (Math.abs(stat.mtime - deleted.mtime) >= 1000)))) {
            return false;
        }
        return await this.hasSameText(chains, path, text);
    }

    /**
     * @return whether it's most likely a deleted file that was put back with
     *         another time, when its last changes weren't saved. The size alone
     *         isn't enough, a new note can have the same one
     */
    private async isRestored(chains: LocatedChain[], path: string, { size }: FileStat): Promise<boolean> {
        const deleted = this.missing[chains[0].start.note]?.deleted;
        if ((deleted == undefined) || (deleted.path != path) || (size < MIN_MATCH_SIZE) || (deleted.size != size)) {
            return false;
        }
        return await this.looksLike(chains, path);
    }

    /**
     * @return whether it's an earlier version of a deleted file, eg from a
     *         backup. The first version only counts if the file is older too:
     *         a new note can be the same if they're from the same template
     */
    private async isOlderCopy(chains: LocatedChain[], path: string, { mtime, size }: FileStat): Promise<boolean> {
        const deleted = this.missing[chains[0].start.note]?.deleted;
        if ((deleted == undefined) || (deleted.path != path) || (size < MIN_MATCH_SIZE)) {
            return false;
        }
        // Another note can have been renamed to the path
        if (this.getLocated().some(chain => isLive(chain) && (chain.location.path == path) &&
            (chain.start.note != chains[0].start.note) && (this.missing[chain.start.note]?.deleted == undefined))) {
            return false;
        }
        try {
            const text = await this.vault.readText(path);
            const versions: HistoryVersion[] = [];
            for (const { chain } of chains) {
                versions.push(...await chain.getVersions(() => undefined));
            }
            const first = Math.min(...versions.map(version => version.time));
            return versions.some(version => (version.text == text) && ((version.time > first) || (mtime < deleted.mtime)));
        } catch (e) {
            logWarn("Can't compare the note with its history", path, e);
        }
        return false;
    }

    /**
     * @return whether the file is there and isn't the same as the newest version
     */
    private async hasOtherText(chains: LocatedChain[], path: string): Promise<boolean> {
        const text = await this.vault.readText(path).catch(() => null);
        return (text != null) && !(await this.hasSameText(chains, path, text));
    }

    private async hasSameText(chains: LocatedChain[], path: string, text?: string): Promise<boolean> {
        try {
            return (text ?? await this.vault.readText(path)) == await getNewestText(getNewest(chains).chain);
        } catch (e) {
            logWarn("Can't compare the note with its history", path, e);
            return false;
        }
    }

    /**
     * Obsidian tells about each note in a renamed folder, log the folder
     */
    private getRenamedFolder(oldPath: string, newPath: string): { from: string, to: string } {
        const from = oldPath.split("/");
        const to = newPath.split("/");
        while ((from.length > 1) && (to.length > 1) && (from[from.length - 1] == to[to.length - 1])) {
            from.pop();
            to.pop();
        }
        const folder = from.join("/");
        // If the folder is still there, only the note was moved
        return ((folder != oldPath) && !this.folderExists(folder)) ? { from: folder, to: to.join("/") } : { from: oldPath, to: newPath };
    }

    private isLastRename(from: string, to: string): boolean {
        const last = this.files.getLastEvent();
        return (last?.type == "rename") && (last.from == from) && (last.to == to) && (this.now() - last.time < MINUTE);
    }

    private folderExists(path: string): boolean {
        return (path == "") || this.vault.folderExists(path);
    }

    private async logDeleted(chains: LocatedChain[]): Promise<void> {
        const isSure = (chain: LocatedChain) => this.missing[chain.start.note]?.deleted?.isInApp == true;
        // A delete that the logs don't back would be logged again and again
        await this.logIfRight({ type: "delete", notes: this.getPaths(chains.filter(isSure)) },
            ({ deletedAt, isGuess }) => (deletedAt != null) && !isGuess);
        await this.logIfRight({ type: "delete", isGuess: true, notes: this.getPaths(chains.filter(chain => !isSure(chain))) },
            ({ deletedAt }) => deletedAt != null);
    }

    /**
     * @return whether a deleted note may be this file, by its time and size:
     *         it has to have appeared about when the note went away. Files that
     *         were copied or downloaded together can all have the same time
     */
    private isMoved(note: string, { path, stat }: VaultFile): boolean {
        const deleted = this.missing[note]?.deleted;
        if ((deleted == undefined) || !isSameFile(deleted, stat)) {
            return false;
        }
        // It may have been created while the app was closed
        return (path == deleted.path) || (deleted.time < this.startTime) || ((this.created.get(path) ?? -Infinity) >= deleted.time - MINUTE);
    }

    private async logRestored(notes: Record<string, string>): Promise<void> {
        const restored = await this.logIfRight({ type: "restore", notes },
            ({ path, deletedAt, locked }, note) => (path == notes[note]) && (deletedAt == null) && !locked);
        // Or the next edit would be taken as a new note with the same name
        restored.forEach(note => { delete this.missing[note]; });
    }

    /**
     * Log an event only about the notes that it gets right, and only if they
     * weren't already. With several chains it can be right about some and never
     * about the others, and it would be logged again and again
     *
     * @return the notes that are right now
     */
    private async logIfRight(body: EventBody, isRight: (location: ChainLocation, note: string) => boolean): Promise<string[]> {
        if (Object.keys(body.notes).length == 0) {
            return [];
        }
        const event = this.files.getNextEvent(body);
        const index = new EventIndex([...this.files.getEvents(), event]);
        const right = new Set<string>();
        const notes: Record<string, string> = {};
        for (const { start, location } of this.getLocated()) {
            if ((body.notes[start.note] != undefined) && isRight(index.locate(start), start.note)) {
                right.add(start.note);
                if (!isRight(location, start.note)) {
                    notes[start.note] = body.notes[start.note];
                }
            }
        }
        if (Object.keys(notes).length > 0) {
            await this.files.log({ ...event, notes });
        }
        return Array.from(right);
    }

    /**
     * @return the path of each note, by id
     */
    private getPaths(chains: LocatedChain[]): Record<string, string> {
        const paths: Record<string, string> = {};
        for (const { start, location } of chains) {
            paths[start.note] = paths[start.note] ?? location.path;
        }
        return paths;
    }

    private getIndex(): EventIndex {
        return this.getLocations().index;
    }

    private getLocations() {
        const events = this.files.getEvents();
        if (this.index?.events != events) {
            this.index = { events, index: new EventIndex(events), locations: new WeakMap(), captured: getCaptured(events) };
        }
        return this.index;
    }

    /**
     * @return all the chains. The same array until they or the logs change
     */
    private getLocated(): LocatedChain[] {
        return this.updateLocated().all;
    }

    /**
     * @return the chains that the logs have at the path now
     */
    private getLiveAt(path: string): LocatedChain[] {
        return this.updateLocated().liveAt.get(path) ?? [];
    }

    private updateLocated() {
        const { index, locations } = this.getLocations();
        const chains = this.files.getChains();
        if ((this.located?.chains != chains) || (this.located.index != index)) {
            const liveAt = new Map<string, LocatedChain[]>();
            const all = chains.map(ref => {
                let location = locations.get(ref.start);
                if (location == undefined) {
                    location = index.locate(ref.start);
                    locations.set(ref.start, location);
                }
                const chain = { ...ref, location };
                if (isLive(chain)) {
                    liveAt.set(location.path, (liveAt.get(location.path) ?? []).concat(chain));
                }
                return chain;
            });
            this.located = { chains, index, all, liveAt };
        }
        return this.located;
    }

    /**
     * @return the chains of the note that is at the path now, leaving out
     *         earlier ones
     */
    private async getChainsAt(path: string, text?: string): Promise<LocatedChain[]> {
        const result: LocatedChain[] = [];
        for (const chains of Array.from(groupByNote(this.getLiveAt(path)).values())) {
            if (await this.isBack(chains, path, text)) {
                result.push(...chains);
            }
        }
        return result;
    }

    private async openNoteFiles(notePath: string): Promise<HistoryChain[]> {
        const chains: HistoryChain[] = [];
        for (const store of this.noteFiles) {
            // The rest can still be shown and added to
            const chain = await store.open(notePath).catch(e => { this.onUnreadable(notePath, e); return null; });
            if (chain != null) {
                chains.push(chain);
            }
        }
        return chains;
    }

    /**
     * @return all the chains with history of the note
     */
    private async getSources(notePath: string): Promise<HistoryChain[]> {
        await this.refresh();
        return [...(await this.getChainsAt(notePath)).map(({ chain }) => chain), ...await this.openNoteFiles(notePath)];
    }

    private getEdits(chains: HistoryChain[]): { time: number, size: number }[] {
        // A version in two places counts once
        const sizes = new Map<number, number>();
        for (const chain of chains) {
            for (const filename of chain.getEditFilenames()) {
                const time = getEditEpoch(filename);
                sizes.set(time, Math.max(sizes.get(time) ?? 0, chain.getEditCompressedSize(filename)));
            }
        }
        return Array.from(sizes).map(([time, size]) => ({ time, size }));
    }

    private countEdits(chains: HistoryChain[]): number {
        return this.getEdits(chains).length;
    }

    /**
     * Remove the versions over the limits from the closed files. They're large,
     * so this isn't done on every save
     */
    private async applyLimits(limits: HistoryLimits): Promise<void> {
        if ((limits.maxEdits == Infinity) && (limits.maxEditAgeMs == Infinity) && (limits.maxSizeBytes == Infinity)) {
            return;
        }
        const byPath = new Map<string, LocatedChain[]>();
        for (const chain of this.getLocated().filter(isLive)) {
            byPath.set(chain.location.path, (byPath.get(chain.location.path) ?? []).concat(chain));
        }
        const keepFrom = new Map<ChainStart, number>();
        byPath.forEach(chains => {
            const oldest = getKeepFrom(this.getEdits(chains.map(({ chain }) => chain)), limits, this.now());
            chains.forEach(({ start }) => keepFrom.set(start, oldest));
        });
        await this.files.trim(({ start }) => keepFrom.get(start) ?? -Infinity);
    }

    private storeMissing() {
        this.storage.save(MISSING_KEY, this.missing);
    }
}
