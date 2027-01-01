import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    type StoredDevice = {
        id: string;
        type: string;
        parameterValues: Record<string, unknown>;
    };
    type StoredTrack = {
        devices: StoredDevice[];
    };
    const trackStoreValue: { value: { tracks: StoredTrack[] } | null } = { value: null };
    return { trackStoreValue };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: {
        get value() {
            return mocks.trackStoreValue.value;
        },
    },
}));

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { restingGlutenValue } from '../restingGlutenValue';

function savedDevice(parameterValues: Record<string, unknown>): void {
    mocks.trackStoreValue.value = {
        tracks: [{ devices: [{ id: 'd1', type: 'gluten', parameterValues }] }],
    };
}

afterEach(() => {
    mocks.trackStoreValue.value = null;
});

describe('restingGlutenValue', () => {
    it('restores the hydrated effective value of a malformed saved oversampling', () => {
        savedDevice({ oversampling: 3 });

        expect(restingGlutenValue('d1', 'oversampling')).toEqual({ encoded: 2, panel: 2 });
    });

    it('truncates a fractional saved oversampling value as hydration does', () => {
        savedDevice({ oversampling: 1.9 });

        expect(restingGlutenValue('d1', 'oversampling')).toEqual({ encoded: 1, panel: 1 });
    });

    it('restores the default when the saved threshold is not finite', () => {
        savedDevice({ threshold: Number.NaN });

        expect(restingGlutenValue('d1', 'threshold')).toEqual({
            encoded: DEFAULT_PATCH.threshold,
            panel: DEFAULT_PATCH.threshold,
        });
    });

    it('restores the default when the saved threshold is not a number', () => {
        savedDevice({ amount: 80, threshold: 'unreadable' });

        expect(restingGlutenValue('d1', 'threshold')).toEqual({
            encoded: DEFAULT_PATCH.threshold,
            panel: DEFAULT_PATCH.threshold,
        });
    });

    it('restores the saved boolean default when a saved boolean is not finite', () => {
        savedDevice({ autoRelease: Number.NaN });

        expect(restingGlutenValue('d1', 'autoRelease')).toEqual({ encoded: 1, panel: true });
    });

    it('restores the default topology for an out-of-range saved index', () => {
        savedDevice({ topology: 99 });

        expect(restingGlutenValue('d1', 'topology')).toEqual({ encoded: 0, panel: 'vca' });
    });

    it('derives an unsaved linked target from the saved source', () => {
        savedDevice({ amount: 80 });

        expect(restingGlutenValue('d1', 'threshold')).toEqual({ encoded: -33, panel: -33 });
        expect(restingGlutenValue('d1', 'ratio')).toEqual({ encoded: 6.8, panel: 6.8 });
    });
});
