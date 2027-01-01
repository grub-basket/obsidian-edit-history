/**
 * What happened to the notes, as logged by each device in its own event log.
 * Chains keep the path they were started with, and every device works out where
 * they are now from the logs of all the devices. That way no device ever has to
 * update the files of another one, which may be offline or gone for good.
 */
export type HistoryEvent = LogPosition & EventBody & {
    // Epoch in milliseconds by the clock of the device
    time: number;
};

/**
 * What happened, without who logged it and when
 */
export type EventBody = {
    // The notes it happened to, by id, with the path each one had. For restore,
    // the path it has now. Paths get reused, so this is what tells a note from
    // others that were at the same path. Notes the device had no history of yet
    // are missing
    notes: Record<string, string>;
} & (
    // Also of folders, meaning everything inside
    { type: "rename", from: string, to: string } |
    // isGuess: it wasn't deleted in the app, it just isn't there. It may have
    // been moved
    { type: "delete", isGuess?: true } |
    // The note was locked, taking its history with it. captured has, for each
    // chain id, the name of the newest version that was taken: each device
    // removes those from its own files, and keeps any it hadn't synced by then
    { type: "lock", path: string, captured: Record<string, string> } |
    // The note is there, whatever was logged before: it was unlocked, or a
    // device saw that the logs had it wrong
    { type: "restore" }
);

/**
 * When something happened, told by what was known at that point, so it doesn't
 * rely on the clocks of different devices agreeing. Times are only used to
 * order events of devices that hadn't heard from each other.
 */
export interface LogPosition {
    // The device, and a number that grows with everything it logs, starting at
    // 1. A device that lost its log has to take a new id, not start over
    device: string;
    seq: number;
    // For each other device, the newest seq that had arrived from it
    seen: Record<string, number>;
}

/**
 * How a chain started
 */
export interface ChainStart extends LogPosition {
    // The id of the note: the one of its first chain. Another device, or the
    // same one in another file, starts more chains for the same note
    note: string;
    path: string;
}

export interface ChainLocation {
    path: string;
    // When the note was deleted, null if it wasn't
    deletedAt: number | null;
    // Only if it was deleted: no device saw it, see EventBody
    isGuess?: true;
    locked: boolean;
}

/**
 * @return an id for what was logged there, unique across devices
 */
export function getLogId({ device, seq }: { device: string, seq: number }): string {
    return device + "-" + seq;
}

/**
 * @return true if a was logged knowing about the entry with that id
 */
function knewAboutId(a: LogPosition, id: string): boolean {
    const i = id.lastIndexOf("-");
    const device = id.slice(0, i);
    const seq = Number(id.slice(i + 1));
    return (a.device == device) ? (a.seq >= seq) : (seq <= (a.seen[device] ?? 0));
}

function isGuess(event: HistoryEvent): boolean {
    return (event.type == "delete") && (event.isGuess == true);
}

export function movePath(path: string, from: string, to: string): string | null {
    if (path == from) {
        return to;
    }
    return path.startsWith(from + "/") ? to + path.slice(from.length) : null;
}

function isInside(path: string, folderOrFile: string): boolean {
    return (path == folderOrFile) || path.startsWith(folderOrFile + "/");
}

/**
 * @return true if a was logged knowing about b
 */
function knewAbout(a: LogPosition, b: LogPosition): boolean {
    return (a.device == b.device) ? (a.seq > b.seq) : (b.seq <= (a.seen[b.device] ?? 0));
}

/**
 * Put the events of all the devices in one order, the same on every device: an
 * event always goes after the ones it knew about, and otherwise by time.
 */
export function sortEvents(events: HistoryEvent[]): HistoryEvent[] {
    const logs = new Map<string, HistoryEvent[]>();
    for (const event of events) {
        const log = logs.get(event.device);
        if (log == undefined) {
            logs.set(event.device, [event]);
        } else {
            log.push(event);
        }
    }
    const pending = Array.from(logs.values());
    pending.forEach(log => log.sort((a, b) => a.seq - b.seq));
    const sorted: HistoryEvent[] = [];
    const next = pending.map(() => 0);
    const isEarlier = (a: HistoryEvent, b: HistoryEvent) =>
        (a.time != b.time) ? (a.time < b.time) : (a.device < b.device);
    while (sorted.length < events.length) {
        const heads = pending.map((log, i) => log[next[i]]).filter(event => event != undefined);
        const ready = heads.filter(event => !heads.some(other => (other != event) && knewAbout(event, other)));
        // There's always one ready unless the logs are damaged
        const event = (ready.length > 0 ? ready : heads).reduce((a, b) => isEarlier(b, a) ? b : a);
        next[pending.findIndex((log, i) => log[next[i]] == event)]++;
        sorted.push(event);
    }
    return sorted;
}

