import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { installVisibility } from '../../../__tests__/waveformPlatform';
import { type SampleRecord, makeMusicalKey, toBpm } from '../../../models/LibraryTypes';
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
    songFit: { tempoFits: false, keyFits: false },
    isShownInPlayer: false,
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

describe('SampleRow — waveform under the name', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    function nameColumn(): HTMLElement | null {
        return screen.getByText('a').parentElement;
    }

    it('gives the name the column alone when the row will have no waveform', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} />);

        expect(nameColumn()?.children).toHaveLength(1);
        expect(screen.getByRole('option')).toHaveClass('h-11', 'items-center');
    });

    it('holds the room a waveform takes while one is expected, so the name stays put', () => {
        const row = (peaks: 'expected' | number[]) => (
            <SampleRow sample={createSample()} isPlaying={false} {...baseProps} peaks={peaks} />
        );
        const { rerender } = render(row('expected'));

        expect(nameColumn()?.children).toHaveLength(2);
        expect(nameColumn()?.lastElementChild).toHaveClass('mt-[3px]', 'block', 'h-3.5');

        rerender(row([0.5, 1]));
        expect(nameColumn()?.children).toHaveLength(2);
        expect(nameColumn()?.lastElementChild).toHaveClass('mt-[3px]', 'block', 'h-3.5');
    });

    it.each([
        [false, 'text-text-tertiary'],
        [true, 'text-lit'],
    ])('draws the peaks under the name, hidden from screen readers (playing: %s)', (isPlaying, ink) => {
        render(<SampleRow sample={createSample()} isPlaying={isPlaying} {...baseProps} peaks={[0.5, 1]} />);

        const waveform = nameColumn()?.lastElementChild;
        expect(waveform).toHaveClass('h-3.5', 'w-full', ink);
        expect(waveform).toHaveAttribute('aria-hidden', 'true');
        expect(screen.getByRole('option')).toHaveClass('h-11');
    });

    const ask = vi.fn<() => void>();
    const withdraw = vi.fn<() => void>();

    function requestingRow(isAsked: boolean) {
        const peaksRequest = { key: 's1', isAsked, ask, withdraw };
        return <SampleRow sample={createSample()} isPlaying={false} {...baseProps} peaksRequest={peaksRequest} />;
    }

    it('asks for the peaks while the row is in view, and withdraws once it leaves', async () => {
        const visibility = installVisibility();
        render(requestingRow(false));
        // Lets the observer's first report, out of view, arrive.
        await act(async () => {});
        expect(ask).not.toHaveBeenCalled();
        withdraw.mockClear();

        visibility.show(true);
        expect(ask).toHaveBeenCalledTimes(1);
        expect(withdraw).not.toHaveBeenCalled();

        visibility.show(false);
        expect(withdraw).toHaveBeenCalledTimes(1);
    });

    it('asks again for a row still in view when its request is taken back', async () => {
        const visibility = installVisibility();
        const { rerender } = render(requestingRow(false));
        visibility.show(true);
        rerender(requestingRow(true));
        await act(async () => {});
        ask.mockClear();

        rerender(requestingRow(false));

        await waitFor(() => expect(ask).toHaveBeenCalled());
    });
});

describe('SampleRow — fit with the song', () => {
    const analysed = createSample({ analysis: { bpm: toBpm(132), key: makeMusicalKey('G#', 'minor') } });
    const tickName = "Fits the song's tempo and key";

    it('ticks, and names the fit on the row, when the tempo and the key both fit', () => {
        render(
            <SampleRow
                sample={analysed}
                isPlaying={false}
                {...baseProps}
                songFit={{ tempoFits: true, keyFits: true }}
            />
        );
        expect(screen.getByRole('img', { name: tickName })).toBeTruthy();
        expect(
            screen.getByRole('option', { name: "Sample a, 132 BPM, G sharp minor, fits the song's tempo and key" })
        ).toBeTruthy();
    });

    it.each([
        { tempoFits: true, keyFits: false, name: "Sample a, 132 BPM, G sharp minor, fits the song's tempo" },
        { tempoFits: false, keyFits: true, name: "Sample a, 132 BPM, G sharp minor, fits the song's key" },
        { tempoFits: false, keyFits: false, name: 'Sample a, 132 BPM, G sharp minor' },
    ])('draws no tick and names only the part that fits: %o', ({ tempoFits, keyFits, name }) => {
        render(<SampleRow sample={analysed} isPlaying={false} {...baseProps} songFit={{ tempoFits, keyFits }} />);
        expect(screen.queryByRole('img', { name: tickName })).toBeNull();
        expect(screen.getByRole('option', { name })).toBeTruthy();
    });

    it.each([
        { tempoFits: true, keyFits: false, tempoInk: 'text-foreground', keyInk: 'text-text-tertiary' },
        { tempoFits: false, keyFits: true, tempoInk: 'text-text-tertiary', keyInk: 'text-foreground' },
    ])('draws what fits in full ink and the rest dim: %o', ({ tempoFits, keyFits, tempoInk, keyInk }) => {
        render(<SampleRow sample={analysed} isPlaying={false} {...baseProps} songFit={{ tempoFits, keyFits }} />);
        expect(screen.getByText('132').className.split(/\s+/)).toContain(tempoInk);
        expect(screen.getByText('G♯m').className.split(/\s+/)).toContain(keyInk);
    });
});

