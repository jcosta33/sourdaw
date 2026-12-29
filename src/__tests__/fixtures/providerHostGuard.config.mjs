import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(name, import.meta.url));

export default {
    root,
    resolve: { alias: { '#': fileURLToPath(new URL('../../', import.meta.url)) } },
    test: {
        environment: 'jsdom',
        include: [fixture('./providerHostGuard.fixture.ts')],
        setupFiles: [fixture('./providerHostTransports.ts'), fixture('../../setupTests.ts')],
        sequence: { setupFiles: 'list' },
        maxWorkers: 1,
    },
};