/**
 * Work out where the note of a chain is now.
 *
 * An event is about the note if it names it. If it doesn't, the device may just
 * not have known about the note, or about its last rename. Then the path is all
 * there is to go by.
 *
 * When a note is renamed or locked, the devices it syncs to only see the file
 * going away, and can log it as deleted. So a delete only counts if the device
 * knew about everything that had happened to the note, and it was at the path
 * where the note is.
 *
 * This can still be wrong:
 * - If devices that hadn't heard from each other each had a note at the same
 *   path. Two new notes look just like one that both edited, and it's taken as
 *   one: what one device did to its note applies to the other too.
 * - If the logs and the notes don't sync in step, eg a rename can be missed.
 * - Two chains of a note can differ on whether it's deleted, if one was started
 *   without knowing about the delete.
 *
 * So the answer is only good for choosing what to show. Before removing
 * any history check it against the actual notes, and log a restore when they
 * disagree.
 *
 * @param events all the events, from sortEvents
 */
export function locateChain(start: ChainStart, events: HistoryEvent[]): ChainLocation {
    let path = start.path;
    let locked = false;
    // The events that affected the note, other than deletes
    const applied: HistoryEvent[] = [];
    const deletes: HistoryEvent[] = [];

    const isUnawareMatch = (event: HistoryEvent): boolean => {
        const at = (event.type == "rename") ? event.from : (event.type == "lock") ? event.path : null;
        if (locked || (at == null) || !((event.type == "rename") ? isInside(path, at) : (path == at))) {
            return false;
        }
        const last = applied[applied.length - 1];
        if ((last != undefined) && (knewAbout(last, event) || (knewAbout(event, last) && (last.notes[start.note] != undefined)))) {
            return false;
        }
        // One that names the note has it right about all it knew of
        if (applied.some(other => (other.notes[start.note] != undefined) && knewAbout(other, event))) {
            return false;
        }
        if (((last == undefined) || knewAbout(event, last)) && knewAboutId(event, start.note)) {
            return false;
        }
        // If it names another note at that path, and this one was started
        // knowing about that one, then they're different notes
        return !Object.keys(event.notes).some(id => (event.notes[id] == path) && knewAboutId(start, id));
    };

    const pending: HistoryEvent[] = [];
    for (const event of events) {
        // What was known when starting the chain is already in its path
        if (!knewAbout(start, event)) {
            if (event.type != "delete") {
                pending.push(event);
            } else if ((event.notes[start.note] != undefined) && knewAbout(event, start)) {
                deletes.push(event);
            }
        }
    }
    for (;;) {
        // Start over each time: with clocks apart, a rename can be sorted
        // before the one that gave the note the path it was renamed from
        const i = pending.findIndex(event => (event.notes[start.note] != undefined) || isUnawareMatch(event));
        if (i < 0) {
            break;
        }
        const [event] = pending.splice(i, 1);
        const at = event.notes[start.note] ?? path;
        if (event.type == "rename") {
            path = movePath(at, event.from, event.to) ?? path;
        } else if (event.type == "lock") {
            path = at;
            locked = true;
        } else if (event.type == "restore") {
            path = at;
            locked = false;
        }
        applied.push(event);
    }
    const valid = locked ? [] : deletes.filter(event => (event.notes[start.note] == path) && applied.every(other => knewAbout(event, other)));
    const del = valid.find(event => !isGuess(event)) ?? valid[0];
    return { path, deletedAt: (del != undefined) ? del.time : null, ...((del != undefined) && isGuess(del) ? { isGuess: true } : {}), locked };
}

export type MovedFile = { mtime: number, size: number };

/**
 * Logs can sync before what they're about. Then a file kept with a note, at the
 * path of that note, can still be the one of a note that another device renamed
 * or deleted, even if there's a new note there.
 *
 * @param path the path of the note
 * @param events all the events, from sortEvents
 * @param device the id of this device, whose own changes are already done
 * @param getFile returns the file kept with the note at a path, null if it or
 *        the note isn't there
 * @return true if it seems so. When it can't be told it's true too, eg if the
 *         note that was there before had no such file. That device can tell
 */
