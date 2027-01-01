/**
 * What other plugins can use, as app.plugins.plugins["edit-history"].api
 */
export interface EditHistoryApi {
    // Changes if something here stops working as it did
    version: 1;

    /**
     * Has to be used to encrypt notes or other files, or their history stays
     * readable. First it puts the history of each one in a file next to it, with
     * the same name and ".edtz" at the end, and removes it from the history
     * files of this device. Other devices do the same once they sync.
     * The task then has to encrypt that file too and delete it, and put it back
     * next to the note when it's decrypted. From there it's taken in by itself.
     *
     * No history is saved while the task runs. If it leaves a note where it
     * was, its history is taken in again. Don't call this again inside the
     * task, it would wait forever.
     *
     * @param paths the files to encrypt, without the folders. Ones without
     *        history get no file
     * @param task starts once the files are there
     * @return what the task returns. Rejects without running it if the history
     *         of any can't be taken out, with a message for the user
     */
    lock<T>(paths: string[], task: () => Promise<T>): Promise<T>;
}
