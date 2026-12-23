import { describe, expect, it, vi } from 'vitest';

import { type SourceWithFade } from '../../../models/SourceWithFade';
import { cutSource } from '../cutSource';

type GainEvent = { kind: 'set' | 'cancel' | 'cancel-hold' | 'linear'; gain?: number; time: number };

function resolveProgramme(events: readonly GainEvent[]): GainEvent[] {
    const resolved: GainEvent[] = [];
    for (const event of events) {
        if (event.kind === 'cancel' || event.kind === 'cancel-hold') {
            for (let index = resolved.length - 1; index >= 0; index--) {
                if (resolved[index]!.time >= event.time) {
                    resolved.splice(index, 1);
                }
            }
            if (event.kind === 'cancel-hold') {
                resolved.push({ kind: 'set', gain: event.gain, time: event.time });
            }
        } else {
            resolved.push(event);
        }
    }
    return resolved;
}

function evaluateGainValue(events: readonly GainEvent[], intrinsic: number, atTime: number): number {
    let value = intrinsic;
    let anchorTime = Number.NEGATIVE_INFINITY;
    for (const event of resolveProgramme(events)) {
        if (event.kind !== 'set' && event.kind !== 'linear') {
            continue;
        }
        if (event.time > atTime) {
            if (event.kind === 'linear' && anchorTime !== Number.NEGATIVE_INFINITY && event.time > anchorTime) {
                value += ((event.gain ?? value) - value) * ((atTime - anchorTime) / (event.time - anchorTime));
            }
            break;
        }
        value = event.gain ?? value;
        anchorTime = event.time;
    }
    return value;
}

function makeTimelineGain(getNow: () => number, initial = 1) {
    const events: GainEvent[] = [];
    const intrinsic = initial;
    const gain = {
        get value() {
            return evaluateGainValue(events, intrinsic, getNow());
        },
        cancelScheduledValues: vi.fn((time: number) => {
            if (time <= 0) {
                events.length = 0;
            } else {
                events.push({ kind: 'cancel', time });
            }
        }),
        cancelAndHoldAtTime: vi.fn((time: number) => {
            events.push({ kind: 'cancel-hold', time, gain: evaluateGainValue(events, intrinsic, time) });
        }),
        setValueAtTime: vi.fn((value: number, time: number) => {
            events.push({ kind: 'set', gain: value, time });
        }),
        linearRampToValueAtTime: vi.fn((value: number, time: number) => {
            events.push({ kind: 'linear', gain: value, time });
        }),
    };
    return { gain, events };
}

