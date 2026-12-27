import { getAudioContext, prepareCachedAudioBuffersFromIdb } from '#/modules/AudioEngine/useCases';
import { clearUndoHistory } from '#/modules/Command/useCases';
import { stopPlayback } from '#/modules/Transport/useCases';

import { type ArrangementSnapshot, arrangementStore } from '../../stores/arrangementStore';
import { isProjectLoadSettled } from '../projectPersistence/helpers/isProjectLoadSettled';
import { projectLoadEpoch } from '../projectPersistence/helpers/runProjectLoadTransaction';
import { verifyAudioBufferReferences } from '../projectPersistence/helpers/verifyAudioBufferReferences';
import { markDirty } from '../projectPersistence/saveProject/markDirty';

import { loadSnapshot } from './loadSnapshot';
import { syncCurrentArrangementToStore } from './syncCurrentArrangementToStore';

let latestSwitchRequest = 0;

function collectArrangementBufferIds(snapshot: ArrangementSnapshot): string[] {
    const ids = new Set<string>();
    for (const track of snapshot.tracks.tracks) {
        const frozenBufferId = track.freezeState.frozenBufferId ?? track.frozenBufferId;
        if (frozenBufferId) {
            ids.add(frozenBufferId);
        }
        const clips = [...track.clips, ...track.alternatives.flatMap((alternative) => alternative.clips)];
        for (const clip of clips) {
            if (clip.audioBufferId) {
                ids.add(clip.audioBufferId);
            }
            if (clip.originalAudioBufferId) {
                ids.add(clip.originalAudioBufferId);
            }
            if (clip.denoisedAudioBufferId) {
                ids.add(clip.denoisedAudioBufferId);
            }
        }
    }
    return [...ids];
}

function findSwitchTarget(
    id: string,
    request: number,
    sourceEpoch: number,
    sourceArrangementId: string
): ArrangementSnapshot | undefined {
    const state = arrangementStore.value;
    if (
        !isProjectLoadSettled() ||
        request !== latestSwitchRequest ||
        sourceEpoch !== projectLoadEpoch.current ||
        state?.activeArrangementId !== sourceArrangementId
    ) {
        return undefined;
    }
    return state.arrangements.find((arrangement) => arrangement.id === id);
}

export async function switchArrangement(id: string): Promise<void> {
    const request = ++latestSwitchRequest;
    const state = arrangementStore.value;
    if (!state || !isProjectLoadSettled() || state.activeArrangementId === id) {
        return;
    }

    const target = state.arrangements.find((alpha) => alpha.id === id);
    if (!target) {
        return;
    }

    const sourceProjectLoadEpoch = projectLoadEpoch.current;
    const sourceArrangementId = state.activeArrangementId;
    const preparedBuffers = await prepareCachedAudioBuffersFromIdb({
        audioContext: getAudioContext(),
        bufferIds: collectArrangementBufferIds(target),
        shouldContinue: () => request === latestSwitchRequest,
    });
    const currentTarget = findSwitchTarget(id, request, sourceProjectLoadEpoch, sourceArrangementId);
    if (!preparedBuffers || !currentTarget) {
        preparedBuffers?.cancel();
        return;
    }

    // A shutdown failure aborts the switch before target buffers or state are published.
    try {
        await stopPlayback();
    } catch (error) {
        preparedBuffers.cancel();
        throw error;
    }

    const currentTargetAfterStop = findSwitchTarget(id, request, sourceProjectLoadEpoch, sourceArrangementId);
    if (!currentTargetAfterStop) {
        preparedBuffers.cancel();
        return;
    }

    preparedBuffers.publish();

    // Save current
    syncCurrentArrangementToStore();

    // Load target
    loadSnapshot(currentTargetAfterStop);

    // The target snapshot's audio that failed to resolve out of IndexedDB is
    // simply absent from the cache — scan the freshly hydrated track state
    // against the cache so the absence re-flags the missing-media panel for
    // the arrangement the user just opened, the way every project-open path
    // does. Runs after `publish()` and `loadSnapshot` so both sides of the
    // comparison are current.
    verifyAudioBufferReferences();

    // Clear undo history because IDs might have been reused or destroyed
    clearUndoHistory();

    arrangementStore.set({
        ...arrangementStore.value!,
        activeArrangementId: id,
    });

    markDirty();
}
