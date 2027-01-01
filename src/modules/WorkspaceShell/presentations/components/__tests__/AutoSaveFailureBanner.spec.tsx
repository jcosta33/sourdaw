import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AutoSaveFailureState } from '../../hooks/useAutoSaveHealth';
import { AutoSaveFailureBanner } from '../AutoSaveFailureBanner';

const createFailureState = (overrides: Partial<AutoSaveFailureState> = {}): AutoSaveFailureState => ({
    status: 'failing',
    consecutiveFailures: 4,
    failingSinceMs: 1_000,
    reason: 'storage',
    errorMessage: 'IndexedDB write failed',
    ...overrides,
});

describe('AutoSaveFailureBanner', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders as an alert with no dismiss button', () => {
        const onExportProjectFile = vi.fn().mockResolvedValue('written');

        render(<AutoSaveFailureBanner health={createFailureState()} onExportProjectFile={onExportProjectFile} />);

        const banner = screen.getByTestId('autosave-failure-banner');
        expect(banner).toHaveAttribute('role', 'alert');
        expect(screen.getByRole('alert')).toBe(banner);
        expect(screen.getByText("Recent changes aren't being saved")).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /dismiss|close/i })).not.toBeInTheDocument();
    });

    it('explains storage quota failures and suggests freeing browser storage without auto-deleting', () => {
        const onExportProjectFile = vi.fn().mockResolvedValue('written');

        render(
            <AutoSaveFailureBanner
                health={createFailureState({ reason: 'quota', errorMessage: 'QuotaExceededError' })}
                onExportProjectFile={onExportProjectFile}
            />
        );

        expect(
            screen.getByText(
                "Browser storage is full, so background saving keeps failing. Export a project file to keep your work safe. Freeing space in browser storage (such as rendered or temporary audio) may also help — Sourdaw won't delete anything automatically."
            )
        ).toBeInTheDocument();
    });

    it('includes the underlying error message for non-quota storage failures', () => {
        const onExportProjectFile = vi.fn().mockResolvedValue('written');

        render(
            <AutoSaveFailureBanner
                health={createFailureState({ reason: 'storage', errorMessage: 'Transaction aborted' })}
                onExportProjectFile={onExportProjectFile}
            />
        );

        expect(
            screen.getByText(
                'Background saving keeps failing (Transaction aborted), so recent edits may not survive a restart. Export a project file to keep your work safe.'
            )
        ).toBeInTheDocument();
    });

    it('exports the project file and disables the button while export is in flight', async () => {
        let resolveExport: ((value: string) => void) | undefined;
        const onExportProjectFile = vi.fn(
            () =>
                new Promise<string>((resolve) => {
                    resolveExport = resolve;
                })
        );

        render(<AutoSaveFailureBanner health={createFailureState()} onExportProjectFile={onExportProjectFile} />);

        const exportButton = screen.getByRole('button', { name: 'Export Project File' });
        expect(exportButton).toBeEnabled();

        fireEvent.click(exportButton);
        expect(onExportProjectFile).toHaveBeenCalledOnce();
        expect(exportButton).toBeDisabled();

        fireEvent.click(exportButton);
        expect(onExportProjectFile).toHaveBeenCalledOnce();

        await act(async () => {
            resolveExport?.('written');
            await Promise.resolve();
        });

        expect(exportButton).toBeEnabled();
    });
});
