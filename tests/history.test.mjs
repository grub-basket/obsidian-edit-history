// Run with: pnpm test
import test from "node:test";
import assert from "node:assert/strict";
import { loadModules } from "./load-modules.mjs";

const { HistoryChain, HistoryFile, EventIndex, mergeChains, mergeVersions, locateChain, sortEvents, getLogId, JSZip } =
    await loadModules("history-chain", "history-merge", "history-file", "history-events");

const T = 1767225600000;
const v = (seconds, text) => ({ time: T + seconds * 1000, text });
// Texts chosen to hit what diffs get wrong: emoji, line endings, percent signs
const line = i => `line ${i} 😀👍 100% ünï\r\n`;
function randomVersions(seed, count) {
    let s = seed;
    const r = n => (s = (s * 48271) % 2147483647) % n;
    const lines = Array.from({ length: 20 }, (_, i) => line(i));
    let t = 0;
    return Array.from({ length: count }, (_, i) => {
        lines.splice(r(lines.length), r(3), line(1000 + i), ["", "😀", "👍🏽 "][r(3)]);
        return v(t += 1 + r(100), lines.join(""));
    });
}

test("versions survive being stored as a chain", async () => {
    for (let seed = 1; seed <= 30; seed++) {
        const versions = randomVersions(seed, 25);
        const chain = await HistoryChain.load(await (await HistoryChain.fromVersions(versions)).toData());
        assert.deepEqual(await chain.getVersions(), versions);
    }
});

test("empty and emptied notes survive", async () => {
    const versions = [v(0, ""), v(1, "a"), v(2, ""), v(3, "b")];
    assert.deepEqual(await (await HistoryChain.fromVersions(versions)).getVersions(), versions);
});

test("swapping an emoji for one sharing half of it is saved", async () => {
    // Split emojis can't be stored as a diff, those are kept in full
    const versions = [v(0, "mood: 😀\n".repeat(9)), v(1, "mood: 😁\n".repeat(9)), v(2, "mood: 😁\n".repeat(9) + "ok")];
    const chain = await HistoryChain.fromVersions(versions);
    assert.deepEqual(await chain.getVersions(), versions);
    assert.equal(chain.getEditFilenames().filter(n => n.endsWith("$")).length, 2);
});

test("a chain with a damaged diff is refused", async () => {
    const chain = await HistoryChain.fromVersions([v(0, "a long enough first text\n".repeat(5)), v(1, "a long enough first text\n".repeat(5) + "x")]);
    const [newest, oldest] = chain.getEditFilenames();
    const diff = await chain.getEditData(oldest);
    const load = async files => {
        const zip = new JSZip();
        Object.entries(files).forEach(([filename, data]) => zip.file(filename, data));
        return await HistoryChain.load(await zip.generateAsync({ type: "arraybuffer" }));
    };
    await assert.rejects(async () => (await load({ [newest]: "unrelated", [oldest]: diff })).getVersions());
    await assert.rejects(async () => (await load({ [oldest]: diff })).getVersions());
});

test("merging shows shared versions once and is the same in any order", () => {
    const a = [v(0, "1"), v(5, "2"), v(9, "4")];
    const b = [v(0, "1"), v(5, "2"), v(7, "3")];
    const expected = [v(0, "1"), v(5, "2"), v(7, "3"), v(9, "4")];
    assert.deepEqual(mergeVersions([a, b]), expected);
    assert.deepEqual(mergeVersions([b, a]), expected);
    assert.deepEqual(mergeVersions([expected, a]), expected);
});

test("different texts in the same second are all kept", () => {
    const merged = mergeVersions([[v(0, "b"), v(1, "c")], [v(0, "a")], [v(0, "d")]]);
    assert.deepEqual(merged.map(x => x.text), ["a", "b", "d", "c"]);
    assert.deepEqual(merged.map(x => (x.time - T) / 1000), [0, 1, 2, 3]);
});

test("merging again changes nothing, whatever the steps", async () => {
    // 14 devices saving in the same second, and some repeated texts
    const lists = Array.from({ length: 14 }, (_, i) => [v(0, "t" + i), v(1, "u" + i % 5), v(3, "a"), v(4, "b" + i)]);
    const merged = mergeVersions(lists);
    assert.deepEqual(mergeVersions([merged, ...lists]), merged);
    // The true times survive being stored, also when a version becomes a diff
    const stored = await (await HistoryChain.load(await (await HistoryChain.fromVersions(merged)).toData())).getVersions();
    assert.deepEqual(stored, merged);
    let steps = stored;
    for (let i = 0; i < 30; i++) {
        steps = mergeVersions([steps, lists[i % 14]]);
        assert.deepEqual(steps, merged);
    }
    const some = [[v(0, "a")], [v(2, "a")], [v(1, "d")]];
    assert.deepEqual(mergeVersions([mergeVersions(some.slice(0, 2)), some[2]]), [v(0, "a"), v(1, "d"), v(2, "a")]);
    // Same text twice in a row
    const repeated = [v(0, "a"), v(2, "a"), v(3, ""), v(5, "")];
    assert.deepEqual(await (await HistoryChain.fromVersions(repeated)).getVersions(), repeated);
});

