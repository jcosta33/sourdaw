import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readMusicalRange } from '#/modules/Arrangement/stores';
import { getMarkerState } from '#/modules/Arrangement/useCases';

import { captureGestureBeat } from '../../../stores/captureGestureBeat';
import { transportStore } from '../../../stores/transportStore';
import { executePlayheadSeek } from '../../../useCases/transportControls/executePlayheadSeek';
import { seekPlayhead } from '../../../useCases/transportControls/seekPlayhead';
import { setLoopEnabled } from '../../../useCases/transportControls/setLoopEnabled';
import { setLoopRegion } from '../../../useCases/transportControls/setLoopRegion';
import { setPlayback } from '../../../useCases/transportControls/setPlayback';
import { handleNavigateSection } from '../handleNavigateSection';
import { handleRehearseSection } from '../handleRehearseSection';

type MockTempoChange = { id: string; beat: number; tempo: number; curve: 'instant' | 'linear' };
type MockTransportValue = { isPlaying: boolean; tempo: number; playheadPosition: number } | null;

const mockStores: {
    transport: { value: MockTransportValue };
    tempoMap: { value: { changes: MockTempoChange[] } };
} = vi.hoisted(() => ({
    transport: { value: { isPlaying: true, tempo: 120, playheadPosition: 0 } },
    tempoMap: { value: { changes: [] } },
}));

vi.mock('#/modules/Arrangement/stores', () => ({ readMusicalRange: vi.fn() }));
vi.mock('#/modules/Arrangement/useCases', () => ({ getMarkerState: vi.fn() }));
vi.mock('../../../stores/captureGestureBeat', () => ({ captureGestureBeat: vi.fn() }));
vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: mockStores.tempoMap,
}));
vi.mock('../../../stores/transportStore', () => ({
    transportStore: mockStores.transport,
}));
vi.mock('../../../useCases/transportControls/seekPlayhead', () => ({ seekPlayhead: vi.fn() }));
vi.mock('../../../useCases/transportControls/executePlayheadSeek', () => ({ executePlayheadSeek: vi.fn() }));
vi.mock('../../../useCases/transportControls/setLoopEnabled', () => ({ setLoopEnabled: vi.fn(() => true) }));
vi.mock('../../../useCases/transportControls/setLoopRegion', () => ({ setLoopRegion: vi.fn(() => true) }));
vi.mock('../../../useCases/transportControls/setPlayback', () => ({ setPlayback: vi.fn() }));

type MusicalRangeReference = Parameters<typeof readMusicalRange>[0]['range'];
type ArrangementSection = NonNullable<ReturnType<typeof getMarkerState>>['sections'][number];

const section = (id: string, name: string, startBeat: number, endBeat: number): ArrangementSection => ({
    id,
    name,
    startBeat,
    endBeat,
    color: '#778899',
});

const unsortedSections = [
    section('chorus', 'Chorus', 32, 48),
    section('intro', 'Intro', 4, 12),
    section('verse', 'Verse', 16, 28),
];

function atPlayhead(playheadPosition: number): void {
    vi.mocked(captureGestureBeat).mockReturnValue(playheadPosition);
}

function withSections(sections: ArrangementSection[]): void {
    vi.mocked(getMarkerState).mockReturnValue({ markers: [], sections });
}

function withTransport(state: MockTransportValue): void {
    mockStores.transport.value = state;
}

function withTempoChanges(changes: MockTempoChange[]): void {
    mockStores.tempoMap.value = { changes };
}

beforeEach(() => {
    vi.clearAllMocks();
    atPlayhead(0);
    withSections(unsortedSections);
    withTransport({ isPlaying: true, tempo: 120, playheadPosition: 0 });
    withTempoChanges([]);
    vi.mocked(readMusicalRange).mockImplementation(({ range }: { range: MusicalRangeReference }) => {
        if (range.startBeat === undefined || range.endBeat === undefined || range.endBeat <= range.startBeat) {
            return { kind: 'invalid-range', reason: 'A section must span beats.' };
        }
        return { kind: 'resolved', startBeat: range.startBeat, endBeat: range.endBeat };
    });
    vi.mocked(setLoopRegion).mockReturnValue(true);
    vi.mocked(setLoopEnabled).mockReturnValue(true);
    vi.mocked(seekPlayhead).mockResolvedValue(true);
    vi.mocked(executePlayheadSeek).mockResolvedValue(true);
});

