import { type ClipGainEnvelope, type Track } from '#/modules/Arrangement/stores';
import { type PanLawDb } from '#/utils/audioLevelLaw';

import { panLawState } from '../engineAccess/panLawState';

import { affectsTrack } from './affectsTrack';
import { collectWiredSidechainDetectorRoutes } from './collectWiredSidechainDetectorRoutes';
import { listPrintedFieldRefs } from './listPrintedFieldRefs';
import { listPrintedTakeLaneRefs } from './listPrintedTakeLaneRefs';
import { listPrintedTrackRefs } from './listPrintedTrackRefs';
import { listToasterPadOrderRefs } from './listToasterPadOrderRefs';
import { type OfflineRenderProjectSource, type OfflineRenderSessionSource } from './OfflineRenderSource';
import { readPrintedAdjustmentLayer } from './readPrintedAdjustmentLayer';
import { readPrintedModulator } from './readPrintedModulator';
import { readPrintedTrack } from './readPrintedTrack';
import { readToasterPadOrder, type ToasterPadOrder } from './readToasterPadOrder';
import { resolveMuteHonoringTrackIds } from './resolveMuteHonoringTrackIds';
import { selectPrintedAutomationLanes } from './selectPrintedAutomationLanes';

/** The owner read models a subgraph print reads, live or captured. */
export type SubgraphPrintInputSource = Pick<
    OfflineRenderProjectSource,
    'tracks' | 'midi' | 'automationLanes' | 'sidechainRoutes' | 'takeLanes' | 'gainEnvelopes'
> &
    OfflineRenderSessionSource;

type MidiState = NonNullable<OfflineRenderProjectSource['midi']>;

type MidiClipRows = {
    clipId: string;
    notes: MidiState['notesByClipId'][string] | undefined;
    cc: MidiState['ccByClipId'][string] | undefined;
    pitchBend: MidiState['pitchBendByClipId'][string] | undefined;
};

/**
 * What of a source a render of one target with `targetMixer: 'keepLive'` (a freeze) can print,
 * selected by reference, and `refs`, every reference it was selected from in selection order: two
 * selections whose refs are identical select the same input, so comparing them costs no digest.
 */
export type SubgraphPrintInput = {
    targetTrackId: string;
    /** The target and every track its render builds, ordered by id. */
    tracks: readonly Track[];
    /** The pad each child of a Toaster among `tracks` prints on, by position in the caller's track order. */
    toasterPadOrders: readonly ToasterPadOrder[];
    /** The sidechain routes joining two of `tracks`, the only ones the render wires. */
    routes: readonly OfflineRenderProjectSource['sidechainRoutes'][number][];
    /** The tracks whose mute the render honours: the keys of the detectors `routes` wires. */
    muteHonoringTrackIds: ReadonlySet<string>;
    /** The lanes on `tracks`, except the target's own fader and pan lanes, which stay live, and any leader a follower reads, the target's own fader and pan lanes included when a follower on another track does. */
    automationLanes: readonly OfflineRenderProjectSource['automationLanes'][number][];
    midiRows: readonly MidiClipRows[];
    probabilitySeed: number | null;
    takeLanes: readonly NonNullable<OfflineRenderProjectSource['takeLanes']>['lanes'][number][];
    gainEnvelopes: readonly { clipId: string; envelope: ClipGainEnvelope | undefined }[];
    /** Canonical VCA tracks controlling a source of the render; the target's master stays live. */
    vcaTracks: readonly Track[];
    /** Per track of `tracks`: the adjustment layers reaching it, none for the target, whose strip stays live. */
    adjustmentLayersByTrack: readonly (readonly OfflineRenderSessionSource['adjustmentLayers'][number][])[];
    /** The modulators mapped onto a track of `tracks`. */
    modulators: readonly OfflineRenderSessionSource['modulators'][number][];
    /** Project pan law when upstream tracks besides `targetTrackId` are printed; null for single-track freezes. */
    upstreamPanLawDb: PanLawDb | null;
    refs: readonly unknown[];
};

type SelectSubgraphPrintInputInput = {
    targetTrackId: string;
    /** The render subgraph of the target, as the caller selects it for the render. */
    renderTracks: readonly Track[];
    source: SubgraphPrintInputSource;
};

function selectControllingVcaTracks(input: {
    projectTracks: readonly Track[];
    sourceTracks: readonly Track[];
    muteHonoringTrackIds: ReadonlySet<string>;
    refs: unknown[];
}): Readonly<{ vcaTracks: readonly Track[]; activeVcaTrackIds: ReadonlySet<string> }> {
    const { projectTracks, sourceTracks, muteHonoringTrackIds, refs } = input;
    const sourceVcaIds = new Set(
        sourceTracks.map((track) => track.vcaGroupId).filter((id): id is string => Boolean(id))
    );
    const muteHonoringVcaIds = new Set<string>();
    for (const track of sourceTracks) {
        if (muteHonoringTrackIds.has(track.id) && track.vcaGroupId) {
            muteHonoringVcaIds.add(track.vcaGroupId);
        }
    }
    const vcaTracks = projectTracks
        .filter((track) => track.kind === 'vca' && sourceVcaIds.has(track.id))
        .toSorted((left, right) => left.id.localeCompare(right.id));
    for (const vca of vcaTracks) {
        refs.push(vca.id, vca.gain, vca.disabled, vca.automationMode);
        if (muteHonoringVcaIds.has(vca.id)) {
            refs.push(vca.muted);
        }
    }
    const activeVcaTrackIds = new Set(
        vcaTracks.filter((vca) => !vca.disabled && vca.automationMode !== 'off').map((vca) => vca.id)
    );
    return { vcaTracks, activeVcaTrackIds };
}