test("merging never changes which version of a chain is the newest", async () => {
    // Saved with the clock an hour ahead, and then with the right time
    const chain = await HistoryChain.fromVersions([v(0, "a"), v(3600, "b")]);
    await chain.addVersion("c", T + 60000);
    await chain.addVersion("d", T + 120000);
    const versions = await chain.getVersions();
    assert.deepEqual(mergeVersions([[v(0, "a")], versions]), versions);
});

test("a version older than the newest one is still added as the newest", async () => {
    const chain = await HistoryChain.fromVersions([v(0, "a"), v(10, "b")]);
    assert.ok(await chain.addVersion("c", T + 5000));
    assert.deepEqual(await chain.getVersions(), [v(0, "a"), v(10, "b"), v(11, "c")]);
});

test("merged chains rebuild every version", async () => {
    const all = randomVersions(7, 40);
    const lists = [all.filter((_, i) => i % 3 == 0), all.filter((_, i) => i % 3 != 0), all.slice(5, 12)];
    const merged = await mergeChains(await Promise.all(lists.map(l => HistoryChain.fromVersions(l))), assert.fail);
    assert.deepEqual(await merged.getVersions(), all);
    assert.equal(await mergeChains([], assert.fail), null);
});

test("a history file keeps many notes apart", async () => {
    const file = new HistoryFile();
    const expected = new Map();
    for (let i = 0; i < 50; i++) {
        const versions = randomVersions(i + 1, 1 + i % 6);
        // Ids that are prefixes of each other, and paths with odd characters
        const start = { device: "d", seq: i, seen: { A: i }, note: "d-" + i, path: `Folder/ünï "${i}" 😀.md` };
        if (i % 2 == 0) { versions[versions.length - 1].trueTime = T + 5000; }
        expected.set("d-" + i, { start, versions });
        file.add({ start, chain: await HistoryChain.fromVersions(versions) });
    }
    const loaded = await HistoryFile.load(await file.toData());
    assert.equal(loaded.chains.size, 50);
    for (const [id, e] of expected) {
        const c = loaded.chains.get(id);
        assert.deepEqual(c.start, e.start);
        assert.deepEqual(await c.chain.getVersions(), e.versions);
    }
    // A loaded chain can be added to and saved again
    const c = loaded.chains.get("d-3").chain;
    await c.addVersion("new", T + 1e7);
    const again = await HistoryFile.load(await loaded.toData());
    assert.equal((await again.chains.get("d-3").chain.getVersions()).length, expected.get("d-3").versions.length + 1);
});

test("damaged history files are refused", async () => {
    const file = new HistoryFile();
    file.add({ start: { device: "d", seq: 1, seen: {}, note: "d-1", path: "n.md" }, chain: await HistoryChain.fromVersions(randomVersions(3, 3)) });
    const good = new Uint8Array(await file.toData());
    const read = async data => { const c = (await HistoryFile.load(data.buffer)).chains.get("d-1"); return JSON.stringify([c.start, await c.chain.getVersions()]); };
    const expected = await read(good.slice());
    let refused = 0;
    for (let bit = 0; bit < good.length * 8; bit++) {
        const bad = good.slice();
        bad[bit >> 3] ^= 1 << (bit & 7);
        const result = await read(bad).catch(() => null);
        if (result == null) { refused++; } else { assert.equal(result, expected, "bit " + bit); }
    }
    assert.ok(refused > 1000);
});

test("a file that isn't a history file is refused", async () => {
    await assert.rejects(HistoryFile.load(new Uint8Array([1, 2, 3]).buffer));
    await assert.rejects(HistoryFile.load(await (await HistoryChain.fromVersions([v(0, "a")])).toData()), /no index/);
});

