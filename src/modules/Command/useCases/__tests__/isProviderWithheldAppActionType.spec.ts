import { describe, expect, it, vi } from 'vitest';

vi.mock('../executableAppActionRegistry', () => {
    const descriptors = new Map<string, { discoverability?: string }>([
        ['fixture-withheld', { discoverability: 'withheld' }],
        ['fixture-hidden', { discoverability: 'hidden' }],
        ['fixture-visible', { discoverability: 'visible' }],
        ['fixture-default', {}],
    ]);
    return {
        executableAppActionDescriptorByType: descriptors,
        isExecutableAppActionType: (type: string) => descriptors.has(type),
    };
});

import { isProviderWithheldAppActionType } from '../isProviderWithheldAppActionType';

describe('provider withholding classifier', () => {
    it('refuses only the explicitly withheld fixture registration', () => {
        expect(
            ['fixture-withheld', 'fixture-hidden', 'fixture-visible', 'fixture-default', 'unknown'].map(
                isProviderWithheldAppActionType
            )
        ).toEqual([true, false, false, false, false]);
    });
});
