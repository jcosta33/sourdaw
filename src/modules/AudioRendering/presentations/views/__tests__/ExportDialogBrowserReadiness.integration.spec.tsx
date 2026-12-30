import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { ExportDialog } from '../ExportDialog';

const { renderOfflineMock, renderToClipMock } = vi.hoisted(() => ({
    renderOfflineMock: vi.fn(),
    renderToClipMock: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        renderOffline: renderOfflineMock,
    };
});

vi.mock('../../../useCases/renderToClip', () => ({
    renderToClip: renderToClipMock,
}));

const exportSettingsKey = 'sourdaw:export-settings';

describe('ExportDialog browser export readiness', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        localStorage.removeItem(exportSettingsKey);
        renderOfflineMock.mockReset();
        renderToClipMock.mockReset();
    });

    afterEach(() => {
        localStorage.removeItem(exportSettingsKey);
        vi.unstubAllGlobals();
    });

    it('announces the browser limitation, withholds readiness and disables file exports without a Save File picker', () => {
        vi.stubGlobal('showSaveFilePicker', undefined);
        render(<ExportDialog open onClose={() => {}} />);

        expect(screen.queryByText('Ready in browser')).not.toBeInTheDocument();
        expect(screen.queryByText('Ready to export in browser')).not.toBeInTheDocument();

        const start = screen.getByTestId('export-start');
        expect(start).toHaveTextContent('Export mixdown');
        expect(start).toBeDisabled();

        // The first status region in the dialog; the text assertions below pin which one it is.
        const notice = screen.getAllByRole('status')[0]!;
        expect(notice).toHaveTextContent(/Save File picker/);
        expect(notice).toHaveTextContent(/Open Sourdaw in Chrome with file saving enabled/);
        const noticeHeading = screen.getByText('Audio export unavailable in this browser');
        const noticeBody = screen.getByText(/Open Sourdaw in Chrome with file saving enabled/);
        expect(noticeHeading).toHaveClass('text-accent-amber');
        expect(noticeHeading).not.toHaveClass('text-amber-300');
        expect(noticeBody).toHaveClass('border-edge-sheet', 'bg-accent-amber/10', 'text-accent-amber');
        expect(noticeBody).not.toHaveClass('border-amber-900/30', 'bg-amber-950/20', 'text-amber-300');
        expect(notice).toHaveAttribute('aria-live', 'polite');
        expect(notice).toHaveAttribute('aria-atomic', 'true');
        expect(start).toHaveAttribute('aria-describedby', notice.id);
        expect(screen.getByRole('dialog', { name: 'Export audio' })).toHaveAccessibleDescription(/Save File picker/);

        expect(screen.getByRole('radio', { name: 'Whole project' })).toBeChecked();
        expect(screen.getByRole('button', { name: /^As mixed$/ })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /^Repeatable$/ }));
        fireEvent.click(screen.getByRole('button', { name: /^-14 LUFS$/ }));
        expect(screen.getByLabelText('Target loudness')).toHaveValue(-14);
        expect(screen.getByLabelText('True peak ceiling')).toHaveValue(-1);
        expect(start).toBeDisabled();

        fireEvent.click(screen.getByTestId('export-mode-stems'));
        expect(screen.getByTestId('export-start')).toHaveTextContent('Export stems');
        expect(screen.getByTestId('export-start')).toBeDisabled();

        fireEvent.click(screen.getByRole('radio', { name: /^Render to clip/ }));
        const renderToClip = screen.getByTestId('export-start');
        expect(renderToClip).toHaveTextContent('Render to clip');
        expect(renderToClip).toBeEnabled();
        expect(screen.queryByText(/Save File picker/)).not.toBeInTheDocument();
        expect(screen.getByRole('dialog', { name: 'Export audio' })).not.toHaveAccessibleDescription(
            /Save File picker/
        );
        expect(screen.getAllByRole('status')[0]).toBe(notice);

        fireEvent.click(screen.getByTestId('export-mode-mixdown'));
        expect(screen.getByTestId('export-start')).toBeDisabled();
        expect(screen.getAllByRole('status')[0]).toHaveTextContent(/Save File picker/);
        expect(screen.getAllByRole('status')[0]).toBe(notice);
        expect(screen.getByRole('dialog', { name: 'Export audio' })).toHaveAccessibleDescription(/Save File picker/);
    });

    it('keeps readiness and the export action when the browser exposes the Save File picker', () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn());
        render(<ExportDialog open onClose={() => {}} />);

        expect(screen.getByText('Ready in browser')).toBeVisible();
        expect(screen.getByText('Ready to export in browser')).toBeVisible();
        expect(screen.getByTestId('export-start')).toBeEnabled();
        expect(screen.queryByText(/Save File picker/)).not.toBeInTheDocument();
        expect(screen.getByRole('dialog', { name: 'Export audio' })).not.toHaveAccessibleDescription(
            /Save File picker/
        );
    });

    it('stops claiming browser readiness after a picker failure and keeps retry available', async () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn().mockRejectedValue(new Error('Save picker failed')));
        render(<ExportDialog open onClose={() => {}} />);

        fireEvent.click(screen.getByTestId('export-start'));

        await waitFor(() => expect(screen.getByText('Save picker failed')).toBeInTheDocument());
        expect(screen.getByText('Export failed.')).toBeInTheDocument();
        expect(screen.queryByText('Ready in browser')).not.toBeInTheDocument();
        expect(screen.queryByText('Ready to export in browser')).not.toBeInTheDocument();
        expect(screen.getByTestId('export-start')).toBeEnabled();
    });

    it('updates export status detail from In progress to Complete during render to clip', async () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn());
        let resolveRender: ((buffer: AudioBuffer) => void) | undefined;
        renderOfflineMock.mockImplementation(
            () =>
                new Promise<AudioBuffer>((resolve) => {
                    resolveRender = resolve;
                })
        );
        renderToClipMock.mockReturnValue({ ok: true });

        render(<ExportDialog open onClose={() => {}} />);

        fireEvent.click(screen.getByRole('radio', { name: /^Render to clip/ }));
        fireEvent.click(screen.getByTestId('export-start'));

        await waitFor(() => expect(screen.getByText('In progress')).toBeVisible());
        expect(screen.queryByText('Ready in browser')).not.toBeInTheDocument();

        resolveRender!({} as AudioBuffer);

        await waitFor(() => expect(screen.getByText('Complete')).toBeVisible());
        expect(screen.queryByText('Ready in browser')).not.toBeInTheDocument();
    });

    it('takes the corner close key away while exporting and once the export is at 100 percent', async () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn());
        let resolveRender: ((buffer: unknown) => void) | undefined;
        renderOfflineMock.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveRender = resolve;
                })
        );
        renderToClipMock.mockReturnValue({ ok: true });

        render(<ExportDialog open onClose={() => {}} />);

        // Before an export the corner key is the only one named Close.
        expect(screen.getByRole('button', { name: 'Close' })).not.toHaveTextContent('Close');

        fireEvent.click(screen.getByRole('radio', { name: /^Render to clip/ }));
        fireEvent.click(screen.getByTestId('export-start'));

        await waitFor(() => expect(screen.getByText('In progress')).toBeVisible());
        expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();

        resolveRender?.({});

        await waitFor(() => expect(screen.getByText('Complete')).toBeVisible());
        // At 100 percent the foot's own key is named Close, and it is the only one.
        expect(screen.getByRole('button', { name: 'Close' })).toHaveTextContent('Close');
    });

    it('shows Cancelled status detail during the post-cancel window instead of In progress', async () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn());
        let resolveRender: ((buffer: AudioBuffer) => void) | undefined;
        renderOfflineMock.mockImplementation(
            () =>
                new Promise<AudioBuffer>((resolve) => {
                    resolveRender = resolve;
                })
        );

        render(<ExportDialog open onClose={() => {}} />);

        fireEvent.click(screen.getByRole('radio', { name: /^Render to clip/ }));
        fireEvent.click(screen.getByTestId('export-start'));

        await waitFor(() => expect(screen.getByText('In progress')).toBeVisible());

        fireEvent.click(screen.getByRole('button', { name: 'Cancel export' }));
        resolveRender!({} as AudioBuffer);

        await waitFor(() => expect(screen.getByText('Cancelled')).toBeVisible());
        expect(screen.getByText('Export cancelled.')).toBeVisible();
        expect(screen.queryByText('In progress')).not.toBeInTheDocument();
        expect(screen.queryByText('Ready in browser')).not.toBeInTheDocument();
    });
});
