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
    it('draws each mode name whole, as one piece of text with nothing beside it', () => {
        render(<ExportDialog open onClose={() => {}} />);

        for (const name of ['Mixdown', 'Stems', 'Render to clip']) {
            const key = screen.getByRole('radio', { name });
            expect(key.textContent).toBe(name);
            expect(key.children).toHaveLength(0);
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

    it('keeps why a render range cannot be chosen readable on its disabled key', () => {
        render(<ExportDialog open onClose={() => {}} />);
        const range = screen.getByRole('radiogroup', { name: 'Render range' });
        const key = within(range).getByRole('radio', { name: 'Loop region (set a loop first)' });

        expect(within(key).getByText('set a loop first')).toHaveClass('text-text-secondary!', 'text-caption');
        expect(key).not.toHaveClass('text-text-secondary!');
        const usable = within(range).getByRole('radio', { name: 'Whole project' });
        expect(usable.querySelector('span')).not.toHaveClass('text-text-secondary!');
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
        expect(screen.getByTestId('export-format-wav')).toHaveAccessibleName('WAV');
        expect(screen.getByTestId('export-format-flac')).toHaveAccessibleName('FLAC');
        expect(screen.getByText('WAV', { selector: 'label > span' })).toBeVisible();
        expect(screen.getByText('FLAC', { selector: 'label > span' })).toBeVisible();
    });

    it('names the format group and lists the five formats by name alone', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const group = screen.getByRole('group', { name: 'Format' });
        const names = within(group)
            .getAllByRole('checkbox')
            .map((box) => box.closest('label')?.textContent);
        expect(names).toEqual(['WAV', 'MP3', 'FLAC', 'Ogg Vorbis', 'Opus']);
        expect(screen.queryByRole('heading', { name: 'Ingredients' })).not.toBeInTheDocument();
    });

    it.each([
        { format: 'ogg', label: 'Ogg Vorbis', fact: 'Variable quality 4' },
        { format: 'opus', label: 'Opus', fact: '128 kbps VBR, 48 kHz' },
    ])('gives the $label setting from an info key, leaving the format alone', async ({ format, label, fact }) => {
        render(<ExportDialog open onClose={() => {}} />);

        const about = screen.getByRole('button', { name: `About ${label}` });
        expect(about.closest('label')).toBeNull();

        fireEvent.click(about);

        expect(await screen.findAllByText(fact)).not.toHaveLength(0);
        expect(screen.getByTestId(`export-format-${format}`)).not.toBeChecked();
    });

    it('describes the Ogg Vorbis and Opus boxes by their encoder setting, under their names alone', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const ogg = screen.getByTestId('export-format-ogg');
        expect(ogg).toHaveAccessibleName('Ogg Vorbis');
        expect(ogg).toHaveAccessibleDescription('Variable quality 4');
        const opus = screen.getByTestId('export-format-opus');
        expect(opus).toHaveAccessibleName('Opus');
        expect(opus).toHaveAccessibleDescription('128 kbps VBR, 48 kHz');
        expect(screen.getByTestId('export-format-wav')).not.toHaveAttribute('aria-describedby');
    });

    it('offers an info key for no other format', () => {
        render(<ExportDialog open onClose={() => {}} />);

        const group = screen.getByRole('group', { name: 'Format' });
        expect(within(group).getAllByRole('button')).toHaveLength(2);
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
            'Extra seconds so reverb/delay can ring out. 2.00 s minimum (0.00 s detected)'
        );
        // The minimum takes no line: a key beside Auto-detect states it, and the field still points at the words.
        const notice = document.getElementById('export-tail-notice');
        expect(notice).toHaveTextContent('2.00 s minimum (0.00 s detected)');
        expect(notice).toHaveClass('sr-only');
        const key = screen.getByRole('button', { name: 'About tail minimum' });
        expect(key.closest('label')).toBeNull();
        expect(tail.getAttribute('aria-describedby')?.split(' ')).toContain('export-tail-notice');
        expect(autoDetect).toBeVisible();
        expect(autoDetect).toBeChecked();

        fireEvent.click(autoDetect);

        expect(tail).toBeEnabled();
        expect(tail).toHaveValue(2);
        expect(screen.queryByText(/s minimum/u)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'About tail minimum' })).not.toBeInTheDocument();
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
        expect(picture).toHaveAccessibleName(/with a 5\.00 s tail\./);

        fireEvent.blur(tail);

        expect(tail).toHaveValue(5);

        fireEvent.change(tail, { target: { value: '0' } });

        expect(tail).toHaveValue(0);
        expect(picture).toHaveAccessibleName(/with a 0\.00 s tail\./);
    });

    it('marks the messages above the foot as part of it, so that a notice card is lifted clear of them', () => {
        vi.stubGlobal('showSaveFilePicker', undefined);
        render(<ExportDialog open onClose={() => {}} />);

        const firstMarkedFoot = screen.getByRole('dialog').querySelector('[data-slot="dialog-footer"]');

        expect(firstMarkedFoot).toContainElement(screen.getByText('Audio export unavailable in this browser'));
        expect(firstMarkedFoot).toContainElement(screen.getByTestId('export-foot'));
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

    it('draws the title light and alone, with the footer on the same side padding', () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn());
        render(<ExportDialog open onClose={() => {}} />);

        const title = screen.getByRole('heading', { name: 'Export audio' });
        const footer = screen.getByTestId('export-foot');

        expect(title).toHaveClass('text-xl', 'font-light');
        expect(title).not.toHaveClass('tracking-tight');
        expect(title.parentElement?.textContent).toBe('Export audio');
        expect(screen.getByRole('dialog', { name: 'Export audio' })).not.toHaveAttribute('aria-describedby');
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
