import { shouldCreateLiveTrackStrip, type getTrackEligibility } from '#/modules/Arrangement/stores';

import { acceptsSidechainInput } from '../deviceCapabilities/acceptsSidechainInput';
import { hostsPadOutputs } from '../deviceCapabilities/hostsPadOutputs';
import { resolveToasterPadBinding } from '../resolveToasterPadBinding';

export type StemSidechainRoute = {
    sourceTrackId: string;
    targetTrackId: string;
    targetDeviceId: string;
};

export type StemGraphTrack = {
    id: string;
    parentId?: string | null;
    disabled: boolean;
    kind: Parameters<typeof getTrackEligibility>[0];
    outputId?: string;
    sends?: readonly { busId: string; level: number; preFader: boolean }[];
    devices: readonly { id: string; type: string; bypassed: boolean }[];
};

export type PlanStemGraphInput<TTrack extends StemGraphTrack> = {
    /** The tracks this stem already renders — its own track plus grouped pads. */
    stemTrackIds: ReadonlySet<string>;
    allTracks: readonly TTrack[];
    sidechainRoutes: readonly StemSidechainRoute[];
};

export type PlanStemGraphOutput<TTrack extends StemGraphTrack> = {
    auxiliaryTracks: TTrack[];
    sidechainRoutes: StemSidechainRoute[];
};

/**
 * Resolve every upstream auxiliary track required to render a stem with the
 * same signal that reaches it in the mix: output-routed feeders, bus sends,
 * Toaster parents of auxiliary pad children, and sidechain keys (FX-9).
 *
 * The BFS is closed over all three edge kinds so feeders-of-feeders, bus-to-bus
 * chains, and keyed feeders are included once each even across cycles.
 */
export function planStemGraph<TTrack extends StemGraphTrack>({
    stemTrackIds,
    allTracks,
    sidechainRoutes,
}: PlanStemGraphInput<TTrack>): PlanStemGraphOutput<TTrack> {
    const auxiliaryTracks: TTrack[] = [];
    const stemSidechainRoutes: StemSidechainRoute[] = [];
    const plannedTrackIds = new Set(stemTrackIds);
    const pendingTrackIds = [...stemTrackIds];
    const tracksById = new Map<string, TTrack>();
    for (const track of allTracks) {
        tracksById.set(track.id, track);
    }
    const bindingTracks = allTracks.map((track) => ({
        id: track.id,
        parentId: track.parentId ?? null,
        devices: track.devices,
    }));

    function enqueueAuxiliary(candidate: TTrack): void {
        if (plannedTrackIds.has(candidate.id)) {
            return;
        }
        plannedTrackIds.add(candidate.id);
        pendingTrackIds.push(candidate.id);
        auxiliaryTracks.push(candidate);
    }

    for (let index = 0; index < pendingTrackIds.length; index++) {
        const currentTrackId = pendingTrackIds[index]!;
        const currentTrack = tracksById.get(currentTrackId);
        if (!currentTrack) {
            continue;
        }

        for (const candidate of allTracks) {
            if (
                candidate.id === currentTrackId ||
                candidate.disabled ||
                !shouldCreateLiveTrackStrip(candidate, hostsPadOutputs)
            ) {
                continue;
            }
            const feedsByOutput = candidate.outputId === currentTrackId;
            const feedsBySend =
                currentTrack.kind === 'bus' && Boolean(candidate.sends?.some((send) => send.busId === currentTrackId));
            if (feedsByOutput || feedsBySend) {
                enqueueAuxiliary(candidate);
            }
        }

        const binding = resolveToasterPadBinding(bindingTracks, currentTrackId);
        if (binding) {
            const parentTrack = tracksById.get(binding.toasterParentTrackId);
            if (parentTrack && !parentTrack.disabled && shouldCreateLiveTrackStrip(parentTrack, hostsPadOutputs)) {
                enqueueAuxiliary(parentTrack);
            }
        }

        for (const route of sidechainRoutes) {
            if (route.targetTrackId !== currentTrackId) {
                continue;
            }
            const targetDevice = currentTrack.devices.find(
                (device) => device.id === route.targetDeviceId && !device.bypassed
            );
            if (!targetDevice || !acceptsSidechainInput(targetDevice.type)) {
                continue;
            }
            const sourceTrack = tracksById.get(route.sourceTrackId);
            if (!sourceTrack || sourceTrack.disabled || !shouldCreateLiveTrackStrip(sourceTrack, hostsPadOutputs)) {
                continue;
            }
            stemSidechainRoutes.push(route);
            enqueueAuxiliary(sourceTrack);
        }
    }

    return { auxiliaryTracks, sidechainRoutes: stemSidechainRoutes };
}
