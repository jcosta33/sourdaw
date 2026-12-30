import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { TooltipProvider } from '#/components/ui/tooltip';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultDeviceSelectionState,
    defaultTrackState,
    deviceSelectionStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';

import { InspectorPanel } from '../InspectorPanel';

// The panel, both of its views and the selection stores are real: focus is lost and found in the swap between them.

const TRACK_ID = 'keys-track';
const OTHER_TRACK_ID = 'drums-track';

const DEVICE = {
    id: 'device-comp',
    name: 'Compressor',
    type: 'builtin-compressor',
    bypassed: false,
    parameterValues: {},
};

function showTracks(selectedTrackId: string): void {
    const keys = normalizeTrack({ id: TRACK_ID, name: 'Keys', kind: 'audio', devices: [DEVICE] });
    const drums = normalizeTrack({ id: OTHER_TRACK_ID, name: 'Drums', kind: 'audio' });
    trackStore.set({ ...defaultTrackState, tracks: [keys, drums], selectedTrackId });
}

const openKey = (): HTMLElement => screen.getByRole('button', { name: 'Open Compressor' });
const backKey = (): HTMLElement => screen.getByRole('button', { name: /^Back to track/ });

function openByKeyboard(): void {
    openKey().focus();
    fireEvent.click(openKey());
}

function clickByPointer(key: HTMLElement): void {
    fireEvent.pointerDown(key);
    fireEvent.click(key, { detail: 1 });
}

describe('focus between a device row and its view in the Inspector', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        clipSelectionStore.set(defaultClipSelectionState);
        deviceSelectionStore.set(defaultDeviceSelectionState);
        showTracks(TRACK_ID);
        render(
            <TooltipProvider>
                <InspectorPanel />
            </TooltipProvider>
        );
    });

    afterEach(() => {
        act(() => {
            deviceSelectionStore.set(defaultDeviceSelectionState);
            trackStore.set(defaultTrackState);
        });
    });

    it('takes a keyboard open to the Back key, and Back to the row it was opened from', () => {
        openByKeyboard();
        expect(backKey()).toHaveFocus();

        fireEvent.click(backKey());

        expect(openKey()).toHaveFocus();
    });

    it('puts focus on no key after a pointer open and a pointer Back', () => {
        clickByPointer(openKey());
        expect(document.body).toHaveFocus();

        clickByPointer(backKey());

        expect(document.body).toHaveFocus();
    });

    it('gives up the row once the pointer is used in the device view', () => {
        openByKeyboard();
        fireEvent.pointerDown(document.body);

        fireEvent.click(backKey());

        expect(document.body).toHaveFocus();
    });

    it('gives up the row when the selection moves to another track', () => {
        openByKeyboard();

        act(() => showTracks(OTHER_TRACK_ID));
        expect(document.body).toHaveFocus();
        act(() => showTracks(TRACK_ID));
        expect(document.body).toHaveFocus();
        fireEvent.click(backKey());

        expect(document.body).toHaveFocus();
    });

    it('gives up the row when the selection moves to a clip', () => {
        openByKeyboard();

        act(() =>
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                selectedClipId: 'clip-elsewhere',
                selectedClipIds: ['clip-elsewhere'],
            })
        );
        fireEvent.click(backKey());

        expect(document.body).toHaveFocus();
    });
});
