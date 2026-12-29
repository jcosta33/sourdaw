import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { undoStore, undoTreeStore } from '#/modules/Command/stores';

import { normalizeTrack } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { addTakeLane } from '../../../useCases/comping/addTakeLane';
import { TakeLanesView } from '../TakeLanesView';

describe('TakeLanesView keyboard focus', () => {
    let previousTracks = trackStore.value;
    let previousLanes = takeLaneStore.value;
    let previousUndo = undoStore.value;
    let previousUndoTree = undoTreeStore.value;

    beforeEach(() => {
        previousTracks = trackStore.value;
        previousLanes = takeLaneStore.value;
        previousUndo = undoStore.value;
        previousUndoTree = undoTreeStore.value;
        trackStore.set({
            tracks: [normalizeTrack({ id: 'focus-track', name: 'Vox', kind: 'audio', showVariationLanes: true })],
            selectedTrackId: null,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
    });

    afterEach(() => {
        trackStore.set(previousTracks);
        takeLaneStore.set(previousLanes);
        undoStore.set(previousUndo);
        undoTreeStore.set(previousUndoTree);
    });

    const renderView = () =>
        render(
            <TooltipProvider>
                <TakeLanesView />
            </TooltipProvider>
        );

    it('focuses Add take after keyboard initialization and leaves the enabled buttons in order', () => {
        renderView();
        const addTake = screen.getByRole('button', { name: 'Add take' });
        const initialize = screen.getByRole('button', { name: 'Initialize take lane' });

        initialize.focus();
        expect(initialize).toHaveFocus();
        fireEvent.keyDown(initialize, { key: 'Enter' });
        fireEvent.click(initialize);

        expect(takeLaneStore.value?.lanes.map((lane) => lane.trackId)).toEqual(['focus-track']);
        expect(screen.queryByRole('button', { name: 'Initialize take lane' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Add take' })).toBe(addTake);
        expect(addTake).toHaveFocus();

        const flatten = screen.getByRole('button', { name: 'Flatten comp' });
        expect(flatten).toBeEnabled();
        const enabledButtons = screen.getAllByRole('button').filter((button) => !button.hasAttribute('disabled'));
        expect(enabledButtons).toEqual([addTake, flatten]);
    });

    it('does not move focus on a duplicate lane request or an unrelated track update', () => {
        renderView();
        const initialize = screen.getByRole('button', { name: 'Initialize take lane' });
        initialize.focus();
        act(() => {
            trackStore.set({
                tracks: [
                    normalizeTrack({ id: 'focus-track', name: 'Renamed', kind: 'audio', showVariationLanes: true }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
        });
        expect(initialize).toHaveFocus();

        fireEvent.click(initialize);
        const addTake = screen.getByRole('button', { name: 'Add take' });
        addTake.focus();
        const lane = takeLaneStore.value?.lanes[0];
        act(() => addTakeLane('focus-track'));
        expect(takeLaneStore.value?.lanes).toEqual([lane]);
        expect(addTake).toHaveFocus();
    });

    it('does not change focus or history when the lane store is unavailable', () => {
        renderView();
        const initialize = screen.getByRole('button', { name: 'Initialize take lane' });
        initialize.focus();
        act(() => takeLaneStore.set(null));
        const history = undoStore.value;

        expect(screen.getByRole('button', { name: 'Initialize take lane' })).toBe(initialize);
        fireEvent.click(initialize);
        expect(takeLaneStore.value).toBeNull();
        expect(undoStore.value).toBe(history);
        expect(initialize).toHaveFocus();
    });

    it('does not focus Add take when a pointer initializes an unfocused lane', () => {
        renderView();
        const outside = document.createElement('button');
        document.body.appendChild(outside);
        try {
            outside.focus();
            fireEvent.click(screen.getByRole('button', { name: 'Initialize take lane' }));
            expect(takeLaneStore.value?.lanes.map((lane) => lane.trackId)).toEqual(['focus-track']);
            expect(outside).toHaveFocus();
        } finally {
            outside.remove();
        }
    });
});