describe('SampleRow — edges and name colour shared with the browser rows', () => {
    it('takes the browser row insets and hover fill, with the name in the name tone at rest', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} />);

        const row = screen.getByRole('option');

        expect(row).toHaveClass('rounded-[4px]', 'pl-3', 'pr-2.5');
        expect(row).toHaveClass('hover:bg-[var(--color-browser-row-hover)]');
        expect(row).toHaveClass('text-text-name', 'hover:text-text-primary');
        expect(screen.getByRole('button', { name: 'Play a' })).toHaveClass('size-4', 'mr-2');
    });

    it.each([
        ['playing', { isPlaying: true, isShownInPlayer: false }],
        ['shown in the player', { isPlaying: false, isShownInPlayer: true }],
    ])('keeps the name bright while the sample is %s', (_state, state) => {
        render(<SampleRow sample={createSample()} {...baseProps} {...state} />);

        const row = screen.getByRole('option');

        expect(row).toHaveClass('bg-choice-fill', 'text-text-primary');
        expect(row).not.toHaveClass('text-text-name');
    });
});

// No layout engine here: these cases hold what the widening classes select on, and the classes themselves.
describe('SampleRow — name through an empty first line', () => {
    const noFit = { tempoFits: false, keyFits: false };

    it.each([
        ['there is no tempo, key or fit mark', createSample(), noFit, 1],
        ['there is a tempo', createSample({ analysis: { bpm: toBpm(90) } }), noFit, 0],
        ['there is a key', createSample({ analysis: { key: makeMusicalKey('A', 'minor') } }), noFit, 0],
        ['there is a fit mark', createSample(), { tempoFits: true, keyFits: true }, 0],
    ])('reads the first line as empty only when %s', (_case, sample, songFit, emptyLines) => {
        render(<SampleRow sample={sample} isPlaying={false} {...baseProps} songFit={songFit} />);

        const row = screen.getByRole('option');

        expect(row.querySelectorAll('[data-sample-marks]')).toHaveLength(1);
        expect(row.querySelectorAll('[data-sample-marks]:empty')).toHaveLength(emptyLines);
    });

    it('widens the name over the right column, and keeps a lone name on the first line', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} />);

        expect(screen.getByText('a')).toHaveClass(
            'truncate',
            'group-has-[[data-sample-marks]:empty]:-mr-[66px]',
            'group-has-[[data-sample-marks]:empty]:only:mb-[17px]'
        );
    });

    it.each(['group-hover', 'group-has-[button:focus-visible]', 'group-has-[[data-sample-row-action]:focus]'])(
        'shortens the widened name on %s, as the row actions show',
        (reveal) => {
            render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} onAddToTrack={vi.fn()} />);
            const actions = screen.getByRole('button', { name: 'Find samples similar to a' }).parentElement;

            expect(actions).toHaveClass(`${reveal}:opacity-100`);
            expect(screen.getByText('a')).toHaveClass(`group-has-[[data-sample-marks]:empty]:${reveal}:pr-8`);
        }
    );

    it('moves the decode warning to the second line, out of the way of a widened name', () => {
        const sample = createSample({ ext: 'aiff' });
        render(<SampleRow sample={sample} isPlaying={false} {...baseProps} showBrowserDecodeWarnings />);

        const warning = screen.getByTitle('AIFF may not preview in your browser');

        expect(warning).toHaveAttribute('data-sample-warning');
        expect(warning).toHaveClass(
            'group-has-[[data-sample-marks]:empty]:self-end',
            'group-has-[[data-sample-marks]:empty]:mb-2'
        );
        expect(screen.getByText('a')).toHaveClass(
            'group-has-[[data-sample-marks]:empty]:group-has-[[data-sample-warning]]:-mr-[80px]'
        );
    });
});

