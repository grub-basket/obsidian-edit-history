import { getEditEpoch } from "./edit-names";
import { HistoryChain, HistoryVersion } from "./history-chain";
import { ChainStart, EventBody, getLogId, HistoryEvent, LogPosition } from "./history-events";
import { FileInfo, HistoryFile, HISTORY_FILE_EXT, StoredChain } from "./history-file";
import { DeviceStorage, HistoryVault } from "./history-store";
import { logError, logInfo, logWarn } from "./log";

// The file normal saves go to. Once it's over the limit it's closed: it's saved
// for good under a number, and a new one started, so a save never has to write
// (and sync) much
const RECENT_FILENAME = "recent" + HISTORY_FILE_EXT;
export const EVENTS_FILENAME = "events" + HISTORY_FILE_EXT;
const RECENT_LIMIT = 128 * 1024;
// A note that takes more than this in full gets a file for itself, or it would
// fill the recent one in a few saves
const BIG_NOTE_SIZE = RECENT_LIMIT / 2;
// Closed files are put together into larger ones when this many small ones
// pile up
const COMBINE_COUNT = 8;
const COMBINE_SMALL_SIZE = 256 * 1024;
const COMBINE_LIMIT = 1024 * 1024;
// How many numbers to reserve each time the events file is saved
const RESERVE_COUNT = 100;

const DEVICE_KEY = "device";
// How long the files of this device can be missing or in several folders before
// going on without them. They're most likely being moved by a sync
const MOVE_TIMEOUT = 5 * 60 * 1000;
// Only count up to this much between two checks, the app may have been
// suspended and the sync with it
const MOVE_CHECK_TIME = 60 * 1000;
// How long to wait, while running, for a file of another device that should be
// there. It may never come, eg if it was damaged or the sync skips it
const GAP_TIMEOUT = 10 * 60 * 1000;
// Nothing is saved while a file of this device can't be read, so tell the user
// if it isn't just for a moment
const MAX_FAILED_READS = 3;
const GAPS_KEY = "edit-history-gaps";

/**
 * This device, as other devices know it
 */
interface Device {
    id: string;
    folder: string;
    // The next number to use, for a chain or an event
    next: number;
    // The last number that can be used before saving the events file again.
    // Reusing one would mix up two notes, even after a crash
    reserved: number;
    // The tokens each file of this device can have on disk if nobody else wrote
    // it: more than one if it stopped while writing it. null if it may not be
    // there
    tokens: Record<string, (string | null)[]>;
}

/**
 * What's remembered of this device between sessions. It's kept in two places:
 * one can be behind after a crash, and the other can fail
 */
interface DeviceRecord {
    // How many times it was saved, to tell which one is the last
    saves: number;
    // null if it has to start as a new device
    id: string | null;
    tokens: Device["tokens"];
    // For how long its files haven't been all together, with the app running.
    // Remembered since a phone may never have it open for long
    apartFor?: number;
}

interface LoadedFile {
    mtime: number;
    size: number;
    // null if it can't be read
    file: HistoryFile | null;
}

/**
 * A chain and the file it's in
 */
export interface ChainRef extends StoredChain {
    filepath: string;
    // Written by this device
    own: boolean;
}

export function randomId(): string {
    return Math.random().toString(36).slice(2, 8).padEnd(6, "0");
}

function getClosedNumber(filename: string): number | null {
    const match = /^(\d+)\.edth$/.exec(filename);
    return match ? parseInt(match[1]) : null;
}

function splitPath(path: string): [string, string] {
    const i = path.lastIndexOf("/");
    return [path.slice(0, Math.max(i, 0)), path.slice(i + 1)];
}

export function getNewestTime(chain: HistoryChain): number {
    const [newest] = chain.getEditFilenames();
    return (newest == undefined) ? -Infinity : getEditEpoch(newest);
}

// The files of another device: the newest one with events, the ones with
// versions, and which of these were saved last
interface Arrived {
    events: FileInfo | null;
    versions: { info: FileInfo, filepath: string }[];
    versionsSeq: number;
    last: { info: FileInfo, filepath: string }[];
}

/**
 * The history files of all the devices, wherever they are in the vault. Each
 * device has a folder and only ever writes there, so they never conflict.
 *
 * Calls must be serialized by the caller, and start with refresh.
 */
