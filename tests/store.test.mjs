// Run with: pnpm test
import test from "node:test";
import assert from "node:assert/strict";
import { loadModules } from "./load-modules.mjs";

const { DeviceFiles, DeviceHistoryStore, HistoryChain, HistoryFile, HistoryWriteError, isMovePending, locateChain, sortEvents, JSZip,
    findNoteFiles, takeBatch, describeNoteFiles } =
    await loadModules("device-files", "device-history-store", "history-chain", "history-file", "history-store", "history-events",
        "note-file-import", "note-file-report");

// The device ids are random, make failures repeat
let randomSeed = 3;
Math.random = () => (randomSeed = (randomSeed * 48271) % 2147483647) / 2147483647;

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const NO_LIMITS = { maxEdits: Infinity, maxEditAgeMs: Infinity, maxSizeBytes: Infinity };
const text = name => `This is the note called ${name}\n`;

class FakeVault {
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
class Device {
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
        const storage = { saveDurable: async values => { Object.assign(this.durable, structuredClone(values)); }, loadDurable: async key => structuredClone(this.durable[key] ?? null), load: key => JSON.parse(this.stored[key] ?? "null"), save: (key, value) => { this.stored[key] = JSON.stringify(value); } };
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

function setup(...names) {
    const clock = { now: 1767225600000 };
    return names.map(name => new Device(name, clock));
}

// Bring the files of one device to another like a sync: notes come as created,
// changed or deleted files, never as renames
async function sync(from, to, { history = true, notes = true } = {}) {
    const own = path => path.startsWith("History/" + to.name);
    const wanted = path => path.endsWith(".edth") ? (history && !own(path)) : notes;
    for (const path of Array.from(to.vault.files.keys())) {
        if (wanted(path) && !from.vault.files.has(path)) {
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

test("saves show up in the history, also after a restart", async () => {
    const [mac] = setup("Mac");
    assert.equal(await mac.store.open("a.md"), null);
    assert.equal(await mac.store.getLastSaveTime("a.md"), null);
    assert.equal(await mac.save("a.md", "one"), 1);
    assert.equal(await mac.save("a.md", "two"), 2);
    assert.equal(await mac.save("a.md", "two"), null);
    assert.equal(await mac.save("b.md", "other"), 1);
    const time = await mac.store.getLastSaveTime("a.md");
    for (let i = 0; i < 2; i++) {
        assert.deepEqual(await mac.texts("a.md"), ["one", "two"]);
        assert.deepEqual(await mac.texts("b.md"), ["other"]);
        assert.equal(await mac.store.countVersions("a.md"), 2);
        assert.equal(await mac.store.getLastSaveTime("a.md"), time);
        mac.restart();
    }
    assert.equal(await mac.save("a.md", "three"), 3);
    assert.equal(mac.historyPaths().length, 2);
    assert.deepEqual(mac.unreadable, []);
});

test("an open history isn't changed by later saves", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", "one");
    const chain = await mac.store.open("a.md");
    await mac.save("a.md", "two");
    assert.deepEqual((await chain.getVersions()).map(({ text }) => text), ["one"]);
});

test("saves in the same second, or with an older time, are all kept", async () => {
    const [mac] = setup("Mac");
    mac.vault.put("a.md", "");
    for (const [data, mtime] of [["one", mac.clock.now], ["two", mac.clock.now + 10], ["three", mac.clock.now - DAY]]) {
        assert.ok(await mac.store.addVersion("a.md", data, mtime, NO_LIMITS));
    }
    assert.deepEqual(await mac.texts("a.md"), ["one", "two", "three"]);
});

test("the history follows renamed notes and folders", async () => {
    const [mac] = setup("Mac");
    for (const name of ["f/a", "f/b", "f/g/c", "d"]) { await mac.save(name + ".md", text(name)); }
    await mac.rename("d.md", "e.md");
    await mac.rename("f", "h/i");
    assert.deepEqual(await mac.texts("e.md"), [text("d")]);
    assert.deepEqual(await mac.texts("h/i/a.md"), [text("f/a")]);
    assert.deepEqual(await mac.texts("h/i/g/c.md"), [text("f/g/c")]);
    assert.equal(await mac.texts("f/a.md"), null);
    // The folder rename is logged once
    assert.equal(mac.files.getEvents().length, 2);
    await mac.save("h/i/a.md", "changed");
    mac.restart();
    assert.deepEqual(await mac.texts("h/i/a.md"), [text("f/a"), "changed"]);
});

test("each device adds to the history of the others", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await mac.save("a.md", text("a"));
    await sync(mac, phone);
    await phone.save("a.md", text("a") + "phone");
    await sync(phone, mac);
    await mac.save("a.md", text("a") + "mac");
    await sync(mac, phone);
    const expected = [text("a"), text("a") + "phone", text("a") + "mac"];
    for (const device of [mac, phone]) {
        assert.deepEqual(await device.texts("a.md"), expected);
        assert.equal(await device.store.countVersions("a.md"), 3);
    }
    // Renamed on one, the other follows
    await mac.rename("a.md", "b.md");
    await sync(mac, phone);
    await phone.wait(20 * MINUTE);
    assert.deepEqual(await phone.texts("b.md"), expected);
    await phone.save("b.md", "last");
    await sync(phone, mac);
    assert.deepEqual(await mac.texts("b.md"), expected.concat("last"));
    assert.ok(mac.files.getEvents().every(({ type }) => type == "rename"));
});

test("a rename that arrives before its log keeps the history", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await mac.save("a.md", text("a"));
    await sync(mac, phone);
    await phone.save("a.md", text("a") + "phone");
    await sync(phone, mac);
    await mac.rename("a.md", "b.md");
    await sync(mac, phone, { history: false });
    // Found by its text
    assert.deepEqual(await phone.texts("b.md"), [text("a"), text("a") + "phone"]);
    await phone.save("b.md", "changed");
    await sync(mac, phone, { notes: false });
    await sync(phone, mac);
    for (const device of [mac, phone]) {
        await device.wait(20 * MINUTE);
        assert.deepEqual(await device.texts("b.md"), [text("a"), text("a") + "phone", "changed"]);
    }
});

test("a note edited and renamed on a device without history is found again", async () => {
    for (const createdFirst of [true, false]) {
        const [mac] = setup("Mac");
        await mac.save("a.md", text("a"));
        // Not saved to the history, as when it's downloaded by a sync
        mac.vault.put("a.md", text("a") + "edited elsewhere");
        const { data, stat } = mac.vault.files.get("a.md");
        if (createdFirst) { mac.vault.put("b.md", data, stat.mtime); await mac.created("b.md"); }
        mac.vault.files.delete("a.md");
        await mac.store.deleteNote("a.md", { ...stat, time: mac.clock.now, isInApp: false });
        if (!createdFirst) { mac.vault.put("b.md", data, stat.mtime); await mac.created("b.md"); }
        await mac.save("b.md", "changed");
        await mac.wait(20 * DAY);
        assert.deepEqual(await mac.texts("b.md"), [text("a"), "changed"]);
    }
});

test("the history of a deleted note is hidden at once and erased after a week", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    await mac.save("b.md", text("b"));
    await mac.remove("a.md");
    assert.equal(await mac.texts("a.md"), null);
    await mac.wait(20 * MINUTE);
    assert.deepEqual(mac.files.getEvents().map(({ type }) => type), ["delete"]);
    await mac.wait(6 * DAY);
    assert.ok(await mac.holds(text("a")));
    mac.restart();
    await mac.wait(2 * DAY);
    assert.ok(!await mac.holds(text("a")));
    assert.deepEqual(await mac.texts("b.md"), [text("b")]);
    assert.equal(mac.files.getEvents().length, 1);
});

test("a deleted note that comes back has its history", async () => {
    for (const delay of [MINUTE, DAY]) {
        const [mac] = setup("Mac");
        await mac.save("a.md", text("a"));
        await mac.save("a.md", text("a") + "more");
        await mac.remove("a.md");
        await mac.wait(delay);
        mac.vault.put("a.md", text("a") + "more");
        await mac.created("a.md");
        await mac.wait(10 * DAY);
        assert.deepEqual(await mac.texts("a.md"), [text("a"), text("a") + "more"]);
    }
});

test("a new note with the name of a deleted one starts its own history", async () => {
    for (const delay of [0, 20 * MINUTE]) {
        const [mac] = setup("Mac");
        await mac.save("a.md", text("a"));
        await mac.remove("a.md");
        await mac.wait(delay);
        await mac.save("a.md", "new");
        assert.deepEqual(await mac.texts("a.md"), ["new"]);
        await mac.wait(DAY);
        await mac.rename("a.md", "b.md");
        assert.deepEqual(await mac.texts("b.md"), ["new"]);
        await mac.wait(8 * DAY);
        assert.deepEqual(await mac.texts("b.md"), ["new"]);
    }
});

test("notes missing on a device that only reads the history aren't deleted", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await mac.save("private/a.md", text("a"));
    await mac.save("b.md", text("b"));
    // The phone doesn't sync that folder
    await sync(mac, phone, { notes: false });
    phone.vault.put("b.md", text("b"));
    phone.vault.folders.add("private");
    await phone.save("c.md", "c");
    await phone.wait(10 * DAY);
    await sync(phone, mac, { notes: false });
    await mac.wait(10 * DAY);
    assert.deepEqual(await mac.texts("private/a.md"), [text("a")]);
});

test("a folder that isn't mounted doesn't delete its history", async () => {
    const [mac] = setup("Mac");
    await mac.save("mount/a.md", text("a"));
    const file = mac.vault.files.get("mount/a.md");
    mac.vault.files.delete("mount/a.md");
    mac.restart();
    await mac.wait(20 * DAY);
    assert.ok(await mac.holds(text("a")));
    mac.vault.files.set("mount/a.md", file);
    assert.deepEqual(await mac.texts("mount/a.md"), [text("a")]);
});

test("the text of a locked note isn't erased, and it comes back when restored", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    const [{ start }] = mac.files.getChains();
    await mac.files.log(mac.files.getNextEvent({ type: "lock", path: "a.md", notes: { [start.note]: "a.md" }, captured: {} }));
    await mac.remove("a.md");
    assert.equal(await mac.texts("a.md"), null);
    await mac.wait(30 * DAY);
    assert.ok(await mac.holds(text("a")));
    await mac.files.log(mac.files.getNextEvent({ type: "restore", notes: { [start.note]: "a.md" } }));
    mac.vault.put("a.md", text("a"));
    await mac.created("a.md");
    assert.deepEqual(await mac.texts("a.md"), [text("a")]);
});

// Text that doesn't compress much
function noise(seed, size) {
    let s = seed * 7919 + 1, result = "";
    while (result.length < size) { result += (s = (s * 48271) % 2147483647).toString(36) + "\n"; }
    return result;
}

test("a save never writes much, and nothing is lost when files are closed and combined", async () => {
    const [mac] = setup("Mac");
    const expected = new Map();
    let most = 0;
    for (let i = 0; i < 400; i++) {
        const path = `n${i % 37}.md`;
        const data = (expected.get(path) ?? [""]).slice(-1)[0] + noise(i, 3000);
        const before = mac.vault.bytesWritten;
        await mac.save(path, data);
        most = Math.max(most, mac.vault.bytesWritten - before);
        expected.set(path, (expected.get(path) ?? []).concat(data));
    }
    assert.ok(mac.historyPaths().length < 25, mac.historyPaths().join());
    assert.ok(mac.vault.files.get(mac.historyPaths().find(p => p.endsWith("/recent.edth"))).stat.size <= 128 * 1024);
    assert.ok(most < 1.6 * 1024 * 1024, String(most));
    mac.restart();
    for (const [path, texts] of expected) { assert.deepEqual(await mac.texts(path), texts); }
    const { seen } = mac.files.getNextEvent({ type: "delete", notes: {} });
    assert.deepEqual(seen, {});
});

