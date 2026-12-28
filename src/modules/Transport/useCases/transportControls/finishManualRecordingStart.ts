import { batchStoreUpdates } from '#/infra/store/createStore';
import { type startRecording } from '#/modules/Arrangement/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getTransportState } from '../../repositories/transport/getTransportState';
import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { DEFAULT_TEMPO_BPM } from '../../stores/transportStore';

import { recordingLifecycle } from './recordingLifecycle';
import { releaseStartWithoutTakeTarget } from './releaseStartWithoutTakeTarget';

type Clips = ReturnType<typeof startRecording>;
type CaptureOwner = { track: { id: string }; captureClock: { bind: (clipId: string) => void } };

function readManualRecordingAdmission() {
    const transport = getTransportState();
    return {
        tempo: transport?.tempo ?? DEFAULT_TEMPO_BPM,
        changes: structuredClone(tempoMapStore.value?.changes ?? []),
        rolling: transport?.isPlaying === true,
    };
}

function bindManualRecordingOwners(clips: Clips, owners: readonly CaptureOwner[]): void {
    for (const { track, captureClock } of owners) {
        const clip = clips.find((candidate) => candidate.trackId === track.id);
        if (clip) {
            captureClock.bind(clip.id);
        }
    }
}

export async function finishManualRecordingStart(input: {
    startToken: number;
    openClips: (admission: ReturnType<typeof readManualRecordingAdmission>) => Clips;
    detachReaders: () => void;
    owners: readonly CaptureOwner[];
}): Promise<boolean> {
    const { startToken, openClips, detachReaders, owners } = input;
    try {
        const clips = openClips(readManualRecordingAdmission());
        if (await releaseStartWithoutTakeTarget(detachReaders)) {
            recordingLifecycle.completePendingRecordingStart(startToken);
            return false;
        }
        // A native graph admission must see either the pending start or the
        // active take, including through synchronous store notifications.
        return batchStoreUpdates(() => {
            if (!recordingLifecycle.completePendingRecordingStart(startToken)) {
                detachReaders();
                return false;
            }
            bindManualRecordingOwners(clips, owners);
            updateTransportState({ isRecording: true });
            if (!isDesktopRuntime() && owners.some(({ track }) => clips.some((clip) => clip.trackId === track.id))) {
                notifyUser('Browser recording in Arrangement captures one input channel per audio track.', 'info');
            }
            return true;
        });
    } catch (error) {
        recordingLifecycle.completePendingRecordingStart(startToken);
        throw error;
    }
}
