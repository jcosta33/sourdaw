import { getSettledProjectId } from '#/modules/Project/stores';

import { getTransportState } from '../../repositories/transport/getTransportState';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';

import { resolveRollStartBeat } from './resolveRollStartBeat';

import type { startAudioRecording } from '#/modules/AudioEngine/useCases';

type RecoveryMetadata = NonNullable<NonNullable<Parameters<typeof startAudioRecording>[3]>['recoveryMetadata']>;

export function buildManualRecoveryMetadata(
    anchorBeat: number | undefined,
    trackName: string | null | undefined,
    latencySeconds: number
): RecoveryMetadata {
    const transport = getTransportState();
    let startBeat = anchorBeat ?? transport?.playheadPosition ?? 0;

    if (transport && !transport.isPlaying && anchorBeat === undefined) {
        startBeat = resolveRollStartBeat(transport, timeSignatureMapStore.value?.changes ?? []);
    }

    return {
        projectId: getSettledProjectId() ?? null,
        trackName: trackName ?? null,
        startBeat,
        latencySeconds,
    };
}
