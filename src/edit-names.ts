// Names of the versions inside a history file: the UTC epoch in seconds of the
// edit in base 36, ending in "$" if the version is stored in full rather than
// as a diff.

/**
 * @return true if the zip entry name is a well formed edit filename, ie a
 *         base36 UTC epoch optionally ending in "$" for full entries. Entry
 *         names come from the (possibly externally synced or corrupt) edit
 *         history file, validate them before parsing so a bad name can't
 *         inject a NaN epoch into sorting, purging, or the calendar.
 */
export function isValidEditFilename(editFilename: string): boolean {
    return /^[0-9a-z]+\$?$/.test(editFilename) && Number.isFinite(getEditEpoch(editFilename));
}

export function getEditEpoch(editFilename: string): number {
    return parseInt(editFilename, 36) * 1000;
}

export function getEditDate(editFilename: string): Date {
    return new Date(getEditEpoch(editFilename));
}

export function getEditLocalDateStr(editFilename: string): string {
    return getEditDate(editFilename).toLocaleString();
}

export function getEditFileTime(editFilename: string): number {
    // Note this ignores the hh:mm:ss part of the time
    let d = getEditDate(editFilename);
    d = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const t = d.getTime();
    return t;
}

export function getEditIsDiff(editFilename: string): boolean {
    return !editFilename.endsWith("$");
}

export function buildEditFilename(mtime: number, isDiff: boolean): string {
    const utcepoch = Math.floor(mtime / 1000);
    const editFilename = utcepoch.toString(36) + (isDiff ? "" : "$"); 
    return editFilename;
}

/**
 * Sort in place
 */
export function sortEdits(filenames: string[], descending: boolean = true) {
    const i = descending ? 1 : -1; 
    // Note this cannot do straight alphabetical sort on the base-36 encoded
    // epochs since theoretically strings could be different lengths, convert
    // to epoch before sorting
    // XXX Could do .length plus < checks, though, removing trailing $ when
    //     necessary)
    filenames.sort((a,b) => i * (getEditEpoch(b) - getEditEpoch(a)));
}
