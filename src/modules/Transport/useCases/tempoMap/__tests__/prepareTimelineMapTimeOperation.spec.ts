import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getTempoAtBeat } from '../../../models/TempoMap';
import { getBarBeatAtPosition } from '../../../models/TimeSignatureMap';

import type { TempoChange, TempoMapStoreState } from '../../../stores/tempoMapStore';
import type { TimeSignatureChange, TimeSignatureMapStoreState } from '../../../stores/timeSignatureMapStore';

vi.mock('../../../stores/tempoMapStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../stores/tempoMapStore')>();
    const { createStore } = await import('#/infra/store/createStore');

    return { ...actual, tempoMapStore: createStore() };
});

vi.mock('../../../stores/timeSignatureMapStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../stores/timeSignatureMapStore')>();
    const { createStore } = await import('#/infra/store/createStore');

    return { ...actual, timeSignatureMapStore: createStore() };
});

const { tempoMapStore } = await import('../../../stores/tempoMapStore');
const { timeSignatureMapStore } = await import('../../../stores/timeSignatureMapStore');
const { prepareTimelineMapTimeOperation } = await import('../prepareTimelineMapTimeOperation');
const { prepareTimelineMapStateRestore } = await import('../prepareTimelineMapStateRestore');

type PrepareInput = Parameters<typeof prepareTimelineMapTimeOperation>[0];
type TimelineMapTimeOperation = PrepareInput['operation'];

type StoreObservation = {
    tempo: TempoMapStoreState | null;
    timeSignature: TimeSignatureMapStoreState | null;
};

const unsubscribers: Array<() => void> = [];

function tempoChange(id: string, beat: number, tempo = 120): TempoChange {
    return { id, beat, tempo, curve: 'instant' };
}

function timeSignatureChange(id: string, beat: number, numerator = 4): TimeSignatureChange {
    return { id, beat, numerator, denominator: 4 };
}

function tempoState(changes: TempoChange[]): TempoMapStoreState {
    return { changes };
}

function timeSignatureState(changes: TimeSignatureChange[]): TimeSignatureMapStoreState {
    return { changes };
}

function setStoreStates(tempo: TempoMapStoreState | null, timeSignature: TimeSignatureMapStoreState | null): void {
    tempoMapStore.set(tempo);
    timeSignatureMapStore.set(timeSignature);
}

function observeBothStores(): StoreObservation[] {
    const observations: StoreObservation[] = [];
    function observe(): void {
        observations.push({
            tempo: tempoMapStore.value,
            timeSignature: timeSignatureMapStore.value,
        });
    }

    unsubscribers.push(tempoMapStore.subscribe(observe));
    unsubscribers.push(timeSignatureMapStore.subscribe(observe));
    return observations;
}

function expectClosedWithoutWrite(
    operation: TimelineMapTimeOperation
): ReturnType<typeof prepareTimelineMapTimeOperation> {
    const capturedTempo = tempoMapStore.value;
    const capturedTimeSignature = timeSignatureMapStore.value;
    const tempoSet = vi.spyOn(tempoMapStore, 'set');
    const timeSignatureSet = vi.spyOn(timeSignatureMapStore, 'set');

    const transaction = prepareTimelineMapTimeOperation({ operation });

    expect(transaction.hasChanges).toBe(false);
    expect(transaction.inversePlan).toBeNull();
    expect(transaction.apply()).toBe(false);
    expect(transaction.revert()).toBe(false);
    expect(tempoMapStore.value).toBe(capturedTempo);
    expect(timeSignatureMapStore.value).toBe(capturedTimeSignature);
    expect(tempoSet).not.toHaveBeenCalled();
    expect(timeSignatureSet).not.toHaveBeenCalled();
    return transaction;
}

