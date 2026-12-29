import { recordUndoNavigationWrite } from '../stores/undoNavigationStore';

type ReplayOptions = {
    readonly replaysRecordedAction?: boolean;
};

type ProjectWriteTransaction = {
    readonly hasProjectWrites: () => boolean;
};

type HistoryReplayWrite = {
    committed(): void;
    failed(committedToStorage: boolean): void;
};

/** Captures whether a replay staged project truth, before history bookkeeping joins its transaction. */
export function captureHistoryReplayWrite(
    options: ReplayOptions | undefined,
    transaction: ProjectWriteTransaction
): HistoryReplayWrite {
    const wroteProject = options?.replaysRecordedAction === true && transaction.hasProjectWrites();
    return {
        committed(): void {
            if (wroteProject) {
                recordUndoNavigationWrite();
            }
        },
        failed(committedToStorage: boolean): void {
            if (committedToStorage && wroteProject) {
                recordUndoNavigationWrite();
            }
        },
    };
}
