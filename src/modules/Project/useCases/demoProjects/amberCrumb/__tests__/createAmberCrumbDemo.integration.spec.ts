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
    type Device,
    type MarkerStoreState,
    type Track,
    type VcaGroupState,
} from '#/modules/Arrangement/stores';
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
import { getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { defaultSidechainStoreState, sidechainStore, type SidechainStoreState } from '#/modules/Routing/stores';
import { createDefaultToasterDeviceState, hydrateToasterKitFromProject } from '#/modules/Toaster/useCases';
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
    AMBER_CRUMB_EXPECTED_AUTOMATION,
    AMBER_CRUMB_EXPECTED_DEVICE_PARAMETERS,
    AMBER_CRUMB_EXPECTED_FERMENTER_PARAMETERS,
} from './amberCrumbExpectedState';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
}));

const ARRANGEMENT_END = 256;

const TOASTER_PAD_NAMES = [
    'Toaster Kick',
    'Toaster Snare',
    'Toaster Closed HH',
    'Toaster Open HH',
    'Toaster Clap',
    'Toaster Rim',
    'Toaster Low Tom',
    'Toaster Mid Tom',
    'Toaster Hi Tom',
    'Toaster Crash',
    'Toaster Ride',
    'Toaster Cowbell',
    'Toaster Clave',
    'Toaster Shaker',
    'Toaster FM Block',
    'Toaster FM Bell',
] as const;

const UNUSED_TOASTER_PADS = new Set([
    'Toaster Mid Tom',
    'Toaster Hi Tom',
    'Toaster Crash',
    'Toaster Ride',
    'Toaster Cowbell',
    'Toaster Clave',
    'Toaster FM Block',
    'Toaster FM Bell',
]);

const FLAGSHIP_DEVICE_TYPES = [
    'toaster',
    'faust-rhodes',
    'grinder',
    'grand-boule',
    'fermenter',
    'levain',
    'bacteria',
    'gluten',
    'proof',
    'crust',
    'dutch-oven',
    'faust-spring-reverb',
    'faust-tape-delay',
] as const;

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
    sidechainRoutes: SidechainStoreState;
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
    sidechainRoutes: SidechainStoreState;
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
        sidechainRoutes: structuredClone(input.sidechainRoutes),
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
        sidechainRoutes: raw.sidechainRoutes,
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
        sidechainRoutes: sidechainStore.value ?? defaultSidechainStoreState,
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
        sidechainRoutes: defaultSidechainStoreState,
    });
}

function expectFourFourMeter(): void {
    expect([transportStore.value?.timeSignatureNumerator, transportStore.value?.timeSignatureDenominator]).toEqual([
        4, 4,
    ]);
    expect([0, 4, 252, 255].map((beat) => getTimeSignatureAtBeat(beat))).toEqual([
        { numerator: 4, denominator: 4 },
        { numerator: 4, denominator: 4 },
        { numerator: 4, denominator: 4 },
        { numerator: 4, denominator: 4 },
    ]);
}

