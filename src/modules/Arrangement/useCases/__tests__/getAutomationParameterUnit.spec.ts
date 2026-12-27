import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    defaultExternalPluginParameterState,
    defaultPluginScanState,
    type ExternalPluginParameter,
    externalPluginParameterStore,
    pluginScanStore,
    type PluginScanState,
} from '#/modules/PluginHost/stores';

import { BUILTIN_PLUGINS } from '../../models/DeviceParameter';
import { isDeviceParameterAutomatable } from '../../models/DeviceParameterLaw';
import { createTrack } from '../../models/Track';
import { getAutomationParameterUnit } from '../getAutomationParameterUnit';
import { getTrackById } from '../getTrackById';

vi.mock('../getTrackById', () => ({
    getTrackById: vi.fn(),
}));

describe('getAutomationParameterUnit', () => {
    beforeEach(() => {
        vi.mocked(getTrackById).mockReset();
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        pluginScanStore.set(defaultPluginScanState);
    });

    it('returns the builtin filter cutoff descriptor unit in Hz', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push({
            id: 'device-filter',
            name: 'Filter',
            type: 'builtin-filter',
            bypassed: false,
            parameterValues: { 'filter-cutoff': 440 },
        });
        vi.mocked(getTrackById).mockReturnValue(track);

        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'device-filter:filter-cutoff',
            })
        ).toBe('Hz');
    });

    it("returns '' for a resolved descriptor parameter that declares no unit", () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push({
            id: 'device-filter',
            name: 'Filter',
            type: 'builtin-filter',
            bypassed: false,
            parameterValues: { 'filter-cutoff': 440 },
        });
        vi.mocked(getTrackById).mockReturnValue(track);

        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'device-filter:filter-resonance',
            })
        ).toBe('');
    });

    it('returns every automatable built-in parameter unit from its owning descriptor', () => {
        const devices = BUILTIN_PLUGINS.map((plugin, index) => ({
            id: `device-${index}`,
            name: plugin.name,
            type: plugin.id,
            bypassed: false,
            parameterValues: {},
        }));
        vi.mocked(getTrackById).mockReturnValue({
            ...createTrack({ id: 'track-1', name: 'Track', kind: 'audio' }),
            devices,
        });

        let compared = 0;
        for (let deviceIndex = 0; deviceIndex < BUILTIN_PLUGINS.length; deviceIndex++) {
            const plugin = BUILTIN_PLUGINS[deviceIndex]!;
            for (const parameter of plugin.parameters) {
                if (!isDeviceParameterAutomatable({ deviceType: plugin.id, paramId: parameter.id })) {
                    continue;
                }
                compared++;
                expect(
                    getAutomationParameterUnit({
                        trackId: 'track-1',
                        parameterTargetId: `device-${deviceIndex}:${parameter.id}`,
                    }),
                    `${plugin.id}.${parameter.id}`
                ).toBe(parameter.unit);
            }
        }

        expect(compared).toBeGreaterThan(100);
    });

    it('resolves the descriptor unit for a persisted legacy device type', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push({
            id: 'device-crumbs',
            name: 'Crumbs',
            type: 'cRuMbS',
            bypassed: false,
            parameterValues: { attack: 0.001 },
        });
        vi.mocked(getTrackById).mockReturnValue(track);

        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'device-crumbs:attack',
            })
        ).toBe('s');
    });

    it('resolves a target whose owner names the legacy device type instead of the device id', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push({
            id: 'device-crumbs',
            name: 'Crumbs',
            type: 'cRuMbS',
            bypassed: false,
            parameterValues: { attack: 0.001 },
        });
        vi.mocked(getTrackById).mockReturnValue(track);

        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'cRuMbS:attack',
            })
        ).toBe('s');
    });

    it('fails closed when the target or track cannot be resolved', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        vi.mocked(getTrackById).mockReturnValue(track);

        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'device-missing:filter-cutoff',
            })
        ).toBeNull();
        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'device-filter:',
            })
        ).toBeNull();
        vi.mocked(getTrackById).mockReturnValue(undefined);
        expect(
            getAutomationParameterUnit({
                trackId: 'track-missing',
                parameterTargetId: 'device-filter:filter-cutoff',
            })
        ).toBeNull();
    });

    it('refuses an ambiguous target when two devices answer for the same legacy type', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push(
            {
                id: 'device-filter-1',
                name: 'Filter',
                type: 'builtin-filter',
                bypassed: false,
                parameterValues: {},
            },
            {
                id: 'device-filter-2',
                name: 'Filter',
                type: 'builtin-filter',
                bypassed: false,
                parameterValues: {},
            }
        );
        vi.mocked(getTrackById).mockReturnValue(track);

        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'builtin-filter:filter-cutoff',
            })
        ).toBeNull();
    });

    it('returns null for track-owned gain, pan, and send targets', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push({
            id: 'device-crust',
            name: 'Crust',
            type: 'crust',
            bypassed: false,
            parameterValues: { gain: 0 },
        });
        vi.mocked(getTrackById).mockReturnValue(track);

        for (const parameterTargetId of ['gain', 'pan', 'send:bus-1']) {
            expect(getAutomationParameterUnit({ trackId: 'track-1', parameterTargetId }), parameterTargetId).toBeNull();
        }
        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'device-crust:gain',
            })
        ).toBe('dB');
    });

    it('uses a provided track snapshot instead of reading the live track store', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push({
            id: 'device-filter',
            name: 'Filter',
            type: 'builtin-filter',
            bypassed: false,
            parameterValues: { 'filter-cutoff': 440 },
        });

        vi.mocked(getTrackById).mockReturnValue(undefined);
        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'device-filter:filter-cutoff',
                tracks: [track],
            })
        ).toBe('Hz');

        vi.mocked(getTrackById).mockReturnValue(track);
        expect(
            getAutomationParameterUnit({
                trackId: 'track-1',
                parameterTargetId: 'device-filter:filter-cutoff',
                tracks: [],
            })
        ).toBeNull();
    });

    describe('external plugin devices', () => {
        const DRIVE: ExternalPluginParameter = {
            id: 3,
            name: 'Drive',
            value: 0.4,
            defaultValue: 0.5,
            minValue: -12,
            maxValue: 24,
            unit: 'dB',
            isAutomatable: true,
            displayText: null,
            stepCount: 0,
            isList: false,
            isReadOnly: false,
        };

        function seedPluginTrack(instanceId = 'inst-1'): void {
            const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
            track.devices.push({
                id: 'device-plugin',
                name: 'Airwindows Console',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'plugin-a',
                externalInstanceId: instanceId,
            });
            vi.mocked(getTrackById).mockReturnValue(track);
        }

        function scannedPlugin(
            format: string,
            overrides: Partial<PluginScanState['scannedPlugins'][number]> = {}
        ): PluginScanState['scannedPlugins'][number] {
            return {
                id: 'plugin-a',
                name: 'Airwindows Console',
                vendor: 'Vendor',
                format,
                category: 'effect',
                path: '/plugins/plugin-a',
                version: '1.0',
                descriptor_id: 'plugin-a-descriptor',
                num_inputs: 2,
                num_outputs: 2,
                num_parameters: 1,
                has_custom_ui: false,
                ...overrides,
            };
        }

        it("returns the plugin's declared unit", () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } },
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('clap')],
            });

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('dB');
        });

        it("returns the unit of a moved plugin found by the device's portable id", () => {
            seedPluginTrack();
            const track = getTrackById('track-1')!;
            track.devices[0]!.externalPluginPortableId = 'clap:plugin-a-descriptor';
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } },
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('clap', { id: 'new-path-id' })],
            });

            expect(getAutomationParameterUnit({ trackId: 'track-1', parameterTargetId: 'device-plugin:3' })).toBe('dB');
        });

        it('refuses a parameter id the instance never declared', () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } },
            });

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:4',
                })
            ).toBeNull();
        });

        it("returns '' for a normalized VST3 parameter whose descriptor unit is '%'", () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: {
                    'inst-1': {
                        engineAttached: true,
                        parameters: [
                            { ...DRIVE, value: 0.25, defaultValue: 0.25, minValue: 0, maxValue: 1, unit: '%' },
                        ],
                    },
                },
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('vst3')],
            });

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('');
        });

        it("returns '' for a normalized VST3 parameter whose descriptor unit is Hz", () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: {
                    'inst-1': {
                        engineAttached: true,
                        parameters: [
                            { ...DRIVE, value: 0.25, defaultValue: 0.25, minValue: 0, maxValue: 1, unit: 'Hz' },
                        ],
                    },
                },
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('vst3')],
            });

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('');
        });

        it('matches the normalized VST3 scan record by descriptor id as well as scan id', () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } },
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('VST3', { id: 'scan-hash', descriptor_id: 'plugin-a' })],
            });

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('');
        });

        it('keeps the plain-domain unit for a supported CLAP scan record', () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [{ ...DRIVE, unit: 'Hz' }] } },
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('clap')],
            });

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('Hz');
        });

        it('fails closed for an unsupported AU scan record', () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [{ ...DRIVE, unit: 'Hz' }] } },
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('au')],
            });

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('');
        });

        it('fails closed when no supported scan record matches the external plugin', () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [{ ...DRIVE, unit: 'Hz' }] } },
            });
            pluginScanStore.set(defaultPluginScanState);

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('');
        });

        it('fails closed for a normalized VST3 snapshot with unit Hz when the scan record is missing', () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: {
                    'inst-1': {
                        engineAttached: true,
                        parameters: [
                            { ...DRIVE, value: 0.25, defaultValue: 0.25, minValue: 0, maxValue: 1, unit: 'Hz' },
                        ],
                    },
                },
            });
            pluginScanStore.set(defaultPluginScanState);

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('');
        });

        it('treats a device identified by externalInstanceId as an unverified external plugin when no scan matches', () => {
            const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
            track.devices.push({
                id: 'device-plugin',
                name: 'Airwindows Console',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalInstanceId: 'inst-1',
            });
            vi.mocked(getTrackById).mockReturnValue(track);
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } },
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('clap')],
            });

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('');
        });

        it('uses a provided plugin parameter snapshot instead of reading the live store', () => {
            seedPluginTrack();
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('clap')],
            });
            externalPluginParameterStore.set(defaultExternalPluginParameterState);
            const snapshot = { byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } } };

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                    externalPluginParameterState: snapshot,
                })
            ).toBe('dB');

            externalPluginParameterStore.set(snapshot);
            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                    externalPluginParameterState: defaultExternalPluginParameterState,
                })
            ).toBeNull();
        });

        it('uses a provided scanned plugin snapshot instead of the live scan store', () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } },
            });
            pluginScanStore.set(defaultPluginScanState);

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                    scannedPlugins: [scannedPlugin('vst3')],
                })
            ).toBe('');

            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('clap')],
            });
            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                    scannedPlugins: [],
                })
            ).toBe('');
            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                    scannedPlugins: [scannedPlugin('clap')],
                })
            ).toBe('dB');

            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [scannedPlugin('vst3')],
            });
            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                    scannedPlugins: [scannedPlugin('clap')],
                })
            ).toBe('dB');
        });
    });
});
