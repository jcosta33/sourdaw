import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const testDirectory = dirname(fileURLToPath(import.meta.url));
const modulesDirectory = join(testDirectory, '..', '..', '..');
const audioEngineUseCases = readFileSync(join(testDirectory, '..', 'index.ts'), 'utf8');
const audioEngineContract = readFileSync(
    join(modulesDirectory, 'AudioEngine', 'models', 'AudioEngineState.ts'),
    'utf8'
);
const arrangementUseCases = readFileSync(join(modulesDirectory, 'Arrangement', 'useCases', 'index.ts'), 'utf8');
const handleRemoveDevice = readFileSync(
    join(modulesDirectory, 'Arrangement', 'handlers', 'device', 'handleRemoveDevice.ts'),
    'utf8'
);
const instrumentsTabDirectory = join(
    modulesDirectory,
    'ContentBrowser',
    'presentations',
    'views',
    'Sidebar',
    'instrumentsTab'
);
const instrumentsTabFiles = readdirSync(instrumentsTabDirectory)
    .filter((file) => file.endsWith('.ts') || file.endsWith('.tsx'))
    .sort();
const instrumentsTab = instrumentsTabFiles
    .map((file) => readFileSync(join(instrumentsTabDirectory, file), 'utf8'))
    .join('\n');
const nebulaDriftDirectory = join(modulesDirectory, 'Project', 'useCases', 'demoProjects', 'nebulaDrift');
const nebulaDriftFiles = readdirSync(nebulaDriftDirectory)
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts') && !file.endsWith('.test.ts'))
    .sort();
const nebulaDriftDemo = nebulaDriftFiles
    .map((file) => readFileSync(join(nebulaDriftDirectory, file), 'utf8'))
    .join('\n');

describe('public device topology boundary', () => {
    it('does not expose raw topology device writers through the engine contract', () => {
        expect(audioEngineUseCases).not.toMatch(/export \{ addDeviceToStrip \}/);
        expect(audioEngineUseCases).not.toMatch(/export \{ removeDeviceFromStrip \}/);
        expect(audioEngineContract).not.toContain('addDeviceToStrip');
        expect(audioEngineContract).not.toContain('removeDeviceFromStrip');
        expect(existsSync(join(testDirectory, '..', 'deviceControls', 'addDeviceToStrip.ts'))).toBe(false);
        expect(existsSync(join(testDirectory, '..', 'deviceControls', 'removeDeviceFromStrip.ts'))).toBe(false);
    });

    it('keeps project device removal private to the registered handler', () => {
        expect(arrangementUseCases).not.toMatch(/export \{ removeDevice \}/);
        expect(existsSync(join(modulesDirectory, 'Arrangement', 'useCases', 'device', 'removeDevice.ts'))).toBe(false);
        expect(handleRemoveDevice).not.toContain('../../useCases/device/removeDevice');
        expect(handleRemoveDevice).toContain('../../useCases/device/prepareRemoveDevice');
    });

    it('routes Toaster and Grand Boule cards through compiled preset actions', () => {
        expect(instrumentsTab).not.toContain('createDrumTrackStack');
        expect(instrumentsTab).not.toContain('createGrandBouleTrack');
        expect(instrumentsTab).toContain('compileToasterTrackStackActions');
        expect(instrumentsTab).toContain("executeCatalogPreset('grand-boule-default')");
    });

    it('rehydrates the demo Toaster through the validated snapshot boundary', () => {
        expect(nebulaDriftDemo).not.toContain('addDeviceToStrip');
        expect(nebulaDriftDemo).toContain('projectTrackToLiveStrip');
    });
});
