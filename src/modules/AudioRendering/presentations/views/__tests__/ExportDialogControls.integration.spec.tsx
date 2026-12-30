import { useState } from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { ExportDialog } from '../ExportDialog';

const exportSettingsKey = 'sourdaw:export-settings';

describe('ExportDialog controls', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        localStorage.removeItem(exportSettingsKey);
    });

    afterEach(() => {
        localStorage.removeItem(exportSettingsKey);
        vi.unstubAllGlobals();
    });

    it('renders mixdown, stems, and render-to-clip modes with one selected at a time', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const mixdown = screen.getByTestId('export-mode-mixdown');
        const stems = screen.getByTestId('export-mode-stems');
        const renderToClip = screen.getByRole('radio', { name: /^Render to clip/ });
        const group = screen.getByRole('radiogroup', { name: 'Export type' });

        expect(within(group).getAllByRole('radio')).toEqual([mixdown, stems, renderToClip]);
        expect(mixdown).toBeVisible();
        expect(stems).toBeVisible();
        expect(renderToClip).toBeVisible();
        expect(mixdown).toBeChecked();
        expect(stems).not.toBeChecked();
        expect(renderToClip).not.toBeChecked();

        fireEvent.click(stems);

        expect(stems).toBeChecked();
        expect(mixdown).not.toBeChecked();
        expect(renderToClip).not.toBeChecked();

        fireEvent.click(renderToClip);

        expect(renderToClip).toBeChecked();
        expect(mixdown).not.toBeChecked();
        expect(stems).not.toBeChecked();
        expect(screen.getByTestId('export-start')).toHaveTextContent('Render to clip');
    });

    it('chooses the next export type with the Right and Down arrow keys', async () => {
        render(<ExportDialog open onClose={() => {}} />);

        const mixdown = screen.getByTestId('export-mode-mixdown');
        mixdown.focus();
        fireEvent.keyDown(mixdown, { key: 'ArrowRight' });

        await waitFor(() => expect(screen.getByTestId('export-mode-stems')).toBeChecked());
        expect(screen.getByTestId('export-mode-stems')).toHaveFocus();

        fireEvent.keyUp(screen.getByTestId('export-mode-stems'), { key: 'ArrowRight' });
        fireEvent.keyDown(screen.getByTestId('export-mode-stems'), { key: 'ArrowDown' });

        await waitFor(() => expect(screen.getByRole('radio', { name: /^Render to clip/ })).toBeChecked());
        expect(screen.getByRole('radio', { name: /^Render to clip/ })).toHaveFocus();
    });

    // An idle segment's label colour is dim already, so anything that fades part of it takes it under 4.5:1.
    it('draws each mode name whole, with no part of it faded', () => {
        render(<ExportDialog open onClose={() => {}} />);

        for (const name of ['Whole loaf', 'Slices', 'Inline']) {
            const faded = Array.from(screen.getByText(name).classList).filter((className) =>
                /(?:^|:)(?:opacity-|text-\w+-?\w*\/)/u.test(className)
            );
            expect(faded).toEqual([]);
        }
    });

    it('shows the whole-project render range selected by default', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const range = screen.getByRole('radiogroup', { name: 'Render range' });
        expect(range).toBeVisible();
        expect(within(range).getByRole('radio', { name: 'Whole project' })).toBeChecked();
    });

    it('shows loop and marquee ranges disabled when their real stores have no range', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const range = screen.getByRole('radiogroup', { name: 'Render range' });
        const loopRegion = within(range).getByRole('radio', { name: 'Loop region (set a loop first)' });
        const marquee = within(range).getByRole('radio', { name: 'Marquee selection (none)' });

        expect(loopRegion).toBeVisible();
        expect(loopRegion).toBeDisabled();
        expect(marquee).toBeVisible();
        expect(marquee).toBeDisabled();
    });

    it('goes back to the whole project once the chosen loop is gone', () => {
        transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 8 });
        render(<ExportDialog open onClose={() => {}} />);
        const range = screen.getByRole('radiogroup', { name: 'Render range' });
        fireEvent.click(within(range).getByRole('radio', { name: /^Loop region/ }));

        act(() => {
            transportStore.set(defaultTransportState);
        });

        expect(within(range).getByRole('radio', { name: 'Whole project' })).toBeChecked();
    });

    it('draws a disabled render range quiet at full strength and out of the pointer’s reach', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const range = screen.getByRole('radiogroup', { name: 'Render range' });
        const disabled = within(range).getByRole('radio', { name: 'Loop region (set a loop first)' });
        const chosen = within(range).getByRole('radio', { name: 'Whole project' });

        expect(disabled).toBeDisabled();
        expect(disabled).toHaveClass('daw-key-quiet', 'disabled:opacity-100', 'disabled:pointer-events-none');
        expect(chosen).toHaveClass('text-choice', 'daw-forced-on');
        expect(disabled).not.toHaveClass('daw-forced-on');
    });

    it('shows each render range’s length or position, and why one cannot be chosen', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const range = screen.getByRole('radiogroup', { name: 'Render range' });

        expect(within(range).getByRole('radio', { name: 'Whole project' })).toHaveAccessibleDescription(
            /^\d+:\d{2}\.\d$/u
        );
        expect(within(range).getByText('set a loop first')).toBeVisible();
        expect(within(range).getByText('none')).toBeVisible();
    });

    it('shows WAV as the selected default and enables the default Export mixdown button when the browser has a Save File picker', () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn());
        render(<ExportDialog open onClose={() => {}} />);

        const wav = screen.getByTestId('export-format-wav');
        const start = screen.getByTestId('export-start');

        expect(wav).toBeChecked();
        expect(start).toHaveTextContent('Export mixdown');
        expect(start).toBeEnabled();
    });

    it('shows WAV, MP3, and FLAC format controls with their labels', () => {
        render(<ExportDialog open onClose={() => {}} />);

        expect(screen.getByTestId('export-format-wav')).toBeVisible();
        expect(screen.getByTestId('export-format-mp3')).toBeVisible();
        expect(screen.getByTestId('export-format-flac')).toBeVisible();
        expect(screen.getByTestId('export-format-wav')).toHaveAccessibleName('WAV Crisp, lossless');
        expect(screen.getByTestId('export-format-flac')).toHaveAccessibleName('FLAC Gluten-free lossless');
        expect(screen.getByText('WAV', { selector: 'label > span' })).toBeVisible();
        expect(screen.getByText('FLAC', { selector: 'label > span' })).toBeVisible();
    });

    it('toggles the FLAC format checkbox on and off', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const flac = screen.getByTestId('export-format-flac');
        expect(flac).not.toBeChecked();

        fireEvent.click(flac);
        expect(flac).toBeChecked();

        fireEvent.click(flac);
        expect(flac).not.toBeChecked();
    });

    it('keeps the last chosen format ticked', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const wav = screen.getByTestId('export-format-wav');
        fireEvent.click(wav);

        expect(wav).toBeChecked();
    });

    it('allows WAV and MP3 formats to be selected simultaneously', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const wav = screen.getByTestId('export-format-wav');
        const mp3 = screen.getByTestId('export-format-mp3');
        expect(wav).toBeChecked();
        expect(mp3).not.toBeChecked();

        fireEvent.click(mp3);

        expect(wav).toBeChecked();
        expect(mp3).toBeChecked();
    });

    it('shows the detected tail locked, says when the minimum overrides it, and unlocks the manual value', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const tail = screen.getByLabelText('Tail seconds');
        const autoDetect = screen.getByLabelText('Auto-detect');

        expect(tail).toBeVisible();
        expect(tail).toBeDisabled();
        expect(tail).toHaveValue(2);
        expect(tail).toHaveAccessibleDescription(
            'Extra seconds so reverb/delay can ring out. 2.00s minimum (0.00s detected)'
        );
        const rangeRow = screen.getByRole('radiogroup', { name: 'Render range' }).parentElement;
        expect(rangeRow?.nextElementSibling).toContainElement(screen.getByText('2.00s minimum (0.00s detected)'));
        expect(autoDetect).toBeVisible();
        expect(autoDetect).toBeChecked();

        fireEvent.click(autoDetect);

        expect(tail).toBeEnabled();
        expect(tail).toHaveValue(2);
        expect(screen.queryByText(/s minimum/u)).not.toBeInTheDocument();
        expect(tail).toHaveAccessibleDescription('Extra seconds so reverb/delay can ring out.');

        fireEvent.change(tail, { target: { value: '5' } });
        expect(tail).toHaveValue(5);
    });

    it('keeps the last tail while the field is emptied to type another, and takes a typed zero', () => {
        render(<ExportDialog open onClose={() => {}} />);
        const tail = screen.getByLabelText('Tail seconds');
        const picture = screen.getByRole('img', { name: /^Song picture/ });
        fireEvent.click(screen.getByLabelText('Auto-detect'));
        fireEvent.change(tail, { target: { value: '5' } });

        fireEvent.change(tail, { target: { value: '' } });

        expect(tail).toHaveValue(null);
        expect(picture).toHaveAccessibleName(/with a 5\.00s tail\./);

        fireEvent.blur(tail);

        expect(tail).toHaveValue(5);

        fireEvent.change(tail, { target: { value: '0' } });

        expect(tail).toHaveValue(0);
        expect(picture).toHaveAccessibleName(/with a 0\.00s tail\./);
    });

    it('closes the rendered dialog when Cancel is clicked', async () => {
        const ControlledDialog = () => {
            const [open, setOpen] = useState(true);
            return <ExportDialog open={open} onClose={() => setOpen(false)} />;
        };
        render(<ControlledDialog />);

        expect(screen.getByRole('dialog', { name: 'Export audio' })).toBeVisible();
        fireEvent.click(screen.getByTestId('export-cancel'));

        await waitFor(() => {
            expect(screen.queryByRole('dialog', { name: 'Export audio' })).not.toBeInTheDocument();
        });
    });

    it('draws the title light beside its caption, with the footer on the same side padding', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const title = screen.getByRole('heading', { name: 'Export audio' });
        const description = screen.getByText('The Sourdaw bakery — fresh mixes, ready to share.');
        const footer = screen.getByTestId('export-cancel').parentElement;

        expect(title).toHaveClass('text-xl', 'font-light');
        expect(title).not.toHaveClass('tracking-tight');
        expect(description).toHaveClass('text-caption', 'text-text-tertiary');
        expect(title.parentElement).toContainElement(description);
        expect(footer).toHaveClass('px-6');
    });

    it('closes the rendered dialog from the corner key, which keeps the name Close', async () => {
        const ControlledDialog = () => {
            const [open, setOpen] = useState(true);
            return <ExportDialog open={open} onClose={() => setOpen(false)} />;
        };
        render(<ControlledDialog />);

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));

        await waitFor(() => {
            expect(screen.queryByRole('dialog', { name: 'Export audio' })).not.toBeInTheDocument();
        });
    });
});
