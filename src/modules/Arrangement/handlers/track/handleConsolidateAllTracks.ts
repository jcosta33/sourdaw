import { captureAutomergeStorageTransactionScope } from '#/infra/store/storage/createAutomergeStorage';
import { createHandler } from '#/utils/createHandler';
import { type HandlerCommitValidation } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { type TrackClipStateSnapshot } from '../../events/arrangementTrackSnapshots';
import { type Track } from '../../models/Track';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { captureTrackClipStates } from '../../useCases/captureTrackClipStates';
import { removeTakesForClips } from '../../useCases/comping/removeTakesForClips';
import { BOUNCE_SOURCE_CHANGED_MESSAGE } from '../../useCases/freezeBounce/bounceAuthorityConstants';
import { bounceInPlace } from '../../useCases/freezeBounce/bounceInPlace';
import { type PreparedBounceTrackWrite } from '../../useCases/freezeBounce/bounceTrack';
import { captureBounceTrackSource } from '../../useCases/freezeBounce/captureBounceTrackSource';
import { isDrumPadTrack } from '../../useCases/freezeBounce/isDrumPadTrack';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';

type PendingConsolidateSnapshot = {
    trackIds: readonly string[];
    // Mutated in place by `execute()` once every eligible track's bounce has
    // landed, once the emitted `describe()` result already holds this same
    // array by reference — the same describe-then-finalize pattern
    // `handleFlattenTrack` / `handleCutClip` use, generalized to every track
    // the loop touches so the whole consolidation lands as one undo unit
    // instead of one per track.
    postConsolidateState: TrackClipStateSnapshot[];
};

const pendingConsolidateSnapshots = new WeakMap<object, PendingConsolidateSnapshot>();

/**
 * The track set consolidation touches. Named and shared by BOTH `describe`
 * and `execute` (via `resolveEligibleTrackIds`) on purpose: if the two ever
 * selected different tracks, the pre-state `describe` captures and the
 * tracks `execute` actually bounces would drift apart, silently dropping a
 * track from the undo unit.
 */
function isConsolidateEligibleTrack(track: Track, allTracks: readonly Track[]): boolean {
    return (
        (track.kind === 'audio' || track.kind === 'midi') &&
        track.clips.length > 0 &&
        !isDrumPadTrack(allTracks, track.id)
    );
}

function resolveEligibleTrackIds(): string[] {
    const tracks = getTrackStoreState()?.tracks ?? [];
    return tracks.filter((track) => isConsolidateEligibleTrack(track, tracks)).map((track) => track.id);
}

/**
 * The clip ids each eligible track's bounce replaces, read before any bounce
 * lands. A replace-destination bounce swaps only the track's ACTIVE clip
 * collection for the rendered clip — `bounceTrack` leaves `alternatives` and
 * `activeAlternativeId` untouched — so a hidden alternative's clips survive
 * and their takes must not retire. Every replaced active id must retire its
 * takes through the shared rule, though — otherwise the orphan take keeps
 * naming a clip no track holds and its comp region silences the rendered
 * replacement (#4518).
 */
function collectReplacedClipIdsByTrack(): ReadonlyMap<string, readonly string[]> {
    const replaced = new Map<string, readonly string[]>();
    const tracks = getTrackStoreState()?.tracks ?? [];
    for (const track of tracks.filter((candidate) => isConsolidateEligibleTrack(candidate, tracks))) {
        replaced.set(
            track.id,
            track.clips.map((clip) => clip.id)
        );
    }
    return replaced;
}

function toConsolidateResult(
    wroteAnyTrack: boolean,
    pendingPublishes: readonly (() => void)[],
    commitValidation: HandlerCommitValidation | undefined
) {
    if (!wroteAnyTrack) {
        return { status: 'no-write' as const };
    }
    if (pendingPublishes.length === 0 && !commitValidation) {
        return { status: 'written' as const };
    }
    const publishAll = () => {
        for (const publish of pendingPublishes) {
            publish();
        }
    };
    return {
        status: 'written' as const,
        commitValidation,
        afterCommit: publishAll,
        afterAmbiguousCommit: publishAll,
    };
}

function applyDeferredTrackWrites(pendingWrites: readonly PreparedBounceTrackWrite[]): {
    addedClipIds: string[];
    retiredAutomationLaneIds: string[];
} {
    const addedClipIds: string[] = [];
    const retiredAutomationLaneIds: string[] = [];
    for (const prepared of pendingWrites) {
        const applied = prepared.applyWrite();
        if (applied) {
            addedClipIds.push(applied.addedClipId);
            retiredAutomationLaneIds.push(...applied.retiredAutomationLaneIds);
        }
    }
    return { addedClipIds, retiredAutomationLaneIds };
}

type ConsolidationRenderResult = {
    wroteAnyTrack: boolean;
    writtenTrackIds: string[];
    pendingPublishes: Array<() => void>;
    pendingWrites: PreparedBounceTrackWrite[];
};

