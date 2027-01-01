import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type RestoreTrackPayloadSnapshot } from '../../events/arrangementTrackSnapshots';
import { captureTrackRemovalSnapshot } from '../../useCases/captureTrackRemovalSnapshot';
import { activateCreatedTrackHostedPlugins } from '../../useCases/device/activateCreatedTrackHostedPlugins';
import { captureTemplateDeviceStates } from '../../useCases/device/captureTemplateDeviceStates';
import { collectHostedPluginInstances } from '../../useCases/device/collectHostedPluginInstances';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { loadTrackTemplate } from '../../useCases/loadTrackTemplate';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';
import { captureCreatedTrackGuards } from '../track/captureCreatedTrackGuards';

type MutableDescribeResult = {
    label: string;
    inverseAction: AppAction | null;
    redoAction?: AppAction;
};

// A template can append zero, one, or several tracks and none of their ids are
// materialized in advance — unlike `createFolder`'s single id, there is nothing
// `describe()` can name up front. It registers a mutable holder before `execute()` runs;
// `execute()` diffs the track store before and after the write and fills the holder in.
// `executeAppAction` re-reads the exact object `describe()` returned, after `execute()`
// completes, to build the undo entry — the same describe-then-finalize pattern
// `handleFreezeTrack` uses for its post-render snapshot.
const pendingDescribeResults = new WeakMap<object, MutableDescribeResult>();

function isRestoreSnapshot(value: RestoreTrackPayloadSnapshot | null): value is RestoreTrackPayloadSnapshot {
    return value !== null;
}

/**
 * Inverse and redo are emitted together or not at all. A snapshot that came back
 * `null` means a created track was already gone, and an inverse naming ids no redo
 * can reproduce is exactly the wedge described in `execute`; an inert entry that undo
 * drops is the safe degradation. Each guard is the committed track, so the undo
 * refuses once anyone edits what the template created.
 */
function describeCreatedTracks(
    pending: MutableDescribeResult,
    createdTrackIds: readonly string[],
    restores: RestoreTrackPayloadSnapshot[]
): void {
    const generatedMidiStateGuards = captureCreatedTrackGuards(createdTrackIds);
    if (restores.length === 0 || restores.length !== createdTrackIds.length || generatedMidiStateGuards === null) {
        pending.inverseAction = null;
        pending.redoAction = undefined;
        return;
    }
    const tracks = getTrackStoreState()?.tracks ?? [];
    const guards = generatedMidiStateGuards.map((guard) => {
        const track = tracks.find((candidate) => candidate.id === guard.trackId);
        if (!track) {
            throw new Error('Created track disappeared while capturing device state');
        }
        const states = captureTemplateDeviceStates(track.devices);
        if (states === null) {
            throw new Error('Ambiguous template device state association');
        }
        return states.length === 0 ? guard : { ...guard, deviceSidecarStatesJson: JSON.stringify(states) };
    });
    pending.inverseAction = {
        type: 'discardCreatedTracks',
        payload: { trackIds: createdTrackIds, generatedMidiStateGuards: guards },
    };
    pending.redoAction = { type: 'restoreTracks', payload: { restores } };
}

export const handleLoadTrackTemplate = createHandler<'loadTrackTemplate'>({
    // Project writes roll back with the transaction; hosted activation runs after settlement.
    requiresAbortCompensation: false,
    previewExecution: 'unsupported-external',
    execute: (alpha) => {
        const beforeIds = new Set(getTrackStoreState()?.tracks.map((track) => track.id) ?? []);
        loadTrackTemplate(alpha.payload.templateId);
        const createdTrackIds = (getTrackStoreState()?.tracks ?? [])
            .map((track) => track.id)
            .filter((trackId) => !beforeIds.has(trackId));

        // Redo must reproduce *these* tracks, not run the template again: every id the
        // template mints — the track's, each device's, the initial alternative's — is a
        // fresh `crypto.randomUUID()`, so replaying `loadTrackTemplate` appends different
        // tracks while the undo entry still names the first run's. The inverse would then
        // conflict forever on ids nothing holds, pinning the entry at the top of `past`
        // and burying every older entry under it. Restoring the captured tracks by id is
        // what `handleConsolidateAllTracks` and `handleFreezeTrack` do for the same reason.
        const restores = createdTrackIds
            .map((trackId) => captureTrackRemovalSnapshot(trackId))
            .filter(isRestoreSnapshot);

        const pending = pendingDescribeResults.get(alpha);
        if (pending) {
            describeCreatedTracks(pending, createdTrackIds, restores);
        }
        const hostedTrackIds = (getTrackStoreState()?.tracks ?? [])
            .filter((track) => createdTrackIds.includes(track.id) && collectHostedPluginInstances(track).length > 0)
            .map((track) => track.id);
        if (hostedTrackIds.length === 0) {
            return toHandlerExecutionResult(createdTrackIds.length > 0);
        }
        const activate = () => {
            for (const trackId of hostedTrackIds) {
                activateCreatedTrackHostedPlugins(trackId);
            }
        };
        return { status: 'written', afterCommit: activate, afterAmbiguousCommit: activate };
    },
    describe: (alpha) => {
        const result: MutableDescribeResult = { label: 'Load Track Template', inverseAction: null };
        pendingDescribeResults.set(alpha, result);
        return result;
    },
    undoable: true,
});
