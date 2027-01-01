import * as Automerge from '@automerge/automerge';
import { assert, expect } from 'vitest';

import {
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultVcaGroupState,
    markerStore,
    sanitizeTrackSnapshot,
    trackStore,
    vcaGroupStore,
    type MarkerStoreState,
    type Track,
    type VcaGroupState,
} from '#/modules/Arrangement/stores';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { undoStore } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    getCrdtDoc,
    inspectCurrentAgentProjectRepairState,
    projectCrdtToStores,
    replaceCrdtDocInLineage,
} from '#/modules/CrdtDocument/useCases';
import {
    chordTrackStore,
    defaultGrooveTemplateState,
    grooveTemplateStore,
    midiStore,
    type ChordTrackState,
    type GrooveTemplateAssignment,
    type GrooveTemplateState,
    type MidiStoreState,
} from '#/modules/MIDI/stores';
import {
    defaultTransportState,
    timeSignatureMapStore,
    transportStore,
    type TimeSignatureMapStoreState,
    type TransportState,
} from '#/modules/Transport/stores';

import { arrangementStore, defaultArrangementStoreState, type ArrangementStoreState } from '../stores/arrangementStore';
import { defaultProjectStoreState, projectStore, type ProjectStoreState } from '../stores/projectStore';

export type DurableMidiState = Pick<MidiStoreState, 'notesByClipId' | 'ccByClipId' | 'pitchBendByClipId'>;

export type DurableTransportState = Omit<
    TransportState,
    'isPlaying' | 'isRecording' | 'overdubEnabled' | 'playheadPosition' | 'scheduleGrainMs'
>;
export type DurableProjectState = Pick<
    ProjectStoreState,
    | 'projectId'
    | 'name'
    | 'createdAt'
    | 'updatedAt'
    | 'keyRoot'
    | 'scaleName'
    | 'tuning'
    | 'panLawDb'
    | 'productionBrief'
>;
export type RawCrdtEntity<Value> = { deleted: boolean; value: Value };
export type RawGrooveTemplateState = {
    templates: Record<string, RawCrdtEntity<GrooveTemplateState['templates'][number]>>;
    assignments: Record<string, RawCrdtEntity<GrooveTemplateAssignment>>;
};
export type RawProjectRoot = {
    tracks: { tracks: Track[] };
    midi: DurableMidiState;
    automation: { lanes: AutomationLane[] };
    chordTrack: {
        enabled: boolean;
        events: Record<string, RawCrdtEntity<ChordTrackState['events'][number]>>;
    };
    transport: DurableTransportState;
    projectMeta: DurableProjectState;
    markers: MarkerStoreState;
    vcaGroups: VcaGroupState;
    grooveTemplates: RawGrooveTemplateState;
    arrangements: ArrangementStoreState;
    timeSignatureMap?: TimeSignatureMapStoreState;
};

export type DurableSnapshotInput = {
    tracks: readonly Track[];
    midi: DurableMidiState;
    chordTrack: ChordTrackState | null | undefined;
    automationLanes: readonly AutomationLane[];
    transport: DurableTransportState;
    projectMeta: DurableProjectState;
    markers: MarkerStoreState;
    vcaGroups: VcaGroupState;
    grooveTemplates: GrooveTemplateState;
    arrangements: ArrangementStoreState;
    timeSignatureMap: TimeSignatureMapStoreState;
};

export function cloneDurableTracks(tracks: readonly Track[]): Track[] {
    return sanitizeTrackSnapshot({ tracks: structuredClone(tracks), selectedTrackId: null }).tracks;
}

export function durableTransportState(state: TransportState | null | undefined): DurableTransportState {
    const {
        tempo,
        timeSignatureNumerator,
        timeSignatureDenominator,
        isLooping,
        loopStart,
        loopEnd,
        metronomeEnabled,
        metronomeVolume,
        punchInEnabled,
        punchInBeat,
        punchOutBeat,
        countInEnabled,
        countInBars,
        preRollEnabled,
        preRollBars,
        masterGain,
    } = state ?? defaultTransportState;
    return {
        tempo,
        timeSignatureNumerator,
        timeSignatureDenominator,
        isLooping,
        loopStart,
        loopEnd,
        metronomeEnabled,
        metronomeVolume,
        punchInEnabled,
        punchInBeat,
        punchOutBeat,
        countInEnabled,
        countInBars,
        preRollEnabled,
        preRollBars,
        masterGain,
    };
}