// The logs of devices "A", "B"... Each entry takes the device, the time by its
// clock, the notes it names, and last which entries of the others had arrived,
// as { B: 2 }
function log() {
    const seqs = {}, events = [];
    const next = (device, seen) => ({ device, seq: seqs[device] = (seqs[device] ?? 0) + 1, seen });
    const add = (device, time, notes, seen, event) => events.push({ ...next(device, seen), time, notes, ...event });
    return {
        // A new note, or another chain of the given one
        start(device, path, seen = {}, note = undefined) {
            const start = { ...next(device, seen), path };
            return { ...start, note: note ?? getLogId(start) };
        },
        rename: (device, time, from, to, notes, seen = {}) => add(device, time, notes, seen, { type: "rename", from, to }),
        del: (device, time, notes, seen = {}) => add(device, time, notes, seen, { type: "delete" }),
        lock: (device, time, path, notes, seen = {}) => add(device, time, notes, seen, { type: "lock", path, captured: {} }),
        restore: (device, time, notes, seen = {}) => add(device, time, notes, seen, { type: "restore" }),
        // Whatever order the logs are read in, the answer has to be the same
        locate(start) {
            const result = locateChain(start, sortEvents(events));
            assert.deepEqual(new EventIndex(events).locate(start), result);
            assert.deepEqual(locateChain(start, sortEvents(events.slice().reverse())), result);
            return result;
        },
    };
}
const live = path => ({ path, deletedAt: null, locked: false });
const deleted = (path, deletedAt) => ({ path, deletedAt, locked: false });
const locked = path => ({ path, deletedAt: null, locked: true });

test("a chain follows renames of the note and its folders", () => {
    const l = log();
    const c = l.start("A", "a/n"), other = l.start("A", "ab/n");
    l.rename("A", 1, "a/n", "a/m", { "A-1": "a/n" });
    l.rename("B", 2, "a", "b", { "A-1": "a/m" }, { A: 3 });
    l.rename("A", 3, "b", "c/d", { "A-1": "b/m" }, { B: 1 });
    assert.deepEqual(l.locate(c), live("c/d/m"));
    assert.deepEqual(l.locate(other), live("ab/n"));
    // Another chain of the note, started after some of the renames
    assert.deepEqual(l.locate(l.start("B", "b/m", { A: 3 }, "A-1")), live("c/d/m"));
});

test("renames follow what each device knew, whatever the clocks say", () => {
    let l = log();
    let c = l.start("A", "a");
    l.rename("A", 500, "a", "b", { "A-1": "a" });
    l.rename("B", 100, "b", "c", { "A-1": "b" }, { A: 2 });
    l.rename("B", 100, "c", "a", { "A-1": "c" }, { A: 2 });
    assert.deepEqual(l.locate(c), live("a"));
    // The second device had the renamed note, but not the log of the rename
    l = log();
    c = l.start("C", "x");
    l.rename("C", 1257, "x", "y", { "C-1": "x" });
    l.rename("A", 1097, "y", "z", {}, { C: 1 });
    assert.deepEqual(l.locate(c), live("z"));
});

test("a rename that synced as a delete keeps the history", () => {
    for (const time of [90, 100, 200]) {
        const l = log();
        const c = l.start("A", "x");
        l.rename("A", 100, "x", "y", { "A-1": "x" });
        l.del("B", time, { "A-1": "x" }, { A: 1 });
        assert.deepEqual(l.locate(c), live("y"));
        l.del("B", time + 1, { "A-1": "y" }, { A: 2 });
        assert.deepEqual(l.locate(c), deleted("y", time + 1));
    }
    // The log of the rename arrived before the file went away
    const l = log();
    const c = l.start("A", "x");
    l.rename("A", 100, "x", "y", { "A-1": "x" });
    l.del("B", 200, { "A-1": "x" }, { A: 2 });
    assert.deepEqual(l.locate(c), live("y"));
});

test("a device that never had the history of a note can rename it several times", () => {
    const l = log(), start = l.start("A", "a.md");
    l.rename("B", 10, "a.md", "f/a.md", {});
    l.rename("B", 20, "f", "g", {});
    assert.deepEqual(l.locate(start), live("g/a.md"));
});

test("a new note with the name of an earlier one isn't affected by it", () => {
    for (const how of ["rename", "delete", "lock"]) {
        const l = log();
        const old = l.start("C", "Untitled"), notes = { "C-1": "Untitled" };
        if (how == "rename") { l.rename("C", 100, "Untitled", "Plan", notes); }
        if (how == "delete") { l.del("C", 100, notes); }
        if (how == "lock") { l.lock("C", 100, "Untitled", notes); }
        const c = l.start("C", "Untitled");
        l.del("A", 102, notes, { C: 1 });
        // Started knowing the earlier note, but not what happened to it
        const b = l.start("B", "Untitled", { C: 1 });
        assert.deepEqual(l.locate(c), live("Untitled"));
        assert.deepEqual(l.locate(b), live("Untitled"));
        l.rename("C", 103, "Untitled", "Other", { "C-3": "Untitled" });
        assert.deepEqual(l.locate(c), live("Other"));
        assert.deepEqual(l.locate(old), { rename: live("Plan"), delete: deleted("Untitled", 100), lock: locked("Untitled") }[how]);
    }
});

