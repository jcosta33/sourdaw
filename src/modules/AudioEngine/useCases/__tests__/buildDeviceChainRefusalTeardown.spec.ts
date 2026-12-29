import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isFaustModule } from '#/modules/PluginHost/useCases';

import { isOfflineCompensatedDeviceDroppedError } from '../../errors/OfflineCompensatedDeviceDroppedError';
import { createOfflineGrinderSetupError } from '../../errors/OfflineGrinderSetupError';
import { type Device } from '../../models/TrackViewTypes';
import { UnsupportedDeviceTypeError } from '../../repositories/deviceStrategy/unsupportedDeviceTypeError';
import { buildDeviceChain } from '../buildDeviceChain';

import type { AudioDeviceStrategy } from '../../repositories/deviceStrategy/setupDeviceStrategies';

/**
 * A refusal thrown out of the middle of a rack is the one chain exit
 * `destroyOfflineDeviceStrategies` cannot cover: the entries built before it
 * never reach the caller, so nothing else holds a handle to them. Every metered
 * native device took one of the shared 64 telemetry slots at construction and
 * only its `destroy()` gives the slot back, so a refusal that walks past the
 * earlier entries kills gain-reduction, LUFS, tuner and gate meters for every
 * device added later in the page session.
 *
 * The device registry is stubbed here because the subject is what the chain
 * does with the strategies it built, not which factory built them.
 */

const { mocks } = vi.hoisted(() => ({
    mocks: {
        createDevice: vi.fn<(ctx: BaseAudioContext, device: Device) => Promise<AudioDeviceStrategy>>(),
        destroy: vi.fn(),
        loggerWarn: vi.fn(),
        readLoadedExternalInstanceIds: vi.fn<() => ReadonlySet<string>>(() => new Set()),
        isDesktopRuntime: vi.fn<() => boolean>(() => true),
    },
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: mocks.loggerWarn, error: vi.fn(), info: vi.fn() },
}));

vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    compileFaustDSP: vi.fn(),
    createFaustNode: vi.fn(),
    isFaustModule: vi.fn(() => false),
    isFaustInstrumentModule: vi.fn(() => false),
}));

vi.mock('../../repositories/deviceStrategy/setupDeviceStrategies', () => ({
    createDeviceRegistry: () => ({ createDevice: mocks.createDevice }),
}));

vi.mock('../livePlayback/readLoadedExternalInstanceIds', () => ({
    readLoadedExternalInstanceIds: mocks.readLoadedExternalInstanceIds,
}));

vi.mock('../../repositories/deviceStrategy/isDesktopExternalPluginRuntime', () => ({
    isDesktopExternalPluginRuntime: mocks.isDesktopRuntime,
}));

function audioNode(): AudioNode {
    return { connect: vi.fn(), disconnect: vi.fn(), numberOfInputs: 1 } as unknown as AudioNode;
}

/** A device that builds, holds a telemetry slot, and reports its teardown. */
function meteredStrategy(): AudioDeviceStrategy {
    return {
        node: { inputNode: audioNode(), outputNode: audioNode(), nodes: [] },
        acceptsNotes: false,
        setParam: vi.fn(),
        resolveOfflineAutomation: () => null,
        destroy: mocks.destroy,
    };
}