export function durableProjectState(state: ProjectStoreState | null | undefined): DurableProjectState {
    const { projectId, name, createdAt, updatedAt, keyRoot, scaleName, tuning, panLawDb, productionBrief } =
        state ?? defaultProjectStoreState;
    return structuredClone({
        projectId,
        name,
        createdAt,
        updatedAt,
        keyRoot,
        scaleName,
        tuning,
        panLawDb,
        productionBrief,
    });
}

function activeCrdtValues<Value>(entities: Record<string, RawCrdtEntity<Value>>): Value[] {
    return Object.entries(entities)
        .sort(([left], [right]) => left.localeCompare(right))
        .flatMap(([, entity]) => (entity.deleted ? [] : [structuredClone(entity.value)]));
}

export function durableSnapshot(input: DurableSnapshotInput) {
    const grooveTemplates = structuredClone(input.grooveTemplates);
    grooveTemplates.templates.sort((left, right) => left.id.localeCompare(right.id));
    grooveTemplates.assignments.sort(
        (left, right) =>
            left.consumerType.localeCompare(right.consumerType) || left.consumerId.localeCompare(right.consumerId)
    );
    return {
        tracks: cloneDurableTracks(input.tracks),
        notesByClipId: structuredClone(input.midi.notesByClipId),
        ccByClipId: structuredClone(input.midi.ccByClipId),
        pitchBendByClipId: structuredClone(input.midi.pitchBendByClipId),
        automationLanes: structuredClone(input.automationLanes),
        chordTrack: {
            enabled: input.chordTrack?.enabled ?? false,
            events: structuredClone(input.chordTrack?.events ?? []),
        },
        transport: structuredClone(input.transport),
        projectMeta: structuredClone(input.projectMeta),
        markers: structuredClone(input.markers),
        vcaGroups: structuredClone(input.vcaGroups),
        grooveTemplates,
        arrangements: structuredClone(input.arrangements),
        timeSignatureMap: structuredClone(input.timeSignatureMap),
    };
}

export function rawDurableSnapshot(doc: Automerge.Doc<RawProjectRoot>) {
    const raw = Automerge.toJS(doc);
    const events = activeCrdtValues(raw.chordTrack.events);
    events.sort((left, right) => left.beat - right.beat || left.id.localeCompare(right.id));
    return durableSnapshot({
        tracks: raw.tracks.tracks,
        midi: raw.midi,
        chordTrack: { enabled: raw.chordTrack.enabled, events },
        automationLanes: raw.automation.lanes,
        transport: raw.transport,
        projectMeta: raw.projectMeta,
        markers: raw.markers,
        vcaGroups: raw.vcaGroups,
        grooveTemplates: {
            templates: activeCrdtValues(raw.grooveTemplates.templates),
            assignments: activeCrdtValues(raw.grooveTemplates.assignments),
        },
        arrangements: raw.arrangements,
        timeSignatureMap: raw.timeSignatureMap ?? { changes: [] },
    });
}

export function projectedDurableSnapshot() {
    const midi = midiStore.value ?? { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };
    return durableSnapshot({
        tracks: trackStore.value?.tracks ?? [],
        midi,
        chordTrack: chordTrackStore.value,
        automationLanes: automationStore.value?.lanes ?? [],
        transport: durableTransportState(transportStore.value),
        projectMeta: durableProjectState(projectStore.value),
        markers: markerStore.value ?? { markers: [], sections: [] },
        vcaGroups: vcaGroupStore.value ?? defaultVcaGroupState,
        grooveTemplates: grooveTemplateStore.value ?? defaultGrooveTemplateState,
        arrangements: arrangementStore.value ?? defaultArrangementStoreState,
        timeSignatureMap: timeSignatureMapStore.value ?? { changes: [] },
    });
}

export function emptyDurableProjection() {
    return durableSnapshot({
        tracks: [],
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        chordTrack: null,
        automationLanes: [],
        transport: durableTransportState(null),
        projectMeta: { ...durableProjectState(null), projectId: undefined },
        markers: { markers: [], sections: [] },
        vcaGroups: defaultVcaGroupState,
        grooveTemplates: defaultGrooveTemplateState,
        arrangements: defaultArrangementStoreState,
        timeSignatureMap: { changes: [] },
    });
}

