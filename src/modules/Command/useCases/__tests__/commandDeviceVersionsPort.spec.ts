import { beforeEach, describe, expect, it, vi } from 'vitest';

type PortModule = typeof import('../commandDeviceVersionsPort');

const REGISTRAR = 'from registerCorePorts() in src/app/bootstrap.ts';

describe('commandDeviceVersionsPort', () => {
    let port: PortModule['commandDeviceVersionsPort'];

    beforeEach(async () => {
        // A fresh module graph holds an unfilled port; the shared spec fixture fills only the first one.
        vi.resetModules();
        port = (await import('../commandDeviceVersionsPort')).commandDeviceVersionsPort;
    });

    describe('while unfilled', () => {
        it('throws naming the type resolver fill and its registrar when versions are captured', () => {
            expect(() => port.capture({ argumentsValue: {}, operation: 'setTrackGain' })).toThrow(
                `commandDeviceVersionsPort.setDeviceTypeResolver() ${REGISTRAR}`
            );
        });

        it('throws naming the version resolver fill and its registrar when a device type needs a version', () => {
            port.setDeviceTypeResolver(() => ({}));

            expect(() =>
                port.capture({ argumentsValue: { deviceType: 'compressor' }, operation: 'addDevice' })
            ).toThrow(`commandDeviceVersionsPort.setResolver() ${REGISTRAR}`);
        });

        it('asserts both resolvers, naming the one that is missing', () => {
            expect(() => port.assertRegistered()).toThrow('setDeviceTypeResolver()');
            port.setDeviceTypeResolver(() => ({}));
            expect(() => port.assertRegistered()).toThrow('setResolver()');
            port.setResolver(() => 'v1');
            expect(() => port.assertRegistered()).not.toThrow();
        });
    });

    describe('once filled', () => {
        it('serves the version of every device type a command names', () => {
            port.setDeviceTypeResolver(() => ({}));
            port.setResolver((deviceType) => `${deviceType}-v2`);

            expect(port.capture({ argumentsValue: { deviceType: 'compressor' }, operation: 'addDevice' })).toEqual({
                compressor: 'compressor-v2',
            });
        });

        it('resolves the type of a device id through the type resolver', () => {
            port.setDeviceTypeResolver(({ deviceIds }) =>
                Object.fromEntries(deviceIds.map((deviceId) => [deviceId, 'reverb']))
            );
            port.setResolver((deviceType) => `${deviceType}-v3`);

            expect(port.capture({ argumentsValue: { deviceId: 'device-1' }, operation: 'setDeviceParameter' })).toEqual(
                { reverb: 'reverb-v3' }
            );
        });

        it('refuses a device id its resolver cannot type', () => {
            port.setDeviceTypeResolver(() => ({}));
            port.setResolver(() => 'v1');

            expect(() =>
                port.capture({ argumentsValue: { deviceId: 'device-1' }, operation: 'setDeviceParameter' })
            ).toThrow('Device version is unavailable for command setDeviceParameter');
        });

        it('a second type resolver fill replaces the first', () => {
            port.setResolver((deviceType) => `${deviceType}-v1`);
            port.setDeviceTypeResolver(() => ({ 'device-1': 'reverb' }));
            port.setDeviceTypeResolver(() => ({ 'device-1': 'delay' }));

            expect(port.capture({ argumentsValue: { deviceId: 'device-1' }, operation: 'setDeviceParameter' })).toEqual(
                { delay: 'delay-v1' }
            );
        });

        it('a second version resolver fill replaces the first', () => {
            port.setDeviceTypeResolver(() => ({}));
            port.setResolver(() => 'first');
            port.setResolver(() => 'second');

            expect(port.capture({ argumentsValue: { deviceType: 'eq' }, operation: 'addDevice' })).toEqual({
                eq: 'second',
            });
        });
    });
});