test("big notes have their own file", async () => {
    const [mac] = setup("Mac");
    const versions = Array.from({ length: 12 }, (_, i) => noise(1, 300000) + "edit " + i);
    for (const data of versions) { await mac.save("big.md", data); await mac.save("small.md", data.slice(-6)); }
    mac.restart();
    assert.deepEqual(await mac.texts("big.md"), versions);
    assert.equal(await mac.store.countVersions("small.md"), 12);
    assert.equal(mac.historyPaths().filter(path => path.includes("/note-")).length, 1);
});

test("limits remove the oldest versions, but never the newest", async () => {
    const [mac] = setup("Mac");
    for (let i = 0; i < 30; i++) { await mac.save("a.md", noise(1, 9000 + i * 3000), { ...NO_LIMITS, maxEdits: 5 }); }
    const count = await mac.store.countVersions("a.md");
    assert.ok(count >= 5 && count < 20, String(count));
    assert.equal((await mac.texts("a.md")).pop(), noise(1, 9000 + 29 * 3000));
    for (const limits of [{ maxSizeBytes: 1 }, { maxEditAgeMs: 1 }]) {
        await mac.save("b.md", "one" + JSON.stringify(limits), { ...NO_LIMITS, ...limits });
        mac.clock.now += DAY;
        assert.equal(await mac.save("b.md", "two" + JSON.stringify(limits), { ...NO_LIMITS, ...limits }), 1);
    }
});

test("a device whose data was copied to another one, or lost its files, takes a new id", async () => {
    const [mac, copy] = setup("Mac", "Mac");
    await mac.save("a.md", text("a"));
    await sync(mac, copy, { notes: true });
    for (const [path, file] of mac.vault.files) { copy.vault.files.set(path, { ...file }); }
    copy.stored = { ...mac.stored };
    copy.durable = { ...mac.durable };
    copy.restart();
    await mac.save("b.md", text("b"));
    await copy.save("c.md", text("c"));
    // The files of the other one win
    for (const path of mac.historyPaths()) { copy.vault.files.set(path, { ...mac.vault.files.get(path), stat: { ...mac.vault.files.get(path).stat, mtime: 5 } }); }
    copy.vault.put("b.md", text("b"));
    for (const [path, texts] of [["a.md", [text("a")]], ["b.md", [text("b")]], ["c.md", [text("c")]]]) {
        assert.deepEqual(await copy.texts(path), texts);
    }
    await copy.save("a.md", "changed");
    assert.equal(new Set(copy.historyPaths().map(path => path.split("/")[1])).size, 2);
    // The history folder is deleted
    for (const path of copy.historyPaths()) { copy.vault.files.delete(path); }
    // Opened for a short while each time, like a phone
    for (let i = 0; i < 6; i++) {
        await copy.wait(2 * MINUTE);
        copy.restart();
    }
    await copy.save("a.md", "again");
    copy.restart();
    assert.deepEqual(await copy.texts("a.md"), ["again"]);
});

test("a write that fails loses nothing, and is done with the next one", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", "one");
    mac.vault.failWrites = true;
    await assert.rejects(mac.save("a.md", "two"), HistoryWriteError);
    await assert.rejects(mac.save("new.md", "x"), HistoryWriteError);
    mac.vault.failWrites = false;
    assert.deepEqual(await mac.texts("a.md"), ["one"]);
    await mac.save("a.md", "three");
    mac.restart();
    assert.deepEqual(await mac.texts("a.md"), ["one", "two", "three"]);
    assert.equal(new Set(mac.historyPaths().map(path => path.split("/")[1])).size, 1);
});

test("a file left half written by a crash or a full disk is restored", async () => {
    for (const name of ["recent", "events"]) {
        for (const restarts of [true, false]) {
            const [mac] = setup("Mac");
            await mac.save("a.md", text("a"));
            await mac.save("b.md", text("b"));
            await mac.rename("b.md", "c.md");
            mac.vault.put("c.md", "not saved");
            const path = mac.historyPaths().find(p => p.endsWith(`/${name}.edth`));
            mac.vault.put(path, mac.vault.files.get(path).data.slice(0, 100), mac.clock.now + 5);
            if (restarts) { mac.restart(); }
            mac.vault.failWrites = true;
            await mac.store.open("a.md").catch(() => null);
            mac.vault.failWrites = false;
            assert.deepEqual(await mac.texts("a.md"), [text("a")]);
            assert.deepEqual(await mac.texts("c.md"), [text("b")]);
            await mac.save("a.md", "more");
            assert.equal(mac.historyPaths().length, 2);
            assert.deepEqual(mac.unreadable, []);
        }
    }
});

test("a crash while saving loses nothing even if the local storage wasn't saved yet", async () => {
    for (const name of ["recent", "events", null]) {
        const [mac] = setup("Mac");
        for (const note of ["a", "b"]) { await mac.save(note + ".md", text(note)); }
        const stored = { ...mac.stored };
        await mac.save("c.md", text("c"));
        await mac.rename("b.md", "d.md");
        mac.stored = stored;
        if (name != null) {
            const path = mac.historyPaths().find(p => p.endsWith(`/${name}.edth`));
            mac.vault.put(path, mac.vault.files.get(path).data.slice(0, 100), mac.clock.now + 5);
        }
        mac.restart();
        await mac.save("e.md", text("e"));
        for (const [path, note] of [["a", "a"], ["d", "b"], ["c", "c"], ["e", "e"]]) { assert.deepEqual(await mac.texts(path + ".md"), [text(note)]); }
        assert.equal(mac.historyPaths().length, 2);
    }
});

test("moving the history folder can arrive one file at a time", async () => {
    for (const { order, isSlow, restarts } of [0, 1, 2, 3].flatMap(order => [{ order }, { order, isSlow: true }, { order, restarts: true }])) {
        const [mac] = setup("Mac");
        await mac.save("a.md", text("a"));
        await mac.save("b.md", text("b"));
        await mac.remove("a.md");
        await mac.wait(20 * MINUTE);
        await mac.save("a.md", "another note");
        const files = mac.historyPaths().map(path => [path, mac.vault.files.get(path)]);
        if (order % 2) { files.reverse(); }
        if (order > 1) { for (const [path] of files) { mac.vault.files.delete(path); await mac.store.check(); } }
        if (restarts) { mac.restart(); }
        for (const [path, file] of files) {
            mac.vault.files.delete(path);
            await mac.wait(isSlow ? 8 * MINUTE : MINUTE);
            mac.vault.put(path.replace("History/", "Moved/"), file.data, file.stat.mtime);
            await mac.wait(MINUTE);
        }
        await mac.wait(20 * MINUTE);
        assert.deepEqual(await mac.texts("a.md"), ["another note"]);
        assert.deepEqual(await mac.texts("b.md"), [text("b")]);
        await mac.save("b.md", "more");
        assert.deepEqual(await mac.texts("b.md"), [text("b"), "more"]);
        if (!isSlow) { assert.equal(mac.historyPaths().length, 2); }
    }
});

test("changes made while the history folder is being moved are saved later", async () => {
    for (const isMoved of [true, false]) {
        const [mac] = setup("Mac");
        for (const note of ["a", "b", "c"]) { await mac.save(note + ".md", text(note)); }
        const recent = mac.historyPaths().find(path => path.endsWith("/recent.edth"));
        const file = mac.vault.files.get(recent);
        mac.vault.files.delete(recent);
        assert.equal(await mac.save("a.md", "changed"), null);
        await mac.rename("a.md", "d.md");
        await mac.save("d.md", "changed again");
        await mac.rename("b.md", "a.md");
        await mac.remove("c.md");
        await mac.save("c.md", "new");
        if (isMoved) { mac.vault.put(recent, file.data, file.stat.mtime); }
        await mac.wait(20 * MINUTE);
        // If the file never comes, what was in it is still in memory
        assert.deepEqual(await mac.texts("d.md"), [text("a"), "changed", "changed again"]);
        assert.deepEqual(await mac.texts("a.md"), [text("b")]);
        assert.deepEqual(await mac.texts("c.md"), ["new"]);
    }
});

test("history that another device overwrote is saved again once it can be", async () => {
    const b = await clash(d => d.save("s.md", text("s")), async (d, name) => { await d.save(name + ".md", text(name)); await d.rename(name + ".md", name + "2.md"); });
    b.vault.failWrites = true;
    await b.store.open("B2.md").catch(() => null);
    await b.store.open("B2.md").catch(() => null);
    b.vault.failWrites = false;
    await b.save("s.md", "more");
    assert.deepEqual(await b.texts("B2.md"), [text("B")]);
    assert.deepEqual(await b.texts("s.md"), [text("s"), "more"]);
});

test("a note stays with its history if a folder rename of another device doesn't reach it", async () => {
    for (const waits of [true, false]) {
        const [mac, phone] = setup("Mac", "iPhone");
        await mac.save("f/a.md", text("a"));
        await sync(mac, phone);
        await phone.save("f/new.md", text("new"));
        phone.vault.put("f/new.md", text("new") + "not saved");
        await mac.rename("f", "g");
        await sync(mac, phone, { notes: false });
        if (waits) { await phone.wait(20 * MINUTE); }
        await phone.save("f/new.md", text("new") + "later");
        await sync(phone, mac, { notes: false });
        for (const device of [mac, phone]) { assert.deepEqual(await device.texts("f/new.md"), [text("new"), text("new") + "later"]); }
    }
});

test("a deleted note put back with another time has its history", async () => {
    for (const delay of [0, DAY]) {
        const [mac] = setup("Mac");
        await mac.save("a.md", text("a"));
        mac.vault.put("a.md", text("a") + "not saved");
        await mac.remove("a.md");
        await mac.wait(delay);
        mac.clock.now += DAY;
        mac.vault.put("a.md", text("a") + "not saved");
        await mac.created("a.md");
        await mac.wait(20 * DAY);
        assert.deepEqual(await mac.texts("a.md"), [text("a")]);
    }
});

test("a new note with the name and size of a deleted one starts its own history", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", noise(1, 80));
    mac.vault.put("a.md", noise(1, 80) + "not saved");
    await mac.remove("a.md");
    await mac.wait(20 * MINUTE);
    const other = noise(2, 80) + "123456789";
    await mac.save("a.md", other);
    assert.deepEqual(await mac.texts("a.md"), [other]);
});

test("a deleted note isn't mixed up with another one that takes the name it had before", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await phone.save("a.md", text("a"));
    await phone.save("c.md", text("c"));
    await sync(phone, mac);
    await mac.rename("a.md", "b.md");
    await sync(mac, phone);
    await phone.remove("b.md");
    await sync(phone, mac);
    mac.vault.put("c.md", text("c") + "not saved");
    await mac.rename("c.md", "a.md");
    await sync(mac, phone);
    await phone.rename("a.md", "d.md");
    await sync(phone, mac, { history: false });
    await sync(phone, mac);
    await mac.wait(20 * MINUTE);
    await sync(mac, phone);
    for (const device of [mac, phone]) { assert.deepEqual(await device.texts("d.md"), [text("c")]); }
});

test("notes created with the same name on two devices keep their own history if one is renamed", async () => {
    for (const isEmpty of [true, false]) {
        const [mac, phone] = setup("Mac", "iPhone");
        await phone.save("Untitled.md", noise(1, 80));
        await phone.save("Untitled.md", noise(1, 80) + "more");
        if (isEmpty) { mac.vault.put("Untitled.md", ""); } else { await mac.save("Untitled.md", noise(2, 80)); }
        await mac.rename("Untitled.md", "Foo.md");
        const { data, stat } = mac.vault.files.get("Foo.md");
        phone.vault.put("Foo.md", data, stat.mtime);
        await sync(mac, phone, { notes: false });
        await phone.created("Foo.md");
        await sync(phone, mac);
        await phone.wait(20 * MINUTE);
        await sync(phone, mac);
        await mac.wait(DAY);
        for (const device of [mac, phone]) {
            assert.deepEqual(await device.texts("Untitled.md"), [noise(1, 80), noise(1, 80) + "more"]);
            assert.deepEqual(await device.texts("Foo.md"), isEmpty ? null : [noise(2, 80)]);
        }
    }
});

