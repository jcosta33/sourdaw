import { afterEach, describe, expect, it } from 'vitest';

import { crumbsStore, defaultCrumbsState } from '../crumbsStore';
import { acquireCrumbsTelemetry, retireCrumbsTelemetry } from '../../useCases/acquireCrumbsTelemetry';

describe('Crumbs telemetry ownership', () => {
    afterEach(() => {
        retireCrumbsTelemetry();
        crumbsStore.set({});
    });

    it('keeps instances independent and ignores retired or replaced publishers', () => {
        crumbsStore.set({ a: { ...defaultCrumbsState }, b: { ...defaultCrumbsState } });
        const old = acquireCrumbsTelemetry('a');
        const b = acquireCrumbsTelemetry('b');
        const reading = { peakLeft: 0.5, peakRight: 0.25, activeVoices: 2 };
        old.publish(reading);
        b.publish({ ...reading, activeVoices: 1 });
        const current = acquireCrumbsTelemetry('a');
        old.publish(reading);
        old.release();
        expect(crumbsStore.value?.a?.activeVoices).toBe(0);
        expect(crumbsStore.value?.b?.activeVoices).toBe(1);
        current.publish(reading);
        retireCrumbsTelemetry();
        current.publish({ ...reading, activeVoices: 7 });
        expect(crumbsStore.value?.a?.activeVoices).toBe(2);
    });
});
