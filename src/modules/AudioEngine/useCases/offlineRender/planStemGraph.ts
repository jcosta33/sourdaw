import { shouldCreateLiveTrackStrip, type getTrackEligibility } from '#/modules/Arrangement/stores';

import { acceptsSidechainInput } from '../deviceCapabilities/acceptsSidechainInput';
import { hostsPadOutputs } from '../deviceCapabilities/hostsPadOutputs';
import { resolveToasterPadBinding } from '../resolveToasterPadBinding';

export type StemSidechainRoute = {
    sourceTrackId: string;
    targetTrackId: string;
    targetDeviceId: string;
    tap?: 'pre-fader' | 'post-fader';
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

function isEligibleStrip(track: StemGraphTrack | undefined): track is StemGraphTrack {
    return track !== undefined && !track.disabled && shouldCreateLiveTrackStrip(track, hostsPadOutputs);
}

function feedsTrack(candidate: StemGraphTrack, target: StemGraphTrack): boolean {
    if (candidate.outputId === target.id) {
        return true;
    }
    return target.kind === 'bus' && Boolean(candidate.sends?.some((send) => send.busId === target.id));
}

function collectAudioFeeders<TTrack extends StemGraphTrack>(
    currentTrack: TTrack,
    allTracks: readonly TTrack[],
    enqueueAuxiliary: (candidate: TTrack) => void
): void {
    for (const candidate of allTracks) {
        if (candidate.id === currentTrack.id || !isEligibleStrip(candidate)) {
            continue;
        }
        if (feedsTrack(candidate, currentTrack)) {
            enqueueAuxiliary(candidate);
        }
    }
}

type CollectSidechainKeysInput<TTrack extends StemGraphTrack> = {
    currentTrack: TTrack;
    sidechainRoutes: readonly StemSidechainRoute[];
    tracksById: ReadonlyMap<string, TTrack>;
    stemSidechainRoutes: StemSidechainRoute[];
    enqueueAuxiliary: (candidate: TTrack) => void;
};

function collectSidechainKeys<TTrack extends StemGraphTrack>({
    currentTrack,
    sidechainRoutes,
    tracksById,
    stemSidechainRoutes,
    enqueueAuxiliary,
}: CollectSidechainKeysInput<TTrack>): void {
    for (const route of sidechainRoutes) {
        if (route.targetTrackId !== currentTrack.id) {
            continue;
        }
        const targetDevice = currentTrack.devices.find(
            (device) => device.id === route.targetDeviceId && !device.bypassed
        );
        if (!targetDevice || !acceptsSidechainInput(targetDevice.type)) {
            continue;
        }
        const sourceTrack = tracksById.get(route.sourceTrackId);
        if (!sourceTrack || !isEligibleStrip(sourceTrack)) {
            continue;
        }
        stemSidechainRoutes.push(route);
        enqueueAuxiliary(sourceTrack);
    }
}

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
    const tracksById = new Map(allTracks.map((track) => [track.id, track]));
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
        const currentTrackId = pendingTrackIds[index];
        if (currentTrackId === undefined) {
            continue;
        }
        const currentTrack = tracksById.get(currentTrackId);
        if (!currentTrack) {
            continue;
        }

        collectAudioFeeders(currentTrack, allTracks, enqueueAuxiliary);

        const binding = resolveToasterPadBinding(bindingTracks, currentTrack.id);
        const parentTrack = binding ? tracksById.get(binding.toasterParentTrackId) : undefined;
        if (parentTrack && isEligibleStrip(parentTrack)) {
            enqueueAuxiliary(parentTrack);
        }

        collectSidechainKeys({
            currentTrack,
            sidechainRoutes,
            tracksById,
            stemSidechainRoutes,
            enqueueAuxiliary,
        });
    }

    return { auxiliaryTracks, sidechainRoutes: stemSidechainRoutes };
}