test("history is only erased if the note was deleted in the app", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await mac.save("a.md", text("a"));
    await mac.save("b.md", text("b"));
    await sync(mac, phone);
    // Moved or deleted while the app was closed
    mac.vault.put("moved.md", text("a") + "not saved");
    mac.vault.files.delete("a.md");
    mac.vault.files.delete("b.md");
    mac.restart();
    await mac.wait(20 * DAY);
    assert.equal(await mac.texts("a.md"), null);
    assert.ok(await mac.holds(text("a")) && await mac.holds(text("b")));
    // The other device can't tell either when it syncs
    await sync(mac, phone);
    await phone.wait(DAY);
    await sync(phone, mac, { notes: false });
    await mac.wait(9 * DAY);
    assert.ok(await mac.holds(text("b")));
    // Gone while the app is open, eg another git branch
    const [linux] = setup("Linux");
    for (const isReplaced of [false, true]) {
        const path = isReplaced ? "r.md" : "g.md";
        await linux.save(path, text(path));
        const gone = linux.vault.files.get(path);
        linux.vault.files.delete(path);
        await linux.store.deleteNote(path, { ...gone.stat, time: linux.clock.now, isInApp: false });
        if (isReplaced) {
            await linux.save(path, "another");
            await linux.wait(DAY);
            await linux.rename(path, "other.md");
        }
        await linux.wait(9 * DAY);
        assert.equal(await linux.texts(path), null);
        linux.vault.files.set(path, gone);
        await linux.created(path);
        assert.deepEqual(await linux.texts(path), [text(path)]);
    }
    // Empty folder of a drive that isn't mounted
    const [pc] = setup("PC");
    await pc.save("f/a.md", text("a"));
    const file = pc.vault.files.get("f/a.md");
    pc.vault.folders.add("f");
    pc.vault.files.delete("f/a.md");
    await pc.wait(20 * DAY);
    pc.vault.files.set("f/a.md", file);
    await pc.created("f/a.md");
    assert.deepEqual(await pc.texts("f/a.md"), [text("a")]);
});

test("a deleted note isn't taken for another file with the same size and time", async () => {
    const [mac] = setup("Mac");
    for (const note of ["1", "2", "3"]) { mac.vault.put(note + ".md", ""); }
    for (const note of ["1", "2"]) { await mac.save(note + ".md", noise(note, 80)); }
    // As after unzipping or cloning them
    mac.clock.now += DAY;
    for (const note of ["1", "2", "3"]) { mac.vault.put(note + ".md", noise(note, 90).slice(0, 90)); }
    await mac.remove("1.md");
    await mac.wait(DAY);
    assert.deepEqual(await mac.texts("2.md"), [noise("2", 80)]);
    assert.equal(await mac.texts("3.md"), null);
});

test("notes created and deleted together don't get mixed up", async () => {
    const [mac] = setup("Mac");
    const texts = [1, 2].map(n => noise(n, 80).slice(0, 80));
    for (const i of [0, 1]) { await mac.save((i + 1) + ".md", texts[i]); }
    const files = ["1.md", "2.md"].map(path => mac.vault.files.get(path));
    files.forEach(file => { file.stat.mtime = files[0].stat.mtime; });
    // The second one is gone from the disk before the vault knows
    const readText = mac.vault.readText;
    mac.vault.readText = async () => { throw new Error("No file"); };
    await mac.remove("1.md");
    mac.vault.readText = readText;
    assert.equal(mac.files.getEvents().length, 0);
    await mac.remove("2.md");
    for (const [i, path] of ["1.md", "2.md"].entries()) {
        mac.vault.files.set(path, files[i]);
        await mac.created(path);
        assert.deepEqual(await mac.texts(path), [texts[i]]);
    }
});

test("notes moved together outside the app are found, however late they're handled", async () => {
    for (const order of ["events", "deletes first", "creates first"]) {
        const [mac] = setup("Mac");
        const names = ["1.md", "2.md", "3.md"];
        for (const [i, name] of names.entries()) { await mac.save(name, noise(i, 80)); }
        // Same size as before, and not saved
        for (const [i, name] of names.entries()) { mac.vault.put(name, noise(i, 80).replace(/.$/m, "x")); }
        const files = names.map(name => mac.vault.files.get(name));
        for (const [i, name] of names.entries()) {
            mac.vault.files.delete(name);
            mac.vault.put("f/" + name, files[i].data, files[i].stat.mtime);
        }
        const deletes = names.map((name, i) => () => mac.store.deleteNote(name, { ...files[i].stat, time: mac.clock.now, isInApp: false }));
        const creates = names.map(name => () => mac.store.noteCreated("f/" + name));
        names.forEach(name => mac.store.fileCreated("f/" + name));
        const tasks = (order == "events") ? names.flatMap((_, i) => [deletes[i], creates[i]]) :
            (order == "creates first") ? [...creates, ...deletes] : [...deletes, ...creates];
        for (const task of tasks) { await task(); }
        await mac.wait(DAY);
        for (const [i, name] of names.entries()) { assert.deepEqual(await mac.texts("f/" + name), [noise(i, 80)]); }
    }
});

test("a note renamed on another device can be renamed back at once", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await mac.save("a.md", text("a"));
    await sync(mac, phone);
    phone.vault.put("a.md", text("a") + "not saved");
    await phone.rename("a.md", "b.md");
    await sync(phone, mac);
    await mac.rename("b.md", "a.md");
    assert.deepEqual(await mac.texts("a.md"), [text("a")]);
    await mac.save("a.md", "changed");
    await mac.wait(DAY);
    assert.deepEqual(await mac.texts("a.md"), [text("a"), "changed"]);
});

test("a copy of a note doesn't take its history on a device that doesn't have the note yet", async () => {
    for (const isExcluded of [false, true]) {
        const [mac, phone] = setup("Mac", "iPhone");
        await mac.save("f/a.md", text("a"));
        const file = mac.vault.files.get("f/a.md");
        mac.vault.put("copy.md", file.data, file.stat.mtime);
        await mac.created("copy.md");
        await sync(mac, phone, { notes: false });
        phone.vault.put("copy.md", file.data, file.stat.mtime);
        await phone.created("copy.md");
        await phone.wait(20 * MINUTE);
        if (!isExcluded) {
            phone.vault.put("f/a.md", file.data, file.stat.mtime);
            await phone.created("f/a.md");
        }
        await phone.wait(DAY);
        await sync(phone, mac, { notes: false });
        await mac.wait(DAY);
        assert.deepEqual(await mac.texts("f/a.md"), [text("a")]);
        assert.equal(await mac.texts("copy.md"), null);
    }
});

test("a version that can't be rebuilt doesn't hide the rest", async () => {
    const [mac] = setup("Mac");
    const chain = await HistoryChain.fromVersions([1, 2, 3].map(i => ({ time: mac.clock.now - DAY + i * 1000, text: noise(1, 500) + i })));
    const zip = await JSZip.loadAsync(await chain.toData());
    zip.remove(chain.getEditFilenames()[0]);
    const damaged = await HistoryChain.load(await zip.generateAsync({ type: "arraybuffer" }));
    mac.noteFiles.push({ open: async () => damaged, getLastSaveTime: async () => null, renameNote: async () => {}, deleteNote: async () => {} });
    await mac.save("a.md", "new");
    assert.deepEqual(await mac.texts("a.md"), ["new"]);
    assert.ok(mac.unreadable.includes("a.md"));
});

test("a damaged file is reported and left alone, the rest still works", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await mac.save("a.md", text("a"));
    await sync(mac, phone);
    const recent = phone.historyPaths().find(path => path.endsWith("/recent.edth"));
    phone.vault.put(recent, "damaged", 1);
    assert.equal(await phone.save("a.md", "phone"), 1);
    assert.deepEqual(phone.unreadable, [recent]);
    assert.equal(await phone.vault.readText(recent), "damaged");
});

test("history saved by earlier versions shows together with the new one", async () => {
    const [mac] = setup("Mac");
    const old = await HistoryChain.fromVersions([{ time: mac.clock.now - DAY, text: "old" }, { time: mac.clock.now - DAY / 2, text: "older" }]);
    const calls = [];
    mac.noteFiles.push({
        open: async path => (path == "a.md") ? old : null,
        getLastSaveTime: async path => (path == "a.md") ? 5 : null,
        renameNote: async (...args) => { calls.push(args); },
        deleteNote: async path => { calls.push(path); },
    }, { open: async () => { throw new Error("damaged"); }, getLastSaveTime: async () => null, renameNote: async () => {}, deleteNote: async () => {} });
    assert.equal(await mac.store.getLastSaveTime("a.md"), 5);
    assert.equal(await mac.save("a.md", "older"), null);
    assert.equal(await mac.save("a.md", "new"), 3);
    assert.deepEqual(await mac.texts("a.md"), ["old", "older", "new"]);
    await mac.rename("a.md", "b.md");
    await mac.remove("b.md");
    assert.deepEqual(calls, [["a.md", "b.md"], "b.md"]);
});

test("renaming a folder keeps the history of notes with edits not saved yet", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await phone.save("x.md", "x");
    await sync(phone, mac);
    for (const name of ["a", "b", "c"]) {
        await mac.save(`f/${name}.md`, text(name));
        mac.vault.put(`f/${name}.md`, text(name) + "not saved");
    }
    await mac.rename("f", "g");
    assert.deepEqual(mac.files.getEvents().map(({ type }) => type), ["rename"]);
    await mac.wait(9 * DAY);
    for (const name of ["a", "b", "c"]) { assert.deepEqual(await mac.texts(`g/${name}.md`), [text(name)]); }
});

test("a rename from another device keeps the history if the note has edits not saved yet", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await mac.save("a.md", text("a"));
    await sync(mac, phone);
    await phone.rename("a.md", "b.md");
    phone.vault.put("b.md", text("a") + "not saved");
    await sync(phone, mac);
    await mac.wait(9 * DAY);
    await sync(mac, phone);
    for (const device of [mac, phone]) { assert.deepEqual(await device.texts("b.md"), [text("a")]); }
});

test("renaming a new note leaves behind the history of a deleted one with that name", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    await mac.remove("a.md");
    mac.vault.put("a.md", "a new note");
    await mac.rename("a.md", "b.md");
    assert.equal(await mac.texts("b.md"), null);
    await mac.save("b.md", "a new note, edited");
    assert.deepEqual(await mac.texts("b.md"), ["a new note, edited"]);
});

test("a note renamed to a name that isn't tracked keeps its history", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    const { data, stat } = mac.vault.files.get("a.md");
    mac.vault.files.delete("a.md");
    mac.vault.put("a.bak", data, stat.mtime);
    await mac.store.renameNote("a.md", "a.bak");
    await mac.wait(9 * DAY);
    await mac.rename("a.bak", "b.md");
    await mac.store.renameNote("a.bak", "b.md");
    assert.deepEqual(await mac.texts("b.md"), [text("a")]);
});

test("a device doesn't claim to have seen what is in files that are missing", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    const big = noise(1, 300000);
    await mac.save("s.md", text("s"));
    await mac.save("big.md", big);
    await mac.save("t.md", text("t"));
    await sync(mac, phone);
    const missing = phone.historyPaths().find(path => path.includes("/note-"));
    phone.vault.files.delete(missing);
    await phone.rename("big.md", "large.md");
    await phone.save("large.md", big + "phone");
    await sync(phone, mac);
    await mac.wait(9 * DAY);
    assert.deepEqual(await mac.texts("large.md"), [big, big + "phone"]);
});