export class DeviceFiles {
    private readonly files = new Map<string, LoadedFile>();
    private device: Device | null = null;
    private record: DeviceRecord | null = null;
    // When it was last seen that the files of this device aren't all together,
    // null if they are
    private apartAt: number | null = null;
    // How long what should be there of other devices has been waited for, see
    // getGaps, and when that was last updated
    private gaps: Record<string, number>;
    private gapsAt: number | null = null;
    // The closed files that are in another one already and couldn't be deleted
    private readonly undeletable = new Set<string>();
    // The files that were written and not read since
    private readonly unchecked = new Set<string>();
    // How many times in a row each file of this device couldn't be read
    private readonly failedReads = new Map<string, number>();
    // Whether the files changed since checkDevice
    private isChanged = true;
    // What this device last had in its files, by filename
    private written = new Map<string, HistoryFile>();
    // What another device overwrote and has to be saved again
    private rescue: { id: string, written: Map<string, HistoryFile>, newIds: Map<string, string>, hasChains: boolean } | null = null;
    private chains: ChainRef[] | null = null;
    private events: HistoryEvent[] | null = null;

    /**
     * @param getRootFolder returns where to create the folder of this device
     * @param getDeviceName returns the start of the name of that folder
     * @param onUnreadable called when a history file can't be read
     */
    constructor(
        private readonly vault: HistoryVault,
        private readonly storage: DeviceStorage,
        private readonly getRootFolder: () => string,
        private readonly getDeviceName: () => string,
        private readonly onUnreadable: (filepath: string, error: unknown) => void,
        private readonly now: () => number
    ) {
        this.gaps = storage.load(GAPS_KEY) ?? {};
    }

    /**
     * Pick up the files that other devices changed
     *
     * @param mustRead the files to read even if they seem the same, to be sure
     *        of what's on disk: all, or the ones written since they were last
     *        read. With this it throws if any file can't be read, normally it
     *        does without those of other devices
     */
    async refresh(mustRead: "all" | "written" | null = null): Promise<void> {
        if (this.record == null) {
            const records: (DeviceRecord | null)[] = [this.storage.load(DEVICE_KEY),
                await this.storage.loadDurable(DEVICE_KEY).catch(e => { logWarn("Can't load the device", e); return null; })];
            this.record = records.reduce((a, b) => ((b?.saves ?? 0) > (a?.saves ?? 0)) ? b : a) ?? { saves: 0, id: null, tokens: {} };
        }
        const present = new Set<string>();
        let failed: { path: string, error: unknown } | null = null;
        for (const { path, stat: { mtime, size } } of this.vault.getFiles()) {
            if (!path.endsWith(HISTORY_FILE_EXT)) {
                continue;
            }
            present.add(path);
            const known = this.files.get(path);
            const isForced = (mustRead == "all") || ((mustRead == "written") && this.unchecked.has(path));
            const isSame = (known != undefined) && (known.mtime == mtime) && (known.size == size);
            if (!isForced && isSame) {
                continue;
            }
            let data: ArrayBuffer;
            try {
                data = await this.vault.read(path);
            } catch (error) {
                // It may work the next time
                if (this.maybeOwn(path)) {
                    failed = { path, error };
                    const count = (this.failedReads.get(path) ?? 0) + 1;
                    this.failedReads.set(path, count);
                    if (count == MAX_FAILED_READS) {
                        this.onUnreadable(path, error);
                    }
                } else if (mustRead != null) {
                    failed = { path, error };
                } else {
                    this.onUnreadable(path, error);
                }
                continue;
            }
            this.failedReads.delete(path);
            this.unchecked.delete(path);
            let file: HistoryFile | null = null;
            try {
                file = await HistoryFile.load(data);
            } catch (e) {
                try {
                    if (await this.restoreSpare(path)) {
                        this.isChanged = true;
                        continue;
                    }
                } catch (error) {
                    failed = { path, error };
                    continue;
                }
                if (isSame && (known?.file != null) && !this.maybeOwn(path)) {
                    // It may have been read wrong. What's in memory is right for
                    // saves, but it isn't certain that it's on disk
                    failed = { path, error: e };
                    continue;
                }
                this.onUnreadable(path, e);
            }
            this.setFile(path, { mtime, size, file });
            this.isChanged = true;
        }
        for (const path of Array.from(this.files.keys())) {
            if (!present.has(path)) {
                this.setFile(path, null);
                this.unchecked.delete(path);
                this.isChanged = true;
            }
        }
        if (failed != null) {
            // Going on would look like the files of this device are damaged
            throw new Error("Can't read " + failed.path + ": " + failed.error);
        }
        if (this.isChanged || this.isIncomplete()) {
            this.isChanged = false;
            await this.checkDevice();
        }
        this.updateGaps();
        if (this.rescue != null) {
            // If it doesn't work now, eg the disk is full, it's done later
            await this.rescueWritten(this.rescue).catch(e => logError("Can't save again the history that was overwritten", e));
        }
    }

