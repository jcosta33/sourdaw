import * as Automerge from '@automerge/automerge';
import { assert, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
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
import {
    getFactoryDrumKitByIndex,
    projectNoteExpressionCurves,
    resolveDrumKitBy,
} from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { executeAppAction, getUndoRedoHandlers } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    inspectCurrentAgentProjectRepairState,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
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
import { getMidiNoteTransformHandlers, projectChannelBend } from '#/modules/MIDI/useCases';
import { getDrumKitDefByIndex } from '#/modules/Synth/useCases';
import {
    defaultTransportState,
    timeSignatureMapStore,
    transportStore,
    type TimeSignatureMapStoreState,
    type TransportState,
} from '#/modules/Transport/stores';
import { getTimeSignatureAtBeat } from '#/modules/Transport/useCases';

import { handleCreateProjectFromTemplate } from '../../../../handlers/projectTemplate/handleCreateProjectFromTemplate';
import {
    arrangementStore,
    defaultArrangementStoreState,
    type ArrangementStoreState,
} from '../../../../stores/arrangementStore';
import { defaultProjectStoreState, projectStore, type ProjectStoreState } from '../../../../stores/projectStore';

import {
    GLASS_CANOPY_EXPECTED_AUTOMATION,
    GLASS_CANOPY_EXPECTED_FERMENTER_PARAMETERS,
} from './glassCanopyExpectedState';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
}));

function absoluteNotes(track: Track) {
    return track.clips.flatMap((clip) => {
        const notes = midiStore.value?.notesByClipId[clip.id];
        assert.isDefined(notes, clip.name);
        return notes.map((note) => ({ ...note, absoluteStart: clip.startBeat + note.startBeat }));
    });
}

type DurableMidiState = Pick<MidiStoreState, 'notesByClipId' | 'ccByClipId' | 'pitchBendByClipId'>;

type DurableTransportState = Omit<
    TransportState,
    'isPlaying' | 'isRecording' | 'overdubEnabled' | 'playheadPosition' | 'scheduleGrainMs'
>;
type DurableProjectState = Pick<
    ProjectStoreState,
    'projectId' | 'name' | 'createdAt' | 'updatedAt' | 'keyRoot' | 'scaleName' | 'tuning' | 'productionBrief'
