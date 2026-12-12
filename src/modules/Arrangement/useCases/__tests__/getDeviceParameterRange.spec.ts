import { beforeEach, describe, expect, it } from 'vitest';

import {
    defaultExternalPluginParameterState,
    type ExternalPluginParameter,
    externalPluginParameterStore,
} from '#/modules/PluginHost/stores';

import { BUILTIN_PLUGINS } from '../../models/DeviceParameter';
import { createTrack } from '../../models/Track';
import { trackStore } from '../../stores/trackStore';
import { getDeviceParameterRange } from '../getDeviceParameterRange';

describe('getDeviceParameterRange', () => {
    beforeEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
    });

    it('resolves every built-in plugin parameter range and scaling including non-automatable controls', () => {
        const devices = BUILTIN_PLUGINS.map((plugin, index) => ({
            id: `device-${index}`,
            name: plugin.name,
            type: plugin.id,
            bypassed: false,
            parameterValues: {},
        }));
        trackStore.set({
            tracks: [{ ...createTrack({ id: 'track-1', name: 'Track', kind: 'audio' }), devices }],
            selectedTrackId: null,
            ghostClips: [],
        });

        let compared = 0;
        let nonAutomatableCount = 0;
        for (let deviceIndex = 0; deviceIndex < BUILTIN_PLUGINS.length; deviceIndex++) {
            const plugin = BUILTIN_PLUGINS[deviceIndex]!;
            for (const parameter of plugin.parameters) {
                if (!parameter.automatable) {
                    nonAutomatableCount++;
                }
                compared++;
                expect(
                    getDeviceParameterRange({
                        trackId: 'track-1',
                        deviceId: `device-${deviceIndex}`,
                        paramId: parameter.id,
                    }),
                    `${plugin.id}.${parameter.id}`
                ).toEqual({
                    min: parameter.minValue,
                    max: parameter.maxValue,
                    scaling: parameter.scaling === 'log' ? 'log' : 'linear',
                });
            }
        }

        expect(compared).toBeGreaterThan(100);
        expect(nonAutomatableCount).toBeGreaterThan(0);
    });

    it('finds a device across all tracks when trackId is omitted or stale', () => {
        const trackA = createTrack({ id: 'track-a', name: 'A', kind: 'audio' });
        const trackB = createTrack({ id: 'track-b', name: 'B', kind: 'audio' });
        trackB.devices.push({
            id: 'dev-gluten',
            name: 'Gluten',
            type: 'gluten',
            bypassed: false,
            parameterValues: {},
        });
        trackStore.set({ tracks: [trackA, trackB], selectedTrackId: null, ghostClips: [] });

        expect(getDeviceParameterRange({ deviceId: 'dev-gluten', paramId: 'threshold' })).toEqual({
            min: -60,
            max: 0,
            scaling: 'linear',
        });
        expect(getDeviceParameterRange({ trackId: 'track-a', deviceId: 'dev-gluten', paramId: 'attack' })).toEqual({
            min: 0.02,
            max: 250,
            scaling: 'log',
        });
    });

    it('resolves legacy drum-kit and case-insensitive legacy device names', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push(
            {
                id: 'dev-drum',
                name: 'Drum Kit',
                type: 'drum-kit',
                bypassed: false,
                parameterValues: {},
            },
            {
                id: 'dev-crumbs',
                name: 'Crumbs',
                type: 'cRuMbS',
                bypassed: false,
                parameterValues: {},
            }
        );
        trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] });

        expect(getDeviceParameterRange({ trackId: 'track-1', deviceId: 'dev-drum', paramId: 'level' })).toEqual({
            min: -60,
            max: 6,
            scaling: 'linear',
        });
        expect(
            getDeviceParameterRange({ trackId: 'track-1', deviceId: 'dev-crumbs', paramId: 'filterCutoff' })
        ).toEqual({
            min: 20,
            max: 20_000,
            scaling: 'log',
        });
    });

    it('returns null when the device or parameter cannot be resolved', () => {
        const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
        track.devices.push({
            id: 'dev-gluten',
            name: 'Gluten',
            type: 'gluten',
            bypassed: false,
            parameterValues: {},
        });
        trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] });

        expect(
            getDeviceParameterRange({ trackId: 'track-1', deviceId: 'missing-dev', paramId: 'threshold' })
        ).toBeNull();
        expect(getDeviceParameterRange({ trackId: 'track-1', deviceId: 'dev-gluten', paramId: 'unknown' })).toBeNull();
    });

    describe('hosted external plugins', () => {
        const DRIVE: ExternalPluginParameter = {
            id: 3,
            name: 'Drive',
            value: 0,
            defaultValue: 0,
            minValue: -12,
            maxValue: 24,
            unit: 'dB',
            isAutomatable: false,
            displayText: null,
            stepCount: 0,
            isList: false,
            isReadOnly: false,
        };

        function seedExternalPlugin(instanceId = 'inst-1'): void {
            const track = createTrack({ id: 'track-1', name: 'Track', kind: 'audio' });
            track.devices.push({
                id: 'dev-ext',
                name: 'Hosted EQ',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'plugin-a',
                externalInstanceId: instanceId,
            });
            trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] });
        }

        it('resolves published external plugin bounds when engineAttached is true, even if non-automatable', () => {
            seedExternalPlugin();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } },
            });

            expect(getDeviceParameterRange({ trackId: 'track-1', deviceId: 'dev-ext', paramId: '3' })).toEqual({
                min: -12,
                max: 24,
                scaling: 'linear',
            });
        });

        it('returns null when the external plugin is not attached or does not declare the parameter', () => {
            seedExternalPlugin();
            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: false, parameters: [DRIVE] } },
            });

            expect(getDeviceParameterRange({ trackId: 'track-1', deviceId: 'dev-ext', paramId: '3' })).toBeNull();

            externalPluginParameterStore.set({
                byInstanceId: { 'inst-1': { engineAttached: true, parameters: [DRIVE] } },
            });
            expect(getDeviceParameterRange({ trackId: 'track-1', deviceId: 'dev-ext', paramId: '99' })).toBeNull();
        });

        it('returns null when published external plugin bounds are non-finite, equal, or inverted', () => {
            seedExternalPlugin();
            const invalidBounds = [
                { minValue: Number.NEGATIVE_INFINITY, maxValue: 1 },
                { minValue: 0, maxValue: Number.POSITIVE_INFINITY },
                { minValue: Number.NaN, maxValue: 1 },
                { minValue: 5, maxValue: 5 },
                { minValue: 10, maxValue: 2 },
            ];

            for (const [index, bounds] of invalidBounds.entries()) {
                externalPluginParameterStore.set({
                    byInstanceId: {
                        'inst-1': {
                            engineAttached: true,
                            parameters: [{ ...DRIVE, ...bounds }],
                        },
                    },
                });
                expect(
                    getDeviceParameterRange({ trackId: 'track-1', deviceId: 'dev-ext', paramId: '3' }),
                    `bounds case ${String(index)}`
                ).toBeNull();
            }
        });
    });
});