// Two computers with the same app data work at the same time, and then the
// files of the first one replace those of the second one
async function clash(prepare, work, after = async () => {}) {
    const [a, b] = setup("Mac", "Mac");
    await prepare(a);
    for (const [path, file] of a.vault.files) { b.vault.files.set(path, { ...file }); }
    b.stored = { ...a.stored };
    b.durable = { ...a.durable };
    b.restart();
    await b.store.check();
    await work(a, "A");
    b.clock.now += 5000;
    await work(b, "B");
    await after(b);
    for (const path of a.historyPaths()) { b.vault.files.set(path, { ...a.vault.files.get(path) }); }
    return b;
}

test("nothing is lost when two devices with the same id write the same files", async () => {
    const big = noise(1, 300000);
    let b = await clash(d => d.save("big.md", big), (d, name) => d.save("big.md", big + name));
    assert.deepEqual(await b.texts("big.md"), [big, big + "A", big + "B"]);
    b = await clash(d => d.save("s.md", text("s")), async (d, name) => {
        for (let i = 0; i < 12; i++) { await d.save(`${name}${i}.md`, name + noise(i, 60000)); }
    });
    for (let i = 0; i < 12; i++) { assert.deepEqual(await b.texts(`B${i}.md`), ["B" + noise(i, 60000)]); }
    assert.equal(new Set(b.historyPaths().map(path => path.split("/")[1])).size, 2);
});

test("renames are kept too when another device overwrote the files", async () => {
    const b = await clash(d => d.save("n.md", text("n")), (d, name) => d.save("n.md", text("n") + name), async b => {
        await b.rename("n.md", "m.md");
        await b.save("Y.md", text("Y"));
        await b.rename("Y.md", "Z.md");
        b.vault.put("m.md", "not saved m");
        b.vault.put("Z.md", "not saved Z");
    });
    await b.wait(9 * DAY);
    const m = await b.texts("m.md");
    assert.ok(m.includes(text("n")) && m.includes(text("n") + "B"), m.join());
    assert.deepEqual(await b.texts("Z.md"), [text("Y")]);
});

test("a file with the same text as a missing note doesn't take its history", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    for (const device of [mac, phone]) { device.vault.put("Templates/Daily.md", text("template")); }
    mac.clock.now += DAY;
    await mac.save("d1.md", text("template"));
    await sync(mac, phone, { notes: false });
    await phone.wait(DAY);
    await sync(phone, mac, { notes: false });
    await mac.wait(MINUTE);
    assert.deepEqual(await mac.texts("d1.md"), [text("template")]);
    assert.equal(await mac.texts("Templates/Daily.md"), null);
    await mac.remove("d1.md");
    await mac.wait(DAY);
    assert.equal(await mac.texts("Templates/Daily.md"), null);
    // From a backup, with another time
    mac.vault.put("d1.md", text("template"));
    await mac.created("d1.md");
    assert.deepEqual(await mac.texts("d1.md"), [text("template")]);
});

test("a note deleted on one device while it's edited on another one keeps its history", async () => {
    for (const delay of [0, 2 * MINUTE, DAY]) {
        const [mac, phone] = setup("Mac", "iPhone");
        await mac.save("a.md", text("a"));
        await sync(mac, phone);
        await phone.store.check();
        await mac.remove("a.md");
        await mac.wait(20 * MINUTE);
        if (delay != 0) { await phone.save("a.md", text("a") + "phone"); }
        await sync(mac, phone, { notes: false });
        await phone.wait(delay);
        await phone.save("a.md", text("a") + "later");
        await phone.rename("a.md", "b.md");
        await sync(phone, mac);
        for (const device of [mac, phone]) {
            await device.wait(9 * DAY);
            assert.deepEqual(await device.texts("b.md"), [text("a"), ...(delay ? [text("a") + "phone"] : []), text("a") + "later"]);
        }
    }
});

test("the whole history is kept if a note is edited offline before another device deletes it", async () => {
    for (const phoneFirst of [true, false]) {
        for (const offline of [5 * MINUTE, 60 * MINUTE]) {
            const [mac, phone] = setup("Mac", "iPhone");
            await mac.save("a.md", text("a"));
            await mac.save("a.md", text("a") + "mac");
            await sync(mac, phone);
            await phone.save("a.md", text("a") + "phone");
            await mac.remove("a.md");
            await mac.wait(offline);
            if (phoneFirst) {
                await sync(phone, mac);
                await sync(mac, phone);
            } else {
                await sync(mac, phone, { notes: false });
                await sync(phone, mac);
            }
            for (let i = 0; i < 2; i++) {
                await mac.wait(20 * MINUTE);
                await phone.wait(20 * MINUTE);
                await sync(phone, mac);
                await sync(mac, phone);
            }
            const versions = [text("a"), text("a") + "mac", text("a") + "phone"];
            for (const device of [mac, phone]) { assert.deepEqual(await device.texts("a.md"), versions); }
            await phone.rename("a.md", "b.md");
            await sync(phone, mac);
            for (const device of [mac, phone]) {
                await device.wait(9 * DAY);
                assert.deepEqual(await device.texts("b.md"), versions);
            }
        }
    }
});

test("a deleted note put back from an older copy has its history", async () => {
    for (const { delay, isNewer } of [{ delay: 0 }, { delay: DAY }, { delay: DAY, isNewer: true }]) {
        const [mac] = setup("Mac");
        await mac.save("a.md", text("a"));
        const old = mac.vault.files.get("a.md");
        await mac.save("a.md", noise(3, 200));
        await mac.save("a.md", noise(4, 200));
        await mac.remove("a.md");
        await mac.wait(delay);
        if (isNewer) {
            mac.vault.put("a.md", noise(3, 200));
        } else {
            mac.vault.files.set("a.md", old);
        }
        await mac.created("a.md");
        await mac.rename("a.md", "b.md");
        await mac.wait(9 * DAY);
        assert.deepEqual(await mac.texts("b.md"), [text("a"), noise(3, 200), noise(4, 200)]);
        // A new note that's the same as the deleted one was at first
        await mac.remove("b.md");
        await mac.wait(delay);
        await mac.save("b.md", text("a"));
        assert.deepEqual(await mac.texts("b.md"), [text("a")]);
    }
});

test("notes that swap names before it's noticed keep their own history", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    await mac.save("b.md", text("b"));
    mac.vault.put("a.md", "b, not saved");
    mac.vault.put("b.md", "a, not saved");
    for (const names of [["a.md", "tmp.md"], ["b.md", "a.md"], ["tmp.md", "b.md"]]) { await mac.store.renameNote(...names); }
    assert.deepEqual(await mac.texts("a.md"), [text("b")]);
    assert.deepEqual(await mac.texts("b.md"), [text("a")]);
});

test("a file that can't be read for a moment is read again later", async () => {
    const [mac, phone] = setup("Mac", "iPhone");
    await mac.save("a.md", text("a"));
    await sync(mac, phone);
    for (const device of [mac, phone]) {
        device.restart();
        const read = device.vault.read;
        device.vault.read = async path => {
            if (path.endsWith("/recent.edth")) { throw new Error("EBUSY"); }
            return await read.call(device.vault, path);
        };
        await device.store.open("a.md").catch(() => null);
        delete device.vault.read;
        assert.deepEqual(await device.texts("a.md"), [text("a")]);
        await device.save("a.md", text("a") + "more");
        assert.deepEqual(await device.texts("a.md"), [text("a"), text("a") + "more"]);
    }
    assert.equal(new Set(mac.historyPaths().map(path => path.split("/")[1])).size, 1);
});

// Random work on three devices that sync everything after each step, in any
// order. Every device has to show the whole history of every note
test("a history file that never arrives doesn't stop deletes for good", async () => {
    const [mac, iphone] = setup("Mac", "iPhone");
    await iphone.save("a.md", text("a"));
    await iphone.save("big.md", noise(1, 300000));
    await iphone.save("z.md", text("z"));
    await sync(iphone, mac);
    mac.vault.files.delete(mac.historyPaths().find(path => path.includes("/note-")));
    await mac.wait(MINUTE);
    await mac.remove("a.md");
    await mac.wait(5 * MINUTE);
    // How long it waited is kept
    mac.restart();
    await mac.wait(20 * MINUTE);
    await mac.save("a.md", "another note");
    await mac.wait(20 * MINUTE);
    await mac.rename("a.md", "c.md");
    assert.deepEqual(await mac.texts("c.md"), ["another note"]);
});

test("the text of a deleted note isn't erased while another file has its name", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    await mac.remove("a.md");
    await mac.wait(DAY);
    await mac.save("a.md", "another note");
    await mac.wait(20 * DAY);
    assert.ok(await mac.holds(text("a")));
    assert.deepEqual(await mac.texts("a.md"), ["another note"]);
    await mac.rename("a.md", "c.md");
    await mac.wait(DAY);
    assert.ok(!(await mac.holds(text("a"))));
    assert.deepEqual(await mac.texts("c.md"), ["another note"]);
});

test("if the first save fails the next one doesn't wait", async () => {
    const [mac] = setup("Mac");
    mac.vault.failWrites = true;
    await assert.rejects(mac.save("a.md", "one"));
    mac.vault.failWrites = false;
    mac.restart();
    await mac.save("a.md", "two");
    assert.ok(!mac.files.isIncomplete());
    assert.deepEqual(await mac.texts("a.md"), ["two"]);
});

test("a note this device never had isn't mixed with a later one that had its name", async () => {
    const [mac, iphone] = setup("Mac", "iPhone");
    await mac.save("Untitled.md", text("secret"));
    await mac.remove("Untitled.md");
    await mac.wait(20 * MINUTE);
    await mac.save("Untitled.md", text("shopping"));
    await sync(mac, iphone);
    await iphone.wait(MINUTE);
    // Changed too soon to be saved
    mac.clock.now += 5000;
    mac.vault.put("Untitled.md", text("shopping") + "milk");
    await sync(mac, iphone);
    await mac.rename("Untitled.md", "Shopping.md");
    await sync(mac, iphone, { notes: false });
    await sync(mac, iphone);
    await iphone.wait(20 * MINUTE);
    await sync(iphone, mac, { notes: false });
    for (const device of [mac, iphone]) {
        await device.wait(DAY);
        assert.deepEqual(await device.texts("Shopping.md"), [text("shopping")]);
    }
});

test("a note renamed to the name of a deleted one from the same template isn't taken as it", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("template"));
    await mac.save("b.md", text("template"));
    await mac.save("a.md", text("template") + "secret");
    await mac.remove("a.md");
    await mac.rename("b.md", "a.md");
    await mac.wait(20 * MINUTE);
    assert.deepEqual(await mac.texts("a.md"), [text("template")]);
});

test("a delete isn't forgotten while the history of the note is half synced", async () => {
    const [mac, iphone] = setup("Mac", "iPhone");
    await mac.save("a.md", text("a"));
    await sync(mac, iphone);
    await iphone.remove("a.md");
    const path = iphone.historyPaths().find(path => path.endsWith("recent.edth"));
    const file = iphone.vault.files.get(path);
    iphone.vault.put(path, file.data.slice(0, 100));
    await iphone.store.check();
    iphone.vault.files.set(path, file);
    await iphone.wait(MINUTE);
    await iphone.save("a.md", "another note");
    await iphone.wait(DAY);
    assert.deepEqual(await iphone.texts("a.md"), ["another note"]);
});

test("the user is told if a file of this device can't be read for a while", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    mac.restart();
    const read = mac.vault.read;
    mac.vault.read = async path => { if (path.endsWith("recent.edth")) { throw new Error("EPERM"); } return await read.call(mac.vault, path); };
    await assert.rejects(mac.store.check());
    assert.deepEqual(mac.unreadable, []);
    await assert.rejects(mac.store.check());
    await assert.rejects(mac.store.check());
    await assert.rejects(mac.store.check());
    assert.equal(mac.unreadable.length, 1);
    mac.vault.read = read;
    assert.deepEqual(await mac.texts("a.md"), [text("a")]);
});

