import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: { value: null as { tracks: unknown[] } | null },
}));
vi.mock('#/modules/Routing/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/stores')>()),
    sidechainStore: { value: { routes: [] } as { routes: unknown[] } | null },
}));
vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: { value: null as { isPlaying: boolean; isRecording: boolean } | null },
}));
vi.mock('../../../repositories/audioRecorder/readInputMonitoringTrackIds', () => ({
    readInputMonitoringTrackIds: vi.fn(() => []),
}));

import { Container } from '#/infra/di/Container';
import { trackStore } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { transportStore } from '#/modules/Transport/stores';

import { readInputMonitoringTrackIds } from '../../../repositories/audioRecorder/readInputMonitoringTrackIds';
import { isTrackInputMonitoringActive } from '../isTrackInputMonitoringActive';
import { refreshRouteDelays } from '../refreshRouteDelays';
import { tryRefreshRouteDelays } from '../tryRefreshRouteDelays';

import type { AudioEngine } from '../../../models/AudioEngineState';

const mockTrackStore = trackStore as unknown as { value: { tracks: unknown[] } | null };
const mockSidechainStore = sidechainStore as unknown as { value: { routes: unknown[] } | null };
const mockTransportStore = transportStore as unknown as { value: { isPlaying: boolean; isRecording: boolean } | null };
const mockReadMonitorIds = vi.mocked(readInputMonitoringTrackIds);

function makeTrack(overrides: {
    id: string;
    kind?: string;
    outputId?: string;
    inputMonitoring?: 'auto' | 'on' | 'off';
    armed?: boolean;
    devices?: Array<{ id: string; type: string; bypassed?: boolean }>;
    sends?: Array<{ busId: string; level?: number; preFader?: boolean }>;
}) {
    return {
        id: overrides.id,
        kind: overrides.kind ?? 'audio',
        outputId: overrides.outputId ?? 'hw_out',
        inputMonitoring: overrides.inputMonitoring ?? 'off',
        armed: overrides.armed ?? false,
        devices: (overrides.devices ?? []).map((device) => ({
            id: device.id,
            name: device.id,
            type: device.type,
            bypassed: device.bypassed ?? false,
            parameterValues: {},
        })),
        sends: (overrides.sends ?? []).map((send) => ({
            busId: send.busId,
            level: send.level ?? 1,
            preFader: send.preFader ?? false,
        })),
    };
}

describe('isTrackInputMonitoringActive', () => {
    it('treats explicit active monitor ids and inputMonitoring="on" as active', () => {
        expect(
            isTrackInputMonitoringActive(
                { id: 't1', kind: 'audio', inputMonitoring: 'off', armed: false },
                { isPlaying: true, isRecording: false },
                new Set(['t1'])
            )
        ).toBe(true);
        expect(
            isTrackInputMonitoringActive(
                { id: 't1', kind: 'audio', inputMonitoring: 'on', armed: false },
                { isPlaying: true, isRecording: false },
                new Set()
            )
        ).toBe(true);
    });

    it('follows tape-style auto monitoring only for armed audio tracks', () => {
        const armedAuto = { id: 't1', kind: 'audio' as const, inputMonitoring: 'auto' as const, armed: true };
        expect(isTrackInputMonitoringActive(armedAuto, { isPlaying: false, isRecording: false }, new Set())).toBe(true);
        expect(isTrackInputMonitoringActive(armedAuto, { isPlaying: true, isRecording: true }, new Set())).toBe(true);
        expect(isTrackInputMonitoringActive(armedAuto, { isPlaying: true, isRecording: false }, new Set())).toBe(false);
        expect(
            isTrackInputMonitoringActive(
                { ...armedAuto, kind: 'midi' },
                { isPlaying: false, isRecording: false },
                new Set()
            )
        ).toBe(false);
    });
});

