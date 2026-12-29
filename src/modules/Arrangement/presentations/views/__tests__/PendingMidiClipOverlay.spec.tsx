import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import { preferencesStore } from '#/modules/Preferences/stores';

import { createTrack } from '../../../models/Track';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { trackStore } from '../../../stores/trackStore';
import { PendingMidiClipOverlay } from '../PendingMidiClipOverlay';

const pending = vi.hoisted(() => {
    const proposal = {
        confirmationId: 'confirmation',
        trackId: 'bass',
        clipId: 'new-clip',
        name: 'Melody',
        startBeat: 32,
        endBeat: 36,
        midiNotes: [{ id: 'note', pitch: 60, startBeat: 1, duration: 1 }],
    };
    type Proposal = typeof proposal;
    const current: { value: Proposal | null } = { value: proposal };
    return {
        proposal,
        current,
        listeners: new Set<() => void>(),
    };
});

vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/useCases')>()),
    getPendingMidiClipPreviewSource: () => ({
        getSnapshot: () => pending.current.value,
        subscribeReact: (listener: () => void) => {
            pending.listeners.add(listener);
            return () => {
                pending.listeners.delete(listener);
            };
        },
    }),
}));

beforeEach(() => {
    pending.current.value = pending.proposal;
    const unrelated = createTrack({
        id: 'other',
        name: 'Other',
        kind: 'midi',
        color: '#ffffff',
        withoutDefaultDevice: true,
    });
    const bass = createTrack({
        id: 'bass',
        name: 'Bass',
        kind: 'midi',
        color: '#ffffff',
        withoutDefaultDevice: true,
    });
    trackStore.set({
        tracks: [
            { ...unrelated, height: 60 },
            { ...bass, height: 80 },
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    timelineViewStore.set({ scrollX: 100, scrollY: 10, pixelsPerBeat: 20, autoScrollEnabled: false });
    timelineEditingStore.set(defaultTimelineEditingState);
    preferencesStore.set({ ...preferencesStore.value!, trackHeight: 'normal' });
    automationStore.set({ lanes: [] });
});

afterEach(cleanup);

describe('PendingMidiClipOverlay', () => {
    it('places a noninteractive proposal on its own row and follows zoom, pan and row resize', () => {
        render(<PendingMidiClipOverlay />);
        const overlay = screen.getByTestId('pending-midi-clip-overlay');
        expect(overlay.style.left).toBe('540px');
        expect(overlay.style.top).toBe('51px');
        expect(overlay.style.width).toBe('80px');
        expect(overlay.style.pointerEvents).toBe('none');
        expect(overlay.getAttribute('aria-hidden')).toBe('true');
        expect(overlay.querySelectorAll('button, input, [tabindex]')).toHaveLength(0);
        expect(overlay.querySelector('rect')?.getAttribute('x')).toBe('20');
        expect(overlay.querySelector('rect')?.getAttribute('width')).toBe('20');
        act(() => {
            timelineViewStore.set({
                scrollX: 200,
                scrollY: 20,
                pixelsPerBeat: 40,
                autoScrollEnabled: false,
                trackHeightPreview: { trackId: 'other', height: 100 },
            });
        });
        expect(overlay.style.left).toBe('1080px');
        expect(overlay.style.top).toBe('81px');
        expect(overlay.style.width).toBe('160px');
        expect(overlay.querySelector('rect')?.getAttribute('x')).toBe('40');
    });

    it('disappears on source retirement or when the eligible row is hidden', () => {
        render(<PendingMidiClipOverlay />);
        expect(screen.getByTestId('pending-midi-clip-overlay')).toBeTruthy();
        act(() => {
            pending.current.value = null;
            for (const listener of pending.listeners) {
                listener();
            }
        });
        expect(screen.queryByTestId('pending-midi-clip-overlay')).toBeNull();
        act(() => {
            pending.current.value = pending.proposal;
            for (const listener of pending.listeners) {
                listener();
            }
        });
        expect(screen.getByTestId('pending-midi-clip-overlay')).toBeTruthy();
        act(() => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) => ({ ...track, hidden: track.id === 'bass' })),
            });
        });
        expect(screen.queryByTestId('pending-midi-clip-overlay')).toBeNull();
    });
});
