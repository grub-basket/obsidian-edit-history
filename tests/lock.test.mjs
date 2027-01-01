// Run with: pnpm test
import test from "node:test";
import assert from "node:assert/strict";
import { DAY, MINUTE, modules, noise, putNoteFile, setup, states, sync } from "./devices.mjs";

const { HistoryChain, HistoryWriteError, getLockInfo } = modules;

// Like VaultNoteFileHistory, next to the notes and in the history folder
function addNoteFiles(device) {
    for (const folder of ["", "History/"]) {
        const getFilepath = path => folder + path + ".edtz";
        const { vault } = device;
        device.noteFiles.push({
            getFilepath,
            open: async path => vault.files.has(getFilepath(path)) ? await HistoryChain.load(await vault.read(getFilepath(path))) : null,
            getLastSaveTime: async path => vault.getFile(getFilepath(path))?.stat.mtime ?? null,
            renameNote: async (from, to) => {
                const file = vault.files.get(getFilepath(from));
                if (file != null) { await vault.remove(file.path); vault.put(getFilepath(to), file.data, file.stat.mtime); }
            },
            deleteNote: async path => { if (vault.files.has(getFilepath(path))) { await vault.remove(getFilepath(path)); } },
        });
    }
}
function setupAll(...names) {
    const devices = setup(...names);
    devices.forEach(addNoteFiles);
    return devices;
}

// What the plugin that locks does, with the calls of the api: the note and the
// file next to it go into one file. fail stops it before it deletes anything
async function lock(device, paths, { fail = false, blob = "locked.bin" } = {}) {
    device.clock.now += 1000;
    await device.store.lockNotes(paths);
    const deleted = [];
    if (!fail) {
        const all = paths.flatMap(path => [path, path + ".edtz"]).filter(path => device.vault.files.has(path));
        const data = all.map(path => [path, Buffer.from(device.vault.files.get(path).data).toString("base64")]);
        device.vault.put(blob, JSON.stringify(data));
        for (const path of all) {
            if (path.endsWith(".md")) { deleted.push([path, device.vault.files.get(path).stat]); }
            await device.vault.remove(path);
        }
    }
    await device.store.takeInUnlocked(paths);
    // These events wait until it's done
    for (const [path, stat] of deleted) { await device.store.deleteNote(path, { ...stat, time: device.clock.now, isInApp: true }); }
}
async function unlock(device, { blob = "locked.bin", rename = path => path } = {}) {
    device.clock.now += 1000;
    const data = JSON.parse(await device.vault.readText(blob));
    await device.vault.remove(blob);
    for (const [path, content] of data) {
        const to = path.endsWith(".edtz") ? rename(path.slice(0, -5)) + ".edtz" : rename(path);
        device.vault.put(to, new Uint8Array(Buffer.from(content, "base64")).buffer);
        if (to.endsWith(".md")) { await device.created(to); } else { device.store.noteFileCreated(to); }
    }
}
const has = (device, path) => device.vault.files.has(path);
const syncAll = async devices => { for (let i = 0; i < 2; i++) { for (const a of devices) { for (const b of devices) { if (a != b) { await sync(a, b, { notes: false }); } } } } };
const [A, B, C, D] = [1, 2, 3, 4].map(i => noise(i, 80));