    /**
     * Fix a file that was left half written
     *
     * @return false if it isn't a file of this device, or there's no copy
     */
    private async restoreSpare(filepath: string): Promise<boolean> {
        const { id, tokens } = this.record!;
        const filename = splitPath(filepath)[1];
        if (!this.maybeOwn(filepath) || (tokens[filename] == undefined)) {
            return false;
        }
        let data: ArrayBuffer | null;
        let file: HistoryFile;
        try {
            data = await this.storage.loadDurable(filename);
            if (data == null) {
                return false;
            }
            file = await HistoryFile.load(data);
        } catch (e) {
            logWarn("Can't use the copy of", filepath, e);
            return false;
        }
        if ((file.info == null) || (file.info.device != id) || !tokens[filename].includes(file.info.token)) {
            return false;
        }
        logWarn("Restoring damaged history file", filepath);
        await this.vault.write(filepath, data);
        this.setWritten(filepath, data, file);
        this.setTokens(filename, [file.info.token]);
        return true;
    }

    /**
     * @return true if the files of this device aren't all there, so nothing can
     *         be saved nor taken as missing for now
     */
    isIncomplete(): boolean {
        return this.apartAt != null;
    }

    /**
     * @return the id of this device, null if it has saved nothing yet
     */
    getDeviceId(): string | null {
        return this.device?.id ?? null;
    }

    /**
     * @return true if some files were written and not read since
     */
    hasUnchecked(): boolean {
        return this.unchecked.size > 0;
    }

    /**
     * Without all the files of every device, history can look like it's of
     * another note: the one that had the name before. What's saved then can stay
     * that way, so what can wait should.
     *
     * @return why where the notes are isn't certain now, null if it is
     */
    getDoubt(): string | null {
        if (this.rescue != null) {
            return "Some history of this device has to be saved again first. Try again later";
        }
        const damaged = Array.from(this.files).find(([path, { file }]) => (file == null) && (splitPath(path)[1] == EVENTS_FILENAME));
        if (damaged != undefined) {
            return damaged[0] + " is damaged, or hasn't synced completely. Open Obsidian on the device it's named after, let it sync and try again. Only if it's damaged there too, move it out of the vault";
        }
        const isMissing = Array.from(this.getArrived()).some(([id, arrived]) =>
            this.getGaps(id, arrived).some(gap => (this.gaps[gap] ?? 0) < GAP_TIMEOUT));
        return isMissing ? "Some history files of another device haven't synced yet, or are damaged. Try again in a while" : null;
    }

    private checkComplete() {
        if (this.isIncomplete()) {
            throw new Error("The history files of this device are being moved, can't save yet");
        }
    }

    getChains(): ChainRef[] {
        if (this.chains == null) {
            this.chains = [];
            for (const [filepath, { file }] of Array.from(this.files)) {
                if (file != null) {
                    const own = this.isOwn(filepath, file);
                    file.chains.forEach(({ start, chain }) => this.chains!.push({ start, chain, filepath, own }));
                }
            }
        }
        return this.chains;
    }

    /**
     * @return the events of all the devices. The same array until they change
     */
    getEvents(): HistoryEvent[] {
        if (this.events == null) {
            const events = new Map<string, HistoryEvent>();
            this.files.forEach(({ file }) => file?.events.forEach(event => events.set(getLogId(event), event)));
            this.events = Array.from(events.values());
        }
        return this.events;
    }

    /**
     * @return the last event logged by this device
     */
    getLastEvent(): HistoryEvent | undefined {
        return this.getOwnFile(EVENTS_FILENAME)?.events.slice(-1)[0];
    }

    hasOtherDevices(): boolean {
        return Array.from(this.files.values()).some(({ file }) => (file?.info != null) && (file.info.device != this.device?.id));
    }

    /**
     * @return the event that would be logged now
     */
    getNextEvent(body: EventBody): HistoryEvent {
        this.checkComplete();
        const device = this.device ?? this.createDevice();
        return { ...body, device: device.id, seq: device.next, seen: this.getSeen(), time: this.now() };
    }

    async log(event: HistoryEvent): Promise<void> {
        logInfo("Logging history event", event);
        const events = this.getOwnFile(EVENTS_FILENAME)?.events ?? [];
        this.device!.next = event.seq + 1;
        await this.writeEvents([...events, event]);
    }

    /**
     * Log several events at once, all or none
     */
    async logAll(bodies: EventBody[]): Promise<void> {
        if (bodies.length == 0) {
            return;
        }
        const events = bodies.map(body => {
            const event = this.getNextEvent(body);
            this.device!.next = event.seq + 1;
            return event;
        });
        logInfo("Logging history events", events);
        await this.writeEvents([...(this.getOwnFile(EVENTS_FILENAME)?.events ?? []), ...events]);
    }

