import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: { value: null as { tracks: unknown[] } | null },
}));
vi.mock('#/modules/Routing/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/stores')>()),
    sidechainStore: { value: null as { routes: unknown[] } | null },
}));

vi.mock('../../../engineAccess/getAudioContext', () => ({
    getAudioContext: () => ({ sampleRate: 48_000 }),
}));

import { trackStore } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';

import { clearAllReportedLatency } from '../externalLatencyRegistry';
import { getCompensationDelay } from '../getCompensationDelay';
import { getMixLatencySeconds } from '../getMixLatencySeconds';
import { getTrackDeviceLatencyMs } from '../getTrackDeviceLatencyMs';
import { type LatencyCompensationInput } from '../LatencyCompensationInput';
import { reportLatency } from '../reportLatency';

type MutableTrackStore = { value: { tracks: unknown[] } | null };
const mockTrackStore = trackStore as unknown as MutableTrackStore;
const mockSidechainStore = sidechainStore as unknown as { value: { routes: unknown[] } | null };

type DeviceInput = { id: string; type?: string; bypassed?: boolean };

function makeTrack(overrides: {
    id: string;
    kind?: string;
    devices?: DeviceInput[];
    sends?: Array<{ busId: string }>;
    outputId?: string;
}) {
    return {
        id: overrides.id,
        kind: overrides.kind ?? 'audio',
        outputId: overrides.outputId ?? 'hw_out',
        devices: (overrides.devices ?? []).map((device) => ({
            id: device.id,
            name: device.id,
            type: device.type ?? 'knead',
            bypassed: device.bypassed ?? false,
            parameterValues: {},
        })),
        sends: (overrides.sends ?? []).map((send) => ({ busId: send.busId, level: 1, preFader: false })),
    };
}

describe('getMixLatencySeconds', () => {
    beforeEach(() => {
        mockTrackStore.value = null;
        mockSidechainStore.value = null;
        clearAllReportedLatency();
    });

    it('returns 0 when trackStore is null or no devices report latency', () => {
        expect(getMixLatencySeconds()).toBe(0);

        mockTrackStore.value = {
            tracks: [makeTrack({ id: 'armed', outputId: 'master' }), makeTrack({ id: 'master', kind: 'master' })],
        };

        expect(getMixLatencySeconds()).toBe(0);
    });

    it('returns 0 without throwing when a track has undefined devices and sends', () => {
        mockTrackStore.value = {
            tracks: [{ id: 'sparse' }, { id: 'sparse-explicit', devices: undefined, sends: undefined }],
        };

        expect(getMixLatencySeconds()).toBe(0);
        expect(getTrackDeviceLatencyMs({ track: {}, hostedByEngine: false })).toBe(0);
    });

    it('returns bus latency when the armed track sends to a latent bus (while per-track compensation is 0)', () => {
        mockTrackStore.value = {
            tracks: [
                makeTrack({ id: 'armed', sends: [{ busId: 'bus-1' }] }),
                makeTrack({ id: 'bus-1', devices: [{ id: 'bus-comp' }] }),
            ],
        };
        reportLatency('bus-comp', 6);

        expect(getMixLatencySeconds()).toBeCloseTo(0.006, 10);
        expect(getCompensationDelay('armed')).toBe(0);
    });

    it('returns bus latency when a silent other track sends to a latent bus', () => {
        mockTrackStore.value = {
            tracks: [
                makeTrack({ id: 'armed' }),
                makeTrack({ id: 'other', sends: [{ busId: 'bus-1' }] }),
                makeTrack({ id: 'bus-1', devices: [{ id: 'bus-comp' }] }),
            ],
        };
        reportLatency('bus-comp', 6);

        expect(getMixLatencySeconds()).toBeCloseTo(0.006, 10);
        expect(getCompensationDelay('armed')).toBeCloseTo(0.006, 10);
    });

    it('returns the armed track own device latency (where per-track getCompensationDelay was 0)', () => {
        mockTrackStore.value = {
            tracks: [makeTrack({ id: 'armed', devices: [{ id: 'armed-comp' }] })],
        };
        reportLatency('armed-comp', 6);

        expect(getMixLatencySeconds()).toBeCloseTo(0.006, 10);
        expect(getCompensationDelay('armed')).toBe(0);
    });

    it('includes Master track limiter latency alone and stacked behind a track device', () => {
        mockTrackStore.value = {
            tracks: [
                makeTrack({ id: 'armed', outputId: 'master' }),
                makeTrack({ id: 'master', kind: 'master', devices: [{ id: 'master-limiter' }] }),
            ],
        };
        reportLatency('master-limiter', 6);

        expect(getMixLatencySeconds()).toBeCloseTo(0.006, 10);

        mockTrackStore.value = {
            tracks: [
                makeTrack({ id: 'armed', outputId: 'master', devices: [{ id: 'track-eq' }] }),
                makeTrack({ id: 'master', kind: 'master', devices: [{ id: 'master-limiter' }] }),
            ],
        };
        reportLatency('track-eq', 4);

        expect(getMixLatencySeconds()).toBeCloseTo(0.01, 10);
    });

    it('excludes bypassed devices', () => {
        mockTrackStore.value = {
            tracks: [makeTrack({ id: 'armed', devices: [{ id: 'bypassed-comp', bypassed: true }] })],
        };
        reportLatency('bypassed-comp', 6);

        expect(getMixLatencySeconds()).toBe(0);
    });

    it('reads from an explicit LatencyCompensationInput snapshot independently of live stores', () => {
        mockTrackStore.value = {
            tracks: [makeTrack({ id: 'live-track', devices: [{ id: 'live-dev' }] })],
        };
        reportLatency('live-dev', 99);

        const snapshot: LatencyCompensationInput = {
            tracks: [
                makeTrack({ id: 'snap-armed', outputId: 'snap-master', devices: [{ id: 'snap-eq' }] }),
                makeTrack({ id: 'snap-master', kind: 'master', devices: [{ id: 'snap-lim' }] }),
            ],
            routes: [],
            deviceLatencyMs: new Map([
                ['snap-eq', 5],
                ['snap-lim', 7],
            ]),
        };

        expect(getMixLatencySeconds(snapshot)).toBeCloseTo(0.012, 10);
    });
});
