import { type SendAuditionFeederPlan, deriveEffectiveAudibility } from '#/modules/Arrangement/stores';

import { hostsPadOutputs } from '../deviceCapabilities/hostsPadOutputs';

import { type captureOfflineRenderInput } from './captureOfflineRenderInput';
import { collectWiredSidechainDetectorRoutes } from './collectWiredSidechainDetectorRoutes';
import { resolveSavedOfflineDetectorRoute } from './resolveSavedOfflineDetectorRoute';
import { shouldCreateOfflineStrip } from './shouldCreateOfflineStrip';

/** Keep cue-send sources audible through the same mute/solo topology as live playback. */
export function resolveOfflineMixAudibility(input: ReturnType<typeof captureOfflineRenderInput>) {
    const { tracks, midi } = input.renderContext;
    // Exclude muted, disabled, and structural (folder) tracks from the render.
    // We MUST include folder tracks if they contain a Toaster device, because
    // child tracks send MIDI to the parent Toaster device to generate audio.
    const allRenderableTracks =
        tracks && midi ? tracks.tracks.filter((track) => !track.disabled && shouldCreateOfflineStrip(track)) : [];
    // Effective audibility (mute ∪ solo): the offline mixdown consumes the
    // same Arrangement read model the live solo path does, so a soloed
    // session exports exactly the tracks the engineer monitors (OE-4).
    //
    // Mirror the live solo path's ambiguous-owner guard (#593): a track id
    // that appears more than once in the document has no unambiguous solo
    // owner, so — exactly as toggleTrackState/applySoloLogic does — it is
    // dropped from the strip-id set and can neither engage nor answer solo.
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
    const resolvedSavedDetector = resolveSavedOfflineDetectorRoute({
        savedDetectorRoute: input.scheduling.savedDetectorRoute,
        tracks: allRenderableTracks,
    });
    const sidechainRoutes =
        resolvedSavedDetector === null
            ? wiredDetectorRoutes
            : [
                  ...wiredDetectorRoutes,
                  {
                      sourceTrackId: resolvedSavedDetector.sourceTrack.id,
                      targetTrackId: resolvedSavedDetector.targetTrack.id,
                  },
              ];
    const hasRenderableSidechainRoutes = sidechainRoutes.length > 0;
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
        sidechainRoutes: hasRenderableSidechainRoutes ? sidechainRoutes : undefined,
    });
    let sendAudition: SendAuditionFeederPlan = {
        ungatedFeederTrackIds: new Set(),
        feederMutedByTrackId: new Map(),
        directOutputMutedTrackIds: new Set(),
        allowedSendBusIdsByTrackId: new Map(),
    };
    if (hasRenderableSidechainRoutes) {
        sendAudition = rawSendAudition;
    }
    const sourceTracks = allRenderableTracks.filter((track) => audibleByTrackId.get(track.id) ?? !track.muted);
    // FX-8 — a muted track is silenced by its own `postFaderGain`, which sits
    // downstream of the pre-fader send tap. Live, that leaves its pre-fader
    // (cue) sends still feeding their buses, which is the defining property of
    // a pre-fader tap. The mixdown expressed the mute a second time by refusing
    // to schedule the track at all, so export silently lost cue-send content the
    // engineer was monitoring. Those tracks are scheduled again; their strip's
    // mute node still keeps their direct output out of the mix.
    //
    // Solo-gated tracks stay excluded unless they remain ungated as send/sidechain
    // feeders feeding a soloed destination (`sendAudition.ungatedFeederTrackIds`).
    // Muted, non-solo-gated tracks feeding a pre-fader sidechain route into a
    // renderable target are also scheduled so their pre-fader tap drives the key.
    const busTrackIds = new Set(allRenderableTracks.filter((track) => track.kind === 'bus').map((track) => track.id));
    const trackTrackIds = new Set(allRenderableTracks.filter((track) => track.kind !== 'bus').map((track) => track.id));
    const sourceTrackIds = new Set(sourceTracks.map((track) => track.id));
    const preFaderSidechainSourceIds = new Set(
        wiredDetectorRoutes.filter((route) => route.tap === 'pre-fader').map((route) => route.sourceTrackId)
    );
    const cueSendOnlyTracks = allRenderableTracks.filter((track) => {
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
    const scheduledTracks = [...sourceTracks, ...cueSendOnlyTracks];

    return {
        allRenderableTracks,
        sourceTracks,
        scheduledTracks,
        soloGatedByTrackId,
        withheldPadTrackIds,
        withheldPadHostTrackIds,
        sendAudition,
        busTrackIds,
        trackTrackIds,
    };
}
