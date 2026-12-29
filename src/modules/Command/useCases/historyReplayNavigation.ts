import { beginUndoNavigation, recordUndoNavigationWrite } from '../stores/undoNavigationStore';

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

export function withHistoryReplayNavigation<Action>(
    execute: (action: Action, options?: ReplayOptions) => Promise<void>
): (action: Action, options?: ReplayOptions) => Promise<void> {
    return async (action, options) => {
        if (options?.replaysRecordedAction !== true) {
            return execute(action, options);
        }
        const endNavigation = beginUndoNavigation();
        try {
            return await execute(action, options);
        } finally {
            endNavigation();
        }
    };
}
