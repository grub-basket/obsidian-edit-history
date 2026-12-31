import { DiffMatchPatch } from "diff-match-patch-ts";
// @ts-ignore: Complains about default export this way, but since jszip 3.10
// this is the recommended way
import JSZip from "jszip";
import { buildEditFilename, getEditEpoch, getEditIsDiff, isValidEditFilename, sortEdits } from "./edit-names";
import { logInfo, logWarn } from "./log";

/**
 * How much history to keep, Infinity for no limit
 */
export interface HistoryLimits {
    maxEdits: number;
    maxEditAgeMs: number;
    // Maximum compressed size in bytes of the whole chain
    maxSizeBytes: number;
}

export const NO_LIMITS: HistoryLimits = { maxEdits: Infinity, maxEditAgeMs: Infinity, maxSizeBytes: Infinity };

export interface HistoryVersion {
    // Epoch in milliseconds, whole seconds. Unique in a chain
    time: number;
    // When it was really saved, if that second was taken in the chain
    trueTime?: number;
    text: string;
}

//     - revision/edit: each individual file stored inside the zip
//       file containg a dmp patch in text form (collection of
//       contextless dmp diffs). Has a unique date and time. The
//       file stores the diff between this version and the previous
//       one and has the date at which the current version was
//       saved. First the whole version is saved verbatim without
//       diffs, when the next version comes across, then the current
//       version is diffed against the verbatim version and the
//       verbatin replaced with that diff
//
//     - diff: a version has one or more diffs (or none if the file
//       was stored verbatim).
//
//     - dmp diff: A dmp diff is context-full, it can be traversed.
//       Each diff has one DiffOp operation (delete, equal, insert)
//       with one or more lines of payload
//
//     - dmp patch: A dmp a patch is context-less, ie a set of diffs
//       that requires the file in order to be applied. Only has
//       delete and insert operations, equal has been removed so
//       they cannot be applied without the original file

/**
 * The true time of a version goes in the comment of its zip entry
 */
function trueTimeToComment(trueTime?: number | null): string | null {
    return (trueTime == null) ? null : buildEditFilename(trueTime, true);
}

/**
 * @return the patch in text form that turns one text into another, or null if
 *         there's none that does it exactly.
 *
 * diff-match-patch compares UTF-16 units, so changing an emoji for another one
 * can split it in half, and then patch_toText throws. Patches are also applied
 * by approximate matching, so check that this one gives the exact text back.
 */
function makePatch(from: string, to: string): string | null {
    const dmpobj = new DiffMatchPatch();
    try {
        // @ts-ignore: complains about missing opt_c, but
        // passing only two arguments is actually allowed by the
        // diff-match-patch API
        const patch = dmpobj.patch_toText(dmpobj.patch_make(from, to));
        return (dmpobj.patch_apply(dmpobj.patch_fromText(patch), from)[0] == to) ? patch : null;
    } catch (e) {
        logInfo("Can't store the edit as a diff, keeping it in full", e);
        return null;
    }
}

/**
 * All the stored versions of one note: the newest in full, older ones as the
 * diff to go back from the next newer version (or in full when that's smaller).
 * Only deals with the contents, where they're saved is up to the HistoryStore.
 */
export class HistoryChain {
    private constructor(
        private readonly zip: JSZip,
        // Size in bytes of the data the chain was loaded from
        readonly sizeBytes: number
    ) {}

    static empty(): HistoryChain {
        return new HistoryChain(new JSZip(), 0);
    }

    static async load(data: ArrayBuffer): Promise<HistoryChain> {
        // XXX Review perf notes at https://stuk.github.io/jszip/documentation/limitations.html
        const zip = new JSZip();
        await zip.loadAsync(data);
        return new HistoryChain(zip, data.byteLength);
    }

    /**
     * @param entries what getEditFilenames, getEditData and getEditTrueTime
     *        return for each version
     */
    static fromEditData(entries: { filename: string, data: string, trueTime?: number | null }[]): HistoryChain {
        const zip = new JSZip();
        for (const { filename, data, trueTime } of entries) {
            zip.file(filename, data, { comment: trueTimeToComment(trueTime), compression: "DEFLATE" });
        }
        return new HistoryChain(zip, 0);
    }

    /**
     * @return the names of the stored versions, most recent first
     */
    getEditFilenames(): string[] {
        let filenames: string[] = [];
        this.zip.forEach((relativePath: string) => { filenames.push(relativePath); });
        // Ignore entries that aren't well formed edit filenames so a corrupt or
        // externally tampered history file can't corrupt the purge ordering
        // (NaN epochs make the sort non deterministic) or the date rendering
        filenames = filenames.filter(isValidEditFilename);
        // jszip seems to return newest files first, but sort for robustness
        sortEdits(filenames);
        return filenames;
    }

