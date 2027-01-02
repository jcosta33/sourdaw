import { resolve } from 'node:path';
import { env } from 'node:process';

import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';

import { e2eOrigin, isBuiltE2eShardRun, resolveE2ePort, SOURDAW_E2E_PORT_ENV } from './scripts/e2eServerIdentity';
import { devServerOnlySpecs } from './tests/e2e/devServerOnlySpecs';

// One lane-scoped port feeds baseURL and webServer together, so lanes sharing
// a machine export SOURDAW_E2E_PORT with a lane-unique value instead of
// silently reusing whatever checkout owns the default port. strictPort makes
// a collision abort loudly instead of drifting to another port.
const port = resolveE2ePort(env.SOURDAW_E2E_PORT);

// Serving the dev server costs about half of all CI browser runner time, so a
// built shard run (CI together with E2E_SPECS) serves a production-mode build
// instead. No CI workflow sets E2E_SPECS now that pull requests run no
// end-to-end tests. Local runs and the nightly keep the dev server.
const builtShardRun = isBuiltE2eShardRun(env);

function selectedShardSpecs(): readonly string[] {
    const parsed: unknown = JSON.parse(env.E2E_SPECS ?? '[]');
    if (!Array.isArray(parsed)) {
        throw new TypeError('E2E_SPECS must be a JSON list of spec paths');
    }
    return parsed.filter((path): path is string => typeof path === 'string');
}

// A build serves no source module URLs, so these files keep a dev server.
const devServerOnlyPaths = devServerOnlySpecs.map((path) => resolve(import.meta.dirname, path));
const shardNeedsDevServer = builtShardRun && selectedShardSpecs().some((path) => devServerOnlySpecs.includes(path));

function devServerPort(): number {
    if (port === 65535) {
        throw new RangeError(`${SOURDAW_E2E_PORT_ENV}=65535 leaves no valid port for this CI shard's dev companion`);
    }
    return port + 1;
}

const defaultIgnore = ['**/__tests__/**'];

type Project = NonNullable<PlaywrightTestConfig['projects']>[number];
type WebServer = Exclude<NonNullable<PlaywrightTestConfig['webServer']>, unknown[]>;

const devServerProjects: Project[] = [
    {
        name: 'chromium',
        use: devices['Desktop Chrome'],
    },
];
const devServerWebServer: WebServer = {
    command: `node scripts/e2eDevServer.ts ${port}`,
    stdout: 'pipe',
    stderr: 'pipe',
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    url: e2eOrigin(port),
    reuseExistingServer: !env.CI,
};

function builtShardProjects(): Project[] {
    const projects: Project[] = [
        {
            name: 'chromium',
            // A project-level ignore replaces the top-level one, so it repeats it.
            testIgnore: [...defaultIgnore, ...devServerOnlyPaths],
            use: devices['Desktop Chrome'],
        },
    ];
    if (shardNeedsDevServer) {
        projects.push({
            name: 'chromium-dev',
            testMatch: devServerOnlyPaths,
            use: { ...devices['Desktop Chrome'], baseURL: e2eOrigin(devServerPort()) },
        });
    }
    return projects;
}

function builtShardWebServers(): WebServer[] {
    const buildCommand =
        env.SOURDAW_SHARED_E2E_BUILD === '1'
            ? 'node scripts/sharedE2eBuild.ts prepare'
            : 'pnpm exec vite build --mode e2e';
    const servers: WebServer[] = [
        {
            // The default build is part of server startup, so the wait covers it.
            command: `${buildCommand} && pnpm exec vite preview --mode e2e --host 127.0.0.1 --port ${port} --strictPort`,
            url: e2eOrigin(port),
            timeout: 600_000,
            reuseExistingServer: false,
        },
    ];
    if (shardNeedsDevServer) {
        const companionPort = devServerPort();
        servers.push({
            command: `node scripts/e2eDevServer.ts ${companionPort}`,
            stdout: 'pipe',
            stderr: 'pipe',
            gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
            url: e2eOrigin(companionPort),
            reuseExistingServer: false,
        });
    }
    return servers;
}

// oxlint-disable typescript/no-unsafe-member-access -- Typed by the tests.
// oxlint-disable-next-line import/no-default-export -- Playwright requires this export shape.
export default defineConfig({
    testDir: './tests/e2e',
    testIgnore: defaultIgnore,
    // Warm each server's cold start once, before any test's first-paint bound
    // starts observing: the dev server's module transform, or the built
    // app's first load.
    globalSetup: './tests/e2e/firstPaintWarmup.ts',
    // Default per-test timeout. The ceiling accommodates independently bounded
    // cold first-paint and workspace-ready phases without outer preemption.
    // Template launches boot the WASM DSP + audio graph before the launch
    // overlay exits; early-completing tests add no runtime because this only
    // bounds the slow ones.
    timeout: 90_000,
    fullyParallel: true,
    forbidOnly: !!env.CI,
    // A result that needed a retry is a flaky result and creates the same duty as a failure.
    retries: 0,
    workers: 1,
    // In CI, `list` prints each finished case with its status and duration as
    // it completes while `blob` keeps the mergeable shard report; local runs
    // keep `'html'`.
    reporter: env.CI ? [['list'], ['blob']] : 'html',
    use: {
        baseURL: e2eOrigin(port),
        // Bound each individual Playwright action so a missing control fails
        // quickly instead of burning minutes of the long per-test timeout;
        // per-call `{ timeout }` and per-file `test.use({ actionTimeout })`
        // still override it.
        actionTimeout: 15_000,
        trace: 'retain-on-failure',
        // Decorative motion would otherwise put a fixed wait into every boot:
        // the launch overlay's exit fade alone is 650 ms. The full-motion path
        // stays covered under 'no-preference'.
        reducedMotion: 'reduce',
    },
    projects: builtShardRun ? builtShardProjects() : devServerProjects,
    webServer: builtShardRun ? builtShardWebServers() : devServerWebServer,
});
