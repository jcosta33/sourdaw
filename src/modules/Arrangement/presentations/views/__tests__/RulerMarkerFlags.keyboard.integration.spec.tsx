import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clipSelectionStore, defaultTrackState, markerStore, trackStore } from '#/modules/Arrangement/stores';
import { setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { BeatRulerBar } from '../BeatRulerBar';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const Host = () => {
    useGlobalKeyboardShortcuts();
    return <BeatRulerBar />;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const flag = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}, bar`) });
const markers = () => markerStore.value?.markers.map(({ name, beat }) => [name, beat]);
const clipIds = () => trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.id));
const selectedClips = () => clipSelectionStore.value?.selectedClipIds;
const undoSteps = () => undoHistoryStore.value?.past.length;

async function press(target: Element, init: KeyboardEventInit): Promise<void> {
    await act(async () => {
        fireEvent.keyDown(target, init);
    });
}

function focusFlag(name: string): HTMLElement {
    const button = flag(name);
    act(() => button.focus());
    return button;
}

describe('marker flags against the real shortcut listener and action path', () => {
    beforeEach(() => {
        Container.clear();
        setNotificationEventBus(createEventBus());
        setArrangementEventBus(createEventBus<Record<string, never>>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('marker flag keyboard integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 10, autoScrollEnabled: true });
        timeSignatureMapStore.set({ changes: [{ beat: 0, numerator: 3, denominator: 4 }] });
        markerStore.set({
            markers: [
                { id: 'mk-1', beat: 4, name: 'Intro', color: '#aa0000' },
                { id: 'mk-2', beat: 23, name: 'Verse', color: '#00aa00' },
            ],
            sections: [],
        });
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [TrackDummy.create({ clips: [ClipDummy.create({ id: 'clip-1' })] })],
            selectedTrackId: 'track-1',
        });
        clipSelectionStore.set({
            ...clipSelectionStore.value!,
            selectedClipId: 'clip-1',
            selectedClipIds: ['clip-1'],
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        markerStore.set({ markers: [], sections: [] });
        timeSignatureMapStore.set({ changes: [] });
        projectStore.set(structuredClone(defaultProjectStoreState));
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    // A button focused from the keyboard keeps Enter to itself; one focused by a press hands it on.
    it('keeps Enter on a clicked flag from the stop shortcut, which would drop the clip selection', async () => {
        render(<Host />);
        const clicked = flag('Intro');
        fireEvent.pointerDown(clicked, { pointerType: 'mouse' });
        fireEvent.mouseDown(clicked, { button: 0 });
        fireEvent.mouseUp(window);
        expect(clicked).toHaveFocus();

        await press(clicked, { key: 'Enter', code: 'Enter' });

        expect(screen.getByRole('textbox')).toHaveValue('Intro');
        expect(selectedClips()).toEqual(['clip-1']);
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

        // The same key away from the flags does reach the shortcut.
        await press(document.body, { key: 'Enter', code: 'Enter' });
        expect(selectedClips()).toEqual([]);
    });

    it('deletes the focused marker and leaves the selected clip, in one undo step', async () => {
        render(<Host />);

        await press(focusFlag('Verse'), { key: 'Delete', code: 'Delete' });

        await expect.poll(markers).toEqual([['Intro', 4]]);
        expect(screen.getByRole('status')).toHaveTextContent('Verse deleted');
        expect(flag('Intro')).toHaveFocus();
        // Actions commit in order, so a clip delete the key had also queued is in once this one is.
        await act(async () => {
            await executeAppAction({ type: 'renameMarker', payload: { markerId: 'mk-1', name: 'Opening' } });
        });
        expect(clipIds()).toEqual(['clip-1']);
        expect(selectedClips()).toEqual(['clip-1']);
        expect(undoSteps()).toBe(2);

        await act(async () => {
            await undo();
            await undo();
        });
        expect(markers()).toEqual([
            ['Intro', 4],
            ['Verse', 23],
        ]);

        // The same key away from the flags does delete the selected clip.
        await press(document.body, { key: 'Delete', code: 'Delete' });
        await expect.poll(clipIds).toEqual([]);
    });

    it('adds up presses that arrive before the ruler renders again, each its own undo step', async () => {
        render(<Host />);
        const button = focusFlag('Verse');
        const right = { key: 'ArrowRight', code: 'ArrowRight', altKey: true };

        // One act: no render between the presses, and no move has committed yet.
        await act(async () => {
            fireEvent.keyDown(button, right);
            fireEvent.keyDown(button, right);
            fireEvent.keyDown(button, right);
        });

        await expect.poll(undoSteps).toBe(3);
        expect(markers()).toEqual([
            ['Intro', 4],
            ['Verse', 26],
        ]);
        expect(screen.getByRole('status')).toHaveTextContent('Verse moved to bar 9, beat 3');

        await act(async () => {
            await undo();
        });
        expect(markers()?.[1]).toEqual(['Verse', 25]);
    });

    it('moves by a beat in one undo step and announces the bar through the meter map', async () => {
        render(<Host />);

        await press(focusFlag('Verse'), { key: 'ArrowRight', code: 'ArrowRight', altKey: true });

        await expect.poll(() => screen.getByRole('status').textContent).toBe('Verse moved to bar 9, beat 1');
        expect(markers()).toEqual([
            ['Intro', 4],
            ['Verse', 24],
        ]);
        expect(flag('Verse')).toHaveFocus();
        expect(undoSteps()).toBe(1);

        await act(async () => {
            await undo();
        });
        expect(markers()).toEqual([
            ['Intro', 4],
            ['Verse', 23],
        ]);
    });
});
