import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';

import { CCLane } from '../CCLane';
import { PitchBendLane } from '../PitchBendLane';

vi.mock('#/components/daw/DawBlockedState', () => ({
    DawBlockedState: () => null,
}));

vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    resetActionReplayAuthority: () => {
        throw new Error('Unexpected replay-authority reset');
    },
    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    executeAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
}));

type Lane = 'CC' | 'pitch bend';

function seedClip(startBeat = 4): void {
    const track = createTrack({ id: 'track-1', name: 'MIDI', kind: 'midi' });
    track.clips.push({
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip',
        startBeat,
        endBeat: 12,
        type: 'midi',
        loopEnabled: true,
        loopOriginBeat: 0,
        loopLength: 4,
        midiOffsetBeats: 0,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
    });
    trackStore.set({ tracks: [track], selectedTrackId: 'track-1', ghostClips: [] });
}

function seedPoint(): void {
    midiStore.set({
        notesByClipId: {},
        ccByClipId: { 'clip-1': [{ id: 'point', controller: 1, value: 20, beat: -3.5, channel: 0 }] },
        pitchBendByClipId: { 'clip-1': [{ id: 'point', value: 20, beat: -3.5, channel: 0 }] },
    });
}

function renderLane(lane: Lane): void {
    if (lane === 'CC') {
        render(<CCLane clipId="clip-1" controller={1} beatWidth={40} contentWidth={800} />);
        return;
    }
    render(<PitchBendLane clipId="clip-1" beatWidth={40} contentWidth={800} />);
}

function pointElement(lane: Lane): Element {
    const point = document.querySelector(lane === 'CC' ? '[data-cc-point="true"]' : '[data-pb-point="true"]');
    if (!point) {
        throw new Error('Expected a rendered control point');
    }
    return point;
}

function storedPoint(lane: Lane) {
    if (lane === 'CC') {
        return midiStore.value?.ccByClipId['clip-1']?.[0];
    }
    return midiStore.value?.pitchBendByClipId['clip-1']?.[0];
}

describe.each(['CC', 'pitch bend'] as const)('trimmed loop %s points', (lane) => {
    beforeEach(() => {
        vi.clearAllMocks();
        seedClip();
        seedPoint();
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 80));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    });

    it('paints the stored point relative to the trimmed loop head', () => {
        renderLane(lane);
        expect(pointElement(lane)).toHaveStyle({ left: '28px' });
    });

    it('moves a negative point and preserves its identity through undo and redo', () => {
        renderLane(lane);
        const point = pointElement(lane);
        fireEvent.pointerDown(point, { pointerId: 2, button: 0, clientX: 28, clientY: 76 });
        fireEvent.pointerMove(point, { pointerId: 2, clientX: 68, clientY: 40 });
        fireEvent.pointerUp(point, { pointerId: 2, clientX: 68, clientY: 40 });

        const moved = storedPoint(lane);
        expect(moved).toMatchObject({ id: 'point', beat: -2.5 });
        const entry = vi.mocked(pushUndoEntry).mock.calls[0];
        if (!entry) {
            throw new Error('Expected a move undo entry');
        }
        act(() => {
            entry[1]();
        });
        expect(storedPoint(lane)).toMatchObject({ id: 'point', beat: -3.5, value: 20 });
        act(() => {
            entry[2]();
        });
        expect(storedPoint(lane)).toEqual(moved);
    });

    it('keeps the legacy zero floor for a fractional trim', () => {
        seedClip(4 + 1e-10);
        renderLane(lane);
        expect(pointElement(lane)).toHaveStyle({ left: '-132px' });
        fireEvent.click(screen.getByRole('toolbar'), { clientX: 0, clientY: 40 });
        const rows =
            lane === 'CC' ? midiStore.value?.ccByClipId['clip-1'] : midiStore.value?.pitchBendByClipId['clip-1'];
        expect(rows?.some((row) => row.beat === 0)).toBe(true);
    });
});