    /**
     * Save a version, newer than any other of the note.
     *
     * @param known the chains of the note, empty if it's a new one
     * @param keepFrom remove older versions if it doesn't take writing any
     *        other file, see trim for the rest
     * @return the id of the note, and whether a file was closed
     */
    async addVersion(notePath: string, known: ChainRef[], version: HistoryVersion, keepFrom: number): Promise<{ note: string, closed: boolean }> {
        this.checkComplete();
        if (this.device == null) {
            this.createDevice();
        }
        const own = known.filter(ref => ref.own).sort((a, b) => a.start.seq - b.start.seq);
        const note = known.map(ref => ref.start.note).sort()[0];
        const findLast = (test: (filename: string) => boolean) =>
            own.filter(ref => test(splitPath(ref.filepath)[1])).pop();

        // Big notes get their own file
        if (version.text.length > BIG_NOTE_SIZE) {
            const fullSize = (await (await HistoryChain.fromVersions([version])).toData()).byteLength;
            if (fullSize > BIG_NOTE_SIZE) {
                const last = findLast(filename => filename.startsWith("note-"));
                const reuse = (last != undefined) && (this.files.get(last.filepath)!.size < fullSize + RECENT_LIMIT);
                const file = new HistoryFile();
                const stored = await this.extendChain(reuse ? last : undefined, notePath, note, version, keepFrom);
                file.add(stored);
                await this.write(reuse ? splitPath(last!.filepath)[1] : "note-" + stored.start.seq + HISTORY_FILE_EXT, file);
                return { note: stored.start.note, closed: !reuse && (last != undefined) };
            }
        }

        const recent = this.getOwnFile(RECENT_FILENAME) ?? new HistoryFile();
        const last = findLast(filename => filename == RECENT_FILENAME);
        const file = recent.copy();
        const stored = await this.extendChain(last, notePath, note, version, keepFrom);
        file.add(stored);
        file.info = this.getInfo(RECENT_FILENAME);
        if ((recent.chains.size == 0) || ((await file.toData()).byteLength <= RECENT_LIMIT)) {
            await this.write(RECENT_FILENAME, file);
            return { note: stored.start.note, closed: false };
        }

        // Too large: close it as it was, and start a new one with just this
        // version. If this is interrupted, what's in two files shows once
        await this.write(this.getNextClosedFilename(), recent.copy());
        await this.combineClosed();
        const newFile = new HistoryFile();
        const newStored = await this.extendChain(undefined, notePath, note ?? stored.start.note, version, keepFrom);
        newFile.add(newStored);
        await this.write(RECENT_FILENAME, newFile);
        return { note: newStored.start.note, closed: true };
    }

    /**
     * Save whole chains in a closed file of their own.
     *
     * @param chains note is the id of the note, undefined if it's a new one
     */
    async addChains(chains: { notePath: string, note: string | undefined, chain: HistoryChain }[]): Promise<void> {
        this.checkComplete();
        const device = this.device ?? this.createDevice();
        if (device.next + chains.length - 1 > device.reserved) {
            await this.writeEvents(this.getOwnFile(EVENTS_FILENAME)?.events ?? [], chains.length);
        }
        const file = new HistoryFile();
        for (const { notePath, note, chain } of chains) {
            const position = await this.takePosition();
            file.add({ start: { ...position, note: note ?? getLogId(position), path: notePath }, chain });
        }
        await this.write(this.getNextClosedFilename(), file);
    }

    /**
     * Remove versions from the files of this device.
     *
     * @param getKeepFrom returns the time of the oldest version to keep of a
     *        chain, Infinity for none
     */
    async trim(getKeepFrom: (ref: ChainRef) => number): Promise<void> {
        this.checkComplete();
        const trimmed = new Map<string, HistoryFile>();
        for (const ref of this.getChains()) {
            const keepFrom = ref.own ? getKeepFrom(ref) : -Infinity;
            if (!ref.chain.getEditFilenames().some(filename => getEditEpoch(filename) < keepFrom)) {
                continue;
            }
            const file = trimmed.get(ref.filepath) ?? this.files.get(ref.filepath)!.file!.copy();
            trimmed.set(ref.filepath, file);
            const chain = ref.chain.copy();
            chain.removeOlderThan(keepFrom);
            if (chain.getEditFilenames().length > 0) {
                file.add({ start: ref.start, chain });
            } else {
                file.chains.delete(getLogId(ref.start));
            }
        }
        let removed = false;
        for (const [filepath, file] of Array.from(trimmed)) {
            const filename = splitPath(filepath)[1];
            if ((file.chains.size > 0) || (filename == RECENT_FILENAME)) {
                await this.write(filename, file);
            } else {
                await this.remove(filepath);
                removed = true;
            }
        }
        const recent = this.getOwnFile(RECENT_FILENAME);
        if (removed && (recent != null)) {
            // It has the list of files
            await this.write(RECENT_FILENAME, recent.copy());
        } else if (removed) {
            // It has the last version there was, that others would wait for
            await this.writeEvents(this.getOwnFile(EVENTS_FILENAME)?.events ?? []);
        }
    }

