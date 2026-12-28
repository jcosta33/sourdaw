import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import {
    installTransactionalIndexedDb,
    type TransactionalIndexedDbInstallation,
} from '#/infra/testing/installTransactionalIndexedDb';
import {
    clipSelectionStore,
    defaultTrackState,
    markerStore,
    takeLaneStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectRevision,
    createCrdtDoc,
    createCrdtProject,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore, defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import {
    clearPianoRollSelection,
    setMidiStoreState,
    setNotesForClip,
    setPianoRollSelection,
    readPianoRollSelection,
    projectPianoRollTakeNotes,
} from '#/modules/MIDI/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import {
    defaultTransportState,
    tempoMapStore,
    timeSignatureMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import { setActiveYeastDevice, yeastStore } from '#/modules/Yeast/stores';
import { getYeastHandlers } from '#/modules/Yeast/useCases';

import { createDefaultProductionBrief } from '../../models/ProductionBrief';
import { CURRENT_PROJECT_VERSION } from '../../models/ProjectData';
import { yeastGroundingPort } from '../../ports/yeastGroundingPort';
import { yeastScalarReadPort } from '../../ports/yeastScalarReadPort';
import { defaultProjectStoreState, projectStore } from '../../stores/projectStore';
import { bindMusicalContentQuery } from '../bindMusicalContentQuery';
import { captureMusicalContentBinding } from '../captureMusicalContentBinding';
import { getProjectHandlers } from '../getProjectHandlers';
import { getSemanticProjectIndexDiagnostics } from '../getSemanticProjectIndexDiagnostics';
import { parseSemanticProjectQueryInput } from '../parseSemanticProjectQueryInput';
import { readYeastCommandGrounding } from '../readYeastCommandGrounding';
import { readYeastDeviceControls } from '../readYeastDeviceControls';
import { resolveMusicalContentReadScope } from '../resolveMusicalContentReadScope';
import { semanticProjectIndex } from '../semanticProjectIndex';
import { querySemanticProject } from '../semanticProjectQueries';

const SEMANTIC_PROJECT_ID = '405e744b-dead-843a-9395-86fdcd66368c';
const SECOND_PROJECT_ID = '405e744b-dead-843a-9395-86fdcd66368d';

function seedProject(): void {
    const drums = createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' });
    const bass = createTrack({ id: 'track-bass', name: 'Bass DI', kind: 'audio' });
    const bus = createTrack({ id: 'bus-drums', name: 'Drum Bus', kind: 'bus' });
    drums.outputId = bus.id;
    drums.clips = [
        {
            id: 'clip-drums-verse',
            trackId: drums.id,
            name: 'Verse drums',
            startBeat: 0,
            endBeat: 16,
            type: 'audio',
            audioBufferId: 'buffer-drums',
            assetHash: 'asset-drums',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: true,
            muted: false,
        },
    ];
    bass.devices = [
        {
            id: 'device-bass-comp',
            name: 'Compressor',
            type: 'builtin-compressor',
            bypassed: false,
            parameterValues: { threshold: -18 },
        },
    ];
    bass.clips = [
        {
            id: 'clip-bass-chorus',
            trackId: bass.id,
            name: 'Chorus bass',
            startBeat: 16,
            endBeat: 24,
            type: 'audio',
            audioBufferId: 'buffer-bass',
            assetHash: 'asset-bass',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: false,
            muted: false,
        },
    ];
    bass.sends = [{ busId: bus.id, level: 0.4, preFader: false }];

    setTrackStoreState({
        ...structuredClone(defaultTrackState),
        tracks: [drums, bass, bus],
        selectedTrackId: bass.id,
    });
    clipSelectionStore.set({
        selectedClipId: drums.clips[0]!.id,
        selectedClipIds: [drums.clips[0]!.id],
        marqueeSelection: null,
    });
    markerStore.set({
        markers: [{ id: 'marker-chorus', name: 'Chorus hit', beat: 16, color: '#fff' }],
        sections: [
            { id: 'section-verse', name: 'Verse One', startBeat: 0, endBeat: 16, color: '#111' },
            { id: 'section-chorus', name: 'Chorus One', startBeat: 16, endBeat: 32, color: '#222' },
        ],
    });
    automationStore.set({
        lanes: [
            {
                id: 'lane-bass-gain',
                trackId: bass.id,
                parameterId: 'gain',
                parameterName: 'Gain',
                minValue: 0,
                maxValue: 1,
                enabled: true,
                visible: true,
                collapsed: false,
                points: [{ id: 'point-bass', beat: 20, value: 0.8, curve: 'linear', tension: 0 }],
                objects: [],
            },
        ],
    });
    sidechainStore.set({
        routes: [
            {
                id: 'route-kick-bass',
                sourceTrackId: drums.id,
                targetTrackId: bass.id,
                targetDeviceId: 'device-bass-comp',
                targetParameterId: 'sidechain',
                gain: 1,
            },
        ],
    });
    transportStore.set({
        ...structuredClone(defaultTransportState),
        tempo: 120,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
    });
    tempoMapStore.set({ changes: [{ id: 'tempo-chorus', beat: 16, tempo: 124, curve: 'linear' }] });
    timeSignatureMapStore.set({
        changes: [{ id: 'meter-chorus', beat: 16, numerator: 6, denominator: 8 }],
    });
    actionHistoryStore.set({
        entries: [
            {
                id: 'history-route',
                label: 'Route drums',
                actionKind: 'setTrackOutput',
                source: 'ai',
                timestamp: 200,
                reverted: false,
            },
        ],
    });
    const productionBrief = createDefaultProductionBrief(100);
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        projectId: SEMANTIC_PROJECT_ID,
        name: 'Semantic Query Project',
        createdAt: 42,
        updatedAt: 200,
        productionBrief: {
            ...productionBrief,
            revision: 3,
            trackRoles: [{ id: 'role-bass', trackId: bass.id, role: 'bass', createdAt: 110 }],
            locks: [
                {
                    id: 'lock-verse',
                    scope: { kind: 'section', sectionId: 'section-verse' },
                    statement: 'Keep Verse One fixed',
                    createdAt: 120,
                },
            ],
            decisions: [
                {
                    id: 'decision-bass',
                    scope: { kind: 'track', trackId: bass.id },
                    statement: 'Keep bass centered',
                    rationale: null,
                    status: 'locked',
                    sourceRunId: 'run-1',
                    relatedBatchId: null,
                    supersededByDecisionId: null,
                    createdAt: 130,
                },
            ],
            unresolvedQuestions: [{ id: 'question-1', statement: 'Confirm the outro length', createdAt: 140 }],
        },
    });
}

function seedMusicalReadFixture() {
    const track = createTrack({ id: 'scope-track', name: 'Scope', kind: 'midi' });
    const clip = {
        id: 'scope-clip',
        trackId: track.id,
        name: 'Scope',
        type: 'midi' as const,
        startBeat: 8,
        endBeat: 16,
        muted: false,
        locked: false,
        color: '',
        gain: 1,
        fadeInBeats: 0,
        fadeOutBeats: 0,
    };
    const first = { id: 'opening-note', pitch: 60, startBeat: 0, duration: 1, velocity: 80 };
    const second = { id: 'later-note', pitch: 67, startBeat: 4.5, duration: 1, velocity: 95 };
    track.clips = [clip];
    setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
    setMidiStoreState({ ...structuredClone(defaultMidiStoreState), notesByClipId: { [clip.id]: [first, second] } });
    function select(viewIds: string[]): void {
        const projection = projectPianoRollTakeNotes(
            clip,
            track.id,
            null,
            midiStore.value?.notesByClipId[clip.id] ?? []
        );
        setPianoRollSelection(clip.id, viewIds, [clip.id], [{ clipId: clip.id, projection }]);
    }
    return { track, clip, first, second, select };
}