describe('handleNavigateSection', () => {
    it('uses the captured gesture beat when the playing transport store snapshot is stale', async () => {
        expect(transportStore.value).toMatchObject({ isPlaying: true, playheadPosition: 0 });
        atPlayhead(20);

        await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction: 'next' } });

        expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(32);
        expect(captureGestureBeat).toHaveBeenCalledTimes(1);
    });

    it.each([
        { playhead: 0, direction: 'next' as const, target: 4 },
        { playhead: 5, direction: 'next' as const, target: 16 },
        { playhead: 4, direction: 'next' as const, target: 16 },
        { playhead: 50, direction: 'next' as const, target: null },
        { playhead: 0, direction: 'previous' as const, target: null },
        { playhead: 4, direction: 'previous' as const, target: null },
        { playhead: 5, direction: 'previous' as const, target: 4 },
        { playhead: 16, direction: 'previous' as const, target: 4 },
        { playhead: 20, direction: 'previous' as const, target: 16 },
        { playhead: 50, direction: 'previous' as const, target: 32 },
    ])('moves $direction from playhead $playhead in musical order', async ({ playhead, direction, target }) => {
        atPlayhead(playhead);

        await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction } });

        if (target === null) {
            expect(seekPlayhead).not.toHaveBeenCalled();
        } else {
            expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(target);
        }
        expect(setPlayback).not.toHaveBeenCalled();
        expect(setLoopRegion).not.toHaveBeenCalled();
    });

    it('does nothing when the project has no sections', async () => {
        withSections([]);

        await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction: 'next' } });

        expect(readMusicalRange).not.toHaveBeenCalled();
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it('steps back through preceding sections on repeated presses while playing', async () => {
        for (const [playhead, expected] of [
            [35, 32],
            [32.1, 16],
            [16.1, 4],
            [4.1, 4],
        ] as const) {
            vi.mocked(seekPlayhead).mockClear();
            atPlayhead(playhead);

            await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction: 'previous' } });

            expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(expected);
        }
    });

    it.each([
        { tempo: 120, playhead: 17.99, target: 4 },
        { tempo: 120, playhead: 18, target: 16 },
        { tempo: 240, playhead: 35, target: 16 },
        { tempo: 240, playhead: 36, target: 32 },
        { tempo: 60, playhead: 32.9, target: 16 },
        { tempo: 60, playhead: 33.5, target: 32 },
    ])(
        'measures the previous-section grace window in seconds at $tempo BPM from beat $playhead',
        async ({ tempo, playhead, target }) => {
            withTransport({ isPlaying: true, tempo, playheadPosition: 0 });
            atPlayhead(playhead);

            await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction: 'previous' } });

            expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(target);
        }
    );

    it.each([
        { playhead: 17.5, target: 4 },
        { playhead: 17.85, target: 16 },
        { playhead: 18, target: 16 },
    ])(
        'integrates a linear tempo ramp for the previous-section grace window from beat $playhead',
        async ({ playhead, target }) => {
            withTempoChanges([
                { id: 'ramp-start', beat: 16, tempo: 60, curve: 'linear' },
                { id: 'ramp-end', beat: 18, tempo: 180, curve: 'instant' },
            ]);
            atPlayhead(playhead);

            await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction: 'previous' } });

            expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(target);
        }
    );

    it('restarts the current section immediately after its start when transport is stopped', async () => {
        withTransport({ isPlaying: false, tempo: 120, playheadPosition: 32.1 });
        atPlayhead(32.1);

        await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction: 'previous' } });

        expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(32);
    });

    it('steps back only one section even when sections are shorter than the grace window', async () => {
        withSections([
            section('first', 'First', 0, 1),
            section('second', 'Second', 1, 2),
            section('third', 'Third', 2, 10),
        ]);
        atPlayhead(2.1);

        await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction: 'previous' } });

        expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(1);
    });

    it('skips duplicate section starts when stepping back within the grace window', async () => {
        withSections([
            section('intro', 'Intro', 4, 12),
            section('verse-a', 'Verse A', 16, 20),
            section('verse-b', 'Verse B', 16, 28),
        ]);
        atPlayhead(16.1);

        await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction: 'previous' } });

        expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(4);
    });

    it('restarts the current section when no transport snapshot is available', async () => {
        withTransport(null);
        atPlayhead(32.1);

        await handleNavigateSection.execute({ type: 'navigateSection', payload: { direction: 'previous' } });

        expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(32);
    });

    it('is runtime-only and never enters project undo history', () => {
        expect(handleNavigateSection.undoable).toBe(false);
        expect(handleNavigateSection.executionKind).toBe('runtime');
    });
});

