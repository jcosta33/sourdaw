/**
 * Where the shell finds the native addon and the plugin-scan leaf helper (jcosta33/sourdaw#3488).
 *
 * Packaged builds always load both binaries from `resourcesPath` and ignore
 * environment overrides so an external environment cannot redirect a signed,
 * fuse-hardened app to untrusted code. Unpackaged builds honor the override
 * environment variables before falling back to the crate-local artifacts.
 */
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    formatNativeAddonLoadError,
    NATIVE_ADDON_FILE,
    NATIVE_ADDON_PATH_ENV,
    NATIVE_SCAN_HELPER_FILE,
    NATIVE_SCAN_HELPER_PATH_ENV,
    readGpuMemoryBudget,
    resolveNativeAddonPath,
    resolveScanHelperPath,
    type NativeAddon,
} from '../native.js';

describe('resolveNativeAddonPath', () => {
    it('ignores the env override when packaged and reads from resourcesPath', () => {
        const resolved = resolveNativeAddonPath({
            env: { [NATIVE_ADDON_PATH_ENV]: '/custom/sourdaw-native.node' },
            isPackaged: true,
            resourcesPath: '/Applications/Sourdaw.app/Contents/Resources',
            repoRoot: '/repo',
        });

        expect(resolved).toBe(join('/Applications/Sourdaw.app/Contents/Resources', NATIVE_ADDON_FILE));
    });

    it('reads the packaged addon from resourcesPath when there is no override', () => {
        const resolved = resolveNativeAddonPath({
            env: {},
            isPackaged: true,
            resourcesPath: '/Applications/Sourdaw.app/Contents/Resources',
            repoRoot: '/repo',
        });

        expect(resolved).toBe(join('/Applications/Sourdaw.app/Contents/Resources', NATIVE_ADDON_FILE));
    });

    it('honors the env override when unpackaged', () => {
        const resolved = resolveNativeAddonPath({
            env: { [NATIVE_ADDON_PATH_ENV]: '/custom/sourdaw-native.node' },
            isPackaged: false,
            resourcesPath: '/unused',
            repoRoot: '/repo',
        });

        expect(resolved).toBe('/custom/sourdaw-native.node');
    });

    it('reads the dev addon beside its crate when unpackaged without a non-empty override', () => {
        expect(
            resolveNativeAddonPath({
                env: {},
                isPackaged: false,
                resourcesPath: '/unused',
                repoRoot: '/repo',
            })
        ).toBe(join('/repo', 'crates', 'sourdaw-native', NATIVE_ADDON_FILE));

        expect(
            resolveNativeAddonPath({
                env: { [NATIVE_ADDON_PATH_ENV]: '' },
                isPackaged: false,
                resourcesPath: '/unused',
                repoRoot: '/repo',
            })
        ).toBe(join('/repo', 'crates', 'sourdaw-native', NATIVE_ADDON_FILE));
    });
});

