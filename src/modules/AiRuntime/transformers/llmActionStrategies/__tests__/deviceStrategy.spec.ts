import { describe, expect, it } from 'vitest';

import { foreignCall, projectContext } from '../../../__tests__/trackRoutingDeviceFixture';
import { bridgeDeviceToolCall, deviceActionNames, deviceStrategyRegistry } from '../deviceStrategy';

describe('deviceStrategy', () => {
    it('registers exactly the exported device action names', () => {
        expect(new Set(deviceStrategyRegistry.keys())).toEqual(new Set(deviceActionNames));
    });

    it('returns null for a name owned by another family', () => {
        expect(
            bridgeDeviceToolCall({ call: foreignCall, context: projectContext, index: 0, sectionSignatures: [] })
        ).toBeNull();
    });

    it('reproduces the removeDevice rejection reason for a missing deviceId', () => {
        expect(
            bridgeDeviceToolCall({
                call: { name: 'removeDevice', arguments: { deviceId: 'missing-device' } },
                context: projectContext,
                index: 6,
                sectionSignatures: [],
            })
        ).toEqual({
            index: 6,
            name: 'removeDevice',
            reason: 'Expected one existing deviceId',
        });
    });
});