test("a note renamed back to where it was seen going away keeps its history after a restart", async () => {
    const [mac, iphone] = setup("Mac", "iPhone");
    await mac.save("h/a.md", text("a"));
    await sync(mac, iphone);
    await iphone.wait(2 * MINUTE);
    await mac.rename("h/a.md", "f/a.md");
    mac.clock.now += 5000;
    mac.vault.put("f/a.md", text("a") + "not saved yet");
    await sync(mac, iphone, { history: false });
    await sync(mac, iphone);
    await iphone.rename("f/a.md", "h/a.md");
    iphone.restart();
    assert.deepEqual(await iphone.texts("h/a.md"), [text("a")]);
    await iphone.wait(DAY);
    assert.deepEqual(await iphone.texts("h/a.md"), [text("a")]);
});

test("a version that's in two files counts once for the limits", async () => {
    const [mac] = setup("Mac");
    const limits = { ...NO_LIMITS, maxEdits: 20 };
    for (let i = 0; i < 20; i++) { await mac.save("a.md", `version ${i}`, limits); }
    // Quit after closing a file and before removing what's in it from the recent one
    const write = mac.vault.write;
    let isClosed = false, isCrashed = false;
    mac.vault.write = async (path, data) => {
        if (isClosed && path.endsWith("recent.edth")) { isCrashed = true; throw new Error("crash"); }
        await write.call(mac.vault, path, data);
        isClosed = isClosed || /\/\d+\.edth$/.test(path);
    };
    for (let i = 0; !isCrashed; i++) { await mac.save(`x${i}.md`, noise(100 + i, 30000), limits).catch(() => {}); }
    mac.vault.write = write;
    mac.restart();
    assert.equal((await mac.texts("a.md")).length, 20);
    for (let i = 0; i < 9; i++) { await mac.save(`y${i}.md`, noise(300 + i, 30000), limits); }
    assert.equal((await mac.texts("a.md")).length, 20);
});

for (const filename of ["events.edth", "recent.edth"]) {
    test(`the ${filename} of another device never arriving isn't waited for forever`, async () => {
        const [mac, iphone] = setup("Mac", "iPhone");
        await iphone.save("a.md", text("a"));
        await iphone.save("x.md", text("x"));
        await iphone.rename("x.md", "y.md");
        await iphone.save("y.md", text("x") + "2");
        await sync(iphone, mac);
        mac.vault.files.delete(mac.historyPaths().find(path => path.endsWith(filename)));
        for (let i = 0; i < 20; i++) { await mac.wait(MINUTE); }
        await mac.save("x.md", "another note");
        assert.deepEqual(await mac.texts("x.md"), ["another note"]);
        await mac.save("a.md", text("a") + "mac");
        await mac.remove("a.md");
        for (let i = 0; i < 60; i++) { await mac.wait(MINUTE); }
        assert.equal(mac.files.getEvents().filter(({ type }) => type == "delete").length, 1);
        await mac.save("a.md", "a new note");
        await mac.wait(20 * MINUTE);
        await mac.rename("a.md", "c.md");
        assert.deepEqual(await mac.texts("c.md"), ["a new note"]);
    });
}

test("a delete that's only right about some of the chains is logged once", async () => {
    const [mac, iphone] = setup("Mac", "iPhone");
    await iphone.save("a.md", text("a"));
    await iphone.save("x.md", text("x"));
    await iphone.rename("x.md", "y.md");
    await iphone.save("y.md", text("x") + "2");
    await sync(iphone, mac);
    await mac.save("a.md", text("a") + "mac");
    // Files of the phone go missing again and again, never for long enough
    const path = mac.historyPaths().find(path => path.includes("iPhone") && path.endsWith("events.edth"));
    const file = mac.vault.files.get(path);
    await mac.remove("a.md");
    for (let i = 0; i < 60; i++) {
        if (i % 5 == 4) { mac.vault.files.set(path, file); await mac.store.open("y.md"); }
        mac.vault.files.delete(path);
        await mac.wait(MINUTE);
    }
    assert.ok(mac.files.getEvents().filter(({ type, device }) => (type == "delete") && (device == mac.files.device.id)).length <= 1);
});

test("other devices don't wait for the versions of a device that erased all of them", async () => {
    const [mac, iphone] = setup("Mac", "iPhone");
    await iphone.save("x.md", noise(1, 150000));
    await sync(iphone, mac);
    await iphone.rename("x.md", "y.md");
    await sync(iphone, mac);
    await iphone.remove("y.md");
    await iphone.wait(9 * DAY);
    assert.deepEqual(iphone.historyPaths().map(path => path.split("/").pop()), ["events.edth"]);
    await sync(iphone, mac);
    await mac.save("x.md", "another note");
    assert.deepEqual(await mac.texts("x.md"), ["another note"]);
});

for (const isDelete of [false, true]) {
    test(`a ${isDelete ? "delete" : "rename"} isn't lost if the history can't be read just then`, async () => {
        const [mac] = setup("Mac");
        await mac.save("a.md", text("a"));
        mac.restart();
        const read = mac.vault.read;
        mac.vault.read = async path => { if (path.endsWith("recent.edth")) { throw new Error("EBUSY"); } return await read.call(mac.vault, path); };
        await (isDelete ? mac.remove("a.md") : mac.rename("a.md", "b.md"));
        mac.vault.read = read;
        await mac.save("a.md", "another note");
        await mac.wait(20 * MINUTE);
        assert.deepEqual(await mac.texts("a.md"), ["another note"]);
        assert.deepEqual(await mac.texts("b.md"), isDelete ? null : [text("a")]);
    });
}

test("a change that waited isn't lost if it can't be written then", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    const path = mac.historyPaths().find(path => path.endsWith("recent.edth"));
    const file = mac.vault.files.get(path);
    mac.vault.files.delete(path);
    await mac.save("a.md", "two");
    mac.vault.files.set(path, file);
    mac.vault.failWrites = true;
    await assert.rejects(mac.store.check());
    mac.vault.failWrites = false;
    await mac.wait(MINUTE);
    assert.deepEqual(await mac.texts("a.md"), [text("a"), "two"]);
});

test("an outdated copy isn't used to repair a damaged file", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    const { saveDurable } = mac.files.storage;
    mac.files.storage.saveDurable = async () => { throw new Error("quota"); };
    await mac.save("a.md", "two");
    mac.files.storage.saveDurable = saveDurable;
    const path = mac.historyPaths().find(path => path.endsWith("recent.edth"));
    mac.vault.put(path, mac.vault.files.get(path).data.slice(0, 100), mac.clock.now + 5000);
    mac.restart();
    await mac.store.check();
    assert.deepEqual(mac.unreadable, [path]);
});

for (const isOnce of [true, false]) {
    test(`a history file that can't be deleted ${isOnce ? "once" : "ever"} doesn't stop saving`, async () => {
        const [mac] = setup("Mac");
        const remove = mac.vault.remove;
        let numFailed = 0;
        mac.vault.remove = async path => {
            if (path.endsWith("/1.edth") && !(isOnce && (numFailed > 0))) { numFailed++; throw new Error("EBUSY"); }
            await remove.call(mac.vault, path);
        };
        for (let i = 0; i < 70; i++) { await mac.save(`n${i}.md`, noise(i, 40000)); }
        assert.equal(numFailed, 1);
        for (let i = 0; i < 70; i++) { assert.deepEqual(await mac.texts(`n${i}.md`), [noise(i, 40000)]); }
        assert.ok(mac.historyPaths().length < 15);
    });
}

test("versions that wait to be saved count for the time between edits", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", "one");
    mac.vault.failWrites = true;
    await assert.rejects(mac.save("a.md", "two"));
    assert.equal(await mac.store.getLastSaveTime("a.md"), mac.clock.now);
    mac.vault.failWrites = false;
    await mac.wait(MINUTE);
    assert.deepEqual(await mac.texts("a.md"), ["one", "two"]);
    // It can also be asked while the history can't be read
    mac.restart();
    const read = mac.vault.read;
    mac.vault.read = async () => { throw new Error("EBUSY"); };
    assert.equal(await mac.store.getLastSaveTime("a.md"), null);
    await mac.save("a.md", "three");
    assert.equal(await mac.store.getLastSaveTime("a.md"), mac.clock.now);
    mac.vault.read = read;
    await mac.wait(MINUTE);
    assert.deepEqual(await mac.texts("a.md"), ["one", "two", "three"]);
});

for (const time of [MINUTE, DAY]) {
    test(`a new empty note isn't taken as one that was cleared and deleted ${time / MINUTE} minutes ago`, async () => {
        const [mac] = setup("Mac");
        await mac.save("Untitled.md", text("secret"));
        await mac.save("Untitled.md", "");
        await mac.remove("Untitled.md");
        await mac.wait(time);
        await mac.save("Untitled.md", "");
        assert.deepEqual(await mac.texts("Untitled.md"), [""]);
        await mac.save("Untitled.md", "another");
        await mac.wait(DAY);
        assert.deepEqual(await mac.texts("Untitled.md"), ["", "another"]);
    });
}

test("a short note taken out of the trash gets its history back", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", "one");
    await mac.save("a.md", "two");
    const { data, stat } = mac.vault.files.get("a.md");
    await mac.remove("a.md");
    await mac.wait(DAY);
    mac.vault.put("a.md", data, stat.mtime);
    await mac.created("a.md");
    assert.deepEqual(await mac.texts("a.md"), ["one", "two"]);
});

test("a delete isn't lost if reading fails after saving what was waiting", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("a"));
    await mac.save("b.md", text("b"));
    mac.vault.failWrites = true;
    await assert.rejects(mac.rename("b.md", "c.md"));
    mac.vault.failWrites = false;
    const { read, write } = mac.vault;
    let isBroken = false;
    mac.vault.write = async (path, data) => {
        await write.call(mac.vault, path, data);
        // As if the time was updated a bit later
        mac.vault.files.get(path).stat = { ...mac.vault.files.get(path).stat };
        const { stat } = mac.vault.files.get(path);
        setTimeout(() => { stat.mtime += 1; }, 0);
        isBroken = true;
    };
    mac.vault.read = async path => {
        if (isBroken) { isBroken = false; throw new Error("EBUSY"); }
        return await read.call(mac.vault, path);
    };
    const { refresh } = mac.files;
    mac.files.refresh = async () => { await new Promise(resolve => setTimeout(resolve, 2)); await refresh.call(mac.files); };
    await mac.remove("a.md").catch(() => {});
    Object.assign(mac.vault, { read, write });
    await mac.wait(20 * MINUTE);
    await mac.save("a.md", "another note");
    assert.deepEqual(await mac.texts("a.md"), ["another note"]);
    assert.deepEqual(await mac.texts("c.md"), [text("b")]);
});

test("a new note that had to wait isn't mixed with another one renamed to its name", async () => {
    const [mac] = setup("Mac");
    mac.vault.failWrites = true;
    await assert.rejects(mac.save("a.md", text("a")));
    await assert.rejects(mac.save("b.md", text("b")));
    await assert.rejects(mac.rename("b.md", "c.md"));
    await assert.rejects(mac.rename("a.md", "b.md"));
    mac.vault.failWrites = false;
    await mac.wait(20 * MINUTE);
    assert.deepEqual(await mac.texts("b.md"), [text("a")]);
    assert.deepEqual(await mac.texts("c.md"), [text("b")]);
});

test("a rename that had to wait isn't taken as one of its folder if that was deleted later", async () => {
    const [mac] = setup("Mac");
    await mac.save("f/a.md", text("a"));
    await mac.save("f/b.md", text("b"));
    await mac.save("g/b.md", text("other b"));
    mac.vault.failWrites = true;
    await assert.rejects(mac.rename("f/a.md", "g/a.md"));
    await mac.remove("f/b.md").catch(() => {});
    mac.vault.failWrites = false;
    await mac.wait(20 * MINUTE);
    assert.deepEqual(await mac.texts("g/a.md"), [text("a")]);
    assert.deepEqual(await mac.texts("g/b.md"), [text("other b")]);
});

