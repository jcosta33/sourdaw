import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveSampleBasePath } from '../resolveSampleBasePath';

const { desktopSamplesBaseUrl, isSourdawRuntime, warn } = vi.hoisted(() => ({
    desktopSamplesBaseUrl: vi.fn<() => Promise<string>>(),
    isSourdawRuntime: vi.fn<() => boolean>(),
    warn: vi.fn(),
}));

vi.mock('#/utils/desktopBridge', () => ({ desktopSamplesBaseUrl }));
vi.mock('#/utils/desktopRuntime', () => ({ isSourdawRuntime }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn } }));

describe('resolveSampleBasePath', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it.each(['http://127.0.0.1:5417/samples', 'app://sourdaw/samples'])(
        'uses the desktop sample origin %s',
        async (base) => {
            isSourdawRuntime.mockReturnValue(true);
            desktopSamplesBaseUrl.mockResolvedValue(base);

            await expect(resolveSampleBasePath('violin-1')).resolves.toBe(`${base}/levain/violin-1`);
        }
    );

    it('uses the public path on the web without requesting the desktop bridge', async () => {
        isSourdawRuntime.mockReturnValue(false);

        await expect(resolveSampleBasePath('violin-1')).resolves.toBe('/samples/levain/violin-1');
        expect(desktopSamplesBaseUrl).not.toHaveBeenCalled();
    });

    it('uses the public path when desktop resolution fails', async () => {
        isSourdawRuntime.mockReturnValue(true);
        desktopSamplesBaseUrl.mockRejectedValue(new Error('Bridge unavailable'));

        await expect(resolveSampleBasePath('violin-1')).resolves.toBe('/samples/levain/violin-1');
        expect(warn).toHaveBeenCalledOnce();
    });
});
