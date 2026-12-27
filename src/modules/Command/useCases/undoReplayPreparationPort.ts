import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { AppActionBlockedError } from '../errors/AppActionExecutionError';
import { type UndoEntry } from '../models/UndoEntry';
import { getUndoHistoryEpoch } from '../stores/undoHistoryEpoch';
import { undoStore } from '../stores/undoStore';

/**
 * What one preparation produced: readied resources and the release to run
 * once the replay has applied or failed, or a refusal naming why the replay
 * must not run at all.
 */
type UndoReplayPreparation =
    | { readonly status: 'ready'; readonly release: () => void }
    | { readonly status: 'refused'; readonly reason: string };

/**
 * Readies what a replay needs before it runs. `entries` are the undo entries
 * the replay applies; `actions` are actions it applies that no undo entry
 * carries any longer, such as an action history revert's retained inverse. It
 * answers `null` when the replay needs nothing readied, so the replay starts
 * at once.
 */
type UndoReplayPreparationProvider = (
    entries: readonly UndoEntry[],
    actions: readonly AppAction[]
) => Promise<UndoReplayPreparation> | null;

let provider: UndoReplayPreparationProvider | null = null;

/**
 * Seam for resources an undo or redo replay needs and the history does not
 * keep live: the audio cache does not hold a buffer only the history names
 * once its PCM is durably stored, and after a reload it holds none of them, so
 * before an entry's inverse or redo runs the provider makes that buffer
 * resident and holds it until the replay settles, or refuses the replay when
 * it cannot. Command must not import the modules that own those resources, so
 * the composition root injects the provider. A replay that runs before
 * `initAudioBufferCacheAccess()` in `src/app/initAudioBufferCacheAccess.ts`
 * fills it throws: a replay that skipped its preparation would restore a clip
 * whose buffer is missing.
 */
export const undoReplayPreparationPort = {
    setProvider(next: UndoReplayPreparationProvider): void {
        provider = next;
    },
};

/** What one replay applies: the undo entries it runs, and any actions it runs
 * that no undo entry carries any longer, such as an action history revert's
 * retained inverse, which outlives the undo entry it came from. */
type UndoReplaySubjects = {
    readonly entries?: readonly UndoEntry[];
    readonly actions?: readonly AppAction[];
};

async function runWithSiblingReplayObservers<Result>(
    entries: readonly UndoEntry[],
    replay: () => Promise<Result>
): Promise<Result> {
    const live = undoStore.value;
    if (!live) {
        return replay();
    }
    const replayingIds = new Set(entries.map((entry) => entry.id));
    const afterReplays: (() => void)[] = [];
    for (const entry of [...live.past, ...live.future]) {
        if (entry.kind === 'callback' && !replayingIds.has(entry.id) && entry.prepareSiblingReplay) {
            const afterReplay = entry.prepareSiblingReplay();
            if (afterReplay) {
                afterReplays.push(afterReplay);
            }
        }
    }
    try {
        return await replay();
    } finally {
        for (const afterReplay of afterReplays) {
            afterReplay();
        }
    }
}

export type StaleUndoReplayGuard<Result> = {
    readonly startEpoch: number;
    readonly onStale: () => Result;
};

/**
 * Runs `replay` once what it applies is ready, releasing what was readied when
 * it settles. A refused preparation runs nothing: the user is told why, and
 * the replay rejects with an `AppActionBlockedError`, the transient refusal
 * undo and redo keep their entry for and never step over. When `staleGuard` is
 * given and the history epoch advances before or during preparation, nothing
 * is notified, observed, or replayed and any readied resources are released.
 */
export async function runPreparedUndoReplay<Result>(
    { entries = [], actions = [] }: UndoReplaySubjects,
    replay: () => Promise<Result>,
    staleGuard?: StaleUndoReplayGuard<Result>
): Promise<Result> {
    if (staleGuard && getUndoHistoryEpoch() !== staleGuard.startEpoch) {
        return staleGuard.onStale();
    }
    if (!provider) {
        throw new Error(
            'runPreparedUndoReplay: no replay preparation provider is registered; call undoReplayPreparationPort.setProvider() from initAudioBufferCacheAccess() in src/app/initAudioBufferCacheAccess.ts'
        );
    }
    const preparation = provider(entries, actions);
    if (preparation === null) {
        return runWithSiblingReplayObservers(entries, replay);
    }
    const prepared = await preparation;
    if (staleGuard && getUndoHistoryEpoch() !== staleGuard.startEpoch) {
        if (prepared.status === 'ready') {
            prepared.release();
        }
        return staleGuard.onStale();
    }
    if (prepared.status === 'refused') {
        notifyUser(`Cannot replay this edit: ${prepared.reason}`, 'warning');
        throw new AppActionBlockedError('undoReplay', prepared.reason);
    }
    try {
        return await runWithSiblingReplayObservers(entries, replay);
    } finally {
        prepared.release();
    }
}
