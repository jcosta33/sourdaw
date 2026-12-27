import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaultKit } from '../../models/ToasterKit';
import { activeNoteRepeatSessions } from '../noteRepeatState';
import { reconcileToasterRepeatLock } from '../reconcileToasterRepeatLock';

const DEVICE = 'toaster-repeat';

describe('reconcileToasterRepeatLock', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        activeNoteRepeatSessions.set(DEVICE, {
            deviceId: DEVICE,
            padIndex: 0,
            velocity: 127,
            lock: { name: 'decay', value: 0.25 },
            timeoutId: setTimeout(() => {}, 1000),
            nextTriggerTime: 1,
            intervalSec: 0.125,
        });
    });
    afterEach(() => {
        activeNoteRepeatSessions.clear();
        vi.useRealTimers();
    });
    it('retains the lock and timer for a scalar-only edit', () => {
        const previous = createDefaultKit();
        const next = structuredClone(previous);
        const pad = next.pads[0];
        if (!pad) {
            throw new Error('Expected pad');
        }
        pad.decay = 0.72;
        const session = activeNoteRepeatSessions.get(DEVICE);
        reconcileToasterRepeatLock(DEVICE, previous, next);
        expect(activeNoteRepeatSessions.get(DEVICE)).toBe(session);
        expect(session?.lock).toEqual({ name: 'decay', value: 0.25 });
    });
    it('clears only the lock for a known engine change', () => {
        const previous = createDefaultKit();
        const next = structuredClone(previous);
        const pad = next.pads[0];
        if (!pad) {
            throw new Error('Expected pad');
        }
        pad.engineParams.engine_type = 14;
        const session = activeNoteRepeatSessions.get(DEVICE);
        reconcileToasterRepeatLock(DEVICE, previous, next);
        expect(activeNoteRepeatSessions.get(DEVICE)).toBe(session);
        expect(session).toMatchObject({ padIndex: 0, velocity: 127, intervalSec: 0.125, nextTriggerTime: 1 });
        expect(session?.lock).toBeUndefined();
    });
    it('clears a decay lock when a known FM articulation changes its range', () => {
        const previous = createDefaultKit();
        const oldPad = previous.pads[0];
        if (!oldPad) {
            throw new Error('Expected pad');
        }
        oldPad.engineParams = { engine_type: 2, open: 1 };
        const next = structuredClone(previous);
        const pad = next.pads[0];
        if (!pad) {
            throw new Error('Expected pad');
        }
        pad.engineParams.open = 0;
        reconcileToasterRepeatLock(DEVICE, previous, next);
        expect(activeNoteRepeatSessions.get(DEVICE)?.lock).toBeUndefined();
    });
    it('clears a decay lock when a known 909 hat closes and loses Hit', () => {
        const previous = createDefaultKit();
        const oldPad = previous.pads[0];
        if (!oldPad) {
            throw new Error('Expected pad');
        }
        oldPad.engineParams = { engine_type: 17, open: 1 };
        const next = structuredClone(previous);
        const pad = next.pads[0];
        if (!pad) {
            throw new Error('Expected pad');
        }
        pad.engineParams.open = 0;
        reconcileToasterRepeatLock(DEVICE, previous, next);
        expect(activeNoteRepeatSessions.get(DEVICE)?.lock).toBeUndefined();
    });

    it('retains the lock when either voice is unknown', () => {
        const previous = createDefaultKit();
        const next = structuredClone(previous);
        const pad = next.pads[0];
        if (!pad) {
            throw new Error('Expected pad');
        }
        Object.assign(pad, { engineType: 'unknown-voice' });
        reconcileToasterRepeatLock(DEVICE, previous, next);
        expect(activeNoteRepeatSessions.get(DEVICE)?.lock).toEqual({ name: 'decay', value: 0.25 });
    });
});
