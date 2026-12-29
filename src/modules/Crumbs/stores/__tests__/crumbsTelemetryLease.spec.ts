import { afterEach, describe, expect, it } from 'vitest';

import { acquireCrumbsTelemetry } from '../../useCases/acquireCrumbsTelemetry';
import { retireCrumbsTelemetry } from '../../useCases/retireCrumbsTelemetry';
import { crumbsStore, defaultCrumbsState, removeInstance } from '../crumbsStore';

const reading = { activeVoices: 2 };

describe('Crumbs telemetry ownership', () => {
    afterEach(() => {
        retireCrumbsTelemetry();
        crumbsStore.set({});
    });

    it('keeps the accepted owner live while a candidate is pending or rejected', () => {
        crumbsStore.set({ a: { ...defaultCrumbsState, peakLeft: 0.7, peakRight: 0.8 } });
        const a = acquireCrumbsTelemetry('a');
        expect(a.promote()).toBe(true);
        a.publish(reading);
        expect(crumbsStore.value?.a).toMatchObject({ peakLeft: 0.7, peakRight: 0.8 });

        const b = acquireCrumbsTelemetry('a');
        expect(a.isCurrent()).toBe(true);
        expect(crumbsStore.value?.a?.activeVoices).toBe(2);
        b.release();
        expect(b.promote()).toBe(false);
        a.publish({ activeVoices: 1 });
        expect(crumbsStore.value?.a).toMatchObject({ activeVoices: 1, peakLeft: 0.7, peakRight: 0.8 });
    });

    it('fences the previous owner only when the replacement is accepted', () => {
        crumbsStore.set({ a: defaultCrumbsState, b: defaultCrumbsState });
        const a = acquireCrumbsTelemetry('a');
        const other = acquireCrumbsTelemetry('b');
        a.promote();
        other.promote();
        a.publish(reading);
        other.publish({ activeVoices: 1 });

        const replacement = acquireCrumbsTelemetry('a');
        expect(replacement.promote()).toBe(true);
        expect(crumbsStore.value?.a?.activeVoices).toBe(0);
        a.publish(reading);
        a.release();
        replacement.publish({ activeVoices: 3 });
        expect(crumbsStore.value?.a?.activeVoices).toBe(3);
        expect(crumbsStore.value?.b?.activeVoices).toBe(1);
    });

    it('revokes only the removed session and protects its successor', () => {
        crumbsStore.set({ a: defaultCrumbsState, b: defaultCrumbsState });
        const a = acquireCrumbsTelemetry('a');
        const b = acquireCrumbsTelemetry('b');
        a.promote();
        b.promote();
        b.publish(reading);
        const pending = acquireCrumbsTelemetry('a');

        removeInstance('a');
        crumbsStore.set({ ...crumbsStore.value, a: defaultCrumbsState });
        const successor = acquireCrumbsTelemetry('a');
        expect(successor.promote()).toBe(true);
        successor.publish({ activeVoices: 3 });
        expect(pending.promote()).toBe(false);
        a.publish(reading);
        a.release();
        pending.release();
        expect(crumbsStore.value?.a?.activeVoices).toBe(3);
        expect(crumbsStore.value?.b?.activeVoices).toBe(2);
        expect(b.isCurrent()).toBe(true);
    });

    it('rejects stale reservations and invalidates pending and active owners on retirement', () => {
        crumbsStore.set({ a: defaultCrumbsState });
        const a = acquireCrumbsTelemetry('a');
        a.promote();
        const b = acquireCrumbsTelemetry('a');
        const c = acquireCrumbsTelemetry('a');
        expect(b.isPending()).toBe(false);
        expect(b.promote()).toBe(false);
        b.release();
        expect(c.isPending()).toBe(true);
        expect(c.promote()).toBe(true);
        const pending = acquireCrumbsTelemetry('a');
        retireCrumbsTelemetry();
        expect(c.isCurrent()).toBe(false);
        expect(pending.promote()).toBe(false);
        expect(a.promote()).toBe(false);
        c.publish(reading);
        expect(crumbsStore.value?.a?.activeVoices).toBe(0);
    });
});