    /**
     * @return the stored data of a version: its full text, or the patch in text
     *         form if getEditIsDiff(filename)
     */
    async getEditData(filename: string): Promise<string> {
        return await this.zip.file(filename).async("string");
    }

    /**
     * @return see HistoryVersion.trueTime, null if it's the time in the name
     */
    getEditTrueTime(filename: string): number | null {
        const comment: string | null = this.zip.file(filename).comment;
        return (comment && isValidEditFilename(comment)) ? getEditEpoch(comment) : null;
    }

    getEditCompressedSize(filename: string): number {
        // The only way of getting the file size is by accessing
        // the internal field _data
        // See https://github.com/Stuk/jszip/issues/247
        const file = this.zip.file(filename);
        // Guard against a missing entry (eg the name doesn't round trip after
        // normalization) or an unexpected JSZip internal shape, so callers in
        // the purge and calendar paths don't throw on a corrupt history file
        if ((file == null) || (file._data == null)) {
            logWarn("Unable to get compressed size for edit", filename);
            return 0;
        }
        return file._data.compressedSize;
    }

    /**
     * Rebuild the full text of every version.
     *
     * @return the versions, oldest first. Rejects if one can't be rebuilt. Note
     *         that a missing version can go unnoticed: a chain doesn't know
     *         which ones it should have, see HistoryFile for that
     */
    async getVersions(): Promise<HistoryVersion[]> {
        const dmpobj = new DiffMatchPatch();
        const versions: HistoryVersion[] = [];
        let text: string | null = null;
        for (const filename of this.getEditFilenames()) {
            const data = await this.getEditData(filename);
            if (!getEditIsDiff(filename)) {
                text = data;
            } else {
                if (text == null) {
                    throw new Error("Edit " + filename + " has no newer full version to rebuild it from");
                }
                const [patched, applied]: [string, boolean[]] = dmpobj.patch_apply(dmpobj.patch_fromText(data), text) as any;
                if (applied.includes(false)) {
                    throw new Error("Edit " + filename + " doesn't match the version after it");
                }
                text = patched;
            }
            const trueTime = this.getEditTrueTime(filename);
            versions.push({ time: getEditEpoch(filename), text: text, ...((trueTime != null) ? { trueTime } : {}) });
        }
        return versions.reverse();
    }

    /**
     * @param versions oldest first, at least one second apart, see
     *        mergeVersions
     */
    static async fromVersions(versions: HistoryVersion[]): Promise<HistoryChain> {
        const chain = HistoryChain.empty();
        for (const { time, trueTime, text } of versions) {
            if (!(await chain.addVersion(text, time, NO_LIMITS, { trueTime, keepRepeated: true }))) {
                throw new Error("Version " + buildEditFilename(time, false) + " can't follow the previous one");
            }
        }
        return chain;
    }

