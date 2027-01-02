import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDiagnosticReportDialog } from '../useDiagnosticReportDialog';

const mocks = vi.hoisted(() => ({
    buildDiagnosticReport: vi.fn<() => Promise<string>>(),
    saveDiagnosticReport: vi.fn<
        (content: string, defaultFileName?: string) => Promise<SourdawDiagnosticReportSaveResult>
    >(),
}));

vi.mock('../../../useCases/diagnosticReport/buildDiagnosticReport', () => ({
    buildDiagnosticReport: mocks.buildDiagnosticReport,
}));

vi.mock('../../../useCases/diagnosticReport/saveDiagnosticReport', () => ({
    saveDiagnosticReport: mocks.saveDiagnosticReport,
}));

type Deferred<T> = {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
    readonly reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
    let resolveDeferred!: (value: T) => void;
    let rejectDeferred!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
        resolveDeferred = resolve;
        rejectDeferred = reject;
    });
    return { promise, resolve: resolveDeferred, reject: rejectDeferred };
}

describe('useDiagnosticReportDialog', () => {
    let originalClipboardDescriptor: PropertyDescriptor | undefined;

    beforeEach(() => {
        vi.clearAllMocks();
        originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        mocks.buildDiagnosticReport.mockResolvedValue('Report body v1');
        mocks.saveDiagnosticReport.mockResolvedValue({ status: 'saved', fileName: 'report.txt' });
    });

    afterEach(() => {
        if (originalClipboardDescriptor !== undefined) {
            Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
        } else {
            Reflect.deleteProperty(navigator, 'clipboard');
        }
        vi.restoreAllMocks();
    });

    it('loads the report when open becomes true and does nothing while closed', async () => {
        const { result, rerender } = renderHook(({ open }) => useDiagnosticReportDialog(open), {
            initialProps: { open: false },
        });

        expect(result.current.loading).toBe(false);
        expect(mocks.buildDiagnosticReport).not.toHaveBeenCalled();

        rerender({ open: true });
        expect(result.current.loading).toBe(true);

        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.reportText).toBe('Report body v1');
        expect(result.current.loadError).toBeNull();
    });

    it('sets loadError when buildDiagnosticReport rejects and resets on close and reopen', async () => {
        mocks.buildDiagnosticReport.mockRejectedValueOnce(new Error('boom'));
        const { result, rerender } = renderHook(({ open }) => useDiagnosticReportDialog(open), {
            initialProps: { open: true },
        });

        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.reportText).toBeNull();
        expect(result.current.loadError).toBe('Could not collect diagnostic information.');

        rerender({ open: false });
        expect(result.current.loadError).toBeNull();
        expect(result.current.reportText).toBeNull();

        mocks.buildDiagnosticReport.mockResolvedValueOnce('Report body v2');
        rerender({ open: true });

        await waitFor(() => expect(result.current.reportText).toBe('Report body v2'));
        expect(result.current.loadError).toBeNull();
    });

    it('handles save success, cancellation, error, and guards against double-submit', async () => {
        const firstSave = createDeferred<SourdawDiagnosticReportSaveResult>();
        mocks.saveDiagnosticReport.mockReturnValueOnce(firstSave.promise);

        const { result } = renderHook(() => useDiagnosticReportDialog(true));
        await waitFor(() => expect(result.current.reportText).toBe('Report body v1'));

        act(() => {
            result.current.onSave();
            result.current.onSave();
        });

        expect(mocks.saveDiagnosticReport).toHaveBeenCalledTimes(1);
        expect(result.current.saving).toBe(true);

        await act(async () => {
            firstSave.resolve({ status: 'saved', fileName: 'my-report.txt' });
            await firstSave.promise;
        });

        expect(result.current.saving).toBe(false);
        expect(result.current.statusMessage).toBe('Saved as my-report.txt.');
        expect(result.current.statusKind).toBe('info');

        mocks.saveDiagnosticReport.mockResolvedValueOnce({ status: 'cancelled' });
        await act(async () => {
            result.current.onSave();
        });
        await waitFor(() => expect(result.current.saving).toBe(false));
        expect(result.current.statusMessage).toBeNull();

        mocks.saveDiagnosticReport.mockRejectedValueOnce(new Error('disk full'));
        await act(async () => {
            result.current.onSave();
        });
        await waitFor(() => expect(result.current.statusKind).toBe('error'));
        expect(result.current.statusMessage).toBe('Could not save the diagnostic report.');
    });

    it('handles clipboard unavailable, synchronous throw, rejection, and fulfillment', async () => {
        const { result } = renderHook(() => useDiagnosticReportDialog(true));
        await waitFor(() => expect(result.current.reportText).toBe('Report body v1'));

        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        act(() => {
            result.current.onCopy();
        });
        expect(result.current.statusKind).toBe('error');
        expect(result.current.statusMessage).toBe('Clipboard access is unavailable in this environment.');

        const syncThrowClipboard = {
            writeText: vi.fn(() => {
                throw new Error('blocked');
            }),
        };
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: syncThrowClipboard });
        act(() => {
            result.current.onCopy();
        });
        expect(syncThrowClipboard.writeText).toHaveBeenCalledWith('Report body v1');
        expect(result.current.statusKind).toBe('error');
        expect(result.current.statusMessage).toBe('Could not copy the diagnostic report to the clipboard.');

        const rejectingClipboard = { writeText: vi.fn(() => Promise.reject(new Error('denied'))) };
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: rejectingClipboard });
        act(() => {
            result.current.onCopy();
        });
        await waitFor(() =>
            expect(result.current.statusMessage).toBe('Could not copy the diagnostic report to the clipboard.')
        );
        expect(result.current.statusKind).toBe('error');

        const resolvingClipboard = { writeText: vi.fn(() => Promise.resolve()) };
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: resolvingClipboard });
        act(() => {
            result.current.onCopy();
        });
        await waitFor(() => expect(result.current.statusMessage).toBe('Diagnostic report copied to clipboard.'));
        expect(result.current.statusKind).toBe('info');
    });
});
