/**
 * The arrangement behind the Bacteria panel deletes its selection on Delete and
 * Backspace, so a focused drive-curve handle has to take both, whether or not
 * there is a curve to reset.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    persistBridgedDeviceParameter,
    setTimeOperationDependencies,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { BacteriaPanel } from '#/modules/Bacteria/presentations/views';
import { bacteriaStore } from '#/modules/Bacteria/stores';
import { bacteriaParameterPersistencePort, getBacteriaHandlers } from '#/modules/Bacteria/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    setCommandEventBus,
} from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import {
    createCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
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

import { registerProjectSlotProjections } from '../registerProjectSlotProjections';

import { fillAudioEngineToken } from './fillAudioEngineToken';
import { fillCommandRegisteredPorts } from './fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from './fillCrdtDocumentRegisteredPorts';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const TRACK_ID = 'guitar';
const DEVICE_ID = 'bacteria-1';

function clip(id: string, startBeat: number): Track['clips'][number] {
    return {
        id,
        trackId: TRACK_ID,
        name: id,
        startBeat,
        endBeat: startBeat + 4,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
    };
}

/** The clip the key must not reach, and a later one the same key then deletes from outside the panel. */
const KEPT = clip('kept', 0);
const LATER = clip('later', 8);

const DRAWN_VALUES = {
    band0_driveCurveDrawn: 1,
    band0_driveCurveX1: -0.5,
    band0_driveCurveY1: 0.8,
    band0_driveCurveX2: 0.25,
    band0_driveCurveY2: 0.9,
};

const Host = (): null => {
    useGlobalKeyboardShortcuts();
    return null;
};

const clipIds = (): string[] | undefined =>
    trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.clips.map((candidate) => candidate.id);

function selectClipItself({ id }: Track['clips'][number]): void {
    clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipIds: [id] });
}

function selectClipRange({ startBeat, endBeat }: Track['clips'][number]): void {
    clipSelectionStore.set({
        ...defaultClipSelectionState,
        marqueeSelection: { startBeat, endBeat, trackIds: [TRACK_ID] },
    });
}

/** A focused handle of the drive curve, on a band with these saved values. */
function focusHandle(parameterValues: Record<string, number>): HTMLElement {
    const device = { id: DEVICE_ID, name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues };
    setTrackStoreState({
        ...defaultTrackState,
        selectedTrackId: TRACK_ID,
        tracks: [
            {
                ...createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio' }),
                clips: [KEPT, LATER],
                devices: [device],
            },
            createTrack({ id: 'master', name: 'Master', kind: 'master' }),
        ],
    });
    flushAutomergeStorageWrites();
    render(
        <TooltipProvider>
            <Host />
            <BacteriaPanel deviceId={DEVICE_ID} />
        </TooltipProvider>
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Shapes' }));
    const curve = screen.getByRole('group', { name: 'Drive curve' });
    const handle = within(curve).getByRole('slider', { name: 'First handle' });
    act(() => handle.focus());
    return handle;
}

describe('a focused drive-curve handle under the app Delete shortcuts', () => {
    let stopProjectionBridge = (): void => {};

    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        bacteriaParameterPersistencePort.configure(persistBridgedDeviceParameter);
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
        resetCrdtProjectAuthority('Bacteria curve delete key');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getBacteriaHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        projectLoadFailureStore.set(null);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        bacteriaStore.set({});
    });

    afterEach(() => {
        cleanup();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        stopProjectionBridge();
        clipSelectionStore.set({ ...defaultClipSelectionState });
        bacteriaStore.set({});
        setTrackStoreState({ ...defaultTrackState });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    const curves = [
        { curve: 'a drawn curve', parameterValues: DRAWN_VALUES },
        { curve: 'no drawn curve', parameterValues: {} },
    ];
    const keys = [
        { pressed: 'Delete', init: { key: 'Delete' }, select: selectClipItself },
        { pressed: 'Backspace', init: { key: 'Backspace' }, select: selectClipItself },
        { pressed: 'Cmd+Backspace', init: { key: 'Backspace', metaKey: true }, select: selectClipRange },
        { pressed: 'Ctrl+Backspace', init: { key: 'Backspace', ctrlKey: true }, select: selectClipRange },
    ];

    it.each(curves.flatMap((curve) => keys.map((key) => ({ ...curve, ...key }))))(
        'keeps the selected clip through $pressed on a handle of $curve, and deletes one from outside',
        async ({ parameterValues, init, select }) => {
            const handle = focusHandle(parameterValues);
            act(() => select(KEPT));
            const selection = clipSelectionStore.value;

            fireEvent.keyDown(handle, init);

            expect(clipSelectionStore.value).toBe(selection);

            // Deletions run in turn, so one the handle had let through would have landed by the time this one has.
            act(() => select(LATER));
            act(() => handle.blur());
            fireEvent.keyDown(document.body, init);

            await waitFor(() => expect(clipIds()).not.toContain(LATER.id));
            expect(clipIds()).toContain(KEPT.id);
        }
    );
});
