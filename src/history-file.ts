// @ts-ignore: Complains about default export this way, but since jszip 3.10
// this is the recommended way
import JSZip from "jszip";
import { HistoryChain } from "./history-chain";
import { ChainStart, getLogId } from "./history-events";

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
 * A file holding the history of many notes. A zip with an "<id>/<edit name>"
 * entry per version, and an index with the start and the versions of each chain.
 * Every chain can be read without any other file.
 *
 * Damaged files are refused rather than read in part, so what's missing isn't
 * lost for good the next time the file is saved.
 */
export class HistoryFile {
    // By chain id, the getLogId of its start
    readonly chains = new Map<string, StoredChain>();

    add(stored: StoredChain) {
        this.chains.set(getLogId(stored.start), stored);
    }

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
        let numEntries = 1;
        for (const { start, edits } of index.chains as IndexChain[]) {
            const id = getLogId(start);
            const entries = [];
            for (const { filename, trueTime } of edits) {
                const entry = zip.file(id + "/" + filename);
                if (entry == null) {
                    throw new Error("Damaged history file: " + id + "/" + filename + " is missing");
                }
                entries.push({ filename, trueTime, data: await entry.async("string") });
            }
            numEntries += edits.length;
            file.add({ start, chain: HistoryChain.fromEditData(entries) });
        }
        if (Object.keys(zip.files).length != numEntries) {
            throw new Error("Damaged history file: it has entries missing from the index");
        }
        return file;
    }

    async toData(): Promise<ArrayBuffer> {
        const zip = new JSZip();
        const chains: IndexChain[] = [];
        for (const [id, { start, chain }] of Array.from(this.chains)) {
            const edits = chain.getEditFilenames();
            chains.push({ start, edits: edits.map(filename => ({ filename, trueTime: chain.getEditTrueTime(filename) ?? undefined })) });
            for (const filename of edits) {
                zip.file(id + "/" + filename, await chain.getEditData(filename), { createFolders: false });
            }
        }
        zip.file(INDEX_FILENAME, JSON.stringify({ version: FORMAT_VERSION, chains }));
        return await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    }
}