describe('buildDeviceChain — teardown when a refusal aborts the rack', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    beforeEach(() => {
        // Reset rather than clear: one test installs a throwing `destroy`.
        vi.resetAllMocks();
        vi.stubGlobal('AudioWorkletNode', undefined);
        mocks.readLoadedExternalInstanceIds.mockReturnValue(new Set(['inst-1']));
        mocks.isDesktopRuntime.mockReturnValue(true);
        mocks.createDevice.mockImplementation((_ctx, device) => {
            if (device.type === 'external-plugin') {
                return Promise.reject(
                    new UnsupportedDeviceTypeError(device.type, 'the native engine hosts this device')
                );
            }
            return Promise.resolve(meteredStrategy());
        });
    });

    it.each(['device edge', 'final edge'])(
        'releases every acquired strategy when the %s fails and permits a fresh retry',
        async (edge) => {
            const first = meteredStrategy();
            const second = meteredStrategy();
            first.destroy = vi.fn();
            second.destroy = vi.fn();
            const error = new Error('connection failed');
            if (edge === 'device edge') {
                vi.mocked(first.node.outputNode.connect).mockImplementationOnce(() => {
                    throw error;
                });
            } else {
                vi.mocked(second.node.outputNode.connect).mockImplementationOnce(() => {
                    throw error;
                });
            }
            mocks.createDevice.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
            const devices: Device[] = [
                { id: 'first', name: 'First', type: 'gluten', bypassed: false, parameterValues: {} },
                { id: 'second', name: 'Second', type: 'gluten', bypassed: false, parameterValues: {} },
            ];
            await expect(buildDeviceChain({} as BaseAudioContext, devices, audioNode(), audioNode())).rejects.toBe(
                error
            );
            expect(first.destroy).toHaveBeenCalledOnce();
            expect(second.destroy).toHaveBeenCalledOnce();

            const freshFirst = meteredStrategy();
            const freshSecond = meteredStrategy();
            mocks.createDevice.mockResolvedValueOnce(freshFirst).mockResolvedValueOnce(freshSecond);
            const entries = await buildDeviceChain({} as BaseAudioContext, devices, audioNode(), audioNode());
            expect(entries.map((entry) => entry.strategy)).toEqual([freshFirst, freshSecond]);
        }
    );

    it('releases a degraded setup strategy but transfers the preceding successful strategy', async () => {
        const retained = meteredStrategy();
        const dropped = meteredStrategy();
        retained.destroy = vi.fn();
        dropped.destroy = vi.fn();
        Object.defineProperty(dropped.node, 'inputNode', {
            get: () => {
                throw new Error('setup failed');
            },
        });
        mocks.createDevice.mockResolvedValueOnce(retained).mockResolvedValueOnce(dropped);
        const devices: Device[] = [
            { id: 'first', name: 'First', type: 'gluten', bypassed: false, parameterValues: {} },
            { id: 'second', name: 'Second', type: 'gluten', bypassed: false, parameterValues: {} },
        ];
        const warning = vi.fn();
        const entries = await buildDeviceChain({} as BaseAudioContext, devices, audioNode(), audioNode(), {
            onWarning: warning,
        });
        expect(entries.map((entry) => entry.strategy)).toEqual([retained]);
        expect(retained.destroy).not.toHaveBeenCalled();
        expect(dropped.destroy).toHaveBeenCalledOnce();
        expect(warning).toHaveBeenCalledOnce();
    });

    it('releases both built and pending strategies if the warning callback throws', async () => {
        const retained = meteredStrategy();
        const dropped = meteredStrategy();
        retained.destroy = vi.fn();
        dropped.destroy = vi.fn();
        Object.defineProperty(dropped.node, 'inputNode', {
            get: () => {
                throw new Error('setup failed');
            },
        });
        mocks.createDevice.mockResolvedValueOnce(retained).mockResolvedValueOnce(dropped);
        const devices: Device[] = [
            { id: 'first', name: 'First', type: 'gluten', bypassed: false, parameterValues: {} },
            { id: 'second', name: 'Second', type: 'gluten', bypassed: false, parameterValues: {} },
        ];
        const failure = new Error('warning failed');
        await expect(
            buildDeviceChain({} as BaseAudioContext, devices, audioNode(), audioNode(), {
                onWarning: () => {
                    throw failure;
                },
            })
        ).rejects.toBe(failure);
        expect(retained.destroy).toHaveBeenCalledOnce();
        expect(dropped.destroy).toHaveBeenCalledOnce();
    });

    it('destroys the strategies already built in the rack before the refusal throws', async () => {
        const input = audioNode();
        const output = audioNode();
        const devices: Device[] = [
            { id: 'd-comp', name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: {} },
            {
                id: 'd-plugin',
                name: 'Analog EQ',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalInstanceId: 'inst-1',
            },
        ];

        const failure = await buildDeviceChain({} as BaseAudioContext, devices, input, output, {
            trackName: 'Guitar',
        }).catch((error: unknown) => error);

        expect(failure).toMatchObject({ _tag: 'Export' });
        expect(mocks.destroy).toHaveBeenCalledTimes(1);
    });

    it('still refuses when the built device throws on the way out', async () => {
        mocks.destroy.mockImplementation(() => {
            throw new Error('slot already released');
        });
        const input = audioNode();
        const output = audioNode();
        const devices: Device[] = [
            { id: 'd-comp', name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: {} },
            {
                id: 'd-plugin',
                name: 'Analog EQ',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalInstanceId: 'inst-1',
            },
        ];

        const failure = await buildDeviceChain({} as BaseAudioContext, devices, input, output, {
            trackName: 'Guitar',
        }).catch((error: unknown) => error);

        // The teardown fault must not replace the sentence the user has to act on.
        expect(failure).toMatchObject({ _tag: 'Export' });
        expect((failure as Error).message).toContain('Bypass or remove the plugin');
        expect(mocks.loggerWarn).toHaveBeenCalledWith(expect.stringContaining('slot already released'));
    });

    it.each([false, true])(
        'propagates audible Grinder startup refusal while releasing earlier nodes (teardown throws: %s)',
        async (throws) => {
            const refusal = createOfflineGrinderSetupError(new Error('setup acknowledgement timed out'));
            mocks.createDevice.mockResolvedValueOnce(meteredStrategy()).mockRejectedValueOnce(refusal);
            if (throws) {
                mocks.destroy.mockImplementation(() => {
                    throw new Error('teardown failed');
                });
            }
            const onWarning = vi.fn();
            await expect(
                buildDeviceChain(
                    {} as BaseAudioContext,
                    [
                        { id: 'first', name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: {} },
                        { id: 'grinder', name: 'Grinder', type: 'grinder', bypassed: false, parameterValues: {} },
                    ],
                    audioNode(),
                    audioNode(),
                    { contributesAudio: true, onWarning }
                )
            ).rejects.toBe(refusal);
            expect(mocks.destroy).toHaveBeenCalledOnce();
            expect(onWarning).not.toHaveBeenCalled();
        }
    );

    it('still refuses with the latency mismatch when the mismatching device throws on teardown', async () => {
        const teardownFailure = new Error('slot already released');
        const mismatching: AudioDeviceStrategy = {
            ...meteredStrategy(),
            offlineLatencySamples: 64,
            destroy: vi.fn(() => {
                throw teardownFailure;
            }),
        };
        mocks.createDevice.mockResolvedValueOnce(mismatching);

        const failure = await buildDeviceChain(
            { sampleRate: 1000 } as BaseAudioContext,
            [{ id: 'd-latent', name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: {} }],
            audioNode(),
            audioNode(),
            { trackName: 'Guitar', deviceLatencyMs: new Map([['d-latent', 0]]) }
        ).catch((error: unknown) => error);

        expect(failure).toMatchObject({
            _tag: 'Export',
            failureKind: 'offline-device-latency-mismatch',
            compensatedFrames: 0,
            reportedFrames: 64,
        });
        expect(mismatching.destroy).toHaveBeenCalledTimes(1);
        expect(mocks.loggerWarn).toHaveBeenCalledWith(
            `gluten threw during refused setup teardown: ${String(teardownFailure)}`
        );
    });

    it('releases the strategies already built when a compensated device then fails with a plain error', async () => {
        const cause = new Error('gluten reported no latency: its engine is not running');
        mocks.createDevice.mockResolvedValueOnce(meteredStrategy()).mockRejectedValueOnce(cause);
        const onWarning = vi.fn();

        const failure = await buildDeviceChain(
            { sampleRate: 1000 } as BaseAudioContext,
            [
                { id: 'first', name: 'Proof', type: 'proof', bypassed: false, parameterValues: {} },
                { id: 'second', name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: {} },
            ],
            audioNode(),
            audioNode(),
            { trackName: 'Guitar', deviceLatencyMs: new Map([['second', 64]]), onWarning }
        ).catch((error: unknown) => error);

        expect(isOfflineCompensatedDeviceDroppedError(failure)).toBe(true);
        expect(failure).toMatchObject({ deviceId: 'second', compensatedFrames: 64, cause });
        expect(mocks.destroy).toHaveBeenCalledTimes(1);
        expect(onWarning).not.toHaveBeenCalled();
    });

    it('refuses a compensated Faust module that fails on a caller whose Faust failures degrade', async () => {
        vi.mocked(isFaustModule).mockReturnValue(true);
        const cause = new Error('Faust compile failed');
        mocks.createDevice.mockRejectedValueOnce(cause);
        const onWarning = vi.fn();

        const failure = await buildDeviceChain(
            { sampleRate: 1000 } as BaseAudioContext,
            [{ id: 'limiter', name: 'Limiter', type: 'faust-limiter', bypassed: false, parameterValues: {} }],
            audioNode(),
            audioNode(),
            {
                trackName: 'Guitar',
                deviceLatencyMs: new Map([['limiter', 5]]),
                refuseFailedFaustDevices: false,
                onWarning,
            }
        ).catch((error: unknown) => error);

        expect(isOfflineCompensatedDeviceDroppedError(failure)).toBe(true);
        expect(failure).toMatchObject({ deviceId: 'limiter', compensatedFrames: 5, cause });
        expect(onWarning).not.toHaveBeenCalled();
    });

    it.each(['ordinary', 'noncontributing'] as const)('preserves degradation for %s failures', async (kind) => {
        let error: Error = new Error('WASM unavailable');
        if (kind === 'noncontributing') {
            error = createOfflineGrinderSetupError(new Error('setup failed'));
        }
        mocks.createDevice.mockRejectedValueOnce(error);
        const onWarning = vi.fn();
        const result = await buildDeviceChain(
            {} as BaseAudioContext,
            [{ id: 'grinder', name: 'Grinder', type: 'grinder', bypassed: false, parameterValues: {} }],
            audioNode(),
            audioNode(),
            { contributesAudio: kind !== 'noncontributing', onWarning }
        );
        expect(result).toEqual([]);
        expect(onWarning).toHaveBeenCalledOnce();
    });
});