    /**
     * @return a copy of the chain with the version added, or a new chain
     */
    private async extendChain(last: StoredChain | undefined, notePath: string, note: string | undefined, version: HistoryVersion, keepFrom: number): Promise<StoredChain> {
        if (last == undefined) {
            const position = await this.takePosition();
            const start: ChainStart = { ...position, note: note ?? getLogId(position), path: notePath };
            return { start, chain: await HistoryChain.fromVersions([version]) };
        }
        const chain = last.chain.copy();
        if (!(await chain.addVersion(version.text, version.time, { keepRepeated: true }))) {
            throw new Error("The version isn't newer than the others");
        }
        chain.removeOlderThan(keepFrom);
        return { start: last.start, chain };
    }

    /**
     * Put small closed files together into a larger one
     */
    private async combineClosed(): Promise<void> {
        const small: { filepath: string, file: HistoryFile, size: number }[] = [];
        for (const n of this.getClosedNumbers()) {
            const filepath = this.device!.folder + "/" + n + HISTORY_FILE_EXT;
            const { file, size } = this.files.get(filepath)!;
            if ((file != null) && (size <= COMBINE_SMALL_SIZE) && !this.undeletable.has(filepath)) {
                small.push({ filepath, file, size });
            }
        }
        if (small.length < COMBINE_COUNT) {
            return;
        }
        const combined = new HistoryFile();
        const done: string[] = [];
        let totalSize = 0;
        for (const { filepath, file, size } of small) {
            // The same chain can only be in two files after a crash. It may
            // not be the same in both, so leave the second one alone
            if ((totalSize + size <= COMBINE_LIMIT) && !Array.from(file.chains.keys()).some(id => combined.chains.has(id))) {
                file.chains.forEach(stored => combined.add(stored));
                done.push(filepath);
                totalSize += size;
            }
        }
        if (done.length < 2) {
            return;
        }
        const filename = Math.max(...this.getClosedNumbers()) + 1 + HISTORY_FILE_EXT;
        await this.write(filename, combined);
        // Make sure it's there before removing the others
        const saved = await HistoryFile.load(await this.vault.read(this.device!.folder + "/" + filename));
        if (saved.chains.size != combined.chains.size) {
            throw new Error("The combined history file wasn't saved right");
        }
        for (const filepath of done) {
            try {
                await this.remove(filepath);
            } catch (e) {
                // Something else may be using it. Having it twice does no harm,
                // but combining it every time would
                logWarn("Can't delete a history file that isn't needed anymore", filepath, e);
                this.undeletable.add(filepath);
            }
        }
    }

    private setFile(filepath: string, loaded: LoadedFile | null) {
        if ((loaded?.file?.events.length ?? 0) + (this.files.get(filepath)?.file?.events.length ?? 0) > 0) {
            this.events = null;
        }
        this.chains = null;
        if (loaded != null) {
            this.files.set(filepath, loaded);
        } else {
            this.files.delete(filepath);
        }
    }

    private isOwn(filepath: string, file: HistoryFile): boolean {
        return (this.device != null) && (file.info?.device == this.device.id) && (splitPath(filepath)[0] == this.device.folder);
    }

    private getOwnFile(filename: string): HistoryFile | null {
        return (this.device == null) ? null : (this.files.get(this.device.folder + "/" + filename)?.file ?? null);
    }

    private getOwnFilenames(): string[] {
        return Array.from(this.files.keys()).map(splitPath).filter(([folder]) => folder == this.device?.folder).map(([_, filename]) => filename);
    }

    private getNextClosedFilename(): string {
        const names = this.getOwnFilenames().concat(this.getOwnFile(RECENT_FILENAME)?.info?.others ?? []);
        return Math.max(0, ...names.map(name => getClosedNumber(name) ?? 0)) + 1 + HISTORY_FILE_EXT;
    }

    private getClosedNumbers(): number[] {
        return this.getOwnFilenames().map(getClosedNumber).filter((n): n is number => n != null).sort((a, b) => a - b);
    }

    /**
     * @return whether it may be a file of this device, when it can't be read
     */
    private maybeOwn(filepath: string): boolean {
        const id = this.record!.id;
        const [folder] = splitPath(filepath);
        return (id != null) && ((folder == this.device?.folder) || folder.endsWith("-" + id));
    }

    /**
     * @return what should be there of another device and isn't, or can't be
     *         read: the paths of files, or up to which number there should be
     *         events or versions
     */
    private getGaps(id: string, { events, versions, versionsSeq, last }: Arrived): string[] {
        // The last one saved knows which files there are. When several are
        // saved with the same number, the recent one goes last
        const recent = last.filter(({ filepath }) => splitPath(filepath)[1] == RECENT_FILENAME);
        const gaps: string[] = [];
        for (const { info, filepath } of (recent.length > 0) ? recent : last) {
            const paths = (info.others ?? []).map(filename => splitPath(filepath)[0] + "/" + filename);
            gaps.push(...paths.filter(path => this.files.get(path)?.file == null));
        }
        const lastEvent = Math.max(0, ...versions.map(({ info }) => info.lastEvent ?? 0));
        if ((events?.seq ?? 0) < lastEvent) {
            gaps.push(id + " events " + lastEvent);
        }
        const lastChain = events?.lastChain ?? 0;
        if (versionsSeq < lastChain) {
            gaps.push(id + " versions " + lastChain);
        }
        return gaps;
    }

