import { getEditIsDiff } from "./edit-names";
import { HistoryChain, HistoryVersion } from "./history-chain";

/**
 * Merge the versions of the same note coming from several places.
 *
 * - The same version found in several places shows once.
 * - Different texts saved in the same second are all kept, moving the later
 *   ones forward to the next free second, since versions are named by second.
 *   They keep their true time, so merging the result again changes nothing.
 * - A text can follow itself, eg if two devices saved it at different times.
 *   Those are kept, since a version found later may go in between.
 *
 * @return oldest first, the same whatever the order or the steps of the merge
 */
export function mergeVersions(lists: HistoryVersion[][]): HistoryVersion[] {
    const all = ([] as HistoryVersion[]).concat(...lists)
        .map(({ time, trueTime, text }) => ({ savedAt: trueTime ?? time, text }))
        .sort((a, b) => (a.savedAt - b.savedAt) || ((a.text < b.text) ? -1 : (a.text > b.text) ? 1 : 0));
    const merged: HistoryVersion[] = [];
    let last: { savedAt: number, text: string } | null = null;
    for (const version of all) {
        const { savedAt, text } = version;
        if ((last != null) && (last.savedAt == savedAt) && (last.text == text)) {
            continue;
        }
        const time = (merged.length > 0) ? Math.max(savedAt, merged[merged.length - 1].time + 1000) : savedAt;
        merged.push((time == savedAt) ? { time, text } : { time, trueTime: savedAt, text });
        last = version;
    }
    return merged;
}

/**
 * @return the versions without the ones that change nothing
 */
export function dropRepeated(versions: HistoryVersion[]): HistoryVersion[] {
    return versions.filter(({ text }, i) => (i == 0) || (text != versions[i - 1].text));
}

async function hasRepeated(chain: HistoryChain): Promise<boolean> {
    let numEmpty = 0;
    for (const filename of chain.getEditFilenames()) {
        // The diff between two equal texts is empty. An empty text is always
        // kept in full, in that case two may not be together but could be
        if (((await chain.getEditData(filename)) == "") && (getEditIsDiff(filename) || (++numEmpty > 1))) {
            return true;
        }
    }
    return false;
}

/**
 * Merge chains of the same note into one to look at, without repeated versions.
 *
 * @param onDamaged called with each version that can't be rebuilt, they're left
 *        out
 */
export async function mergeChains(chains: HistoryChain[], onDamaged: (error: unknown) => void): Promise<HistoryChain | null> {
    if ((chains.length == 0) || ((chains.length == 1) && !(await hasRepeated(chains[0])))) {
        // Nothing to merge, don't rebuild and diff every version again
        return chains[0] ?? null;
    }
    const lists: HistoryVersion[][] = [];
    for (const chain of chains) {
        lists.push(await chain.getVersions(onDamaged));
    }
    const merged = await HistoryChain.fromVersions(dropRepeated(mergeVersions(lists)));
    // Load it back so the compressed sizes are known
    return await HistoryChain.load(await merged.toData());
}