test("the history of a note is locked with it, and is back when it's unlocked", async () => {
    const [mac] = setupAll("Mac");
    for (const data of [A, B, A]) { await mac.save("a.md", data); }
    await mac.save("b.md", C);
    await lock(mac, ["a.md"]);
    for (const data of [A, B]) { assert.equal(await mac.holds(data), false); }
    // Neither in the copies used to repair the files
    for (const copy of Object.values(mac.durable).filter(value => value instanceof ArrayBuffer)) {
        const file = await modules.HistoryFile.load(copy);
        assert.ok(Array.from(file.chains.values()).every(({ start }) => start.path != "a.md"));
    }
    assert.equal(await mac.store.open("a.md"), null);
    assert.ok(!has(mac, "a.md.edtz"));
    await mac.wait(10 * DAY);
    mac.restart();
    await unlock(mac);
    assert.deepEqual(await mac.texts("a.md"), [A, B, A]);
    await mac.wait(25 * MINUTE);
    assert.ok(has(mac, "a.md.edtz"));
    await mac.wait(10 * MINUTE);
    assert.ok(!has(mac, "a.md.edtz"));
    assert.deepEqual(mac.vault.trashed, []);
    assert.deepEqual(await mac.texts("a.md"), [A, B, A]);
    await mac.save("a.md", D);
    mac.restart();
    assert.deepEqual(await mac.texts("a.md"), [A, B, A, D]);
    assert.deepEqual(await mac.texts("b.md"), [C]);
    // And again
    await lock(mac, ["a.md", "b.md"]);
    assert.equal(await mac.holds(A) || await mac.holds(C) || await mac.holds(D), false);
    await unlock(mac);
    await mac.wait(35 * MINUTE);
    assert.deepEqual(await mac.texts("a.md"), [A, B, A, D]);
    assert.deepEqual(await mac.texts("b.md"), [C]);
    assert.deepEqual(mac.unreadable, []);
});

test("each device removes what was locked from its own files, and keeps what wasn't", async () => {
    const [mac, phone] = setupAll("Mac", "iPhone");
    await mac.save("a.md", A);
    await sync(mac, phone);
    await phone.save("a.md", B);
    await sync(phone, mac);
    // This one hasn't arrived when it's locked
    await phone.save("a.md", C);
    await lock(mac, ["a.md"]);
    assert.ok(await phone.holds(B));
    await sync(mac, phone);
    await phone.store.applyLocks();
    assert.ok(!(await phone.holds(B)));
    assert.ok(await phone.holds(C));
    await sync(phone, mac, { notes: false });
    for (const device of [mac, phone]) {
        await device.wait(10 * DAY);
        assert.equal(await device.texts("a.md"), null);
    }
    assert.ok(await phone.holds(C));
    await unlock(mac);
    await mac.wait(35 * MINUTE);
    await sync(mac, phone);
    await phone.wait(MINUTE);
    for (const device of [mac, phone]) { assert.deepEqual(await device.texts("a.md"), [A, B, C], device.name); }
});

test("if a note isn't locked in the end its history stays", async () => {
    const [mac, phone] = setupAll("Mac", "iPhone");
    await mac.save("a.md", A);
    await sync(mac, phone);
    await phone.save("a.md", B);
    await sync(phone, mac);
    await lock(mac, ["a.md"], { fail: true });
    assert.ok(!has(mac, "a.md.edtz"));
    assert.deepEqual(await mac.texts("a.md"), [A, B]);
    await sync(mac, phone);
    await phone.wait(MINUTE);
    // The phone's went with the lock
    for (const path of phone.historyPaths().filter(path => path.includes("iPhone-"))) {
        assert.equal((await modules.HistoryFile.load(await phone.vault.read(path))).chains.size, 0);
    }
    assert.deepEqual(await phone.texts("a.md"), [A, B]);
    await phone.save("a.md", C);
    await sync(phone, mac);
    assert.deepEqual(await mac.texts("a.md"), [A, B, C]);
});

test("a crash while locking loses nothing", async () => {
    for (const isSaved of [false, true]) {
        const [mac] = setupAll("Mac");
        await mac.save("a.md", A);
        await mac.save("a.md", B);
        await mac.store.lockNotes(["a.md"]);
        mac.restart();
        assert.deepEqual(await mac.texts("a.md"), [A, B]);
        if (isSaved) { await mac.save("a.md", C); }
        await mac.wait(2 * 60 * MINUTE);
        assert.ok(!has(mac, "a.md.edtz"));
        assert.deepEqual(await mac.texts("a.md"), isSaved ? [A, B, C] : [A, B]);
    }
});