function expectPlayableMidi(tracks: readonly Track[], toasterFolderId: string): void {
    const playableTracks = tracks.filter((track) => track.kind === 'midi');
    expect(playableTracks).toHaveLength(24);
    for (const track of playableTracks) {
        expect(track.muted, `${track.name}: playable track is unmuted`).toBe(false);
        if (track.clips.length === 0) {
            continue;
        }
        const notes = absoluteNotes(track);
        expect(notes, `${track.name}: notes`).not.toHaveLength(0);
        for (const clip of track.clips) {
            expect(clip.locked, `${track.name}: ${clip.name} is editable`).toBeFalsy();
            const clipNotes = midiStore.value?.notesByClipId[clip.id];
            assert.isDefined(clipNotes, `${track.name}: ${clip.name}`);
            expect(clipNotes, `${track.name}: ${clip.name}`).not.toHaveLength(0);
            const clipDuration = clip.endBeat - clip.startBeat;
            expect(
                clip.startBeat + clipDuration,
                `${track.name}: clip stays inside the arrangement`
            ).toBeLessThanOrEqual(ARRANGEMENT_END);
            for (const note of clipNotes) {
                expect(note.startBeat, `${track.name}: note starts inside its clip`).toBeGreaterThanOrEqual(0);
                expect(note.duration, `${track.name}: note duration`).toBeGreaterThan(0);
                expect(
                    clip.startBeat + note.startBeat + note.duration,
                    `${track.name}: note ends inside its clip`
                ).toBeLessThanOrEqual(clip.startBeat + clipDuration);
            }
        }
    }

    const toasterChildren = tracks.filter((track) => track.parentId === toasterFolderId);
    expect(toasterChildren.map((track, siblingIndex) => [siblingIndex, track.name])).toEqual(
        TOASTER_PAD_NAMES.map((name, padIndex) => [padIndex, name])
    );
    for (const pad of toasterChildren) {
        expect(pad.devices, `${pad.name}: folder-hosted pads carry no device`).toEqual([]);
        expect(pad.outputId, `${pad.name}: output`).toBe(toasterFolderId);
        expect(pad.parentId, `${pad.name}: parent`).toBe(toasterFolderId);
    }
    for (const padName of UNUSED_TOASTER_PADS) {
        const pad = toasterChildren.find((candidate) => candidate.name === padName);
        assert.isDefined(pad, padName);
        const pitches = new Set(absoluteNotes(pad).map((note) => note.pitch));
        expect(pad.clips, `${padName}: unused pad`).toHaveLength(0);
        expect(pitches, `${padName}: unused pad`).toEqual(new Set());
    }
    const usedToasterPads = toasterChildren.filter((pad) => !UNUSED_TOASTER_PADS.has(pad.name));
    for (const pad of usedToasterPads) {
        const padIndex = TOASTER_PAD_NAMES.indexOf(pad.name as (typeof TOASTER_PAD_NAMES)[number]);
        const pitches = new Set(absoluteNotes(pad).map((note) => note.pitch));
        expect(pitches, `${pad.name}: pad pitch`).toEqual(new Set([36 + padIndex]));
    }

    const clipsNamed = (name: string) => {
        const pad = toasterChildren.find((track) => track.name === name);
        assert.isDefined(pad, name);
        return pad.clips.map((clip) => clip.name);
    };
    expect(clipsNamed('Toaster Rim')).toEqual(['Rain on Glass', 'Tape Drop', 'Late Night Reprise', 'Warm Fade']);
    expect(clipsNamed('Toaster Shaker')).toEqual(['Rain on Glass', 'Amber Hook', 'Tape Drop', 'Late Night Reprise']);
    expect(clipsNamed('Toaster Clap')).toEqual(['Amber Hook', 'Late Night Reprise']);
    const clap = toasterChildren.find((track) => track.name === 'Toaster Clap');
    assert.isDefined(clap, 'Toaster Clap');
    const clapBarBeats = absoluteNotes(clap).map((note) => {
        const barBeat = ((note.absoluteStart % 4) + 4) % 4;
        return Math.round(barBeat * 4) / 4;
    });
    expect(new Set(clapBarBeats), 'Toaster Clap accents').toEqual(new Set([1, 2.75, 3]));
}