describe('prepareTimelineMapTimeOperation', () => {
    beforeEach(() => {
        setStoreStates(tempoState([]), timeSignatureState([]));
    });

    afterEach(() => {
        for (const unsubscribe of unsubscribers) {
            unsubscribe();
        }
        unsubscribers.length = 0;
        vi.restoreAllMocks();
    });

    it('prepares without effects and inserts time into both maps with exact boundary parity', () => {
        const tempoBefore = tempoChange('tempo-before', 3, 110);
        const tempoAt = tempoChange('tempo-at', 4, 120);
        const tempoAfter = tempoChange('tempo-after', 6, 130);
        const signatureBefore = timeSignatureChange('signature-before', 3, 3);
        const signatureAt = timeSignatureChange('signature-at', 4, 5);
        const signatureAfter = timeSignatureChange('signature-after', 6, 7);
        const capturedTempo = tempoState([tempoBefore, tempoAt, tempoAfter]);
        const capturedTimeSignature = timeSignatureState([signatureBefore, signatureAt, signatureAfter]);
        setStoreStates(capturedTempo, capturedTimeSignature);
        const tempoSet = vi.spyOn(tempoMapStore, 'set');
        const timeSignatureSet = vi.spyOn(timeSignatureMapStore, 'set');

        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });

        expect(transaction.status).toBe('ready');
        expect(transaction.hasChanges).toBe(true);
        expect(tempoMapStore.value).toBe(capturedTempo);
        expect(timeSignatureMapStore.value).toBe(capturedTimeSignature);
        expect(tempoSet).not.toHaveBeenCalled();
        expect(timeSignatureSet).not.toHaveBeenCalled();

        expect(transaction.apply()).toBe(true);
        expect(tempoMapStore.value?.changes.map(({ id, beat }) => [id, beat])).toEqual([
            ['tempo-before', 3],
            ['tempo-at', 6],
            ['tempo-after', 8],
        ]);
        expect(timeSignatureMapStore.value?.changes.map(({ id, beat }) => [id, beat])).toEqual([
            ['signature-before', 3],
            ['signature-at', 6],
            ['signature-after', 8],
        ]);
        expect(tempoMapStore.value?.changes[0]).toBe(tempoBefore);
        expect(tempoMapStore.value?.changes[1]).not.toBe(tempoAt);
        expect(timeSignatureMapStore.value?.changes[0]).toBe(signatureBefore);
        expect(timeSignatureMapStore.value?.changes[1]).not.toBe(signatureAt);
        expect(tempoSet).toHaveBeenCalledOnce();
        expect(timeSignatureSet).toHaveBeenCalledOnce();
    });

    it('deletes the characterized half-open range from both maps while preserving order and identity', () => {
        const tempoBefore = tempoChange('tempo-before', 2, 110);
        const tempoEnd = tempoChange('tempo-end', 6, 130);
        const signatureBefore = timeSignatureChange('signature-before', 2, 3);
        const signatureEnd = timeSignatureChange('signature-end', 6, 6);
        setStoreStates(
            tempoState([
                tempoBefore,
                tempoChange('tempo-at', 3),
                tempoChange('tempo-inside', 4, 125),
                tempoEnd,
                tempoChange('tempo-after', 8, 140),
            ]),
            timeSignatureState([
                signatureBefore,
                timeSignatureChange('signature-at', 3),
                timeSignatureChange('signature-inside', 4, 5),
                signatureEnd,
                timeSignatureChange('signature-after', 8, 7),
            ])
        );

        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'delete', startBeat: 3, endBeat: 6 },
        });

        expect(transaction.apply()).toBe(true);
        expect(tempoMapStore.value?.changes.map(({ id, beat }) => [id, beat])).toEqual([
            ['tempo-before', 2],
            ['tempo-end', 3],
            ['tempo-after', 5],
        ]);
        expect(timeSignatureMapStore.value?.changes.map(({ id, beat }) => [id, beat])).toEqual([
            ['signature-before', 2],
            ['signature-end', 3],
            ['signature-after', 5],
        ]);
        expect(tempoMapStore.value?.changes[0]).toBe(tempoBefore);
        expect(tempoMapStore.value?.changes[1]).not.toBe(tempoEnd);
        expect(timeSignatureMapStore.value?.changes[0]).toBe(signatureBefore);
        expect(timeSignatureMapStore.value?.changes[1]).not.toBe(signatureEnd);
    });

    describe('delete carries the tempo and meter in force at the span end forward to its start', () => {
        function deleteTime(startBeat: number, endBeat: number): void {
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'delete', startBeat, endBeat },
            });
            expect(transaction.status).toBe('ready');
            expect(transaction.apply()).toBe(true);
        }

        // The bar number differs after a cut that removes whole bars; the position inside the bar must not.
        function positionInBar(changes: TimeSignatureChange[], beat: number): { beat: number; tick: number } {
            const { beat: beatInBar, tick } = getBarBeatAtPosition(changes, beat, 4, 4);
            return { beat: beatInBar, tick };
        }

        function tempoEvents(): Array<[number, number]> {
            return (tempoMapStore.value?.changes ?? []).map(({ beat, tempo }) => [beat, tempo]);
        }

        function meterEvents(): Array<[number, number]> {
            return (timeSignatureMapStore.value?.changes ?? []).map(({ beat, numerator }) => [beat, numerator]);
        }

        it('inserts the tempo of a change inside the span at the span start, so later material keeps it', () => {
            setStoreStates(tempoState([tempoChange('a', 0, 120), tempoChange('b', 10, 60)]), timeSignatureState([]));

            deleteTime(9.5, 10.5);

            expect(tempoEvents()).toEqual([
                [0, 120],
                [9.5, 60],
            ]);
        });

        it('opens the carried meter where the first old downbeat lands, so material after the cut keeps its bars', () => {
            const capturedMeters = [timeSignatureChange('a', 0, 4), timeSignatureChange('b', 10, 3)];
            setStoreStates(tempoState([]), timeSignatureState(capturedMeters));

            deleteTime(9.5, 10.5);

            expect(meterEvents()).toEqual([
                [0, 4],
                [12, 3],
            ]);
            const after = timeSignatureMapStore.value?.changes ?? [];
            for (const [oldBeat, newBeat] of [
                [13, 12],
                [16, 15],
            ] as const) {
                const position = positionInBar(after, newBeat);
                expect(position).toEqual(positionInBar(capturedMeters, oldBeat));
                expect(position).toEqual({ beat: 1, tick: 0 });
            }
        });

        it('opens the carried meter on the span start when the span ends exactly on an old downbeat', () => {
            const capturedMeters = [timeSignatureChange('a', 0, 4), timeSignatureChange('b', 10, 3)];
            setStoreStates(tempoState([]), timeSignatureState(capturedMeters));

            deleteTime(8, 13);

            expect(meterEvents()).toEqual([
                [0, 4],
                [8, 3],
            ]);
            const after = timeSignatureMapStore.value?.changes ?? [];
            for (const [oldBeat, newBeat] of [
                [13, 8],
                [16, 11],
            ] as const) {
                expect(positionInBar(after, newBeat)).toEqual(positionInBar(capturedMeters, oldBeat));
            }
        });

        it('gives beat 0 the tempo in force at the span end when the span starts at 0', () => {
            setStoreStates(tempoState([tempoChange('a', 0, 120), tempoChange('b', 10, 60)]), timeSignatureState([]));

            deleteTime(0, 8);

            expect(tempoEvents()).toEqual([
                [0, 120],
                [2, 60],
            ]);
        });

        it('gives beat 0 the meter in force at the span end when the span starts at 0', () => {
            setStoreStates(
                tempoState([]),
                timeSignatureState([timeSignatureChange('a', 0, 4), timeSignatureChange('b', 10, 3)])
            );

            deleteTime(0, 8);

            expect(meterEvents()).toEqual([
                [0, 4],
                [2, 3],
            ]);
        });

        it('keeps the governing tempo when the only change lies inside a span that starts at 0', () => {
            setStoreStates(
                tempoState([tempoChange('a', 2, 100)]),
                timeSignatureState([timeSignatureChange('m', 2, 3)])
            );

            deleteTime(0, 8);

            expect(tempoEvents()).toEqual([[0, 100]]);
            expect(meterEvents()).toEqual([[0, 3]]);
        });

        it('keeps the first change governing the lead-in when the span removes it', () => {
            setStoreStates(tempoState([tempoChange('a', 5, 100), tempoChange('b', 10, 60)]), timeSignatureState([]));

            deleteTime(4, 8);

            expect(tempoEvents()).toEqual([
                [4, 100],
                [6, 60],
            ]);
        });

        it('carries the last of several changes inside the span', () => {
            setStoreStates(
                tempoState([
                    tempoChange('a', 0, 100),
                    tempoChange('b', 3, 110),
                    tempoChange('c', 4, 120),
                    tempoChange('d', 5, 130),
                    tempoChange('e', 12, 90),
                ]),
                timeSignatureState([
                    timeSignatureChange('m-a', 0, 4),
                    timeSignatureChange('m-b', 3, 5),
                    timeSignatureChange('m-c', 4, 6),
                    timeSignatureChange('m-d', 5, 7),
                    timeSignatureChange('m-e', 12, 3),
                ])
            );

            deleteTime(3.5, 6);

            expect(tempoEvents()).toEqual([
                [0, 100],
                [3, 110],
                [3.5, 130],
                [9.5, 90],
            ]);
            expect(meterEvents()).toEqual([
                [0, 4],
                [3, 5],
                [3.5, 7],
                [9.5, 3],
            ]);
        });

        it('adds no duplicate when the span ends exactly on a change', () => {
            setStoreStates(
                tempoState([tempoChange('a', 0, 120), tempoChange('b', 6, 90)]),
                timeSignatureState([timeSignatureChange('m-a', 0, 4), timeSignatureChange('m-b', 6, 3)])
            );

            deleteTime(4, 6);

            expect(tempoEvents()).toEqual([
                [0, 120],
                [4, 90],
            ]);
            expect(meterEvents()).toEqual([
                [0, 4],
                [4, 3],
            ]);
            expect(tempoMapStore.value?.changes[1]?.id).toBe('b');
            expect(timeSignatureMapStore.value?.changes[1]?.id).toBe('m-b');
        });

        it('adds nothing when the value in force at the span end already holds before its start', () => {
            setStoreStates(
                tempoState([tempoChange('a', 0, 120), tempoChange('b', 5, 90), tempoChange('c', 8, 120)]),
                timeSignatureState([
                    timeSignatureChange('m-a', 0, 4),
                    timeSignatureChange('m-b', 5, 3),
                    timeSignatureChange('m-c', 8, 4),
                ])
            );

            deleteTime(4, 12);

            expect(tempoEvents()).toEqual([[0, 120]]);
            expect(meterEvents()).toEqual([[0, 4]]);
        });

        it('re-opens the same meter where an old downbeat lands when the cut would shift the bar phase', () => {
            const capturedMeters = [
                timeSignatureChange('m-a', 0, 4),
                timeSignatureChange('m-b', 5, 3),
                timeSignatureChange('m-c', 7, 4),
            ];
            setStoreStates(tempoState([]), timeSignatureState(capturedMeters));

            deleteTime(4, 8);

            expect(meterEvents()).toEqual([
                [0, 4],
                [7, 4],
            ]);
            const after = timeSignatureMapStore.value?.changes ?? [];
            expect(positionInBar(after, 7)).toEqual(positionInBar(capturedMeters, 11));
        });

        it('keeps the tempo ramp in motion when the value at the span end matches the value before its start', () => {
            setStoreStates(
                tempoState([
                    tempoChange('a', 0, 120),
                    { id: 'b', beat: 5, tempo: 100, curve: 'linear' },
                    tempoChange('c', 10, 200),
                ]),
                timeSignatureState([])
            );

            deleteTime(4, 6);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [0, 120, 'instant'],
                [4, 120, 'linear'],
                [8, 200, 'instant'],
            ]);
            expect([4, 5, 6, 7].map((beat) => getTempoAtBeat(after, beat, 120))).toEqual([120, 140, 160, 180]);
        });

        it('keeps the slope before the cut and steps to the ramp value reached at the span end', () => {
            setStoreStates(
                tempoState([
                    { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                    { id: 'b', beat: 10, tempo: 200, curve: 'instant' },
                ]),
                timeSignatureState([])
            );

            deleteTime(4, 6);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [0, 100, 'linear'],
                [4, 140, 'instant'],
                [4, 160, 'linear'],
                [8, 200, 'instant'],
            ]);
            expect([2, 4, 6].map((beat) => getTempoAtBeat(after, beat, 120))).toEqual([120, 160, 180]);
        });

        it('never reads a narrow ramp past its own target when the target sits within tolerance before the cut', () => {
            setStoreStates(
                tempoState([{ id: 'a', beat: 5, tempo: 40, curve: 'linear' }, tempoChange('b', 5.0000002, 210)]),
                timeSignatureState([])
            );

            deleteTime(5.0000011, 6);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [5, 40, 'linear'],
                [5.0000011, 210, 'instant'],
            ]);
        });

        it('lands the change that follows a non-dyadic cut exactly on the span start, after the ramp arrival', () => {
            setStoreStates(
                tempoState([
                    { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                    { id: 'b', beat: 2, tempo: 200, curve: 'instant' },
                ]),
                timeSignatureState([])
            );

            deleteTime(1 / 3, 2);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ id, beat }) => [id, beat])).toEqual([
                ['a', 0],
                [expect.any(String), 1 / 3],
                ['b', 1 / 3],
            ]);
            expect(after[1]?.tempo).toBeCloseTo(116.6667, 3);
            expect(getTempoAtBeat(after, 0.2, 120)).toBeCloseTo(110, 9);
            expect(getTempoAtBeat(after, 1, 120)).toBe(200);
        });

        it('lands a change three beats past a non-dyadic cut start exactly on the start', () => {
            setStoreStates(
                tempoState([
                    { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                    { id: 'b', beat: 3, tempo: 200, curve: 'instant' },
                ]),
                timeSignatureState([])
            );

            deleteTime(1 / 3, 3);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ id, beat }) => [id, beat])).toEqual([
                ['a', 0],
                [expect.any(String), 1 / 3],
                ['b', 1 / 3],
            ]);
        });

        it('keeps the slope before the cut and steps to the held tempo when a change inside the span follows the ramp', () => {
            setStoreStates(
                tempoState([
                    { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                    tempoChange('b', 5, 150),
                    tempoChange('c', 10, 200),
                ]),
                timeSignatureState([])
            );

            deleteTime(4, 6);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [0, 100, 'linear'],
                [4, 140, 'instant'],
                [4, 150, 'instant'],
                [8, 200, 'instant'],
            ]);
            expect(getTempoAtBeat(after, 2, 120)).toBe(120);
            expect([4, 5, 6, 7].map((beat) => getTempoAtBeat(after, beat, 120))).toEqual([150, 150, 150, 150]);
        });

        it('lands the arrival before the shifted change already on the span start', () => {
            setStoreStates(
                tempoState([
                    { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                    { id: 'b', beat: 6, tempo: 200, curve: 'instant' },
                ]),
                timeSignatureState([])
            );

            deleteTime(4, 6);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ id }) => id)).toEqual(['a', expect.stringMatching(/^tempo-/), 'b']);
            expect(after.map(({ beat, curve }) => [beat, curve])).toEqual([
                [0, 'linear'],
                [4, 'instant'],
                [4, 'instant'],
            ]);
            expect(after[1]?.tempo).toBeCloseTo(166.6667, 3);
            expect(after[2]?.tempo).toBe(200);
            expect(getTempoAtBeat(after, 2, 120)).toBeCloseTo(133.3333, 3);
            expect(getTempoAtBeat(after, 4, 120)).toBe(200);
        });

        it('adds no arrival when the ramp ends before the span', () => {
            setStoreStates(
                tempoState([
                    { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                    tempoChange('b', 2, 140),
                    tempoChange('c', 10, 200),
                ]),
                timeSignatureState([])
            );

            deleteTime(4, 6);

            expect(tempoEvents()).toEqual([
                [0, 100],
                [2, 140],
                [8, 200],
            ]);
        });

        it('adds no arrival when the first change on the span start already holds the value reached', () => {
            setStoreStates(
                tempoState([{ id: 'a', beat: 0, tempo: 100, curve: 'linear' }, tempoChange('b', 10, 100)]),
                timeSignatureState([])
            );

            deleteTime(4, 6);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [0, 100, 'linear'],
                [4, 100, 'linear'],
                [8, 100, 'instant'],
            ]);
        });

        it('adds no arrival after an instant change', () => {
            setStoreStates(tempoState([tempoChange('a', 0, 100), tempoChange('b', 10, 200)]), timeSignatureState([]));

            deleteTime(4, 12);

            expect(tempoEvents()).toEqual([
                [0, 100],
                [4, 200],
            ]);
        });

        it('chains a second cut across a ramp that already holds an arrival pair', () => {
            setStoreStates(
                tempoState([
                    { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                    { id: 'b', beat: 10, tempo: 200, curve: 'instant' },
                ]),
                timeSignatureState([])
            );
            deleteTime(4, 6);
            const first = tempoMapStore.value?.changes ?? [];

            deleteTime(2, 3);

            const after = tempoMapStore.value?.changes ?? [];
            // Beats before the second cut read as before; beats after it read as
            // the first map did one beat later.
            for (const beat of [0, 1, 1.9]) {
                expect(getTempoAtBeat(after, beat, 120)).toBeCloseTo(getTempoAtBeat(first, beat, 120), 9);
            }
            for (const beat of [2, 2.5, 3.5]) {
                expect(getTempoAtBeat(after, beat, 120)).toBeCloseTo(getTempoAtBeat(first, beat + 1, 120), 9);
            }
        });

        it('keeps the lead-in tempo when the span removes the first change', () => {
            setStoreStates(
                tempoState([tempoChange('a', 4, 100), tempoChange('b', 5, 80), tempoChange('c', 12, 140)]),
                timeSignatureState([])
            );

            deleteTime(2, 6);

            expect(tempoEvents()).toEqual([
                [0, 100],
                [2, 80],
                [8, 140],
            ]);
        });

        it('carries the span-end tempo past a kept lead-in that would otherwise read at the span start', () => {
            setStoreStates(
                tempoState([tempoChange('a', 4, 80), tempoChange('b', 6, 180), tempoChange('c', 10, 180)]),
                timeSignatureState([])
            );

            deleteTime(2, 8);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ beat, tempo }) => [beat, tempo])).toEqual([
                [0, 80],
                [2, 180],
                [4, 180],
            ]);
            expect([0, 1, 2, 3].map((beat) => getTempoAtBeat(after, beat, 120))).toEqual([80, 80, 180, 180]);
        });

        it('carries the span-end tempo past a kept lead-in when a ramp follows the cut', () => {
            setStoreStates(
                tempoState([
                    tempoChange('a', 4, 80),
                    tempoChange('b', 6, 180),
                    { id: 'c', beat: 10, tempo: 180, curve: 'linear' },
                    tempoChange('d', 14, 120),
                ]),
                timeSignatureState([])
            );

            deleteTime(2, 8);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [0, 80, 'instant'],
                [2, 180, 'instant'],
                [4, 180, 'linear'],
                [8, 120, 'instant'],
            ]);
            expect([2, 3].map((beat) => getTempoAtBeat(after, beat, 120))).toEqual([180, 180]);
        });

        it('keeps the lead-in tempo when the change at the span end becomes the first change', () => {
            setStoreStates(tempoState([tempoChange('a', 4, 100), tempoChange('b', 6, 80)]), timeSignatureState([]));

            deleteTime(2, 6);

            expect(tempoEvents()).toEqual([
                [0, 100],
                [2, 80],
            ]);
        });

        it('treats a change a float step before the span start as a change on it', () => {
            const ramps = (): TempoChange[] => [
                { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                { id: 'b', beat: 4, tempo: 150, curve: 'linear' },
                { id: 'c', beat: 10, tempo: 200, curve: 'instant' },
            ];
            setStoreStates(tempoState(ramps()), timeSignatureState([]));
            deleteTime(4, 6);
            const exact = tempoMapStore.value?.changes ?? [];

            const startBeat = 4 + 1e-9;
            setStoreStates(tempoState(ramps()), timeSignatureState([]));
            deleteTime(startBeat, 6);
            const nearby = tempoMapStore.value?.changes ?? [];

            // The change at 4 is on the cut, so the result is the exact cut's, made at
            // the user's own start and shifted by the user's own span. The ramp from 0
            // has reached its target a float step before that start and never reads past it.
            expect(nearby.map(({ curve }) => curve)).toEqual(exact.map(({ curve }) => curve));
            expect(nearby.map(({ tempo }) => tempo)).toEqual(exact.map(({ tempo }) => tempo));
            expect(nearby[1]?.tempo).toBe(150);
            expect(nearby.map(({ beat }) => beat)).toEqual([0, startBeat, startBeat, 10 - (6 - startBeat)]);
            // Material before the cut keeps its tempo, up to the ramp now reaching 150 a
            // float step later than it did: its slope changes by 1e-9 / 4 of itself.
            for (const beat of [1, 2, 3.5]) {
                expect(getTempoAtBeat(nearby, beat, 120)).toBeCloseTo(getTempoAtBeat(ramps(), beat, 120), 7);
            }
            // Material after the cut keeps the tempo it had before it.
            for (const oldBeat of [7, 8, 9]) {
                expect(getTempoAtBeat(nearby, oldBeat - (6 - startBeat), 120)).toBeCloseTo(
                    getTempoAtBeat(ramps(), oldBeat, 120),
                    9
                );
            }
        });

        it('keeps later downbeats where they were when a carried meter sits a float step before the next span start', () => {
            deleteTime(3, 23 / 3);
            deleteTime(10 / 3, 5.4);

            // The first cut leaves its carried change a float step below 10/3, where the second cut starts.
            const after = timeSignatureMapStore.value?.changes ?? [];
            expect(meterEvents()).toHaveLength(1);
            expect(meterEvents()[0]?.[0]).toBeCloseTo(79 / 15, 9);
            for (const downbeat of [79 / 15, 139 / 15]) {
                expect(positionInBar(after, downbeat)).toEqual({ beat: 1, tick: 0 });
            }
        });

        it('removes both of two changes a float step apart when the start sits within tolerance of both', () => {
            const stepBelowFour = 3.999999999999991;
            setStoreStates(
                tempoState([
                    tempoChange('a', 0, 120),
                    tempoChange('b', stepBelowFour, 200),
                    tempoChange('c', 4, 100),
                    tempoChange('d', 8, 150),
                ]),
                timeSignatureState([])
            );

            // 4.0000005 is a hair nearer 4 than the change below it, yet both sit on one beat.
            deleteTime(4.0000005, 6);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ id, beat, tempo }) => [id, beat, tempo])).toEqual([
                ['a', 0, 120],
                [expect.stringMatching(/^tempo-/), 4.0000005, 100],
                ['d', 8 - (6 - 4.0000005), 150],
            ]);
            expect(getTempoAtBeat(after, 3.9999, 120)).toBe(120);
            expect(getTempoAtBeat(after, 4.0000005, 120)).toBe(100);
            expect(getTempoAtBeat(after, 5.5, 120)).toBe(100);
        });

        it('cuts both maps by one span when a bound is within tolerance of a change in only one of them', () => {
            setStoreStates(
                tempoState([tempoChange('t0', 0, 120), tempoChange('t4', 4, 100), tempoChange('t10', 10, 150)]),
                timeSignatureState([
                    timeSignatureChange('m0', 0, 4),
                    timeSignatureChange('m4', 4.0000003, 3),
                    timeSignatureChange('m10', 10, 5),
                ])
            );

            // The tempo map has a change 7e-7 from the start and the meter map one 4e-7 from it.
            deleteTime(4.0000007, 6);

            // Both shift by the span the content does, whichever map has a change near the bound.
            const contentShift = 6 - 4.0000007;
            const tempoShifted = (tempoMapStore.value?.changes ?? []).find(({ id }) => id === 't10');
            const meterShifted = (timeSignatureMapStore.value?.changes ?? []).find(({ id }) => id === 'm10');
            expect(tempoShifted?.beat).toBe(10 - contentShift);
            expect(meterShifted?.beat).toBe(10 - contentShift);
            expect((tempoMapStore.value?.changes ?? []).map(({ id }) => id)).not.toContain('t4');
            expect((timeSignatureMapStore.value?.changes ?? []).map(({ id }) => id)).not.toContain('m4');
        });

        it('shifts a meter by the content span when the tempo map has a change within tolerance of the end', () => {
            setStoreStates(
                tempoState([tempoChange('t0', 0, 120), tempoChange('t-near', 9 - 9e-7, 100), tempoChange('t9', 9, 90)]),
                timeSignatureState([timeSignatureChange('m0', 0, 3), timeSignatureChange('m21', 21, 4)])
            );

            deleteTime(3, 9);

            // Content at 25 lands at 19; it was a 4/4 downbeat and must still be one.
            const meters = timeSignatureMapStore.value?.changes ?? [];
            expect(meters.map(({ id, beat }) => [id, beat])).toEqual([
                ['m0', 0],
                ['m21', 15],
            ]);
            expect(positionInBar(meters, 19)).toEqual({ beat: 1, tick: 0 });
            // Both tempo changes on the end are on the cut, in their own order.
            const tempos = tempoMapStore.value?.changes ?? [];
            expect(tempos.map(({ id, beat }) => [id, beat])).toEqual([
                ['t0', 0],
                ['t-near', 3],
                ['t9', 3],
            ]);
            expect(getTempoAtBeat(tempos, 4, 120)).toBe(90);
        });

        it('carries the span-end tempo when a kept change sits more than tolerance before the start', () => {
            setStoreStates(
                tempoState([tempoChange('a', 4, 120), tempoChange('b', 4.0000005, 90)]),
                timeSignatureState([])
            );

            deleteTime(4.0000014, 8);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ beat, tempo }) => [beat, tempo])).toEqual([
                [4, 120],
                [4.0000014, 90],
            ]);
            expect(getTempoAtBeat(after, 5, 120)).toBe(90);
        });

        it('carries the span-end meter when a kept meter sits more than tolerance before the start', () => {
            setStoreStates(
                tempoState([]),
                timeSignatureState([
                    timeSignatureChange('a', 4, 3),
                    { id: 'b', beat: 4.0000005, numerator: 5, denominator: 4 },
                ])
            );

            deleteTime(4.0000014, 6);

            const meters = timeSignatureMapStore.value?.changes ?? [];
            expect(meters.map(({ numerator }) => numerator)).toEqual([3, 5]);
            // The 5/4 opens where its old downbeat one bar past 4.0000005 lands, so that content keeps its bar.
            const carried = meters[1]!;
            expect(carried.beat).toBe(4.0000005 + 5 - (6 - 4.0000014));
            expect(positionInBar(meters, carried.beat + 5)).toEqual({ beat: 1, tick: 0 });
        });

        it('carries the span-end tempo past a lead-in kept a sub-tolerance step before the start', () => {
            setStoreStates(
                tempoState([tempoChange('a', 4, 100), tempoChange('b', 5, 80), tempoChange('c', 12, 140)]),
                timeSignatureState([])
            );

            deleteTime(5e-7, 6);

            // The lead-in at 0 is a change within tolerance of the start, yet not on it.
            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ beat, tempo }) => [beat, tempo])).toEqual([
                [0, 100],
                [5e-7, 80],
                [12 - (6 - 5e-7), 140],
            ]);
            expect(getTempoAtBeat(after, 3, 120)).toBe(80);
        });

        it('shifts the changes after a cut by the content span when the end sits just before a change', () => {
            setStoreStates(
                tempoState([
                    tempoChange('t0', 0, 120),
                    tempoChange('t4', 4, 100),
                    tempoChange('t6', 6, 90),
                    tempoChange('t10', 10, 150),
                ]),
                timeSignatureState([])
            );

            deleteTime(4, 5.9999995);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ id, beat }) => [id, beat])).toEqual([
                ['t0', 0],
                ['t6', 4],
                ['t10', 10 - (5.9999995 - 4)],
            ]);
        });

        it('shifts a change within tolerance before the end onto the start as itself, not as a carried copy', () => {
            setStoreStates(
                tempoState([
                    tempoChange('t0', 0, 120),
                    tempoChange('t4', 4, 100),
                    tempoChange('t6', 6, 90),
                    tempoChange('t10', 10, 150),
                ]),
                timeSignatureState([])
            );

            deleteTime(4, 6.0000005);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ id, beat }) => [id, beat])).toEqual([
                ['t0', 0],
                ['t6', 4],
                ['t10', 10 - (6.0000005 - 4)],
            ]);
        });

        it('carries the implied meter of an empty map, so later bars keep their downbeats', () => {
            setStoreStates(tempoState([]), timeSignatureState([]));

            deleteTime(1, 2);

            expect(meterEvents()).toEqual([[3, 4]]);
            const after = timeSignatureMapStore.value?.changes ?? [];
            expect(positionInBar(after, 3)).toEqual(positionInBar([], 4));
            expect(positionInBar(after, 7)).toEqual(positionInBar([], 8));
        });

        it('carries the implied meter in force before the first explicit change', () => {
            const capturedMeters = [timeSignatureChange('a', 10, 3)];
            setStoreStates(tempoState([]), timeSignatureState(capturedMeters));

            deleteTime(1, 2);

            expect(meterEvents()).toEqual([
                [3, 4],
                [9, 3],
            ]);
            const after = timeSignatureMapStore.value?.changes ?? [];
            expect(positionInBar(after, 3)).toEqual(positionInBar(capturedMeters, 4));
        });

        it('opens the carried meter on the span start when an old downbeat lies within tolerance before the end', () => {
            setStoreStates(tempoState([]), timeSignatureState([]));

            deleteTime(1, 8.0000005);

            // The old bar line at 8 is past the cut, so it lands on the start and opens a whole bar there.
            expect(meterEvents()).toEqual([[1, 4]]);
            const after = timeSignatureMapStore.value?.changes ?? [];
            expect(getBarBeatAtPosition(after, 5, 4, 4)).toEqual({ bar: 2, beat: 1, tick: 0 });
            expect(getBarBeatAtPosition(after, 4.9999995, 4, 4)).toMatchObject({ bar: 1, beat: 4 });
        });

        it('carries no implied meter when the cut removes whole bars', () => {
            setStoreStates(tempoState([]), timeSignatureState([]));

            const transaction = expectClosedWithoutWrite({ type: 'delete', startBeat: 1, endBeat: 5 });

            expect(transaction.status).toBe('ready');
        });

        it('falls back to the span start when the first old downbeat lands on the next change', () => {
            setStoreStates(
                tempoState([]),
                timeSignatureState([timeSignatureChange('a', 0, 4), timeSignatureChange('b', 12, 3)])
            );

            deleteTime(9, 10);

            // A later downbeat of 4/4 would sit past the 3/4 change that already opens its own bar.
            expect(meterEvents()).toEqual([
                [0, 4],
                [11, 3],
            ]);
        });

        it('restores the exact previous maps on undo and re-creates the carried maps on redo', () => {
            const capturedTempo = tempoState([tempoChange('a', 0, 120), tempoChange('b', 10, 60)]);
            const capturedTimeSignature = timeSignatureState([
                timeSignatureChange('m-a', 0, 4),
                timeSignatureChange('m-b', 10, 3),
            ]);
            setStoreStates(capturedTempo, capturedTimeSignature);
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'delete', startBeat: 9.5, endBeat: 10.5 },
            });
            const plan = transaction.inversePlan;
            if (!plan) {
                throw new Error('Expected a changed delete to produce an inverse plan');
            }

            expect(transaction.apply()).toBe(true);
            const appliedTempo = tempoMapStore.value;
            const appliedTimeSignature = timeSignatureMapStore.value;
            expect(tempoEvents()).toEqual([
                [0, 120],
                [9.5, 60],
            ]);
            expect(meterEvents()).toEqual([
                [0, 4],
                [12, 3],
            ]);

            const undo = prepareTimelineMapStateRestore(plan);
            expect(undo.apply()).toBe(true);
            expect(tempoMapStore.value).toEqual(capturedTempo);
            expect(timeSignatureMapStore.value).toEqual(capturedTimeSignature);

            const redo = prepareTimelineMapStateRestore({
                version: 1,
                expected: plan.replacement,
                replacement: plan.expected,
            });
            expect(redo.apply()).toBe(true);
            expect(tempoMapStore.value).toEqual(appliedTempo);
            expect(timeSignatureMapStore.value).toEqual(appliedTimeSignature);
        });

        it('restores the exact maps on undo and redo of a cut that leaves two changes on one beat', () => {
            const capturedTempo = tempoState([
                { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                tempoChange('b', 10, 200),
            ]);
            setStoreStates(capturedTempo, timeSignatureState([]));
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'delete', startBeat: 4, endBeat: 6 },
            });
            const plan = transaction.inversePlan;
            if (!plan) {
                throw new Error('Expected a changed delete to produce an inverse plan');
            }

            expect(transaction.apply()).toBe(true);
            const appliedTempo = tempoMapStore.value;
            expect(appliedTempo?.changes.filter((change) => change.beat === 4)).toHaveLength(2);

            expect(prepareTimelineMapStateRestore(plan).apply()).toBe(true);
            expect(tempoMapStore.value).toEqual(capturedTempo);

            const redo = prepareTimelineMapStateRestore({
                version: 1,
                expected: plan.replacement,
                replacement: plan.expected,
            });
            expect(redo.apply()).toBe(true);
            expect(tempoMapStore.value).toEqual(appliedTempo);
        });

        it('reverts the transaction to the exact captured state identities', () => {
            const capturedTempo = tempoState([tempoChange('a', 0, 120), tempoChange('b', 10, 60)]);
            const capturedTimeSignature = timeSignatureState([
                timeSignatureChange('m-a', 0, 4),
                timeSignatureChange('m-b', 10, 3),
            ]);
            setStoreStates(capturedTempo, capturedTimeSignature);
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'delete', startBeat: 9.5, endBeat: 10.5 },
            });

            expect(transaction.apply()).toBe(true);
            expect(transaction.revert()).toBe(true);

            expect(tempoMapStore.value).toBe(capturedTempo);
            expect(timeSignatureMapStore.value).toBe(capturedTimeSignature);
        });
    });

    describe('insert keeps the tempo before the insert point and holds the tempo in force there across the span', () => {
        function insertTime(atBeat: number, durationBeats: number): void {
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'insert', atBeat, durationBeats },
            });
            expect(transaction.status).toBe('ready');
            expect(transaction.apply()).toBe(true);
        }

        function tempoCurveEvents(): Array<[number, number, TempoChange['curve']]> {
            return (tempoMapStore.value?.changes ?? []).map(({ beat, tempo, curve }) => [beat, tempo, curve]);
        }

        function tempoAt(beat: number): number {
            return getTempoAtBeat(tempoMapStore.value?.changes ?? [], beat, 120);
        }

        it('arrives at the insert point on the ramp slope and resumes the ramp after the span', () => {
            setStoreStates(
                tempoState([{ id: 'a', beat: 0, tempo: 100, curve: 'linear' }, tempoChange('b', 10, 200)]),
                timeSignatureState([])
            );

            insertTime(4, 4);

            expect(tempoCurveEvents()).toEqual([
                [0, 100, 'linear'],
                [4, 140, 'instant'],
                [8, 140, 'linear'],
                [14, 200, 'instant'],
            ]);
            expect(tempoAt(2)).toBe(120);
            expect([4, 5, 6, 7, 8].map(tempoAt)).toEqual([140, 140, 140, 140, 140]);
            expect(tempoAt(10)).toBe(160);
            expect(tempoAt(14)).toBe(200);
        });

        it('moves a ramp target on the insert point to the span end and adds no continuation', () => {
            setStoreStates(
                tempoState([
                    { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                    tempoChange('b', 4, 140),
                    tempoChange('c', 8, 200),
                ]),
                timeSignatureState([])
            );

            insertTime(4, 2);

            expect(tempoMapStore.value?.changes.map(({ id, beat, tempo, curve }) => [id, beat, tempo, curve])).toEqual([
                ['a', 0, 100, 'linear'],
                [expect.any(String), 4, 140, 'instant'],
                ['b', 6, 140, 'instant'],
                ['c', 10, 200, 'instant'],
            ]);
            expect(tempoAt(2)).toBe(120);
            expect([4, 5, 6, 8, 9].map(tempoAt)).toEqual([140, 140, 140, 140, 140]);
            expect(tempoAt(10)).toBe(200);
        });

        it('only shifts the map when the change in force at the insert point is instant', () => {
            setStoreStates(tempoState([tempoChange('a', 0, 100), tempoChange('b', 10, 200)]), timeSignatureState([]));

            insertTime(4, 4);

            expect(tempoMapStore.value?.changes.map(({ id, beat, tempo, curve }) => [id, beat, tempo, curve])).toEqual([
                ['a', 0, 100, 'instant'],
                ['b', 14, 200, 'instant'],
            ]);
        });

        it('only shifts the map when the ramp in force at the insert point is flat', () => {
            setStoreStates(
                tempoState([{ id: 'a', beat: 0, tempo: 150, curve: 'linear' }, tempoChange('b', 10, 150)]),
                timeSignatureState([])
            );

            insertTime(4, 4);

            expect(tempoMapStore.value?.changes.map(({ id, beat }) => [id, beat])).toEqual([
                ['a', 0],
                ['b', 14],
            ]);
        });

        it('keeps a change a float step before the insert point and shifts one on or after it by exactly the span', () => {
            setStoreStates(
                tempoState([
                    tempoChange('a', 0, 100),
                    tempoChange('b', 4 - 5e-7, 140),
                    tempoChange('c', 4, 145),
                    tempoChange('d', 4 + 5e-7, 150),
                ]),
                timeSignatureState([
                    timeSignatureChange('m-a', 0, 4),
                    timeSignatureChange('m-b', 4 - 5e-7, 3),
                    timeSignatureChange('m-c', 4 + 5e-7, 5),
                ])
            );

            insertTime(4, 1 / 3);

            expect(tempoMapStore.value?.changes.map(({ id, beat }) => [id, beat])).toEqual([
                ['a', 0],
                ['b', 4 - 5e-7],
                ['c', 4 + 1 / 3],
                ['d', 4 + 5e-7 + 1 / 3],
            ]);
            expect(timeSignatureMapStore.value?.changes.map(({ id, beat }) => [id, beat])).toEqual([
                ['m-a', 0],
                ['m-b', 4 - 5e-7],
                ['m-c', 4 + 5e-7 + 1 / 3],
            ]);
        });

        it('arrives at the insert point on a ramp a float step before it and resumes toward its target', () => {
            setStoreStates(
                tempoState([{ id: 'a', beat: 4 - 5e-7, tempo: 100, curve: 'linear' }, tempoChange('b', 4 + 5e-7, 200)]),
                timeSignatureState([])
            );

            insertTime(4, 2);

            const after = tempoMapStore.value?.changes ?? [];
            expect(after.map(({ id, beat, curve }) => [id, beat, curve])).toEqual([
                ['a', 4 - 5e-7, 'linear'],
                [expect.any(String), 4, 'instant'],
                [expect.any(String), 6, 'linear'],
                ['b', 4 + 5e-7 + 2, 'instant'],
            ]);
            expect(after[1]?.tempo).toBeCloseTo(150, 6);
            expect(after[2]?.tempo).toBe(after[1]?.tempo);
        });

        it('restores the exact previous map on undo and re-creates the arrival and continuation on redo', () => {
            const capturedTempo = tempoState([
                { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
                tempoChange('b', 10, 200),
            ]);
            setStoreStates(capturedTempo, timeSignatureState([]));
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
            });
            const plan = transaction.inversePlan;
            if (!plan) {
                throw new Error('Expected a changed insert to produce an inverse plan');
            }

            expect(transaction.apply()).toBe(true);
            const appliedTempo = tempoMapStore.value;
            expect(appliedTempo?.changes).toHaveLength(4);

            expect(prepareTimelineMapStateRestore(plan).apply()).toBe(true);
            expect(tempoMapStore.value).toEqual(capturedTempo);

            const redo = prepareTimelineMapStateRestore({
                version: 1,
                expected: plan.replacement,
                replacement: plan.expected,
            });
            expect(redo.apply()).toBe(true);
            expect(tempoMapStore.value).toEqual(appliedTempo);
        });
    });

    describe('insert carries the meter in force at the insert point past the inserted span', () => {
        it.each([
            {
                name: 'a fractional carry in 3/4',
                changes: [{ id: 'base', beat: 0, numerator: 3, denominator: 4 }],
                atBeat: 6,
                durationBeats: 10 / 3,
                oldPosition: 13,
                shiftedOrigin: 6 + 10 / 3,
                expected: { bar: 6, beat: 2, tick: 0 },
            },
            {
                name: 'a fractional shift of a 5/8 change',
                changes: [
                    { id: 'base', beat: 0, numerator: 3, denominator: 4 },
                    { id: 'later', beat: 8.5, numerator: 5, denominator: 8 },
                ],
                atBeat: 8.5,
                durationBeats: 1 / 3,
                oldPosition: 16,
                shiftedOrigin: 8.5 + 1 / 3,
                expected: { bar: 6, beat: 1, tick: 0 },
            },
        ])(
            'reads material on its beat after $name',
            ({ changes, atBeat, durationBeats, oldPosition, shiftedOrigin, expected }) => {
                const originalState = timeSignatureState(changes);
                setStoreStates(tempoState([]), originalState);
                const transaction = prepareTimelineMapTimeOperation({
                    operation: { type: 'insert', atBeat, durationBeats },
                });

                expect(transaction.status).toBe('ready');
                expect(transaction.apply()).toBe(true);
                const shiftedChanges = timeSignatureMapStore.value?.changes ?? [];
                expect(shiftedChanges.at(-1)?.beat).toBe(shiftedOrigin);
                expect(getBarBeatAtPosition(shiftedChanges, oldPosition + durationBeats, 4, 4)).toEqual(expected);
                const beatUnit = 4 / (changes.at(-1)?.denominator ?? 4);
                expect(
                    getBarBeatAtPosition(shiftedChanges, oldPosition + durationBeats + beatUnit * 0.251, 4, 4)
                ).toEqual({
                    ...expected,
                    tick: 120,
                });
                expect(transaction.revert()).toBe(true);
                expect(timeSignatureMapStore.value).toBe(originalState);
            }
        );

        function insertTime(atBeat: number, durationBeats: number): void {
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'insert', atBeat, durationBeats },
            });
            expect(transaction.status).toBe('ready');
            expect(transaction.apply()).toBe(true);
        }

        function meterEvents(): Array<[number, number, number]> {
            return (timeSignatureMapStore.value?.changes ?? []).map(({ beat, numerator, denominator }) => [
                beat,
                numerator,
                denominator,
            ]);
        }

        function barBeatAt(beat: number): { bar: number; beat: number; tick: number } {
            return getBarBeatAtPosition(timeSignatureMapStore.value?.changes ?? [], beat, 4, 4);
        }

        it('restarts the bar phase at the shifted downbeat, so a clip on bar 3 stays on bar 3', () => {
            setStoreStates(tempoState([]), timeSignatureState([]));
            expect(barBeatAt(8)).toEqual({ bar: 3, beat: 1, tick: 0 });

            insertTime(4, 2);

            expect(meterEvents()).toEqual([[6, 4, 4]]);
            expect(barBeatAt(10)).toEqual({ bar: 3, beat: 1, tick: 0 });
            // The inserted span is a two-beat partial bar before the bar the carried meter opens.
            expect(barBeatAt(4)).toEqual({ bar: 2, beat: 1, tick: 0 });
            expect(barBeatAt(5)).toEqual({ bar: 2, beat: 2, tick: 0 });
            expect(barBeatAt(6)).toEqual({ bar: 2, beat: 1, tick: 0 });
        });

        it('carries the meter from the start of the split bar, so a clip on beat 3 of it stays on beat 3', () => {
            setStoreStates(tempoState([]), timeSignatureState([timeSignatureChange('m-a', 0, 4)]));
            const clipBeat = 6;
            expect(barBeatAt(clipBeat)).toEqual({ bar: 2, beat: 3, tick: 0 });

            insertTime(5, 2);

            // The bar from beat 4 runs on to beat 6, and the carried meter restarts the grid there.
            expect(meterEvents()).toEqual([
                [0, 4, 4],
                [6, 4, 4],
            ]);
            expect(barBeatAt(clipBeat + 2)).toEqual({ bar: 2, beat: 3, tick: 0 });
            expect(barBeatAt(10)).toEqual({ bar: 3, beat: 1, tick: 0 });
        });

        it.each([
            {
                name: '4/4, a 9-beat span',
                numerator: 4,
                denominator: 4,
                from: 0,
                atBeat: 5,
                durationBeats: 9,
                carriedBeat: 13,
            },
            {
                name: '3/4, the palette 4-beat span',
                numerator: 3,
                denominator: 4,
                from: 0,
                atBeat: 3,
                durationBeats: 4,
                carriedBeat: 7,
            },
            {
                name: '3/4, 4 beats from mid-bar',
                numerator: 3,
                denominator: 4,
                from: 0,
                atBeat: 4,
                durationBeats: 4,
                carriedBeat: 7,
            },
            { name: '5/8', numerator: 5, denominator: 8, from: 0, atBeat: 3, durationBeats: 1, carriedBeat: 3.5 },
            { name: '6/8', numerator: 6, denominator: 8, from: 0, atBeat: 4, durationBeats: 2, carriedBeat: 5 },
            {
                name: '7/8 off a change',
                numerator: 7,
                denominator: 8,
                from: 2,
                atBeat: 10,
                durationBeats: 1,
                carriedBeat: 10,
            },
        ])(
            'keeps every moved position on its beat of the bar: $name',
            ({ numerator, denominator, from, atBeat, durationBeats, carriedBeat }) => {
                const meter = { id: 'm-a', beat: from, numerator, denominator };
                setStoreStates(tempoState([]), timeSignatureState([meter]));
                const probes = [atBeat, atBeat + 0.5, atBeat + 1, atBeat + 1.75, atBeat + 3, atBeat + 7.25];
                // The bar number grows with the bars the span adds; the beat in the bar must not move.
                const beatInBar = (beat: number): { beat: number; tick: number } => {
                    const { beat: inBar, tick } = barBeatAt(beat);
                    return { beat: inBar, tick };
                };
                const original = probes.map(beatInBar);

                insertTime(atBeat, durationBeats);

                expect(meterEvents().at(-1)).toEqual([carriedBeat, numerator, denominator]);
                expect(meterEvents()).toHaveLength(2);
                expect(probes.map((beat) => beatInBar(beat + durationBeats))).toEqual(original);
            }
        );

        it('carries the meter before a later change that falls ahead of the next downbeat', () => {
            setStoreStates(
                tempoState([]),
                timeSignatureState([timeSignatureChange('m-a', 0, 4), timeSignatureChange('m-b', 7, 3)])
            );
            const original = [5, 6, 6.5, 7, 8].map((beat) => barBeatAt(beat));

            insertTime(5, 2);

            expect(timeSignatureMapStore.value?.changes.map(({ id, beat }) => [id, beat])).toEqual([
                ['m-a', 0],
                [expect.any(String), 6],
                ['m-b', 9],
            ]);
            expect(meterEvents()[1]).toEqual([6, 4, 4]);
            expect([5, 6, 6.5, 7, 8].map((beat) => barBeatAt(beat + 2))).toEqual(original);
        });

        it('falls back to the first downbeat when the span is shorter than the gap back to the bar start', () => {
            setStoreStates(tempoState([]), timeSignatureState([timeSignatureChange('m-a', 0, 4)]));
            const downbeat = barBeatAt(8);

            insertTime(7, 0.5);

            // The bar start is beat 4 and 4.5 is before the point, so the grid resumes at the
            // shifted downbeat: beat 8 moves to 8.5.
            expect(meterEvents()).toEqual([
                [0, 4, 4],
                [8.5, 4, 4],
            ]);
            expect(barBeatAt(8.5)).toEqual(downbeat);
        });

        it('writes no meter when the span is a whole number of bars', () => {
            setStoreStates(tempoState([]), timeSignatureState([timeSignatureChange('m-a', 0, 4)]));

            const transaction = expectClosedWithoutWrite({ type: 'insert', atBeat: 5, durationBeats: 8 });

            expect(transaction.status).toBe('ready');
            expect(meterEvents()).toEqual([[0, 4, 4]]);
        });

        it('writes nothing for a whole number of bars of a meter that is not 4/4', () => {
            setStoreStates(tempoState([]), timeSignatureState([{ id: 'm-a', beat: 2, numerator: 7, denominator: 8 }]));

            const transaction = expectClosedWithoutWrite({ type: 'insert', atBeat: 10, durationBeats: 7 });

            expect(transaction.status).toBe('ready');
        });

        it('adds no duplicate when a meter change on the insert point already shifts onto the carried beat', () => {
            setStoreStates(
                tempoState([]),
                timeSignatureState([timeSignatureChange('m-a', 0, 4), timeSignatureChange('m-b', 8, 3)])
            );

            insertTime(8, 2);

            expect(timeSignatureMapStore.value?.changes.map(({ id, beat }) => [id, beat])).toEqual([
                ['m-a', 0],
                ['m-b', 10],
            ]);
        });

        it('carries a meter that is not 4/4 past its last change, from the start of the split bar', () => {
            setStoreStates(tempoState([]), timeSignatureState([{ id: 'm-a', beat: 2, numerator: 7, denominator: 8 }]));
            // 7/8 bars are 3.5 beats: from beat 2 they open on 5.5, 9, 12.5, 16.
            const originalDownbeat = barBeatAt(12.5);
            expect(originalDownbeat).toEqual({ bar: 4, beat: 1, tick: 0 });

            insertTime(10, 1);

            // The bar from beat 9 runs on to beat 10, where the carried meter restarts the grid.
            expect(meterEvents()).toEqual([
                [2, 7, 8],
                [10, 7, 8],
            ]);
            expect(barBeatAt(13.5)).toEqual(originalDownbeat);
            expect(barBeatAt(17)).toEqual({ bar: 5, beat: 1, tick: 0 });
        });

        it('restores the exact previous meter map on undo and re-creates the carried meter on redo', () => {
            const capturedTimeSignature = timeSignatureState([timeSignatureChange('m-a', 0, 4)]);
            setStoreStates(tempoState([]), capturedTimeSignature);
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
            });
            const plan = transaction.inversePlan;
            if (!plan) {
                throw new Error('Expected a changed insert to produce an inverse plan');
            }

            expect(transaction.apply()).toBe(true);
            const appliedTimeSignature = timeSignatureMapStore.value;
            expect(meterEvents()).toEqual([
                [0, 4, 4],
                [6, 4, 4],
            ]);

            expect(prepareTimelineMapStateRestore(plan).apply()).toBe(true);
            expect(timeSignatureMapStore.value).toEqual(capturedTimeSignature);

            const redo = prepareTimelineMapStateRestore({
                version: 1,
                expected: plan.replacement,
                replacement: plan.expected,
            });
            expect(redo.apply()).toBe(true);
            expect(timeSignatureMapStore.value).toEqual(appliedTimeSignature);
        });
    });

    describe('duplicate repeats tempo and meter transitions inside the range and shifts later ones', () => {
        function duplicateTime(startBeat: number, endBeat: number): void {
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'duplicate', startBeat, endBeat },
            });
            expect(transaction.status).toBe('ready');
            expect(transaction.apply()).toBe(true);
        }

        function meterEvents(): Array<[number, number, number]> {
            return (timeSignatureMapStore.value?.changes ?? []).map(({ beat, numerator, denominator }) => [
                beat,
                numerator,
                denominator,
            ]);
        }

        function tempoCurveEvents(): Array<[number, number, TempoChange['curve']]> {
            return (tempoMapStore.value?.changes ?? []).map(({ beat, tempo, curve }) => [beat, tempo, curve]);
        }

        it('duplicates tempo and meter events inside [8, 16) to [16, 24) with unique ids and shifts later events', () => {
            const t0 = tempoChange('t-0', 0, 120);
            const t8 = tempoChange('t-8', 8, 90);
            const t12 = tempoChange('t-12', 12, 140);
            const t32 = tempoChange('t-32', 32, 110);
            const m0 = { id: 'm-0', beat: 0, numerator: 4, denominator: 4 };
            const m8 = { id: 'm-8', beat: 8, numerator: 3, denominator: 4 };
            const m12 = { id: 'm-12', beat: 12, numerator: 6, denominator: 8 };
            const m32 = { id: 'm-32', beat: 32, numerator: 4, denominator: 4 };
            setStoreStates(tempoState([t0, t8, t12, t32]), timeSignatureState([m0, m8, m12, m32]));

            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'duplicate', startBeat: 8, endBeat: 16 },
            });

            expect(transaction.status).toBe('ready');
            expect(transaction.hasChanges).toBe(true);
            expect(transaction.apply()).toBe(true);

            const afterTempos = tempoMapStore.value?.changes ?? [];
            expect(afterTempos.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [0, 120, 'instant'],
                [8, 90, 'instant'],
                [12, 140, 'instant'],
                [16, 90, 'instant'],
                [20, 140, 'instant'],
                [40, 110, 'instant'],
            ]);
            expect(afterTempos.map(({ id }) => id).slice(0, 3)).toEqual(['t-0', 't-8', 't-12']);
            expect(afterTempos[5]?.id).toBe('t-32');
            expect(afterTempos[0]).toBe(t0);
            expect(afterTempos[1]).toBe(t8);
            expect(afterTempos[2]).toBe(t12);
            expect(afterTempos[5]).not.toBe(t32);
            expect(new Set(afterTempos.map(({ id }) => id)).size).toBe(6);

            const afterMeters = timeSignatureMapStore.value?.changes ?? [];
            expect(afterMeters.map(({ beat, numerator, denominator }) => [beat, numerator, denominator])).toEqual([
                [0, 4, 4],
                [8, 3, 4],
                [12, 6, 8],
                [16, 3, 4],
                [20, 6, 8],
                [40, 4, 4],
            ]);
            expect(afterMeters.map(({ id }) => id).slice(0, 3)).toEqual(['m-0', 'm-8', 'm-12']);
            expect(afterMeters[5]?.id).toBe('m-32');
            expect(afterMeters[0]).toBe(m0);
            expect(afterMeters[1]).toBe(m8);
            expect(afterMeters[2]).toBe(m12);
            expect(afterMeters[5]).not.toBe(m32);
            expect(new Set(afterMeters.map(({ id }) => id)).size).toBe(6);
        });

        it('resets the copy opening boundary to an earlier governing tempo and meter before copying interior changes', () => {
            setStoreStates(
                tempoState([tempoChange('t-0', 0, 120), tempoChange('t-12', 12, 90), tempoChange('t-16', 16, 120)]),
                timeSignatureState([
                    timeSignatureChange('m-0', 0, 4),
                    timeSignatureChange('m-12', 12, 2),
                    timeSignatureChange('m-16', 16, 4),
                ])
            );

            duplicateTime(8, 16);

            expect(tempoCurveEvents()).toEqual([
                [0, 120, 'instant'],
                [12, 90, 'instant'],
                [16, 120, 'instant'],
                [20, 90, 'instant'],
                [24, 120, 'instant'],
            ]);
            expect(meterEvents()).toEqual([
                [0, 4, 4],
                [12, 2, 4],
                [16, 4, 4],
                [20, 2, 4],
                [24, 4, 4],
            ]);
        });

        it('handles off-grid and partial-bar meter transitions inside [8, 16) without a spurious bar-carry', () => {
            setStoreStates(
                tempoState([]),
                timeSignatureState([
                    timeSignatureChange('m-0', 0, 4),
                    timeSignatureChange('m-12', 12, 3),
                    timeSignatureChange('m-24', 24, 4),
                ])
            );

            duplicateTime(8, 16);

            expect(meterEvents()).toEqual([
                [0, 4, 4],
                [12, 3, 4],
                [16, 4, 4],
                [20, 3, 4],
                [32, 4, 4],
            ]);
            const after = timeSignatureMapStore.value?.changes ?? [];
            expect(getBarBeatAtPosition(after, 16, 4, 4)).toEqual({ bar: 5, beat: 1, tick: 0 });
            expect(getBarBeatAtPosition(after, 17, 4, 4)).toEqual({ bar: 5, beat: 2, tick: 0 });
            expect(getBarBeatAtPosition(after, 20, 4, 4)).toEqual({ bar: 6, beat: 1, tick: 0 });
            expect(getBarBeatAtPosition(after, 23, 4, 4)).toEqual({ bar: 7, beat: 1, tick: 0 });
            expect(getBarBeatAtPosition(after, 32, 4, 4)).toEqual({ bar: 10, beat: 1, tick: 0 });
        });

        it('handles off-grid startBeat and endBeat with a meter change inside the range', () => {
            setStoreStates(
                tempoState([]),
                timeSignatureState([timeSignatureChange('m-0', 0, 4), timeSignatureChange('m-10', 10, 3)])
            );

            duplicateTime(9, 15);

            expect(meterEvents()).toEqual([
                [0, 4, 4],
                [10, 3, 4],
                [15, 4, 4],
                [16, 3, 4],
            ]);
            const after = timeSignatureMapStore.value?.changes ?? [];
            expect(getBarBeatAtPosition(after, 15, 4, 4)).toEqual({ bar: 4, beat: 1, tick: 0 });
            expect(getBarBeatAtPosition(after, 16, 4, 4)).toEqual({ bar: 4, beat: 1, tick: 0 });
            expect(getBarBeatAtPosition(after, 19, 4, 4)).toEqual({ bar: 5, beat: 1, tick: 0 });
        });

        it('writes no redundant meter change at endBeat when a change on startBeat spans whole bars', () => {
            setStoreStates(tempoState([]), timeSignatureState([timeSignatureChange('m-8', 8, 3)]));

            const noChange = expectClosedWithoutWrite({ type: 'duplicate', startBeat: 8, endBeat: 14 });
            expect(noChange.status).toBe('ready');
            expect(meterEvents()).toEqual([[8, 3, 4]]);

            duplicateTime(8, 16);
            expect(meterEvents()).toEqual([
                [8, 3, 4],
                [16, 3, 4],
            ]);
        });

        it('preserves bar phase via insert carry when no meter change lies inside [startBeat, endBeat)', () => {
            setStoreStates(
                tempoState([]),
                timeSignatureState([timeSignatureChange('m-0', 0, 4), timeSignatureChange('m-16', 16, 3)])
            );

            duplicateTime(5, 7);

            expect(meterEvents()).toEqual([
                [0, 4, 4],
                [10, 4, 4],
                [18, 3, 4],
            ]);

            setStoreStates(
                tempoState([]),
                timeSignatureState([timeSignatureChange('m-0', 0, 4), timeSignatureChange('m-16', 16, 3)])
            );

            duplicateTime(4, 7);

            expect(meterEvents()).toEqual([
                [0, 4, 4],
                [7, 4, 4],
                [19, 3, 4],
            ]);
        });

        it('duplicates a linear tempo ramp contained inside [S, E)', () => {
            setStoreStates(
                tempoState([
                    tempoChange('t-0', 0, 120),
                    { id: 't-10', beat: 10, tempo: 100, curve: 'linear' },
                    tempoChange('t-14', 14, 180),
                ]),
                timeSignatureState([])
            );

            duplicateTime(8, 16);

            expect(tempoCurveEvents()).toEqual([
                [0, 120, 'instant'],
                [10, 100, 'linear'],
                [14, 180, 'instant'],
                [16, 120, 'instant'],
                [18, 100, 'linear'],
                [22, 180, 'instant'],
            ]);
            const after = tempoMapStore.value?.changes ?? [];
            expect(getTempoAtBeat(after, 16, 120)).toBe(120);
            expect(getTempoAtBeat(after, 20, 120)).toBe(140);
            expect(getTempoAtBeat(after, 22, 120)).toBe(180);
        });

        it('duplicates a linear tempo ramp crossing startBeat and ending inside [S, E)', () => {
            setStoreStates(
                tempoState([{ id: 't-0', beat: 0, tempo: 100, curve: 'linear' }, tempoChange('t-12', 12, 220)]),
                timeSignatureState([])
            );

            duplicateTime(8, 16);

            expect(tempoCurveEvents()).toEqual([
                [0, 100, 'linear'],
                [12, 220, 'instant'],
                [16, 180, 'linear'],
                [20, 220, 'instant'],
            ]);
            const after = tempoMapStore.value?.changes ?? [];
            expect(getTempoAtBeat(after, 8, 120)).toBe(180);
            expect(getTempoAtBeat(after, 16, 120)).toBe(180);
            expect(getTempoAtBeat(after, 18, 120)).toBe(200);
            expect(getTempoAtBeat(after, 20, 120)).toBe(220);
        });

        it('resets the copied tempo to a linear ramp value at endBeat', () => {
            setStoreStates(
                tempoState([
                    tempoChange('t-0', 0, 120),
                    { id: 't-2', beat: 2, tempo: 100, curve: 'linear' },
                    tempoChange('t-8', 8, 160),
                    tempoChange('t-10', 10, 120),
                    tempoChange('t-20', 20, 200),
                ]),
                timeSignatureState([])
            );

            duplicateTime(4, 12);

            expect(tempoCurveEvents()).toEqual([
                [0, 120, 'instant'],
                [2, 100, 'linear'],
                [8, 160, 'instant'],
                [10, 120, 'instant'],
                [12, 120, 'linear'],
                [16, 160, 'instant'],
                [18, 120, 'instant'],
                [28, 200, 'instant'],
            ]);
            const after = tempoMapStore.value?.changes ?? [];
            expect(getTempoAtBeat(after, 14, 120)).toBe(140);
        });

        it('duplicates a linear tempo ramp starting inside [S, E) and crossing endBeat', () => {
            setStoreStates(
                tempoState([
                    tempoChange('t-0', 0, 120),
                    { id: 't-10', beat: 10, tempo: 100, curve: 'linear' },
                    tempoChange('t-20', 20, 200),
                ]),
                timeSignatureState([])
            );

            duplicateTime(8, 16);

            expect(tempoCurveEvents()).toEqual([
                [0, 120, 'instant'],
                [10, 100, 'linear'],
                [16, 160, 'instant'],
                [16, 120, 'instant'],
                [18, 100, 'linear'],
                [24, 160, 'linear'],
                [28, 200, 'instant'],
            ]);
            const after = tempoMapStore.value?.changes ?? [];
            expect(getTempoAtBeat(after, 13, 120)).toBe(130);
            expect(getTempoAtBeat(after, 16, 120)).toBe(120);
            expect(getTempoAtBeat(after, 21, 120)).toBe(130);
            expect(getTempoAtBeat(after, 26, 120)).toBe(180);
        });

        it('duplicates a linear tempo ramp crossing both startBeat and endBeat', () => {
            setStoreStates(
                tempoState([{ id: 't-0', beat: 0, tempo: 100, curve: 'linear' }, tempoChange('t-24', 24, 220)]),
                timeSignatureState([])
            );

            duplicateTime(8, 16);

            expect(tempoCurveEvents()).toEqual([
                [0, 100, 'linear'],
                [16, 180, 'instant'],
                [16, 140, 'linear'],
                [24, 180, 'linear'],
                [32, 220, 'instant'],
            ]);
            const after = tempoMapStore.value?.changes ?? [];
            expect(getTempoAtBeat(after, 12, 120)).toBe(160);
            expect(getTempoAtBeat(after, 20, 120)).toBe(160);
            expect(getTempoAtBeat(after, 28, 120)).toBe(200);
        });

        it('respects shared-beat arrival and governing changes at startBeat and inside (startBeat, endBeat)', () => {
            setStoreStates(
                tempoState([
                    { id: 't-0', beat: 0, tempo: 100, curve: 'linear' },
                    tempoChange('t-8-arr', 8, 140),
                    { id: 't-8-gov', beat: 8, tempo: 80, curve: 'linear' },
                    tempoChange('t-12-arr', 12, 160),
                    { id: 't-12-gov', beat: 12, tempo: 90, curve: 'linear' },
                    tempoChange('t-20', 20, 170),
                ]),
                timeSignatureState([])
            );

            duplicateTime(8, 16);

            expect(tempoCurveEvents()).toEqual([
                [0, 100, 'linear'],
                [8, 140, 'instant'],
                [8, 80, 'linear'],
                [12, 160, 'instant'],
                [12, 90, 'linear'],
                [16, 130, 'instant'],
                [16, 80, 'linear'],
                [20, 160, 'instant'],
                [20, 90, 'linear'],
                [24, 130, 'linear'],
                [28, 170, 'instant'],
            ]);
        });

        it('duplicates a map whose first tempo change lies inside (startBeat, endBeat)', () => {
            setStoreStates(
                tempoState([{ id: 't-10', beat: 10, tempo: 140, curve: 'linear' }, tempoChange('t-20', 20, 90)]),
                timeSignatureState([])
            );

            duplicateTime(8, 16);

            expect(tempoCurveEvents()).toEqual([
                [10, 140, 'linear'],
                [16, 110, 'instant'],
                [16, 140, 'instant'],
                [18, 140, 'linear'],
                [24, 110, 'linear'],
                [28, 90, 'instant'],
            ]);
            const after = tempoMapStore.value?.changes ?? [];
            expect(getTempoAtBeat(after, 9, 120)).toBe(140);
            expect(getTempoAtBeat(after, 17, 120)).toBe(140);
            expect(getTempoAtBeat(after, 21, 120)).toBe(125);
        });

        it('closes a trailing linear tempo change inside [startBeat, endBeat) with an arrival at endBeat before resetting to startTempo', () => {
            setStoreStates(
                tempoState([tempoChange('t-0', 0, 120), { id: 't-10', beat: 10, tempo: 100, curve: 'linear' }]),
                timeSignatureState([])
            );

            duplicateTime(8, 16);

            expect(tempoCurveEvents()).toEqual([
                [0, 120, 'instant'],
                [10, 100, 'linear'],
                [16, 100, 'instant'],
                [16, 120, 'instant'],
                [18, 100, 'linear'],
            ]);
            const after = tempoMapStore.value?.changes ?? [];
            expect(getTempoAtBeat(after, 13, 120)).toBe(100);
            expect(getTempoAtBeat(after, 16, 120)).toBe(120);
            expect(getTempoAtBeat(after, 21, 120)).toBe(100);
        });

        it('closes a flat linear tempo segment crossing endBeat with an arrival at endBeat before resetting to startTempo', () => {
            setStoreStates(
                tempoState([
                    tempoChange('t-0', 0, 120),
                    { id: 't-10', beat: 10, tempo: 100, curve: 'linear' },
                    tempoChange('t-20', 20, 100),
                ]),
                timeSignatureState([])
            );

            duplicateTime(8, 16);

            expect(tempoCurveEvents()).toEqual([
                [0, 120, 'instant'],
                [10, 100, 'linear'],
                [16, 100, 'instant'],
                [16, 120, 'instant'],
                [18, 100, 'linear'],
                [28, 100, 'instant'],
            ]);
            const after = tempoMapStore.value?.changes ?? [];
            expect(getTempoAtBeat(after, 13, 120)).toBe(100);
            expect(getTempoAtBeat(after, 22, 120)).toBe(100);
        });

        it('caps a kept trailing linear tempo at endBeat before a copied interior change', () => {
            setStoreStates(
                tempoState([
                    tempoChange('t-0', 0, 90),
                    { id: 't-4', beat: 4, tempo: 120, curve: 'linear' },
                    { id: 't-16', beat: 16, tempo: 90, curve: 'linear' },
                ]),
                timeSignatureState([])
            );

            duplicateTime(3, 17);

            expect(tempoCurveEvents()).toEqual([
                [0, 90, 'instant'],
                [4, 120, 'linear'],
                [16, 90, 'linear'],
                [17, 90, 'instant'],
                [18, 120, 'linear'],
                [30, 90, 'linear'],
            ]);
            const after = tempoMapStore.value?.changes ?? [];
            expect(getTempoAtBeat(after, 16.5, 90)).toBe(90);
            expect(getTempoAtBeat(after, 17.5, 90)).toBe(90);
        });

        it('reverts and restores exact state identities through undo and redo', () => {
            const capturedTempo = tempoState([
                tempoChange('t-0', 0, 120),
                { id: 't-10', beat: 10, tempo: 100, curve: 'linear' },
                tempoChange('t-20', 20, 200),
            ]);
            const capturedTimeSignature = timeSignatureState([
                timeSignatureChange('m-0', 0, 4),
                timeSignatureChange('m-12', 12, 3),
                timeSignatureChange('m-24', 24, 4),
            ]);
            setStoreStates(capturedTempo, capturedTimeSignature);

            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'duplicate', startBeat: 8, endBeat: 16 },
            });
            expect(transaction.inversePlan).not.toBeNull();

            expect(transaction.apply()).toBe(true);
            const appliedTempo = tempoMapStore.value;
            const appliedTimeSignature = timeSignatureMapStore.value;

            expect(transaction.revert()).toBe(true);
            expect(tempoMapStore.value).toBe(capturedTempo);
            expect(timeSignatureMapStore.value).toBe(capturedTimeSignature);

            const reapplied = prepareTimelineMapTimeOperation({
                operation: { type: 'duplicate', startBeat: 8, endBeat: 16 },
            });
            expect(reapplied.apply()).toBe(true);
            const reappliedPlan = reapplied.inversePlan;
            if (!reappliedPlan) {
                throw new Error('Expected a changed duplicate to produce an inverse plan');
            }
            const appliedTempo2 = tempoMapStore.value;
            const appliedTimeSignature2 = timeSignatureMapStore.value;
            expect(appliedTempo2?.changes.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual(
                appliedTempo?.changes.map(({ beat, tempo, curve }) => [beat, tempo, curve])
            );
            expect(appliedTimeSignature2?.changes.map(({ beat, numerator }) => [beat, numerator])).toEqual(
                appliedTimeSignature?.changes.map(({ beat, numerator }) => [beat, numerator])
            );

            expect(prepareTimelineMapStateRestore(reappliedPlan).apply()).toBe(true);
            expect(tempoMapStore.value).toEqual(capturedTempo);
            expect(timeSignatureMapStore.value).toEqual(capturedTimeSignature);

            const redo = prepareTimelineMapStateRestore({
                version: 1,
                expected: reappliedPlan.replacement,
                replacement: reappliedPlan.expected,
            });
            expect(redo.apply()).toBe(true);
            expect(tempoMapStore.value).toEqual(appliedTempo2);
            expect(timeSignatureMapStore.value).toEqual(appliedTimeSignature2);
        });
    });

    it.each([
        { type: 'insert' as const, atBeat: Number.NaN, durationBeats: 1 },
        { type: 'insert' as const, atBeat: -1, durationBeats: 1 },
        { type: 'insert' as const, atBeat: 0, durationBeats: 0 },
        { type: 'insert' as const, atBeat: 0, durationBeats: Number.POSITIVE_INFINITY },
        { type: 'delete' as const, startBeat: Number.NaN, endBeat: 4 },
        { type: 'delete' as const, startBeat: -1, endBeat: 4 },
        { type: 'delete' as const, startBeat: 4, endBeat: 4 },
        { type: 'delete' as const, startBeat: 5, endBeat: 4 },
        { type: 'delete' as const, startBeat: 0, endBeat: Number.POSITIVE_INFINITY },
        { type: 'duplicate' as const, startBeat: Number.NaN, endBeat: 4 },
        { type: 'duplicate' as const, startBeat: -1, endBeat: 4 },
        { type: 'duplicate' as const, startBeat: 4, endBeat: 4 },
        { type: 'duplicate' as const, startBeat: 5, endBeat: 4 },
        { type: 'duplicate' as const, startBeat: 0, endBeat: Number.POSITIVE_INFINITY },
        { type: 'duplicate' as const, startBeat: 0, endBeat: Number.MAX_VALUE },
    ])('rejects an invalid $type operation before either owner write', (operation) => {
        setStoreStates(
            tempoState([tempoChange('tempo', 4)]),
            timeSignatureState([timeSignatureChange('signature', 4)])
        );

        const transaction = expectClosedWithoutWrite(operation);
        expect(transaction.status).toBe('rejected');
    });

    it.each([
        {
            name: 'empty',
            tempo: tempoState([]),
            timeSignature: timeSignatureState([]),
        },
        {
            name: 'all-before-boundary',
            tempo: tempoState([tempoChange('tempo-before', 4)]),
            timeSignature: timeSignatureState([timeSignatureChange('signature-before', 4)]),
        },
    ])('rejects an overflowing insert endpoint with $name owner maps', ({ tempo, timeSignature }) => {
        setStoreStates(tempo, timeSignature);

        const transaction = expectClosedWithoutWrite({
            type: 'insert',
            atBeat: Number.MAX_VALUE,
            durationBeats: Number.MAX_VALUE,
        });

        expect(transaction.status).toBe('rejected');
    });

    it.each(['tempo', 'time-signature'] as const)(
        'rejects the whole operation when a computed beat overflows in the %s owner',
        (overflowOwner) => {
            const tempoBeat = overflowOwner === 'tempo' ? Number.MAX_VALUE : 4;
            const signatureBeat = overflowOwner === 'time-signature' ? Number.MAX_VALUE : 4;
            setStoreStates(
                tempoState([tempoChange('tempo', tempoBeat)]),
                timeSignatureState([timeSignatureChange('signature', signatureBeat)])
            );

            const transaction = expectClosedWithoutWrite({
                type: 'insert',
                atBeat: 0,
                durationBeats: Number.MAX_VALUE,
            });
            expect(transaction.status).toBe('rejected');
        }
    );

    it.each([
        {
            name: 'insert',
            // Four beats is one bar of the implied 4/4, so the insert keeps every bar phase and carries no meter.
            operation: { type: 'insert' as const, atBeat: 0, durationBeats: 4 },
        },
        {
            name: 'delete',
            // Four beats is one bar of the implied 4/4, so the cut keeps every bar phase and carries no meter.
            operation: { type: 'delete' as const, startBeat: 0, endBeat: 4 },
        },
    ])('reports no change when finite $name arithmetic rounds to the original beats', ({ operation }) => {
        const tempo = tempoChange('tempo', Number.MAX_VALUE);
        const signature = timeSignatureChange('signature', Number.MAX_VALUE);
        const capturedTempo = tempoState([tempo]);
        const capturedTimeSignature = timeSignatureState([signature]);
        setStoreStates(capturedTempo, capturedTimeSignature);

        const transaction = expectClosedWithoutWrite(operation);
        expect(transaction.status).toBe('ready');
        expect(tempoMapStore.value?.changes[0]).toBe(tempo);
        expect(timeSignatureMapStore.value?.changes[0]).toBe(signature);
    });

    it('accepts empty owner maps and writes only a structurally changed owner', () => {
        setStoreStates(tempoState([]), timeSignatureState([]));
        // Four beats is one bar of the implied 4/4, so there is nothing to carry.
        const emptyTransaction = expectClosedWithoutWrite({ type: 'insert', atBeat: 4, durationBeats: 4 });
        expect(emptyTransaction.status).toBe('ready');
        vi.restoreAllMocks();

        const emptyTempo = tempoState([]);
        const capturedTimeSignature = timeSignatureState([timeSignatureChange('signature', 4)]);
        setStoreStates(emptyTempo, capturedTimeSignature);
        const tempoSet = vi.spyOn(tempoMapStore, 'set');
        const timeSignatureSet = vi.spyOn(timeSignatureMapStore, 'set');

        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });

        expect(transaction.hasChanges).toBe(true);
        expect(transaction.apply()).toBe(true);
        expect(tempoMapStore.value).toBe(emptyTempo);
        expect(timeSignatureMapStore.value?.changes[0]?.beat).toBe(6);
        expect(tempoSet).not.toHaveBeenCalled();
        expect(timeSignatureSet).toHaveBeenCalledOnce();
    });

    it.each(['tempo', 'time-signature'] as const)('rejects when the %s owner store is missing', (missingOwner) => {
        const tempo = missingOwner === 'tempo' ? null : tempoState([tempoChange('tempo', 4)]);
        const timeSignature =
            missingOwner === 'time-signature' ? null : timeSignatureState([timeSignatureChange('signature', 4)]);
        setStoreStates(tempo, timeSignature);

        const transaction = expectClosedWithoutWrite({ type: 'insert', atBeat: 4, durationBeats: 2 });
        expect(transaction.status).toBe('rejected');
    });

    it.each(['tempo', 'time-signature'] as const)('stale-checks the %s owner before either apply write', (owner) => {
        const capturedTempo = tempoState([tempoChange('tempo', 4)]);
        const capturedTimeSignature = timeSignatureState([timeSignatureChange('signature', 4)]);
        setStoreStates(capturedTempo, capturedTimeSignature);
        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });
        const interveningTempo = tempoState([...capturedTempo.changes]);
        const interveningTimeSignature = timeSignatureState([...capturedTimeSignature.changes]);
        if (owner === 'tempo') {
            tempoMapStore.set(interveningTempo);
        } else {
            timeSignatureMapStore.set(interveningTimeSignature);
        }
        const tempoSet = vi.spyOn(tempoMapStore, 'set');
        const timeSignatureSet = vi.spyOn(timeSignatureMapStore, 'set');

        expect(transaction.apply()).toBe(false);
        expect(tempoSet).not.toHaveBeenCalled();
        expect(timeSignatureSet).not.toHaveBeenCalled();

        setStoreStates(capturedTempo, capturedTimeSignature);
        tempoSet.mockClear();
        timeSignatureSet.mockClear();
        expect(transaction.apply()).toBe(false);
        expect(tempoSet).not.toHaveBeenCalled();
        expect(timeSignatureSet).not.toHaveBeenCalled();
    });

    it('enforces ordering and restores both exact captured state identities', () => {
        const capturedTempo = tempoState([tempoChange('tempo', 4)]);
        const capturedTimeSignature = timeSignatureState([timeSignatureChange('signature', 4)]);
        setStoreStates(capturedTempo, capturedTimeSignature);
        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });

        expect(transaction.revert()).toBe(false);
        expect(transaction.apply()).toBe(true);
        expect(transaction.apply()).toBe(false);
        expect(transaction.revert()).toBe(true);
        expect(tempoMapStore.value).toBe(capturedTempo);
        expect(timeSignatureMapStore.value).toBe(capturedTimeSignature);
        expect(transaction.revert()).toBe(false);
        expect(transaction.apply()).toBe(false);
    });

    it.each(['tempo', 'time-signature'] as const)('refuses stale revert across the %s owner and closes', (owner) => {
        const capturedTempo = tempoState([tempoChange('tempo', 4)]);
        const capturedTimeSignature = timeSignatureState([timeSignatureChange('signature', 4)]);
        setStoreStates(capturedTempo, capturedTimeSignature);
        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });
        expect(transaction.apply()).toBe(true);
        const appliedTempo = tempoMapStore.value;
        const appliedTimeSignature = timeSignatureMapStore.value;
        const interveningTempo = tempoState([tempoChange('intervening-tempo', 12)]);
        const interveningTimeSignature = timeSignatureState([timeSignatureChange('intervening-signature', 12)]);
        if (owner === 'tempo') {
            tempoMapStore.set(interveningTempo);
        } else {
            timeSignatureMapStore.set(interveningTimeSignature);
        }
        const tempoSet = vi.spyOn(tempoMapStore, 'set');
        const timeSignatureSet = vi.spyOn(timeSignatureMapStore, 'set');

        expect(transaction.revert()).toBe(false);
        expect(tempoSet).not.toHaveBeenCalled();
        expect(timeSignatureSet).not.toHaveBeenCalled();

        setStoreStates(appliedTempo, appliedTimeSignature);
        tempoSet.mockClear();
        timeSignatureSet.mockClear();
        expect(transaction.revert()).toBe(false);
        expect(tempoSet).not.toHaveBeenCalled();
        expect(timeSignatureSet).not.toHaveBeenCalled();
    });

    it('batches apply and revert so both subscribers observe only complete states', () => {
        const capturedTempo = tempoState([tempoChange('tempo', 4)]);
        const capturedTimeSignature = timeSignatureState([timeSignatureChange('signature', 4)]);
        setStoreStates(capturedTempo, capturedTimeSignature);
        const observations = observeBothStores();
        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });

        expect(observations).toEqual([]);
        expect(transaction.apply()).toBe(true);
        const appliedTempo = tempoMapStore.value;
        const appliedTimeSignature = timeSignatureMapStore.value;
        expect(observations).toHaveLength(2);
        for (const observation of observations) {
            expect(observation.tempo).toBe(appliedTempo);
            expect(observation.timeSignature).toBe(appliedTimeSignature);
        }

        observations.length = 0;
        expect(transaction.revert()).toBe(true);
        expect(observations).toHaveLength(2);
        for (const observation of observations) {
            expect(observation.tempo).toBe(capturedTempo);
            expect(observation.timeSignature).toBe(capturedTimeSignature);
        }
    });

    it('compensates an ordinary second-store apply failure inside the notification batch', () => {
        const capturedTempo = tempoState([tempoChange('tempo', 4)]);
        const capturedTimeSignature = timeSignatureState([timeSignatureChange('signature', 4)]);
        setStoreStates(capturedTempo, capturedTimeSignature);
        const observations = observeBothStores();
        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });
        const publicationFailure = new Error('time-signature apply failed');
        const publishTimeSignature = timeSignatureMapStore.set.bind(timeSignatureMapStore);
        vi.spyOn(timeSignatureMapStore, 'set').mockImplementationOnce((nextState) => {
            publishTimeSignature(nextState);
            throw publicationFailure;
        });

        expect(() => transaction.apply()).toThrow(publicationFailure);
        expect(tempoMapStore.value).toBe(capturedTempo);
        expect(timeSignatureMapStore.value).toBe(capturedTimeSignature);
        expect(observations).toHaveLength(2);
        for (const observation of observations) {
            expect(observation.tempo).toBe(capturedTempo);
            expect(observation.timeSignature).toBe(capturedTimeSignature);
        }
        expect(transaction.apply()).toBe(false);
        expect(transaction.revert()).toBe(false);
    });

    it('compensates an ordinary second-store revert failure back to the complete applied state', () => {
        const capturedTempo = tempoState([tempoChange('tempo', 4)]);
        const capturedTimeSignature = timeSignatureState([timeSignatureChange('signature', 4)]);
        setStoreStates(capturedTempo, capturedTimeSignature);
        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });
        expect(transaction.apply()).toBe(true);
        const appliedTempo = tempoMapStore.value;
        const appliedTimeSignature = timeSignatureMapStore.value;
        const observations = observeBothStores();
        const publicationFailure = new Error('time-signature revert failed');
        const publishTimeSignature = timeSignatureMapStore.set.bind(timeSignatureMapStore);
        vi.spyOn(timeSignatureMapStore, 'set').mockImplementationOnce((nextState) => {
            publishTimeSignature(nextState);
            throw publicationFailure;
        });

        expect(() => transaction.revert()).toThrow(publicationFailure);
        expect(tempoMapStore.value).toBe(appliedTempo);
        expect(timeSignatureMapStore.value).toBe(appliedTimeSignature);
        expect(observations).toHaveLength(2);
        for (const observation of observations) {
            expect(observation.tempo).toBe(appliedTempo);
            expect(observation.timeSignature).toBe(appliedTimeSignature);
        }
        expect(transaction.apply()).toBe(false);
        expect(transaction.revert()).toBe(false);
    });

    it('throws an explicit unrecovered-partial-state error carrying publication and compensation failures', () => {
        const capturedTempo = tempoState([tempoChange('tempo', 4)]);
        const capturedTimeSignature = timeSignatureState([timeSignatureChange('signature', 4)]);
        setStoreStates(capturedTempo, capturedTimeSignature);
        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });
        const publicationFailure = new Error('time-signature publication failed');
        const compensationFailure = new Error('tempo compensation failed');
        const publishTempo = tempoMapStore.set.bind(tempoMapStore);
        const publishTimeSignature = timeSignatureMapStore.set.bind(timeSignatureMapStore);
        vi.spyOn(tempoMapStore, 'set')
            .mockImplementationOnce(publishTempo)
            .mockImplementationOnce(() => {
                throw compensationFailure;
            });
        vi.spyOn(timeSignatureMapStore, 'set').mockImplementationOnce((nextState) => {
            publishTimeSignature(nextState);
            throw publicationFailure;
        });

        let thrown: unknown;
        try {
            transaction.apply();
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBeInstanceOf(Error);
        if (!(thrown instanceof Error)) {
            throw new TypeError('Expected an Error instance');
        }
        expect(thrown).toMatchObject({
            name: 'UnrecoveredTimelineMapStateError',
            publicationFailure,
            compensationFailure,
        });
        expect(thrown.cause).toBeInstanceOf(AggregateError);
        if (!(thrown.cause instanceof AggregateError)) {
            throw new TypeError('Expected an AggregateError cause');
        }
        expect(thrown.cause.errors).toEqual([publicationFailure, compensationFailure]);
        expect(tempoMapStore.value).not.toBe(capturedTempo);
        expect(timeSignatureMapStore.value).toBe(capturedTimeSignature);
        expect(transaction.apply()).toBe(false);
        expect(transaction.revert()).toBe(false);
    });

    it.each([
        {
            name: 'sparse changes array',
            createTempoState: (): TempoMapStoreState => {
                const changes: TempoChange[] = [];
                changes.length = 1;
                return tempoState(changes);
            },
        },
        {
            name: 'class-instance state',
            createTempoState: (): TempoMapStoreState => {
                class TempoState implements TempoMapStoreState {
                    changes = [tempoChange('tempo', 4)];
                }
                return new TempoState();
            },
        },
        {
            name: 'accessor change',
            createTempoState: (): TempoMapStoreState => {
                const change = tempoChange('tempo', 4);
                Object.defineProperty(change, 'beat', {
                    enumerable: true,
                    get: () => 4,
                });
                return tempoState([change]);
            },
        },
    ])('rejects a non-encodable owner state with $name before writes', ({ createTempoState }) => {
        setStoreStates(createTempoState(), timeSignatureState([timeSignatureChange('signature', 4)]));

        const transaction = expectClosedWithoutWrite({ type: 'insert', atBeat: 4, durationBeats: 2 });

        expect(transaction.status).toBe('rejected');
    });

    it('returns an exact detached JSON-round-trippable inverse plan for a changed ready operation', () => {
        const capturedTempo = tempoState([tempoChange('tempo-zero', -0), tempoChange('tempo-shifted', 4)]);
        const capturedTimeSignature = timeSignatureState([
            timeSignatureChange('signature-zero', -0),
            timeSignatureChange('signature-shifted', 4),
        ]);
        setStoreStates(capturedTempo, capturedTimeSignature);

        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });
        const plan = transaction.inversePlan;
        if (!plan) {
            throw new Error('Expected a changed operation to produce an inverse plan');
        }

        expect(transaction.status).toBe('ready');
        expect(transaction.hasChanges).toBe(true);
        expect(plan).toEqual({
            version: 1,
            expected: {
                tempo: {
                    changes: [
                        {
                            id: 'tempo-zero',
                            beat: { type: 'negative-zero' },
                            tempo: { type: 'number', value: 120 },
                            curve: 'instant',
                        },
                        {
                            id: 'tempo-shifted',
                            beat: { type: 'number', value: 6 },
                            tempo: { type: 'number', value: 120 },
                            curve: 'instant',
                        },
                    ],
                },
                timeSignature: {
                    changes: [
                        {
                            id: 'signature-zero',
                            beat: { type: 'negative-zero' },
                            numerator: { type: 'number', value: 4 },
                            denominator: { type: 'number', value: 4 },
                        },
                        {
                            id: 'signature-shifted',
                            beat: { type: 'number', value: 6 },
                            numerator: { type: 'number', value: 4 },
                            denominator: { type: 'number', value: 4 },
                        },
                    ],
                },
            },
            replacement: {
                tempo: {
                    changes: [
                        {
                            id: 'tempo-zero',
                            beat: { type: 'negative-zero' },
                            tempo: { type: 'number', value: 120 },
                            curve: 'instant',
                        },
                        {
                            id: 'tempo-shifted',
                            beat: { type: 'number', value: 4 },
                            tempo: { type: 'number', value: 120 },
                            curve: 'instant',
                        },
                    ],
                },
                timeSignature: {
                    changes: [
                        {
                            id: 'signature-zero',
                            beat: { type: 'negative-zero' },
                            numerator: { type: 'number', value: 4 },
                            denominator: { type: 'number', value: 4 },
                        },
                        {
                            id: 'signature-shifted',
                            beat: { type: 'number', value: 4 },
                            numerator: { type: 'number', value: 4 },
                            denominator: { type: 'number', value: 4 },
                        },
                    ],
                },
            },
        });
        expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
        expect(tempoMapStore.value).toBe(capturedTempo);
        expect(timeSignatureMapStore.value).toBe(capturedTimeSignature);

        plan.expected.tempo.changes[1]!.beat = { type: 'number', value: 12 };
        plan.replacement.timeSignature.changes[1]!.id = 'mutated-plan-id';
        expect(transaction.apply()).toBe(true);
        expect(tempoMapStore.value?.changes[1]?.beat).toBe(6);
        expect(transaction.revert()).toBe(true);
        expect(timeSignatureMapStore.value?.changes[1]?.id).toBe('signature-shifted');
    });

    it.each(['tempo', 'time-signature'] as const)(
        'detects in-place %s captured-state mutation before apply without writes',
        (owner) => {
            const capturedTempo = tempoState([tempoChange('tempo', 4)]);
            const capturedTimeSignature = timeSignatureState([timeSignatureChange('signature', 4)]);
            setStoreStates(capturedTempo, capturedTimeSignature);
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
            });
            if (owner === 'tempo') {
                capturedTempo.changes[0]!.tempo = 121;
            } else {
                capturedTimeSignature.changes[0]!.numerator = 5;
            }
            const tempoSet = vi.spyOn(tempoMapStore, 'set');
            const timeSignatureSet = vi.spyOn(timeSignatureMapStore, 'set');

            expect(transaction.apply()).toBe(false);
            expect(tempoSet).not.toHaveBeenCalled();
            expect(timeSignatureSet).not.toHaveBeenCalled();
        }
    );

    it.each(['tempo', 'time-signature'] as const)(
        'detects in-place %s prepared-state mutation before revert without writes',
        (owner) => {
            setStoreStates(
                tempoState([tempoChange('tempo', 4)]),
                timeSignatureState([timeSignatureChange('signature', 4)])
            );
            const transaction = prepareTimelineMapTimeOperation({
                operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
            });
            expect(transaction.apply()).toBe(true);
            if (owner === 'tempo') {
                const appliedTempo = tempoMapStore.value;
                if (!appliedTempo) {
                    throw new Error('Expected applied tempo state');
                }
                appliedTempo.changes[0]!.tempo = 121;
            } else {
                const appliedTimeSignature = timeSignatureMapStore.value;
                if (!appliedTimeSignature) {
                    throw new Error('Expected applied time-signature state');
                }
                appliedTimeSignature.changes[0]!.numerator = 5;
            }
            const tempoSet = vi.spyOn(tempoMapStore, 'set');
            const timeSignatureSet = vi.spyOn(timeSignatureMapStore, 'set');

            expect(transaction.revert()).toBe(false);
            expect(tempoSet).not.toHaveBeenCalled();
            expect(timeSignatureSet).not.toHaveBeenCalled();
        }
    );

    it('rejects reentrant apply and revert while preserving the outer forward publication', () => {
        setStoreStates(
            tempoState([tempoChange('tempo', 4)]),
            timeSignatureState([timeSignatureChange('signature', 4)])
        );
        const transaction = prepareTimelineMapTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 2 },
        });
        const reentrantResults: boolean[] = [];
        unsubscribers.push(
            tempoMapStore.subscribe(() => {
                reentrantResults.push(transaction.apply());
                reentrantResults.push(transaction.revert());
            })
        );

        expect(transaction.apply()).toBe(true);
        expect(reentrantResults).toEqual([false, false]);
        expect(transaction.revert()).toBe(true);
        expect(reentrantResults).toEqual([false, false, false, false]);
    });
});
