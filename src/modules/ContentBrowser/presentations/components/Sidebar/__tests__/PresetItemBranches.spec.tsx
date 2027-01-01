import { type ReactElement } from 'react';

import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

vi.mock('../PreviewButton', () => ({
    PreviewButton: ({ onPlay }: { onPlay: () => void }) => (
        <button type="button" data-testid="preview-btn" onClick={onPlay}>
            Preview
        </button>
    ),
}));

import { PresetItem } from '../PresetItem';

import type { SoundPresetView as SoundPreset } from '../../../../models/SoundPresetViewTypes';

function makePreset(overrides: Partial<SoundPreset> = {}): SoundPreset {
    return {
        id: 'p1',
        name: 'Warm Pad',
        category: 'synth',
        trackKind: 'midi',
        devices: [
            { name: 'Fermenter', type: 'fermenter' },
            { name: 'Gluten', type: 'gluten' },
        ],
        ...overrides,
    } as SoundPreset;
}

function makePreview(overrides: Record<string, unknown> = {}) {
    return {
        playingId: null,
        play: vi.fn(),
        playTone: vi.fn(),
        playFile: vi.fn(),
        stop: vi.fn(),
        ...overrides,
    };
}

const renderWithTooltip = (ui: ReactElement) => render(<TooltipProvider delayDuration={0}>{ui}</TooltipProvider>);

function renderItem(overrides: Record<string, unknown> = {}) {
    const onClick = vi.fn();
    const onToggleFavorite = vi.fn();
    renderWithTooltip(
        <PresetItem
            preset={makePreset()}
            selectedTrackId="track-1"
            favorites={new Set<string>()}
            onToggleFavorite={onToggleFavorite}
            onClick={onClick}
            preview={makePreview()}
            {...overrides}
        />
    );
    return { onClick, onToggleFavorite };
}

// This environment does not work out `:focus-visible`, so the case says the focus arrived by keyboard.
const focusByKeyboard = (row: HTMLElement): void => {
    const matches = row.matches.bind(row);
    vi.spyOn(row, 'matches').mockImplementation((selectors: string) => {
        if (selectors === ':focus-visible') {
            return true;
        }
        return matches(selectors);
    });
    act(() => row.focus());
};