// As the plugin does, returns what's told of each file by its path
async function processNoteFiles(device, action, { limits = NO_LIMITS, size = Infinity } = {}) {
    const results = new Map();
    while (true) {
        const files = findNoteFiles(device.vault.getFiles(), "History", path => device.vault.files.has(path));
        const batch = takeBatch(files.filter(({ path }) => !results.has(path)), size, Infinity);
        if (batch.length == 0) { return Object.fromEntries(results); }
        for (const result of await device.store.processNoteFiles(batch, action, limits, results.size == 0, () => {})) { results.set(result.path, result); }
    }
}
const states = async (...args) => Object.fromEntries(Object.entries(await processNoteFiles(...args)).map(([path, { state }]) => [path, state]));

// The history file of an earlier version, with a version per minute
async function putNoteFile(device, path, texts, start = device.clock.now - DAY) {
    const chain = await HistoryChain.fromVersions(texts.map((text, i) => ({ time: start + i * MINUTE, text })));
    device.vault.put(path, await chain.toData());
    return chain;
}

test("old files are only removed once all they have is imported", async () => {
    const [mac] = setup("Mac");
    const notes = { "a.md": "a.md.edtz", "f/b.md": "f/b.md.edtz", "f/c.md": "History/f/c.md.edtz" };
    for (const [path, file] of Object.entries(notes)) {
        await putNoteFile(mac, file, [text(path), "", text(path) + "2"]);
        mac.vault.put(path, text(path) + "2");
    }
    await putNoteFile(mac, "gone.md.edtz", ["x"]);
    mac.vault.put("bad.md", "bad");
    mac.vault.put("bad.md.edtz", "not a zip");
    // One of its versions can't be read
    mac.vault.put("half.md", "half");
    const zip = await JSZip.loadAsync(await (await HistoryChain.fromVersions([1, 2, 3].map(i => ({ time: mac.clock.now - DAY + i * 1000, text: noise(1, 500) + i })))).toData());
    zip.remove(Object.keys(zip.files).find(filename => filename.endsWith("$")));
    mac.vault.put("half.md.edtz", await zip.generateAsync({ type: "arraybuffer" }));
    mac.vault.put("empty.md", "empty");
    mac.vault.put("empty.md.edtz", await new JSZip().generateAsync({ type: "arraybuffer" }));
    const left = { "gone.md.edtz": "noNote", "empty.md.edtz": "unreadable", "bad.md.edtz": "unreadable", "half.md.edtz": "unreadable" };
    const all = state => ({ ...Object.fromEntries(Object.values(notes).map(file => [file, state])), ...left });
    for (const action of ["check", "remove"]) { assert.deepEqual(await states(mac, action), all("pending")); }
    assert.deepEqual(mac.historyPaths(), []);
    assert.deepEqual(await states(mac, "import", { size: 1 }), all("imported"));
    mac.restart();
    const written = mac.vault.bytesWritten;
    assert.deepEqual(await states(mac, "import"), all("imported"));
    assert.equal(mac.vault.bytesWritten, written);
    assert.deepEqual(mac.vault.trashed, []);
    assert.deepEqual(await states(mac, "remove"), all("removed"));
    assert.deepEqual(mac.vault.trashed.sort(), Object.values(notes).sort());
    assert.deepEqual(await states(mac, "check"), left);
    for (const path of Object.keys(notes)) { assert.deepEqual(await mac.texts(path), [text(path), "", text(path) + "2"]); }
    // From here it's like any other history
    await mac.save("a.md", "new");
    await mac.rename("a.md", "z.md");
    assert.deepEqual(await mac.texts("z.md"), [text("a.md"), "", text("a.md") + "2", "new"]);
    await mac.remove("z.md");
    await mac.wait(6 * DAY);
    assert.ok(await mac.holds(text("a.md")));
    await mac.wait(2 * DAY);
    assert.ok(!await mac.holds(text("a.md")));
});

test("only what's missing is imported, and an old file that changed isn't removed", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", "saved");
    const start = mac.clock.now - DAY;
    await putNoteFile(mac, "a.md.edtz", ["one", "two"], start);
    assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "imported" });
    // Synced from a device with an earlier version
    await putNoteFile(mac, "a.md.edtz", ["one", "two", "one"], start);
    assert.deepEqual(await states(mac, "remove"), { "a.md.edtz": "pending" });
    assert.deepEqual(mac.vault.trashed, []);
    assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "imported" });
    assert.deepEqual(await states(mac, "remove"), { "a.md.edtz": "removed" });
    assert.deepEqual(await mac.texts("a.md"), ["one", "two", "one", "saved"]);
    const chains = mac.files.getChains();
    assert.equal(chains.reduce((sum, { chain }) => sum + chain.getEditFilenames().length, 0), 4);
    assert.equal(new Set(chains.map(({ start }) => start.note)).size, 1);
});

test("old files aren't removed if what was imported is lost or damaged", async () => {
    for (const [isDamaged, restarts] of [[false, false], [false, true], [true, false], [true, true]]) {
        const [mac] = setup("Mac");
        await putNoteFile(mac, "a.md.edtz", [noise(1, 500), noise(2, 500)]);
        mac.vault.put("a.md", noise(2, 500));
        assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "imported" });
        const path = mac.historyPaths().find(path => path.endsWith("/1.edth"));
        if (isDamaged) {
            // With the same size and time
            const { data, stat } = mac.vault.files.get(path);
            const bytes = new Uint8Array(data.slice(0));
            bytes.fill(0, 100, 200);
            mac.vault.put(path, bytes.buffer, stat.mtime);
        } else {
            mac.vault.files.delete(path);
        }
        if (restarts) { mac.restart(); }
        const result = await states(mac, "remove").catch(e => e.message);
        if (isDamaged && !restarts) {
            // It was still in memory, and was saved again before removing
            assert.deepEqual(result, { "a.md.edtz": "removed" });
            mac.restart();
            assert.deepEqual(await mac.texts("a.md"), [noise(1, 500), noise(2, 500)]);
            continue;
        }
        // Either it isn't there, or it can't tell yet
        assert.ok((result["a.md.edtz"] == "pending") || /try again|Can't read/.test(result), JSON.stringify(result));
        assert.deepEqual(mac.vault.trashed, []);
    }
});

test("an old file that can't be removed doesn't stop the rest", async () => {
    const [mac] = setup("Mac");
    for (const name of ["a.md", "b.md", "c.md"]) {
        await putNoteFile(mac, name + ".edtz", [text(name)]);
        mac.vault.put(name, text(name));
    }
    await states(mac, "import");
    const { trash } = mac.vault;
    mac.vault.trash = async path => { if (path == "b.md.edtz") { throw new Error("EBUSY"); } await trash.call(mac.vault, path); };
    assert.deepEqual(await states(mac, "remove"), { "a.md.edtz": "removed", "b.md.edtz": "notRemoved", "c.md.edtz": "removed" });
    mac.vault.trash = trash;
    assert.deepEqual(await states(mac, "remove"), { "b.md.edtz": "removed" });
});

test("old versions over the limits aren't imported, and it's told", async () => {
    const [mac] = setup("Mac");
    await putNoteFile(mac, "a.md.edtz", ["1", "2", "3", "4", "5"]);
    mac.vault.put("a.md", "5");
    const limits = { ...NO_LIMITS, maxEdits: 3 };
    const expected = state => ({ "a.md.edtz": { path: "a.md.edtz", state, versions: 5, overLimits: 2 } });
    assert.deepEqual(await processNoteFiles(mac, "check", { limits }), expected("pending"));
    assert.deepEqual(await processNoteFiles(mac, "import", { limits }), expected("imported"));
    assert.ok(describeNoteFiles(Object.values(expected("imported")), null).some(message => message.startsWith("2 older edits are over the limits")));
    assert.deepEqual(await processNoteFiles(mac, "remove", { limits }), expected("removed"));
    assert.ok(describeNoteFiles(Object.values(expected("removed")), null).some(message => /^2 older edits were .* went away/.test(message)));
    assert.deepEqual(await mac.texts("a.md"), ["3", "4", "5"]);
    // Nothing to import at all
    const [result] = Object.values(expected("imported"));
    assert.match(describeNoteFiles([{ ...result, overLimits: 5 }], null).join(" "), /^1 file with nothing to import.* 5 older edits are/);
});

test("a write that fails while importing loses nothing", async () => {
    const [mac] = setup("Mac");
    await mac.save("b.md", "b");
    await putNoteFile(mac, "a.md.edtz", ["1", "2"]);
    mac.vault.put("a.md", "2");
    mac.vault.failWrites = true;
    await assert.rejects(states(mac, "import"), HistoryWriteError);
    mac.vault.failWrites = false;
    assert.deepEqual(await states(mac, "remove"), { "a.md.edtz": "pending" });
    assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "imported" });
    mac.restart();
    assert.deepEqual(await states(mac, "remove"), { "a.md.edtz": "removed" });
    assert.deepEqual(await mac.texts("a.md"), ["1", "2"]);
    assert.deepEqual(await mac.texts("b.md"), ["b"]);
});

test("history imported on two devices is shown once, and kept whatever happens to the note", async () => {
    for (const isEditedOnMac of [true, false]) {
        const [mac, phone] = setup("Mac", "iPhone");
        const devices = [mac, phone];
        const syncHistory = async () => { await sync(mac, phone, { notes: false }); await sync(phone, mac, { notes: false }); };
        await putNoteFile(mac, "a.md.edtz", [text("a"), text("a") + "2"]);
        mac.vault.put("a.md", text("a") + "2");
        await sync(mac, phone);
        for (const device of devices) { assert.deepEqual(await states(device, "import"), { "a.md.edtz": "imported" }); }
        // The note has a different id in each. One is edited before they sync
        const [editor, other] = isEditedOnMac ? devices : [phone, mac];
        await editor.save("a.md", text("a") + "3");
        const { data, stat } = editor.vault.files.get("a.md");
        other.vault.put("a.md", data, stat.mtime);
        await syncHistory();
        const versions = [text("a"), text("a") + "2", text("a") + "3"];
        for (const device of devices) {
            await device.wait(MINUTE);
            assert.deepEqual(await device.texts("a.md"), versions);
            assert.equal(await device.store.countVersions("a.md"), 3);
            assert.deepEqual(await states(device, "remove"), { "a.md.edtz": "removed" });
        }
        // Edited on one while the other one deletes it, and the edit wins
        await editor.save("a.md", text("a") + "4");
        await other.remove("a.md");
        await other.wait(20 * MINUTE);
        await sync(other, editor, { notes: false });
        for (let i = 0; i < 3; i++) {
            await sync(editor, other);
            await sync(other, editor, { notes: false });
            for (const device of devices) { await device.wait(20 * MINUTE); }
        }
        await editor.rename("a.md", "b.md");
        await sync(editor, other);
        for (let i = 0; i < 3; i++) {
            for (const device of devices) { await device.wait(10 * DAY); }
            await syncHistory();
        }
        for (const device of devices) { assert.deepEqual(await device.texts("b.md"), [...versions, text("a") + "4"]); }
    }
});

test("a note that can't be read doesn't stop the import of the rest", async () => {
    const [mac] = setup("Mac");
    for (const name of ["a.md", "b.md", "c.md"]) {
        await putNoteFile(mac, name + ".edtz", [text(name)]);
        mac.vault.put(name, text(name));
    }
    const { read } = mac.vault;
    mac.vault.read = async path => { if (path == "b.md") { throw new Error("EPERM"); } return await read.call(mac.vault, path); };
    assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "imported", "b.md.edtz": "noteUnreadable", "c.md.edtz": "imported" });
    assert.deepEqual(await states(mac, "remove"), { "a.md.edtz": "removed", "b.md.edtz": "pending", "c.md.edtz": "removed" });
    mac.vault.read = read;
    assert.deepEqual(await states(mac, "import"), { "b.md.edtz": "imported" });
});

