// Devices with a fake vault, doing what the plugin does, to test together
import assert from "node:assert/strict";
import { loadModules } from "./load-modules.mjs";

export const modules = await loadModules("device-files", "device-history-store", "history-chain", "history-file", "history-store", "history-events",
    "history-lock", "note-file-import", "note-file-report");
const { DeviceFiles, DeviceHistoryStore, HistoryChain, HistoryFile, HistoryWriteError, findNoteFiles, takeBatch } = modules;

// The device ids are random, make failures repeat
let randomSeed = 3;
Math.random = () => (randomSeed = (randomSeed * 48271) % 2147483647) / 2147483647;

export const MINUTE = 60 * 1000;
export const DAY = 24 * 60 * MINUTE;
export const NO_LIMITS = { maxEdits: Infinity, maxEditAgeMs: Infinity, maxSizeBytes: Infinity };
export const text = name => `This is the note called ${name}\n`;

export class FakeVault {
    files = new Map();
    folders = new Set();
    failWrites = false;
    bytesWritten = 0;
    constructor(clock) { this.clock = clock; }
    getFiles() { return Array.from(this.files.values()); }
    getFile(path) { return this.files.get(path) ?? null; }
    folderExists(path) { return this.folders.has(path) || Array.from(this.files.keys()).some(p => p.startsWith(path + "/")); }
    async readText(path) { return new TextDecoder().decode(await this.read(path)); }
    async read(path) {
        if (!this.files.has(path)) { throw new Error("No file " + path); }
        return this.files.get(path).data.slice(0);
    }
    async write(path, data) {
        if (this.failWrites) { throw new HistoryWriteError(new Error("disk full")); }
        this.bytesWritten += data.byteLength;
        this.put(path, data);
    }
    put(path, data, mtime = this.clock.now) {
        const bytes = (typeof data == "string") ? new TextEncoder().encode(data).buffer : data;
        this.files.set(path, { path, stat: { ctime: 0, mtime, size: bytes.byteLength }, data: bytes });
    }
    async remove(path) { assert.ok(this.files.delete(path)); }
    trashed = [];
    async trash(path) { this.trashed.push(path); await this.remove(path); }
}

// A device with its vault, doing what the plugin does on each vault event
export class Device {
    unreadable = [];
    stored = {};
    durable = {};
    noteFiles = [];
    constructor(name, clock) {
        this.name = name;
        this.clock = clock;
        this.vault = new FakeVault(clock);
        this.restart();
    }
    restart() {
        const storage = { saveDurable: async (values, onlyThese) => { if (onlyThese) { this.durable = {}; } Object.assign(this.durable, structuredClone(values)); }, loadDurable: async key => structuredClone(this.durable[key] ?? null), load: key => JSON.parse(this.stored[key] ?? "null"), save: (key, value) => { this.stored[key] = JSON.stringify(value); } };
        const onUnreadable = path => this.unreadable.push(path);
        this.files = new DeviceFiles(this.vault, storage, () => "History", () => this.name, onUnreadable, () => this.clock.now);
        this.store = new DeviceHistoryStore(Promise.resolve(), this.files, this.vault, this.noteFiles, storage,
            path => path.endsWith(".md"), onUnreadable, () => this.clock.now);
    }
    async save(path, data, limits = NO_LIMITS) {
        this.clock.now += 1000;
        const isNew = !this.vault.files.has(path);
        this.vault.put(path, data);
        if (isNew) {
            // These are separate tasks in the plugin, so one can fail without the other
            await this.created(path).catch(e => { if (!(e instanceof HistoryWriteError)) { throw e; } });
        }
        return await this.store.addVersion(path, data, this.clock.now, limits);
    }
    async created(path) {
        this.store.fileCreated(path);
        await this.store.noteCreated(path);
    }
    async rename(from, to) {
        this.clock.now += 1000;
        const moved = Array.from(this.vault.files.values()).filter(({ path }) => (path == from) || path.startsWith(from + "/"));
        for (const { path, data, stat } of moved) {
            this.vault.files.delete(path);
            this.vault.put(to + path.slice(from.length), data, stat.mtime);
        }
        for (const { path } of moved.filter(({ path }) => path.endsWith(".md"))) {
            await this.store.renameNote(path, to + path.slice(from.length));
        }
    }
    async remove(path) {
        this.clock.now += 1000;
        const { stat } = this.vault.files.get(path);
        this.vault.files.delete(path);
        await this.store.deleteNote(path, { ...stat, time: this.clock.now, isInApp: true });
    }
    async wait(time) {
        // The plugin checks every minute
        for (let left = time; left > 0; left -= Math.max(MINUTE, time / 20)) {
            this.clock.now += Math.min(left, Math.max(MINUTE, time / 20));
            await this.store.check();
        }
    }
    async texts(path) {
        const chain = await this.store.open(path);
        return (chain == null) ? null : (await chain.getVersions()).map(({ text }) => text);
    }
    historyPaths() { return Array.from(this.vault.files.keys()).filter(path => path.endsWith(".edth")); }
    async holds(data) {
        for (const path of this.historyPaths()) {
            for (const { chain } of (await HistoryFile.load(await this.vault.read(path))).chains.values()) {
                if ((await chain.getVersions()).some(version => version.text == data)) { return true; }
            }
        }
        return false;
    }
}

export function setup(...names) {
    const clock = { now: 1767225600000 };
    return names.map(name => new Device(name, clock));
}

// Bring the files of one device to another like a sync: notes come as created,
// changed or deleted files, never as renames
export async function sync(from, to, { history = true, notes = true } = {}) {
    const own = path => path.startsWith("History/" + to.name);
    const wanted = path => path.endsWith(".edth") ? (history && !own(path)) : notes;
    for (const path of Array.from(to.vault.files.keys())) {
        if (wanted(path) && !from.vault.files.has(path) && to.vault.files.has(path)) {
            const { stat } = to.vault.files.get(path);
            to.vault.files.delete(path);
            if (path.endsWith(".md")) { await to.store.deleteNote(path, { ...stat, time: to.clock.now, isInApp: false }); }
        }
    }
    for (const [path, { data, stat }] of Array.from(from.vault.files)) {
        if (wanted(path)) {
            const isNew = !to.vault.files.has(path);
            to.vault.put(path, data, stat.mtime);
            if (isNew && path.endsWith(".md")) { await to.created(path); }
        }
    }
}

// Text that doesn't compress much
export function noise(seed, size) {
    let s = seed * 7919 + 1, result = "";
    while (result.length < size) { result += (s = (s * 48271) % 2147483647).toString(36) + "\n"; }
    return result;
}

// As the plugin does, returns what's told of each file by its path
export async function processNoteFiles(device, action, { limits = NO_LIMITS, size = Infinity } = {}) {
    const results = new Map();
    while (true) {
        const files = findNoteFiles(device.vault.getFiles(), "History", path => device.vault.files.has(path));
        const batch = takeBatch(files.filter(({ path }) => !results.has(path)), size, Infinity);
        if (batch.length == 0) { return Object.fromEntries(results); }
        for (const result of await device.store.processNoteFiles(batch, action, limits, results.size == 0, () => {})) { results.set(result.path, result); }
    }
}
export const states = async (...args) => Object.fromEntries(Object.entries(await processNoteFiles(...args)).map(([path, { state }]) => [path, state]));

// The history file of an earlier version, with a version per minute
export async function putNoteFile(device, path, texts, start = device.clock.now - DAY) {
    const chain = await HistoryChain.fromVersions(texts.map((text, i) => ({ time: start + i * MINUTE, text })));
    device.vault.put(path, await chain.toData());
    return chain;
}