describe('refreshRouteDelays', () => {
    beforeEach(() => {
        mockTrackStore.value = {
            tracks: [
                makeTrack({ id: 'track-r', outputId: 'hw_out', sends: [{ busId: 'fx-bus' }] }),
                makeTrack({
                    id: 'track-mon',
                    outputId: 'hw_out',
                    inputMonitoring: 'on',
                    sends: [{ busId: 'fx-bus' }],
                }),
                makeTrack({
                    id: 'fx-bus',
                    kind: 'bus',
                    outputId: 'hw_out',
                    devices: [{ id: 'bus-comp', type: 'builtin-compressor' }],
                }),
            ],
        };
        mockSidechainStore.value = { routes: [] };
        mockTransportStore.value = { isPlaying: true, isRecording: false };
        mockReadMonitorIds.mockReturnValue([]);
    });

    it('computes 288-frame route delay at 48 kHz, crossfades while playing, and bypasses monitored or native-carried strips', () => {
        let captured:
            | {
                  crossfade: boolean;
                  outputDelaySeconds: (trackId: string, nativeCarried: boolean) => number;
                  sendDelaySeconds: (sourceTrackId: string, busId: string, nativeCarried: boolean) => number;
              }
            | undefined;
        const engine = {
            refreshRouteDelays: (
                resolve: NonNullable<AudioEngine['refreshRouteDelays']> extends (arg: infer T) => void ? T : never
            ) => {
                captured = resolve({ sampleRate: 48_000 });
            },
        } as unknown as AudioEngine;

        refreshRouteDelays(engine);

        expect(captured?.crossfade).toBe(true);
        expect(captured?.outputDelaySeconds('track-r', false)).toBe(288 / 48_000);
        expect(captured?.sendDelaySeconds('track-r', 'fx-bus', false)).toBe(0);
        expect(captured?.outputDelaySeconds('track-r', true)).toBe(0);
        expect(captured?.outputDelaySeconds('track-mon', false)).toBe(0);
    });

    it('disables crossfade when transport is stopped and restores route delay when monitoring turns off', () => {
        mockTransportStore.value = { isPlaying: false, isRecording: false };
        (mockTrackStore.value!.tracks[1] as { inputMonitoring: string }).inputMonitoring = 'off';

        let captured:
            | {
                  crossfade: boolean;
                  outputDelaySeconds: (trackId: string, nativeCarried: boolean) => number;
              }
            | undefined;
        const engine = {
            refreshRouteDelays: (
                resolve: NonNullable<AudioEngine['refreshRouteDelays']> extends (arg: infer T) => void ? T : never
            ) => {
                captured = resolve({ sampleRate: 48_000 });
            },
        } as unknown as AudioEngine;

        refreshRouteDelays(engine);

        expect(captured?.crossfade).toBe(false);
        expect(captured?.outputDelaySeconds('track-mon', false)).toBe(288 / 48_000);
    });

    it('computes non-zero sendDelaySeconds for a shallower send beside a latent bus send', () => {
        mockTrackStore.value = {
            tracks: [
                makeTrack({
                    id: 'track-r',
                    outputId: 'hw_out',
                    sends: [{ busId: 'fast-bus' }, { busId: 'slow-bus' }],
                }),
                makeTrack({ id: 'fast-bus', kind: 'bus', outputId: 'hw_out' }),
                makeTrack({
                    id: 'slow-bus',
                    kind: 'bus',
                    outputId: 'hw_out',
                    devices: [{ id: 'bus-comp', type: 'builtin-compressor' }],
                }),
            ],
        };

        let captured:
            | {
                  outputDelaySeconds: (trackId: string, nativeCarried: boolean) => number;
                  sendDelaySeconds: (sourceTrackId: string, busId: string, nativeCarried: boolean) => number;
              }
            | undefined;
        const engine = {
            refreshRouteDelays: (
                resolve: NonNullable<AudioEngine['refreshRouteDelays']> extends (arg: infer T) => void ? T : never
            ) => {
                captured = resolve({ sampleRate: 48_000 });
            },
        } as unknown as AudioEngine;

        refreshRouteDelays(engine);

        expect(captured?.outputDelaySeconds('track-r', false)).toBe(288 / 48_000);
        expect(captured?.sendDelaySeconds('track-r', 'fast-bus', false)).toBe(288 / 48_000);
        expect(captured?.sendDelaySeconds('track-r', 'slow-bus', false)).toBe(0);
    });

    it('tryRefreshRouteDelays is a no-op when AudioEngineToken is unregistered', () => {
        Container.clear();
        expect(() => tryRefreshRouteDelays()).not.toThrow();
    });
});