/** The parts of a button's description, in order: the text of each element it refers to. */
function describedBy(button: HTMLElement): string[] {
    const ids = button.getAttribute('aria-describedby') ?? '';
    return ids.split(' ').map((id) => document.getElementById(id)?.textContent ?? '');
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('PresetItem — device chain summary', () => {
    it('renders device names joined with arrow', () => {
        renderItem();
        expect(screen.getByText('Fermenter → Gluten')).toBeInTheDocument();
    });
});

describe('PresetItem — category', () => {
    it('shows the category as title-case meta text, with no tag, when hideCategory is false', () => {
        renderItem();
        const shown = screen.getByText('Synth');
        const described = screen.getByText('synth', { hidden: true });
        expect(shown).toBeVisible();
        expect(shown).toHaveClass('text-[11px]', 'text-[var(--color-browser-row-meta)]');
        expect(shown).not.toHaveClass('capitalize');
        expect(shown).not.toHaveClass('uppercase');
        expect(described).not.toBeVisible();
    });

    it('shows the fx category as FX', () => {
        renderItem({ preset: makePreset({ category: 'fx' }) });
        expect(screen.getByText('FX')).toBeVisible();
        expect(screen.queryByText('Fx')).toBeNull();
    });

    it('leaves the category out when hideCategory is true', () => {
        renderItem({ hideCategory: true });
        expect(screen.queryByText('synth')).toBeNull();
        expect(screen.queryByText('Synth')).toBeNull();
    });
});

describe('PresetItem — star slot', () => {
    const starSlot = (name: string): Element | null =>
        screen.getByRole('button', { name }).querySelector('.-ml-1\\.5');

    it('reserves the star slot on a favorite row', () => {
        renderItem({ favorites: new Set(['p1']) });
        expect(starSlot('Warm Pad')).toHaveClass('block');
        expect(starSlot('Warm Pad')).not.toHaveClass('hidden');
    });

    it('reserves the star slot on a row with its category hidden', () => {
        renderItem({ hideCategory: true });
        expect(starSlot('Warm Pad')).toHaveClass('block');
        expect(starSlot('Warm Pad')).not.toHaveClass('hidden');
    });

    it('keeps the star slot out of layout on a pointer device for a non-favorite row with a category', () => {
        renderItem();
        expect(starSlot('Warm Pad')).toHaveClass('hidden', '[@media(hover:none)]:block');
        expect(starSlot('Warm Pad')).not.toHaveClass('block');
    });

    it('fades the category under the star on a non-favorite row', () => {
        renderItem();
        expect(screen.getByText('Synth')).toHaveClass(
            '[@media(hover:hover)]:group-hover:opacity-0',
            'transition-opacity'
        );
    });

    it('keeps the category of a favorite row visible under the star', () => {
        renderItem({ favorites: new Set(['p1']) });
        expect(screen.getByText('Synth')).not.toHaveClass('[@media(hover:hover)]:group-hover:opacity-0');
    });
});

describe('PresetItem — favorite toggle', () => {
    it('shows "Add Warm Pad to favorites" when not favorited', () => {
        renderItem({ favorites: new Set<string>() });
        expect(screen.getByRole('button', { name: 'Add Warm Pad to favorites' })).toBeInTheDocument();
    });

    it('shows "Remove Warm Pad from favorites" when favorited', () => {
        renderItem({ favorites: new Set(['p1']) });
        expect(screen.getByRole('button', { name: 'Remove Warm Pad from favorites' })).toBeInTheDocument();
    });

    it('calls onToggleFavorite with preset id when clicked', () => {
        const { onToggleFavorite, onClick } = renderItem();
        fireEvent.click(screen.getByRole('button', { name: 'Add Warm Pad to favorites' }));
        expect(onToggleFavorite).toHaveBeenCalledWith('p1');
        expect(onClick).not.toHaveBeenCalled();
    });
});

describe('PresetItem — per-row names', () => {
    it('names each row preview and favorite button after its own preset', () => {
        renderWithTooltip(
            <>
                <PresetItem
                    preset={makePreset({ id: 'p1', name: 'Warm Pad' })}
                    selectedTrackId={null}
                    favorites={new Set<string>()}
                    onToggleFavorite={vi.fn()}
                    onClick={vi.fn()}
                    preview={makePreview()}
                />
                <PresetItem
                    preset={makePreset({ id: 'p2', name: 'Bright Lead' })}
                    selectedTrackId={null}
                    favorites={new Set(['p2'])}
                    onToggleFavorite={vi.fn()}
                    onClick={vi.fn()}
                    preview={makePreview()}
                />
            </>
        );
        expect(screen.getByRole('button', { name: 'Add Warm Pad to favorites' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove Bright Lead from favorites' })).toBeInTheDocument();
    });
});

describe('PresetItem — track kind', () => {
    it('describes a midi preset as a MIDI track', () => {
        renderItem({ preset: makePreset({ trackKind: 'midi' }) });
        expect(describedBy(screen.getByRole('button', { name: 'Warm Pad' }))).toContain('MIDI track');
    });

    it('describes an audio preset as an audio track', () => {
        renderItem({ preset: makePreset({ trackKind: 'audio' }) });
        expect(describedBy(screen.getByRole('button', { name: 'Warm Pad' }))).toContain('Audio track');
    });
});

describe('PresetItem — tooltip', () => {
    it('shows the chain and "load onto selected track" on keyboard focus, and describes the row once', () => {
        renderItem({ selectedTrackId: 'track-1' });
        const row = screen.getByRole('button', { name: 'Warm Pad' });

        focusByKeyboard(row);

        const tooltip = screen.getByRole('tooltip');
        expect(tooltip).toHaveTextContent('Fermenter → Gluten. Click to load onto selected track');
        expect(row.getAttribute('aria-describedby')?.split(' ')).not.toContain(tooltip.id);
        expect(describedBy(row)).toEqual(['synth', 'MIDI track', 'Fermenter → Gluten']);
        expect(row).not.toHaveAttribute('title');
    });

    it('says a click creates a new track when no track is selected', () => {
        renderItem({ selectedTrackId: null });

        focusByKeyboard(screen.getByRole('button', { name: 'Warm Pad' }));

        expect(screen.getByRole('tooltip')).toHaveTextContent('Fermenter → Gluten. Click to create a new track');
    });

    it('says only what a click does for a preset with no devices', () => {
        renderItem({ preset: makePreset({ devices: [] }), selectedTrackId: null });

        focusByKeyboard(screen.getByRole('button', { name: 'Warm Pad' }));

        expect(screen.getByRole('tooltip').textContent).toBe('Click to create a new track');
    });
});

describe('PresetItem — held Enter', () => {
    it('presses the row once however long Enter is held', () => {
        const { onClick } = renderItem();
        const row = screen.getByRole('button', { name: 'Warm Pad' });

        // jsdom presses no button for a key, so this does what a browser does: each keydown of Enter presses,
        // unless its default was prevented.
        for (const repeat of [false, true, true]) {
            if (fireEvent.keyDown(row, { key: 'Enter', repeat })) {
                fireEvent.click(row);
            }
        }

        expect(onClick).toHaveBeenCalledTimes(1);
    });
});

describe('PresetItem — keys over the row', () => {
    const previewKey = (): HTMLElement | null => screen.getByTestId('preview-btn').parentElement;

    it('takes no pointer press while a key is out of sight', () => {
        renderItem();

        expect(previewKey()).toHaveClass('pointer-events-none', 'opacity-0', 'group-focus-within:opacity-100');
        expect(screen.getByRole('button', { name: 'Add Warm Pad to favorites' })).toHaveClass(
            'pointer-events-none',
            'opacity-0',
            'group-focus-within:opacity-100'
        );
    });

    it('keeps the star of a favorite in sight', () => {
        renderItem({ favorites: new Set(['p1']) });
        const star = screen.getByRole('button', { name: 'Remove Warm Pad from favorites' });

        expect(star).toHaveClass('pointer-events-auto', 'opacity-100');
        expect(star).not.toHaveClass('opacity-0');
    });

    it('keeps the preview key over the glyph while the preset plays', () => {
        renderItem({ preview: makePreview({ playingId: 'p1' }) });
        const glyph = screen.getByRole('button', { name: 'Warm Pad' }).querySelector('svg');

        expect(previewKey()).toHaveClass('pointer-events-auto', 'opacity-100');
        expect(previewKey()).not.toHaveClass('opacity-0');
        expect(glyph).toHaveClass('opacity-0');
    });
});

describe('PresetItem — preview button', () => {
    it('passes the preset identity to preview.play without loading or favoriting', () => {
        const play = vi.fn();
        const playTone = vi.fn();
        const { onClick, onToggleFavorite } = renderItem({ preview: makePreview({ play, playTone }) });
        fireEvent.click(screen.getByTestId('preview-btn'));
        expect(play).toHaveBeenCalledWith('p1', { kind: 'preset', presetId: 'p1' });
        expect(playTone).not.toHaveBeenCalled();
        expect(onClick).not.toHaveBeenCalled();
        expect(onToggleFavorite).not.toHaveBeenCalled();
    });
});

describe('PresetItem — card click', () => {
    it('calls onClick when preset name area is clicked', () => {
        const { onClick } = renderItem();
        fireEvent.click(screen.getByText('Warm Pad'));
        expect(onClick).toHaveBeenCalledTimes(1);
    });
});

describe('PresetItem — keyboard reachability', () => {
    it('exposes the card action as a focusable native button named for the preset', () => {
        const { onClick } = renderItem();
        const card = screen.getByRole('button', { name: 'Warm Pad' });
        expect(describedBy(card)).toEqual(['synth', 'MIDI track', 'Fermenter → Gluten']);
        expect(card.tagName).toBe('BUTTON');
        expect(card).toHaveAttribute('type', 'button');
        expect(card.tabIndex).toBeGreaterThanOrEqual(0);
        card.focus();
        expect(card).toHaveFocus();
        // jsdom does not turn Enter or Space into a click; a native button does in the browser.
        card.click();
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('describes an audio preset without a category badge by its track kind and chain', () => {
        renderItem({ preset: makePreset({ trackKind: 'audio' }), hideCategory: true });
        expect(describedBy(screen.getByRole('button', { name: 'Warm Pad' }))).toEqual([
            'Audio track',
            'Fermenter → Gluten',
        ]);
    });

    it('keeps preview, card and favorite as separate sibling buttons, none nested', () => {
        renderItem();
        const buttons = screen.getAllByRole('button');
        expect(buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent?.trim())).toEqual([
            'Preview',
            'Warm Pad',
            'Add Warm Pad to favorites',
        ]);
        for (const button of buttons) {
            expect(button.querySelector('button')).toBeNull();
        }
    });

    it('does not load the preset when the favorite star is activated', () => {
        const { onClick, onToggleFavorite } = renderItem();
        const star = screen.getByRole('button', { name: 'Add Warm Pad to favorites' });
        star.focus();
        expect(star).toHaveFocus();
        star.click();
        expect(onToggleFavorite).toHaveBeenCalledWith('p1');
        expect(onClick).not.toHaveBeenCalled();
    });
});
