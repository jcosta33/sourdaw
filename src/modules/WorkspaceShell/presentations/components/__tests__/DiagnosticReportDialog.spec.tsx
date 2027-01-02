import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DiagnosticReportDialog, type DiagnosticReportDialogProps } from '../DiagnosticReportDialog';

function createProps(overrides: Partial<DiagnosticReportDialogProps> = {}): DiagnosticReportDialogProps {
    return {
        open: true,
        onClose: vi.fn(),
        loading: false,
        reportText: 'Sourdaw Diagnostic Report\nApp version: 0.1.0',
        loadError: null,
        saving: false,
        statusMessage: null,
        statusKind: null,
        onSave: vi.fn(),
        onCopy: vi.fn(),
        ...overrides,
    };
}

describe('DiagnosticReportDialog', () => {
    afterEach(() => {
        cleanup();
    });

    it('renders privacy explanation, read-only monospace preview, and triggers save, copy, and close', () => {
        const props = createProps();
        render(<DiagnosticReportDialog {...props} />);

        const dialog = screen.getByRole('dialog', { name: 'Diagnostic Report' });
        expect(dialog).toHaveClass('z-[10000]');
        expect(dialog).toHaveTextContent('Nothing is sent automatically.');
        expect(dialog).toHaveTextContent('.dmp');

        const preview = screen.getByRole('textbox', { name: 'Diagnostic report preview' });
        expect(preview).toHaveAttribute('readonly');
        expect(preview).toHaveValue('Sourdaw Diagnostic Report\nApp version: 0.1.0');

        fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
        expect(props.onCopy).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Save Report…' }));
        expect(props.onSave).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(props.onClose).toHaveBeenCalledTimes(1);
    });

    it('disables Save and Copy while loading and displays status or error messages', () => {
        const loadingProps = createProps({ loading: true, reportText: null });
        render(<DiagnosticReportDialog {...loadingProps} />);

        expect(screen.getByRole('status')).toHaveTextContent('Collecting diagnostic information…');
        expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Save Report…' })).toBeDisabled();

        cleanup();

        render(
            <DiagnosticReportDialog
                {...createProps({
                    reportText: null,
                    loadError: 'Could not collect diagnostic information.',
                    statusMessage: 'Could not save the diagnostic report.',
                    statusKind: 'error',
                })}
            />
        );

        const alerts = screen.getAllByRole('alert');
        expect(alerts.map((el) => el.textContent)).toEqual([
            'Could not collect diagnostic information.',
            'Could not save the diagnostic report.',
        ]);

        cleanup();

        render(<DiagnosticReportDialog {...createProps({ saving: true })} />);
        const savingButton = screen.getByRole('button', { name: 'Saving…' });
        expect(savingButton).toBeDisabled();
    });
});
