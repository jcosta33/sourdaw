import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { createMock } from '#/infra/di/testing/createMock';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { playheadPositionRef, transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';

import { handleSetSetlist } from '../../../handlers/setlist/handleSetSetlist';
import { setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { advanceSetlistItemEnd } from '../advanceSetlistItemEnd';
import { goToItem } from '../goToItem';
import { removeSetlistItem } from '../removeSetlistItem';
import { updateSetlistItem } from '../updateSetlistItem';

type EventBusShape = {
    emit: ReturnType<typeof vi.fn>;
};

const stopPlaybackMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));

const transportRuntime = vi.hoisted(() => ({
    isPlaying: false,
    tempo: 120,
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeAppActionBatch: vi.fn(async () => ({ status: 'committed' as const, actions: [] })),
    generateGroupId: (label: string) => ({ groupId: 'setlist-transport-test', groupLabel: label }),
    executeUserAppAction: vi.fn(async (action: { type: string }) => {
        if (action.type === 'setSetlist') {
            handleSetSetlist.execute(action as Parameters<typeof handleSetSetlist.execute>[0]);
        }
    }),
}));

vi.mock('#/modules/Transport/useCases', () => ({
    getTempoWriteTarget: () => ({ writable: true, tempo: transportRuntime.tempo, tempoChangeId: null }),
    preferencesSeededTransportState: vi.fn(),
    secondsBetweenBeats: (
        _changes: readonly unknown[],
        fromBeat: number,
        toBeat: number,
        defaultTempo: number
    ): number => {
        return ((toBeat - fromBeat) * 60) / defaultTempo;
    },
    stopPlayback: stopPlaybackMock,
    setTempo: vi.fn(() => ({ status: 'written' as const })),
    setTimeSignature: vi.fn(),
}));

vi.mock('#/modules/Transport/stores', () => ({
    playheadPositionRef: { current: 0 },
    transportStore: {
        get value() {
            return transportRuntime;
        },
    },
    tempoMapStore: {
        value: { changes: [] },
    },
}));

function makeItem(overrides: Partial<SetlistItem> = {}): SetlistItem {
    return {
        id: 'item',
        name: 'Song',
        projectPath: null,
        bpm: null,
        timeSignature: null,
        estimatedDuration: 4,
        notes: '',
        programChange: null,
        color: '#000',
        autoStop: false,
        gapSeconds: 0,
        markers: [],
        ...overrides,
    };
}

function seed(overrides: Partial<SetlistState> = {}): void {
    setlistStore.set({
        name: 'Set',
        items: [],
        currentIndex: 0,
        autoAdvance: false,
        countInBars: 1,
        ...overrides,
    });
}

function injectEventBus(): void {
    const eventBus = createMock<EventBusShape>();
    eventBus.emit.mockResolvedValue(undefined);
    injectDependencies(goToItem, { eventBus });
}

function setPlaying(isPlaying: boolean): void {
    transportRuntime.isPlaying = isPlaying;
}

function armAtBeat(beat: number): void {
    playheadPositionRef.current = beat;
    setPlaying(true);
    advanceSetlistItemEnd();
}

