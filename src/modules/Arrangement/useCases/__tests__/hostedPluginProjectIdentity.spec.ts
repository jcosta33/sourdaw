import { expect, it } from 'vitest';

import { hostedPluginProjectIdentity } from '../hostedPluginProjectIdentity';

it('distinguishes missing bootstrap wiring from a registered reader with an unsettled project', () => {
    expect(() => hostedPluginProjectIdentity.read()).toThrow(/hostedPluginProjectIdentity.*src\/app\/bootstrap/u);

    let projectId: string | undefined;
    hostedPluginProjectIdentity.setProvider(() => projectId);
    expect(hostedPluginProjectIdentity.read()).toBeUndefined();

    projectId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
    expect(hostedPluginProjectIdentity.read()).toBe(projectId);
});