test("if the history can't be written nothing is taken out", async () => {
    for (let failAt = 0; failAt < 5; failAt++) {
        const [mac] = setupAll("Mac");
        await mac.save("a.md", A);
        await mac.save("b.md", B);
        await putNoteFile(mac, "b.md.edtz", [C]);
        const before = mac.vault.files.get("b.md.edtz").data;
        const write = mac.vault.write;
        let writes = 0;
        mac.vault.write = async function (...args) {
            if (writes++ == failAt) { throw new HistoryWriteError(new Error("disk full")); }
            return await write.apply(this, args);
        };
        const error = await mac.store.lockNotes(["a.md", "b.md"]).catch(e => e);
        mac.vault.write = write;
        if (failAt < 4) { assert.ok(error instanceof HistoryWriteError, String(failAt)); }
        // Once it may have been logged the files stay until it's taken in
        if (failAt < 2) {
            assert.ok(!has(mac, "a.md.edtz"));
            assert.deepEqual(Buffer.from(mac.vault.files.get("b.md.edtz").data), Buffer.from(before));
        }
        await mac.store.takeInUnlocked(["a.md", "b.md"]);
        assert.deepEqual(await mac.texts("a.md"), [A]);
        assert.deepEqual(await mac.texts("b.md"), [C, B]);
    }
});

test("old history files are locked too, wherever they are", async () => {
    const [mac] = setupAll("Mac");
    // Not imported yet, next to the note: that's all there is to do
    mac.vault.put("old.md", B);
    await putNoteFile(mac, "old.md.edtz", [A, B]);
    const before = mac.vault.files.get("old.md.edtz");
    await mac.store.lockNotes(["old.md"]);
    assert.equal(mac.vault.files.get("old.md.edtz"), before);
    await mac.store.takeInUnlocked(["old.md"]);
    // It's only imported when the user asks for it
    assert.equal(mac.vault.files.get("old.md.edtz"), before);
    // In the history folder, and some imported or saved since
    mac.vault.put("moved.md", B);
    await putNoteFile(mac, "History/moved.md.edtz", [A, B]);
    await mac.save("both.md", C);
    await putNoteFile(mac, "both.md.edtz", [A, B]);
    await lock(mac, ["moved.md", "both.md"]);
    assert.ok(!has(mac, "History/moved.md.edtz") && !has(mac, "both.md.edtz") && !(await mac.holds(C)));
    await unlock(mac);
    await mac.wait(35 * MINUTE);
    assert.deepEqual(await mac.texts("moved.md"), [A, B]);
    assert.deepEqual(await mac.texts("both.md"), [A, B, C]);
    assert.ok(!has(mac, "moved.md.edtz") && !has(mac, "both.md.edtz"));
    assert.ok(has(mac, "old.md.edtz"));
});

