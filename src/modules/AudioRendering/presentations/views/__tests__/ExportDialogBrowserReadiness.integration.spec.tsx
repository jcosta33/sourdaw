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

        const start = screen.getByTestId('export-start');
        expect(start).toHaveTextContent('Export mixdown');
        expect(start).toBeDisabled();

        const summary = screen.getByRole('group', { name: 'Export summary' });
        expect(summary).toHaveTextContent('Cannot save');
        expect(summary).not.toHaveTextContent('Asked next');

        const notice = screen
            .getAllByRole('status')
            .find((region) => region.textContent.includes('Audio export unavailable'))!;
        expect(notice).toHaveTextContent(/Save File picker/);
        expect(notice).toHaveTextContent(/Open Sourdaw in Chrome with file saving enabled/);
        const noticeHeading = screen.getByText('Audio export unavailable in this browser');
        const noticeBody = screen.getByText(/Open Sourdaw in Chrome with file saving enabled/);
        expect(noticeHeading).toHaveClass('text-foreground');
        expect(noticeHeading).not.toHaveClass('text-amber-300');
        expect(noticeBody).not.toHaveClass('border-amber-900/30', 'bg-amber-950/20', 'text-amber-300');
        expect(notice.querySelector('svg')).toHaveClass('text-accent-amber');
        expect(notice).toHaveAttribute('aria-live', 'polite');
        expect(notice).toHaveAttribute('aria-atomic', 'true');
        expect(start).toHaveAttribute('aria-describedby', notice.id);
        expect(screen.getByRole('dialog', { name: 'Export audio' })).toHaveAccessibleDescription(/Save File picker/);

        expect(screen.getByRole('radio', { name: 'Whole project' })).toBeChecked();
        expect(screen.getByRole('radio', { name: /^As mixed$/ })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('radio', { name: /^Repeatable$/ }));
        fireEvent.click(screen.getByRole('radio', { name: /^−14 LUFS$/ }));
        expect(screen.getByLabelText('Target loudness')).toHaveValue('−14.0');
        expect(screen.getByLabelText('True peak ceiling')).toHaveValue('−1.0');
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
        expect(document.getElementById(notice.id)).toBe(notice);

        fireEvent.click(screen.getByTestId('export-mode-mixdown'));
        expect(screen.getByTestId('export-start')).toBeDisabled();
        expect(notice).toHaveTextContent(/Save File picker/);
        expect(document.getElementById(notice.id)).toBe(notice);
        expect(screen.getByRole('dialog', { name: 'Export audio' })).toHaveAccessibleDescription(/Save File picker/);
    });

    it('says what will be written and keeps the export action when the browser exposes the Save File picker', () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn());
        render(<ExportDialog open onClose={() => {}} />);

        const summary = screen.getByRole('group', { name: 'Export summary' });
        expect(summary).toHaveTextContent('Length with tail');
        expect(summary).toHaveTextContent('One WAV file');
        expect(summary).toHaveTextContent('Name and place');
        expect(screen.getByTestId('export-start')).toBeEnabled();
        expect(screen.queryByText(/Save File picker/)).not.toBeInTheDocument();
        expect(screen.getByRole('dialog', { name: 'Export audio' })).not.toHaveAccessibleDescription(
            /Save File picker/
        );
    });

    it('reports a picker failure and keeps retry available', async () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn().mockRejectedValue(new Error('Save picker failed')));
        render(<ExportDialog open onClose={() => {}} />);

        fireEvent.click(screen.getByTestId('export-start'));

        await waitFor(() => expect(screen.getByText('Save picker failed')).toBeInTheDocument());
        expect(screen.getByText('Export failed.')).toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('Save picker failed');
        expect(screen.getByTestId('export-start')).toBeEnabled();
    });

    it('moves the foot from the summary to progress and then to finished during render to clip', async () => {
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

        await waitFor(() => expect(screen.getByText('of the export')).toBeVisible());
        expect(screen.queryByRole('group', { name: 'Export summary' })).not.toBeInTheDocument();

        resolveRender!({} as AudioBuffer);

        await waitFor(() => expect(screen.getByText('Finished')).toBeVisible());
        expect(screen.queryByRole('group', { name: 'Export summary' })).not.toBeInTheDocument();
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

        await waitFor(() => expect(screen.getByText('of the export')).toBeVisible());
        expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();

        resolveRender?.({});

        await waitFor(() => expect(screen.getByText('Finished')).toBeVisible());
        // At 100 percent the foot's own key is named Close, and it is the only one.
        expect(screen.getByRole('button', { name: 'Close' })).toHaveTextContent('Close');
    });

    it('says the export was cancelled during the post-cancel window', async () => {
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

        await waitFor(() => expect(screen.getByText('of the export')).toBeVisible());

        fireEvent.click(screen.getByRole('button', { name: 'Cancel export' }));
        resolveRender!({} as AudioBuffer);

        await waitFor(() => expect(screen.getByText('Export cancelled.')).toBeVisible());
        expect(screen.queryByRole('group', { name: 'Export summary' })).not.toBeInTheDocument();
    });
});
