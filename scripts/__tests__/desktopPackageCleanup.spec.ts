import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { withInstalledPackage, withPackageScratch } from '../smokeDesktopPackage';

vi.mock('node:child_process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:child_process')>()),
    execFileSync: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return { ...original, rm: vi.fn(original.rm) };
});

const roots: string[] = [];
afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(execFileSync).mockReset();
    for (const root of roots.splice(0)) {
        await rm(root, { recursive: true, force: true });
    }
});

async function scratch() {
    const root = await mkdtemp(join(tmpdir(), 'sourdaw-package-cleanup-'));
    roots.push(root);
    return root;
}

function commands(detachError?: Error) {
    vi.mocked(execFileSync).mockImplementation((command, args) => {
        if (command === '/usr/bin/plutil') {
            return '13.0';
        }
        if (command === 'hdiutil' && args?.[0] === 'detach' && detachError !== undefined) {
            throw detachError;
        }
        return '';
    });
}

describe('package smoke teardown', () => {
    it('preserves the verifier error when synchronous detach fails', async () => {
        const root = await scratch();
        const primary = new Error('verifier failed');
        const detach = new Error('detach failed');
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        commands(detach);
        await expect(withInstalledPackage('dmg', 'fixture.dmg', root, () => Promise.reject(primary))).rejects.toBe(
            primary
        );
        expect(logged).toHaveBeenCalledWith(expect.any(String), detach);
    });

    it('preserves the verifier error when detach and scratch cleanup both fail', async () => {
        const root = await scratch();
        const primary = new Error('verifier failed');
        const detach = new Error('detach failed');
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        commands(detach);
        await expect(
            withPackageScratch('dmg', root, () =>
                withInstalledPackage('dmg', 'fixture.dmg', root, async () => {
                    await writeFile(join(root, 'installed', 'held-package'), 'retain');
                    throw primary;
                })
            )
        ).rejects.toBe(primary);
        expect(logged).toHaveBeenCalledWith(expect.any(String), detach);
        expect(logged).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ cause: expect.any(Error) }));
        expect(existsSync(join(root, 'installed', 'held-package'))).toBe(true);
    });

    it('propagates detach-only failure', async () => {
        commands(new Error('detach failed'));
        await expect(
            withInstalledPackage('dmg', 'fixture.dmg', await scratch(), async () => undefined)
        ).rejects.toThrow('detach failed');
    });

    it('detaches once after successful verification', async () => {
        commands();
        const root = await scratch();
        const verify = vi.fn(async () => undefined);
        await withInstalledPackage('dmg', 'fixture.dmg', root, verify);
        expect(verify).toHaveBeenCalledOnce();
        expect(execFileSync).toHaveBeenCalledWith(
            'hdiutil',
            ['detach', join(root, 'installed')],
            expect.objectContaining({ cwd: root })
        );
        expect(
            vi
                .mocked(execFileSync)
                .mock.calls.filter(([command, args]) => command === 'hdiutil' && args?.[0] === 'detach')
        ).toHaveLength(1);
    });

    it('preserves scratch contents when the DMG mountpoint is not empty', async () => {
        const root = await scratch();
        const installed = join(root, 'installed');
        await mkdir(installed);
        await writeFile(join(installed, 'held-package'), 'retain');
        await expect(withPackageScratch('dmg', root, async () => undefined)).rejects.toThrow(
            'preserving package scratch'
        );
        expect(existsSync(join(installed, 'held-package'))).toBe(true);
    });

    it('preserves primary failure and reports unsafe scratch cleanup', async () => {
        const root = await scratch();
        await mkdir(join(root, 'installed'));
        await writeFile(join(root, 'installed', 'held-package'), 'retain');
        const primary = new Error('verification failed');
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await expect(withPackageScratch('dmg', root, () => Promise.reject(primary))).rejects.toBe(primary);
        expect(logged).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ cause: expect.any(Error) }));
        expect(existsSync(root)).toBe(true);
    });

    it.each(['dmg', 'zip', 'nsis', 'appimage'] as const)('removes %s scratch after safe cleanup', async (format) => {
        const root = await scratch();
        await mkdir(join(root, 'installed'));
        if (format !== 'dmg') {
            await writeFile(join(root, 'installed', 'app'), 'payload');
        }
        await withPackageScratch(format, root, async () => undefined);
        expect(existsSync(root)).toBe(false);
    });

    it.each(['zip', 'nsis', 'appimage'] as const)('preserves %s cleanup error precedence', async (format) => {
        const root = await scratch();
        const primary = new Error('verification failed');
        const cleanup = new Error('scratch removal failed');
        vi.mocked(rm).mockRejectedValueOnce(cleanup);
        await expect(withPackageScratch(format, root, () => Promise.reject(primary))).rejects.toBe(cleanup);
        expect(rm).toHaveBeenCalledWith(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
    });

    it('removes DMG scratch when no mountpoint was created', async () => {
        const root = await scratch();
        await withPackageScratch('dmg', root, async () => undefined);
        expect(existsSync(root)).toBe(false);
    });
});
