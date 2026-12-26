import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type SampleRecord, makeMusicalKey } from '../../../models/LibraryTypes';
import { SampleRow } from '../SampleRow';

function createSample(overrides: Partial<SampleRecord> = {}): SampleRecord {
    return {
        id: 's1',
        libraryRootId: 'r1',
        relativePath: 'a.wav',
        displayName: 'a',
        ext: 'wav',
        folder: '/',
        sync: { exists: true, status: 'indexed' },
        format: { durationSec: 1.2 },
        tags: [],
        favorite: false,
        ...overrides,
    };
}

// Ring classes the shared Button base always adds; they style the focus ring and reveal nothing.
const buttonBaseFocusClasses = [
    'focus-visible:outline-hidden',
    'focus-visible:ring-1',
    'focus-visible:ring-ring',
    'focus-visible:ring-offset-0',
];

function focusClassesOf(element: Element | null, ignored: readonly string[] = []): string[] {
    return (element?.className.split(/\s+/) ?? []).filter((c) => c.includes('focus') && !ignored.includes(c));
}

const baseProps = {
    showBrowserDecodeWarnings: false,
    onPlay: vi.fn(),
    onStop: vi.fn(),
    onToggleFavorite: vi.fn(),
    onFindSimilar: vi.fn(),
    onDragStart: vi.fn(),
    onClick: vi.fn(),
};

describe('SampleRow', () => {
    it('should render', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} />);
        expect(screen.getByText('a')).toBeTruthy();
    });

    it.each(['aiff', 'aif', 'flac', 'aac', 'm4a'])(
        'should show the browser risky-format badge for %s when browser warnings are enabled',
        (ext) => {
            render(
                <SampleRow sample={createSample({ ext })} isPlaying={false} {...baseProps} showBrowserDecodeWarnings />
            );
            expect(screen.getByTitle(`${ext.toUpperCase()} may not preview in your browser`)).toBeTruthy();
        }
    );
});

describe('SampleRow — play/stop toggle', () => {
    it('shows Play label when not playing and fires onPlay', () => {
        const onPlay = vi.fn();
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} onPlay={onPlay} />);
        const btn = screen.getByRole('button', { name: 'Play a' });
        fireEvent.click(btn);
        expect(onPlay).toHaveBeenCalledTimes(1);
    });

    it('shows Stop label when playing and fires onStop', () => {
        const onStop = vi.fn();
        render(<SampleRow sample={createSample()} isPlaying {...baseProps} onStop={onStop} />);
        const btn = screen.getByRole('button', { name: 'Stop a' });
        fireEvent.click(btn);
        expect(onStop).toHaveBeenCalledTimes(1);
    });
});

describe('SampleRow — favorite toggle', () => {
    it('shows Add to favorites when not favorite', () => {
        render(<SampleRow sample={createSample({ favorite: false })} isPlaying={false} {...baseProps} />);
        expect(screen.getByRole('button', { name: 'Add a to favorites' })).toBeTruthy();
    });

    it('shows Remove from favorites when favorite', () => {
        render(<SampleRow sample={createSample({ favorite: true })} isPlaying={false} {...baseProps} />);
        expect(screen.getByRole('button', { name: 'Remove a from favorites' })).toBeTruthy();
    });

    it('fires onToggleFavorite when clicked', () => {
        const onToggleFavorite = vi.fn();
        render(
            <SampleRow sample={createSample()} isPlaying={false} {...baseProps} onToggleFavorite={onToggleFavorite} />
        );
        fireEvent.click(screen.getByRole('button', { name: 'Add a to favorites' }));
        expect(onToggleFavorite).toHaveBeenCalledTimes(1);
    });
});