    /**
     * Store a new version in full, turning the previous newest one into a diff,
     * after purging the versions over the limits.
     *
     * @param options trueTime: see HistoryVersion. keepRepeated: store it even
     *        if the text is the same as in the previous version
     * @return false if there's nothing to store, in which case the chain may
     *         have been purged but shouldn't be saved
     */
    async addVersion(text: string, mtime: number, limits: HistoryLimits, options: { trueTime?: number, keepRepeated?: boolean } = {}): Promise<boolean> {
        const filenames = this.purge(limits);
        const newestTime = (filenames.length > 0) ? getEditEpoch(filenames[0]) : -Infinity;
        if (mtime < newestTime) {
            // The note was replaced with an older file, or the clock was ahead
            // before. The new version has to be the newest anyway, the others
            // are rebuilt from it
            mtime = newestTime + 1000;
        }
        const newFilename = buildEditFilename(mtime, false);

        if (filenames.length > 0) {
            // Diff the latest stored edit against the incoming file
            // data, if the chain is empty just store the incoming
            // file. If there are no stored edits, continue to store the
            // incoming one fully

            // Note it needs to store the incoming file in full and not
            // the diff because otherwise there's no way to reconstruct
            // the previous version to diff against (Obsidian calls
            // "modify" after the file has been written)

            // XXX Will this ever be used for binary files? Don't do
            //     diffs on binary files/extensions and always store
            //     fully? Show some binary diff in the modal? image
            //     diff?

            let mostRecentFilename = filenames[0];
            let mostRecentFile = this.zip.file(mostRecentFilename);

            if (getEditEpoch(mostRecentFilename) == getEditEpoch(newFilename)) {
                // Don't allow changes done at the same epoch since it
                // will get the same filename and overwrite the previous
                // version, corrupting the history. With the current
                // epoch granularity this essentially means that changes
                // have to be at least one second apart, which is almost
                // always the case unless there's a forced save.
                // XXX This could just remove the last change and update
                //     to this one?
                logInfo("Delaying entry due to colliding epochs");
                return false;
            }

            logInfo("unpacking " + mostRecentFilename);
            let prevFileData = await mostRecentFile.async("string");
            if ((text != prevFileData) || options.keepRepeated) {
                const patch = makePatch(text, prevFileData);

                // XXX Don't save the version if it has less than a
                //     given size in bytes? (but it has already done the
                //     work and the savings because of merging updates
                //     may not be that big, although at the very least
                //     it shouldn't save versions where most of it are
                //     control chars?)

                // Don't bother replacing with the diffed version if
                // the diff is larger than the original, or there's none
                if ((patch != null) && (patch.length < prevFileData.length)) {
                    // Replace the previous version with a diff wrt the
                    // newest version
                    logInfo("Removing ", mostRecentFilename);
                    this.zip.remove(mostRecentFilename);
                    // Store as a diff
                    mostRecentFilename = buildEditFilename(
                        getEditEpoch(mostRecentFilename),
                        true
                    );
                    logInfo("Storing ", mostRecentFilename, " with date ",
                        mostRecentFile.date, " timestamp ", mostRecentFile.extendedTimestamp);
                    // XXX Investigate why there's no need to undo
                    //     the UTC offset here:
                    //     - Javascript UTC dates are stored as is
                    //       in the zip object metadata
                    //     - To prevent bad dates
                    //
                    await this.zip.file(mostRecentFilename, patch,
                        { date: mostRecentFile.date, comment: mostRecentFile.comment, compression:"DEFLATE" });
                }
            } else {
                logInfo("No changes detected, ignoring");
                return false;
            }
        }

        // Store the newest version in full

        // jszip stores dates in UTC but the zip standard and zip tools
        // expect the date in local times (DOS times). Also, note that
        // dates in zip are only accurate to even seconds because DOS
        // times only use 16 bytes, which can only fit 5 bits for
        // seconds.

        // If we want tools (explorer, total commander...) to display
        // the right date, we could store the local date by providing
        // jszip with the UTC offset undone:
        //     dateWithOffset = new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60000);
        // But it has limited use since those tools won't show the right
        // date across timezones or DST changes, eg a file in a zip
        // saved before DST with time 10.30 will be displayed with time
        // 9.30 after DST. 

        // see https://github.com/Stuk/jszip/issues/369
        // see https://github.com/Stuk/jszip/blob/master/lib/reader/DataReader.js#L113
        // see https://opensource.apple.com/source/zip/zip-6/unzip/unzip/proginfo/extra.fld
        // see https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
        let dateWithOffset = new Date(mtime - new Date().getTimezoneOffset() * 60000);
        logInfo("Storing", newFilename, " with date", dateWithOffset);
        this.zip.file(newFilename, text, { date: dateWithOffset, comment: trueTimeToComment(options.trueTime), compression:"DEFLATE" });
        return true;
    }

    async toData(): Promise<ArrayBuffer> {
        return await this.zip.generateAsync({type: "arraybuffer", compression: "DEFLATE"});
    }

    /**
     * Remove the versions over the limits, oldest first, leaving room for one
     * incoming version.
     *
     * @return the names of the versions left, most recent first
     */
    private purge(limits: HistoryLimits): string[] {
        const filepaths = this.getEditFilenames();
        let todayUTC = new Date().getTime();
        let zipFileSize = this.sizeBytes;
        while (filepaths.length > 0) {
            let purge = false;
            // Note entries are purged last entry first
            let filepath = filepaths[filepaths.length-1];
            // Note there's a new edit incoming, so check max number of
            // edits for equality too
            if (filepaths.length >= limits.maxEdits) {
                logInfo("Will purge entry", filepath, "over max count", 
                    filepaths.length, ">", limits.maxEdits)
                purge = true;
            }
            let filepathAgeMs = todayUTC - getEditEpoch(filepath);
            if (filepathAgeMs > limits.maxEditAgeMs) {
                logInfo("Will purge entry", filepath, "over max age", 
                    filepathAgeMs * 1000, ">", limits.maxEditAgeMs * 1000);
                purge = true;
            }
            if (zipFileSize > limits.maxSizeBytes) {
                logInfo("Will purge entry", filepath, "over max size", 
                    zipFileSize, ">", limits.maxSizeBytes);
                // XXX Instead of just purging this could do something
                //     smarter like merging entries which could also
                //     decrease the history file size?
                purge = true;
                zipFileSize -= this.getEditCompressedSize(filepath);
            }
            if (!purge) {
                // Entries are purged from the end, loop can exit if
                // this entry is not purged
                break;
            }
            logInfo("Purging entry", filepath);
            filepaths.pop();
            this.zip.remove(filepath);
        }
        return filepaths;
    }
}