describe('cutSource', () => {
    it('holds the interpolated mid-fade-out gain at the cut instant instead of jumping back to the prior anchor', () => {
        const now = 11.75;
        const ctx = { currentTime: now } as BaseAudioContext;
        const { gain, events } = makeTimelineGain(() => now, 1);
        gain.setValueAtTime(1, 11.5);
        gain.linearRampToValueAtTime(0, 12.0);
        gain.setValueAtTime.mockClear();
        gain.linearRampToValueAtTime.mockClear();
        const src = { stop: vi.fn(), fadeGainNode: { gain } } as unknown as SourceWithFade;

        cutSource(src, ctx);

        expect(gain.cancelAndHoldAtTime).toHaveBeenCalledWith(11.75);
        expect(gain.cancelScheduledValues).not.toHaveBeenCalled();
        expect(gain.setValueAtTime).not.toHaveBeenCalled();
        expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 11.755);
        expect(src.stop).toHaveBeenCalledWith(11.755);

        const resolved = resolveProgramme(events);
        const held = resolved.find((event) => event.kind === 'set' && event.time === 11.75);
        expect(held?.gain).toBeCloseTo(0.5, 10);
        expect(evaluateGainValue(events, 1, 11.75)).toBeCloseTo(0.5, 10);
        expect(evaluateGainValue(events, 1, 11.755)).toBeCloseTo(0, 10);
    });

    it('preserves a scheduled envelope up to fadeStart on a future fenced cut', () => {
        const now = 10.0;
        const ctx = { currentTime: now } as BaseAudioContext;
        const { gain, events } = makeTimelineGain(() => now, 1);
        gain.setValueAtTime(1, 10.0);
        gain.linearRampToValueAtTime(0.2, 10.8);
        gain.setValueAtTime.mockClear();
        gain.linearRampToValueAtTime.mockClear();
        const src = { stop: vi.fn(), fadeGainNode: { gain } } as unknown as SourceWithFade;

        cutSource(src, ctx, 10.75);

        const expectedHeld = 1.0 - 0.8 * (0.745 / 0.8);
        expect(gain.cancelAndHoldAtTime).toHaveBeenCalledWith(10.745);
        expect(gain.cancelScheduledValues).not.toHaveBeenCalled();
        expect(gain.setValueAtTime).not.toHaveBeenCalled();
        expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 10.75);
        expect(src.stop).toHaveBeenCalledWith(10.75);

        const resolved = resolveProgramme(events);
        const held = resolved.find((event) => event.kind === 'set' && event.time === 10.745);
        expect(held?.gain).toBeCloseTo(expectedHeld, 10);
        expect(evaluateGainValue(events, 1, 10.745)).toBeCloseTo(expectedHeld, 10);
        expect(evaluateGainValue(events, 1, 10.75)).toBeCloseTo(0, 10);
    });

    it('falls back to cancelScheduledValues at now and setValueAtTime at fadeStart when cancelAndHoldAtTime is absent', () => {
        const now = 10.0;
        const ctx = { currentTime: now } as BaseAudioContext;
        const { gain: fullGain, events } = makeTimelineGain(() => now, 1);
        fullGain.setValueAtTime(0.2, 10.5);
        fullGain.setValueAtTime.mockClear();
        const { cancelAndHoldAtTime: _unused, ...gain } = fullGain;
        const src = { stop: vi.fn(), fadeGainNode: { gain } } as unknown as SourceWithFade;

        cutSource(src, ctx, 10.75);

        expect(gain.cancelScheduledValues).toHaveBeenCalledWith(10.0);
        expect(gain.setValueAtTime).toHaveBeenCalledWith(1, 10.745);
        expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 10.75);
        expect(src.stop).toHaveBeenCalledWith(10.75);
        expect(resolveProgramme(events).some((event) => event.gain === 0.2)).toBe(false);
        expect(evaluateGainValue(events, 1, 10.5)).toBe(1);
        expect(evaluateGainValue(events, 1, 10.745)).toBe(1);
    });

    it('clamps end and fadeStart to currentTime when stopAt is in the past', () => {
        const ctx = { currentTime: 10.0 } as BaseAudioContext;
        const { gain } = makeTimelineGain(() => 10.0, 0.8);
        const src = { stop: vi.fn(), fadeGainNode: { gain } } as unknown as SourceWithFade;

        cutSource(src, ctx, 9.5);

        expect(gain.cancelAndHoldAtTime).toHaveBeenCalledWith(10.0);
        expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 10.0);
        expect(src.stop).toHaveBeenCalledWith(10.0);
    });

    it('stops a source without fadeGainNode directly at stopAt', () => {
        const ctx = { currentTime: 10.0 } as BaseAudioContext;
        const src = { stop: vi.fn() } as unknown as SourceWithFade;

        cutSource(src, ctx, 10.25);

        expect(src.stop).toHaveBeenCalledWith(10.25);
    });

    it('swallows errors thrown by an already-stopped source', () => {
        const ctx = { currentTime: 10.0 } as BaseAudioContext;
        const { gain } = makeTimelineGain(() => 10.0, 0.8);
        const src = {
            stop: vi.fn(() => {
                throw new Error('already stopped');
            }),
            fadeGainNode: { gain },
        } as unknown as SourceWithFade;

        expect(() => cutSource(src, ctx)).not.toThrow();
        expect(src.stop).toHaveBeenCalledWith(10.005);
    });
});