describe('SampleRow — metadata display', () => {
    it('shows rounded BPM when analysis.bpm is present', () => {
        render(
            <SampleRow
                sample={createSample({ analysis: { bpm: 123.6 as never, key: undefined } })}
                isPlaying={false}
                {...baseProps}
            />
        );
        expect(screen.getByText('124')).toBeTruthy();
    });

    it('shows musical key when analysis.key is present', () => {
        render(
            <SampleRow
                sample={createSample({ analysis: { bpm: undefined, key: 'Am' as never } })}
                isPlaying={false}
                {...baseProps}
            />
        );
        expect(screen.getByText('Am')).toBeTruthy();
    });

    it('formats duration under 1 second as m:ss', () => {
        render(<SampleRow sample={createSample({ format: { durationSec: 0.4 } })} isPlaying={false} {...baseProps} />);
        expect(screen.getByText('0:00')).toBeTruthy();
    });

    it('formats duration under a minute as m:ss with zero-padded seconds', () => {
        render(<SampleRow sample={createSample({ format: { durationSec: 7 } })} isPlaying={false} {...baseProps} />);
        expect(screen.getByText('0:07')).toBeTruthy();
    });

    it('formats duration over 60 seconds as m:ss', () => {
        render(<SampleRow sample={createSample({ format: { durationSec: 125 } })} isPlaying={false} {...baseProps} />);
        expect(screen.getByText('2:05')).toBeTruthy();
    });

    it('formats file size in KB when under 1MB', () => {
        render(
            <SampleRow
                sample={createSample({ sync: { exists: true, status: 'indexed', sizeBytes: 5120 } })}
                isPlaying={false}
                {...baseProps}
            />
        );
        expect(screen.getByText('5KB')).toBeTruthy();
    });
});

describe('SampleRow — add-to-track conditional', () => {
    it('does not render the Add to track button when onAddToTrack is not provided', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} />);
        expect(screen.queryByRole('button', { name: 'Add a to track' })).toBeNull();
    });

    it('renders the Add to track button when onAddToTrack is provided', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} onAddToTrack={vi.fn()} />);
        expect(screen.getByRole('button', { name: 'Add a to track' })).toBeTruthy();
    });
});

describe('SampleRow — hover actions stay keyboard reachable', () => {
    it('keeps add-to-track, favorite and find-similar focusable and activatable without hover', () => {
        const onAddToTrack = vi.fn();
        const onToggleFavorite = vi.fn();
        const onFindSimilar = vi.fn();
        render(
            <SampleRow
                sample={createSample()}
                isPlaying={false}
                {...baseProps}
                onAddToTrack={onAddToTrack}
                onToggleFavorite={onToggleFavorite}
                onFindSimilar={onFindSimilar}
            />
        );
        const actions = [
            ['Add a to track', onAddToTrack],
            ['Add a to favorites', onToggleFavorite],
            ['Find samples similar to a', onFindSimilar],
        ] as const;
        for (const [name, handler] of actions) {
            const button = screen.getByRole('button', { name });
            button.focus();
            expect(document.activeElement).toBe(button);
            fireEvent.click(button);
            expect(handler).toHaveBeenCalledTimes(1);
        }
    });
});

