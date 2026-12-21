import { describe, expect, it } from 'vitest';

import { acceptsSidechainInput } from '#/modules/AudioEngine/useCases';

import { bridgeRoutingToolCall, routingActionNames, routingStrategyRegistry } from '../routingStrategy';

import { foreignCall, projectContext } from './trackRoutingDeviceFixture';

describe('routingStrategy', () => {
    it('registers exactly the exported routing action names', () => {
        expect(new Set(routingStrategyRegistry.keys())).toEqual(new Set(routingActionNames));
    });

    it('returns null for a name owned by another family', () => {
        expect(
            bridgeRoutingToolCall({
                acceptsSidechainInput,
                call: foreignCall,
                context: projectContext,
                index: 0,
                sidechainRouteDeviceAdmissions: [],
            })
        ).toBeNull();
    });

    it('reproduces the createBus rejection reason for an empty name', () => {
        expect(
            bridgeRoutingToolCall({
                acceptsSidechainInput,
                call: { name: 'createBus', arguments: { name: '' } },
                context: projectContext,
                index: 4,
                sidechainRouteDeviceAdmissions: [],
            })
        ).toEqual({
            index: 4,
            name: 'createBus',
            reason: 'Expected only a non-empty bus name no longer than 120 characters without framing or control characters',
        });
    });
});
