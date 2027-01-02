import { findActiveVcaTrack, type Track } from '#/modules/Arrangement/stores';

import {
    type AudioGraphAddSendCommand,
    type AudioGraphCommand,
    type AudioGraphCreateVcaTrackCommand,
    type AudioGraphDevice,
    type AudioGraphRouteTarget,
} from '../../models/AudioGraphBackend';
import { panLawState } from '../engineAccess/panLawState';

import { buildActiveVcaTrackCommands } from './buildActiveVcaTrackCommands';
import { buildNativeOfflineDetectorCommands } from './buildNativeOfflineDetectorCommands';
import { isTrackMutedWithVca } from './isTrackMutedWithVca';
import { type TargetMixerDisposition } from './projectStripTrack';
import { resolveContributorVcaMultiplier } from './resolveContributorVcaMultiplier';
import { resolveOutputTarget } from './resolveOutputTarget';
import { type SavedOfflineDetectorRoute } from './resolveSavedOfflineDetectorRoute';

type BuildNativeSubgraphGraphCommandsInput = Readonly<{
    /** Subgraph tracks already shaped by `projectStripTrack` and the target's send option. */
    renderableTracks: readonly Track[];
    projectTracks: readonly Track[];
    targetTrackId: string;
    printTrackIds: readonly string[];
    includeAutomation: boolean;
    targetMixer?: TargetMixerDisposition;
    includeTargetVca: boolean;
    contributingTrackIds: ReadonlySet<string>;
    honorMutedTrackIds: ReadonlySet<string>;
    savedDetectorRoute?: SavedOfflineDetectorRoute | null;
    engineIncarnation?: string;
    projectDevice: (device: Track['devices'][number]) => AudioGraphDevice;
}>;

type ResolvedSubgraphCommandsInput = BuildNativeSubgraphGraphCommandsInput & Readonly<{ silentSinkBusId: string }>;

type SubgraphRoutingSets = Readonly<{
    busIds: ReadonlySet<string>;
    trackIds: ReadonlySet<string>;
    stripIds: ReadonlySet<string>;
    silentSinkBusId: string;
}>;

const SILENT_SINK_BASE_ID = 'native-subgraph-silent-sink';

function sendTap(preFader: boolean): AudioGraphAddSendCommand['tap'] {
    if (preFader) {
        return 'pre-fader';
    }
    return 'post-fader';
}

function resolveSilentSinkBusId(stripIds: ReadonlySet<string>): string {
    if (!stripIds.has(SILENT_SINK_BASE_ID)) {
        return SILENT_SINK_BASE_ID;
    }
    let suffix = 1;
    while (stripIds.has(`${SILENT_SINK_BASE_ID}-${String(suffix)}`)) {
        suffix += 1;
    }
    return `${SILENT_SINK_BASE_ID}-${String(suffix)}`;
}

function shouldBindSubgraphVca(options: {
    activeVcaId: string | undefined;
    isTarget: boolean;
    includeTargetVca: boolean;
    includeAutomation: boolean;
}): boolean {
    if (options.activeVcaId === undefined) {
        return false;
    }
    if (!options.isTarget) {
        return true;
    }
    return options.includeTargetVca && options.includeAutomation;
}

function buildSubgraphStripState(track: Track, input: ResolvedSubgraphCommandsInput) {
    const isTarget = track.id === input.targetTrackId;
    const activeVca = findActiveVcaTrack(track.vcaGroupId, input.projectTracks);
    const bindsVca = shouldBindSubgraphVca({
        activeVcaId: activeVca?.id,
        isTarget,
        includeTargetVca: input.includeTargetVca,
        includeAutomation: input.includeAutomation,
    });
    const state: {
        gain: number;
        pan: number;
        muted: boolean;
        soloGated: boolean;
        vcaMultiplier: number;
        vcaId?: string;
    } = {
        gain: track.gain,
        pan: track.pan,
        muted: isTrackMutedWithVca(track, input.projectTracks),
        // Subgraph prints force-unmute deliverable strips except sidechain keys
        // (`honorMuted` carries that distinction); they never solo-gate.
        soloGated: false,
        vcaMultiplier: 1,
    };
    if (bindsVca && activeVca) {
        state.vcaId = activeVca.id;
        return state;
    }
    state.vcaMultiplier = resolveContributorVcaMultiplier({
        track,
        isTarget,
        tracks: input.projectTracks,
        includeTargetVca: input.includeTargetVca,
    });
    return state;
}

/**
 * Subgraph contributors ignore VCA mute and nothing solo-gates, whereas native
 * VCA mute and solo apply regardless of strip mute/solo state. Only the VCA's
 * `gain` and `vcaId` bindings travel on subgraph VCA commands.
 */