    private updateGaps() {
        const now = this.now();
        const time = Math.max(0, Math.min(now - (this.gapsAt ?? now), MOVE_CHECK_TIME));
        this.gapsAt = now;
        const gaps: Record<string, number> = {};
        this.getArrived().forEach((arrived, id) => this.getGaps(id, arrived).forEach(gap => {
            gaps[gap] = Math.min((this.gaps[gap] ?? 0) + time, GAP_TIMEOUT);
        }));
        const isSame = (Object.keys(gaps).length == Object.keys(this.gaps).length) &&
            Object.keys(gaps).every(gap => gaps[gap] == this.gaps[gap]);
        if (!isSame) {
            this.gaps = gaps;
            this.storage.save(GAPS_KEY, gaps);
        }
    }

    /**
     * @return for each other device, the last number up to which everything
     *         has arrived. Its files can sync in any order, so check each has
     *         what the others say there was, unless it was waited for long
     *         enough
     */
    private getSeen(): Record<string, number> {
        const seen: Record<string, number> = {};
        this.getArrived().forEach((arrived, id) => {
            const seqs = [arrived.events?.seq ?? 0, arrived.versionsSeq];
            const gaps = this.getGaps(id, arrived).filter(gap => (this.gaps[gap] ?? 0) < GAP_TIMEOUT);
            const hasFiles = !gaps.some(gap => !gap.startsWith(id + " "));
            const seq = !hasFiles ? 0 : (gaps.length == 0) ? Math.max(...seqs) : Math.min(...seqs);
            if (seq > 0) {
                seen[id] = seq;
            }
        });
        return seen;
    }

    /**
     * @return what there is of each other device
     */
    private getArrived(): Map<string, Arrived> {
        const devices = new Map<string, Arrived>();
        this.files.forEach(({ file }, filepath) => {
            const info = file?.info;
            if ((info == null) || (info.device == this.device?.id)) {
                return;
            }
            const arrived = devices.get(info.device) ?? { events: null, versions: [], versionsSeq: 0, last: [] };
            devices.set(info.device, arrived);
            if (info.reserved == undefined) {
                arrived.versions.push({ info, filepath });
            } else if (info.seq >= (arrived.events?.seq ?? 0)) {
                arrived.events = info;
            }
        });
        devices.forEach(arrived => {
            arrived.versionsSeq = Math.max(0, ...arrived.versions.map(({ info }) => info.seq));
            arrived.last = arrived.versions.filter(({ info }) => info.seq == arrived.versionsSeq);
        });
        return devices;
    }

    private async takePosition(): Promise<LogPosition> {
        const device = this.device!;
        if (device.next > device.reserved) {
            await this.writeEvents(this.getOwnFile(EVENTS_FILENAME)?.events ?? []);
        }
        const seen = this.getSeen();
        return { device: device.id, seq: device.next++, seen };
    }

    /**
     * @param count how many numbers are about to be used
     */
    private async writeEvents(events: HistoryEvent[], count = 0): Promise<void> {
        const file = new HistoryFile();
        file.events = events;
        const reserved = this.device!.next - 1 + count + RESERVE_COUNT;
        await this.write(EVENTS_FILENAME, file, reserved);
        this.device!.reserved = reserved;
    }

    private getInfo(filename: string, reserved?: number): FileInfo {
        const { id, next } = this.device!;
        const info: FileInfo = { device: id, token: randomId() + randomId(), seq: next - 1 };
        if (filename == EVENTS_FILENAME) {
            info.reserved = reserved;
            info.lastChain = this.getChains().reduce((last, { own, start }) =>
                (own && (start.device == id)) ? Math.max(last, start.seq) : last, 0);
        } else {
            info.lastEvent = (this.getOwnFile(EVENTS_FILENAME)?.events ?? []).reduce((last, { seq }) => Math.max(last, seq), 0);
            info.others = this.getOwnFilenames().filter(other => (other != filename) && (other != EVENTS_FILENAME));
        }
        return info;
    }

    /**
     * Write a file in the folder of this device
     */
    private async write(filename: string, file: HistoryFile, reserved?: number): Promise<void> {
        const device = this.device!;
        const filepath = device.folder + "/" + filename;
        file.info = this.getInfo(filename, reserved);
        const data = await file.toData();
        // Reading it back checks it before overwriting a good file, and leaves
        // everything in memory compressed
        const loaded = await HistoryFile.load(data);
        const current = this.files.get(filepath)?.file?.info?.token ?? null;
        this.setTokens(filename, [current, file.info.token]);
        // The copy is to repair the file if this stops half way
        await this.saveDurable({ [filename]: data });
        await this.vault.write(filepath, data);
        this.setWritten(filepath, data, loaded);
        this.setTokens(filename, [file.info.token]);
        this.written.set(filename, loaded);
        if ((filename != RECENT_FILENAME) && (filename != EVENTS_FILENAME)) {
            // Rarely written, don't keep twice the size
            await this.saveDurable({ [filename]: null });
        }
    }