describe('handleRehearseSection', () => {
    it.each([
        { loop: false, label: 'Play Section' },
        { loop: true, label: 'Loop Section' },
    ])('$label uses exact live boundaries and existing transport owners', async ({ loop }) => {
        withSections([section('picked', 'Picked', 4.5, 12.75)]);

        const execution = handleRehearseSection.execute({
            type: 'rehearseSection',
            payload: { sectionId: 'picked', loop },
        });
        if (!execution || execution instanceof Promise || !execution.afterRuntimeExecution) {
            throw new Error('Expected rehearsal runtime completion');
        }
        await execution.afterRuntimeExecution();

        expect(readMusicalRange).toHaveBeenCalledWith({ range: { startBeat: 4.5, endBeat: 12.75 } });
        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(4.5, 12.75, loop);
        if (loop) {
            expect(setLoopEnabled).not.toHaveBeenCalled();
        } else {
            expect(setLoopEnabled).toHaveBeenCalledExactlyOnceWith(false);
            expect(vi.mocked(setLoopRegion).mock.invocationCallOrder[0]!).toBeLessThan(
                vi.mocked(setLoopEnabled).mock.invocationCallOrder[0]!
            );
            expect(vi.mocked(setLoopEnabled).mock.invocationCallOrder[0]!).toBeLessThan(
                vi.mocked(executePlayheadSeek).mock.invocationCallOrder[0]!
            );
        }
        expect(executePlayheadSeek).toHaveBeenCalledExactlyOnceWith(4.5);
        expect(setPlayback).toHaveBeenCalledExactlyOnceWith(true);
        expect(vi.mocked(setLoopRegion).mock.invocationCallOrder[0]!).toBeLessThan(
            vi.mocked(executePlayheadSeek).mock.invocationCallOrder[0]!
        );
        expect(vi.mocked(executePlayheadSeek).mock.invocationCallOrder[0]!).toBeLessThan(
            vi.mocked(setPlayback).mock.invocationCallOrder[0]!
        );
    });

    it('does not seek or play when disabling the loop cannot be written', () => {
        vi.mocked(setLoopEnabled).mockReturnValue(false);

        const execution = handleRehearseSection.execute({
            type: 'rehearseSection',
            payload: { sectionId: 'chorus', loop: false },
        });

        expect(execution).toEqual({ status: 'written' });
        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(32, 48, false);
        expect(setLoopEnabled).toHaveBeenCalledExactlyOnceWith(false);
        expect(executePlayheadSeek).not.toHaveBeenCalled();
        expect(setPlayback).not.toHaveBeenCalled();
    });

    it('waits for the seek and quietly declines playback when a newer transport intent owns it', async () => {
        let finishSeek: ((committed: boolean) => void) | undefined;
        vi.mocked(executePlayheadSeek).mockImplementationOnce(
            () =>
                new Promise<boolean>((resolve) => {
                    finishSeek = resolve;
                })
        );

        const execution = handleRehearseSection.execute({
            type: 'rehearseSection',
            payload: { sectionId: 'chorus', loop: true },
        });
        if (!execution || execution instanceof Promise || !execution.afterRuntimeExecution || !finishSeek) {
            throw new Error('Expected pending rehearsal seek');
        }
        expect(setPlayback).not.toHaveBeenCalled();
        finishSeek(false);
        await expect(execution.afterRuntimeExecution()).resolves.toBeUndefined();

        expect(executePlayheadSeek).toHaveBeenCalledExactlyOnceWith(32);
        expect(setPlayback).not.toHaveBeenCalled();
    });

    it('reports no write and does not seek or play when the section range is invalid', () => {
        withSections([section('invalid', 'Invalid', 12, 4)]);

        expect(
            handleRehearseSection.execute({ type: 'rehearseSection', payload: { sectionId: 'invalid', loop: true } })
        ).toEqual({ status: 'no-write' });

        expect(setLoopRegion).not.toHaveBeenCalled();
        expect(executePlayheadSeek).not.toHaveBeenCalled();
        expect(setPlayback).not.toHaveBeenCalled();
    });

    it('reports no write and does not seek or play when the loop region cannot be written', () => {
        vi.mocked(setLoopRegion).mockReturnValue(false);

        expect(
            handleRehearseSection.execute({ type: 'rehearseSection', payload: { sectionId: 'chorus', loop: false } })
        ).toEqual({ status: 'no-write' });

        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(32, 48, false);
        expect(setLoopEnabled).not.toHaveBeenCalled();
        expect(executePlayheadSeek).not.toHaveBeenCalled();
        expect(setPlayback).not.toHaveBeenCalled();
    });

    it('re-resolves the section ID after an edit instead of reusing a context-menu range', async () => {
        const original = section('picked', 'Picked', 4, 12);
        const edited = { ...original, startBeat: 8.25, endBeat: 20.5 };
        withSections([edited]);

        const execution = handleRehearseSection.execute({
            type: 'rehearseSection',
            payload: { sectionId: original.id, loop: true },
        });
        if (!execution || execution instanceof Promise || !execution.afterRuntimeExecution) {
            throw new Error('Expected rehearsal runtime completion');
        }
        await execution.afterRuntimeExecution();

        expect(setLoopRegion).toHaveBeenCalledWith(8.25, 20.5, true);
        expect(setLoopRegion).not.toHaveBeenCalledWith(4, 12, true);
    });

    it('does nothing when the selected section no longer exists', () => {
        withSections([]);

        const execution = handleRehearseSection.execute({
            type: 'rehearseSection',
            payload: { sectionId: 'deleted', loop: true },
        });

        expect(execution).toEqual({ status: 'no-write' });
        expect(readMusicalRange).not.toHaveBeenCalled();
        expect(setLoopRegion).not.toHaveBeenCalled();
        expect(executePlayheadSeek).not.toHaveBeenCalled();
        expect(setPlayback).not.toHaveBeenCalled();
    });

    it('is runtime-only and never enters project undo history', () => {
        expect(handleRehearseSection.undoable).toBe(false);
        expect(handleRehearseSection.executionKind).toBe('runtime');
    });
});
