import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    defaultExternalPluginParameterState,
    type ExternalPluginParameter,
    externalPluginParameterStore,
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

        it("returns the plugin's declared unit", () => {
            seedPluginTrack();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } },
            });

            expect(
                getAutomationParameterUnit({
                    trackId: 'track-1',
                    parameterTargetId: 'device-plugin:3',
                })
            ).toBe('dB');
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
    });
});