describe('SampleRow — overlay and decode-warning contracts', () => {
    it('keeps the action overlay out of pointer hit-testing until hover or keyboard focus reveals it', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} onAddToTrack={vi.fn()} />);
        const overlay = screen.getByRole('button', { name: 'Find samples similar to a' }).parentElement;
        const classes = overlay?.className.split(/\s+/) ?? [];
        expect(classes).toContain('pointer-events-none');
        expect(classes).toContain('group-hover:pointer-events-auto');
        expect(classes).toContain('group-has-[button:focus-visible]:pointer-events-auto');
    });

    it('reveals a favorite or find-similar button focused by mouse click, not only by keyboard', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} onAddToTrack={vi.fn()} />);
        const findSimilar = screen.getByRole('button', { name: 'Find samples similar to a' });
        const favorite = screen.getByRole('button', { name: 'Add a to favorites' });
        findSimilar.focus();
        expect(document.activeElement).toBe(findSimilar);

        const overlayClasses = findSimilar.parentElement?.className.split(/\s+/) ?? [];
        expect(overlayClasses).toContain('group-has-[[data-sample-row-action]:focus]:pointer-events-auto');
        expect(overlayClasses).toContain('group-has-[[data-sample-row-action]:focus]:opacity-100');
        expect(overlayClasses).toContain('group-has-[button:focus-visible]:opacity-100');

        const favoriteClasses = favorite.className.split(/\s+/);
        expect(favoriteClasses).toContain('group-has-[[data-sample-row-action]:focus]:opacity-100');
        expect(favoriteClasses).toContain('group-has-[button:focus-visible]:opacity-100');
        expect(favoriteClasses).toContain('focus:opacity-100');

        const metadata = screen.getByText('0:01').parentElement;
        const metadataClasses = metadata?.className.split(/\s+/) ?? [];
        expect(metadataClasses).toContain('group-has-[[data-sample-row-action]:focus]:invisible');
        expect(metadataClasses).toContain('group-has-[button:focus-visible]:invisible');
    });

    it('does not let a mouse-focused Play button reveal the actions or hide the metadata', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} onAddToTrack={vi.fn()} />);
        const play = screen.getByRole('button', { name: 'Play a' });
        play.focus();
        expect(document.activeElement).toBe(play);

        expect(play.hasAttribute('data-sample-row-action')).toBe(false);
        const markedButtons = screen
            .getAllByRole('button')
            .filter((button) => button.hasAttribute('data-sample-row-action'));
        const markedLabels = markedButtons.map((button) => button.getAttribute('aria-label'));
        expect([...markedLabels].sort()).toEqual(['Add a to favorites', 'Add a to track', 'Find samples similar to a']);

        // The only focus-driven reveals are keyboard focus anywhere in the row and any focus on a marked
        // action; a plain `:focus` on Play (or focus-within / has-[:focus]) must satisfy none of them.
        expect(focusClassesOf(screen.getByText('0:01').parentElement)).toEqual([
            'group-has-[button:focus-visible]:invisible',
            'group-has-[[data-sample-row-action]:focus]:invisible',
        ]);
        expect(focusClassesOf(screen.getByRole('button', { name: 'Find samples similar to a' }).parentElement)).toEqual(
            [
                'group-has-[button:focus-visible]:pointer-events-auto',
                'group-has-[button:focus-visible]:opacity-100',
                'group-has-[[data-sample-row-action]:focus]:pointer-events-auto',
                'group-has-[[data-sample-row-action]:focus]:opacity-100',
            ]
        );
        expect(
            focusClassesOf(screen.getByRole('button', { name: 'Add a to favorites' }), buttonBaseFocusClasses)
        ).toEqual([
            'group-has-[button:focus-visible]:opacity-100',
            'group-has-[[data-sample-row-action]:focus]:opacity-100',
            'focus:opacity-100',
        ]);
    });

    it('never hides the decode warning behind a container-width threshold', () => {
        render(
            <SampleRow
                sample={createSample({ ext: 'aiff' })}
                isPlaying={false}
                {...baseProps}
                showBrowserDecodeWarnings
            />
        );
        const badge = screen.getByTitle('AIFF may not preview in your browser');
        const classes = badge.className.split(/\s+/);
        expect(classes.filter((c) => c === 'hidden' || c.startsWith('@['))).toEqual([]);
    });
});

describe('SampleRow — key column fits the default sidebar', () => {
    // Default sidebar (224px) minus aside border and paddings leaves a 199px
    // listbox with overlay scrollbars; the key must show there. Raising the
    // threshold above that width fails this case.
    const DEFAULT_LISTBOX_WIDTH_PX = 199;

    it('shows the key at or below the default listbox width', () => {
        render(
            <SampleRow
                sample={createSample({ analysis: { key: makeMusicalKey('A', 'minor') } })}
                isPlaying={false}
                {...baseProps}
            />
        );
        const keyClasses = screen.getByText('Am').className.split(/\s+/);
        const threshold = keyClasses.map((c) => /^@\[([\d.]+)rem\]:/.exec(c)?.[1]).find((v) => v !== undefined);
        expect(threshold).toBeDefined();
        expect(Number(threshold) * 16).toBeLessThanOrEqual(DEFAULT_LISTBOX_WIDTH_PX);
    });
});
