import { describe, expect, it } from 'vitest';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { readProjectIdentityTransitionDependencies } from '../readProjectIdentityTransitionDependencies';

// Vitest gives this file a fresh module graph, so neither port has been filled.
describe('Project registered ports before the composition root fills them', () => {
    it('refuses every original media operation, naming the port and its registrar', async () => {
        const message =
            'projectOriginalMediaPort: no original media provider is registered; call projectOriginalMediaPort.configure() from configureProjectOriginalMediaPort() in src/app/configureProjectOriginalMediaPort.ts';
        const isCurrent = () => true;

        expect(() => projectOriginalMediaPort.capture('p', [], isCurrent)).toThrow(message);
        expect(() => projectOriginalMediaPort.restore('p', new Map(), isCurrent)).toThrow(message);
        expect(() => projectOriginalMediaPort.activate('p', [], isCurrent)).toThrow(message);
    });

    it('throws on an identity transition dependency read, naming the port and its registrar', () => {
        expect(() => readProjectIdentityTransitionDependencies()).toThrow(
            'projectIdentityTransitionDependencies: no identity transition dependencies are registered; call setProjectIdentityTransitionDependencies() from configureProjectTimeAndIdentity() in src/app/bootstrap.ts'
        );
    });
});
