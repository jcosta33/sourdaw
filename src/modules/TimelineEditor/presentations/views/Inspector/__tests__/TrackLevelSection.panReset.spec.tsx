import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { type Track as ArrangementTrack, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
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

import { TrackLevelSection } from '../TrackLevelSection';

beforeEach(() => {
    fillAudioEngineToken();
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
}));

vi.mock('#/modules/ControlSurface/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/ControlSurface/presentations/views')>()),
    MidiLearnButton: () => <button type="button">Learn</button>,
}));

type RawDocument = { tracks: { tracks: ArrangementTrack[] } };

const TRACK_ID = 'inspector-pan-track';
const noMetadata = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function seedTrack(pan: number): ArrangementTrack {
    return {
        id: TRACK_ID,
        name: 'Lead Vocal',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan,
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
    };
}

function rawPan(): number | undefined {
    const doc = getCrdtDoc<RawDocument>('root');
    return doc?.tracks.tracks.find((candidate) => candidate.id === TRACK_ID)?.pan;
}

function projectedPan(): number | undefined {
    return trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.pan;
}

function undoLabels(): string[] {
    return (undoStore.value?.past ?? []).map((entry) => entry.label);
}

function InspectorLevel() {
    const state = useStore(trackStore);
    const track = state.tracks.find((candidate) => candidate.id === TRACK_ID);
    if (!track) {
        throw new Error('Expected inspector target track');
    }
    return <TrackLevelSection track={track} />;
}

describe('TrackLevelSection — inspector pan reset', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Inspector pan reset');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        clearActionHistory();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
    });

    afterEach(() => {
        cleanup();
        setActionHistoryMetadataPort(noMetadata);
        clearUndoHistory();
        resetActionReplayAuthority();
        clearActionHistory();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('resets pan from -20 to center (0) on Ctrl-click in one undo entry and restores on undo/redo', async () => {
        trackStore.set({ tracks: [seedTrack(-20)], selectedTrackId: TRACK_ID, ghostClips: [] });
        settlePendingProjectWritesAndCaptureRevision();

        render(<InspectorLevel />);
        const control = screen.getByRole('spinbutton', { name: 'Lead Vocal pan' });
        const panCard = screen.getByTestId('inspector-track-pan');
        expect(within(panCard).getByText('L20')).toBeInTheDocument();

        fireEvent.click(control, { ctrlKey: true });

        await waitFor(() => {
            expect(rawPan()).toBe(0);
            expect(projectedPan()).toBe(0);
            expect(undoLabels()).toEqual(['Set track pan']);
        });
        expect(within(panCard).getByText('C')).toBeInTheDocument();

        await act(() => undo());
        expect(rawPan()).toBe(-20);
        expect(projectedPan()).toBe(-20);
        expect(undoLabels()).toEqual([]);
        expect(within(panCard).getByText('L20')).toBeInTheDocument();

        await act(() => redo());
        expect(rawPan()).toBe(0);
        expect(projectedPan()).toBe(0);
        expect(undoLabels()).toEqual(['Set track pan']);
        expect(within(panCard).getByText('C')).toBeInTheDocument();
    });

    it('is a no-op when resetting a pan already at center (0)', async () => {
        trackStore.set({ tracks: [seedTrack(0)], selectedTrackId: TRACK_ID, ghostClips: [] });
        settlePendingProjectWritesAndCaptureRevision();

        render(<InspectorLevel />);
        const control = screen.getByRole('spinbutton', { name: 'Lead Vocal pan' });

        fireEvent.click(control, { ctrlKey: true });
        fireEvent.keyDown(control, { key: 'Delete' });
        await act(async () => {});

        expect(rawPan()).toBe(0);
        expect(projectedPan()).toBe(0);
        expect(undoLabels()).toEqual([]);
    });

    it('opens typed entry on double-click without moving the pan', async () => {
        trackStore.set({ tracks: [seedTrack(-20)], selectedTrackId: TRACK_ID, ghostClips: [] });
        settlePendingProjectWritesAndCaptureRevision();

        render(<InspectorLevel />);

        fireEvent.doubleClick(screen.getByRole('spinbutton', { name: 'Lead Vocal pan' }));
        await act(async () => {});

        expect(screen.getByRole('textbox', { name: 'Lead Vocal pan' })).toHaveValue('L20');
        expect(rawPan()).toBe(-20);
        expect(undoLabels()).toEqual([]);
    });

    it('resets pan from 20 to center (0) on the Delete key in one undo entry', async () => {
        trackStore.set({ tracks: [seedTrack(20)], selectedTrackId: TRACK_ID, ghostClips: [] });
        settlePendingProjectWritesAndCaptureRevision();

        render(<InspectorLevel />);
        const control = screen.getByRole('spinbutton', { name: 'Lead Vocal pan' });
        const panCard = screen.getByTestId('inspector-track-pan');
        expect(within(panCard).getByText('R20')).toBeInTheDocument();

        fireEvent.keyDown(control, { key: 'Delete' });

        await waitFor(() => {
            expect(rawPan()).toBe(0);
            expect(projectedPan()).toBe(0);
            expect(undoLabels()).toEqual(['Set track pan']);
        });
        expect(within(panCard).getByText('C')).toBeInTheDocument();
    });
});