function selectAdjustmentLayersByTrack(input: {
    tracks: readonly Track[];
    targetTrackId: string;
    allTrackIds: readonly string[];
    adjustmentLayers: SubgraphPrintInputSource['adjustmentLayers'];
    refs: unknown[];
}): SubgraphPrintInput['adjustmentLayersByTrack'] {
    const { tracks, targetTrackId, allTrackIds, adjustmentLayers, refs } = input;
    return tracks.map((track) => {
        if (track.id === targetTrackId) {
            return [];
        }
        return adjustmentLayers
            .filter((layer) => affectsTrack(layer, track.id, allTrackIds))
            .map((layer) => {
                refs.push(track.id, ...listPrintedFieldRefs(readPrintedAdjustmentLayer(layer)));
                return layer;
            });
    });
}

function selectPrintedMidiRows(
    clips: readonly Track['clips'][number][],
    midi: OfflineRenderProjectSource['midi'],
    refs: unknown[]
): MidiClipRows[] {
    return clips
        .filter((clip) => clip.type === 'midi')
        .map((clip) => {
            const notes = midi?.notesByClipId[clip.id];
            const cc = midi?.ccByClipId[clip.id];
            const pitchBend = midi?.pitchBendByClipId[clip.id];
            refs.push(notes, cc, pitchBend);
            return { clipId: clip.id, notes, cc, pitchBend };
        });
}

function collectTrackRefs(
    tracks: readonly Track[],
    targetTrackId: string,
    muteHonoringTrackIds: ReadonlySet<string>,
    refs: unknown[]
): void {
    for (const track of tracks) {
        const printed = readPrintedTrack({
            track,
            isTarget: track.id === targetTrackId,
            honoursMute: muteHonoringTrackIds.has(track.id),
        });
        refs.push(track.id, ...listPrintedTrackRefs(printed));
    }
}

/** Selects the input a keep-live subgraph render reads from `source`, without copying it. */
export function selectSubgraphPrintInput({
    targetTrackId,
    renderTracks,
    source,
}: SelectSubgraphPrintInputInput): SubgraphPrintInput {
    const refs: unknown[] = [];
    function take<Value>(value: Value): Value {
        refs.push(value);
        return value;
    }
    // A row of the session or take lanes is taken by the fields its print reads, as a track is.
    function takePrinted<Row>(row: Row, printedRefs: readonly unknown[]): Row {
        refs.push(...printedRefs);
        return row;
    }
    const toasterPadOrders = readToasterPadOrder(renderTracks);
    refs.push(...listToasterPadOrderRefs(toasterPadOrders));
    const tracks = renderTracks.toSorted((left, right) => left.id.localeCompare(right.id));
    const memberIds = new Set(tracks.map((track) => track.id));
    const routes = source.sidechainRoutes
        .filter((route) => memberIds.has(route.sourceTrackId) && memberIds.has(route.targetTrackId))
        .map(take);
    const muteHonoringTrackIds = resolveMuteHonoringTrackIds(collectWiredSidechainDetectorRoutes({ tracks, routes }));
    collectTrackRefs(tracks, targetTrackId, muteHonoringTrackIds, refs);
    const sourceTracks = tracks.filter((track) => track.id !== targetTrackId);
    const projectTracks = source.tracks?.tracks ?? [];
    const allTrackIds = projectTracks.map((track) => track.id);
    const { vcaTracks, activeVcaTrackIds } = selectControllingVcaTracks({
        projectTracks,
        sourceTracks,
        muteHonoringTrackIds,
        refs,
    });
    const clips = tracks.flatMap((track) => track.clips);
    const midi = source.midi;
    const automationLanes = selectPrintedAutomationLanes({
        lanes: source.automationLanes,
        memberIds,
        targetTrackId,
        vcaTrackIds: activeVcaTrackIds,
        takeRefs: (laneRefs) => refs.push(...laneRefs),
    });
    const midiRows = selectPrintedMidiRows(clips, midi, refs);
    const takeLanes = (source.takeLanes?.lanes ?? [])
        .filter((lane) => memberIds.has(lane.trackId))
        .map((lane) => takePrinted(lane, listPrintedTakeLaneRefs(lane)));
    const adjustmentLayersByTrack = selectAdjustmentLayersByTrack({
        tracks,
        targetTrackId,
        allTrackIds,
        adjustmentLayers: source.adjustmentLayers,
        refs,
    });
    return {
        targetTrackId,
        tracks,
        toasterPadOrders,
        routes,
        muteHonoringTrackIds,
        automationLanes,
        midiRows,
        probabilitySeed: take(midi?.probabilitySeed ?? null),
        takeLanes,
        gainEnvelopes: clips.map((clip) => ({ clipId: clip.id, envelope: take(source.gainEnvelopes[clip.id]) })),
        vcaTracks,
        adjustmentLayersByTrack,
        modulators: source.modulators
            .filter((modulator) => modulator.mappings.some((mapping) => memberIds.has(mapping.targetTrackId)))
            .map((modulator) => takePrinted(modulator, listPrintedFieldRefs(readPrintedModulator(modulator)))),
        upstreamPanLawDb: sourceTracks.length > 0 ? take(panLawState.panLawDb) : null,
        refs,
    };
}
