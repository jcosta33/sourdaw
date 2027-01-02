import { render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../hooks/usePreviewAudio', () => ({
    usePreviewAudio: () => ({ playingId: null, play: vi.fn(), playTone: vi.fn(), playFile: vi.fn(), stop: vi.fn() }),
}));

import { OnlineSampleBrowser } from '../OnlineSampleBrowser';

function makePreview() {
    return { playingId: null, play: vi.fn(), playTone: vi.fn(), playFile: vi.fn(), stop: vi.fn() };
}

describe('OnlineSampleBrowser — category labels', () => {
    it('renders all 6 category headers', () => {
        render(<OnlineSampleBrowser preview={makePreview()} />);
        expect(screen.getByText('Drums & Percussion')).toBeInTheDocument();
        expect(screen.getByText('Instruments')).toBeInTheDocument();
        expect(screen.getByText('Orchestral')).toBeInTheDocument();
        expect(screen.getByText('Synths & Electronic')).toBeInTheDocument();
        expect(screen.getByText('Vocals')).toBeInTheDocument();
        expect(screen.getByText('Collections')).toBeInTheDocument();
    });
});

describe('OnlineSampleBrowser — source links', () => {
    it('renders at least one external link per category', () => {
        render(<OnlineSampleBrowser preview={makePreview()} />);
        const links = screen.getAllByRole('link');
        expect(links.length).toBeGreaterThan(6);
    });

    it('warns that item terms vary', () => {
        render(<OnlineSampleBrowser preview={makePreview()} />);
        expect(screen.getByText(/Terms vary by item; verify the selected file before use/i)).toBeInTheDocument();
        expect(screen.queryByText(/commercially usable/i)).not.toBeInTheDocument();
    });

    it('shows source-specific summaries and separate dated source links', () => {
        render(<OnlineSampleBrowser preview={makePreview()} />);

        expect(screen.getByText('LMMS lists CC0. Check each sample')).toBeVisible();
        const source = screen.getByRole('link', {
            name: 'Source terms for LMMS Drum Samples, checked January 2, 2027',
        });
        expect(source).toHaveAttribute('href', 'https://github.com/LMMS/assets#readme');
        expect(source).toHaveAttribute('target', '_blank');
        expect(source).toHaveAttribute('rel', 'noopener noreferrer');
        expect(screen.getByText('Check each instrument’s SFZ license')).toBeVisible();
        expect(screen.getByRole('link', { name: 'Black & Blue Basses' })).toHaveAttribute(
            'href',
            'https://github.com/sfzinstruments/karoryfer.black-and-blue-basses'
        );
        expect(screen.getByRole('link', { name: 'Ergo EUB' })).toHaveAttribute(
            'href',
            'https://github.com/sfzinstruments/karoryfer.ergo'
        );
        expect(screen.getByText('Karoryfer lists CC0.')).toBeVisible();
        expect(screen.getByText('Karoryfer lists CC0 for current versions.')).toBeVisible();
        expect(screen.getByText('Collection-wide terms unclear. Check each repository.')).toBeVisible();
        expect(screen.getByText('Berklee cites CC Attribution. Check the item.')).toBeVisible();
    });

    it('renders the intro paragraph', () => {
        render(<OnlineSampleBrowser preview={makePreview()} />);
        expect(screen.getByText(/External collections/i)).toBeInTheDocument();
    });
});

describe('OnlineSampleBrowser — source rows', () => {
    it('draws each source as a one-line row link under its group title, described by its tooltip text', () => {
        render(<OnlineSampleBrowser preview={makePreview()} />);

        const group = screen.getByRole('group', { name: 'Drums & Percussion' });
        const link = within(group).getByRole('link', { name: 'LMMS Drum Samples' });

        expect(link).toHaveAttribute('href', 'https://github.com/LMMS/assets/tree/master/Samples');
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer');
        expect(link).toHaveAccessibleDescription(
            'Kicks, snares, hats, toms, percussion. FLAC 44.1kHz. LMMS lists CC0. Check each sample'
        );
        expect(link).toHaveClass('h-8', 'pl-3', 'pr-2.5');
        expect(link.firstElementChild).toHaveTextContent('LMMS Drum Samples');
    });

    it('states the licence note in the solid muted colour at the panel small text size', () => {
        render(<OnlineSampleBrowser preview={makePreview()} />);

        expect(screen.getByText(/Terms vary by item/)).toHaveClass('text-[11px]', 'text-muted-foreground');
    });
});

describe('OnlineSampleBrowser — source names', () => {
    it('renders known source names', () => {
        render(<OnlineSampleBrowser preview={makePreview()} />);
        // At least a few source names should appear
        const links = screen.getAllByRole('link');
        const names = links.map((l) => l.textContent ?? '');
        expect(names.some((n) => n.includes('LMMS'))).toBe(true);
        expect(names.some((n) => n.includes('VCSL'))).toBe(true);
    });
});