describe('SampleRow — name, tooltip and Tab order', () => {
    it('names the tempo, the spoken key and the favorite state', () => {
        const sample = createSample({
            favorite: true,
            analysis: { bpm: toBpm(90), key: makeMusicalKey('A#', 'major') },
        });
        render(<SampleRow sample={sample} isPlaying={false} {...baseProps} />);
        expect(screen.getByRole('option', { name: 'Sample a, 90 BPM, B flat major, favorite' })).toBeTruthy();
    });

    it('keeps the path, extension and size in the tooltip', () => {
        const sample = createSample({ ext: 'aif', sync: { exists: true, status: 'indexed', sizeBytes: 2048 } });
        render(<SampleRow sample={sample} isPlaying={false} {...baseProps} />);
        expect(screen.getByRole('option').getAttribute('title')).toBe('a.wav\nAIF, 2KB');
    });

    it('reaches Play, Add to track, Find similar and the favorite in that order', () => {
        render(<SampleRow sample={createSample()} isPlaying={false} {...baseProps} onAddToTrack={vi.fn()} />);
        const names = screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'));
        expect(names).toEqual(['Play a', 'Add a to track', 'Find samples similar to a', 'Add a to favorites']);
    });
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

    it('formats duration under 1 second with its tenths', () => {
        render(<SampleRow sample={createSample({ format: { durationSec: 0.4 } })} isPlaying={false} {...baseProps} />);
        expect(screen.getByText('0:00.4')).toBeTruthy();
    });

    it('formats duration under a minute as m:ss with zero-padded seconds', () => {
        render(<SampleRow sample={createSample({ format: { durationSec: 17 } })} isPlaying={false} {...baseProps} />);
        expect(screen.getByText('0:17')).toBeTruthy();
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
        expect(screen.getByRole('option').getAttribute('title')).toBe('a.wav\nWAV, 5KB');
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
        const sample = createSample({ analysis: { bpm: toBpm(132) } });
        render(<SampleRow sample={sample} isPlaying={false} {...baseProps} onAddToTrack={vi.fn()} />);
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

        const tempoAndKey = screen.getByText('132').parentElement;
        const tempoAndKeyClasses = tempoAndKey?.className.split(/\s+/) ?? [];
        expect(tempoAndKeyClasses).toContain('group-has-[[data-sample-row-action]:focus]:invisible');
        expect(tempoAndKeyClasses).toContain('group-has-[button:focus-visible]:invisible');
    });

    it('does not let a mouse-focused Play button reveal the actions or hide the metadata', () => {
        const sample = createSample({ analysis: { bpm: toBpm(132) } });
        render(<SampleRow sample={sample} isPlaying={false} {...baseProps} onAddToTrack={vi.fn()} />);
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
        expect(focusClassesOf(screen.getByText('132').parentElement)).toEqual([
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

    it('keeps the decode warning outside what hover and focus hide', () => {
        render(
            <SampleRow
                sample={createSample({ ext: 'aiff' })}
                isPlaying={false}
                {...baseProps}
                showBrowserDecodeWarnings
            />
        );
        const badge = screen.getByTitle('AIFF may not preview in your browser');
        expect(badge.parentElement).toBe(screen.getByRole('option'));
        expect(badge.className).not.toContain('invisible');
    });
});

describe('SampleRow — tempo and key show in the narrowest sidebar', () => {
    it('shows the key without a container-width threshold', () => {
        render(
            <SampleRow
                sample={createSample({ analysis: { key: makeMusicalKey('A', 'minor') } })}
                isPlaying={false}
                {...baseProps}
            />
        );
        const keyClasses = screen.getByText('Am').className.split(/\s+/);
        expect(keyClasses.filter((c) => c === 'hidden' || c.startsWith('@['))).toEqual([]);
    });
});
