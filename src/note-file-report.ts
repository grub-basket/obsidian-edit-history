import { NoteFileResult, NoteFileState } from "./note-file-import";

// How many paths to name, the rest are only in the developer console
const MAX_PATHS = 5;

export function countFiles(count: number): string {
    return count + " file" + ((count == 1) ? "" : "s");
}

/**
 * @param error why it stopped before the end, null if it didn't
 * @return what to tell the user about the history files of earlier versions, a
 *         paragraph each
 */
export function describeNoteFiles(results: NoteFileResult[], error: string | null): string[] {
    const withState = (state: NoteFileState) => results.filter(result => result.state == state);
    const messages: string[] = [];
    const isOnlyOver = ({ versions, overLimits }: NoteFileResult) => versions == overLimits;
    const addCount = (count: number, message: string) => {
        if (count > 0) {
            messages.push(countFiles(count) + " " + message + ".");
        }
    };
    const add = (state: NoteFileState, message: string, showPaths = false) => {
        const found = withState(state);
        if (found.length == 0) {
            return;
        }
        const paths = found.slice(0, MAX_PATHS).map(({ path }) => path).join(", ");
        const more = (found.length > MAX_PATHS) ? " and more. The whole list is in the developer console" : "";
        messages.push(countFiles(found.length) + " " + message + (showPaths ? ": " + paths + more : "") + ".");
    };
    // There's nothing to import from the ones that only have edits over the limits
    const done = results.filter(({ state }) => ["imported", "removed", "notRemoved"].includes(state));
    const numVersions = done.reduce((sum, { versions, overLimits }) => sum + versions - overLimits, 0);
    add("removed", "removed");
    const numOnlyOver = withState("imported").filter(isOnlyOver).length;
    addCount(withState("imported").length - numOnlyOver, "imported and checked");
    addCount(numOnlyOver, "with nothing to import, all " + ((numOnlyOver == 1) ? "its" : "their") + " edits are over the limits in the settings");
    add("notRemoved", "imported, but couldn't be removed", true);
    if (numVersions > 0) {
        messages.push("They have " + numVersions + " edit" + ((numVersions == 1) ? "" : "s") + ", all found in the new history.");
    }
    const countOver = (list: NoteFileResult[]) => list.reduce((sum, { overLimits }) => sum + overLimits, 0);
    const numGone = countOver(withState("removed"));
    if (numGone > 0) {
        messages.push(numGone + " older edit" + ((numGone == 1) ? " was" : "s were") + " over the limits in the settings, and went away with the old files.");
    }
    const numOver = countOver(done) - numGone;
    if (numOver > 0) {
        messages.push(numOver + " older edit" + ((numOver == 1) ? " is" : "s are") + " over the limits in the settings, so " +
            ((numOver == 1) ? "it's" : "they're") + " only in the old files. To keep " + ((numOver == 1) ? "it" : "them") +
            ", raise the limits and import again before removing the old files.");
    }
    add("pending", "not imported yet");
    add("noNote", "left alone because the note isn't in the vault, or it can't be told which one it is", true);
    add("unreadable", "left alone because of damage", true);
    add("noteUnreadable", "not imported because the note can't be read now", true);
    add("noteMoving", "not imported because another device renamed or deleted the note, and that hasn't synced yet (if it has, import on that device instead)", true);
    add("gone", "moved or deleted in the meantime");
    if (error != null) {
        messages.push("It stopped before the end: " + error + ". What was done until then is fine, and you can try again. If it keeps happening, restart Obsidian.");
    }
    return (messages.length > 0) ? messages : ["There are no old history files."];
}
