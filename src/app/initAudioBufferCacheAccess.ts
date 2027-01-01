import { agentRunStore } from '#/modules/AiRuntime/stores';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    collectAudioBufferIdFields,
    readUndoEntriesAudioBufferIds,
    readUndoHistoryAudioBufferIds,
} from '#/modules/Arrangement/useCases';
import {
    configureDurableAudioBufferOwnership,
    configureHistoryAudioBufferReferences,
    configureLiveAudioBufferReferences,
    prepareCachedAudioBuffersForReplay,
} from '#/modules/AudioEngine/useCases';
import { undoReplayPreparationPort } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { projectTransitionEpoch } from '#/modules/Project/stores';
import {
    collectDurableOwnedAudioBufferIds,
    collectTrackStateAudioBufferIds,
    reportMissingMediaAfterReplay,
} from '#/modules/Project/useCases';
import { committedLoopStationStore } from '#/modules/SessionLauncher/stores';

/** Temporary assets an agent run still owns: a prepared stem import keeps its
 * decoded buffer here from preparation until placement transfers it to the
 * arrangement or a discard releases it. */
function readAgentRunOwnedAssetIds(): string[] {
    return (agentRunStore.value?.runs ?? []).flatMap((run) =>
        run.temporaryAssets.filter((asset) => asset.status !== 'released').map((asset) => asset.assetId)
    );
}

/** Every buffer a synchronous playback or export read can need right now. */
function readLiveAudioBufferIds(): string[] {
    return [
        ...collectTrackStateAudioBufferIds(trackStore.value),
        ...readAgentRunOwnedAssetIds(),
        ...(committedLoopStationStore.value?.slots ?? []).map((slot) => slot.audioBufferId),
    ];
}

/** Saved projects and the open one own their PCM durably; so does the undo
 * history, whose replays rehydrate evicted buffers from that storage. */
async function collectDurableAndHistoryOwnedAudioBufferIds(): Promise<{
    ids: readonly string[];
    isCurrent: () => boolean;
}> {
    const census = await collectDurableOwnedAudioBufferIds();
    return { ids: [...census.ids, ...readUndoHistoryAudioBufferIds()], isCurrent: census.isCurrent };
}

/**
 * Ready the buffers one replay names. A buffer storage no longer holds stays
 * unloaded and the replay still applies, so once it settles the project
 * lists any clip it brought back on that buffer as missing media, and warns
 * about those whose audio was not already missing.
 */
async function prepareReplayAudio(bufferIds: readonly string[]): ReturnType<typeof prepareCachedAudioBuffersForReplay> {
    const projectIdentity = captureProjectIdentity();
    const initialTransitionEpoch = projectTransitionEpoch.current;
    const transitionAuthority = initialTransitionEpoch > 0 ? projectTransitionEpoch.captureEditAuthority() : null;
    function isCurrent(): boolean {
        if (captureProjectIdentity() !== projectIdentity) {
            return false;
        }
        if (transitionAuthority !== null) {
            return transitionAuthority.isCurrent();
        }
        return projectTransitionEpoch.current === initialTransitionEpoch;
    }
    const preparation = await prepareCachedAudioBuffersForReplay(bufferIds, { isCurrent });
    if (preparation.status === 'refused' || preparation.unloadedBufferIds.length === 0) {
        return preparation;
    }
    const { release, newlyMissingBufferIds } = preparation;
    return {
        ...preparation,
        release: () => {
            release();
            if (isCurrent()) {
                reportMissingMediaAfterReplay(newlyMissingBufferIds);
            }
        },
    };
}

/** Bind the audio cache's ownership and residency reads to the project that owns them. */
export function initAudioBufferCacheAccess(): void {
    // The audio-cache collectors pull the durable owned-id set at collection time
    // (issue #3777), so ordinary PCM a saved project still references survives the
    // age/budget sweeps while it is inactive. Enumeration stays a pull from the
    // persisted snapshots — no second ownership table to drift.
    configureDurableAudioBufferOwnership(collectDurableAndHistoryOwnedAudioBufferIds);
    // The runtime cache never evicts PCM the open arrangement references, so a take
    // recorded or a file imported after the project loaded keeps playing and
    // exporting while unrelated buffers (the first-launch factory seed) fill the LRU.
    configureLiveAudioBufferReferences(readLiveAudioBufferIds);
    // Undo and redo can bring a clip back (#6003). The history has no cap, so its
    // buffers stay only until their PCM is durable, and each replay reads back and
    // holds what its entries name before it applies (#8002).
    configureHistoryAudioBufferReferences(readUndoHistoryAudioBufferIds);
    undoReplayPreparationPort.setProvider((entries, actions) =>
        prepareReplayAudio([...readUndoEntriesAudioBufferIds(entries), ...collectAudioBufferIdFields(actions)])
    );
}
