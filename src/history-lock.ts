import { getEditEpoch } from "./edit-names";
import { HistoryChain, HistoryVersion } from "./history-chain";
import { HistoryEvent } from "./history-events";
import { logWarn } from "./log";

/**
 * When a note is locked its history goes with it, in a file next to the note
 * like the ones of earlier versions. The comment of the zip tells them apart.
 */
const COMMENT_START = "edit-history-locked:";
const MAX_COMMENT_SIZE = 65535;

/**
 * What the file of a locked note knows that may not be anywhere else, or not
 * have synced yet, when it's unlocked
 */
export interface LockInfo {
    // The ids of the note, it can have several
    notes: string[];
    // As in the lock event, with what was captured by any earlier lock of the
    // note. What's there is being removed from everywhere, so it can't be taken
    // as saved
    captured: Record<string, string>;
    // The ids of the lock events. More than one if it was locked again before
    // it was taken in
    locks: string[];
}

export async function packHistory(versions: HistoryVersion[], info: LockInfo): Promise<ArrayBuffer> {
    let comment = COMMENT_START + JSON.stringify(info);
    if (comment.length > MAX_COMMENT_SIZE) {
        // Zips don't allow more. It's in the log too
        logWarn("The note has too many chains to list them in its history file", info.notes);
        comment = COMMENT_START + JSON.stringify({ ...info, captured: {} });
    }
    return await (await HistoryChain.fromVersions(versions)).toData(comment);
}

/**
 * @return null if the file isn't from locking a note
 */
export function getLockInfo(chain: HistoryChain): LockInfo | null {
    const comment = chain.getComment();
    if (!comment.startsWith(COMMENT_START)) {
        return null;
    }
    const { notes, captured, locks } = JSON.parse(comment.slice(COMMENT_START.length));
    return { notes, captured, locks };
}

/**
 * @return the newest version of each chain in any of them
 */
export function mergeCaptured(all: Record<string, string>[]): Record<string, string> {
    const merged: Record<string, string> = {};
    for (const captured of all) {
        for (const id of Object.keys(captured)) {
            if ((merged[id] == undefined) || (getEditEpoch(captured[id]) > getEditEpoch(merged[id]))) {
                merged[id] = captured[id];
            }
        }
    }
    return merged;
}

/**
 * @return what was locked with any note, as far as it's known here
 */
export function getCaptured(events: HistoryEvent[]): Record<string, string> {
    return mergeCaptured(events.map(event => (event.type == "lock") ? event.captured : {}));
}