async function renderConsolidationTracks(input: {
    trackIds: readonly string[];
    source: NonNullable<ReturnType<typeof captureBounceTrackSource>>;
    transactionScope: ReturnType<typeof captureAutomergeStorageTransactionScope>;
    signal?: AbortSignal;
}): Promise<ConsolidationRenderResult | null> {
    let wroteAnyTrack = false;
    const writtenTrackIds: string[] = [];
    const pendingPublishes: Array<() => void> = [];
    const pendingWrites: PreparedBounceTrackWrite[] = [];

    for (const trackId of input.trackIds) {
        if (!input.source.matches()) {
            return null;
        }
        const wrote = await bounceInPlace(trackId, {
            recordUndoEntry: false,
            transactionScope: input.transactionScope,
            signal: input.signal,
            deferUndoEntry: (publish) => {
                pendingPublishes.push(publish);
            },
            deferTrackWrite: (prepared) => {
                pendingWrites.push(prepared);
            },
        });
        if (!input.source.matches()) {
            if (wrote) {
                notifyUser(BOUNCE_SOURCE_CHANGED_MESSAGE, 'warning');
            }
            return null;
        }
        wroteAnyTrack ||= wrote;
        if (wrote) {
            writtenTrackIds.push(trackId);
        }
    }

    return { wroteAnyTrack, writtenTrackIds, pendingPublishes, pendingWrites };
}

function isMultiActionBatch(context: { actionIndex: number; actions: readonly unknown[] } | undefined): boolean {
    return context !== undefined && (context.actionIndex > 0 || context.actions.length > 1);
}

function buildConsolidationCommitValidation(input: {
    wroteAnyTrack: boolean;
    source: NonNullable<ReturnType<typeof captureBounceTrackSource>>;
    initialTakeLanes: ReturnType<typeof takeLaneStore.getSnapshot>;
    addedClipIds: readonly string[];
    retiredAutomationLaneIds: readonly string[];
}): HandlerCommitValidation | undefined {
    if (!input.wroteAnyTrack) {
        return undefined;
    }
    const takeLanesAfter = structuredClone(takeLaneStore.value);
    const replacementTakeLanes = valuesEqual(takeLanesAfter, input.initialTakeLanes) ? undefined : takeLanesAfter;
    return input.source.commitValidation({
        replacementTracks: structuredClone(getTrackStoreState()?.tracks ?? []),
        addedClipIds: input.addedClipIds,
        retiredAutomationLaneIds: input.retiredAutomationLaneIds,
        replacementTakeLanes,
    });
}

export const handleConsolidateAllTracks = createHandler<'consolidateAllTracks'>({
    execute: async (action, context) => {
        if (context?.signal?.aborted) {
            return { status: 'no-write' };
        }
        const transactionScope = captureAutomergeStorageTransactionScope();
        const trackIds = resolveEligibleTrackIds();
        if (trackIds.length === 0) {
            return { status: 'no-write' };
        }

        // One union source witness across every eligible track, taken while the
        // CRDT root is still clean. Phase 1 renders all tracks against the
        // untouched project (so downstream routed/sidechained tracks read real
        // pre-consolidation audio instead of uncached bounced clips); Phase 2
        // stages all writes atomically once every render settles and authority
        // still holds.
        const source = captureBounceTrackSource({
            trackIds,
            includeSends: false,
            signal: context?.signal,
            transactionScope,
            withinOpenTransaction: isMultiActionBatch(context),
        });
        if (!source) {
            return { status: 'no-write' };
        }
        const replacedClipIds = collectReplacedClipIdsByTrack();
        const initialTakeLanes = structuredClone(takeLaneStore.value);

        const rendered = await renderConsolidationTracks({
            trackIds,
            source,
            transactionScope,
            signal: context?.signal,
        });
        if (!rendered) {
            return { status: 'no-write' };
        }

        // Phase 2: stage every track replacement and take retirement atomically
        // inside the command's captured transaction scope.
        const staged = transactionScope(() => {
            const applied = applyDeferredTrackWrites(rendered.pendingWrites);
            removeTakesForClips(rendered.writtenTrackIds.flatMap((trackId) => replacedClipIds.get(trackId) ?? []));
            return applied;
        });

        const pending = pendingConsolidateSnapshots.get(action);
        if (pending) {
            pending.postConsolidateState.push(
                ...captureTrackClipStates(pending.trackIds, [], { includeMixerState: true })
            );
        }

        const commitValidation = buildConsolidationCommitValidation({
            wroteAnyTrack: rendered.wroteAnyTrack,
            source,
            initialTakeLanes,
            addedClipIds: staged.addedClipIds,
            retiredAutomationLaneIds: staged.retiredAutomationLaneIds,
        });

        return toConsolidateResult(rendered.wroteAnyTrack, rendered.pendingPublishes, commitValidation);
    },
    describe: (action) => {
        const trackIds = resolveEligibleTrackIds();
        if (trackIds.length === 0) {
            return { label: 'Consolidate all tracks', inverseAction: null };
        }

        const preConsolidateState = captureTrackClipStates(
            trackIds,
            [...collectReplacedClipIdsByTrack().values()].flat(),
            { includeMixerState: true }
        );
        // Empty placeholder now; `execute()` fills it once every eligible
        // track's bounce lands, and both `inverseAction.payload.expected` and
        // `redoAction.payload.replacement` reference this same array, so the
        // fill is visible in both.
        const postConsolidateState: TrackClipStateSnapshot[] = [];
        pendingConsolidateSnapshots.set(action, { trackIds, postConsolidateState });

        return {
            label: 'Consolidate all tracks',
            inverseAction: {
                type: 'restoreTrackClipStates',
                payload: { expected: postConsolidateState, replacement: preConsolidateState },
            },
            // Redo re-applies the exact consolidated collections this run
            // produced, rather than replaying `consolidateAllTracks` — re-running
            // it would bounce again from whatever each track holds at redo time.
            redoAction: {
                type: 'restoreTrackClipStates',
                payload: { expected: preConsolidateState, replacement: postConsolidateState },
            },
        };
    },
    isNoop: () => resolveEligibleTrackIds().length === 0,
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    historyNavigationWait: 'none',
    undoable: true,
});
