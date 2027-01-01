// @ts-ignore: Complains about default export this way, but since jszip 3.10
// this is the recommended way
import JSZip from "jszip";
import { HistoryChain } from "./history-chain";
import { ChainStart, getLogId, HistoryEvent } from "./history-events";

export const HISTORY_FILE_EXT = ".edth";

const INDEX_FILENAME = "index.json";
const FORMAT_VERSION = 1;

interface IndexChain {
    start: ChainStart;
    edits: { filename: string, trueTime?: number }[];
}

/**
 * A run of versions of one note inside a history file. Its start is never
 * updated: where the note is now comes from the history events, see locateChain
 */
export interface StoredChain {
    start: ChainStart;
    chain: HistoryChain;
}

/**
 * Who saved a history file and what else there was then, to tell whether all
 * the files of a device have arrived.
 */
export interface FileInfo {
    device: string;
    // Different each time a file is saved
    token: string;
    // The last number the device had used, for a chain or an event
    seq: number;
    // In the files with versions, the last number used for an event, and the
    // names of the other files with versions there were
    lastEvent?: number;
    others?: string[];
    // In the file for events, the last number used for a chain, and the last
    // one that may be in use without this file having been saved again
    lastChain?: number;
    reserved?: number;
}

/**
 * A file holding the history of many notes. A zip with an "<id>/<edit name>"
 * entry per version, and an index with the start and the versions of each chain.
 * Every chain can be read without any other file. Can also hold events.
 *
 * Damaged files are refused rather than read in part, so what's missing isn't
 * lost for good the next time the file is saved.
 */
export class HistoryFile {
    // By chain id, the getLogId of its start
    readonly chains = new Map<string, StoredChain>();
    events: HistoryEvent[] = [];
    info: FileInfo | null = null;

    add(stored: StoredChain) {
        this.chains.set(getLogId(stored.start), stored);
    }

    /**
     * @return a file with the same chains, to change without changing this one.
     *         Copy the chains to change too
     */
    copy(): HistoryFile {
        const file = new HistoryFile();
        this.chains.forEach(stored => file.add(stored));
        file.events = this.events.slice();
        return file;
    }

    /**
     * The versions are only uncompressed when needed, so a loaded file takes
     * about the same memory as on disk
     */
    static async load(data: ArrayBuffer): Promise<HistoryFile> {
        const zip = new JSZip();
        await zip.loadAsync(data, { checkCRC32: true });
        const indexEntry = zip.file(INDEX_FILENAME);
        if (indexEntry == null) {
            throw new Error("Not a history file: it has no index");
        }
        const index = JSON.parse(await indexEntry.async("string"));
        if (index.version !== FORMAT_VERSION) {
            throw new Error("Unknown history file version " + index.version);
        }
        const file = new HistoryFile();
        file.events = index.events ?? [];
        file.info = index.info ?? null;
        let numEntries = 1;
        for (const { start, edits } of index.chains as IndexChain[]) {
            const id = getLogId(start);
            const entries = [];
            for (const { filename, trueTime } of edits) {
                const entry = zip.file(id + "/" + filename);
                if (entry == null) {
                    throw new Error("Damaged history file: " + id + "/" + filename + " is missing");
                }
                entries.push({ filename, trueTime, entry });
            }
            numEntries += edits.length;
            file.add({ start, chain: HistoryChain.fromEntries(entries) });
        }
        if (Object.keys(zip.files).length != numEntries) {
            throw new Error("Damaged history file: it has entries missing from the index");
        }
        return file;
    }

    async toData(): Promise<ArrayBuffer> {
        const zip = new JSZip();
        const chains: IndexChain[] = [];
        this.chains.forEach(({ start, chain }, id) => {
            const edits = chain.getEditFilenames();
            chains.push({ start, edits: edits.map(filename => ({ filename, trueTime: chain.getEditTrueTime(filename) ?? undefined })) });
            // Versions loaded from a file aren't compressed again
            edits.forEach(filename => { zip.files[id + "/" + filename] = chain.getEntry(filename); });
        });
        zip.file(INDEX_FILENAME, JSON.stringify({
            version: FORMAT_VERSION,
            info: this.info ?? undefined,
            events: (this.events.length > 0) ? this.events : undefined,
            chains
        }));
        return await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    }
}
