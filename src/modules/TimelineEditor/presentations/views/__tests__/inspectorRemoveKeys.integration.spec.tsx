import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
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
const CLIP_ID = 'keys-clip';

const clip: Track['clips'][number] = {
    id: CLIP_ID,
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

const eq = { id: 'device-eq', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} };
const distortion = {
    id: 'device-distortion',
    name: 'Distortion',
    type: 'builtin-distortion',
    bypassed: false,
    parameterValues: {},
};
const send = { busId: 'verb', level: 0.5, preFader: false };

const togglePlayback = vi.fn();

const Host = (): null => {
    useGlobalKeyboardShortcuts();
    return null;
};

const inspectedTrack = (): Track | undefined => trackStore.value?.tracks.find((track) => track.id === TRACK_ID);
const deviceIds = (): string[] | undefined => inspectedTrack()?.devices.map((device) => device.id);
const clipIds = (): string[] | undefined => inspectedTrack()?.clips.map((candidate) => candidate.id);
/** The app's own Delete clears this as soon as it takes the key. */
const selectedClips = (): string[] | undefined => clipSelectionStore.value?.selectedClipIds;

const button = (name: string): HTMLElement => screen.getByRole('button', { name });
const sendLevel = (): HTMLElement => screen.getByRole('slider', { name: 'Send to Verb' });
const deviceRow = (): HTMLElement => screen.getByRole('group', { name: 'EQ device' });

function keysTrack(sends: Track['sends']): Track {
    return {
        ...createTrack({ id: TRACK_ID, name: 'Keys', kind: 'audio' }),
        clips: [clip],
        devices: [eq, distortion],
        sends,
    };
}

function showTracks(tracks: Track[]): void {
    setTrackStoreState({ ...defaultTrackState, selectedTrackId: TRACK_ID, tracks });
}

/** Returns `false` when something claimed the key. */
function press(target: HTMLElement, init: KeyboardEventInit): boolean {
    act(() => target.focus());
    return fireEvent.keyDown(target, init);
}

const deviceRowTargets = [
    { what: 'the device row', find: deviceRow },
    { what: 'its lamp', find: () => button('Bypass EQ') },
    { what: 'its name', find: () => button('Open EQ') },
    { what: 'its remove key', find: () => button('Remove EQ') },
];

const nothingToRemoveTargets = [
    { what: 'the send level', find: sendLevel },
    { what: 'the pre/post key', find: () => button('Toggle send to Verb pre-fader') },
    { what: 'the add send key', find: () => button('Add send') },
    { what: 'the add device key', find: () => button('Add device') },
];

describe('the Inspector rows under the app Delete shortcut', () => {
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
        resetCrdtProjectAuthority('Inspector remove keys');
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
        showTracks([
            keysTrack([send]),
            createTrack({ id: 'verb', name: 'Verb', kind: 'bus' }),
            createTrack({ id: 'master', name: 'Master', kind: 'master' }),
        ]);
        flushAutomergeStorageWrites();
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipIds: [CLIP_ID] });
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
        it.each(deviceRowTargets)('removes the device and leaves the clips from $what', async ({ find }) => {
            press(find(), { key });

            expect(selectedClips()).toEqual([CLIP_ID]);
            await waitFor(() => expect(deviceIds()).toEqual([distortion.id]));
            expect(clipIds()).toEqual([CLIP_ID]);
        });

        it.each(nothingToRemoveTargets)('does nothing on $what', ({ find }) => {
            const unclaimed = press(find(), { key });

            expect(unclaimed).toBe(false);
            expect(selectedClips()).toEqual([CLIP_ID]);
            expect(inspectedTrack()?.sends).toEqual([send]);
            expect(deviceIds()).toEqual([eq.id, distortion.id]);
        });

        it('does nothing on Create Bus, shown where there is no bus to send to', () => {
            act(() => showTracks([keysTrack([])]));

            const unclaimed = press(button('Create Bus'), { key });

            expect(unclaimed).toBe(false);
            expect(selectedClips()).toEqual([CLIP_ID]);
        });

        it('keeps the clips on a second press once the last device is removed', async () => {
            press(button('Open EQ'), { key });
            await waitFor(() => expect(undoStore.value?.past).toHaveLength(1));
            press(button('Open Distortion'), { key });
            await waitFor(() => expect(button('Add device')).toHaveFocus());

            const unclaimed = fireEvent.keyDown(button('Add device'), { key });

            expect(unclaimed).toBe(false);
            expect(selectedClips()).toEqual([CLIP_ID]);
            expect(clipIds()).toEqual([CLIP_ID]);
            expect(deviceIds()).toEqual([]);
        });

        it('still deletes the selected clips away from the rows', async () => {
            fireEvent.keyDown(document.body, { key });

            await waitFor(() => expect(clipIds()).toEqual([]));
            expect(deviceIds()).toEqual([eq.id, distortion.id]);
        });
    });

    it('hands focus to the next device, which a held key leaves in place', async () => {
        press(button('Open EQ'), { key: 'Delete' });
        await waitFor(() => expect(button('Open Distortion')).toHaveFocus());
        await waitFor(() => expect(undoStore.value?.past).toHaveLength(1));

        fireEvent.keyDown(button('Open Distortion'), { key: 'Delete', repeat: true });
        // Undo takes back the last removal, so EQ returns only if the repeat removed nothing.
        fireEvent.keyDown(button('Open Distortion'), { key: 'z', metaKey: true });

        await waitFor(() => expect(deviceIds()).toEqual([eq.id, distortion.id]));
        expect(selectedClips()).toEqual([CLIP_ID]);
    });

    it('leaves a modified Backspace on a row to the app, which deletes the time range', async () => {
        act(() => {
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: [TRACK_ID] },
            });
        });

        press(button('Open EQ'), { key: 'Backspace', metaKey: true });

        await waitFor(() => expect(clipIds()).toEqual([]));
        expect(deviceIds()).toEqual([eq.id, distortion.id]);
    });

    it('leaves Delete and Backspace to the field where a send level is typed', () => {
        fireEvent.doubleClick(sendLevel());
        const field = within(screen.getByRole('group', { name: 'Verb' })).getByRole('textbox');

        expect(fireEvent.keyDown(field, { key: 'Delete' })).toBe(true);
        expect(fireEvent.keyDown(field, { key: 'Backspace' })).toBe(true);
        expect(selectedClips()).toEqual([CLIP_ID]);
    });

    it.each([
        { what: 'a send level', find: sendLevel },
        { what: 'a device row', find: deviceRow },
    ])('still plays on Space from $what', async ({ find }) => {
        press(find(), { key: ' ', code: 'Space' });

        await waitFor(() => expect(togglePlayback).toHaveBeenCalledOnce());
    });
});
