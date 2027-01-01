import { beginUndoNavigation } from '../stores/undoNavigationStore';

type ReplayOptions = {
    readonly replaysRecordedAction?: boolean;
};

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