test("edits made offline follow a rename made meanwhile on another device", () => {
    const l = log();
    l.rename("A", 900, "x", "y", {});
    const c = l.start("B", "x");
    assert.deepEqual(l.locate(c), live("y"));
});

test("notes that two devices made at the same path are taken as one until restored", () => {
    const l = log();
    const a = l.start("A", "Untitled"), b = l.start("B", "Untitled");
    l.rename("A", 100, "Untitled", "Plan", { "A-1": "Untitled" });
    assert.deepEqual(l.locate(a), live("Plan"));
    assert.deepEqual(l.locate(b), live("Plan"));
    l.restore("B", 50, { "B-1": "Untitled" }, { A: 2 });
    assert.deepEqual(l.locate(a), live("Plan"));
    assert.deepEqual(l.locate(b), live("Untitled"));
});

test("a locked note is hidden until it's restored, not deleted", () => {
    for (const time of [9, 10, 11]) {
        const l = log();
        const c = l.start("A", "x"), notes = { "A-1": "x" };
        l.lock("A", 10, "x", notes);
        l.del("B", time, notes, { A: 1 });
        assert.deepEqual(l.locate(c), locked("x"));
        // Renamed by a device that was offline
        l.rename("C", 15, "x", "y", notes, { A: 1 });
        assert.deepEqual(l.locate(c), locked("y"));
        l.restore("A", 20, { "A-1": "z" });
        l.del("D", 25, notes, { A: 2 });
        assert.deepEqual(l.locate(c), live("z"));
    }
});

test("a restore corrects whatever the logs had wrong", () => {
    const l = log();
    const c = l.start("C", "x");
    // Logged by a device that took the new note for an earlier one
    l.del("A", 100, { "C-1": "x" }, { C: 1 });
    assert.deepEqual(l.locate(c), deleted("x", 100));
    l.restore("C", 50, { "C-1": "x" }, { A: 1 });
    assert.deepEqual(l.locate(c), live("x"));
    l.del("A", 200, { "C-1": "x" }, { C: 2 });
    assert.deepEqual(l.locate(c), deleted("x", 200));
});

test("a rename isn't applied again after another device logs where the note is", () => {
    const l = log();
    const c = l.start("A", "f/n");
    // A folder was renamed there and back, and the note is only in the second
    l.rename("A", 10, "h", "f", {});
    l.rename("A", 11, "f", "h", { "A-1": "f/n" });
    assert.deepEqual(l.locate(c), live("h/n"));
    l.restore("B", 12, { "A-1": "h/n" }, { A: 1 });
    assert.deepEqual(l.locate(c), live("h/n"));
});

test("events of a newer version of the plugin are ignored", () => {
    const l = log();
    const c = l.start("A", "x");
    const event = { type: "new", device: "A", seq: 2, time: 1, seen: {}, notes: { "A-1": "y" } };
    assert.deepEqual(locateChain(c, [event]), live("x"));
});

test("looking up only the events about a note gives the same as using all", () => {
    let seed = 5;
    const r = n => (seed = (seed * 48271) % 2147483647) % n;
    const paths = ["a.md", "f/a.md", "f/b.md", "f/g/a.md", "g/a.md", "g/b.md"];
    const folders = ["f", "f/g", "g", "h"];
    for (let run = 0; run < 1500; run++) {
        const l = log(), starts = [];
        const seqs = { A: 0, B: 0 };
        for (let i = 0; i < 14; i++) {
            const device = "AB"[r(2)], other = (device == "A") ? "B" : "A";
            const seen = { [other]: r(seqs[other] + 1) };
            const time = r(1000);
            seqs[device]++;
            const notes = {};
            starts.forEach(s => { if (r(3) == 0) { notes[s.note] = paths[r(paths.length)]; } });
            const kind = r(6);
            if (kind <= 1) {
                starts.push(l.start(device, paths[r(paths.length)], seen, (starts.length && r(3) == 0) ? starts[r(starts.length)].note : undefined));
            } else if (kind == 2) {
                l.rename(device, time, ...(r(2) ? [paths[r(paths.length)], paths[r(paths.length)]] : [folders[r(4)], folders[r(4)]]), notes, seen);
            } else {
                [l.del, (d, t, n, s) => l.lock(d, t, paths[r(paths.length)], n, s), l.restore][kind - 3](device, time, notes, seen);
            }
        }
        // locate checks one against the other
        starts.forEach(s => l.locate(s));
    }
});