test("a note whose history can't be read isn't locked", async () => {
    const [mac] = setupAll("Mac");
    await mac.save("a.md", A);
    mac.vault.put("a.md.edtz", "damaged");
    await assert.rejects(mac.store.lockNotes(["a.md"]), /can't be read/);
    assert.deepEqual(await mac.texts("a.md"), [A]);
    assert.ok(await mac.holds(A));
    assert.equal(await mac.vault.readText("a.md.edtz"), "damaged");
});

test("files without history get no file", async () => {
    const [mac] = setupAll("Mac");
    mac.vault.put("a.png", "image");
    mac.vault.put("new.md", A);
    await mac.store.lockNotes(["a.png", "new.md"]);
    assert.deepEqual(Array.from(mac.vault.files.keys()), ["a.png", "new.md"]);
});

test("a note unlocked with another name, or copied, has its history", async () => {
    const [mac, phone] = setupAll("Mac", "iPhone");
    await mac.save("a.md", A);
    await mac.save("a.md", B);
    await sync(mac, phone);
    await lock(mac, ["a.md"]);
    await sync(mac, phone);
    // Another note takes its name
    await mac.save("a.md", C);
    await sync(mac, phone);
    await unlock(phone, { rename: () => "f/b.md" });
    const packed = phone.vault.files.get("f/b.md.edtz").data, note = phone.vault.files.get("f/b.md").data;
    await phone.wait(35 * MINUTE);
    phone.vault.put("copy.md", note);
    await phone.created("copy.md");
    phone.vault.put("copy.md.edtz", packed);
    phone.store.noteFileCreated("copy.md.edtz");
    await phone.wait(35 * MINUTE);
    await sync(phone, mac);
    await phone.save("copy.md", D);
    await phone.remove("f/b.md");
    await sync(phone, mac);
    await mac.wait(20 * MINUTE);
    for (const device of [mac, phone]) {
        assert.deepEqual(await device.texts("a.md"), [C]);
        assert.deepEqual(await device.texts("copy.md"), [A, B, D]);
        assert.equal(await device.texts("f/b.md"), null);
        assert.ok(!Array.from(device.vault.files.keys()).some(path => path.endsWith(".edtz")));
    }
});

test("only the device where a note was unlocked saves its history", async () => {
    const [mac, phone] = setupAll("Mac", "iPhone");
    await mac.save("a.md", A);
    await sync(mac, phone);
    await lock(mac, ["a.md"]);
    await sync(mac, phone);
    await unlock(mac);
    await sync(mac, phone);
    await phone.wait(35 * MINUTE);
    assert.ok(has(phone, "a.md.edtz"));
    assert.deepEqual(await phone.texts("a.md"), [A]);
    await mac.wait(35 * MINUTE);
    await sync(mac, phone);
    assert.ok(!has(phone, "a.md.edtz"));
    assert.ok(phone.historyPaths().every(path => !path.includes("iPhone-") || path.endsWith("events.edth")));
    assert.deepEqual(await phone.texts("a.md"), [A]);
});

test("the file of a locked note can be imported by hand too", async () => {
    const [mac] = setupAll("Mac");
    await mac.save("a.md", A);
    await lock(mac, ["a.md"]);
    await unlock(mac);
    assert.deepEqual(await states(mac, "import"), { "a.md.edtz": "imported" });
    await mac.wait(35 * MINUTE);
    assert.ok(!has(mac, "a.md.edtz"));
    assert.deepEqual(await mac.texts("a.md"), [A]);
});

test("the ids of a note are kept with its history", async () => {
    const [mac] = setupAll("Mac");
    await mac.save("a.md", A);
    const [{ start }] = mac.files.getChains();
    await mac.store.lockNotes(["a.md"]);
    assert.deepEqual(getLockInfo(await HistoryChain.load(await mac.vault.read("a.md.edtz"), true)).notes, [start.note]);
});

test("undoing a lock doesn't undo another one that wasn't known", async () => {
    const [mac, phone] = setupAll("Mac", "iPhone");
    await mac.save("a.md", A);
    await sync(mac, phone);
    // It stops half way, and the phone takes the history in
    await mac.store.lockNotes(["a.md"]);
    mac.restart();
    await sync(mac, phone);
    await phone.wait(65 * MINUTE);
    assert.ok(!has(phone, "a.md.edtz"));
    // Meanwhile it's locked for real
    await lock(mac, ["a.md"]);
    await sync(mac, phone);
    await sync(phone, mac, { notes: false });
    for (const device of [mac, phone]) {
        await device.wait(MINUTE);
        assert.equal(await device.texts("a.md"), null, device.name);
    }
    await unlock(phone);
    await phone.wait(35 * MINUTE);
    await sync(phone, mac);
    for (const device of [mac, phone]) { assert.deepEqual(await device.texts("a.md"), [A], device.name); }
});

test("history that no device knew of when unlocking shows up too", async () => {
    const [mac, phone, pad] = setupAll("Mac", "iPhone", "iPad");
    mac.vault.put("a.md", A);
    await sync(mac, phone);
    await sync(mac, pad);
    // To each one it's a note without history
    await phone.save("a.md", B);
    await sync(phone, mac, { history: false });
    await mac.save("a.md", C);
    await sync(mac, phone);
    await lock(mac, ["a.md"]);
    await sync(mac, pad);
    await sync(mac, phone);
    await phone.wait(MINUTE);
    assert.equal(await phone.texts("a.md"), null);
    await unlock(pad);
    await pad.wait(35 * MINUTE);
    await sync(pad, phone);
    await sync(phone, mac);
    for (const device of [mac, phone]) { assert.deepEqual(await device.texts("a.md"), [B, C], device.name); }
});

test("what another device is about to remove isn't taken as saved", async () => {
    const [mac, pad] = setupAll("Mac", "iPad");
    await mac.save("a.md", A);
    await sync(mac, pad);
    await lock(mac, ["a.md"], { fail: true });
    await lock(mac, ["a.md"]);
    // The notes arrive but not the history: it still sees the first one there
    await sync(mac, pad, { history: false });
    await unlock(pad);
    await pad.wait(35 * MINUTE);
    assert.ok(!has(pad, "a.md.edtz"));
    await sync(mac, pad, { notes: false });
    await sync(pad, mac);
    for (const device of [mac, pad]) { assert.deepEqual(await device.texts("a.md"), [A], device.name); }
});

test("random saves, locks and unlocks on several devices", async () => {
    for (const isLate of [false, true]) {
        let seed = isLate ? 31 : 17;
        const r = n => (seed = (seed * 48271) % 2147483647) % n;
        for (let run = 0; run < 60; run++) {
            const devices = setupAll("Mac", "iPhone", "iPad");
            const notes = new Map(), locked = new Map(), trace = [];
            let n = 0, blobs = 0;
            const check = async (device) => {
                for (const [path, texts] of notes) { assert.deepEqual(await device.texts(path), texts, `run ${run} late ${isLate} ${device.name} ${path}\n${trace.join("\n")}`); }
            };
            for (let step = 0; step < 20; step++) {
                const device = devices[r(3)], paths = Array.from(notes.keys()), path = paths[r(paths.length || 1)];
                const free = ["a.md", "f/a.md", "f/b.md"].filter(p => !notes.has(p));
                const kind = r(6), blob = Array.from(locked.keys())[r(locked.size || 1)];
                if ((kind == 0) && (path != undefined)) {
                    const fail = r(3) == 0, some = paths.filter(p => (p == path) || (r(3) == 0)), name = `blob${blobs++}.bin`;
                    trace.push(`${device.name} lock ${some} ${fail ? "fails" : name}`);
                    await lock(device, some, { fail, blob: name });
                    if (!fail) { locked.set(name, some.map(p => [p, notes.get(p)])); some.forEach(p => notes.delete(p)); }
                } else if ((kind == 1) && (blob != undefined) && locked.get(blob).every(([p]) => !notes.has(p))) {
                    trace.push(`${device.name} unlock ${blob}`);
                    await unlock(device, { blob });
                    locked.get(blob).forEach(([p, texts]) => notes.set(p, texts));
                    locked.delete(blob);
                } else if ((kind == 2) && (path != undefined) && (free.length > 0)) {
                    trace.push(`${device.name} rename ${path} ${free[0]}`);
                    await device.rename(path, free[0]);
                    notes.set(free[0], notes.get(path)); notes.delete(path);
                } else {
                    const target = path ?? "a.md", data = noise(5000 + n, 60) + n++;
                    trace.push(`${device.name} save ${target} ${n - 1}`);
                    await device.save(target, data);
                    notes.set(target, (notes.get(target) ?? []).concat(data));
                }
                if (r(4) == 0) { trace.push(`${device.name} restart`); device.restart(); }
                await check(device);
                for (const other of devices.filter(d => d != device)) {
                    if (isLate && r(2)) { await sync(device, other, { history: false }); await other.wait(MINUTE); }
                    await sync(device, other);
                }
                for (const d of devices) { await d.wait(r(4) * 25 * MINUTE); for (const o of devices.filter(o => o != d)) { await sync(d, o); } }
                for (const d of devices) { await check(d); }
                for (const d of devices) { await d.store.applyLocks(); }
                await syncAll(devices);
                for (const list of locked.values()) {
                    for (const [p, texts] of list) {
                        for (const d of devices) { assert.ok(!(await d.holds(texts[texts.length - 1])), `run ${run} late ${isLate} ${d.name} still has ${p}\n${trace.join("\n")}`); }
                    }
                }
            }
        }
    }
});

test("if it isn't known whether the lock was logged, the history stays", async () => {
    for (const size of [1, 0.5]) {
        const [mac] = setupAll("Mac");
        await mac.save("a.md", A);
        await mac.save("a.md", B);
        const write = mac.vault.write;
        mac.vault.write = async function (path, data) {
            if (!path.endsWith("events.edth")) { return await write.call(this, path, data); }
            this.put(path, data.slice(0, data.byteLength * size));
            throw new HistoryWriteError(new Error("disk full"));
        };
        await assert.rejects(mac.store.lockNotes(["a.md"]));
        mac.vault.write = write;
        await mac.store.takeInUnlocked(["a.md"]);
        await mac.wait(5 * MINUTE);
        assert.deepEqual(await mac.texts("a.md"), [A, B]);
        assert.ok(!has(mac, "a.md.edtz"));
    }
});

test("the plugin can be restarted while notes are locked", async () => {
    for (const isLocked of [false, true]) {
        const [mac] = setupAll("Mac");
        await mac.save("a.md", A);
        await mac.store.lockNotes(["a.md"]);
        mac.restart();
        await mac.wait(MINUTE);
        // Still there, to be locked
        assert.ok(has(mac, "a.md.edtz"));
        assert.ok(!(await mac.holds(A)));
        if (isLocked) { await mac.vault.remove("a.md"); await mac.vault.remove("a.md.edtz"); }
        await mac.wait(10 * MINUTE);
        assert.equal(await mac.holds(A), !isLocked);
        assert.equal(mac.stored.locking, "null");
    }
});

test("the event of a note deleted to lock it can come after it's unlocked", async () => {
    const [mac] = setupAll("Mac");
    await mac.save("a.md", A);
    await mac.store.lockNotes(["a.md"]);
    const [note, packed] = ["a.md", "a.md.edtz"].map(path => mac.vault.files.get(path));
    await mac.vault.remove("a.md");
    await mac.vault.remove("a.md.edtz");
    await mac.store.takeInUnlocked(["a.md"]);
    mac.vault.put("a.md", note.data);
    mac.vault.put("a.md.edtz", packed.data);
    mac.store.noteFileCreated("a.md.edtz");
    await mac.store.deleteNote("a.md", { ...note.stat, time: mac.clock.now, isInApp: true });
    await mac.created("a.md");
    await mac.wait(35 * MINUTE);
    assert.deepEqual(await mac.texts("a.md"), [A]);
});

test("a note deleted right after unlocking keeps its history for a while", async () => {
    const [mac] = setupAll("Mac");
    await mac.save("a.md", A);
    await mac.save("a.md", B);
    await lock(mac, ["a.md"]);
    await unlock(mac);
    const note = mac.vault.files.get("a.md");
    await mac.remove("a.md");
    assert.ok(!has(mac, "a.md.edtz"));
    assert.equal(await mac.texts("a.md"), null);
    await mac.wait(DAY);
    mac.vault.put("a.md", note.data, note.stat.mtime);
    await mac.created("a.md");
    assert.deepEqual(await mac.texts("a.md"), [A, B]);
    // And then it's erased, like any other
    await mac.remove("a.md");
    await mac.wait(10 * DAY);
    assert.ok(!(await mac.holds(A)));
});

test("a short note that couldn't be locked isn't taken for a deleted one", async () => {
    const [mac] = setupAll("Mac");
    await mac.save("a.md", "x");
    await mac.store.lockNotes(["a.md"]);
    const files = ["a.md", "a.md.edtz"].map(path => mac.vault.files.get(path));
    const deleted = { ...files[0].stat, time: mac.clock.now, isInApp: true };
    for (const { path, data } of files) { await mac.vault.remove(path); mac.clock.now += 1000; mac.vault.put(path, data); }
    await mac.store.takeInUnlocked(["a.md"]);
    await mac.store.deleteNote("a.md", deleted);
    await mac.created("a.md");
    await mac.save("a.md", D);
    assert.deepEqual(await mac.texts("a.md"), ["x", D]);
});

test("a note edited after unlocking keeps its history if another device had locked it too", async () => {
    const [mac, phone] = setupAll("Mac", "iPhone");
    await mac.save("a.md", A);
    await mac.save("a.md", B);
    await sync(mac, phone);
    await lock(mac, ["a.md"]);
    await lock(phone, ["a.md"]);
    await unlock(phone);
    await phone.wait(35 * MINUTE);
    await sync(mac, phone, { notes: false });
    await phone.store.applyLocks();
    await phone.save("a.md", D);
    assert.deepEqual(await phone.texts("a.md"), [A, B, D]);
});

test("a history file that syncs in two goes is taken in", async () => {
    const [mac, phone] = setupAll("Mac", "iPhone");
    await mac.save("a.md", A);
    await sync(mac, phone);
    await lock(mac, ["a.md"]);
    await sync(mac, phone);
    await unlock(mac);
    await sync(mac, phone);
    const { data, stat } = phone.vault.files.get("a.md.edtz");
    phone.vault.put("a.md.edtz", data.slice(0, 50), stat.mtime);
    await phone.wait(65 * MINUTE);
    phone.vault.put("a.md.edtz", data, stat.mtime);
    await phone.wait(65 * MINUTE);
    assert.ok(!has(phone, "a.md.edtz"));
});

test("a file can stay with its name after its history was locked", async () => {
    const [mac] = setupAll("Mac");
    await mac.save("home.md", A);
    await mac.store.lockNotes(["home.md"]);
    // What took its history leaves it there with another text
    await mac.vault.remove("home.md.edtz");
    mac.clock.now += 1000;
    mac.vault.put("home.md", B);
    await mac.store.takeInUnlocked(["home.md"]);
    await mac.save("home.md", C);
    await mac.wait(2 * DAY);
    assert.deepEqual(await mac.texts("home.md"), [C]);
    assert.ok(!(await mac.holds(A)));
    // And one that's gone already is taken out too, if it had any
    await mac.vault.remove("home.md");
    await mac.store.lockNotes(["home.md", "gone.md"]);
    assert.ok(has(mac, "home.md.edtz") && !has(mac, "gone.md.edtz"));
    assert.ok(!(await mac.holds(C)));
});

test("stopping while writing a history file loses nothing", async () => {
    for (const earlier of ["none", "legacy", "unlocked"]) {
        for (const isCrash of [false, true]) {
            const [mac] = setupAll("Mac");
            await mac.save("a.md", A);
            await mac.save("a.md", B);
            if (earlier == "legacy") {
                await putNoteFile(mac, "a.md.edtz", [C]);
            } else if (earlier == "unlocked") {
                await lock(mac, ["a.md"]);
                await unlock(mac);
            }
            const expected = await mac.texts("a.md");
            const write = mac.vault.write;
            let isBroken = false;
            // The first write is cut short, and then nothing can be written
            mac.vault.write = async function (path, data) {
                if (!isBroken) { this.put(path, data.slice(0, data.byteLength / 2)); }
                isBroken = true;
                throw new HistoryWriteError(new Error("disk full"));
            };
            await assert.rejects(mac.store.lockNotes(["a.md"]));
            mac.vault.write = write;
            if (isCrash) { mac.restart(); }
            await mac.wait(5 * MINUTE);
            assert.deepEqual(await mac.texts("a.md"), expected);
            assert.equal(mac.durable.overwritten ?? null, null);
            await lock(mac, ["a.md"]);
            assert.ok(!(await mac.holds(B)));
        }
    }
});

test("undoing a lock of several notes can stop half way too", async () => {
    for (let failAt = 0; failAt < 4; failAt++) {
        const [mac] = setupAll("Mac");
        await putNoteFile(mac, "a.md.edtz", [A, B]);
        await mac.save("a.md", C);
        await mac.save("b.md", D);
        const write = mac.vault.write;
        let writes = 0;
        // The disk is full from then on, and each write is cut short
        mac.vault.write = async function (path, data) {
            if (writes++ < failAt) { return await write.call(this, path, data); }
            this.put(path, data.slice(0, data.byteLength / 2));
            throw new HistoryWriteError(new Error("disk full"));
        };
        await assert.rejects(mac.store.lockNotes(["a.md", "b.md"]));
        await mac.store.takeInUnlocked(["a.md", "b.md"]).catch(() => undefined);
        mac.vault.write = write;
        for (const isRestarted of [false, true]) {
            if (isRestarted) { mac.restart(); }
            await mac.wait(10 * MINUTE);
            assert.deepEqual(await mac.texts("a.md"), [A, B, C], String(failAt));
            assert.deepEqual(await mac.texts("b.md"), [D], String(failAt));
        }
    }
});

test("a note that another device is locking isn't taken for an unlocked one", async () => {
    // Only Obsidian Sync can be told from something that puts the file there
    for (const isObsidianSync of [false, true]) {
        for (const isAsleep of [false, true]) {
            const [mac, phone] = setupAll("Mac", "iPhone");
            await mac.save("a.md", A);
            await sync(mac, phone);
            // It syncs just before the note is deleted, and the rest is late
            await mac.store.lockNotes(["a.md"]);
            await sync(mac, phone);
            if (!isObsidianSync) { phone.store.noteFileCreated("a.md.edtz"); }
            await phone.wait(MINUTE);
            await mac.vault.remove("a.md");
            await mac.vault.remove("a.md.edtz");
            if (isAsleep) { phone.clock.now += 8 * 60 * MINUTE; }
            await phone.wait(20 * MINUTE);
            await sync(mac, phone);
            await phone.wait(65 * MINUTE);
            assert.ok(!(await phone.holds(A)));
            assert.ok(!phone.files.getEvents().some(({ type }) => type == "restore"));
        }
    }
});

test("a note locked again while its history waits isn't taken for an unlocked one", async () => {
    const [mac, phone] = setupAll("Mac", "iPhone");
    await mac.save("a.md", A);
    await lock(mac, ["a.md"]);
    await unlock(mac);
    await sync(mac, phone);
    phone.store.noteFileCreated("a.md.edtz");
    await phone.wait(20 * MINUTE);
    await mac.wait(20 * MINUTE);
    await mac.save("a.md", B);
    await mac.store.lockNotes(["a.md"]);
    await sync(mac, phone);
    await phone.wait(20 * MINUTE);
    assert.ok(has(phone, "a.md.edtz"));
    assert.ok(!phone.files.getEvents().some(({ type }) => type == "restore"));
});

test("no copy of what was locked is left, or it isn't locked", async () => {
    const copies = device => Object.keys(device.durable).filter(key => device.durable[key] instanceof ArrayBuffer);
    // Taking it in stops while writing a file
    const [mac] = setupAll("Mac");
    await mac.save("a.md", noise(5, 95000));
    await mac.save("a.md", A);
    await lock(mac, ["a.md"]);
    await unlock(mac);
    const write = mac.vault.write;
    mac.vault.write = async function (path, data) {
        if (path.endsWith("/events.edth")) { return await write.call(this, path, data); }
        throw new HistoryWriteError(new Error("disk full"));
    };
    await mac.wait(35 * MINUTE).catch(() => undefined);
    mac.vault.write = write;
    assert.notDeepEqual(copies(mac), []);
    mac.restart();
    await lock(mac, ["a.md"]);
    assert.deepEqual(copies(mac), []);
    // The copies can't be written
    const [phone] = setupAll("iPhone");
    await phone.save("a.md", A);
    const { storage } = phone.files;
    const { saveDurable } = storage;
    storage.saveDurable = async (values, onlyThese) => {
        if (onlyThese) { throw new Error("no space"); }
        await saveDurable(values);
    };
    await assert.rejects(phone.store.lockNotes(["a.md"]), /no space/);
    storage.saveDurable = saveDurable;
    await phone.store.takeInUnlocked(["a.md"]);
    assert.deepEqual(await phone.texts("a.md"), [A]);
});

test("removing an imported file that was just unlocked undoes the lock", async () => {
    const [mac, phone] = setupAll("Mac", "iPhone");
    await mac.save("a.md", A);
    await sync(mac, phone);
    await phone.save("a.md", B);
    await lock(mac, ["a.md"]);
    await unlock(mac);
    await states(mac, "import");
    assert.deepEqual(await states(mac, "remove"), { "a.md.edtz": "removed" });
    assert.deepEqual(mac.vault.trashed, []);
    await sync(mac, phone);
    await phone.wait(35 * MINUTE);
    assert.deepEqual(await phone.texts("a.md"), [A, B]);
});