describe('advanceSetlistItemEnd', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        stopPlaybackMock.mockClear();
        transportRuntime.isPlaying = false;
        transportRuntime.tempo = 120;
        // Relocate while parked so any prior arm (pause-kept) is wiped between tests.
        playheadPositionRef.current = Number.POSITIVE_INFINITY;
        advanceSetlistItemEnd();
        playheadPositionRef.current = 0;
        seed();
        injectEventBus();
        advanceSetlistItemEnd();
        vi.clearAllTimers();
    });

    afterEach(() => {
        transportRuntime.isPlaying = false;
        advanceSetlistItemEnd();
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it('advances to the next item after estimatedDuration elapses, waiting gapSeconds', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        expect(setlistStore.value?.currentIndex).toBe(0);

        vi.advanceTimersByTime(1999);
        expect(setlistStore.value?.currentIndex).toBe(0);

        vi.advanceTimersByTime(1);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(stopPlayback).not.toHaveBeenCalled();
        expect(transportStore.value?.isPlaying).toBe(true);
    });

    it('stops without advancing when the current item has autoStop, even if autoAdvance is on', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: true, gapSeconds: 0, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(stopPlayback).toHaveBeenCalledTimes(1);
        expect(setlistStore.value?.currentIndex).toBe(0);
    });

    it('does nothing at item end when autoStop and autoAdvance are both off', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('stops on the last item when autoAdvance is on and does not wrap to 0', () => {
        seed({
            autoAdvance: true,
            currentIndex: 1,
            items: [
                makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(stopPlayback).toHaveBeenCalledTimes(1);
        expect(setlistStore.value?.currentIndex).toBe(1);
    });

    it('does not advance or stop when estimatedDuration is 0', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, estimatedDuration: 0, gapSeconds: 0 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 64;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('does not end the item from wall time while transport is not playing', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        setPlaying(false);
        playheadPositionRef.current = 8;
        vi.advanceTimersByTime(60_000);
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('consumes item end only once when called repeatedly after duration elapses', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
                makeItem({ id: 'c', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('does not cancel a pending gap advance when the playhead wraps during the gap', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(8);
        playheadPositionRef.current = 16;
        advanceSetlistItemEnd();

        expect(setlistStore.value?.currentIndex).toBe(0);

        playheadPositionRef.current = 0;
        advanceSetlistItemEnd();

        expect(setlistStore.value?.currentIndex).toBe(0);

        vi.advanceTimersByTime(2000);

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('restores a wrap-protected gap after pause/resume without cancelling nextItem', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(8);
        playheadPositionRef.current = 16;
        advanceSetlistItemEnd();

        playheadPositionRef.current = 0;
        advanceSetlistItemEnd();

        setPlaying(false);
        advanceSetlistItemEnd();

        vi.advanceTimersByTime(2000);
        expect(setlistStore.value?.currentIndex).toBe(0);

        setPlaying(true);
        advanceSetlistItemEnd();

        vi.advanceTimersByTime(2000);

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('ends only after beat-derived elapsed time reaches estimatedDuration, not beat delta alone', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 4;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(stopPlayback).not.toHaveBeenCalled();

        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('re-arms when the playhead moves backward and does not treat wrap as item end', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(8);
        playheadPositionRef.current = 0;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(stopPlayback).not.toHaveBeenCalled();

        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
    });

    it('preserves duration arm across pause/resume without relocating the playhead', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: true, estimatedDuration: 4 })],
        });
        armAtBeat(0);
        playheadPositionRef.current = 6;
        advanceSetlistItemEnd();

        setPlaying(false);
        advanceSetlistItemEnd();

        setPlaying(true);
        advanceSetlistItemEnd();

        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        expect(stopPlayback).toHaveBeenCalledTimes(1);
    });

    it('starts a fresh duration after stop relocates the playhead while parked', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: true, estimatedDuration: 4 })],
        });
        armAtBeat(0);
        playheadPositionRef.current = 6;
        advanceSetlistItemEnd();

        setPlaying(false);
        playheadPositionRef.current = 3;
        advanceSetlistItemEnd();

        setPlaying(true);
        advanceSetlistItemEnd();

        playheadPositionRef.current = 7;
        advanceSetlistItemEnd();
        expect(stopPlayback).not.toHaveBeenCalled();

        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();
        expect(stopPlayback).not.toHaveBeenCalled();

        playheadPositionRef.current = 11;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(1);
    });

    it('resumes gap advance after pause during the gap', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        setPlaying(false);
        advanceSetlistItemEnd();

        vi.advanceTimersByTime(2000);
        expect(setlistStore.value?.currentIndex).toBe(0);

        setPlaying(true);
        advanceSetlistItemEnd();
        advanceSetlistItemEnd();

        vi.advanceTimersByTime(1999);
        expect(setlistStore.value?.currentIndex).toBe(0);

        vi.advanceTimersByTime(1);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('clears a pending gap timer when paused so nextItem does not fire while parked', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        expect(setlistStore.value?.currentIndex).toBe(0);

        setPlaying(false);
        advanceSetlistItemEnd();

        vi.advanceTimersByTime(2000);

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('does not advance past the successor when the ended item is removed during the gap', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
                makeItem({ id: 'c', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        removeSetlistItem('a');
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['b', 'c']);

        vi.advanceTimersByTime(2000);

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items[0]?.id).toBe('b');
    });

    it('re-arms the successor after remove-during-gap aborts so it can still auto-advance', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
                makeItem({ id: 'c', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        removeSetlistItem('a');
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items[0]?.id).toBe('b');

        vi.advanceTimersByTime(2000);

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items[0]?.id).toBe('b');

        playheadPositionRef.current = 16;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('c');
    });

    it('does not advance when autoAdvance is turned off during the gap', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        const latest = setlistStore.value;
        if (latest === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...latest, autoAdvance: false });

        vi.advanceTimersByTime(2000);

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('advances through consecutive items using each item duration at 120 BPM', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 1, estimatedDuration: 5 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 8 }),
            ],
        });
        armAtBeat(0);

        // At 120 BPM, 5s = 10 beats.
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(setlistStore.value?.currentIndex).toBe(0);
        vi.advanceTimersByTime(999);
        expect(setlistStore.value?.currentIndex).toBe(0);
        vi.advanceTimersByTime(1);
        expect(setlistStore.value?.currentIndex).toBe(1);

        // Re-arm for item b at beat 10; 5s (10 beats) should not end item b.
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        playheadPositionRef.current = 20;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();
        expect(stopPlayback).not.toHaveBeenCalled();

        // At 8s (16 beats from beat 10 = beat 26), last item stops playback.
        playheadPositionRef.current = 26;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();
        expect(stopPlayback).toHaveBeenCalledTimes(1);
        expect(setlistStore.value?.currentIndex).toBe(1);
    });

    it('applies estimatedDuration edits made while playing on the next observer check', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 0, estimatedDuration: 180 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 180 }),
            ],
        });
        armAtBeat(0);

        // Shorten item a from 180s to 5s (10 beats at 120 BPM).
        updateSetlistItem('a', { estimatedDuration: 5 });
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();
        expect(setlistStore.value?.currentIndex).toBe(1);

        // Setting item b to 0 disables auto-end on the next check.
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        updateSetlistItem('b', { estimatedDuration: 0 });
        playheadPositionRef.current = 1000;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('delays end when estimatedDuration is extended while playing and keeps a pending gap advance', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 5 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 8 }),
            ],
        });
        armAtBeat(0);

        // Extend item a from 5s (10 beats) to 20s (40 beats) at 120 BPM.
        updateSetlistItem('a', { estimatedDuration: 20 });
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();
        expect(setlistStore.value?.currentIndex).toBe(0);

        playheadPositionRef.current = 40;
        advanceSetlistItemEnd();
        expect(setlistStore.value?.currentIndex).toBe(0);

        // Editing estimatedDuration during the pending gap does not cancel the scheduled advance.
        updateSetlistItem('a', { estimatedDuration: 60 });
        vi.advanceTimersByTime(1999);
        expect(setlistStore.value?.currentIndex).toBe(0);
        vi.advanceTimersByTime(1);
        expect(setlistStore.value?.currentIndex).toBe(1);
    });
});