test("old history isn't imported for the wrong note if the files of a device aren't all there", async () => {
    for (const [fault, filename] of ["unreadable", "damaged", "half synced", "missing"].flatMap(fault => [[fault, "events.edth"], [fault, "recent.edth"]])) {
        for (const checks of [0, 1, 5]) {
            const [mac, phone] = setup("Mac", "iPhone");
            await phone.save("a.md", text("first"));
            await phone.rename("a.md", "b.md");
            await phone.wait(20 * MINUTE);
            await phone.save("a.md", text("second"));
            await sync(phone, mac);
            await mac.wait(MINUTE);
            await putNoteFile(mac, "a.md.edtz", [text("old second")]);
            const path = mac.historyPaths().find(path => path.startsWith("History/iPhone") && path.endsWith("/" + filename));
            const { read } = mac.vault, { data, stat } = mac.vault.files.get(path);
            if (fault == "unreadable") {
                mac.vault.read = async p => { if (p == path) { throw new Error("EBUSY"); } return await read.call(mac.vault, p); };
            } else if (fault == "missing") {
                mac.vault.files.delete(path);
            } else {
                mac.vault.put(path, data.slice(0, 50), (fault == "damaged") ? stat.mtime : mac.clock.now + 1000);
            }
            // However many times it's tried, and the plugin checks in between
            for (const action of ["import", "remove", "import"]) {
                for (let i = 0; i < checks; i++) { await mac.store.check(); }
                await assert.rejects(states(mac, action), /Can't read|damaged|synced/);
            }
            if (checks == 5) {
                mac.restart();
                if (fault != "unreadable") { await assert.rejects(states(mac, "import"), /damaged|synced/); }
            }
            assert.deepEqual(mac.vault.trashed, []);
            mac.vault.read = read;
            mac.vault.put(path, data, mac.clock.now + 2000);
            assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "imported" });
            assert.deepEqual(await mac.texts("a.md"), [text("old second"), text("second")]);
            assert.deepEqual(await mac.texts("b.md"), [text("first")]);
        }
    }
});

test("old history isn't imported for the wrong note if a rename hasn't synced", async () => {
    for (const isFolder of [false, true]) {
        const [mac, phone] = setup("Mac", "iPhone");
        const [from, to] = isFolder ? ["f/a.md", "g/a.md"] : ["a.md", "m.md"];
        mac.vault.put(from, text("old 2"));
        await putNoteFile(mac, from + ".edtz", [text("old 1"), text("old 2")]);
        await sync(mac, phone);
        await phone.save(from, text("old 3"));
        await sync(phone, mac);
        await mac.wait(MINUTE);
        const { data, stat } = phone.vault.files.get(from + ".edtz");
        await (isFolder ? phone.rename("f", "g") : phone.rename(from, to));
        phone.vault.files.delete(from + ".edtz");
        phone.vault.put(to + ".edtz", data, stat.mtime);
        await phone.wait(MINUTE);
        await phone.save(from, text("new"));
        // The history arrives before the notes
        await sync(phone, mac, { notes: false });
        assert.deepEqual(await states(mac, "import"), { [from + ".edtz"]: "noteMoving" });
        await sync(phone, mac);
        mac.vault.files.delete(from + ".edtz");
        mac.vault.put(to + ".edtz", data, stat.mtime);
        await mac.wait(20 * MINUTE);
        assert.deepEqual(await states(mac, "import"), { [to + ".edtz"]: "imported" });
        await sync(mac, phone, { notes: false });
        for (const device of [mac, phone]) {
            assert.deepEqual(await device.texts(from), [text("new")]);
            assert.deepEqual(await device.texts(to), [text("old 1"), text("old 2"), text("old 3")]);
        }
    }
});

test("old history isn't imported for a new note if the other one was renamed or deleted", async () => {
    for (const isDeleted of [false, true]) {
        for (const isNamedLater of [false, true]) {
            const [mac, phone] = setup("Mac", "iPhone");
            await mac.save("a.md", noise(1, 300));
            await putNoteFile(mac, "a.md.edtz", [text("older"), noise(1, 300)]);
            await sync(mac, phone);
            await phone.wait(MINUTE);
            await (isDeleted ? phone.remove("a.md") : phone.rename("a.md", "b.md"));
            phone.vault.files.delete("a.md.edtz");
            await phone.wait(MINUTE);
            // As Obsidian creates notes
            if (isNamedLater) {
                await phone.save("Untitled.md", "");
                await phone.rename("Untitled.md", "a.md");
            }
            await phone.save("a.md", noise(2, 300));
            await sync(phone, mac, { notes: false });
            assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "noteMoving" });
            assert.ok(!(await mac.holds(text("older"))));
        }
    }
});

test("renames and deletes that haven't synced are told from older ones", () => {
    const at = (seq, time, body, device = "phone") => ({ device, seq, time, seen: {}, notes: {}, ...body });
    const rename = (seq, time, from, to, device) => at(seq, time, { type: "rename", from, to }, device);
    const check = (path, files, ...events) => isMovePending(path, sortEvents(events), "mac",
        path => (files[path] == undefined) ? null : { mtime: files[path], size: path.charCodeAt(0) });
    const remove = at(1, 20, { type: "delete", notes: { "phone-1": "a.md" } });
    assert.ok(check("a.md", { "a.md": 10 }, rename(1, 20, "a.md", "b.md")));
    assert.ok(check("a.md", { "a.md": 10 }, rename(1, 20, "a.md", "b.md"), rename(2, 30, "b.md", "c.md")));
    assert.ok(check("f/a.md", { "f/a.md": 10 }, rename(1, 20, "f", "g")));
    assert.ok(check("a.md", { "a.md": 10 }, remove));
    // c.md took the place of a.md there, and nothing was moved here yet
    const replaced = [rename(1, 20, "a.md", "b.md"), rename(2, 30, "c.md", "a.md")];
    for (const path of ["a.md", "c.md"]) { assert.ok(check(path, { "a.md": 10, "c.md": 10 }, ...replaced)); }
    // Now it was, and there may be a new c.md
    for (const path of ["a.md", "b.md", "c.md"]) { assert.ok(!check(path, { "a.md": 10, "b.md": 10, "c.md": 40 }, ...replaced)); }
    // The place of b.md was free because that one had been renamed too
    const shifted = [rename(1, 20, "b.md", "c.md"), rename(2, 30, "a.md", "b.md")];
    for (const path of ["a.md", "b.md"]) { assert.ok(check(path, { "a.md": 10, "b.md": 10 }, ...shifted)); }
    for (const path of ["b.md", "c.md"]) { assert.ok(!check(path, { "b.md": 10, "c.md": 10 }, ...shifted)); }
    // That one left later too
    assert.ok(check("a.md", { "a.md": 10, "b.md": 10 }, ...replaced, rename(3, 40, "a.md", "d.md")));
    assert.ok(!check("d.md", { "b.md": 10, "d.md": 10 }, ...replaced, rename(3, 40, "a.md", "d.md")));
    // Swapped, which can't be told
    assert.ok(check("a.md", { "a.md": 10, "b.md": 10 }, rename(1, 20, "a.md", "t.md"), rename(2, 21, "b.md", "a.md"), rename(3, 22, "t.md", "b.md")));
    // Done here, newer notes, renamed back, restored, another one moved there here, or another note
    assert.ok(!check("a.md", { "a.md": 10 }, rename(1, 20, "a.md", "b.md", "mac")));
    assert.ok(!check("a.md", { "a.md": 25 }, rename(1, 20, "a.md", "b.md")));
    assert.ok(!check("a.md", { "a.md": 25 }, remove));
    assert.ok(!check("a.md", { "a.md": 10 }, rename(1, 20, "a.md", "b.md"), rename(2, 30, "b.md", "a.md")));
    assert.ok(!check("a.md", { "a.md": 10 }, remove, at(2, 30, { type: "restore", notes: { "phone-1": "a.md" } })));
    assert.ok(!check("a.md", { "a.md": 10 }, remove, rename(1, 30, "c.md", "a.md", "mac")));
    assert.ok(!check("ab.md", { "ab.md": 10 }, rename(1, 20, "a.md", "b.md"), rename(2, 20, "a", "b")));
});

test("old history isn't imported while a renamed note has only synced in part", async () => {
    const start = async () => {
        const [mac, phone] = setup("Mac", "iPhone");
        await mac.save("a.md", noise(1, 300));
        await putNoteFile(mac, "a.md.edtz", [text("older a"), noise(1, 300)]);
        mac.vault.put("c.md", noise(2, 300));
        await putNoteFile(mac, "c.md.edtz", [text("older c"), noise(2, 300)]);
        await sync(mac, phone);
        await phone.wait(MINUTE);
        return [mac, phone];
    };
    const rename = async (phone, from, to) => {
        const { data, stat } = phone.vault.files.get(from + ".edtz");
        phone.vault.files.delete(from + ".edtz");
        await phone.rename(from, to);
        phone.vault.put(to + ".edtz", data, stat.mtime);
    };
    for (const isNewNote of [true, false]) {
        const [mac, phone] = await start();
        await rename(phone, "a.md", "m.md");
        await (isNewNote ? phone.save("a.md", noise(3, 300)) : rename(phone, "c.md", "a.md"));
        if (isNewNote) {
            // Everything is there, but the old file wasn't removed yet
            const { data, stat } = mac.vault.files.get("a.md.edtz");
            await sync(phone, mac);
            mac.vault.put("a.md.edtz", data, stat.mtime);
        } else {
            // The notes didn't change yet
            await sync(phone, mac, { notes: false });
            mac.vault.files.delete("c.md.edtz");
            for (const path of ["a.md.edtz", "m.md.edtz"]) {
                const { data, stat } = phone.vault.files.get(path);
                mac.vault.put(path, data, stat.mtime);
            }
        }
        assert.equal((await states(mac, "import"))["a.md.edtz"], "noteMoving");
        await sync(phone, mac);
        await mac.wait(20 * MINUTE);
        await states(mac, "import");
        assert.deepEqual(await mac.texts("m.md"), [text("older a"), noise(1, 300)]);
        assert.deepEqual(await mac.texts("a.md"), isNewNote ? [noise(3, 300)] : [text("older c"), noise(2, 300)]);
    }
});

test("old files of other notes aren't imported for a new one, and the device that changed it can import the rest", async () => {
    // b.md is deleted, and a.md takes its place
    const [mac, phone] = setup("Mac", "iPhone");
    for (const [i, path] of ["a.md", "b.md"].entries()) {
        await mac.save(path, noise(i + 1, 300));
        await putNoteFile(mac, path + ".edtz", [text("older " + path), noise(i + 1, 300)]);
    }
    await sync(mac, phone);
    await phone.wait(MINUTE);
    await phone.remove("b.md");
    phone.vault.files.delete("b.md.edtz");
    await phone.wait(20 * MINUTE);
    const { data, stat } = phone.vault.files.get("a.md.edtz");
    await phone.rename("a.md", "b.md");
    phone.vault.files.delete("a.md.edtz");
    phone.vault.put("b.md.edtz", data, stat.mtime);
    // Everything arrives but the old files
    const old = ["a.md.edtz", "b.md.edtz"].map(path => [path, mac.vault.files.get(path)]);
    await sync(phone, mac);
    for (const [path, { data, stat }] of old) { mac.vault.put(path, data, stat.mtime); }
    assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "noNote", "b.md.edtz": "noteMoving" });
    assert.ok(!(await mac.holds(text("older b.md"))));
    // Now they do. It looks the same here, but not to the other device
    await sync(phone, mac);
    const results = await processNoteFiles(mac, "import");
    assert.equal(results["b.md.edtz"].state, "noteMoving");
    assert.match(describeNoteFiles(Object.values(results), null).join(" "), /import on that device instead\): b\.md\.edtz\.$/);
    assert.deepEqual(await states(phone, "import"), { "b.md.edtz": "imported" });
    await sync(phone, mac);
    assert.deepEqual(await states(mac, "import"), { "b.md.edtz": "imported" });
    assert.deepEqual(await states(mac, "remove"), { "b.md.edtz": "removed" });
    assert.deepEqual(await mac.texts("b.md"), [text("older a.md"), noise(1, 300)]);
});

