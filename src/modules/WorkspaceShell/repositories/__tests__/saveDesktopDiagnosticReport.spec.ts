import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { saveDesktopDiagnosticReport } from '../saveDesktopDiagnosticReport';

const mocks = vi.hoisted(() => ({
    isDesktopRuntime: vi.fn<() => boolean>(),
    save: vi.fn<(content: string, defaultFileName?: string) => Promise<SourdawDiagnosticReportSaveResult>>(),
}));

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    isDesktopRuntime: mocks.isDesktopRuntime,
    desktopDiagnosticReport: () => ({
        collect: vi.fn(),
        save: mocks.save,
    }),
}));

describe('saveDesktopDiagnosticReport', () => {
    let originalCreateObjectURL: PropertyDescriptor | undefined;
    let originalRevokeObjectURL: PropertyDescriptor | undefined;

    beforeEach(() => {
        vi.clearAllMocks();
        originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
        originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    });

    afterEach(() => {
        vi.useRealTimers();
        if (originalCreateObjectURL !== undefined) {
            Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
        } else {
            Reflect.deleteProperty(URL, 'createObjectURL');
        }
        if (originalRevokeObjectURL !== undefined) {
            Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
        } else {
            Reflect.deleteProperty(URL, 'revokeObjectURL');
        }
        vi.restoreAllMocks();
    });

    it('delegates to desktopDiagnosticReport().save on desktop runtime', async () => {
        mocks.isDesktopRuntime.mockReturnValue(true);
        mocks.save.mockResolvedValue({ status: 'saved', fileName: 'diag.txt' });

        await expect(saveDesktopDiagnosticReport('Report body', 'diag.txt')).resolves.toEqual({
            status: 'saved',
            fileName: 'diag.txt',
        });
        expect(mocks.save).toHaveBeenCalledWith('Report body', 'diag.txt');
    });

    it('triggers a UTF-8 Blob download and revokes the object URL in web mode', async () => {
        vi.useFakeTimers();
        mocks.isDesktopRuntime.mockReturnValue(false);
        const createObjectURL = vi.fn<(obj: Blob | MediaSource) => string>(() => 'blob:sourdaw-report');
        const revokeObjectURL = vi.fn();
        Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
        Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
        const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

        const result = await saveDesktopDiagnosticReport('Web report body', 'web-report.txt');

        expect(result).toEqual({ status: 'saved', fileName: 'web-report.txt' });
        expect(createObjectURL).toHaveBeenCalledTimes(1);
        const blob = createObjectURL.mock.calls[0]?.[0];
        expect(blob).toBeInstanceOf(Blob);
        expect(clickSpy).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(1000);
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:sourdaw-report');
    });
});
