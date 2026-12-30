import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import * as command from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { sidechainStore, type SidechainStoreState } from '#/modules/Routing/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { DeviceInspector } from '../DeviceInspector';

type Route = SidechainStoreState['routes'][number];
type Document = { tracks: { tracks: Track[] }; sidechainRoutes?: { routes?: Route[] } };

const engine = vi.hoisted(() => ({
    wire: vi.fn<(source: string, target: string, device: string) => void>(),
    unwire: vi.fn<(source: string, device: string) => void>(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    wireSidechainRoute: engine.wire,
    unwireSidechainRoute: engine.unwire,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

function track(id: string, name: string, devices: Track['devices'] = []): Track {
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
        devices,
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
    };
}

function documentState(): Document {
    const doc = getCrdtDoc<Document>('root');
    if (!doc) {
        throw new Error('Expected root document');
    }
    return structuredClone({ tracks: doc.tracks, sidechainRoutes: doc.sidechainRoutes });
}

function Inspector() {
    const state = useStore(trackStore);
    const device = state.tracks.find((candidate) => candidate.id === 'bass')?.devices[0];
    if (!device) {
        throw new Error('Expected Gluten device');
    }
    return <DeviceInspector trackId="bass" device={device} onBack={() => undefined} />;
}

const noMetadata = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

describe('Gluten inspector key routing', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Gluten key');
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

        trackStore.set({
            tracks: [
                track('bass', 'Bass', [
                    {
                        id: 'gluten-1',
                        name: 'Gluten',
                        type: 'gluten',
                        bypassed: false,
                        parameterValues: { extSidechain: 0 },
                    },
                ]),
                track('drums', 'Drums'),
            ],
            selectedTrackId: 'bass',
            ghostClips: [],
        });
        sidechainStore.set({ routes: [] });
        settlePendingProjectWritesAndCaptureRevision();
    });

    afterEach(() => {
        cleanup();
        command.setActionHistoryMetadataPort(noMetadata);
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        clearActionHistory();
        clearHandlerRegistry();
        agentProjectRepairStateStore.set(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        sidechainStore.set({ routes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('connects and clears the post-fader key without changing Ext SC, and restores the route on undo', async () => {
        render(<Inspector />);
        const select = screen.getByLabelText('Key Input');
        const initialDevice = documentState().tracks.tracks[0]?.devices[0];

        fireEvent.change(select, { target: { value: 'drums' } });
        await waitFor(() => expect(documentState().sidechainRoutes?.routes).toHaveLength(1));
        const route = documentState().sidechainRoutes?.routes?.[0];
        expect(route).toMatchObject({
            sourceTrackId: 'drums',
            targetTrackId: 'bass',
            targetDeviceId: 'gluten-1',
            targetParameterId: 'threshold',
            gain: 1,
        });
        expect(sidechainStore.value?.routes).toEqual([route]);
        expect(engine.wire).toHaveBeenCalledWith('drums', 'bass', 'gluten-1');
        expect(documentState().tracks.tracks[0]?.devices[0]).toEqual(initialDevice);
        expect(select).toHaveValue('drums');

        fireEvent.change(select, { target: { value: '' } });
        await waitFor(() => expect(documentState().sidechainRoutes?.routes).toEqual([]));
        expect(engine.unwire).toHaveBeenCalledWith('drums', 'gluten-1');
        expect(documentState().tracks.tracks[0]?.devices[0]).toEqual(initialDevice);

        await act(() => command.undo());
        expect(documentState().sidechainRoutes?.routes).toEqual([route]);
        expect(sidechainStore.value?.routes).toEqual([route]);
        expect(select).toHaveValue('drums');
        expect(engine.wire).toHaveBeenCalledTimes(2);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });
});
