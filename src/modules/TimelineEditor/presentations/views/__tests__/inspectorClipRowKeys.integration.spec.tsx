import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultTrackState,
    trackStore,
    type Track,
} from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    setTimeOperationDependencies,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    setCommandEventBus,
} from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import {
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';

import { InspectorPanel } from '../InspectorPanel';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const TRACK_ID = 'keys';

type Clip = Track['clips'][number];

const take: Clip = {
    id: 'clip-take',
    trackId: TRACK_ID,
    name: 'Take 1',
    startBeat: 0,
    endBeat: 4,
    type: 'audio',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#ff0000',
    locked: false,
    muted: false,
};
const riff: Clip = { ...take, id: 'clip-riff', name: 'Riff', type: 'midi', startBeat: 4, endBeat: 8 };
const idea: Clip = { ...riff, id: 'clip-idea', name: 'Idea', startBeat: 8, endBeat: 12, isGhost: true };
const ALL_CLIP_IDS = [take.id, riff.id, idea.id];

const togglePlayback = vi.fn();

const Host = (): null => {
    useGlobalKeyboardShortcuts();
    return null;
};

const clipIds = (): string[] | undefined =>
    trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.clips.map((clip) => clip.id);
/** The app's own Delete clears this as soon as it takes the key. */
const selectedClips = (): string[] | undefined => clipSelectionStore.value?.selectedClipIds;

const button = (name: string): HTMLElement => screen.getByRole('button', { name });
const grooveGrip = (): HTMLElement => button('Select or drag Riff as groove source');
/** Stands for the card: the card takes no focus itself, so the key starts on its text. */
const cardText = (): HTMLElement => screen.getByText('Take 1');

/** Returns `false` when something claimed the key. */
function press(target: HTMLElement, init: KeyboardEventInit): boolean {
    act(() => target.focus());
    return fireEvent.keyDown(target, init);
}

const clipRowTargets = [
    { what: 'a clip card', find: cardText },
    { what: 'its groove grip', find: grooveGrip },
    { what: 'the ghost Accept key', find: () => button('Accept') },
    { what: 'the ghost Dismiss key', find: () => button('Dismiss') },
];

describe('the Inspector clip rows under the app Delete shortcut', () => {
    beforeEach(() => {
        togglePlayback.mockClear();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setCommandEventBus({ emit: () => Promise.resolve() });
        fillAudioEngineToken();
        Object.assign(readAudioEngine().context, createMockAudioContext());
        initEngineDeviceCollaborators();
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Inspector clip row keys');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap({
            togglePlayback: {
                executionKind: 'runtime',
                undoable: false,
                execute: togglePlayback,
                describe: () => ({ label: 'togglePlayback' }),
            },
        });
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        projectLoadFailureStore.set(null);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [
                { ...createTrack({ id: TRACK_ID, name: 'Keys', kind: 'audio' }), clips: [take, riff, idea] },
                createTrack({ id: 'master', name: 'Master', kind: 'master' }),
            ],
        });
        flushAutomergeStorageWrites();
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipIds: [take.id] });
        render(
            <TooltipProvider>
                <Host />
                <InspectorPanel />
            </TooltipProvider>
        );
    });

    afterEach(() => {
        cleanup();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        clipSelectionStore.set(defaultClipSelectionState);
        setTrackStoreState(structuredClone(defaultTrackState));
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    describe.each(['Delete', 'Backspace'])('%s', (key) => {
        it.each(clipRowTargets)('does nothing on $what', ({ find }) => {
            const unclaimed = press(find(), { key });

            expect(unclaimed).toBe(false);
            expect(selectedClips()).toEqual([take.id]);
            expect(clipIds()).toEqual(ALL_CLIP_IDS);
        });

        it('still deletes the selected clip away from the rows', async () => {
            fireEvent.keyDown(document.body, { key });

            await waitFor(() => expect(clipIds()).toEqual([riff.id, idea.id]));
        });
    });

    it('leaves a modified Backspace on a row to the app, which deletes the time range', async () => {
        act(() => {
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: [TRACK_ID] },
            });
        });

        press(grooveGrip(), { key: 'Backspace', metaKey: true });

        await waitFor(() => expect(clipIds()).toEqual([riff.id, idea.id]));
    });

    it('still plays on Space from a clip card', async () => {
        press(cardText(), { key: ' ', code: 'Space' });

        await waitFor(() => expect(togglePlayback).toHaveBeenCalledOnce());
    });
});