function neutralizeSubgraphVcaSoloAndMute(
    commands: AudioGraphCreateVcaTrackCommand[]
): AudioGraphCreateVcaTrackCommand[] {
    return commands.map((command) => ({ ...command, muted: false, soloed: false }));
}

function buildSubgraphStripCommands(input: ResolvedSubgraphCommandsInput): AudioGraphCommand[] {
    const stripCommands = input.renderableTracks.map((track): AudioGraphCommand => {
        const shared = {
            name: track.name,
            state: buildSubgraphStripState(track, input),
            devices: track.devices.map(input.projectDevice),
            honorMuted: input.honorMutedTrackIds.has(track.id),
            contributesAudio: input.contributingTrackIds.has(track.id),
        };
        if (track.kind === 'bus') {
            return { kind: 'create-bus-strip', busId: track.id, ...shared };
        }
        const bypassPanLaw =
            track.id === input.targetTrackId && (input.targetMixer === 'keepLive' || !input.includeAutomation);
        if (bypassPanLaw) {
            return { kind: 'create-track-strip', trackId: track.id, ...shared, bypassPanLaw: true };
        }
        return { kind: 'create-track-strip', trackId: track.id, ...shared };
    });
    const sinkStrip: AudioGraphCommand = {
        kind: 'create-bus-strip',
        busId: input.silentSinkBusId,
        name: 'Subgraph silent sink',
        state: { gain: 1, pan: 0, muted: true, soloGated: false, vcaMultiplier: 1 },
        devices: [],
        honorMuted: true,
        contributesAudio: false,
    };
    const vcaCommands = neutralizeSubgraphVcaSoloAndMute(
        buildActiveVcaTrackCommands(input.projectTracks, input.renderableTracks)
    );
    return [
        ...vcaCommands,
        ...stripCommands,
        sinkStrip,
        { kind: 'set-pan-law', panLawDb: panLawState.panLawDb, smoothed: false },
    ];
}

function resolveSubgraphOutputTarget(
    track: Track,
    input: ResolvedSubgraphCommandsInput,
    sets: SubgraphRoutingSets
): AudioGraphRouteTarget {
    if (track.id === input.targetTrackId || input.printTrackIds.includes(track.id)) {
        return { kind: 'master' };
    }
    // Only strips this render built carry a track's direct output in the
    // subgraph; an orphan direct output must not leak into master, where
    // native renders. Sends still feed their return buses below.
    if (sets.stripIds.has(track.outputId)) {
        return resolveOutputTarget({
            outputId: track.outputId,
            busStripIds: sets.busIds,
            trackStripIds: sets.trackIds,
        });
    }
    return { kind: 'bus', busId: sets.silentSinkBusId };
}

function buildSubgraphRoutingCommands(
    input: ResolvedSubgraphCommandsInput,
    sets: SubgraphRoutingSets
): AudioGraphCommand[] {
    const routing: AudioGraphCommand[] = [];
    for (const track of input.renderableTracks) {
        routing.push({
            kind: 'set-track-output',
            trackId: track.id,
            target: resolveSubgraphOutputTarget(track, input, sets),
        });
        for (const send of track.sends) {
            if (!sets.busIds.has(send.busId)) {
                continue;
            }
            routing.push({
                kind: 'add-send',
                trackId: track.id,
                busId: send.busId,
                tap: sendTap(send.preFader),
                level: send.level,
            });
        }
    }
    routing.push({ kind: 'set-track-output', trackId: sets.silentSinkBusId, target: { kind: 'master' } });
    routing.push(
        ...buildNativeOfflineDetectorCommands({
            savedDetectorRoute: input.savedDetectorRoute,
            renderableTracks: input.renderableTracks,
            contributingTrackIds: input.contributingTrackIds,
            engineIncarnation: input.engineIncarnation ?? '',
        })
    );
    return routing;
}

/** Strip and routing batches for a native subgraph print, targeting native master as the print bus. */
export function buildNativeSubgraphGraphCommands(
    input: BuildNativeSubgraphGraphCommandsInput
): Readonly<{ stripCommands: AudioGraphCommand[]; routingCommands: AudioGraphCommand[] }> {
    const busIds = new Set(input.renderableTracks.filter((track) => track.kind === 'bus').map((track) => track.id));
    const trackIds = new Set(input.renderableTracks.filter((track) => track.kind !== 'bus').map((track) => track.id));
    const stripIds = new Set(input.renderableTracks.map((track) => track.id));
    const silentSinkBusId = resolveSilentSinkBusId(stripIds);
    const resolved: ResolvedSubgraphCommandsInput = { ...input, silentSinkBusId };
    const sets: SubgraphRoutingSets = { busIds, trackIds, stripIds, silentSinkBusId };
    return {
        stripCommands: buildSubgraphStripCommands(resolved),
        routingCommands: buildSubgraphRoutingCommands(resolved, sets),
    };
}