export async function expectRealMidiEditCanBeUndone(clipId: string): Promise<void> {
    const current = getCrdtDoc<RawProjectRoot>('root');
    assert.isDefined(current, 'Glass Canopy document before a real edit');
    const originalRawNotes = structuredClone(rawDurableSnapshot(current).notesByClipId[clipId]);
    const originalProjectedNotes = structuredClone(midiStore.value?.notesByClipId[clipId]);
    assert.isDefined(originalRawNotes, 'raw theme notes');
    expect(originalProjectedNotes).toEqual(originalRawNotes);
    const originalPastLength = undoStore.value?.past.length ?? 0;
    const originalFutureLength = undoStore.value?.future.length ?? 0;
    const addedNote = {
        id: 'glass-canopy-editability-note',
        pitch: 79,
        startBeat: 3.75,
        duration: 0.25,
        velocity: 72,
    };

    await executeAppAction({ type: 'addNotes', payload: { clipId, notes: [addedNote] } });

    const edited = getCrdtDoc<RawProjectRoot>('root');
    assert.isDefined(edited, 'Glass Canopy document after a real edit');
    const editedNotes = [
        { source: 'raw CRDT', notes: rawDurableSnapshot(edited).notesByClipId[clipId] },
        { source: 'MIDI projection', notes: midiStore.value?.notesByClipId[clipId] },
    ];
    for (const { source, notes } of editedNotes) {
        expect(notes, `${source} contains the edit`).toHaveLength(originalRawNotes.length + 1);
        expect(notes, `${source} contains the added note`).toContainEqual(expect.objectContaining(addedNote));
    }
    expect(undoStore.value?.past).toHaveLength(originalPastLength + 1);
    expect(undoStore.value?.past.at(-1)?.label).toBe('Add 1 MIDI note');
    expect(undoStore.value?.future).toHaveLength(originalFutureLength);

    await executeAppAction({ type: 'undo' });

    const undone = getCrdtDoc<RawProjectRoot>('root');
    assert.isDefined(undone, 'Glass Canopy document after Undo');
    expect(rawDurableSnapshot(undone).notesByClipId[clipId], 'Undo restores raw CRDT notes exactly').toEqual(
        originalRawNotes
    );
    expect(midiStore.value?.notesByClipId[clipId], 'Undo restores the MIDI projection exactly').toEqual(
        originalProjectedNotes
    );
    expect(undoStore.value?.past).toHaveLength(originalPastLength);
    expect(undoStore.value?.future).toHaveLength(originalFutureLength + 1);
}

export type RawDurableSnapshot = ReturnType<typeof rawDurableSnapshot>;

export function expectColdReopenPreservesDurableState(
    checkDemoContents: (originalRaw: RawDurableSnapshot) => void
): void {
    const current = getCrdtDoc<RawProjectRoot>('root');
    assert.isDefined(current, 'Glass Canopy root document');
    const originalRaw = rawDurableSnapshot(current);
    const originalProjection = projectedDurableSnapshot();
    for (const key of Object.keys(originalProjection) as Array<keyof typeof originalProjection>) {
        expect(originalRaw[key], `initial raw CRDT ${key} matches its projection`).toEqual(originalProjection[key]);
    }
    checkDemoContents(originalRaw);

    flushAutomergeStorageWrites();
    const loaded = Automerge.load<RawProjectRoot>(Automerge.save(current));
    expect(rawDurableSnapshot(loaded), 'serialized raw CRDT truth survives Automerge.load').toEqual(originalRaw);
    resetAutomergeStorageProjections('root');
    expect(projectedDurableSnapshot(), 'reopen starts from independently cleared projections').toEqual(
        emptyDurableProjection()
    );
    replaceCrdtDocInLineage({ id: 'root', doc: loaded });
    expect(inspectCurrentAgentProjectRepairState(), 'loaded project repair inspection').toBeNull();
    expect(agentProjectRepairStateStore.value, 'published repair gate before hydration').toBeNull();

    projectCrdtToStores({ resetProjections: true });
    expect(inspectCurrentAgentProjectRepairState(), 'reopened project repair inspection').toBeNull();
    expect(agentProjectRepairStateStore.value, 'published repair gate after hydration').toBeNull();
    const reopened = getCrdtDoc<RawProjectRoot>('root');
    assert.isDefined(reopened, 'reopened Glass Canopy root document');
    const reopenedRaw = rawDurableSnapshot(reopened);
    const reopenedProjection = projectedDurableSnapshot();
    expect(reopenedRaw, 'reopened raw CRDT truth').toEqual(originalRaw);
    expect(reopenedProjection, 'freshly hydrated projections').toEqual(originalProjection);
    expect(reopenedProjection, 'reopened projections match reopened raw CRDT truth').toEqual(reopenedRaw);
}