    private setWritten(filepath: string, data: ArrayBuffer, file: HistoryFile) {
        const stat = this.vault.getFile(filepath)?.stat;
        this.unchecked.add(filepath);
        this.setFile(filepath, { mtime: stat?.mtime ?? -1, size: stat?.size ?? data.byteLength, file });
    }

    /**
     * Save this together with what's known of this device
     */
    private async saveDurable(values: Record<string, ArrayBuffer | null>): Promise<void> {
        await this.storage.saveDurable({ ...values, [DEVICE_KEY]: this.record })
            .catch(e => logWarn("Can't keep a copy of", Object.keys(values), e));
    }

    /**
     * Remove the copies of the files, which can have what was removed from them.
     * One of a closed file is left if writing it failed. Throws if it can't
     */
    async clearCopies(): Promise<void> {
        await this.storage.saveDurable({ [DEVICE_KEY]: this.record }, true);
    }

    private saveRecord() {
        this.updateRecord({ id: this.device?.id ?? null, tokens: this.device?.tokens ?? {} });
    }

    private updateRecord(changes: Partial<DeviceRecord>) {
        this.record = { ...this.record!, ...changes, saves: this.record!.saves + 1 };
        this.storage.save(DEVICE_KEY, this.record);
    }

    private setTogether() {
        this.apartAt = null;
        if (this.record!.apartFor) {
            this.updateRecord({ apartFor: 0 });
        }
    }

    /**
     * Remove a file of this device
     */
    private async remove(filepath: string): Promise<void> {
        const filename = splitPath(filepath)[1];
        this.setTokens(filename, [...(this.device!.tokens[filename] ?? []), null]);
        await this.saveDurable({});
        await this.vault.remove(filepath);
        this.setFile(filepath, null);
        this.setTokens(filename, null);
        this.written.delete(filename);
    }

    private setTokens(filename: string, tokens: (string | null)[] | null) {
        const known = this.device ?? this.record!;
        if (tokens != null) {
            known.tokens[filename] = tokens;
        } else {
            delete known.tokens[filename];
        }
        if (this.device != null) {
            this.saveRecord();
        }
    }

    private createDevice(): Device {
        let id = randomId();
        while (Array.from(this.files.values()).some(({ file }) => file?.info?.device == id)) {
            id = randomId();
        }
        this.device = { id, folder: this.getRootFolder() + "/" + this.getDeviceName() + "-" + id, next: 1, reserved: 0, tokens: {} };
        this.written = new Map();
        return this.device;
    }

    private forgetDevice() {
        this.device = null;
        this.written = new Map();
        this.chains = null;
        this.saveRecord();
    }

    /**
     * Find the folder of this device, which can be moved and renamed, and check
     * that only this device writes there. If its files were deleted or
     * replaced, or another device took over the id (eg the app data was copied
     * to a new computer), go on as a new device: using the same numbers again
     * would mix up the notes. The old files are read like those of any other
     * device.
     *
     * If they're just not all together, wait for a while: when another device
     * moves the history folder they arrive one by one.
     */
    private async checkDevice(): Promise<void> {
        const { id, tokens } = this.record!;
        if (id == null) {
            return;
        }
        const folders = new Map<string, Map<string, HistoryFile | null>>();
        this.files.forEach(({ file }, filepath) => {
            if ((file?.info?.device == id) || ((file == null) && this.maybeOwn(filepath))) {
                folders.set(splitPath(filepath)[0], new Map());
            }
        });
        this.files.forEach(({ file }, filepath) => {
            const [folder, filename] = splitPath(filepath);
            folders.get(folder)?.set(filename, file);
        });
        if ((folders.size == 0) && Object.keys(tokens).every(filename => tokens[filename].includes(null))) {
            // Nothing was saved yet, or it failed
            this.setTogether();
            return;
        }
        const isUntouched = (own: Map<string, HistoryFile | null>) =>
            Array.from(own).every(([filename, file]) => (tokens[filename] ?? []).includes(file?.info?.token ?? ""));
        const isComplete = (own: Map<string, HistoryFile | null>) => own.has(EVENTS_FILENAME) && isUntouched(own) &&
            Object.keys(tokens).every(filename => own.has(filename) || tokens[filename].includes(null));
        const complete = Array.from(folders).filter(([_, own]) => isComplete(own));
        const found = complete.filter(([folder]) => folder.startsWith(this.getRootFolder() + "/"))[0] ?? complete[0];
        if (found != undefined) {
            const [folder, own] = found;
            this.setTogether();
            if (this.device == null) {
                const { reserved } = own.get(EVENTS_FILENAME)!.info!;
                this.device = { id, folder, tokens, next: reserved! + 1, reserved: reserved! };
            }
            this.device.folder = folder;
            this.written = new Map(Array.from(own) as [string, HistoryFile][]);
            this.chains = null;
            return;
        }
        if (Array.from(folders.values()).every(isUntouched)) {
            const now = this.now();
            const time = Math.max(0, Math.min(now - (this.apartAt ?? now), MOVE_CHECK_TIME));
            if (time > 0) {
                this.updateRecord({ apartFor: (this.record!.apartFor ?? 0) + time });
            }
            this.apartAt = now;
            if ((this.record!.apartFor ?? 0) < MOVE_TIMEOUT) {
                return;
            }
        }
        logWarn("The history files of this device were changed by another one, starting new ones");
        this.setTogether();
        const written = this.written;
        this.forgetDevice();
        if (folders.size > 0) {
            this.rescue = { id, written, newIds: new Map(), hasChains: false };
        }
    }