async function expectRealMidiEditCanBeUndone(clipId: string): Promise<void> {
    const current = getCrdtDoc<RawProjectRoot>('root');
    assert.isDefined(current, 'Amber Crumb document before a real edit');
    const originalRawNotes = structuredClone(rawDurableSnapshot(current).notesByClipId[clipId]);
    const originalProjectedNotes = structuredClone(midiStore.value?.notesByClipId[clipId]);
    assert.isDefined(originalRawNotes, 'raw theme notes');
    expect(originalProjectedNotes).toEqual(originalRawNotes);
    const originalPastLength = undoStore.value?.past.length ?? 0;
    const originalFutureLength = undoStore.value?.future.length ?? 0;
    const addedNote = {
        id: 'amber-crumb-editability-note',
        pitch: 74,
        startBeat: 3.75,
        duration: 0.25,
        velocity: 72,
    };

    await executeAppAction({ type: 'addNotes', payload: { clipId, notes: [addedNote] } });

    const edited = getCrdtDoc<RawProjectRoot>('root');
    assert.isDefined(edited, 'Amber Crumb document after a real edit');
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
    assert.isDefined(undone, 'Amber Crumb document after Undo');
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
    assert.isDefined(current, 'Amber Crumb root document');
    const originalRaw = rawDurableSnapshot(current);
    const originalProjection = projectedDurableSnapshot();
    for (const key of Object.keys(originalProjection) as Array<keyof typeof originalProjection>) {
        expect(originalRaw[key], `initial raw CRDT ${key} matches its projection`).toEqual(originalProjection[key]);
    }
    expect(originalRaw.tracks).toHaveLength(37);
    expect(originalRaw.tracks.filter((track) => track.kind === 'midi')).toHaveLength(24);
    expect(originalRaw.sidechainRoutes.routes, 'Kick Duck sidechain route survives in the raw document').toHaveLength(
        1
    );
    expect(
        originalRaw.tracks.flatMap((track) => track.devices).filter((device) => device.type === 'levain')
    ).toHaveLength(1);
    expect(
        originalRaw.tracks.flatMap((track) => track.devices).filter((device) => device.type === 'fermenter')
    ).toHaveLength(4);
    expect(
        originalRaw.tracks.flatMap((track) => track.devices).filter((device) => device.type === 'toaster')
    ).toHaveLength(1);
    expect(Object.keys(originalRaw.notesByClipId)).toHaveLength(56);
    expect(Object.values(originalRaw.notesByClipId).every((notes) => notes.length > 0)).toBe(true);
    expect(originalRaw.ccByClipId).toEqual({});
    expect(originalRaw.pitchBendByClipId).toEqual({});
    expect(originalRaw.automationLanes).toHaveLength(8);
    expect(originalRaw.chordTrack.events).toHaveLength(32);
    expect(originalRaw.chordTrack.enabled, 'persisted chord track enabled').toBe(true);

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
    assert.isDefined(reopened, 'reopened Amber Crumb root document');
    const reopenedRaw = rawDurableSnapshot(reopened);
    const reopenedProjection = projectedDurableSnapshot();
    expect(reopenedRaw, 'reopened raw CRDT truth').toEqual(originalRaw);
    expect(reopenedProjection, 'freshly hydrated projections').toEqual(originalProjection);
    expect(reopenedProjection, 'reopened projections match reopened raw CRDT truth').toEqual(reopenedRaw);
    expectFourFourMeter();
}