test("files that are read wrong while checking don't affect later saves", async () => {
    for (const filename of ["events.edth", "recent.edth"]) {
        const [mac, phone] = setup("Mac", "iPhone");
        await phone.save("a.md", text("first"));
        await phone.rename("a.md", "b.md");
        await phone.wait(20 * MINUTE);
        await phone.save("a.md", text("second"));
        await sync(phone, mac);
        await mac.wait(MINUTE);
        await putNoteFile(mac, "a.md.edtz", [text("old second")]);
        const { read } = mac.vault;
        mac.vault.read = async path => (await read.call(mac.vault, path)).slice(0, (path.startsWith("History/iPhone") && path.endsWith("/" + filename)) ? 50 : undefined);
        for (const action of ["check", "import"]) {
            await assert.rejects(states(mac, action), /Can't read/);
            await mac.store.check();
        }
        mac.vault.read = read;
        await mac.save("a.md", text("third"));
        assert.deepEqual(await mac.texts("a.md"), [text("second"), text("third")]);
        mac.restart();
        assert.deepEqual(await mac.texts("a.md"), [text("second"), text("third")]);
        assert.deepEqual(await mac.texts("b.md"), [text("first")]);
    }
});

test("nothing is imported or removed while the history of this device can't be repaired", async () => {
    const [mac] = setup("Mac");
    await mac.save("a.md", text("first"));
    await mac.rename("a.md", "b.md");
    await mac.wait(20 * MINUTE);
    await mac.save("a.md", text("second"));
    await putNoteFile(mac, "a.md.edtz", [text("old second")]);
    const path = mac.historyPaths().find(path => path.endsWith("/events.edth"));
    const { data, stat } = mac.vault.files.get(path);
    mac.vault.put(path, data.slice(0, 50), stat.mtime);
    mac.durable = {};
    mac.vault.failWrites = true;
    await assert.rejects(states(mac, "import"));
    mac.vault.failWrites = false;
    // It's repaired now, but it can't tell after a restart
    await assert.rejects(states(mac, "import"), /is damaged/);
    mac.vault.files.delete(path);
    await mac.wait(20 * MINUTE);
    assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "imported" });
    assert.deepEqual(await mac.texts("a.md"), [text("old second"), text("second")]);
    assert.deepEqual(await mac.texts("b.md"), [text("first")]);
});

test("old files aren't removed if what's repaired isn't saved well", async () => {
    for (const isOnce of [true, false]) {
        const [mac] = setup("Mac");
        await putNoteFile(mac, "a.md.edtz", [noise(1, 500), noise(2, 500)]);
        mac.vault.put("a.md", noise(2, 500));
        await states(mac, "import");
        const path = mac.historyPaths().find(path => path.endsWith("/1.edth"));
        const { data, stat } = mac.vault.files.get(path);
        mac.vault.put(path, data.slice(0, 50), stat.mtime);
        // The copies don't work either
        mac.durable = new Proxy({}, { set: () => true, get: () => undefined });
        const { write } = mac.vault;
        let n = 0;
        mac.vault.write = async (path, data) => await write.call(mac.vault, path, (path.endsWith("/recent.edth") && (!isOnce || (n++ == 0))) ? data.slice(0, 50) : data);
        const result = await states(mac, "remove").catch(e => e.message);
        mac.vault.write = write;
        mac.restart();
        if (mac.vault.trashed.length > 0) {
            assert.deepEqual(await mac.texts("a.md"), [noise(1, 500), noise(2, 500)]);
        } else {
            assert.ok((result["a.md.edtz"] == "pending") || /read back/.test(result), JSON.stringify(result));
        }
    }
});

test("what's imported is compared as it is on disk", async () => {
    const [mac] = setup("Mac");
    await putNoteFile(mac, "a.md.edtz", [noise(1, 500), noise(2, 500)]);
    mac.vault.put("a.md", noise(2, 500));
    const { read, write } = mac.vault;
    const reads = [];
    mac.vault.read = async path => { reads.push(path); return await read.call(mac.vault, path); };
    mac.vault.write = async (path, data) => await write.call(mac.vault, path, path.endsWith("/1.edth") ? data.slice(0, 50) : data);
    assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "imported" });
    assert.ok(reads.some(path => path.endsWith("/1.edth")));
    // It was found to be damaged, and saved again in another file
    mac.restart();
    assert.deepEqual(await mac.texts("a.md"), [noise(1, 500), noise(2, 500)]);
});

test("an old file with two versions in the same second doesn't stop the rest", async () => {
    const [mac] = setup("Mac");
    const start = mac.clock.now - DAY;
    for (const name of ["a.md", "b.md"]) { mac.vault.put(name, text(name)); }
    await putNoteFile(mac, "a.md.edtz", [noise(1, 300)], start - MINUTE);
    await states(mac, "import");
    const zip = await JSZip.loadAsync(await (await HistoryChain.fromVersions([start - MINUTE, start].map((time, i) => ({ time, text: noise(i + 1, 300) })))).toData());
    const names = Object.keys(zip.files), newest = names.find(name => name.endsWith("$")) ?? names[names.length - 1];
    const other = newest.endsWith("$") ? newest.slice(0, -1) : newest + "$";
    zip.file(other, await zip.file(newest).async("uint8array"));
    mac.vault.put("a.md.edtz", await zip.generateAsync({ type: "arraybuffer" }));
    await putNoteFile(mac, "b.md.edtz", [text("b.md")]);
    const result = await states(mac, "import");
    assert.equal(result["b.md.edtz"], "imported");
    assert.ok(["unreadable", "imported"].includes(result["a.md.edtz"]), JSON.stringify(result));
});

test("old files are matched with their notes only if it's certain", () => {
    const stat = { mtime: 1, size: 10 };
    const files = ["a.md.edtz", "History/a.md.edtz", "History/b.md.edtz", "c.md.edtz", "a.md"].map(path => ({ path, stat }));
    const find = (...notes) => findNoteFiles(files, "History", path => notes.includes(path));
    assert.deepEqual(find("a.md", "b.md").map(({ notePath }) => notePath), ["a.md", "a.md", "b.md", null]);
    // A note in the history folder itself
    assert.deepEqual(find("b.md", "History/b.md").map(({ notePath }) => notePath), [null, null, null, null]);
    // Not two of the same note, and never none
    const found = find("a.md", "b.md", "c.md");
    assert.deepEqual(takeBatch(found, 100, 100).map(({ path }) => path), ["a.md.edtz", "History/b.md.edtz", "c.md.edtz"]);
    assert.equal(takeBatch(found, 1, 100).length, 1);
    assert.equal(takeBatch(found, 100, 2).length, 2);
    assert.deepEqual(takeBatch([], 1, 1), []);
});

test("random saves, renames and deletes on several devices", async () => {
    // The last ones got it wrong once
    for (const [start, runs] of [[11, 40], [2017, 3], [2044, 2], [2049, 5]]) {
        let seed = start;
        const r = n => (seed = (seed * 48271) % 2147483647) % n;
        for (let run = 0; run < runs; run++) {
            const devices = setup("Mac", "iPhone", "iPad");
            const notes = new Map(), trace = [];
            let n = 0;
            for (let step = 0; step < 25; step++) {
                const device = devices[r(3)];
                const paths = Array.from(notes.keys());
                const path = paths[r(paths.length || 1)];
                const free = ["a.md", "f/a.md", "f/b.md", "g/a.md"].filter(p => !notes.has(p));
                const kind = r(5);
                if ((path != undefined) && (kind == 0) && (free.length > 0)) {
                    await device.rename(path, free[0]);
                    notes.set(free[0], notes.get(path));
                    notes.delete(path);
                    trace.push(`${device.name} rename ${path} ${free[0]}`);
                } else if ((path != undefined) && (kind == 1)) {
                    await device.remove(path);
                    notes.delete(path);
                    trace.push(`${device.name} delete ${path}`);
                } else {
                    const target = (kind == 2 && free.length > 0) ? free[r(free.length)] : path ?? "a.md";
                    const data = noise(1000 + n, 60) + n++;
                    await device.save(target, data);
                    notes.set(target, (notes.get(target) ?? []).concat(data));
                    trace.push(`${device.name} save ${target} ${data.trim()}`);
                }
                const [edited] = Array.from(notes.keys()).filter(() => r(2));
                if (edited != undefined) {
                    // An edit too close to the last one to be saved
                    device.clock.now += 1000;
                    device.vault.put(edited, `${notes.get(edited).slice(-1)[0]}not saved ${n++}`);
                    trace.push(`${device.name} edit ${edited}`);
                }
                if ((r(6) == 0) && paths.some(p => p.startsWith("f/")) && !Array.from(notes.keys()).some(p => p.startsWith("h/"))) {
                    await device.rename("f", "h");
                    for (const p of Array.from(notes.keys()).filter(p => p.startsWith("f/"))) { notes.set("h" + p.slice(1), notes.get(p)); notes.delete(p); }
                    trace.push(`${device.name} rename folder f h`);
                }
                for (const other of devices.filter(d => d != device).sort(() => r(2) - 0.5)) {
                    await sync(device, other, r(2) ? {} : { history: false });
                    if (r(2)) { await other.wait(MINUTE); }
                    await sync(device, other);
                }
                for (const d of devices) { await d.wait(r(3) * 6 * MINUTE); for (const o of devices.filter(o => o != d)) { await sync(d, o, { notes: false }); } }
                for (const d of devices) {
                    for (const [p, texts] of notes) {
                        assert.deepEqual(await d.texts(p), texts, `run ${run} ${d.name} ${p}\n${trace.join("\n")}\n${JSON.stringify(sortEvents(d.files.getEvents()), null, 1)}`);
                    }
                }
            }
        }
    }
});

test("large vaults are fast enough", async () => {
    const [mac] = setup("Mac");
    for (let i = 0; i < 20; i++) { await mac.save(`f/n${i}.md`, text(i)); }
    const file = new HistoryFile();
    const device = "other";
    file.info = { device, token: "x", seq: 10000, reserved: 10000, lastChain: 3500 };
    for (let i = 1; i <= 3500; i++) {
        file.add({ start: { device, seq: i, seen: {}, note: `${device}-${i}`, path: `f/m${i}.md` }, chain: await HistoryChain.fromVersions([{ time: mac.clock.now, text: text(i) }]) });
    }
    for (let i = 3501; i <= 9500; i++) {
        const k = 1 + i % 3500;
        file.events.push({ device, seq: i, seen: {}, time: i, type: "rename", from: `f/m${k}.md`, to: `f/m${k}.md`, notes: { [`${device}-${k}`]: `f/m${k}.md` } });
    }
    mac.vault.put("History/other/events.edth", await file.toData());
    const measure = async task => { const start = performance.now(); await task(); return Math.round(performance.now() - start); };
    const first = await measure(() => mac.store.open("f/n1.md"));
    const save = await measure(() => mac.save("f/n1.md", "changed"));
    const check = await measure(() => mac.store.check());
    console.log(`# 3500 notes, 6000 events: first open ${first} ms, save ${save} ms, check ${check} ms`);
    assert.ok(first < 8000 && save < 1000 && check < 1000);
});
