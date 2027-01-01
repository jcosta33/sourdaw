import { clone } from '@automerge/automerge';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { TooltipProvider } from '#/components/ui/tooltip';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import {
    getArrangementHandlers,
    setArrangementEventBus,
    setVcaRuntimeProjectionDependencies,
} from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import * as command from '#/modules/Command/useCases';
import { actionHistoryStore, agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    mutateCrdtDoc,
    projectCrdtToStores,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { playheadPositionRef } from '#/modules/Transport/stores';
import { reconcileVcaRuntimeGain } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { TrackVcaSection } from '../TrackVcaSection';

beforeEach(() => {
    fillAudioEngineToken();
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

// Command, handlers, CRDT, automation evaluation and committed reconciliation stay real.
// Only the engine boundary is controlled: Vitest has no live audio graph.
const engine = vi.hoisted(() => ({
    setTrackGain: vi.fn<(trackId: string, gain: number) => void>(),
    setTrackVcaMultiplier: vi.fn<(trackId: string, multiplier: number) => void>(),
    scheduleTrackGain: vi.fn<(trackId: string, gain: number, time: number) => void>(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: engine.setTrackGain,
    setTrackMute: vi.fn(),
    setTrackVcaMultiplier: engine.setTrackVcaMultiplier,
    scheduleTrackGain: engine.scheduleTrackGain,
    getCurrentTime: () => 10,
    getCompensationDelay: () => 0.25,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type RawDocument = { tracks: { tracks: Track[] } };
type Gesture = 'create' | 'assign' | 'none';
const noMetadata = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function testTrack(id: string, name: string, overrides: Partial<Track> = {}): Track {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#00ff88',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

function rawState() {
    const doc = getCrdtDoc<RawDocument>('root');
    if (!doc) {
        throw new Error('Expected real root document');
    }
    return structuredClone({ tracks: doc.tracks.tracks });
}

function projectedState() {
    return structuredClone({ tracks: trackStore.value?.tracks });
}

function Inspector() {
    const state = useStore(trackStore);
    const track = state?.tracks.find((candidate) => candidate.id === 'subject');
    if (!track || track.kind !== 'audio') {
        throw new Error('Expected audio Inspector target');
    }
    return (
        <TooltipProvider>
            <TrackVcaSection track={{ ...track, kind: track.kind }} />
        </TooltipProvider>
    );
}

function gesture(kind: Gesture): void {
    if (kind === 'create') {
        fireEvent.click(screen.getByRole('button', { name: 'Create VCA track' }));
        return;
    }
    fireEvent.change(screen.getByRole('combobox', { name: 'VCA track' }), {
        target: { value: kind === 'assign' ? 'destination' : '' },
    });
}

function lane(trackId: string) {
    return {
        id: `gain-${trackId}`,
        trackId,
        parameterId: 'gain',
        parameterName: 'Gain',
        minValue: 0,
        maxValue: 1,
        enabled: true,
        visible: true,
        collapsed: false,
        objects: [],
        points: [
            { beat: 0, value: 0.2, curve: 'linear' as const, tension: 0 },
            { beat: 4, value: 1, curve: 'linear' as const, tension: 0 },
        ],
    };
}

function seedSubjectAutomation(automated: boolean): void {
    const lanes = [lane('automated-peer')];
    if (automated) {
        lanes.push(lane('subject'));
    }
    automationStore.set({ lanes });
    settlePendingProjectWritesAndCaptureRevision();
}

function subjectWrites(): number[] {
    return engine.setTrackVcaMultiplier.mock.calls.filter(([id]) => id === 'subject').map(([, mult]) => mult);
}

function expectRuntime(multiplier: number): void {
    expect(subjectWrites()).toHaveLength(1);
    expect(subjectWrites()[0]).toBeCloseTo(multiplier);
    expect(engine.setTrackGain.mock.calls.filter(([id]) => id === 'subject')).toEqual([]);
    expect(engine.scheduleTrackGain.mock.calls.filter(([id]) => id === 'subject')).toEqual([]);
    expect(engine.setTrackVcaMultiplier.mock.calls.some(([id]) => id === 'unrelated')).toBe(false);
}

function clearRuntime(): void {
    engine.setTrackGain.mockClear();
    engine.setTrackVcaMultiplier.mockClear();
    engine.scheduleTrackGain.mockClear();
}

async function holdRootSnapshot(replaceRoot: boolean) {
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    const transaction = transactSnapshot(async (snapshotTransaction) => {
        mutateCrdtDoc({ id: 'root', changeFn: () => {}, snapshotTransaction });
        markStarted();
        await held;
        if (replaceRoot) {
            const root = getCrdtDoc('root');
            if (!root) {
                throw new Error('Expected root before replacement');
            }
            replaceCrdtDoc({ id: 'root', doc: clone(root), snapshotTransaction });
            projectCrdtToStores();
        }
    });
    await started;
    const root = getCrdtDoc('root');
    if (!root) {
        throw new Error('Expected reserved root');
    }
    expect(() => replaceCrdtDoc({ id: 'root', doc: clone(root) })).toThrow('overlaps the active snapshot transaction');
    return { release, transaction };
}

describe('Inspector canonical VCA gestures through production Command and committed gain', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Inspector VCA');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
        registerHandlerMap(getArrangementHandlers());
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        clearActionHistory();
        command.setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        agentProjectRepairStateStore.set(null);
        command.productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        const tracks: Track[] = [
            testTrack('subject', 'Subject', { gain: 0.8, muted: true, vcaGroupId: 'old' }),
            testTrack('static-peer', 'Static peer', { gain: 0.4, vcaGroupId: 'destination' }),
            testTrack('automated-peer', 'Automated peer', { gain: 0.4, vcaGroupId: 'destination' }),
            testTrack('unrelated', 'Unrelated', { gain: 0.4, vcaGroupId: 'untouched' }),
            testTrack('old', 'Old', { kind: 'vca', gain: 0.5, outputId: '' }),
            testTrack('destination', 'Destination', { kind: 'vca', gain: 0.25, outputId: '' }),
            testTrack('untouched', 'Untouched', { kind: 'vca', gain: 0.75, outputId: '' }),
        ];
        trackStore.set({ tracks, selectedTrackId: 'subject', ghostClips: [] });
        seedSubjectAutomation(false);
        playheadPositionRef.current = 2;
        setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain });
        engine.setTrackGain.mockImplementation(() => expect(rawState()).toEqual(projectedState()));
        engine.scheduleTrackGain.mockImplementation(() => expect(rawState()).toEqual(projectedState()));
    });

    afterEach(() => {
        cleanup();
        command.setActionHistoryMetadataPort(noMetadata);
        command.productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        clearActionHistory();
        clearHandlerRegistry();
        agentProjectRepairStateStore.set(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it.each([
        { kind: 'create', automated: false },
        { kind: 'assign', automated: false },
        { kind: 'none', automated: false },
        { kind: 'create', automated: true },
        { kind: 'assign', automated: true },
        { kind: 'none', automated: true },
    ] satisfies Array<{ kind: Gesture; automated: boolean }>)(
        '$kind commits canonical VCA state and gain, automated=$automated, then restores with Undo/Redo',
        async ({ kind, automated }) => {
            seedSubjectAutomation(automated);
            const before = rawState();
            expect(before).toEqual(projectedState());
            render(<Inspector />);
            gesture(kind);
            const expectedHistoryEntries = kind === 'create' ? 2 : 1;
            await waitFor(() =>
                expect({ history: undoStore.value?.past.length, gains: subjectWrites().length }).toEqual({
                    history: expectedHistoryEntries,
                    gains: 1,
                })
            );
            expect(actionHistoryStore.value?.entries).toHaveLength(expectedHistoryEntries);
            const after = rawState();
            expect(after).toEqual(projectedState());
            let vcaTrackId: string | null | undefined = null;
            if (kind === 'create') {
                const createdVca = after.tracks.find(
                    (candidate) => candidate.kind === 'vca' && candidate.name === 'VCA 4'
                );
                expect(createdVca).toBeDefined();
                vcaTrackId = createdVca?.id;
            } else if (kind === 'assign') {
                vcaTrackId = 'destination';
            }
            expect(vcaTrackId).not.toBeUndefined();
            expect(after.tracks.find((candidate) => candidate.id === 'subject')?.vcaGroupId).toBe(vcaTrackId);
            expect(screen.getByRole('combobox', { name: 'VCA track' })).toHaveValue(vcaTrackId ?? '');
            expectRuntime(kind === 'assign' ? 0.25 : 1);
            clearRuntime();

            await act(() => command.undo());
            expect(rawState()).toEqual(before);
            expect(projectedState()).toEqual(before);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(expectedHistoryEntries);
            expect(screen.getByRole('combobox', { name: 'VCA track' })).toHaveValue('old');
            expectRuntime(0.5);
            clearRuntime();

            await act(() => command.redo());
            expect(rawState()).toEqual(after);
            expect(projectedState()).toEqual(after);
            expect(undoStore.value?.past).toHaveLength(expectedHistoryEntries);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(screen.getByRole('combobox', { name: 'VCA track' })).toHaveValue(vcaTrackId ?? '');
            expectRuntime(kind === 'assign' ? 0.25 : 1);
        }
    );

    it.each(['create', 'assign', 'none'] as const)(
        'refuses queued %s on a same-ID successor project without state, history or engine writes',
        async (kind) => {
            render(<Inspector />);
            const identity = captureProjectIdentity();
            const { release, transaction } = await holdRootSnapshot(true);
            const dispatch = vi.spyOn(
                command,
                kind === 'create' ? 'executeUserAppActionBatch' : 'executeUserAppAction'
            );
            gesture(kind);
            expect(dispatch).toHaveBeenCalledOnce();
            await act(async () => {
                release();
                await transaction;
                await dispatch.mock.results[0]?.value;
            });
            expect(captureProjectIdentity()).not.toBe(identity);
            expect(projectedState()).toEqual(rawState());
            expect(rawState().tracks.find((track) => track.id === 'subject')?.vcaGroupId).toBe('old');
            expect(rawState().tracks.filter((track) => track.kind === 'vca')).toHaveLength(3);
            expect(undoStore.value?.past).toEqual([]);
            expect(actionHistoryStore.value?.entries).toEqual([]);
            expect(engine.setTrackGain).not.toHaveBeenCalled();
            expect(engine.scheduleTrackGain).not.toHaveBeenCalled();
        }
    );

    it.each(['create', 'assign', 'none'] as const)(
        'executes queued %s after an ordinary same-project snapshot',
        async (kind) => {
            render(<Inspector />);
            const identity = captureProjectIdentity();
            const { release, transaction } = await holdRootSnapshot(false);
            const dispatch = vi.spyOn(
                command,
                kind === 'create' ? 'executeUserAppActionBatch' : 'executeUserAppAction'
            );
            gesture(kind);
            expect(dispatch).toHaveBeenCalledOnce();
            await act(async () => {
                release();
                await transaction;
                await dispatch.mock.results[0]?.value;
            });
            const expectedHistoryEntries = kind === 'create' ? 2 : 1;
            expect(captureProjectIdentity()).toBe(identity);
            expect(projectedState()).toEqual(rawState());
            expect(undoStore.value?.past).toHaveLength(expectedHistoryEntries);
            expect(actionHistoryStore.value?.entries).toHaveLength(expectedHistoryEntries);
            expect(subjectWrites()).toHaveLength(1);
        }
    );

    it.each(['create', 'assign', 'none'] as const)(
        'refuses %s while the real project gate is locked without state, history or engine writes',
        async (kind) => {
            render(<Inspector />);
            const before = structuredClone(getCrdtDoc('root'));
            command.productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => false }));
            gesture(kind);
            await waitFor(() => expect(notifyUser).toHaveBeenCalledOnce());
            expect(notifyUser).toHaveBeenCalledWith(expect.any(String), 'warning');
            expect(getCrdtDoc('root')).toEqual(before);
            expect(projectedState()).toEqual(rawState());
            expect(undoStore.value?.past).toEqual([]);
            expect(actionHistoryStore.value?.entries).toEqual([]);
            expect(engine.setTrackGain).not.toHaveBeenCalled();
            expect(engine.scheduleTrackGain).not.toHaveBeenCalled();
        }
    );

    it.each(['assigned', 'unassigned'] as const)(
        'keeps an already %s subject unchanged on a no-op selection',
        async (membership) => {
            if (membership === 'unassigned') {
                const tracks = trackStore.value;
                if (!tracks) {
                    throw new Error('Expected seeded stores');
                }
                trackStore.set({
                    ...tracks,
                    tracks: tracks.tracks.map((track) =>
                        track.id === 'subject' ? { ...track, vcaGroupId: null } : track
                    ),
                });
                settlePendingProjectWritesAndCaptureRevision();
            }
            render(<Inspector />);
            const before = structuredClone(getCrdtDoc('root'));
            const dispatch = vi.spyOn(command, 'executeUserAppAction');
            await act(async () => {
                fireEvent.change(screen.getByRole('combobox', { name: 'VCA track' }), {
                    target: { value: membership === 'assigned' ? 'old' : '' },
                });
                expect(dispatch).toHaveBeenCalledOnce();
                await dispatch.mock.results[0]?.value;
            });
            expect(getCrdtDoc('root')).toEqual(before);
            expect(projectedState()).toEqual(rawState());
            expect(undoStore.value?.past).toEqual([]);
            expect(actionHistoryStore.value?.entries).toEqual([]);
            expect(engine.setTrackGain).not.toHaveBeenCalled();
            expect(engine.scheduleTrackGain).not.toHaveBeenCalled();
            expect(notifyUser).not.toHaveBeenCalled();
        }
    );
});