>;
type RawCrdtEntity<Value> = { deleted: boolean; value: Value };
type RawGrooveTemplateState = {
    templates: Record<string, RawCrdtEntity<GrooveTemplateState['templates'][number]>>;
    assignments: Record<string, RawCrdtEntity<GrooveTemplateAssignment>>;
};
type RawProjectRoot = {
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

type DurableSnapshotInput = {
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

function cloneDurableTracks(tracks: readonly Track[]): Track[] {
    return sanitizeTrackSnapshot({ tracks: structuredClone(tracks), selectedTrackId: null }).tracks;
}

function durableTransportState(state: TransportState | null | undefined): DurableTransportState {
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

function durableProjectState(state: ProjectStoreState | null | undefined): DurableProjectState {
    const { projectId, name, createdAt, updatedAt, keyRoot, scaleName, tuning, productionBrief } =
        state ?? defaultProjectStoreState;
    return structuredClone({ projectId, name, createdAt, updatedAt, keyRoot, scaleName, tuning, productionBrief });
}

function activeCrdtValues<Value>(entities: Record<string, RawCrdtEntity<Value>>): Value[] {
    return Object.entries(entities)
        .sort(([left], [right]) => left.localeCompare(right))
        .flatMap(([, entity]) => (entity.deleted ? [] : [structuredClone(entity.value)]));
}

function durableSnapshot(input: DurableSnapshotInput) {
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

function rawDurableSnapshot(doc: Automerge.Doc<RawProjectRoot>) {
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

function projectedDurableSnapshot() {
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

function emptyDurableProjection() {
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

function expectFourFourMeter(): void {
    expect([transportStore.value?.timeSignatureNumerator, transportStore.value?.timeSignatureDenominator]).toEqual([
        4, 4,
    ]);
    expect([0, 4, 332, 335].map((beat) => getTimeSignatureAtBeat(beat))).toEqual([
        { numerator: 4, denominator: 4 },
        { numerator: 4, denominator: 4 },
        { numerator: 4, denominator: 4 },
        { numerator: 4, denominator: 4 },
    ]);
}

async function expectRealMidiEditCanBeUndone(clipId: string): Promise<void> {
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

function expectColdReopenPreservesDurableState(): void {
    const current = getCrdtDoc<RawProjectRoot>('root');
    assert.isDefined(current, 'Glass Canopy root document');
    const originalRaw = rawDurableSnapshot(current);
    const originalProjection = projectedDurableSnapshot();
    for (const key of Object.keys(originalProjection) as Array<keyof typeof originalProjection>) {
        expect(originalRaw[key], `initial raw CRDT ${key} matches its projection`).toEqual(originalProjection[key]);
    }
    expect(originalRaw.tracks).toHaveLength(51);
    expect(originalRaw.tracks.filter((track) => track.kind === 'midi')).toHaveLength(30);
    expect(
        originalRaw.tracks.flatMap((track) => track.devices).filter((device) => device.type === 'levain')
    ).toHaveLength(10);
    expect(
        originalRaw.tracks.flatMap((track) => track.devices).filter((device) => device.type === 'fermenter')
    ).toHaveLength(4);
    expect(Object.keys(originalRaw.notesByClipId)).toHaveLength(30);
    expect(Object.values(originalRaw.notesByClipId).every((notes) => notes.length > 0)).toBe(true);
    expect(Object.keys(originalRaw.ccByClipId)).not.toHaveLength(0);
    expect(Object.keys(originalRaw.pitchBendByClipId)).not.toHaveLength(0);
    expect(originalRaw.automationLanes).toHaveLength(11);
    expect(originalRaw.chordTrack.events).toHaveLength(84);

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
    expectFourFourMeter();
}

it('loads Glass Canopy as a complete editable orchestral performance with ten Levain sections', async () => {
    registerCrdtStorageRuntime();
    fillActionDispatchRegisteredPorts();
    registerDeviceEnginePorts();
    registerProjectLifecycle();
    registerProjectSlotProjections();
    registerHandlerMap({
        createProjectFromTemplate: handleCreateProjectFromTemplate,
        ...getMidiNoteTransformHandlers(),
        ...getUndoRedoHandlers(),
    });
    createCrdtDoc('root');

    await executeAppAction({ type: 'createProjectFromTemplate', payload: { templateId: 'demo-glass-canopy' } });

    expect(projectStore.value).toMatchObject({ name: 'Glass Canopy (Demo)', keyRoot: 2, scaleName: 'major' });
    expect(transportStore.value).toMatchObject({ tempo: 74, loopEnd: 336, isLooping: true });
    expectFourFourMeter();
    expect(336 * (60 / 74)).toBeCloseTo(272.43, 2);

    const tracks = trackStore.value?.tracks ?? [];
    const trackByName = new Map(tracks.map((track) => [track.name, track]));
    expect(tracks.map((track) => track.name)).toEqual([
        'Master',
        'Canopy Hall',
        'Cathedral Air',
        'Dotted Echo',
        'Strings Bus',
        'Winds Bus',
        'Brass Bus',
        'Colors Bus',
        'Percussion Bus',
        'Levain Strings',
        'Violins I — Theme',
        'Violins II — Ribbon Harmony',
        'Violins I — High Canopy',
        'Violins II — Inner Motion',
        'Violas — Warm Sustains',
        'Violas — Forest Pulse',
        'Celli — Lyric Line',
        'Celli — Pulsing Roots',
        'Basses — Deep Foundation',
        'Basses — Soft Steps',
        'Woodwinds',
        'Flute — Morning Calls',
        'Oboe — Pastoral Answer',
        'Clarinet — Woven Line',
        'Bassoon — Woodland Bass',
        'Brass',
        'Horns — Open Sky',
        'Trumpets — Sunlit Theme',
        'Trombones — Warm Swell',
        'Tuba — Deep Root',
        'Keys & Colors',
        'Grand Boule — Piano',
        'Concert Harp',
        'Celesta — Dew',
        'Choir — Distant Canopy',
        'Glass Bells',
        'Pullman Organ — Halo',
        'Orchestral Percussion',
        'Timpani',
        'Concert Bass Drum',
        'Concert Snare',
        'Suspended Cymbals',
        'Glockenspiel & Triangle',
        'Atmosphere',
        'Forest Air',
        'Strings VCA',
        'Winds VCA',
        'Brass VCA',
        'Colors VCA',
        'Percussion VCA',
        'Atmosphere VCA',
    ]);

    const playableTracks = tracks.filter((track) => track.kind === 'midi');
    expect(playableTracks).toHaveLength(30);
    const expectedOutputBusByTrack: Record<string, string> = {
        'Violins I — Theme': 'Strings Bus',
        'Violins II — Ribbon Harmony': 'Strings Bus',
        'Violins I — High Canopy': 'Strings Bus',
        'Violins II — Inner Motion': 'Strings Bus',
        'Violas — Warm Sustains': 'Strings Bus',
        'Violas — Forest Pulse': 'Strings Bus',
        'Celli — Lyric Line': 'Strings Bus',
        'Celli — Pulsing Roots': 'Strings Bus',
        'Basses — Deep Foundation': 'Strings Bus',
        'Basses — Soft Steps': 'Strings Bus',
        'Flute — Morning Calls': 'Winds Bus',
        'Oboe — Pastoral Answer': 'Winds Bus',
        'Clarinet — Woven Line': 'Winds Bus',
        'Bassoon — Woodland Bass': 'Winds Bus',
        'Horns — Open Sky': 'Brass Bus',
        'Trumpets — Sunlit Theme': 'Brass Bus',
        'Trombones — Warm Swell': 'Brass Bus',
        'Tuba — Deep Root': 'Brass Bus',
        'Grand Boule — Piano': 'Colors Bus',
        'Concert Harp': 'Colors Bus',
        'Celesta — Dew': 'Colors Bus',
        'Choir — Distant Canopy': 'Colors Bus',
        'Glass Bells': 'Colors Bus',
        'Pullman Organ — Halo': 'Colors Bus',
        Timpani: 'Percussion Bus',
        'Concert Bass Drum': 'Percussion Bus',
        'Concert Snare': 'Percussion Bus',
        'Suspended Cymbals': 'Percussion Bus',
        'Glockenspiel & Triangle': 'Percussion Bus',
        'Forest Air': 'Master',
    };
    for (const track of playableTracks) {
        expect(track.muted, `${track.name}: playable track is unmuted`).toBe(false);
        const expectedOutputBusName = expectedOutputBusByTrack[track.name];
        assert.isDefined(expectedOutputBusName, `${track.name}: expected output bus`);
        const expectedOutputBus = trackByName.get(expectedOutputBusName);
        assert.isDefined(expectedOutputBus, expectedOutputBusName);
        expect(track.outputId, `${track.name}: direct output`).toBe(expectedOutputBus.id);
        const notes = absoluteNotes(track);
        expect(notes, `${track.name}: playable MIDI content`).not.toHaveLength(0);
        expect(track.clips.map((clip) => [clip.startBeat, clip.endBeat])).toEqual([[0, 336]]);
        expect(
            track.clips.every((clip) => !clip.locked),
            `${track.name}: every score clip is editable`
        ).toBe(true);
        for (const note of notes) {
            expect(note.startBeat, `${track.name}: note starts inside its clip`).toBeGreaterThanOrEqual(0);
            expect(note.startBeat + note.duration, `${track.name}: note ends inside its clip`).toBeLessThanOrEqual(336);
            expect(note.pitch, `${track.name}: audible MIDI pitch`).toBeGreaterThanOrEqual(28);
        }
    }

    const expectedLevainSections = [
        [
            'Violins I — Theme',
            'violin-1',
            { masterGain: 0.58, humanize: 0.34, vibratoDepth: 0.2, legatoEnabled: 1, autoDivisi: 0, ensembleTiming: 1 },
        ],
        [
            'Violins II — Ribbon Harmony',
            'violin-2',
            { masterGain: 0.52, humanize: 0.4, vibratoDepth: 0.16, legatoEnabled: 0, autoDivisi: 0, ensembleTiming: 1 },
        ],
        [
            'Violins I — High Canopy',
            'violin-1',
            {
                masterGain: 0.42,
                humanize: 0.46,
                vibratoDepth: 0.24,
                legatoEnabled: 0,
                autoDivisi: 0,
                ensembleTiming: 1,
            },
        ],
        [
            'Violins II — Inner Motion',
            'violin-2',
            { masterGain: 0.45, humanize: 0.3, vibratoDepth: 0.12, legatoEnabled: 1, autoDivisi: 0, ensembleTiming: 1 },
        ],
        [
            'Violas — Warm Sustains',
            'viola',
            {
                masterGain: 0.54,
                humanize: 0.38,
                vibratoDepth: 0.18,
                legatoEnabled: 0,
                autoDivisi: 0,
                ensembleTiming: 1,
            },
        ],
        [
            'Violas — Forest Pulse',
            'viola',
            { masterGain: 0.44, humanize: 0.28, vibratoDepth: 0.1, legatoEnabled: 1, autoDivisi: 0, ensembleTiming: 1 },
        ],
        [
            'Celli — Lyric Line',
            'cello',
            { masterGain: 0.56, humanize: 0.36, vibratoDepth: 0.2, legatoEnabled: 1, autoDivisi: 0, ensembleTiming: 1 },
        ],
        [
            'Celli — Pulsing Roots',
            'cello',
            { masterGain: 0.46, humanize: 0.3, vibratoDepth: 0.1, legatoEnabled: 1, autoDivisi: 0, ensembleTiming: 1 },
        ],
        [
            'Basses — Deep Foundation',
            'double-bass',
            {
                masterGain: 0.58,
                humanize: 0.24,
                vibratoDepth: 0.08,
                legatoEnabled: 1,
                autoDivisi: 0,
                ensembleTiming: 1,
            },
        ],
        [
            'Basses — Soft Steps',
            'double-bass',
            {
                masterGain: 0.42,
                humanize: 0.22,
                vibratoDepth: 0.06,
                legatoEnabled: 1,
                autoDivisi: 0,
                ensembleTiming: 1,
            },
        ],
    ] as const;
    const expectedLevainControllers = [
        [11, 36, 0],
        [1, 28, 0],
        [11, 58, 32],
        [1, 52, 32],
        [11, 84, 96],
        [1, 72, 96],
        [11, 108, 160],
        [1, 94, 160],
        [11, 96, 224],
        [1, 82, 224],
        [11, 48, 272],
        [1, 38, 272],
        [11, 28, 332],
        [1, 20, 332],
    ];
    for (const [trackName, instrumentId, parameterValues] of expectedLevainSections) {
        const track = trackByName.get(trackName);
        assert.isDefined(track, trackName);
        expect(track.outputId).toBe(trackByName.get('Strings Bus')?.id);
        expect(track.devices[0]).toMatchObject({
            type: 'levain',
            deviceState: {
                version: 1,
                data: { instrumentId, currentArticulation: 'sustain', disclosureTier: 'basic' },
            },
        });
        expect(track.devices[0]?.parameterValues, trackName).toEqual(parameterValues);
        const clip = track.clips[0];
        assert.isDefined(clip, `${trackName}: score clip`);
        const controllers = midiStore.value?.ccByClipId[clip.id] ?? [];
        expect(
            controllers.map((event) => [event.controller, event.value, event.beat]),
            `${trackName}: complete CC1/CC11 expression`
        ).toEqual(expectedLevainControllers);
        const range = (
            {
                'violin-1': [55, 103],
                'violin-2': [55, 103],
                viola: [48, 93],
                cello: [36, 84],
                'double-bass': [28, 67],
            } as const
        )[instrumentId];
        assert.isDefined(range, `${trackName}: Levain key range`);
        const [minimumPitch, maximumPitch] = range;
        for (const note of absoluteNotes(track)) {
            expect(note.pitch, `${trackName}: ${note.pitch} is inside the Levain key range`).toBeGreaterThanOrEqual(
                minimumPitch
            );
            expect(note.pitch, `${trackName}: ${note.pitch} is inside the Levain key range`).toBeLessThanOrEqual(
                maximumPitch
            );
        }
    }

    const theme = trackByName.get('Violins I — Theme');
    assert.isDefined(theme);
    const themeNotes = absoluteNotes(theme);
    expect(themeNotes.slice(0, 12).map((note) => [note.absoluteStart, note.pitch])).toEqual([
        [0, 74],
        [1.5, 78],
        [2.5, 81],
        [4, 76],
        [5, 74],
        [6, 71],
        [8, 74],
        [9, 79],
        [10, 83],
        [12, 81],
        [13, 78],
        [14, 76],
    ]);
    expect(themeNotes[0]?.duration).toBeGreaterThan(1.5);
    expect(themeNotes.some((note) => note.absoluteStart === 160)).toBe(true);
    expect(themeNotes.some((note) => note.absoluteStart === 320)).toBe(true);
    expect(themeNotes.every((note) => (note.pressure ?? 0) > 0)).toBe(true);

    const expectedDeviceTypes = {
        'Flute — Morning Calls': 'builtin-synth',
        'Oboe — Pastoral Answer': 'builtin-synth',
        'Clarinet — Woven Line': 'builtin-synth',
        'Bassoon — Woodland Bass': 'builtin-synth',
        'Horns — Open Sky': 'builtin-synth',
        'Trumpets — Sunlit Theme': 'builtin-synth',
        'Trombones — Warm Swell': 'builtin-synth',
        'Tuba — Deep Root': 'builtin-synth',
        'Grand Boule — Piano': 'grand-boule',
        'Concert Harp': 'builtin-synth',
        'Celesta — Dew': 'fermenter',
        'Choir — Distant Canopy': 'builtin-synth',
        'Glass Bells': 'fermenter',
        'Pullman Organ — Halo': 'fermenter',
        Timpani: 'builtin-synth',
        'Concert Bass Drum': 'builtin-drum-kit',
        'Concert Snare': 'builtin-drum-kit',
        'Suspended Cymbals': 'builtin-synth',
        'Glockenspiel & Triangle': 'builtin-synth',
        'Forest Air': 'fermenter',
    } as const;
    for (const [trackName, deviceType] of Object.entries(expectedDeviceTypes)) {
        expect(trackByName.get(trackName)?.devices[0]?.type, trackName).toBe(deviceType);
    }

    const glassDevices = trackByName.get('Glass Bells')?.devices;
    expect(glassDevices).toHaveLength(2);
    expect(glassDevices?.[1]).toMatchObject({
        type: 'builtin-chorus',
        name: 'Glass Width',
        parameterValues: {
            'chorus-rate': 0.16,
            'chorus-depth': 7,
            'chorus-feedback': 0.18,
            'chorus-mix': 0.28,
        },
    });

    for (const [trackName, parameterValues] of Object.entries(GLASS_CANOPY_EXPECTED_FERMENTER_PARAMETERS)) {
        const track = trackByName.get(trackName);
        assert.isDefined(track, trackName);
        expect(track.devices[0]?.parameterValues, trackName).toEqual(parameterValues);
    }

    const expectedSynthParameters = {
        'Flute — Morning Calls': {
            waveform: 0,
            attack: 0.08,
            release: 0.45,
            filterCutoff: 5200,
            vibratoRate: 4.8,
            vibratoDepth: 8,
            gain: 0.3,
        },
        'Oboe — Pastoral Answer': { waveform: 1, attack: 0.06, release: 0.4, filterCutoff: 3200, gain: 0.26 },
        'Clarinet — Woven Line': { waveform: 1, attack: 0.05, release: 0.35, filterCutoff: 2700, gain: 0.24 },
        'Bassoon — Woodland Bass': { waveform: 2, attack: 0.09, release: 0.5, filterCutoff: 1500, gain: 0.25 },
        'Horns — Open Sky': { waveform: 2, attack: 0.12, release: 0.65, filterCutoff: 2800, gain: 0.26 },
        'Trumpets — Sunlit Theme': { waveform: 2, attack: 0.04, release: 0.4, filterCutoff: 3600, gain: 0.22 },
        'Trombones — Warm Swell': { waveform: 2, attack: 0.1, release: 0.6, filterCutoff: 2300, gain: 0.24 },
        'Tuba — Deep Root': { waveform: 1, attack: 0.08, release: 0.6, filterCutoff: 950, gain: 0.28 },
        'Concert Harp': {
            waveform: 0,
            attack: 0.004,
            decay: 0.8,
            sustain: 0.12,
            release: 1.2,
            filterCutoff: 6500,
            gain: 0.22,
        },
        'Choir — Distant Canopy': {
            waveform: 1,
            attack: 0.4,
            release: 1.4,
            filterCutoff: 2200,
            detune: 8,
            osc2Waveform: 0,
            osc2Mix: 0.28,
            osc2Detune: -8,
            gain: 0.24,
        },
        Timpani: { waveform: 1, attack: 0.005, release: 1.2, filterCutoff: 1500, gain: 0.38 },
        'Suspended Cymbals': {
            waveform: 2,
            attack: 0.01,
            decay: 1.4,
            sustain: 0.08,
            release: 1.8,
            filterCutoff: 8000,
            filterResonance: 2,
            noiseLevel: 0.7,
            gain: 0.2,
        },
        'Glockenspiel & Triangle': { waveform: 0, attack: 0.002, release: 1.5, filterCutoff: 8000, gain: 0.2 },
    } as const;
    for (const [trackName, parameterValues] of Object.entries(expectedSynthParameters)) {
        const track = trackByName.get(trackName);
        assert.isDefined(track, trackName);
        expect(track.devices[0]?.parameterValues, trackName).toMatchObject(parameterValues);
    }

    const expectedSendMatrix: Record<string, readonly (readonly [string, number, boolean])[]> = {
        'Violins I — Theme': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
            ['Dotted Echo', 0.18, false],
        ],
        'Violins II — Ribbon Harmony': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
        ],
        'Violins I — High Canopy': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
        ],
        'Violins II — Inner Motion': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
        ],
        'Violas — Warm Sustains': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
        ],
        'Violas — Forest Pulse': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
        ],
        'Celli — Lyric Line': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
        ],
        'Celli — Pulsing Roots': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
        ],
        'Basses — Deep Foundation': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
        ],
        'Basses — Soft Steps': [
            ['Canopy Hall', 0.38, false],
            ['Cathedral Air', 0.18, false],
        ],
        'Flute — Morning Calls': [
            ['Canopy Hall', 0.32, false],
            ['Cathedral Air', 0.16, false],
            ['Dotted Echo', 0.2, false],
        ],
        'Oboe — Pastoral Answer': [
            ['Canopy Hall', 0.32, false],
            ['Cathedral Air', 0.16, false],
            ['Dotted Echo', 0.16, false],
        ],
        'Clarinet — Woven Line': [
            ['Canopy Hall', 0.32, false],
            ['Cathedral Air', 0.16, false],
        ],
        'Bassoon — Woodland Bass': [
            ['Canopy Hall', 0.32, false],
            ['Cathedral Air', 0.16, false],
        ],
        'Horns — Open Sky': [
            ['Canopy Hall', 0.3, false],
            ['Cathedral Air', 0.2, false],
        ],
        'Trumpets — Sunlit Theme': [
            ['Canopy Hall', 0.3, false],
            ['Cathedral Air', 0.2, false],
        ],
        'Trombones — Warm Swell': [
            ['Canopy Hall', 0.3, false],
            ['Cathedral Air', 0.2, false],
        ],
        'Tuba — Deep Root': [
            ['Canopy Hall', 0.3, false],
            ['Cathedral Air', 0.2, false],
        ],
        'Grand Boule — Piano': [
            ['Canopy Hall', 0.28, false],
            ['Dotted Echo', 0.16, false],
        ],
        'Concert Harp': [
            ['Canopy Hall', 0.28, false],
            ['Dotted Echo', 0.16, false],
        ],
        'Celesta — Dew': [
            ['Canopy Hall', 0.28, false],
            ['Dotted Echo', 0.16, false],
            ['Cathedral Air', 0.35, false],
        ],
        'Choir — Distant Canopy': [['Canopy Hall', 0.28, false]],
        'Glass Bells': [
            ['Canopy Hall', 0.28, false],
            ['Dotted Echo', 0.16, false],
            ['Cathedral Air', 0.35, false],
        ],
        'Pullman Organ — Halo': [
            ['Canopy Hall', 0.28, false],
            ['Cathedral Air', 0.35, false],
        ],
        Timpani: [['Canopy Hall', 0.18, false]],
        'Concert Bass Drum': [['Canopy Hall', 0.18, false]],
        'Concert Snare': [['Canopy Hall', 0.18, false]],
        'Suspended Cymbals': [['Canopy Hall', 0.18, false]],
        'Glockenspiel & Triangle': [['Canopy Hall', 0.18, false]],
        'Forest Air': [
            ['Canopy Hall', 0.5, false],
            ['Cathedral Air', 0.35, false],
            ['Dotted Echo', 0.15, false],
        ],
    };
    for (const track of tracks) {
        const expectedSends = (expectedSendMatrix[track.name] ?? []).map(([busName, level, preFader]) => {
            const bus = trackByName.get(busName);
            assert.isDefined(bus, busName);
            return { busId: bus.id, level, preFader };
        });
        expect(track.sends, `${track.name}: complete send matrix`).toEqual(expectedSends);
    }

    const expectedDrumPitches = { 'Concert Bass Drum': 36, 'Concert Snare': 38 } as const;
    for (const [trackName, expectedPitch] of Object.entries(expectedDrumPitches)) {
        const track = trackByName.get(trackName);
        assert.isDefined(track, trackName);
        expect(new Set(absoluteNotes(track).map((note) => note.pitch))).toEqual(new Set([expectedPitch]));
        const synthKit = resolveDrumKitBy(track.devices, getDrumKitDefByIndex);
        const factoryKit = synthKit ? null : resolveDrumKitBy(track.devices, getFactoryDrumKitByIndex);
        const unsupportedPitches = absoluteNotes(track)
            .filter(({ pitch }) => {
                if (synthKit) {
                    return !synthKit.voices.some((voice) => voice.midiNote === pitch);
                }
                return !factoryKit?.voices.some(
                    (voice) => pitch >= voice.pitchRange[0] && pitch <= voice.pitchRange[1]
                );
            })
            .map(({ pitch }) => pitch);
        expect(unsupportedPitches, `${trackName}: every note has a drum voice`).toEqual([]);
    }

    const vcaTracks = tracks.filter((track) => track.kind === 'vca');
    expect(vcaTracks.map((track) => track.name)).toEqual([
        'Strings VCA',
        'Winds VCA',
        'Brass VCA',
        'Colors VCA',
        'Percussion VCA',
        'Atmosphere VCA',
    ]);
    const vcaIds = new Set(vcaTracks.map((track) => track.id));
    const vcaMembership = tracks
        .filter((track) => track.vcaGroupId !== null && vcaIds.has(track.vcaGroupId))
        .map((track) => track.id);
    expect(new Set(vcaMembership).size).toBe(30);
    expect([...vcaMembership].sort()).toEqual(playableTracks.map((track) => track.id).sort());

    expect(markerStore.value?.sections.map((section) => [section.name, section.startBeat, section.endBeat])).toEqual([
        ['First Light', 0, 32],
        ['Woven Branches', 32, 96],
        ['Open Sky', 96, 160],
        ['Sunlit Canopy', 160, 272],
        ['Afterglow', 272, 336],
    ]);
    expect(markerStore.value?.markers.map((marker) => [marker.name, marker.beat])).toEqual([
        ['First Light', 0],
        ['Woven Branches', 32],
        ['Open Sky', 96],
        ['Sunlit Canopy', 160],
        ['Full Orchestra', 224],
        ['Afterglow', 272],
        ['Final Theme', 320],
    ]);
    const expectedChordCycle = [
        [2, 'maj7'],
        [11, 'min7'],
        [7, 'maj7'],
        [9, 'major'],
    ] as const;
    const expectedChords = Array.from({ length: 84 }, (_, index) => {
        const [root, quality] = expectedChordCycle[index % expectedChordCycle.length]!;
        return [index * 4, root, quality, 4];
    });
    expect(
        chordTrackStore.value?.events.map((event) => [event.beat, event.root, event.quality, event.duration])
    ).toEqual(expectedChords);
    expect(grooveTemplateStore.value?.assignments).toContainEqual({
        consumerType: 'sequencer',
        consumerId: 'project',
        templateId: 'glass-canopy-breath',
        amount: 0.16,
    });

    const themeClip = theme.clips[0];
    assert.isDefined(themeClip);
    const themeControllers = midiStore.value?.ccByClipId[themeClip.id] ?? [];
    expect(themeControllers.map((event) => [event.controller, event.value, event.beat])).toEqual(
        expectedLevainControllers
    );
    expect(midiStore.value?.pitchBendByClipId[themeClip.id]?.map((event) => [event.value, event.beat])).toEqual([
        [0, 0],
        [350, 98.5],
        [0, 99.5],
        [-250, 225.5],
        [0, 226.5],
        [0, 332],
    ]);
    for (const track of playableTracks) {
        for (const note of absoluteNotes(track)) {
            expect(Object.hasOwn(note, 'pitchBend')).toBe(false);
        }
    }
    const themeFrameAtBeat = (beat: number) => Math.round(beat * (60 / 74) * 48_000);
    const themeChannelBend = projectChannelBend({
        clips: [
            {
                clip: themeClip,
                controlChanges: themeControllers,
                pitchBends: midiStore.value?.pitchBendByClipId[themeClip.id] ?? [],
            },
        ],
        frameAtBeat: themeFrameAtBeat,
    });
    const themeBendNotes = themeNotes.filter((note) => [98.5, 225.5].includes(note.absoluteStart));
    expect(themeBendNotes).toHaveLength(2);
    expect(
        themeBendNotes.map(
            (note) =>
                projectNoteExpressionCurves({
                    note,
                    channelBend: themeChannelBend,
                    startBeat: note.absoluteStart,
                    releaseFrame: themeFrameAtBeat(note.absoluteStart + note.duration),
                    frameAtBeat: themeFrameAtBeat,
                }).atStart?.pitchBend
        )
    ).toEqual([350, -250]);

    expect(trackByName.get('Canopy Hall')?.devices[0]?.type).toBe('builtin-reverb');
    expect(trackByName.get('Cathedral Air')?.devices[0]?.type).toBe('dutch-oven');
    expect(trackByName.get('Dotted Echo')?.devices[0]?.type).toBe('faust-tape-delay');
    const master = trackByName.get('Master');
    assert.isDefined(master);
    expect(master.devices.map((device) => device.type)).toEqual([
        'builtin-eq',
        'gluten',
        'builtin-stereo-widener',
        'proof',
        'builtin-lufs-meter',
    ]);
    expect(master.devices.find((device) => device.type === 'builtin-lufs-meter')?.parameterValues).toMatchObject({
        'lufs-target': -18,
    });

    const masterWidener = master.devices.find((device) => device.type === 'builtin-stereo-widener');
    assert.isDefined(masterWidener, 'Master stereo widener');
    const trackNameById = new Map(tracks.map((track) => [track.id, track.name]));
    const actualAutomation = (automationStore.value?.lanes ?? []).map((lane) => [
        trackNameById.get(lane.trackId),
        lane.parameterId,
        lane.minValue,
        lane.maxValue,
        lane.points.map((point) => [point.beat, point.value, point.curve, point.tension]),
    ]);
    const expectedAutomation = GLASS_CANOPY_EXPECTED_AUTOMATION.map(
        ({ trackName, parameterId, minValue, maxValue, points }) => [
            trackName,
            trackName === 'Master' ? `${masterWidener.id}:${parameterId}` : parameterId,
            minValue,
            maxValue,
            points,
        ]
    );
    expect(actualAutomation, 'all automation lanes and complete ordered points').toEqual(expectedAutomation);

    const arrangementState = arrangementStore.value;
    const arrangement = arrangementState?.arrangements.find(({ id }) => id === arrangementState.activeArrangementId);
    assert.isDefined(arrangement);
    expect(arrangement.tracks.tracks.map((track) => track.id)).toEqual(tracks.map((track) => track.id));
    expect(arrangement.midi.notesByClipId).toEqual(midiStore.value?.notesByClipId);
    expect(arrangement.midi.ccByClipId).toEqual(midiStore.value?.ccByClipId);
    expect(arrangement.midi.pitchBendByClipId).toEqual(midiStore.value?.pitchBendByClipId);

    expectColdReopenPreservesDurableState();
    await expectRealMidiEditCanBeUndone(themeClip.id);
}, 60_000);