describe('resolveScanHelperPath', () => {
    it('ignores the env override when packaged and reads from resourcesPath', () => {
        const resolved = resolveScanHelperPath({
            env: { [NATIVE_SCAN_HELPER_PATH_ENV]: '/custom/sourdaw-plugin-scan-helper' },
            isPackaged: true,
            resourcesPath: '/Applications/Sourdaw.app/Contents/Resources',
            repoRoot: '/repo',
            platform: 'darwin',
        });

        expect(resolved).toBe('/Applications/Sourdaw.app/Contents/Resources/sourdaw-plugin-scan-helper');
    });

    it('honors the env override when unpackaged', () => {
        const resolved = resolveScanHelperPath({
            env: { [NATIVE_SCAN_HELPER_PATH_ENV]: '/custom/sourdaw-plugin-scan-helper' },
            isPackaged: false,
            resourcesPath: '/unused',
            repoRoot: '/repo',
            platform: 'darwin',
        });

        expect(resolved).toBe('/custom/sourdaw-plugin-scan-helper');
    });

    it('reads the packaged helper from resourcesPath when there is no override', () => {
        const resolved = resolveScanHelperPath({
            env: {},
            isPackaged: true,
            resourcesPath: '/Applications/Sourdaw.app/Contents/Resources',
            repoRoot: '/repo',
            platform: 'darwin',
        });

        expect(resolved).toBe('/Applications/Sourdaw.app/Contents/Resources/sourdaw-plugin-scan-helper');
    });

    it('reads the dev helper beside its crate when unpackaged without a non-empty override', () => {
        expect(
            resolveScanHelperPath({
                env: {},
                isPackaged: false,
                resourcesPath: '/unused',
                repoRoot: '/repo',
                platform: 'darwin',
            })
        ).toBe('/repo/crates/sourdaw-native/sourdaw-plugin-scan-helper');

        expect(
            resolveScanHelperPath({
                env: { [NATIVE_SCAN_HELPER_PATH_ENV]: '' },
                isPackaged: false,
                resourcesPath: '/unused',
                repoRoot: '/repo',
                platform: 'darwin',
            })
        ).toBe('/repo/crates/sourdaw-native/sourdaw-plugin-scan-helper');
    });

    it('appends .exe on win32', () => {
        expect(NATIVE_SCAN_HELPER_FILE('win32')).toBe('sourdaw-plugin-scan-helper.exe');
        expect(NATIVE_SCAN_HELPER_FILE('darwin')).toBe('sourdaw-plugin-scan-helper');

        const packaged = resolveScanHelperPath({
            env: {},
            isPackaged: true,
            resourcesPath: 'C:\\Program Files\\Sourdaw\\resources',
            repoRoot: 'C:\\repo',
            platform: 'win32',
        });
        expect(packaged.endsWith('sourdaw-plugin-scan-helper.exe')).toBe(true);

        const dev = resolveScanHelperPath({
            env: {},
            isPackaged: false,
            resourcesPath: 'unused',
            repoRoot: 'C:\\repo',
            platform: 'win32',
        });
        expect(dev.endsWith('sourdaw-plugin-scan-helper.exe')).toBe(true);
    });
});

describe('readGpuMemoryBudget', () => {
    const addonAnswering = (gpuMemoryBudget?: () => unknown): NativeAddon => ({
        SourdawNative: class {} as unknown as NativeAddon['SourdawNative'],
        gpuMemoryBudget,
    });

    it('reports the addon figure as known', () => {
        expect(readGpuMemoryBudget(addonAnswering(() => 12_713_115_648))).toEqual({
            state: 'known',
            bytes: 12_713_115_648,
        });
    });

    it.each([
        { label: 'null', answer: null },
        { label: 'undefined', answer: undefined },
        { label: 'zero', answer: 0 },
        { label: 'negative', answer: -1 },
        { label: 'fractional', answer: 1.5 },
        { label: 'beyond the safe integer range', answer: 2 ** 53 },
        { label: 'a string', answer: '12713115648' },
    ])('reports unknown when the addon answers $label', ({ answer }) => {
        expect(readGpuMemoryBudget(addonAnswering(() => answer))).toEqual({ state: 'unknown' });
    });

    it('reports unknown when the addon predates the export or did not load', () => {
        expect(readGpuMemoryBudget(addonAnswering())).toEqual({ state: 'unknown' });
        expect(readGpuMemoryBudget(undefined)).toEqual({ state: 'unknown' });
    });

    it('reports unknown when the read throws', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const throwing = addonAnswering(() => {
            throw new Error('no device');
        });

        expect(readGpuMemoryBudget(throwing)).toEqual({ state: 'unknown' });
        log.mockRestore();
    });
});

describe('formatNativeAddonLoadError', () => {
    it('omits the env override hint when packaged', () => {
        const message = formatNativeAddonLoadError({
            addonPath: '/Applications/Sourdaw.app/Contents/Resources/sourdaw-native.node',
            error: new Error('dlopen failed'),
            isPackaged: true,
        });

        expect(message).toBe(
            '[shell] the native addon at /Applications/Sourdaw.app/Contents/Resources/sourdaw-native.node did not load: Error: dlopen failed. Native commands are unavailable.'
        );
        expect(message).not.toContain(NATIVE_ADDON_PATH_ENV);
    });

    it('includes the env override hint when unpackaged', () => {
        const message = formatNativeAddonLoadError({
            addonPath: '/repo/crates/sourdaw-native/sourdaw-native.node',
            error: new Error('missing file'),
            isPackaged: false,
        });

        expect(message).toBe(
            `[shell] the native addon at /repo/crates/sourdaw-native/sourdaw-native.node did not load: Error: missing file. Set ${NATIVE_ADDON_PATH_ENV} to a built addon; native commands are unavailable until then.`
        );
    });
});
