import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { createMock } from '#/infra/di/testing/createMock';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { playheadPositionRef, transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';

import { handleSetSetlist } from '../../../handlers/setlist/handleSetSetlist';
import { setlistItemEndStore } from '../../../stores/setlistItemEndStore';
import { setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { advanceSetlistItemEnd } from '../advanceSetlistItemEnd';
import { goToItem } from '../goToItem';
import { removeSetlistItem } from '../removeSetlistItem';
import { reorderSetlistItems } from '../reorderSetlistItems';
import { updateSetlistItem } from '../updateSetlistItem';

type EventBusShape = {
    emit: ReturnType<typeof vi.fn>;
};

const stopPlaybackMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));

const transportRuntime = vi.hoisted(() => ({
    isPlaying: false,
    tempo: 120,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeAppActionBatch: vi.fn(async () => ({ status: 'committed' as const, actions: [] })),
    generateGroupId: (label: string) => ({ groupId: 'setlist-transport-test', groupLabel: label }),
    executeUserAppAction: vi.fn(async (action: { type: string }) => {
        if (action.type === 'setSetlist') {
            await handleSetSetlist.execute(action as Parameters<typeof handleSetSetlist.execute>[0]);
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
        transportRuntime.isLooping = false;
        transportRuntime.loopStart = 0;
        transportRuntime.loopEnd = 0;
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

    it('preserves elapsed time when a song above the current item is removed while playing', () => {
        seed({
            autoAdvance: true,
            currentIndex: 1,
            items: [
                makeItem({ id: 'a', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'b', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'c', estimatedDuration: 30, gapSeconds: 0 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 40;
        advanceSetlistItemEnd();

        removeSetlistItem('a');
        advanceSetlistItemEnd();

        playheadPositionRef.current = 60;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('c');
    });

    it('preserves elapsed time when a song above moves below the current item while playing', () => {
        seed({
            autoAdvance: true,
            currentIndex: 1,
            items: [
                makeItem({ id: 'a', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'b', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'c', estimatedDuration: 30, gapSeconds: 0 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 40;
        advanceSetlistItemEnd();

        reorderSetlistItems(0, 2);
        advanceSetlistItemEnd();

        playheadPositionRef.current = 60;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('c');
    });

    it('preserves elapsed time when a song below moves above the current item while playing', () => {
        seed({
            autoAdvance: true,
            currentIndex: 1,
            items: [
                makeItem({ id: 'a', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'b', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'c', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'd', estimatedDuration: 30, gapSeconds: 0 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 40;
        advanceSetlistItemEnd();

        reorderSetlistItems(3, 0);
        advanceSetlistItemEnd();

        playheadPositionRef.current = 60;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(3);
        expect(setlistStore.value?.items[3]?.id).toBe('c');
    });

    it('still auto-advances on schedule when a song above is removed during the pause gap', () => {
        seed({
            autoAdvance: true,
            currentIndex: 1,
            items: [
                makeItem({ id: 'a', estimatedDuration: 4, gapSeconds: 2 }),
                makeItem({ id: 'b', estimatedDuration: 4, gapSeconds: 2 }),
                makeItem({ id: 'c', estimatedDuration: 4, gapSeconds: 2 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        removeSetlistItem('a');
        advanceSetlistItemEnd();

        vi.advanceTimersByTime(1999);
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items[0]?.id).toBe('b');

        vi.advanceTimersByTime(1);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('c');
    });

    it('still auto-advances on schedule when a song above moves during the pause gap', () => {
        seed({
            autoAdvance: true,
            currentIndex: 1,
            items: [
                makeItem({ id: 'a', estimatedDuration: 4, gapSeconds: 2 }),
                makeItem({ id: 'b', estimatedDuration: 4, gapSeconds: 2 }),
                makeItem({ id: 'c', estimatedDuration: 4, gapSeconds: 2 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        reorderSetlistItems(0, 2);
        advanceSetlistItemEnd();

        vi.advanceTimersByTime(1999);
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items[0]?.id).toBe('b');

        vi.advanceTimersByTime(1);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('c');
    });

    it('still auto-advances after resume when a song above is removed while paused in the gap', () => {
        seed({
            autoAdvance: true,
            currentIndex: 1,
            items: [
                makeItem({ id: 'a', estimatedDuration: 4, gapSeconds: 2 }),
                makeItem({ id: 'b', estimatedDuration: 4, gapSeconds: 2 }),
                makeItem({ id: 'c', estimatedDuration: 4, gapSeconds: 2 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();

        setPlaying(false);
        advanceSetlistItemEnd();

        removeSetlistItem('a');

        setPlaying(true);
        advanceSetlistItemEnd();
        advanceSetlistItemEnd();

        vi.advanceTimersByTime(1999);
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items[0]?.id).toBe('b');

        vi.advanceTimersByTime(1);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('c');
    });

    it('starts the successor time fresh when the current song itself is removed while playing', () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'b', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'c', estimatedDuration: 30, gapSeconds: 0 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 40;
        advanceSetlistItemEnd();

        removeSetlistItem('a');
        advanceSetlistItemEnd();

        playheadPositionRef.current = 60;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items[0]?.id).toBe('b');

        playheadPositionRef.current = 100;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('c');
    });

    it('tracks duplicate songs with distinct entry IDs independently across edits above', () => {
        seed({
            autoAdvance: true,
            currentIndex: 1,
            items: [
                makeItem({ id: 'intro', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'dup-1', name: 'Chorus', bpm: 120, estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'dup-2', name: 'Chorus', bpm: 120, estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'outro', estimatedDuration: 30, gapSeconds: 0 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 40;
        advanceSetlistItemEnd();

        removeSetlistItem('intro');
        advanceSetlistItemEnd();

        playheadPositionRef.current = 60;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('dup-2');

        advanceSetlistItemEnd();

        playheadPositionRef.current = 100;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('dup-2');

        playheadPositionRef.current = 120;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(2);
        expect(setlistStore.value?.items[2]?.id).toBe('outro');
    });

    it('preserves elapsed time when goToItem is called on the current song', async () => {
        seed({
            autoAdvance: true,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', estimatedDuration: 30, gapSeconds: 0 }),
                makeItem({ id: 'b', estimatedDuration: 30, gapSeconds: 0 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 40;
        advanceSetlistItemEnd();

        await goToItem(0);
        advanceSetlistItemEnd();

        playheadPositionRef.current = 60;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[1]?.id).toBe('b');
    });

    it('does not stop when autoStop is toggled on after playback has already passed estimatedDuration', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 })],
        });
        armAtBeat(0);

        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: true, blockedByLoop: false });
        expect(stopPlayback).not.toHaveBeenCalled();

        updateSetlistItem('a', { autoStop: true });
        playheadPositionRef.current = 12;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(stopPlayback).not.toHaveBeenCalled();
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: true, blockedByLoop: false });
    });

    it('does not advance or stop when autoAdvance is toggled on after playback has already passed estimatedDuration', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);

        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: true, blockedByLoop: false });

        const latest = setlistStore.value;
        if (latest === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...latest, autoAdvance: true });
        playheadPositionRef.current = 12;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(stopPlayback).not.toHaveBeenCalled();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);
    });

    it('re-arms from original startBeat when estimatedDuration is extended past current elapsed time', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 })],
        });
        armAtBeat(0);

        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        updateSetlistItem('a', { autoStop: true, estimatedDuration: 10 });
        advanceSetlistItemEnd();

        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: false, blockedByLoop: false });
        expect(stopPlayback).not.toHaveBeenCalled();

        playheadPositionRef.current = 18;
        advanceSetlistItemEnd();
        expect(stopPlayback).not.toHaveBeenCalled();

        playheadPositionRef.current = 20;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(1);
    });

    it('re-arms when estimatedDuration is extended while paused past the end and stops at the new end after resume', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 })],
        });
        armAtBeat(0);

        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        setPlaying(false);
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        updateSetlistItem('a', { autoStop: true, estimatedDuration: 10 });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(false);

        setPlaying(true);
        advanceSetlistItemEnd();

        playheadPositionRef.current = 18;
        advanceSetlistItemEnd();
        expect(stopPlayback).not.toHaveBeenCalled();

        playheadPositionRef.current = 20;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(1);
    });

    it('re-arms when seeking back inside [startBeat, end) or before startBeat after an ignored end', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 })],
        });
        armAtBeat(4);

        playheadPositionRef.current = 14;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        // Seek back into [startBeat, end): 6 is between 4 and 12 (startBeat=4 + 8 beats).
        updateSetlistItem('a', { autoStop: true });
        playheadPositionRef.current = 6;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(false);
        expect(stopPlayback).not.toHaveBeenCalled();

        playheadPositionRef.current = 12;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(1);

        // Reset via stop-in-place, pass end ignored, then seek back before startBeat (2 < 4).
        setPlaying(false);
        advanceSetlistItemEnd();
        updateSetlistItem('a', { autoStop: false });
        armAtBeat(4);
        playheadPositionRef.current = 14;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        updateSetlistItem('a', { autoStop: true });
        playheadPositionRef.current = 2;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(false);
        expect(stopPlayback).toHaveBeenCalledTimes(1);

        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(2);
    });

    it('does not dispatch stopPlayback a second time when duration is extended before stop takes effect, and resets on stop-in-place', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: true, estimatedDuration: 4 })],
        });
        armAtBeat(0);

        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(1);
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        // stopPlayback mock leaves isPlaying: true; extending duration must not re-arm or stop again.
        updateSetlistItem('a', { estimatedDuration: 20 });
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(1);
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        // Stop in place (without relocating playhead) resets stopDispatched and arm.
        setPlaying(false);
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(false);

        setPlaying(true);
        advanceSetlistItemEnd();
        playheadPositionRef.current = 50;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(2);
    });

    it('keeps endPassed while paused in place after an ignored end and clears it when playhead relocates', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 })],
        });
        armAtBeat(0);

        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        setPlaying(false);
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        playheadPositionRef.current = 2;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(false);
    });

    it('keeps endPassed true across wrap-during-gap and completes the scheduled gap advance', () => {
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
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: true, blockedByLoop: false });

        playheadPositionRef.current = 0;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: true, blockedByLoop: false });

        vi.advanceTimersByTime(2000);
        expect(setlistStore.value?.currentIndex).toBe(1);
    });

    it('reports blockedByLoop accurately across stopped, playing, and loop geometry cases', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: true, estimatedDuration: 10 })],
        });

        // Loop shorter than song (8 beats = 4s at 120 BPM < 10s), both stopped and playing.
        transportRuntime.isLooping = true;
        transportRuntime.loopStart = 0;
        transportRuntime.loopEnd = 8;
        playheadPositionRef.current = 0;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: false, blockedByLoop: true });

        armAtBeat(0);
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: false, blockedByLoop: true });

        // Loop equal to song length (4s === 4s).
        updateSetlistItem('a', { estimatedDuration: 4 });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(true);

        // Loop longer than song (24 beats = 12s > 10s).
        updateSetlistItem('a', { estimatedDuration: 10 });
        transportRuntime.loopEnd = 24;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        // Looping disabled.
        transportRuntime.loopEnd = 8;
        transportRuntime.isLooping = false;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        // Playhead / arm already past loopEnd.
        transportRuntime.isLooping = true;
        setPlaying(false);
        playheadPositionRef.current = 12;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        // Zero estimatedDuration is never blocked by loop.
        updateSetlistItem('a', { estimatedDuration: 0 });
        playheadPositionRef.current = 0;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        // Pre-loop start: [0, 12] = 6s <= 10s -> blocked; <= 5s -> not blocked.
        transportRuntime.loopStart = 4;
        transportRuntime.loopEnd = 12;
        updateSetlistItem('a', { estimatedDuration: 10 });
        armAtBeat(0);
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(true);

        updateSetlistItem('a', { estimatedDuration: 5 });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        // Starting inside loop with short remaining pass [8, 12] (2s) but full loop [0, 12] (6s > 5s) -> false.
        setPlaying(false);
        playheadPositionRef.current = 99;
        advanceSetlistItemEnd();
        transportRuntime.loopStart = 0;
        transportRuntime.loopEnd = 12;
        armAtBeat(8);
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);
    });

    it('updates itemId or clears to null when switching current item or when no item is current', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: true, blockedByLoop: false });

        const latest = setlistStore.value;
        if (latest === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...latest, currentIndex: 1 });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: 'b', endPassed: false, blockedByLoop: false });

        setlistStore.set({ ...latest, items: [], currentIndex: 0 });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: null, endPassed: false, blockedByLoop: false });
    });

    it('does not emit redundant setlistItemEndStore notifications when state is unchanged', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 })],
        });
        armAtBeat(0);
        playheadPositionRef.current = 4;
        advanceSetlistItemEnd();

        const listener = vi.fn();
        const unsubscribe = setlistItemEndStore.subscribe(listener);

        advanceSetlistItemEnd();
        advanceSetlistItemEnd();

        expect(listener).not.toHaveBeenCalled();

        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(listener).toHaveBeenCalledTimes(1);

        advanceSetlistItemEnd();
        expect(listener).toHaveBeenCalledTimes(1);

        unsubscribe();
    });

    it('updates setlistItemEndStore immediately to endPassed false when reArmCurrentItem runs after remove-during-gap', () => {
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
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: true, blockedByLoop: false });

        removeSetlistItem('a');
        vi.advanceTimersByTime(2000);

        expect(setlistItemEndStore.value).toEqual({ itemId: 'b', endPassed: false, blockedByLoop: false });
    });

    it('cancels a pending gap when autoAdvance is turned off so extending duration re-arms and toggling back on does not fire a stale advance', () => {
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
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        const offState = setlistStore.value;
        if (offState === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...offState, autoAdvance: false });
        advanceSetlistItemEnd();

        updateSetlistItem('a', { estimatedDuration: 10 });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(false);

        const onAgainState = setlistStore.value;
        if (onAgainState === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...onAgainState, autoAdvance: true });
        vi.advanceTimersByTime(2000);

        expect(setlistStore.value?.currentIndex).toBe(0);
    });

    it('cancels frozenGap when paused during a gap with autoAdvance turned off, clears endPassed on duration extend, and stops at new end', () => {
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

        setPlaying(false);
        advanceSetlistItemEnd();

        const offState = setlistStore.value;
        if (offState === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...offState, autoAdvance: false });
        updateSetlistItem('a', { autoStop: true, estimatedDuration: 10 });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(false);

        setPlaying(true);
        advanceSetlistItemEnd();
        vi.advanceTimersByTime(2000);
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(stopPlayback).not.toHaveBeenCalled();

        playheadPositionRef.current = 20;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(1);
    });

    it('does not stop or advance on resume when autoStop or autoAdvance is turned on while paused after an ignored end', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();

        setPlaying(false);
        advanceSetlistItemEnd();
        updateSetlistItem('a', { autoStop: true });
        const latest = setlistStore.value;
        if (latest === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...latest, autoAdvance: true });

        setPlaying(true);
        advanceSetlistItemEnd();
        playheadPositionRef.current = 12;
        advanceSetlistItemEnd();
        vi.runOnlyPendingTimers();

        expect(stopPlayback).not.toHaveBeenCalled();
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistItemEndStore.value?.endPassed).toBe(true);
    });

    it('clears arm when switching items while paused after an ignored end or during a frozen gap', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [
                makeItem({ id: 'a', autoStop: false, gapSeconds: 2, estimatedDuration: 4 }),
                makeItem({ id: 'b', autoStop: false, gapSeconds: 0, estimatedDuration: 4 }),
            ],
        });
        armAtBeat(0);
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();

        setPlaying(false);
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        const s1 = setlistStore.value;
        if (s1 === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...s1, currentIndex: 1 });
        advanceSetlistItemEnd();

        const s2 = setlistStore.value;
        if (s2 === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...s2, currentIndex: 0 });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(false);

        // Now pause during a's gap, switch to b, and resume without an intervening paused tick.
        const s3 = setlistStore.value;
        if (s3 === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...s3, autoAdvance: true, currentIndex: 0 });
        armAtBeat(0);
        playheadPositionRef.current = 8;
        advanceSetlistItemEnd();
        setPlaying(false);
        advanceSetlistItemEnd();

        const s4 = setlistStore.value;
        if (s4 === null) {
            throw new Error('setlist missing');
        }
        setlistStore.set({ ...s4, currentIndex: 1 });
        setPlaying(true);
        advanceSetlistItemEnd();
        vi.advanceTimersByTime(2000);

        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistItemEndStore.value).toEqual({ itemId: 'b', endPassed: false, blockedByLoop: false });
    });

    it('starts fresh when the sole item is removed while playing after its end was consumed and then restored', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 })],
        });
        armAtBeat(0);
        playheadPositionRef.current = 10;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.endPassed).toBe(true);

        removeSetlistItem('a');
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: null, endPassed: false, blockedByLoop: false });

        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: false, estimatedDuration: 4 })],
        });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: false, blockedByLoop: false });
    });

    it('re-arms on frame 1 when resuming with a backward playhead jump inside a shorter loop', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: true, estimatedDuration: 10 })],
        });
        transportRuntime.isLooping = true;
        transportRuntime.loopStart = 0;
        transportRuntime.loopEnd = 8;

        armAtBeat(10);
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        setPlaying(false);
        advanceSetlistItemEnd();

        playheadPositionRef.current = 6;
        setPlaying(true);
        advanceSetlistItemEnd();

        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: false, blockedByLoop: true });
    });

    it('handles loop wrap, pre-loop run-up, past-loopEnd, degenerate bounds, negative duration, and paused loop toggles', () => {
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: true, estimatedDuration: 4 })],
        });

        // startBeat = 4, loop = [0, 8] (4s): duration 4 keeps blockedByLoop true across wrap to 0.05.
        transportRuntime.isLooping = true;
        transportRuntime.loopStart = 0;
        transportRuntime.loopEnd = 8;
        armAtBeat(4);
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(true);
        playheadPositionRef.current = 0.05;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(true);

        // With duration 3 (6 beats), blockedByLoop stays false and stops at 6.05 after wrap/re-arm.
        updateSetlistItem('a', { estimatedDuration: 3 });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);
        playheadPositionRef.current = 6.05;
        advanceSetlistItemEnd();
        expect(stopPlayback).toHaveBeenCalledTimes(1);

        // Pre-loop run-up: startBeat = 0, loop = [4, 12], duration = 10 -> wrap to 4 (>= startBeat) keeps blockedByLoop true.
        setPlaying(false);
        advanceSetlistItemEnd();
        transportRuntime.loopStart = 4;
        transportRuntime.loopEnd = 12;
        updateSetlistItem('a', { estimatedDuration: 10 });
        armAtBeat(0);
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(true);
        playheadPositionRef.current = 4;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value).toEqual({ itemId: 'a', endPassed: false, blockedByLoop: true });

        // effectiveStartBeat < loopEnd && currentBeat >= loopEnd -> false.
        transportRuntime.isLooping = false;
        setPlaying(false);
        playheadPositionRef.current = 99;
        advanceSetlistItemEnd();
        armAtBeat(0);
        playheadPositionRef.current = 12;
        transportRuntime.isLooping = true;
        transportRuntime.loopStart = 0;
        transportRuntime.loopEnd = 8;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        // Degenerate bounds (loopStart === loopEnd and loopEnd < loopStart) and negative duration -> false.
        playheadPositionRef.current = 0;
        transportRuntime.loopStart = 4;
        transportRuntime.loopEnd = 4;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        transportRuntime.loopStart = 8;
        transportRuntime.loopEnd = 4;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        transportRuntime.loopStart = 0;
        transportRuntime.loopEnd = 8;
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: true, estimatedDuration: -1 })],
        });
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        // Paused (startBeat !== null, isPlaying: false) loop toggle updates blockedByLoop.
        seed({
            autoAdvance: false,
            currentIndex: 0,
            items: [makeItem({ id: 'a', autoStop: true, estimatedDuration: 10 })],
        });
        transportRuntime.isLooping = false;
        armAtBeat(0);
        setPlaying(false);
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(false);

        transportRuntime.isLooping = true;
        advanceSetlistItemEnd();
        expect(setlistItemEndStore.value?.blockedByLoop).toBe(true);
    });
});