describe('semantic project queries', () => {
    let indexedDb: TransactionalIndexedDbInstallation | null = null;

    beforeEach(async () => {
        fillAudioEngineToken();
        fillActionDispatchRegisteredPorts();
        // jsdom ships no Web Locks API, and the durable reset the project
        // bootstrap performs sequences on it.
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        indexedDb = installTransactionalIndexedDb();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        await createCrdtProject('Semantic Query Project');
        seedProject();
    });

    afterEach(async () => {
        configureAutomergeStoragePort(null);
        await indexedDb?.dispose();
        indexedDb = null;
        vi.unstubAllGlobals();
    });

    it('reports project-wide production protection on scoped Yeast processor rows', async () => {
        registerSupportingServicePorts();
        registerCrdtStorageRuntime();
        registerHandlerMap(getYeastHandlers());
        registerHandlerMap(getProjectHandlers());
        const track = createTrack({ id: 'lock-track', name: 'Lock track', kind: 'midi', withoutDefaultDevice: true });
        track.devices = [{ id: 'lock-device', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }];
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track], selectedTrackId: track.id });
        yeastStore.hydrate();
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { deviceId: 'lock-device', processorId: 'lock-processor', type: 'chord', name: 'Chord' },
        });
        const filters = { kind: 'yeast-processor', parentId: 'lock-device' };
        const read = (locked: boolean) =>
            querySemanticProject({ type: 'object', filters: { ...filters, locked }, page: { limit: 1 } });
        expect(read(true).items).toEqual([]);
        const unlocked = read(false).items;
        expect(unlocked).toHaveLength(1);
        expect(unlocked[0]).toMatchObject({ processorId: 'lock-processor', locked: false });
        const id = unlocked[0]?.id;
        if (!id) {
            throw new Error('Expected processor identity');
        }
        const brief = projectStore.value?.productionBrief;
        if (!brief) {
            throw new Error('Expected production brief');
        }
        await executeAppAction({
            type: 'setProductionBrief',
            payload: {
                expectedRevision: brief.revision,
                brief: {
                    ...brief,
                    revision: brief.revision + 1,
                    locks: [
                        ...brief.locks,
                        {
                            id: 'lock-project',
                            scope: { kind: 'project' },
                            statement: 'Protect project',
                            createdAt: 200,
                        },
                    ],
                },
            },
        });
        expect(projectStore.value?.productionBrief.locks).toEqual(
            expect.arrayContaining([expect.objectContaining({ id: 'lock-project' })])
        );
        expect(read(true).items).toEqual([
            expect.objectContaining({ id, processorId: 'lock-processor', locked: true }),
        ]);
        expect(read(false).items).toEqual([]);
        expect(querySemanticProject({ type: 'object', filters: { stableId: id } }).items).toEqual([
            expect.objectContaining({ id, locked: true }),
        ]);
    });

    it.each([
        ['track', { kind: 'track' as const, trackId: 'scope-track-a' }],
        ['device', { kind: 'object' as const, objectType: 'device', objectId: 'scope-device-a' }],
    ])('inherits the canonical device lock for a %s production scope', async (_label, scope) => {
        registerSupportingServicePorts();
        registerCrdtStorageRuntime();
        registerHandlerMap(getYeastHandlers());
        registerHandlerMap(getProjectHandlers());
        const tracks = ['a', 'b'].map((id) => {
            const track = createTrack({ id: `scope-track-${id}`, name: id, kind: 'midi', withoutDefaultDevice: true });
            track.devices = [
                { id: `scope-device-${id}`, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
            ];
            return track;
        });
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks, selectedTrackId: 'scope-track-b' });
        yeastStore.hydrate();
        for (const suffix of ['a', 'b']) {
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { deviceId: `scope-device-${suffix}`, processorId: 'same', type: 'chord', name: 'Chord' },
            });
        }
        const query = (deviceId: string, locked: boolean) =>
            querySemanticProject({
                type: 'object',
                filters: { kind: 'yeast-processor', parentId: deviceId, locked },
                page: { limit: 1 },
            }).items;
        expect(query('scope-device-a', true)).toEqual([]);
        expect(query('scope-device-a', false)).toEqual([
            expect.objectContaining({ processorId: 'same', locked: false }),
        ]);
        const brief = projectStore.value?.productionBrief;
        if (!brief) {
            throw new Error('Expected production brief');
        }
        await executeAppAction({
            type: 'setProductionBrief',
            payload: {
                expectedRevision: brief.revision,
                brief: {
                    ...brief,
                    revision: brief.revision + 1,
                    locks: [...brief.locks, { id: 'scope-lock', scope, statement: 'Protect rack', createdAt: 200 }],
                },
            },
        });
        expect(projectStore.value?.productionBrief.locks).toEqual(
            expect.arrayContaining([expect.objectContaining({ id: 'scope-lock' })])
        );
        expect(
            querySemanticProject({ type: 'object', filters: { kind: 'device', stableId: 'scope-device-a' } }).items
        ).toEqual([expect.objectContaining({ id: 'scope-device-a', locked: true })]);
        expect(
            querySemanticProject({ type: 'object', filters: { kind: 'device', stableId: 'scope-device-b' } }).items
        ).toEqual([expect.objectContaining({ id: 'scope-device-b', locked: false })]);
        const id = JSON.stringify(['scope-device-a', 'same']);
        expect(query('scope-device-a', true)).toEqual([expect.objectContaining({ id, locked: true })]);
        expect(query('scope-device-a', false)).toEqual([]);
        expect(query('scope-device-b', true)).toEqual([]);
        expect(query('scope-device-b', false)).toEqual([
            expect.objectContaining({ processorId: 'same', locked: false }),
        ]);
        expect(querySemanticProject({ type: 'object', filters: { stableId: id } }).items).toEqual([
            expect.objectContaining({ id, locked: true }),
        ]);
    });

    it('reads and pages the exact saved Yeast rack without following selection', async () => {
        registerSupportingServicePorts();
        registerCrdtStorageRuntime();
        registerHandlerMap(getYeastHandlers());
        const tracks = ['a', 'b'].map((id) => {
            const track = createTrack({ id: `track-${id}`, name: id, kind: 'midi', withoutDefaultDevice: true });
            track.devices = [
                { id: `device-${id}`, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
            ];
            return track;
        });
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks, selectedTrackId: 'track-a' });
        yeastStore.hydrate();
        setActiveYeastDevice('device-a');
        for (const deviceId of ['device-a', 'device-b']) {
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { deviceId, processorId: 'duplicate', type: 'chord', name: 'Chord' },
            });
        }
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { deviceId: 'device-b', processorId: 'second', type: 'filter', name: 'X'.repeat(2100) },
        });
        const input = {
            type: 'object',
            filters: { kind: 'yeast-processor', parentId: 'device-b' },
            page: { limit: 1 },
        };
        const parsed = parseSemanticProjectQueryInput(input);
        expect(parsed.status).toBe('valid');
        if (parsed.status !== 'valid') {
            throw new Error('Expected valid scoped query');
        }
        expect(readYeastDeviceControls('device-b')).toMatchObject({
            deviceId: 'device-b',
            trackId: 'track-b',
            trackFrozen: false,
        });
        const grounding = readYeastCommandGrounding('device-b');
        expect(grounding).toMatchObject({ deviceId: 'device-b', trackId: 'track-b' });
        expect(grounding?.processors).toHaveLength(2);
        expect(grounding?.processors[0]).toMatchObject({
            snapshot: { id: 'duplicate', type: 'chord' },
            arpSteps: null,
        });
        expect(grounding?.processors[1]).toMatchObject({ snapshot: { id: 'second', type: 'filter' }, arpSteps: null });
        const first = querySemanticProject(parsed.input);
        expect(JSON.stringify(first)).not.toContain('snapshot');
        expect(JSON.stringify(first)).not.toContain('arpSteps');
        expect(first.items).toHaveLength(1);
        expect(first.items[0]).toMatchObject({
            parentId: 'device-b',
            trackId: 'track-b',
            processorId: 'duplicate',
            processorType: 'chord',
            rackIndex: 0,
        });
        const opaqueId = first.items[0]?.id;
        if (!opaqueId) {
            throw new Error('Expected scoped processor row ID');
        }
        expect(querySemanticProject({ type: 'object', filters: { stableId: opaqueId } }).items).toEqual(first.items);
        expect(querySemanticProject({ type: 'object', filters: { stableId: 'duplicate' } }).items).toEqual([]);
        expect(
            querySemanticProject({ type: 'object', filters: { stableId: opaqueId, parentId: 'device-a' } }).items
        ).toEqual([]);
        expect(querySemanticProject({ type: 'object', filters: { stableId: opaqueId, kind: 'track' } }).items).toEqual(
            []
        );
        expect(
            querySemanticProject({ type: 'object', filters: { stableId: '["device-b", "duplicate"]' } }).items
        ).toEqual([]);
        expect(querySemanticProject({ type: 'object', filters: { stableId: '[malformed' } }).items).toEqual([]);
        expect(first.nextCursor).toBeTruthy();
        const second = querySemanticProject({ ...parsed.input, page: { limit: 1, cursor: first.nextCursor! } });
        expect(second.items[0]).toMatchObject({ processorId: 'second', rackIndex: 1, name: 'X'.repeat(2048) });
        expect(second.warnings).toContain('item.name text was truncated.');
        yeastGroundingPort.configure({
            read: () => ({ deviceId: 'other-device', processors: [] }),
            parsePattern: () => null,
            sameSnapshot: () => false,
            validateScalar: () => false,
        });
        expect(readYeastCommandGrounding('device-b')).toBeNull();
        registerSupportingServicePorts();
        const active = querySemanticProject({
            type: 'object',
            filters: { kind: 'yeast-processor', parentId: 'device-a' },
        });
        expect(active.items[0]).toMatchObject({ processorId: 'duplicate', trackId: 'track-a' });
        expect(active.items[0]?.id).not.toBe(first.items[0]?.id);
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'duplicate', paramId: 'strum_ms', value: 42 },
        });
        const fresh = querySemanticProject(parsed.input);
        expect(fresh.items[0]?.parameters).toEqual(
            expect.arrayContaining([expect.objectContaining({ id: 'strum_ms', value: 42, valuePresent: true })])
        );
        expect(
            querySemanticProject({ type: 'object', filters: { kind: 'yeast-processor', parentId: 'device-a' } }).items
        ).toEqual(active.items);
        expect(trackStore.value?.selectedTrackId).toBe('track-a');
        expect(() => querySemanticProject({ ...parsed.input, page: { limit: 1, cursor: first.nextCursor! } })).toThrow(
            'Invalid or stale semantic query cursor'
        );
        setActiveYeastDevice(null);
    });

    it('refuses mismatched and overlong Yeast identities without emitting aliases', () => {
        const track = createTrack({ id: 'track-port', name: 'Port', kind: 'midi', withoutDefaultDevice: true });
        track.devices = [{ id: 'device-port', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }];
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        const processor = (id: string) => ({ id, type: 'chord', name: 'Chord', bypassed: false, parameters: [] });
        yeastScalarReadPort.configure(() => null);
        const unavailableQuery = {
            type: 'object' as const,
            filters: { kind: 'yeast-processor', parentId: 'device-port' },
        };
        expect(querySemanticProject(unavailableQuery).items).toEqual([]);
        yeastScalarReadPort.configure(() => ({
            deviceId: 'other-device',
            processorTypes: [],
            processors: [processor('wrong')],
        }));
        const query = { type: 'object' as const, filters: { kind: 'yeast-processor', parentId: 'device-port' } };
        expect(querySemanticProject(query).items).toEqual([]);
        const nonYeastTrack = {
            ...track,
            devices: [{ id: 'ordinary', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }],
        };
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [nonYeastTrack] });
        yeastScalarReadPort.configure(() => {
            throw new Error('A non-Yeast device must not read the Yeast port');
        });
        expect(
            querySemanticProject({ type: 'object', filters: { kind: 'yeast-processor', parentId: 'ordinary' } }).items
        ).toEqual([]);
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        yeastScalarReadPort.configure(() => ({
            deviceId: 'device-port',
            processorTypes: [],
            processors: [processor(`${'x'.repeat(300)}a`), processor(`${'x'.repeat(300)}b`), processor('safe')],
        }));
        const result = querySemanticProject(query);
        expect(result.items.map((item) => item.processorId)).toEqual(['safe']);
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [track, { ...track, id: 'duplicate-owner-track' }],
        });
        expect(readYeastDeviceControls('device-port')).toBeNull();
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        const longTrack = { ...track, id: 't'.repeat(2049) };
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [longTrack] });
        const unaddressableTrack = querySemanticProject(query);
        expect(unaddressableTrack.items).toEqual([]);
        expect(unaddressableTrack.warnings).toContain(
            'Some Yeast processor identities exceed semantic query limits and are unavailable.'
        );
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        expect(result.warnings).toContain(
            'Some Yeast processor identities exceed semantic query limits and are unavailable.'
        );
        expect(
            querySemanticProject({ type: 'object', filters: { kind: 'yeast-processor', parentId: 'missing' } }).items
        ).toEqual([]);
    });

    it('retires note selection across a real root replacement and restoration', () => {
        const originalRoot = getCrdtDoc('root');
        if (!originalRoot) {
            throw new Error('Expected a project root');
        }
        setPianoRollSelection('phrase-a', ['note-a']);
        const original = readPianoRollSelection();
        createCrdtDoc('root');
        createCrdtDoc('root', originalRoot);
        const restored = readPianoRollSelection();
        expect(restored).toMatchObject({ clipId: null, clipIds: [], viewIds: [] });
        expect(restored.token).not.toBe(original.token);
    });

    it('refuses old musical scope after selection changes and refuses a deleted selected note after recapture', () => {
        registerCrdtStorageRuntime();
        midiStore.hydrate();
        const { clip, first, second, select } = seedMusicalReadFixture();
        select([first.id]);
        const opening = captureMusicalContentBinding();
        expect(resolveMusicalContentReadScope(opening, [clip.id])).toMatchObject([
            { clipId: clip.id, startBeat: 8, endBeat: 12, owners: [{ storedNoteId: first.id }] },
        ]);

        select([second.id]);
        const later = captureMusicalContentBinding();
        expect(later.expectedRevision).toBe(opening.expectedRevision);
        expect(() => resolveMusicalContentReadScope(opening, [clip.id])).toThrow('Stale musical selection');
        expect(resolveMusicalContentReadScope(later, [clip.id])).toMatchObject([
            { clipId: clip.id, startBeat: 12, endBeat: 16, owners: [{ storedNoteId: second.id }] },
        ]);

        setNotesForClip(clip.id, [first]);
        expect(() => resolveMusicalContentReadScope(later, [clip.id])).toThrow('Stale musical content revision');
        const current = captureMusicalContentBinding();
        expect(readPianoRollSelection()).toMatchObject({ status: 'resolved', owners: [{ storedNoteId: second.id }] });
        expect(() => resolveMusicalContentReadScope(current, [clip.id])).toThrow(
            'Selected musical source unavailable in bounded windows'
        );
    });

    it('refuses musical evidence when the editor cannot resolve the selected note owner', () => {
        const { clip, first, second, select } = seedMusicalReadFixture();
        setNotesForClip(clip.id, [first]);
        select([second.id]);
        expect(readPianoRollSelection()).toMatchObject({ status: 'unavailable', viewIds: [second.id], owners: [] });

        const binding = captureMusicalContentBinding();
        expect(() => resolveMusicalContentReadScope(binding, [clip.id])).toThrow(
            'Musical selection ownership unavailable'
        );
        expect(() =>
            querySemanticProject({
                ...binding,
                type: 'musical-content',
                filters: { stableId: clip.id, startBeat: 8, endBeat: 16 },
            })
        ).toThrow('Piano roll selection unavailable');
    });

    it('refuses duplicate musical scope targets and refuses an explicitly removed clip', () => {
        const { clip, track, select } = seedMusicalReadFixture();
        select([]);
        const original = captureMusicalContentBinding();
        expect(resolveMusicalContentReadScope(original, [clip.id])).toEqual([
            { clipId: clip.id, startBeat: 8, endBeat: 16, owners: [] },
        ]);
        expect(() => resolveMusicalContentReadScope(original, [clip.id, clip.id])).toThrow(
            'Musical read scope unavailable'
        );

        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [{ ...track, clips: [] }] });
        const current = captureMusicalContentBinding();
        expect(() => resolveMusicalContentReadScope(current, [clip.id])).toThrow('Musical read scope unavailable');
        expect(() =>
            querySemanticProject({
                ...current,
                type: 'musical-content',
                filters: { stableId: clip.id, startBeat: 8, endBeat: 16 },
            })
        ).toThrow('MIDI clip not found');
    });

    it('bounds the complete selected ownership scope before fitting any note windows', () => {
        const { clip, first, select } = seedMusicalReadFixture();
        const notes = Array.from({ length: 33 }, (_, index) => ({
            ...first,
            id: `scale-${String(index)}`,
            pitch: 36 + index,
            startBeat: index / 16,
            duration: 0.125,
        }));
        setNotesForClip(clip.id, notes);
        select(notes.map((note) => note.id));
        expect(readPianoRollSelection().owners).toHaveLength(33);

        expect(() => resolveMusicalContentReadScope(captureMusicalContentBinding(), [clip.id])).toThrow(
            'Musical read scope unavailable'
        );
    });

    it('refuses an oversized expression stream even when the first requested page is small', () => {
        const { clip, first, select } = seedMusicalReadFixture();
        const pressure = Array.from({ length: 510 }, (_, index) => ({
            offsetBeats: (index + 1) / 512,
            value: index % 128,
        }));
        chordTrackStore.set({ enabled: true, events: [] });
        select([]);
        const query = () =>
            querySemanticProject({
                ...captureMusicalContentBinding(),
                type: 'musical-content',
                filters: { stableId: clip.id, startBeat: 8, endBeat: 12 },
                page: { limit: 1 },
            });
        setNotesForClip(clip.id, [{ ...first, expression: { pressure: pressure.slice(0, 509) } }]);
        expect(query().page).toMatchObject({ total: 512, limit: 1 });

        setNotesForClip(clip.id, [{ ...first, expression: { pressure } }]);
        expect(query).toThrow('Musical content row budget exceeded');
    });

    it('pages a dense expression curve as flat rows without truncating or duplicating point identity', () => {
        const track = createTrack({ id: 'dense-track', name: 'Dense', kind: 'midi' });
        const clip = {
            id: 'dense-clip',
            trackId: track.id,
            name: 'Dense',
            type: 'midi' as const,
            startBeat: 0,
            endBeat: 4,
            muted: false,
            locked: false,
            color: '',
            gain: 1,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        };
        track.clips = [clip];
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        const pressure = Array.from({ length: 120 }, (_, index) => ({ offsetBeats: (index + 1) / 121, value: index }));
        setMidiStoreState({
            ...structuredClone(defaultMidiStoreState),
            notesByClipId: {
                'dense-clip': [
                    { id: 'dense-note', pitch: 67, startBeat: 0, duration: 1, velocity: 80, expression: { pressure } },
                ],
            },
            ccByClipId: { 'dense-clip': [{ id: 'cc', controller: 1, value: 90, beat: 1, channel: 0 }] },
            pitchBendByClipId: { 'dense-clip': [{ id: 'bend', value: 1200, beat: 2, channel: 0 }] },
        });
        const projection = projectPianoRollTakeNotes(
            clip,
            track.id,
            null,
            midiStore.value?.notesByClipId[clip.id] ?? []
        );
        setPianoRollSelection(clip.id, ['dense-note'], [clip.id], [{ clipId: clip.id, projection }]);
        const binding = captureMusicalContentBinding();
        const items: ReturnType<typeof querySemanticProject>['items'] = [];
        let cursor: string | undefined;
        do {
            const parsed = bindMusicalContentQuery(
                {
                    type: 'musical-content',
                    filters: { stableId: clip.id, startBeat: 0, endBeat: 4 },
                    page: { limit: 50, cursor },
                },
                binding
            );
            if (parsed.status !== 'valid') {
                throw new Error('Dense query was refused');
            }
            const receipt = querySemanticProject(parsed.input);
            items.push(...receipt.items);
            cursor = receipt.nextCursor ?? undefined;
        } while (cursor);
        const points = items.filter((item) => item.kind === 'expression');
        expect(points.map((point) => [point.offsetBeats, point.value])).toEqual(
            pressure.map((point) => [point.offsetBeats, point.value])
        );
        expect(new Set(points.map((point) => point.id)).size).toBe(120);
        expect(items.find((item) => item.kind === 'note')).not.toHaveProperty('expression');
        expect(items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    kind: 'controller',
                    sourceId: 'cc',
                    controller: 1,
                    value: 90,
                    sourceBeat: 1,
                    timelineBeat: 1,
                    origin: 'source',
                }),
                expect.objectContaining({
                    kind: 'pitch-bend',
                    sourceId: 'bend',
                    value: 1200,
                    sourceBeat: 2,
                    timelineBeat: 2,
                    origin: 'source',
                }),
            ])
        );
    });

    it('keeps one stored note identity while assigning unique evidence identities to its loop occurrences', () => {
        const track = createTrack({ id: 'loop-track', name: 'Loop', kind: 'midi' });
        const clip = {
            id: 'loop-clip',
            trackId: track.id,
            name: 'Loop',
            type: 'midi' as const,
            startBeat: 0,
            endBeat: 8,
            loopEnabled: true,
            loopLength: 4,
            muted: false,
            locked: false,
            color: '',
            gain: 1,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        };
        track.clips = [clip];
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        const note = { id: 'shared-note', pitch: 67, startBeat: 0, duration: 1, velocity: 80 };
        setMidiStoreState({ ...structuredClone(defaultMidiStoreState), notesByClipId: { [clip.id]: [note] } });
        const projection = projectPianoRollTakeNotes(clip, track.id, null, [note]);
        setPianoRollSelection(clip.id, [note.id], [clip.id], [{ clipId: clip.id, projection }]);
        const parsed = bindMusicalContentQuery(
            { type: 'musical-content', filters: { stableId: clip.id, startBeat: 0, endBeat: 8 } },
            captureMusicalContentBinding()
        );
        if (parsed.status !== 'valid') {
            throw new Error('Loop query was refused');
        }
        const rows = querySemanticProject(parsed.input).items.filter((item) => item.kind === 'note');
        expect(rows.map((row) => [row.noteId, row.timelineStartBeat, row.selected])).toEqual([
            ['shared-note', 0, true],
            ['shared-note', 4, true],
        ]);
        expect(new Set(rows.map((row) => row.id)).size).toBe(2);

        clearPianoRollSelection();
        const closed = bindMusicalContentQuery(
            { type: 'musical-content', filters: { stableId: clip.id, startBeat: 0, endBeat: 4 } },
            captureMusicalContentBinding()
        );
        if (closed.status !== 'valid') {
            throw new Error('Closed editor query was refused');
        }
        const closedRows = querySemanticProject(closed.input).items;
        expect(closedRows).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ kind: 'musical-window', noteSelection: 'unavailable' }),
                expect.objectContaining({ kind: 'note', noteId: note.id, selected: false }),
            ])
        );
    });

    it('keeps expression evidence identities distinct across base note fragments in one loop pass', () => {
        const track = createTrack({ id: 'comp-track', name: 'Comp', kind: 'midi' });
        const clip = {
            id: 'comp-clip',
            trackId: track.id,
            name: 'Comp',
            type: 'midi' as const,
            startBeat: 0,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
            muted: false,
            locked: false,
            color: '',
            gain: 1,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        };
        track.clips = [clip];
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        const baseNote = {
            id: 'base-note',
            pitch: 67,
            startBeat: 0,
            duration: 4,
            velocity: 80,
            expression: { pressure: [{ offsetBeats: 1.25, value: 40 }] },
        };
        setMidiStoreState({ ...structuredClone(defaultMidiStoreState), notesByClipId: { [clip.id]: [baseNote] } });
        takeLaneStore.set({
            lanes: [
                {
                    id: 'comp-lane',
                    trackId: track.id,
                    takes: [
                        {
                            id: 'frozen-take',
                            clipId: clip.id,
                            name: 'Frozen take',
                            startBeat: 0,
                            endBeat: 12,
                            selected: true,
                            midiSource: {
                                sourceClipId: 'frozen-source',
                                sourceEntryBeat: 0,
                                sourceEndBeat: 4,
                                phaseHeadBeat: 4.5,
                                passLengthBeats: 4,
                                rows: {
                                    notes: {
                                        present: true,
                                        value: [
                                            {
                                                id: 'frozen-note',
                                                pitch: 60,
                                                startBeat: 0,
                                                duration: 1.25,
                                                velocity: 90,
                                            },
                                        ],
                                    },
                                    controlChanges: { present: false, value: [] },
                                    pitchBends: { present: false, value: [] },
                                },
                            },
                        },
                    ],
                    activeCompRegions: [
                        { startBeat: 4.5, endBeat: 5, takeId: 'frozen-take' },
                        { startBeat: 5.5, endBeat: 6, takeId: 'frozen-take' },
                    ],
                },
            ],
        });
        const parsed = bindMusicalContentQuery(
            { type: 'musical-content', filters: { stableId: clip.id, startBeat: 5, endBeat: 8 } },
            captureMusicalContentBinding()
        );
        if (parsed.status !== 'valid') {
            throw new Error('Comp gap query was refused');
        }

        const { items, nextCursor } = querySemanticProject(parsed.input);

        expect(nextCursor).toBeNull();
        expect(items.find((item) => item.kind === 'note' && item.noteId === 'frozen-note')).toMatchObject({
            ownerClipId: 'frozen-source',
            takeId: 'frozen-take',
            timelineStartBeat: 5.5,
        });
        const notes = items.filter((item) => item.kind === 'note' && item.noteId === baseNote.id);
        expect(
            notes.map((row) => [row.timelineStartBeat, row.timelineDuration, row.viewId, row.occurrenceIndex])
        ).toEqual([
            [5, 0.5, baseNote.id, 1],
            [6, 2, baseNote.id, 1],
        ]);
        const noteIds = notes.map((row) => row.id);
        expect(new Set(noteIds).size).toBe(2);
        const expression = items.filter((item) => item.kind === 'expression' && item.noteId === baseNote.id);
        expect(expression.map((row) => [row.dimension, row.offsetBeats, row.value])).toEqual([
            ['pressure', 1.25, 40],
            ['pressure', 1.25, 40],
        ]);
        const expressionIds = expression.map((row) => row.id);
        expect(new Set(expressionIds).size, JSON.stringify({ noteIds, expressionIds })).toBe(2);
        expect(expressionIds).toEqual(noteIds.map((id) => `${id.slice(0, -1)},"pressure",0]`));
        expect(querySemanticProject(parsed.input).items).toEqual(items);
    });

    it('returns frozen note ownership with controller and bend carry from the same projected take window', () => {
        const track = createTrack({ id: 'take-track', name: 'Take', kind: 'midi' });
        const clip = {
            id: 'take-clip',
            trackId: track.id,
            name: 'Take',
            type: 'midi' as const,
            startBeat: 0,
            endBeat: 8,
            loopEnabled: true,
            loopLength: 4,
            muted: false,
            locked: false,
            color: '',
            gain: 1,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        };
        track.clips = [clip];
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        const source = {
            sourceClipId: 'original',
            sourceEntryBeat: 5,
            sourceEndBeat: 9,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'take-note', pitch: 67, startBeat: 5.5, duration: 1, velocity: 80 }],
                },
                controlChanges: {
                    present: true,
                    value: [{ id: 'pedal', controller: 64, value: 127, channel: 0, beat: 4.8 }],
                },
                pitchBends: { present: true, value: [{ id: 'bend', value: 2048, channel: 0, beat: 4.9 }] },
            },
        };
        takeLaneStore.set({
            lanes: [
                {
                    id: 'lane',
                    trackId: track.id,
                    takes: [
                        {
                            id: 'take',
                            clipId: clip.id,
                            name: 'Take',
                            startBeat: 0,
                            endBeat: 8,
                            selected: true,
                            midiSource: source,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'take' }],
                },
            ],
        });
        setMidiStoreState(structuredClone(defaultMidiStoreState));
        const projection = projectPianoRollTakeNotes(clip, track.id, takeLaneStore.value);
        const view = projection.notes[0];
        expect(view).toBeDefined();
        setPianoRollSelection(clip.id, [view!.id], [clip.id], [{ clipId: clip.id, projection }]);
        const parsed = bindMusicalContentQuery(
            { type: 'musical-content', filters: { stableId: clip.id, startBeat: 0, endBeat: 4 } },
            captureMusicalContentBinding()
        );
        if (parsed.status !== 'valid') {
            throw new Error('Frozen query was refused');
        }
        expect(querySemanticProject(parsed.input).items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    kind: 'note',
                    noteId: 'take-note',
                    ownerClipId: 'original',
                    takeId: 'take',
                    occurrenceIndex: 0,
                    selected: true,
                }),
                expect.objectContaining({
                    kind: 'controller',
                    sourceId: 'pedal',
                    ownerClipId: 'original',
                    origin: 'carried',
                    sourceBeat: 4.8,
                    timelineBeat: 0,
                }),
                expect.objectContaining({
                    kind: 'pitch-bend',
                    sourceId: 'bend',
                    ownerClipId: 'original',
                    origin: 'carried',
                    sourceBeat: 4.9,
                    timelineBeat: 0,
                }),
            ])
        );
    });

    it('reads harmony as explicit unknown without a chord in the window, and as chord rows when one exists', () => {
        registerCrdtStorageRuntime();
        seedProject();
        midiStore.hydrate();
        const track = createTrack({ id: 'harmony-track', name: 'Harmony', kind: 'midi' });
        track.clips = [
            {
                id: 'harmony-clip',
                trackId: track.id,
                name: 'Harmony',
                type: 'midi' as const,
                startBeat: 8,
                endBeat: 12,
                muted: false,
                locked: false,
                color: '',
                gain: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            },
        ];
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        setMidiStoreState({
            ...structuredClone(defaultMidiStoreState),
            notesByClipId: { 'harmony-clip': [{ id: 'h1', pitch: 64, startBeat: 0, duration: 1, velocity: 80 }] },
        });
        function readRows() {
            const parsed = bindMusicalContentQuery(
                { type: 'musical-content', filters: { stableId: 'harmony-clip', startBeat: 8, endBeat: 12 } },
                captureMusicalContentBinding()
            );
            if (parsed.status !== 'valid') {
                throw new Error('Harmony query was refused');
            }
            return querySemanticProject(parsed.input).items;
        }

        chordTrackStore.set({ enabled: true, events: [] });
        const unknown = readRows();
        expect(unknown.filter((item) => item.kind === 'harmony')).toEqual([
            { id: 'harmony-unknown', kind: 'harmony', provenance: 'unknown' },
        ]);
        expect(unknown).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'note', noteId: 'h1' })]));

        chordTrackStore.set({
            enabled: true,
            events: [
                { id: 'outside', beat: 12, root: 5, quality: 'major', duration: 4 },
                { id: 'a-minor', beat: 8, root: 9, quality: 'minor', duration: 4 },
            ],
        });
        const known = readRows();
        expect(known.filter((item) => item.kind === 'harmony')).toEqual([
            {
                id: 'a-minor',
                kind: 'harmony',
                beat: 8,
                duration: 4,
                root: 9,
                quality: 'minor',
                enabled: true,
                provenance: 'chord-track',
            },
        ]);
    });

    it('reads contrasting equal-count MIDI phrases and authored harmony through bound paged queries', () => {
        registerCrdtStorageRuntime();
        seedProject();
        midiStore.hydrate();
        const track = createTrack({ id: 'phrase-track', name: 'Phrase', kind: 'midi' });
        track.clips = ['phrase-a', 'phrase-b'].map((id) => ({
            id,
            trackId: track.id,
            name: 'Phrase',
            type: 'midi' as const,
            startBeat: 8,
            endBeat: 12,
            muted: false,
            locked: false,
            color: '',
            gain: 1,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        }));
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        setMidiStoreState({
            ...structuredClone(defaultMidiStoreState),
            notesByClipId: {
                'phrase-a': [
                    {
                        id: 'a1',
                        pitch: 67,
                        startBeat: 0,
                        duration: 1,
                        velocity: 78,
                        expression: { pressure: [{ offsetBeats: 0.5, value: 40 }] },
                    },
                    { id: 'a2', pitch: 70, startBeat: 2, duration: 1, velocity: 91 },
                ],
                'phrase-b': [
                    { id: 'b1', pitch: 69, startBeat: 0, duration: 1, velocity: 100 },
                    { id: 'b2', pitch: 73, startBeat: 2, duration: 1, velocity: 64 },
                ],
            },
        });
        chordTrackStore.set({
            enabled: true,
            events: [
                { id: 'previous-chord', beat: 4, root: 0, quality: 'major', duration: 4 },
                { id: 'g-minor', beat: 8, root: 7, quality: 'minor', duration: 4 },
                { id: 'next-chord', beat: 12, root: 5, quality: 'major', duration: 4 },
            ],
        });
        projectStore.set({ ...projectStore.value!, keyRoot: 7, scaleName: 'minor' });

        function select(clipId: string, selectedId: string, opened: string[] = [clipId]): void {
            const projections = opened.map((id) => {
                const clip = track.clips.find((entry) => entry.id === id);
                if (!clip) {
                    throw new Error('Expected MIDI clip');
                }
                return {
                    clipId: id,
                    projection: projectPianoRollTakeNotes(
                        clip,
                        track.id,
                        null,
                        midiStore.value?.notesByClipId[id] ?? []
                    ),
                };
            });
            setPianoRollSelection(clipId, [selectedId], opened, projections);
        }

        function pages(clipId: string, selectedId: string) {
            select(clipId, selectedId);
            const { selectionToken, expectedRevision } = captureMusicalContentBinding();
            const items: ReturnType<typeof querySemanticProject>['items'] = [];
            let cursor: string | undefined;
            do {
                const parsed = parseSemanticProjectQueryInput({
                    type: 'musical-content',
                    filters: { stableId: clipId, startBeat: 8, endBeat: 12 },
                    expectedRevision,
                    selectionToken,
                    page: { limit: 2, cursor },
                });
                if (parsed.status !== 'valid') {
                    throw new Error('Musical query was refused');
                }
                const receipt = querySemanticProject(parsed.input);
                expect(receipt.revisionToken).toBe(querySemanticProject({ type: 'project-summary' }).revisionToken);
                expect(receipt.page.limit).toBe(2);
                items.push(...receipt.items);
                cursor = receipt.nextCursor ?? undefined;
            } while (cursor);
            return items;
        }
        const first = pages('phrase-a', 'a1');
        const second = pages('phrase-b', 'b1');
        expect(first).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    kind: 'note',
                    noteId: 'a1',
                    ownerClipId: 'phrase-a',
                    pitch: 67,
                    startBeat: 0,
                    duration: 1,
                    velocity: 78,
                    timelineStartBeat: 8,
                    timelineDuration: 1,
                    projectedVelocity: 78,
                    sourceBasis: 'stored-score',
                    projectionBasis: 'clip-projection',
                    selected: true,
                }),
                expect.objectContaining({
                    kind: 'expression',
                    noteId: 'a1',
                    dimension: 'pressure',
                    offsetBeats: 0.5,
                    value: 40,
                }),
                expect.objectContaining({ kind: 'harmony', id: 'g-minor', root: 7, quality: 'minor' }),
                expect.objectContaining({
                    kind: 'musical-window',
                    keyRoot: 7,
                    scaleName: 'minor',
                    keyProvenance: 'project-settings',
                }),
            ])
        );
        expect(first.filter((item) => item.kind === 'harmony').map((item) => item.id)).toEqual(['g-minor']);
        expect(first.find((item) => item.kind === 'note' && item.noteId === 'a1')).not.toHaveProperty('expression');
        expect(second).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    kind: 'note',
                    noteId: 'b1',
                    ownerClipId: 'phrase-b',
                    pitch: 69,
                    velocity: 100,
                    selected: true,
                }),
            ])
        );
        expect(first).not.toEqual(second);

        select('phrase-a', 'b1', ['phrase-a', 'phrase-b']);
        const secondary = bindMusicalContentQuery(
            {
                type: 'musical-content',
                filters: { stableId: 'phrase-b', startBeat: 8, endBeat: 12 },
            },
            captureMusicalContentBinding()
        );
        if (secondary.status !== 'valid') {
            throw new Error('Bound secondary query was refused');
        }
        expect(querySemanticProject(secondary.input).items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ kind: 'note', noteId: 'b1', ownerClipId: 'phrase-b', selected: true }),
            ])
        );

        const parsed = parseSemanticProjectQueryInput({
            type: 'musical-content',
            filters: { stableId: 'phrase-b', startBeat: 8, endBeat: 12 },
            expectedRevision: captureMusicalContentBinding().expectedRevision,
            selectionToken: readPianoRollSelection().token,
            page: { limit: 1 },
        });
        if (parsed.status !== 'valid') {
            throw new Error('Musical query was refused');
        }
        const firstPage = querySemanticProject(parsed.input);
        expect(firstPage.nextCursor).not.toBeNull();
        select('phrase-b', 'b2');
        expect(() =>
            querySemanticProject({ ...parsed.input, page: { limit: 1, cursor: firstPage.nextCursor! } })
        ).toThrow('Stale musical selection');

        select('phrase-b', 'b1');
        const beforeChange = {
            ...parsed.input,
            selectionToken: readPianoRollSelection().token,
        };
        setNotesForClip('phrase-b', [{ id: 'b1', pitch: 72, startBeat: 0, duration: 1, velocity: 100 }]);
        expect(() => querySemanticProject(beforeChange)).toThrow('Stale musical content revision');

        const binding = captureMusicalContentBinding();
        const modelQuery = { type: 'musical-content', filters: { stableId: 'phrase-b', startBeat: 8, endBeat: 12 } };
        const bound = bindMusicalContentQuery(modelQuery, binding);
        expect(bound).toMatchObject({ status: 'valid' });
        expect(bindMusicalContentQuery({ ...modelQuery, selectionToken: 'provider-forged' }, binding)).toMatchObject({
            status: 'invalid',
        });
        select('phrase-b', 'b1');
        if (bound.status !== 'valid') {
            throw new Error('Bound query was refused');
        }
        expect(() => querySemanticProject(bound.input)).toThrow('Stale musical selection');

        setNotesForClip('phrase-a', [{ id: 'b1', pitch: 67, startBeat: 0, duration: 1, velocity: 78 }]);
        select('phrase-a', 'b1', ['phrase-a', 'phrase-b']);
        const ambiguous = bindMusicalContentQuery(modelQuery, captureMusicalContentBinding());
        if (ambiguous.status !== 'valid') {
            throw new Error('Bound query was refused');
        }
        expect(() => querySemanticProject(ambiguous.input)).toThrow('Ambiguous piano roll selection');

        midiStore.hydrate();
        setNotesForClip('phrase-b', [{ id: 'b1', pitch: 72, startBeat: 0, duration: 1, velocity: 100 }]);
        settlePendingProjectWritesAndCaptureRevision();
        select('phrase-b', 'b1');
        const beforePending = captureProjectRevision();
        const pendingCount = countPendingAutomergeStorageWrites();
        setNotesForClip('phrase-b', [
            {
                id: 'b1',
                pitch: 72,
                startBeat: 0,
                duration: 1,
                velocity: 100,
                expression: { pressure: [{ offsetBeats: 0.5, value: 33 }] },
            },
        ]);
        expect(countPendingAutomergeStorageWrites()).toBeGreaterThan(pendingCount);
        expect(captureProjectRevision()).toBe(beforePending);
        const settledBinding = captureMusicalContentBinding();
        expect(captureProjectRevision()).not.toBe(beforePending);
        expect(getCrdtDoc('root')).toMatchObject({
            midi: {
                notesByClipId: {
                    'phrase-b': [{ id: 'b1', expression: { pressure: [{ offsetBeats: 0.5, value: 33 }] } }],
                },
            },
        });
        const pendingQuery = bindMusicalContentQuery(modelQuery, settledBinding);
        if (pendingQuery.status !== 'valid') {
            throw new Error('Bound query was refused');
        }
        const settledRevision = captureProjectRevision();
        const history = structuredClone(actionHistoryStore.value);
        expect(querySemanticProject(pendingQuery.input).items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ kind: 'expression', noteId: 'b1', dimension: 'pressure', value: 33 }),
            ])
        );
        expect(captureProjectRevision()).toBe(settledRevision);
        expect(actionHistoryStore.value).toEqual(history);
        setNotesForClip('phrase-b', [
            {
                id: 'b1',
                pitch: 72,
                startBeat: 0,
                duration: 1,
                velocity: 100,
                expression: { pressure: [{ offsetBeats: 0.5, value: 44 }] },
            },
        ]);
        expect(captureProjectRevision()).toBe(settledRevision);
        expect(() => querySemanticProject(pendingQuery.input)).toThrow('Stale musical content revision');
    });

    it('indexes each clip a track holds once, leaving out the active alternative stored copy of a deleted clip', () => {
        const track = createTrack({ id: 'takes-track', name: 'Takes', kind: 'audio' });
        const clipNamed = (id: string) => ({
            id,
            trackId: track.id,
            name: id,
            type: 'audio' as const,
            startBeat: 0,
            endBeat: 4,
            muted: false,
            locked: false,
            color: '',
            gain: 1,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        });
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [
                {
                    ...track,
                    clips: [clipNamed('clip-live')],
                    activeAlternativeId: 'alt-main',
                    alternatives: [
                        {
                            id: 'alt-main',
                            name: 'Alternative 1',
                            clips: [clipNamed('clip-live'), clipNamed('clip-deleted')],
                        },
                        { id: 'alt-parked', name: 'Alternative 2', clips: [clipNamed('clip-parked')] },
                    ],
                },
            ],
        });

        const ids = querySemanticProject({ type: 'object', filters: { kind: 'clip' } }).items.map((item) => item.id);

        expect(ids.toSorted()).toEqual(['clip-live', 'clip-parked']);
    });

    it('signs note-only role changes, keeps role source in the same captured receipt, and never emits notes', () => {
        const track = createTrack({ id: 'notes-track', name: 'Track 1', kind: 'midi' });
        track.devices = [
            { id: 'kit', name: 'Kit', type: 'builtin-drum-kit', bypassed: true, parameterValues: { kit: 0 } },
        ];
        track.clips = [
            {
                id: 'notes-clip',
                trackId: track.id,
                name: 'Clip',
                type: 'midi',
                startBeat: 0,
                endBeat: 4,
                muted: true,
                locked: false,
                color: '',
                gain: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            },
        ];
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
        setMidiStoreState({
            ...structuredClone(defaultMidiStoreState),
            notesByClipId: {
                'notes-clip': [{ id: 'n', pitch: 36, startBeat: 0, duration: 1, velocity: 0, probability: 0 }],
            },
        });
        const before = querySemanticProject({ type: 'object', filters: { kind: 'track' } });
        expect(before.items[0]?.canonicalRole).toMatchObject({ role: 'kick', source: 'clip-content' });
        setNotesForClip('notes-clip', [{ id: 'n', pitch: 38, startBeat: 0, duration: 1, velocity: 0, probability: 0 }]);
        const after = querySemanticProject({ type: 'object', filters: { kind: 'track' } });
        const summary = querySemanticProject({ type: 'project-summary' });
        expect(after.items[0]?.canonicalRole).toMatchObject({ role: 'snare', source: 'clip-content' });
        expect(summary.items[0]?.tracks).toEqual([
            expect.objectContaining({ canonicalRole: after.items[0]?.canonicalRole }),
        ]);
        expect(after.revisionToken).not.toBe(before.revisionToken);
        expect(
            querySemanticProject({ type: 'diff', sinceRevision: before.revisionToken, filters: { kind: 'track' } })
                .items
        ).toEqual([expect.objectContaining({ id: track.id, change: 'updated', kind: 'track' })]);
        expect(before.items[0]?.canonicalRole?.role).toBe('kick');
        expect(JSON.stringify(after.items[0]?.canonicalRole)).not.toMatch(/notes|pitch|velocity|media/);
        const unchanged = querySemanticProject({ type: 'object', filters: { kind: 'track' } });
        expect(unchanged).toEqual(after);
    });

    it('returns schema-versioned revision receipts with bounded stale-safe pagination', async () => {
        const first = querySemanticProject({
            type: 'object',
            filters: { kind: 'track' },
            page: { limit: 1 },
        });

        expect(first).toMatchObject({
            schema: 'sourdaw.semantic-project-query',
            schemaVersion: 1,
            projectId: SEMANTIC_PROJECT_ID,
            projectSchemaVersion: CURRENT_PROJECT_VERSION,
            queryType: 'object',
            page: { limit: 1, total: 3 },
        });
        const rootRevision = first.revision.documents.find((document) => document.docId === 'root');
        expect(rootRevision).toBeDefined();
        expect(Array.isArray(rootRevision?.heads)).toBe(true);
        expect(first.items).toHaveLength(1);
        expect(first.nextCursor).toEqual(expect.any(String));
        expect(() => querySemanticProject({ type: 'object', page: { limit: 51 } })).toThrow('page limit');
        expect(() => querySemanticProject({ type: 'object', filters: { minInferredConfidence: 2 } })).toThrow(
            'confidence'
        );

        const second = querySemanticProject({
            type: 'object',
            filters: { kind: 'track' },
            page: { limit: 1, cursor: first.nextCursor! },
        });
        expect(second.items).toHaveLength(1);
        expect(second.items[0]).not.toEqual(first.items[0]);

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'track-bass', gain: 0.65, expectedGain: 0.8 },
        });
        expect(() =>
            querySemanticProject({
                type: 'object',
                filters: { kind: 'track' },
                page: { limit: 1, cursor: first.nextCursor! },
            })
        ).toThrow('stale semantic query cursor');
    });

    it('uses canonical project UUIDs for receipts, metadata index entries, and retained diffs', () => {
        const first = querySemanticProject({ type: 'object' });
        const repeated = querySemanticProject({ type: 'object' });

        expect(first.projectId).toBe(SEMANTIC_PROJECT_ID);
        expect(repeated.projectId).toBe(SEMANTIC_PROJECT_ID);
        expect(first.items).toContainEqual(
            expect.objectContaining({ id: SEMANTIC_PROJECT_ID, kind: 'project-metadata' })
        );

        const renamed = projectStore.value!;
        projectStore.set({ ...renamed, name: 'Renamed semantic project' });
        const afterRename = querySemanticProject({ type: 'object' });
        const renameDiff = querySemanticProject({ type: 'diff', sinceRevision: first.revisionToken });

        expect(afterRename.projectId).toBe(SEMANTIC_PROJECT_ID);
        expect(renameDiff.items).toEqual([
            expect.objectContaining({ id: SEMANTIC_PROJECT_ID, kind: 'project-metadata', change: 'updated' }),
        ]);

        projectStore.set({
            ...projectStore.value!,
            projectId: SECOND_PROJECT_ID,
            name: 'Second project with the same creation time',
            createdAt: renamed.createdAt,
        });
        const second = querySemanticProject({ type: 'object' });
        const crossProjectDiff = querySemanticProject({ type: 'diff', sinceRevision: afterRename.revisionToken });

        expect(second.projectId).toBe(SECOND_PROJECT_ID);
        expect(second.items).toContainEqual(
            expect.objectContaining({ id: SECOND_PROJECT_ID, kind: 'project-metadata' })
        );
        expect(crossProjectDiff.items).toEqual([]);
        expect(crossProjectDiff.warnings).toContain(
            'The requested revision is outside the retained semantic diff window.'
        );
    });

    it.each([
        { name: 'is missing', projectId: undefined, identityMigrationPending: false },
        { name: 'is malformed', projectId: 'not-a-project-uuid', identityMigrationPending: false },
        { name: 'is pending durability', projectId: SEMANTIC_PROJECT_ID, identityMigrationPending: true },
    ])('fails closed when the project identity $name', ({ projectId, identityMigrationPending }) => {
        const before = querySemanticProject({ type: 'object' });
        const canonicalState = projectStore.value!;
        projectStore.set({ ...canonicalState, projectId, identityMigrationPending });

        expect(semanticProjectIndex.read().entities).not.toContainEqual(
            expect.objectContaining({ kind: 'project-metadata' })
        );
        expect(() => querySemanticProject({ type: 'object' })).toThrow('canonical project identity');
        expect(() => querySemanticProject({ type: 'diff', sinceRevision: before.revisionToken })).toThrow(
            'canonical project identity'
        );

        projectStore.set(canonicalState);
        const restoredDiff = querySemanticProject({ type: 'diff', sinceRevision: before.revisionToken });

        expect(restoredDiff.items).toEqual([]);
        expect(restoredDiff.warnings).not.toContain(
            'The requested revision is outside the retained semantic diff window.'
        );
    });

    it('supports every query family, filters, and hierarchical production context', () => {
        const summary = querySemanticProject({ type: 'project-summary' });
        expect(summary.items).toHaveLength(1);
        expect(summary.items[0]).toMatchObject({
            name: 'Semantic Query Project',
            tempo: 120,
            meter: [4, 4],
            selection: { trackId: 'track-bass', clipIds: ['clip-drums-verse'] },
            warnings: ['Confirm the outro length'],
        });
        const summaryItem = summary.items[0]!;
        expect(summaryItem.sections).toContainEqual(expect.objectContaining({ id: 'section-chorus' }));
        expect(summaryItem.tracks).toContainEqual(
            expect.objectContaining({
                id: 'track-bass',
                roles: ['bass'],
                canonicalRole: { role: 'bass', source: 'authored', evidence: 'authored-role' },
                deviceTypes: ['builtin-compressor'],
                outputId: 'master',
                sendBusIds: ['bus-drums'],
            })
        );
        expect(summaryItem.locks).toContainEqual(expect.objectContaining({ id: 'lock-verse' }));
        expect(summaryItem.decisions).toContainEqual(
            expect.objectContaining({ id: 'decision-bass', status: 'locked' })
        );

        expect(querySemanticProject({ type: 'selection' }).items.map((item) => item.id)).toEqual([
            'track-bass',
            'clip-drums-verse',
        ]);
        const fuzzyMatches = querySemanticProject({
            type: 'object',
            filters: {
                fuzzyName: 'bas di',
                role: 'bass',
                deviceType: 'builtin-compressor',
                hasAutomation: true,
                routeToId: 'bus-drums',
                minInferredConfidence: 0.6,
            },
        }).items;
        expect(fuzzyMatches.map((item) => item.id)).toEqual(['track-bass']);
        expect(fuzzyMatches[0]?.inferredConfidence).toBeGreaterThanOrEqual(0.6);
        function objectIds(filters: Parameters<typeof querySemanticProject>[0]['filters']): string[] {
            return querySemanticProject({ type: 'object', filters }).items.map((item) => item.id);
        }
        expect(objectIds({ stableId: 'device-bass-comp' })).toEqual(['device-bass-comp']);
        expect(objectIds({ exactName: 'VERSE DRUMS', contentType: 'audio', assetType: 'managed-audio' })).toEqual([
            'clip-drums-verse',
        ]);
        expect(objectIds({ tag: 'bass', selected: true, muted: false, soloed: false })).toEqual(['track-bass']);
        expect(objectIds({ parentId: 'track-drums', sectionId: 'section-verse', locked: true })).toContain(
            'clip-drums-verse'
        );
        expect(objectIds({ stableId: 'marker-chorus', locked: true })).toEqual([]);
        expect(objectIds({ stableId: 'marker-chorus', locked: false })).toEqual(['marker-chorus']);
        expect(objectIds({ kind: 'clip', startBeat: 16, endBeat: 32 })).toEqual(['clip-bass-chorus']);
        expect(objectIds({ deviceCategory: 'effect', kind: 'device' })).toEqual(['device-bass-comp']);
        expect(objectIds({ routeFromId: 'track-drums', hasAutomation: true })).toContain('track-bass');
        expect(querySemanticProject({ type: 'routing-graph' }).items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ id: 'route-kick-bass', kind: 'sidechain-route' }),
                expect.objectContaining({ id: 'track-drums:output', targetId: 'bus-drums' }),
                expect.objectContaining({ id: 'track-bass:send:bus-drums', kind: 'send' }),
            ])
        );
        expect(querySemanticProject({ type: 'section', filters: { sectionId: 'section-chorus' } }).items).toEqual([
            expect.objectContaining({
                id: 'section-chorus',
                clipIds: ['clip-bass-chorus'],
                automationLaneIds: ['lane-bass-gain'],
                markerIds: ['marker-chorus'],
            }),
        ]);
        expect(querySemanticProject({ type: 'tempo' }).items).toEqual([
            expect.objectContaining({ id: 'tempo-base', tempo: 120, meter: [4, 4] }),
            expect.objectContaining({ id: 'tempo-chorus', tempo: 124 }),
            expect.objectContaining({ id: 'meter-chorus', meter: [6, 8] }),
        ]);
        expect(querySemanticProject({ type: 'history' }).items).toEqual([
            expect.objectContaining({ id: 'history-route', actionKind: 'setTrackOutput' }),
        ]);
    });

    it('rebuilds only changed index partitions and returns stable-ID diffs', () => {
        const before = querySemanticProject({ type: 'project-summary' });
        const initialDiagnostics = getSemanticProjectIndexDiagnostics();
        const tracks = trackStore.value!.tracks.map((track) =>
            track.id === 'track-bass' ? { ...track, gain: 0.65 } : track
        );
        setTrackStoreState({ ...trackStore.value!, tracks });

        const diff = querySemanticProject({
            type: 'diff',
            sinceRevision: before.revisionToken,
            filters: { stableId: 'track-bass', kind: 'track' },
        });
        const unrelatedDiff = querySemanticProject({
            type: 'diff',
            sinceRevision: before.revisionToken,
            filters: { stableId: 'track-drums' },
        });
        const afterDiagnostics = getSemanticProjectIndexDiagnostics();

        expect(diff.items).toEqual([expect.objectContaining({ id: 'track-bass', change: 'updated', kind: 'track' })]);
        expect(unrelatedDiff.items).toEqual([]);
        expect(afterDiagnostics.tracks).toBe(initialDiagnostics.tracks + 1);
        expect(afterDiagnostics.sections).toBe(initialDiagnostics.sections);
        expect(afterDiagnostics.routing).toBe(initialDiagnostics.routing);
        expect(afterDiagnostics.history).toBe(initialDiagnostics.history);
    });

    it('indexes project and selection changes without rebuilding unrelated partitions', () => {
        const before = querySemanticProject({ type: 'project-summary' });
        const initialDiagnostics = getSemanticProjectIndexDiagnostics();

        clipSelectionStore.set({
            selectedClipId: 'stale-clip-id',
            selectedClipIds: ['stale-clip-id'],
            marqueeSelection: null,
        });
        transportStore.set({ ...transportStore.value!, playheadPosition: 4 });
        const selectionReceipt = querySemanticProject({ type: 'project-summary' });
        const selectionDiff = querySemanticProject({ type: 'diff', sinceRevision: before.revisionToken });
        const selectionDiagnostics = getSemanticProjectIndexDiagnostics();

        expect(selectionReceipt.revisionToken).not.toBe(before.revisionToken);
        expect(selectionDiff.items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ id: 'project-selection', kind: 'selection', change: 'updated' }),
                expect.objectContaining({ id: 'clip-drums-verse', kind: 'clip', change: 'updated' }),
            ])
        );
        expect(selectionDiagnostics.selection).toBe(initialDiagnostics.selection + 1);
        expect(selectionDiagnostics.tracks).toBe(initialDiagnostics.tracks);
        expect(selectionDiagnostics.tempo).toBe(initialDiagnostics.tempo);

        clipSelectionStore.set({
            selectedClipId: 'another-stale-clip-id',
            selectedClipIds: ['another-stale-clip-id'],
            marqueeSelection: null,
        });
        const staleSelectionReceipt = querySemanticProject({ type: 'project-summary' });
        const staleSelectionDiff = querySemanticProject({
            type: 'diff',
            sinceRevision: selectionReceipt.revisionToken,
        });
        expect(staleSelectionReceipt.revisionToken).not.toBe(selectionReceipt.revisionToken);
        expect(staleSelectionDiff.items).toEqual([
            expect.objectContaining({ id: 'project-selection', kind: 'selection', change: 'updated' }),
        ]);

        const project = projectStore.value!;
        projectStore.set({
            ...project,
            name: 'Renamed Semantic Project',
            productionBrief: {
                ...project.productionBrief,
                unresolvedQuestions: [
                    ...project.productionBrief.unresolvedQuestions,
                    { id: 'question-2', statement: 'Confirm the ending', createdAt: 220 },
                ],
            },
        });
        const projectDiff = querySemanticProject({
            type: 'diff',
            sinceRevision: staleSelectionReceipt.revisionToken,
        });
        expect(projectDiff.items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ id: SEMANTIC_PROJECT_ID, kind: 'project-metadata', change: 'updated' }),
                expect.objectContaining({ id: 'production-brief', kind: 'production-brief', change: 'updated' }),
            ])
        );
    });

    it('bounds nested values and clears retained diffs across project identities', async () => {
        const current = projectStore.value!;
        projectStore.set({
            ...current,
            productionBrief: {
                ...current.productionBrief,
                unresolvedQuestions: [{ id: 'question-large', statement: 'x'.repeat(3_000), createdAt: 210 }],
            },
        });
        const before = querySemanticProject({ type: 'project-summary' });
        expect(before.warnings.every((warning) => warning.length <= 2_048)).toBe(true);

        await createCrdtProject('Different Project');
        seedProject();
        const diff = querySemanticProject({ type: 'diff', sinceRevision: before.revisionToken });
        expect(diff.items).toEqual([]);
        expect(diff.warnings).toContain('The requested revision is outside the retained semantic diff window.');
    });
});
