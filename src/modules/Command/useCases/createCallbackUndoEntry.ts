import { type CallbackUndoEntry, type UndoSource } from '../models/UndoEntry';

type CreateCallbackUndoEntryInput = {
    label: string;
    undo: () => unknown;
    redo: () => unknown;
    source?: UndoSource;
    /** Audio buffer ids the closures can restore. See `CallbackUndoEntry`. */
    restoresBufferIds?: readonly string[];
    /** Optional sibling-replay observer hook. See `CallbackUndoEntry`. */
    prepareSiblingReplay?: () => (() => void) | undefined;
};

export function createCallbackUndoEntry({
    label,
    undo,
    redo,
    source = 'manual',
    restoresBufferIds,
    prepareSiblingReplay,
}: CreateCallbackUndoEntryInput): CallbackUndoEntry {
    const entry: CallbackUndoEntry = {
        id: `undo-${crypto.randomUUID().slice(0, 8)}`,
        kind: 'callback',
        label,
        undo,
        redo,
        timestamp: Date.now(),
        source,
    };
    if (restoresBufferIds) {
        entry.restoresBufferIds = restoresBufferIds;
    }
    if (prepareSiblingReplay) {
        entry.prepareSiblingReplay = prepareSiblingReplay;
    }
    return entry;
}
