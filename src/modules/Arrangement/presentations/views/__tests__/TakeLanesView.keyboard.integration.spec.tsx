import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { normalizeTrack } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { addTakeLane } from '../../../useCases/comping/addTakeLane';
import { TakeLanesView } from '../TakeLanesView';

describe('TakeLanesView keyboard focus', () => {
    const previousTracks = trackStore.value;
    const previousLanes = takeLaneStore.value;

    beforeEach(() => {
        trackStore.set({
            tracks: [normalizeTrack({ id: 'focus-track', name: 'Vox', kind: 'audio', showVariationLanes: true })],
            selectedTrackId: null,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
    });

    afterEach(() => {
        if (previousTracks) {
            trackStore.set(previousTracks);
        }
        if (previousLanes) {
            takeLaneStore.set(previousLanes);
        }
    });

    const renderView = () => render(
        <TooltipProvider>
            <TakeLanesView />
        </TooltipProvider>
    );

    it('keeps keyboard focus on Add take when initializing the lane and preserves the next tab stop', () => {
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
        expect(addTake.compareDocumentPosition(flatten) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('does not move focus on a duplicate lane request or an unrelated track update', () => {
        renderView();
        const initialize = screen.getByRole('button', { name: 'Initialize take lane' });
        initialize.focus();
        act(() => {
            trackStore.set({
                tracks: [normalizeTrack({ id: 'focus-track', name: 'Renamed', kind: 'audio', showVariationLanes: true })],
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
