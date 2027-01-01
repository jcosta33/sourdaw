import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { TooltipProvider } from '#/components/ui/tooltip';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { type Clip, type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import * as command from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { ClipInspector } from '../ClipInspector';

vi.mock('../ClipMidiAiSection', () => ({ ClipMidiAiSection: () => null }));
vi.mock('../ClipAudioAiSection', () => ({ ClipAudioAiSection: () => null, ClipAnalyzeFoldRow: () => null }));
vi.mock('../ClipGainEnvelopeSection', () => ({ ClipGainEnvelopeSection: () => null }));

beforeEach(() => {
    fillAudioEngineToken();
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

const baseTrack: Track = {
    id: 'track-1',
    name: 'Lead',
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
};

function seedClip(options: { type: Clip['type']; startBeat: number; endBeat: number }): void {
    const clip: Clip = {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip 1',
        type: options.type,
        startBeat: options.startBeat,
        endBeat: options.endBeat,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
    };
    if (options.type === 'audio') {
        clip.audioBufferId = 'buffer-1';
    }
    const track: Track = {
        ...structuredClone(baseTrack),
        kind: options.type,
        clips: [clip],
    };
    trackStore.set({ tracks: [track], selectedTrackId: 'track-1', ghostClips: [] });
    settlePendingProjectWritesAndCaptureRevision();
}

function Inspector() {
    const clip = useStore(trackStore).tracks[0]?.clips[0];
    if (!clip) {
        throw new Error('Expected the seeded clip');
    }
    return (
        <TooltipProvider>
            <ClipInspector clip={clip} trackId="track-1" trackName="Lead" trackColor="#00ff88" onBack={vi.fn()} />
        </TooltipProvider>
    );
}

function liveClip(): Clip | undefined {
    return trackStore.value?.tracks[0]?.clips[0];
}

describe('ClipInspector clip trim sliders through the real Radix slider and command history', () => {
    beforeEach(async () => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Inspector clip trim');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
        registerHandlerMap(getArrangementHandlers());
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        command.setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        agentProjectRepairStateStore.set(null);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        seedClip({ type: 'audio', startBeat: 0, endBeat: 480 });
    });

    afterEach(() => {
        cleanup();
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('trims a 480-beat audio clip end by one step on ArrowLeft and records one undoable step', async () => {
        render(<Inspector />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });
        act(() => {
            slider.focus();
        });
        fireEvent.keyDown(slider, { key: 'ArrowLeft' });

        await waitFor(() => expect(undoStore.value?.past).toHaveLength(1));
        expect(liveClip()?.endBeat).toBe(479.75);

        await act(() => command.undo());
        expect(liveClip()?.endBeat).toBe(480);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('trims a 480-beat MIDI clip end by one step on ArrowLeft and records one undoable step', async () => {
        seedClip({ type: 'midi', startBeat: 0, endBeat: 480 });
        render(<Inspector />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });
        act(() => {
            slider.focus();
        });
        fireEvent.keyDown(slider, { key: 'ArrowLeft' });

        await waitFor(() => expect(undoStore.value?.past).toHaveLength(1));
        expect(liveClip()?.endBeat).toBe(479.75);
    });

    it('does not grow or dispatch on ArrowLeft for a 0.5-beat audio clip at its lower end bound', () => {
        const dispatch = vi.spyOn(command, 'executeUserAppAction');
        seedClip({ type: 'audio', startBeat: 0, endBeat: 0.5 });
        render(<Inspector />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });
        act(() => {
            slider.focus();
        });
        fireEvent.keyDown(slider, { key: 'ArrowLeft' });

        expect(dispatch).not.toHaveBeenCalled();
        expect(liveClip()?.endBeat).toBe(0.5);
        expect(undoStore.value?.past).toEqual([]);
    });

    it('does not extend or dispatch on ArrowRight for a 0.5-beat MIDI clip at its upper start bound', () => {
        const dispatch = vi.spyOn(command, 'executeUserAppAction');
        seedClip({ type: 'midi', startBeat: 4, endBeat: 4.5 });
        render(<Inspector />);
        const slider = screen.getByRole('slider', { name: 'Trim clip start' });
        act(() => {
            slider.focus();
        });
        fireEvent.keyDown(slider, { key: 'ArrowRight' });

        expect(dispatch).not.toHaveBeenCalled();
        expect(liveClip()?.startBeat).toBe(4);
        expect(undoStore.value?.past).toEqual([]);
    });
});