it('loads Amber Crumb as a complete editable lo-fi boom-bap performance', async () => {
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

    await executeAppAction({ type: 'createProjectFromTemplate', payload: { templateId: 'demo-amber-crumb' } });

    expect(projectStore.value).toMatchObject({ name: 'Amber Crumb', keyRoot: 2, scaleName: 'dorian' });
    expect(transportStore.value).toMatchObject({ tempo: 84, loopEnd: ARRANGEMENT_END, isLooping: true });
    expectFourFourMeter();

    const tracks = trackStore.value?.tracks ?? [];
    expect(tracks).toHaveLength(37);
    const trackByName = new Map(tracks.map((track) => [track.name, track]));
    expect(tracks.map((track) => [track.name, track.kind])).toEqual([
        ['Master', 'master'],
        ['Spring Room', 'bus'],
        ['Tape Echo', 'bus'],
        ['Dust Bus', 'bus'],
        ['Drums Bus', 'bus'],
        ['Keys Bus', 'bus'],
        ['Texture Bus', 'bus'],
        ['Drums — Toaster Kit', 'folder'],
        ['Toaster Kick', 'midi'],
        ['Toaster Snare', 'midi'],
        ['Toaster Closed HH', 'midi'],
        ['Toaster Open HH', 'midi'],
        ['Toaster Clap', 'midi'],
        ['Toaster Rim', 'midi'],
        ['Toaster Low Tom', 'midi'],
        ['Toaster Mid Tom', 'midi'],
        ['Toaster Hi Tom', 'midi'],
        ['Toaster Crash', 'midi'],
        ['Toaster Ride', 'midi'],
        ['Toaster Cowbell', 'midi'],
        ['Toaster Clave', 'midi'],
        ['Toaster Shaker', 'midi'],
        ['Toaster FM Block', 'midi'],
        ['Toaster FM Bell', 'midi'],
        ['Bass & Keys', 'folder'],
        ['Warm Sub Bass', 'midi'],
        ['Amped Rhodes', 'midi'],
        ['Felt Grand Boule', 'midi'],
        ['Dusty FM Bells', 'midi'],
        ['Muted Pluck', 'midi'],
        ['Textures & Strings', 'folder'],
        ['Cello Warmth', 'midi'],
        ['Grain Cloud', 'midi'],
        ['Grain Stutter', 'midi'],
        ['Drums VCA', 'vca'],
        ['Bass & Keys VCA', 'vca'],
        ['Textures VCA', 'vca'],
    ]);

    const toasterFolder = trackByName.get('Drums — Toaster Kit');
    const drumsBus = trackByName.get('Drums Bus');
    const springRoom = trackByName.get('Spring Room');
    const dustBus = trackByName.get('Dust Bus');
    const keysFolder = trackByName.get('Bass & Keys');
    const keysBus = trackByName.get('Keys Bus');
    const textureFolder = trackByName.get('Textures & Strings');
    const textureBus = trackByName.get('Texture Bus');
    const master = trackByName.get('Master');
    assert.isDefined(toasterFolder, 'Drums — Toaster Kit');
    assert.isDefined(drumsBus, 'Drums Bus');
    assert.isDefined(springRoom, 'Spring Room');
    assert.isDefined(dustBus, 'Dust Bus');
    assert.isDefined(keysFolder, 'Bass & Keys');
    assert.isDefined(keysBus, 'Keys Bus');
    assert.isDefined(textureFolder, 'Textures & Strings');
    assert.isDefined(textureBus, 'Texture Bus');
    assert.isDefined(master, 'Master');

    expect(toasterFolder.outputId).toBe(drumsBus.id);
    expect(toasterFolder.devices).toMatchObject([
        {
            type: 'toaster',
            name: 'Toaster',
            parameterValues: { masterGain: 1.1, reverbMix: 0.14, delayMix: 0.06, swing: 0 },
        },
    ]);
    const toasterDevice = toasterFolder.devices[0];
    assert.isDefined(toasterDevice, 'Toaster device');
    expect(toasterDevice.deviceState).toEqual(createDefaultToasterDeviceState());
    const hydratedToasterKit = hydrateToasterKitFromProject(toasterDevice.id);
    if (hydratedToasterKit === null) {
        throw new Error('The Toaster device did not hydrate from its seeded project state.');
    }
    expect(hydratedToasterKit.pads[9]?.engineParams.cymbal_articulation).toBe(2);
    expect(hydratedToasterKit.pads[10]?.engineParams.cymbal_articulation).toBe(1);
    expect(hydratedToasterKit.pads[13]?.engineParams.hand_percussion_articulation).toBe(4);
    expect(hydratedToasterKit.pads.slice(0, 6).map((pad) => pad.volume)).toEqual([
        0.475, 0.641, 0.514, 0.514, 0.589, 0.641,
    ]);
    expect(hydratedToasterKit.pads.slice(14).map((pad) => pad.name)).toEqual(['FM Block', 'FM Bell']);
    const seededToasterPadTracks = tracks.filter((track) => track.parentId === toasterFolder.id);
    expect(seededToasterPadTracks).toHaveLength(16);
    expect(seededToasterPadTracks.map((track) => track.name)).toEqual(
        hydratedToasterKit.pads.map((pad) => `Toaster ${pad.name}`)
    );
    expect(toasterFolder.sends).toEqual([
        { busId: springRoom.id, level: 0.14, preFader: false },
        { busId: dustBus.id, level: 0.22, preFader: false },
    ]);

    const keysOutputByTrack: Record<string, string> = {
        'Warm Sub Bass': master.id,
        'Amped Rhodes': keysBus.id,
        'Felt Grand Boule': keysBus.id,
        'Dusty FM Bells': keysBus.id,
        'Muted Pluck': keysBus.id,
    };
    for (const [trackName, outputId] of Object.entries(keysOutputByTrack)) {
        const track = trackByName.get(trackName);
        assert.isDefined(track, trackName);
        expect(track.parentId, `${trackName}: parent`).toBe(keysFolder.id);
        expect(track.outputId, `${trackName}: output`).toBe(outputId);
    }
    for (const trackName of ['Cello Warmth', 'Grain Cloud', 'Grain Stutter']) {
        const track = trackByName.get(trackName);
        assert.isDefined(track, trackName);
        expect(track.parentId, `${trackName}: parent`).toBe(textureFolder.id);
        expect(track.outputId, `${trackName}: output`).toBe(textureBus.id);
    }

    const subBass = trackByName.get('Warm Sub Bass');
    assert.isDefined(subBass, 'Warm Sub Bass');
    const kickDuck = subBass.devices.find((device) => device.name === 'Kick Duck');
    assert.isDefined(kickDuck, 'Kick Duck');
    expect(kickDuck).toMatchObject({
        type: 'builtin-sidechain-compressor',
        parameterValues: {
            'sc-comp-threshold': -24,
            'sc-comp-ratio': 3.5,
            'sc-comp-attack': 6,
            'sc-comp-release': 130,
            'sc-comp-makeup': 2,
        },
    });
    expect(sidechainStore.value?.routes).toEqual([
        expect.objectContaining({
            sourceTrackId: toasterFolder.id,
            targetTrackId: subBass.id,
            targetDeviceId: kickDuck.id,
            targetParameterId: 'sc-comp-threshold',
            gain: 1,
        }),
    ]);

    const cello = trackByName.get('Cello Warmth');
    assert.isDefined(cello, 'Cello Warmth');
    expect(cello.devices[0]).toMatchObject({
        type: 'levain',
        deviceState: {
            version: 1,
            data: { instrumentId: 'cello', currentArticulation: 'sustain', disclosureTier: 'basic' },
        },
    });

    const presentDeviceTypes = new Set(tracks.flatMap((track) => track.devices.map((device) => device.type)));
    for (const deviceType of FLAGSHIP_DEVICE_TYPES) {
        expect(presentDeviceTypes.has(deviceType), deviceType).toBe(true);
    }
    for (const [trackName, devices] of Object.entries(AMBER_CRUMB_EXPECTED_DEVICE_PARAMETERS)) {
        const track = trackByName.get(trackName);
        assert.isDefined(track, trackName);
        for (const [expectedDeviceType, parameterValues] of Object.entries(devices)) {
            const matchedDevice: Device | undefined = track.devices.find(
                (candidate) => candidate.type === expectedDeviceType
            );
            assert.isDefined(matchedDevice, `${trackName} ${expectedDeviceType}`);
            expect(matchedDevice.parameterValues, `${trackName} ${expectedDeviceType}`).toEqual(parameterValues);
        }
    }
    expect(trackByName.get('Spring Room')?.devices[0]?.type).toBe('faust-spring-reverb');
    expect(trackByName.get('Tape Echo')?.devices[0]?.type).toBe('faust-tape-delay');
    expect(trackByName.get('Texture Bus')?.devices[0]?.type).toBe('dutch-oven');
    expect(master.devices.map((device) => device.type)).toEqual([
        'builtin-eq',
        'builtin-bitcrusher',
        'gluten',
        'builtin-stereo-widener',
        'proof',
        'crust',
        'builtin-lufs-meter',
    ]);
    for (const [trackName, parameterValues] of Object.entries(AMBER_CRUMB_EXPECTED_FERMENTER_PARAMETERS)) {
        const track = trackByName.get(trackName);
        assert.isDefined(track, trackName);
        const device = track.devices.find((candidate) => candidate.type === 'fermenter');
        assert.isDefined(device, `${trackName} fermenter`);
        expect(device.parameterValues, trackName).toEqual(parameterValues);
    }

    const trackNameById = new Map(tracks.map((track) => [track.id, track.name]));
    const actualAutomation = (automationStore.value?.lanes ?? []).map((lane) => [
        trackNameById.get(lane.trackId),
        lane.parameterId,
        lane.parameterName,
        lane.minValue,
        lane.maxValue,
        lane.points.map((point) => [point.beat, point.value, point.curve, point.tension]),
    ]);
    const expectedAutomation = AMBER_CRUMB_EXPECTED_AUTOMATION.map((lane) => {
        const track = trackByName.get(lane.trackName);
        assert.isDefined(track, lane.trackName);
        const scopedDevice =
            'deviceType' in lane ? track.devices.find((device) => device.type === lane.deviceType) : undefined;
        if ('deviceType' in lane) {
            assert.isDefined(scopedDevice, `${lane.trackName} ${lane.deviceType}`);
        }
        const parameterId = scopedDevice === undefined ? lane.parameterId : `${scopedDevice.id}:${lane.parameterId}`;
        return [lane.trackName, parameterId, lane.parameterName, lane.minValue, lane.maxValue, lane.points];
    });
    expect(actualAutomation, 'all automation lanes and complete ordered points').toEqual(expectedAutomation);
    for (const lane of automationStore.value?.lanes ?? []) {
        if (lane.parameterId === 'gain' || lane.parameterId === 'pan') {
            continue;
        }
        const separator = lane.parameterId.indexOf(':');
        expect(separator, `${lane.parameterName} scopes its device`).toBeGreaterThanOrEqual(0);
        const track = tracks.find((candidate) => candidate.id === lane.trackId);
        assert.isDefined(track, lane.parameterName);
        const device = track.devices.find((candidate) => candidate.id === lane.parameterId.slice(0, separator));
        assert.isDefined(device, `${track.name}: ${lane.parameterName} resolves to a device`);
        expect(device.parameterValues, `${track.name}: ${lane.parameterName}`).toHaveProperty(
            lane.parameterId.slice(separator + 1)
        );
    }

    expect(markerStore.value?.sections.map((section) => [section.name, section.startBeat, section.endBeat])).toEqual([
        ['Rain on Glass', 0, 32],
        ['Dusty Pocket', 32, 96],
        ['Amber Hook', 96, 144],
        ['Tape Drop', 144, 176],
        ['Late Night Reprise', 176, 224],
        ['Warm Fade', 224, 256],
    ]);
    expect(markerStore.value?.markers.map((marker) => [marker.name, marker.beat])).toEqual([
        ['Rain on Glass', 0],
        ['Dusty Pocket', 32],
        ['Amber Hook', 96],
        ['Tape Drop', 144],
        ['Late Night Reprise', 176],
        ['Warm Fade', 224],
    ]);
    const vcaTracks = tracks.filter((track) => track.kind === 'vca');
    expect(vcaTracks.map((track) => track.name)).toEqual([
        'Drums VCA',
        'Bass & Keys VCA',
        'Textures VCA',
    ]);
    const playableTracks = tracks.filter((track) => track.kind === 'midi');
    const vcaIds = new Set(vcaTracks.map((track) => track.id));
    const vcaMembership = tracks.filter((track) => track.vcaGroupId !== null && vcaIds.has(track.vcaGroupId)).map((track) => track.id);
    expect(new Set(vcaMembership).size).toBe(24);
    expect([...vcaMembership].sort()).toEqual(playableTracks.map((track) => track.id).sort());

    const groove = grooveTemplateStore.value?.templates.find((template) => template.id === 'amber-crumb-mpc-swing');
    assert.isDefined(groove, 'amber-crumb-mpc-swing');
    expect(groove).toMatchObject({
        name: 'MPC-60 Pocket 64%',
        subdivision: '1/16',
        provenance: { type: 'builtin', sourceId: 'project-template:amber-crumb-mpc-swing' },
    });
    expect(groove.slots.map((slot) => [slot.index, slot.dynamicsOffset])).toEqual(
        [1, 3, 5, 7, 9, 11, 13, 15].map((index) => [index, 0])
    );
    for (const slot of groove.slots) {
        expect(slot.timingOffset).toBeCloseTo(0.12 / 0.25, 10);
    }
    expect(grooveTemplateStore.value?.assignments, 'exclusive project groove assignment').toEqual([
        {
            consumerType: 'sequencer',
            consumerId: 'project',
            templateId: 'amber-crumb-mpc-swing',
            amount: 0.64,
        },
    ]);
    const straightOffbeatSixteenths: number[] = [];
    const doubleBakedSwing: number[] = [];
    for (const track of playableTracks) {
        for (const note of absoluteNotes(track)) {
            const fraction = ((note.absoluteStart % 1) + 1) % 1;
            if (Math.abs(fraction - 0.25) < 1e-6 || Math.abs(fraction - 0.75) < 1e-6) {
                straightOffbeatSixteenths.push(note.absoluteStart);
            }
            if (Math.abs(fraction - 0.305) < 1e-4 || Math.abs(fraction - 0.805) < 1e-4) {
                doubleBakedSwing.push(note.absoluteStart);
            }
        }
    }
    expect(straightOffbeatSixteenths, 'straight 16th offbeats under amber-crumb-mpc-swing').not.toHaveLength(0);
    expect(doubleBakedSwing, 'groove owns swing, so MIDI stays off the +0.055 grid').toHaveLength(0);
    const mainChordCycle = [
        [2, 'min9'],
        [7, '7'],
        [0, 'maj7'],
        [9, 'min7'],
    ] as const;
    const tapeDropChords = [
        [144, 10, 'maj7'],
        [152, 9, 'min7'],
        [160, 7, 'min7'],
        [168, 9, '7'],
    ] as const;
    const expectedChords = Array.from({ length: 32 }, (_, index) => {
        const beat = index * 8;
        const tapeChord = tapeDropChords.find((chord) => chord[0] === beat);
        if (tapeChord) {
            return [beat, tapeChord[1], tapeChord[2], 8];
        }
        const cycleChord = mainChordCycle[index % mainChordCycle.length];
        assert.isDefined(cycleChord);
        return [beat, cycleChord[0], cycleChord[1], 8];
    });
    expect(chordTrackStore.value?.enabled, 'chord track enabled').toBe(true);
    expect(
        chordTrackStore.value?.events.map((event) => [event.beat, event.root, event.quality, event.duration])
    ).toEqual(expectedChords);
    expect(
        chordTrackStore.value?.events
            .filter((event) => event.beat >= 144 && event.beat < 176)
            .map((event) => [event.beat, event.root, event.quality])
    ).toEqual([
        [144, 10, 'maj7'],
        [152, 9, 'min7'],
        [160, 7, 'min7'],
        [168, 9, '7'],
    ]);

    expectPlayableMidi(tracks, toasterFolder.id);

    const arrangementState = arrangementStore.value;
    const arrangement = arrangementState?.arrangements.find(({ id }) => id === arrangementState.activeArrangementId);
    assert.isDefined(arrangement);
    expect(arrangement.tracks.tracks.map((track) => track.id)).toEqual(tracks.map((track) => track.id));
    expect(arrangement.midi.notesByClipId).toEqual(midiStore.value?.notesByClipId);
    expect(arrangement.midi.ccByClipId).toEqual(midiStore.value?.ccByClipId);
    expect(arrangement.midi.pitchBendByClipId).toEqual(midiStore.value?.pitchBendByClipId);

    expectColdReopenPreservesDurableState();
    const rhodesClip = trackByName.get('Amped Rhodes')?.clips[0];
    assert.isDefined(rhodesClip, 'Amped Rhodes clip');
    await expectRealMidiEditCanBeUndone(rhodesClip.id);
}, 60_000);