export function isMovePending(path: string, events: HistoryEvent[], device: string | null, getFile: (path: string) => MovedFile | null,
    visited: string[] = []): boolean {
    const file = getFile(path);
    if ((file == null) || visited.includes(path)) {
        // Notes that swapped names look the same before and after
        return true;
    }
    return events.some((event, i) => {
        if ((event.device == device) || (event.time <= file.mtime)) {
            return false;
        }
        const to = (event.type == "rename") ? movePath(path, event.from, event.to) : null;
        if ((to == null) && !((event.type == "delete") && isNamed(path, event))) {
            return false;
        }
        const current = followMove(path, to, events.slice(i + 1), device);
        if (current == path) {
            return false;
        }
        // If there's one where it went, and it's the right one, it's done. The
        // new one can sync before the old one goes away
        const moved = (current == null) ? null : getFile(current);
        return (current == null) || (moved == null) || ((moved.mtime == file.mtime) && (moved.size == file.size)) ||
            isMovePending(current, events, device, getFile, [...visited, path]);
    });
}

function isNamed(path: string, event: HistoryEvent): boolean {
    return Object.values(event.notes).includes(path);
}

/**
 * @param path where a note was
 * @param to where another device moved it, null if it deleted it
 * @param events what came next
 * @return where it is for the other device, null if deleted. The same path if
 *         it's back, or if this device has moved another one there
 */
function followMove(path: string, to: string | null, events: HistoryEvent[], device: string | null): string | null {
    let current = to;
    for (const event of events) {
        if (event.type == "rename") {
            current = (current == null) ? null : (movePath(current, event.from, event.to) ?? current);
            if ((event.device == device) && (movePath(path, event.to, event.from) != null)) {
                return path;
            }
        } else if ((event.type == "restore") && isNamed(path, event)) {
            return path;
        } else if ((event.type == "delete") && (current != null) && isNamed(current, event)) {
            current = null;
        }
        if (current == path) {
            return path;
        }
    }
    return current;
}

/**
 * Locates chains without going through all the events for each one, there can
 * be thousands of both.
 */
export class EventIndex {
    // The position of each event in the order of sortEvents
    private readonly order = new Map<HistoryEvent, number>();
    private readonly byNote = new Map<string, HistoryEvent[]>();
    // Renames and locks, by the path they're about
    private readonly byPath = new Map<string, HistoryEvent[]>();
    private readonly sorted: HistoryEvent[];

    constructor(events: HistoryEvent[]) {
        this.sorted = sortEvents(events);
        const add = (map: Map<string, HistoryEvent[]>, key: string, event: HistoryEvent) => {
            const list = map.get(key);
            if (list == undefined) {
                map.set(key, [event]);
            } else {
                list.push(event);
            }
        };
        this.sorted.forEach((event, i) => {
            this.order.set(event, i);
            Object.keys(event.notes).forEach(note => add(this.byNote, note, event));
            if (event.type == "rename") {
                add(this.byPath, event.from, event);
            } else if (event.type == "lock") {
                add(this.byPath, event.path, event);
            }
        });
    }

    /**
     * @return the same as locateChain with all the events
     */
    locate(start: ChainStart): ChainLocation {
        return locateChain(start, this.getRelevant(start));
    }

    /**
     * @return true if the note may have been locked or renamed without being
     *         told apart from another one: a lock at any of the paths it had,
     *         or a rename by a device that didn't have its history
     */
    isDoubtful(starts: ChainStart[]): boolean {
        return starts.some(start => this.getRelevant(start).some(event => (event.type == "lock") ||
            ((event.type == "rename") && (event.notes[start.note] == undefined) && !knewAbout(event, start) && !knewAbout(start, event))));
    }

    /**
     * @return the events that name the note or are about any path it may have
     *         had, at least. Sorted
     */
    private getRelevant(start: ChainStart): HistoryEvent[] {
        const named = this.byNote.get(start.note) ?? [];
        const relevant = new Set(named);
        const paths = new Set([start.path]);
        for (const event of named) {
            const at = event.notes[start.note];
            paths.add(at);
            if (event.type == "rename") {
                paths.add(movePath(at, event.from, event.to) ?? at);
            }
        }
        // Note the set grows while going through it
        for (const path of paths) {
            if (paths.size > 200) {
                // Renames in circles can make up endless paths
                return this.sorted;
            }
            for (let i = path.length; i > 0; i = path.lastIndexOf("/", i - 1)) {
                for (const event of this.byPath.get(path.slice(0, i)) ?? []) {
                    relevant.add(event);
                    if (event.type == "rename") {
                        paths.add(event.to + path.slice(i));
                    }
                }
            }
        }
        return Array.from(relevant).sort((a, b) => this.order.get(a)! - this.order.get(b)!);
    }
}