    /**
     * Save again, as a new device, what this one wrote and isn't on disk
     * because another device overwrote it
     */
    private async rescueWritten(rescue: NonNullable<DeviceFiles["rescue"]>): Promise<void> {
        const { id, written, newIds } = rescue;
        const onDisk = this.getChains().filter(ref => this.files.get(ref.filepath)!.file!.info?.device == id);
        const eventsOnDisk = this.getEvents().filter(event => event.device == id);
        // In the order they were logged, since a rename only applies to what
        // was started before it
        const lost: { seq: number, event?: HistoryEvent, stored?: StoredChain, isTaken?: boolean }[] = [];
        for (const event of written.get(EVENTS_FILENAME)?.events ?? []) {
            if (!eventsOnDisk.some(other => (other.seq == event.seq) && (other.time == event.time))) {
                lost.push({ seq: event.seq, event });
            }
        }
        const chains: StoredChain[] = [];
        written.forEach(file => !rescue.hasChains && file.chains.forEach(stored => chains.push(stored)));
        for (const stored of chains) {
            const { start, chain } = stored;
            const withId = onDisk.filter(ref => getLogId(ref.start) == getLogId(start));
            const same = withId.filter(ref => ref.start.path == start.path);
            const saved = new Set<number>();
            same.forEach(ref => ref.chain.getEditFilenames().forEach(filename => saved.add(getEditEpoch(filename))));
            if (chain.getEditFilenames().some(filename => !saved.has(getEditEpoch(filename)))) {
                // If the other device used its number for another note, it needs
                // a new id
                lost.push({ seq: start.seq, stored, isTaken: (withId.length > same.length) && (start.note == getLogId(start)) });
            }
        }
        // These are only about what was started before them, so they have to be
        // logged again for what's saved again
        const lostNotes = new Set(lost.filter(({ stored, isTaken }) => (stored != undefined) && !isTaken).map(({ stored }) => stored!.start.note));
        for (const event of this.getEvents()) {
            if ((event.type == "delete") && Object.keys(event.notes).some(note => lostNotes.has(note))) {
                lost.push({ seq: Infinity, event });
            }
        }
        if (lost.length == 0) {
            this.rescue = null;
            return;
        }
        if (this.device == null) {
            this.createDevice();
        }
        const file = (this.getOwnFile(RECENT_FILENAME) ?? new HistoryFile()).copy();
        const numChains = file.chains.size;
        const events: HistoryEvent[] = [];
        for (const { event, stored, isTaken } of lost.sort((a, b) => (a.seq == b.seq) ? 0 : a.seq - b.seq)) {
            const position = await this.takePosition();
            const getSeenThen = ({ device, seq, seen }: LogPosition) => ({ ...seen, [device]: seq - 1 });
            if (event != undefined) {
                const notes: Record<string, string> = {};
                Object.keys(event.notes).forEach(note => { notes[newIds.get(note) ?? note] = event.notes[note]; });
                events.push({ ...event, ...position, seen: getSeenThen(event), notes });
            } else if (stored != undefined) {
                const { start, chain } = stored;
                if (isTaken) {
                    newIds.set(start.note, getLogId(position));
                }
                file.add({ start: { ...position, seen: getSeenThen(start), note: newIds.get(start.note) ?? start.note, path: start.path }, chain });
            }
        }
        if (file.chains.size > numChains) {
            await this.write(RECENT_FILENAME, file);
        }
        rescue.hasChains = true;
        if (events.length > 0) {
            await this.writeEvents([...(this.getOwnFile(EVENTS_FILENAME)?.events ?? []), ...events]);
        }
        this.rescue = null;
    }
}
