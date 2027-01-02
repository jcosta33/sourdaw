import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';

import { nativeLiveGraphSessionSplice } from './nativeLiveGraphSessionSplice';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

export type HostedEffectActivations = Readonly<{
    /** Host completion is joined only after the native roll is admitted. */
    hostedEffectActivations?: readonly {
        instanceId: string;
        activation: Promise<
            | { status: 'active'; attachment?: 'pending' }
            | { status: 'disabled'; message: string }
            | { status: 'failed'; reason: string }
        >;
    }[];
}>;

type HostedEffectInput = HostedEffectActivations & { recordingOwner?: { isCurrent: () => boolean } };

function captureHostedEffectActivations(input: HostedEffectInput) {
    return (input.hostedEffectActivations ?? []).flatMap(({ instanceId, activation }) => {
        const track = trackStore.value?.tracks.find((candidate) =>
            candidate.devices.some((device) => device.externalInstanceId === instanceId)
        );
        const device = track?.devices.find((candidate) => candidate.externalInstanceId === instanceId);
        const settled = activation.then(
            (result) => result,
            () => null
        );
        if (!track || !device?.externalPluginId) {
            return [];
        }
        return [{ instanceId, trackId: track.id, deviceId: device.id, pluginId: device.externalPluginId, settled }];
    });
}

type CapturedHostedEffect = ReturnType<typeof captureHostedEffectActivations>[number];

async function spliceCompletedHostedEffect(effect: CapturedHostedEffect, isCurrent: () => boolean): Promise<void> {
    const activation = await effect.settled;
    if (activation?.status !== 'active' || activation.attachment === 'pending') {
        return;
    }
    try {
        await nativeLiveGraphSessionSplice({
            instanceId: effect.instanceId,
            ownership: { trackId: effect.trackId, deviceId: effect.deviceId, pluginId: effect.pluginId, isCurrent },
        });
    } catch (error) {
        logger.warn(`[AudioEngine] splicing restored instance ${effect.instanceId} failed: ${String(error)}`);
    }
}

function scheduleHostedEffectSplices(
    activations: readonly CapturedHostedEffect[],
    epoch: number,
    input: HostedEffectInput
): void {
    const backend = nativeLiveGraphSession.backend;
    function isCurrent(): boolean {
        return (
            nativeLiveGraphSession.rearmEpoch === epoch &&
            nativeLiveGraphSession.backend === backend &&
            (input.recordingOwner?.isCurrent() ?? true)
        );
    }
    for (const effect of activations) {
        void spliceCompletedHostedEffect(effect, isCurrent);
    }
}
/** Capture this play's placements now; schedule only after its native start is admitted. */
export function prepareHostedEffectSplices(input: HostedEffectInput, epoch: number) {
    const activations = captureHostedEffectActivations(input);
    return async function finishNativeStart<TResult extends { outcome: 'started' | 'declined' }>(
        start: Promise<TResult>
    ): Promise<TResult> {
        const result = await start;
        if (result.outcome === 'started' && nativeLiveGraphSession.rearmEpoch === epoch) {
            scheduleHostedEffectSplices(activations, epoch, input);
        }
        return result;
    };
}
