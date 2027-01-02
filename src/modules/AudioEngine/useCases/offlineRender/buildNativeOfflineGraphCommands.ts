/**
 * Builds the strip-creation and routing `AudioGraphCommand` batches for the
 * native offline render (#2225, #7512).
 */

import { findActiveVcaTrack, type SendAuditionFeederPlan, type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphAddSendCommand, type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { panLawState } from '../engineAccess/panLawState';
// Project truth spells a built-in's parameters as the ids a panel authors; the
// native mapper resolves them against the engine's own vocabulary and refuses
// the whole batch, by strip, over one it cannot name (#3893).
import { projectDeviceForNativeBody } from '../livePlayback/projectDeviceForNativeBody';

import { buildActiveVcaTrackCommands } from './buildActiveVcaTrackCommands';
import { buildNativeOfflineDetectorCommands } from './buildNativeOfflineDetectorCommands';
import { type captureOfflineRenderInput } from './captureOfflineRenderInput';
import { collectDisabledOutputSinks } from './collectDisabledOutputSinks';
import { createDisabledSinkStripCommand } from './createDisabledSinkStripCommand';
import { expandRoutingStripIds } from './expandRoutingStripIds';
import { resolveOutputTarget } from './resolveOutputTarget';
import { type SavedOfflineDetectorRoute } from './resolveSavedOfflineDetectorRoute';

type NativeOfflineGraphCaptured = Pick<
    ReturnType<typeof captureOfflineRenderInput>,
    'nativeDevices' | 'renderContext'
> & {
    scheduling?: Pick<ReturnType<typeof captureOfflineRenderInput>['scheduling'], 'savedDetectorRoute'>;
};

export type BuildNativeOfflineGraphCommandsInput = Readonly<{
    renderableTracks: readonly Track[];
    projectTracks?: readonly Track[];
    captured?: NativeOfflineGraphCaptured;
    savedDetectorRoute?: SavedOfflineDetectorRoute | null;
    engineIncarnation?: string;
    contributingTrackIds: ReadonlySet<string>;
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
    sendAudition?: SendAuditionFeederPlan;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
}>;

function sendTap(preFader: boolean): AudioGraphAddSendCommand['tap'] {
    if (preFader) {
        return 'pre-fader';
    }
    return 'post-fader';
}

/**
 * The sends the native graph has a path for, from a track or a bus alike — the
 * same admission as live `sendCommands` in `projectLiveGraphTopology`: no send
 * naming a bus this render did not build, which the Web Audio render does not
 * wire either.
 */
function sendCommands(input: {
    track: Track;
    busStripIds: ReadonlySet<string>;
    allowedSendBusIds?: ReadonlySet<string>;
}): AudioGraphAddSendCommand[] {
    const { track, busStripIds, allowedSendBusIds } = input;
    return track.sends
        .filter((send) => busStripIds.has(send.busId))
        .map((send): AudioGraphAddSendCommand => {
            const command: AudioGraphAddSendCommand = {
                kind: 'add-send',
                trackId: track.id,
                busId: send.busId,
                tap: sendTap(send.preFader),
                level: send.level,
            };
            if (allowedSendBusIds !== undefined && !allowedSendBusIds.has(send.busId)) {
                return { ...command, soloGated: true };
            }
            return command;
        });
}

function resolveNativeRoutingSets(input: BuildNativeOfflineGraphCommandsInput) {
    const { renderableTracks } = input;
    const projectTracks = input.projectTracks ?? input.captured?.renderContext.tracks?.tracks ?? renderableTracks;
    const disabledSinks = collectDisabledOutputSinks(renderableTracks, projectTracks);
    const busIds = new Set(renderableTracks.filter((track) => track.kind === 'bus').map((track) => track.id));
    const trackIds = new Set(renderableTracks.filter((track) => track.kind !== 'bus').map((track) => track.id));
    const { routingBusIds, routingTrackIds } = expandRoutingStripIds(busIds, trackIds, disabledSinks);
    return { projectTracks, disabledSinks, busIds, routingBusIds, routingTrackIds };
}

function resolveStripDevices(track: Track, captured?: Pick<NativeOfflineGraphCaptured, 'nativeDevices'>) {
    return track.devices.map((device) => {
        if (captured) {
            return captured.nativeDevices.get(device.id) ?? device;
        }
        return projectDeviceForNativeBody(device);
    });
}

function buildTrackStripState({
    track,
    projectTracks,
    soloGatedByTrackId,
    sendAudition,
    vcaMultiplierByTrackId,
}: {
    track: Track;
    projectTracks: readonly Track[];
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
    sendAudition?: SendAuditionFeederPlan;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
}) {
    const activeVca = findActiveVcaTrack(track.vcaGroupId, projectTracks);
    let soloGated = soloGatedByTrackId.get(track.id) ?? false;
    if (sendAudition?.ungatedFeederTrackIds.has(track.id)) {
        soloGated = false;
    }
    const state: {
        gain: number;
        pan: number;
        muted: boolean;
        soloGated: boolean;
        soloGateAuthoritative?: boolean;
        directOutputMuted?: boolean;
        vcaMultiplier: number;
        soloed?: boolean;
        soloSafe?: boolean;
        vcaId?: string | null;
    } = {
        gain: track.gain,
        pan: track.pan,
        muted: track.muted,
        soloGated,
        soloGateAuthoritative: true,
        vcaMultiplier: activeVca ? 1 : (vcaMultiplierByTrackId.get(track.id) ?? 1),
    };
    if (sendAudition?.directOutputMutedTrackIds.has(track.id)) {
        state.directOutputMuted = true;
    }
    if (track.soloed) {
        state.soloed = true;
    }
    if (track.kind === 'master' || track.soloSafe) {
        state.soloSafe = true;
    }
    if (activeVca) {
        state.vcaId = activeVca.id;
    }
    return state;
}

function buildNativeStripCommands({
    renderableTracks,
    projectTracks,
    disabledSinks,
    contributingTrackIds,
    soloGatedByTrackId,
    sendAudition,
    vcaMultiplierByTrackId,
    captured,
}: {
    renderableTracks: readonly Track[];
    projectTracks: readonly Track[];
    disabledSinks: readonly Track[];
    contributingTrackIds: ReadonlySet<string>;
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
    sendAudition?: SendAuditionFeederPlan;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
    captured?: NativeOfflineGraphCaptured;
}): AudioGraphCommand[] {
    const vcaCommands = buildActiveVcaTrackCommands(projectTracks, renderableTracks);
    const renderableCommands = renderableTracks.map((track): AudioGraphCommand => {
        const state = buildTrackStripState({
            track,
            projectTracks,
            soloGatedByTrackId,
            sendAudition,
            vcaMultiplierByTrackId,
        });
        const devices = resolveStripDevices(track, captured);
        const shared = {
            name: track.name,
            state,
            devices,
            honorMuted: true,
            contributesAudio: contributingTrackIds.has(track.id),
        };
        if (track.kind === 'bus') {
            return { kind: 'create-bus-strip', busId: track.id, ...shared };
        }
        if (track.kind === 'master') {
            return { kind: 'create-track-strip', trackId: track.id, ...shared, bypassPanLaw: true };
        }
        return { kind: 'create-track-strip', trackId: track.id, ...shared };
    });
    return [
        ...vcaCommands,
        ...renderableCommands,
        ...disabledSinks.map(createDisabledSinkStripCommand),
        { kind: 'set-pan-law', panLawDb: panLawState.panLawDb, smoothed: false },
    ];
}

function buildNativeRoutingCommands({
    renderableTracks,
    disabledSinks,
    busIds,
    routingBusIds,
    routingTrackIds,
    sendAudition,
}: {
    renderableTracks: readonly Track[];
    disabledSinks: readonly Track[];
    busIds: ReadonlySet<string>;
    routingBusIds: ReadonlySet<string>;
    routingTrackIds: ReadonlySet<string>;
    sendAudition?: SendAuditionFeederPlan;
}): AudioGraphCommand[] {
    return [
        ...renderableTracks.flatMap((track): AudioGraphCommand[] => [
            {
                kind: 'set-track-output',
                trackId: track.id,
                target: resolveOutputTarget({
                    outputId: track.outputId,
                    busStripIds: routingBusIds,
                    trackStripIds: routingTrackIds,
                }),
            },
            ...sendCommands({
                track,
                busStripIds: busIds,
                allowedSendBusIds: sendAudition?.allowedSendBusIdsByTrackId.get(track.id),
            }),
        ]),
        ...disabledSinks.map((sink): AudioGraphCommand => ({
            kind: 'set-track-output',
            trackId: sink.id,
            target: { kind: 'master' },
        })),
    ];
}

/**
 * Builds the strip and routing commands for `renderOfflineWithNativeEngine`.
 */
export function buildNativeOfflineGraphCommands(
    input: BuildNativeOfflineGraphCommandsInput
): Readonly<{ stripCommands: AudioGraphCommand[]; routingCommands: AudioGraphCommand[] }> {
    const {
        renderableTracks,
        captured,
        contributingTrackIds,
        soloGatedByTrackId,
        sendAudition,
        vcaMultiplierByTrackId,
    } = input;
    const { projectTracks, disabledSinks, busIds, routingBusIds, routingTrackIds } = resolveNativeRoutingSets(input);
    const stripCommands = buildNativeStripCommands({
        renderableTracks,
        projectTracks,
        disabledSinks,
        contributingTrackIds,
        soloGatedByTrackId,
        sendAudition,
        vcaMultiplierByTrackId,
        captured,
    });
    let savedDetectorRoute = input.captured?.scheduling?.savedDetectorRoute;
    if (input.savedDetectorRoute !== undefined) {
        savedDetectorRoute = input.savedDetectorRoute;
    }
    const routingCommands = [
        ...buildNativeRoutingCommands({
            renderableTracks,
            disabledSinks,
            busIds,
            routingBusIds,
            routingTrackIds,
            sendAudition,
        }),
        ...buildNativeOfflineDetectorCommands({
            savedDetectorRoute,
            renderableTracks,
            contributingTrackIds,
            engineIncarnation: input.engineIncarnation ?? '',
        }),
    ];
    return { stripCommands, routingCommands };
}
