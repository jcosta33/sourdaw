import { describe, expect, it } from 'vitest';

import { type Device } from '../../../../models/TrackViewTypes';
import { deriveDeviceSlot, type DeviceHostState } from '../deriveDeviceSlot';

const baseDevice = (overrides: Partial<Device> = {}): Device => ({
    id: 'device-1',
    name: 'MySynth',
    type: 'external-plugin',
    bypassed: false,
    parameterValues: {},
    externalPluginId: 'plugin-synth',
    externalPluginPortableId: 'vst3:com.vendor.mysynth',
    externalInstanceId: 'inst-1',
    ...overrides,
});

const baseHost = (overrides: Partial<DeviceHostState> = {}): DeviceHostState => ({
    supportedPlugins: [
        {
            id: 'plugin-synth',
            format: 'vst3',
            descriptor_id: 'com.vendor.mysynth',
            has_custom_ui: true,
        },
    ],
    activations: {},
    editors: {},
    restoreFailureVersion: 0,
    ...overrides,
});

describe('deriveDeviceSlot — safe start disabled state', () => {
    it('marks a disabled external plugin as safeStartDisabled, keeps unavailable false, hides editor, and preserves the message', () => {
        const message = 'Switched off for safe start — settings and automation are preserved.';
        const slot = deriveDeviceSlot(
            baseDevice(),
            baseHost({
                activations: {
                    'inst-1': { status: 'disabled', message },
                },
            })
        );

        expect(slot.safeStartDisabled).toBe(true);
        expect(slot.unavailable).toBe(false);
        expect(slot.editor).toBeNull();
        expect(slot.activationMessage).toBe(message);
    });

    it('keeps unavailable false for a disabled slot even before the plugin scan finishes', () => {
        const message = 'Switched off for safe start — settings and automation are preserved.';
        const slot = deriveDeviceSlot(
            baseDevice(),
            baseHost({
                supportedPlugins: [],
                activations: {
                    'inst-1': { status: 'disabled', message },
                },
            })
        );

        expect(slot.safeStartDisabled).toBe(true);
        expect(slot.unavailable).toBe(false);
        expect(slot.editor).toBeNull();
        expect(slot.activationMessage).toBe(message);
    });

    it('keeps error and active slots distinct from safeStartDisabled', () => {
        const errorSlot = deriveDeviceSlot(
            baseDevice(),
            baseHost({
                activations: {
                    'inst-1': { status: 'error', message: 'Failed to load' },
                },
            })
        );
        expect(errorSlot.safeStartDisabled).toBe(false);
        expect(errorSlot.unavailable).toBe(true);
        expect(errorSlot.editor).toBeNull();

        const activeSlot = deriveDeviceSlot(
            baseDevice(),
            baseHost({
                activations: {
                    'inst-1': { status: 'active' },
                },
            })
        );
        expect(activeSlot.safeStartDisabled).toBe(false);
        expect(activeSlot.unavailable).toBe(false);
        expect(activeSlot.editor).toEqual({ instanceId: 'inst-1', isOpen: false });
    });
});
