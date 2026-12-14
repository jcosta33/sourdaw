import { restoreGrinderNeuralLibraryResult } from '../repositories/neuralLibraryPersistence/restoreGrinderNeuralLibrary';
import { withGrinderNeuralLibraryWriteLock } from '../services/withGrinderNeuralLibraryWriteLock';
import { grinderNeuralLibraryStore, setGrinderNeuralLibraryState } from '../stores/grinderNeuralLibraryStore';

let inFlightRestore: Promise<void> | null = null;

async function runRestore(): Promise<void> {
    await withGrinderNeuralLibraryWriteLock(async () => {
        if (grinderNeuralLibraryStore.value?.hydrated) {
            return;
        }
        setGrinderNeuralLibraryState({ loading: true, error: null, restoreError: null });
        let result: Awaited<ReturnType<typeof restoreGrinderNeuralLibraryResult>>;
        try {
            result = await restoreGrinderNeuralLibraryResult();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setGrinderNeuralLibraryState({ loading: false, error: message, restoreError: message });
            throw error;
        }

        if (!result.ok) {
            // Surface the differentiated quota / schema / permission failure instead
            // of collapsing it to an empty library, which is indistinguishable from
            // "nothing was ever imported".
            setGrinderNeuralLibraryState({
                hydrated: true,
                loading: false,
                error: result.error.message,
                restoreError: result.error.message,
                entries: [],
            });
            return;
        }

        setGrinderNeuralLibraryState({
            hydrated: true,
            loading: false,
            error: null,
            restoreError: null,
            entries: result.entries,
        });
    });
}

export function restoreGrinderNeuralLibrary(): Promise<void> {
    if (inFlightRestore) {
        return inFlightRestore;
    }
    const pending = runRestore().finally(() => {
        if (inFlightRestore === pending) {
            inFlightRestore = null;
        }
    });
    inFlightRestore = pending;
    return pending;
}
