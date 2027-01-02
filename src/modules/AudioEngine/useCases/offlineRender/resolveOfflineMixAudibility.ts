import { type SendAuditionFeederPlan, type Track, deriveEffectiveAudibility } from '#/modules/Arrangement/stores';

import { hostsPadOutputs } from '../deviceCapabilities/hostsPadOutputs';

import { type captureOfflineRenderInput } from './captureOfflineRenderInput';
import {
    collectWiredSidechainDetectorRoutes,
    type WiredSidechainDetectorRoute,
} from './collectWiredSidechainDetectorRoutes';
import { resolveSavedOfflineDetectorRoute, type SavedOfflineDetectorRoute } from './resolveSavedOfflineDetectorRoute';
import { shouldCreateOfflineStrip } from './shouldCreateOfflineStrip';

type AudibilitySidechainRoute = Readonly<{ sourceTrackId: string; targetTrackId: string }>;

function resolveMixSidechainRoutes(
    allRenderableTracks: readonly Track[],
    wiredDetectorRoutes: readonly WiredSidechainDetectorRoute[],
    savedDetectorRoute: SavedOfflineDetectorRoute | null | undefined
): readonly AudibilitySidechainRoute[] | undefined {
    const routes: AudibilitySidechainRoute[] = wiredDetectorRoutes.map((route) => ({
        sourceTrackId: route.sourceTrackId,
        targetTrackId: route.targetTrackId,
    }));
    const resolvedSavedDetector = resolveSavedOfflineDetectorRoute({
        savedDetectorRoute,
        tracks: allRenderableTracks,
    });
    if (resolvedSavedDetector !== null) {
        routes.push({
            sourceTrackId: resolvedSavedDetector.sourceTrack.id,
            targetTrackId: resolvedSavedDetector.targetTrack.id,
        });
    }
    if (routes.length === 0) {
        return undefined;
    }
    return routes;
}

function resolveCueSendOnlyTracks(params: {
    allRenderableTracks: readonly Track[];
    sourceTracks: readonly Track[];
    busTrackIds: ReadonlySet<string>;
    wiredDetectorRoutes: readonly WiredSidechainDetectorRoute[];
    sendAudition: SendAuditionFeederPlan;
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
}): Track[] {
    const {
        allRenderableTracks,
        sourceTracks,
        busTrackIds,
        wiredDetectorRoutes,
        sendAudition,
        soloGatedByTrackId,
    } = params;
    const sourceTrackIds = new Set(sourceTracks.map((track) => track.id));
    const preFaderSidechainSourceIds = new Set(
        wiredDetectorRoutes.filter((route) => route.tap === 'pre-fader').map((route) => route.sourceTrackId)
    );
    return allRenderableTracks.filter((track) => {
        if (sourceTrackIds.has(track.id)) {
            return false;
        }
        if (sendAudition.ungatedFeederTrackIds.has(track.id)) {
            return true;
        }
        if (soloGatedByTrackId.get(track.id) ?? false) {
            return false;
        }
        return (
            track.sends.some((send) => send.preFader && busTrackIds.has(send.busId)) ||
            preFaderSidechainSourceIds.has(track.id)
        );
    });
}

/** Keep cue-send sources audible through the same mute/solo topology as live playback. */
export function resolveOfflineMixAudibility(input: ReturnType<typeof captureOfflineRenderInput>) {
    const { tracks, midi } = input.renderContext;
    const allRenderableTracks =
        tracks && midi ? tracks.tracks.filter((track) => !track.disabled && shouldCreateOfflineStrip(track)) : [];
    const projectTracks = tracks?.tracks ?? [];
    const stripTrackIds = new Set(
        allRenderableTracks
            .filter((track) => projectTracks.filter((candidate) => candidate.id === track.id).length === 1)
            .map((track) => track.id)
    );
    const padHostTrackIds = new Set(
        projectTracks
            .filter((track) => track.kind === 'folder' && track.devices.some((device) => hostsPadOutputs(device.type)))
            .map((track) => track.id)
    );
    const wiredDetectorRoutes = collectWiredSidechainDetectorRoutes({
        tracks: allRenderableTracks,
        routes: input.scheduling.latency.routes,
    });
    const sidechainRoutes = resolveMixSidechainRoutes(
        allRenderableTracks,
        wiredDetectorRoutes,
        input.scheduling.savedDetectorRoute
    );
    const {
        audibleByTrackId,
        soloGatedByTrackId,
        withheldPadTrackIds,
        withheldPadHostTrackIds,
        sendAudition: rawSendAudition,
    } = deriveEffectiveAudibility({
        tracks: projectTracks,
        soloMode: input.soloMode,
        stripTrackIds,
        padHostTrackIds,
        sidechainRoutes,
    });
    let sendAudition: SendAuditionFeederPlan = {
        ungatedFeederTrackIds: new Set(),
        feederMutedByTrackId: new Map(),
        directOutputMutedTrackIds: new Set(),
        allowedSendBusIdsByTrackId: new Map(),
    };
    if (sidechainRoutes !== undefined) {
        sendAudition = rawSendAudition;
    }
    const sourceTracks = allRenderableTracks.filter((track) => audibleByTrackId.get(track.id) ?? !track.muted);
    const busTrackIds = new Set(allRenderableTracks.filter((track) => track.kind === 'bus').map((track) => track.id));
    const trackTrackIds = new Set(allRenderableTracks.filter((track) => track.kind !== 'bus').map((track) => track.id));
    const cueSendOnlyTracks = resolveCueSendOnlyTracks({
        allRenderableTracks,
        sourceTracks,
        busTrackIds,
        wiredDetectorRoutes,
        sendAudition,
        soloGatedByTrackId,
    });
    return {
        allRenderableTracks,
        sourceTracks,
        scheduledTracks: [...sourceTracks, ...cueSendOnlyTracks],
        soloGatedByTrackId,
        withheldPadTrackIds,
        withheldPadHostTrackIds,
        sendAudition,
        busTrackIds,
        trackTrackIds,
    };
}
