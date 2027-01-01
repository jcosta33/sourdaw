import { afterEach, describe, expect, it } from 'vitest';

import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';

import { trackStore } from '../../stores/trackStore';
import { createTrack } from '../createTrack';
import { getDeviceTypesForCommandDeviceIds } from '../getDeviceTypesForCommandDeviceIds';

describe('getDeviceTypesForCommandDeviceIds', () => {
    afterEach(() => {
        trackStore.set(null);
        pluginScanStore.set(defaultPluginScanState);
    });

    it('resolves existing devices and the application-owned MIDI default', () => {
        const existing = createTrack({
            id: 'track-existing',
            initialAlternativeId: 'alternative-existing',
            initialDeviceId: 'device-existing',
            kind: 'midi',
            name: 'Keys',
        });
        const external = createTrack({
            id: 'track-external',
            initialAlternativeId: 'alternative-external',
            kind: 'audio',
            name: 'External',
        });
        external.devices = [
            {
                bypassed: false,
                externalPluginId: 'com.vendor.plugin',
                id: 'device-external',
                name: 'Vendor Plugin',
                parameterValues: {},
                type: 'external-plugin',
            },
        ];
        trackStore.set({ selectedTrackId: null, tracks: [existing, external] });

        expect(
            getDeviceTypesForCommandDeviceIds({
                argumentsValue: { deviceId: 'device-existing' },
                deviceIds: ['device-existing'],
                operation: 'setDeviceParameter',
            })
        ).toEqual({ 'device-existing': 'builtin-synth' });
        expect(
            getDeviceTypesForCommandDeviceIds({
                argumentsValue: {
                    initialDeviceId: 'device-new',
                    kind: 'midi',
                },
                deviceIds: ['device-new'],
                operation: 'addTrack',
            })
        ).toEqual({ 'device-new': 'builtin-synth' });
        expect(
            getDeviceTypesForCommandDeviceIds({
                argumentsValue: { deviceId: 'device-external' },
                deviceIds: ['device-external'],
                operation: 'setExternalPluginState',
            })
        ).toEqual({ 'device-external': 'com.vendor.plugin' });
    });

    it('names a moved plugin by the scanned id its portable id resolves to', () => {
        const track = createTrack({
            id: 'track-external',
            initialAlternativeId: 'alternative-external',
            kind: 'audio',
            name: 'External',
        });
        track.devices = [
            {
                bypassed: false,
                externalPluginId: 'old-path-id',
                externalPluginPortableId: 'clap:com.vendor.reverb',
                id: 'device-external',
                name: 'Reverb',
                parameterValues: {},
                type: 'external-plugin',
            },
        ];
        trackStore.set({ selectedTrackId: null, tracks: [track] });
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [
                {
                    id: 'new-path-id',
                    name: 'Reverb',
                    vendor: 'Vendor',
                    format: 'clap',
                    category: 'effect',
                    path: '/plugins/reverb.clap',
                    version: '1.0',
                    descriptor_id: 'com.vendor.reverb',
                    num_inputs: 2,
                    num_outputs: 2,
                    num_parameters: 0,
                    has_custom_ui: false,
                },
            ],
        });

        expect(
            getDeviceTypesForCommandDeviceIds({
                argumentsValue: { deviceId: 'device-external' },
                deviceIds: ['device-external'],
                operation: 'setDeviceParameter',
            })
        ).toEqual({ 'device-external': 'new-path-id' });
    });

    it('resolves a restore snapshot operand that is already gone from the track store', () => {
        const host = createTrack({
            id: 'track-host',
            initialAlternativeId: 'alternative-host',
            kind: 'audio',
            name: 'Host',
        });
        trackStore.set({ selectedTrackId: null, tracks: [host] });

        expect(
            getDeviceTypesForCommandDeviceIds({
                argumentsValue: {
                    deviceIndex: 0,
                    deviceSnapshot: {
                        bypassed: false,
                        id: 'device-restored',
                        name: 'Supersaw Pad',
                        parameterValues: {},
                        type: 'factory-faust-supersaw-pad',
                    },
                    expectedDeviceIds: ['device-neighbour'],
                    trackId: 'track-host',
                },
                deviceIds: ['device-restored'],
                operation: 'restoreDevice',
            })
        ).toEqual({ 'device-restored': 'factory-faust-supersaw-pad' });
        expect(
            getDeviceTypesForCommandDeviceIds({
                argumentsValue: {
                    deviceIndex: 0,
                    deviceSnapshot: {
                        bypassed: false,
                        externalPluginId: 'com.vendor.plugin',
                        id: 'device-restored-external',
                        name: 'Vendor Plugin',
                        parameterValues: {},
                        type: 'external-plugin',
                    },
                    trackId: 'track-host',
                },
                deviceIds: ['device-restored-external'],
                operation: 'restoreDevice',
            })
        ).toEqual({ 'device-restored-external': 'com.vendor.plugin' });
    });
});
