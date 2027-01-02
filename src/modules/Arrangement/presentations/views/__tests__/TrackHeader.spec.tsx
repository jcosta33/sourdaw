import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { expectedLatchKey, latchKeyPaint } from '#/helpers/__tests__/latchKeyPaint';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { preferencesStore } from '#/modules/Preferences/stores';
import { setTrackHeight } from '#/modules/Preferences/useCases';

// Import mocked functions
import { stylesheetRules } from '../../../../../styles/testing/mainStylesheetRules';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { toggleFolderCollapse } from '../../../useCases/folder/toggleFolderCollapse';
import { setInputMonitoring } from '../../../useCases/setTrackGainPan/setInputMonitoring';
import { TrackHeader } from '../TrackHeader';

vi.unmock('#/components/ui/tooltip');

// Mock external dependencies
vi.mock('../../../useCases/toggleTrackState/soloTrack', () => ({
    soloTrack: vi.fn<(...args: unknown[]) => void>(),
}));

vi.mock('../../../useCases/toggleTrackState/soloTrackExclusive', () => ({
    soloTrackExclusive: vi.fn<(...args: unknown[]) => void>(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeAppAction: vi.fn(),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
    resetActionReplayAuthority: vi.fn<() => void>(),
}));

vi.mock('../../../useCases/folder/toggleFolderCollapse', () => ({
    toggleFolderCollapse: vi.fn<(...args: unknown[]) => void>(),
}));

vi.mock('../../../useCases/setTrackGainPan/setInputMonitoring', () => ({
    setInputMonitoring: vi.fn<(...args: unknown[]) => void>(),
}));

vi.mock('../../../useCases/toggleTrackState/toggleVariationLanes', () => ({
    toggleVariationLanes: vi.fn<(...args: unknown[]) => void>(),
}));

vi.mock('../TrackContextMenu', () => ({
    TrackContextMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../TrackHeader/InlineTrackName', () => ({
    InlineTrackName: ({ track }: { track: { name: string } }) => <span>{track.name}</span>,
}));

const resizeHandle = vi.hoisted(() => ({ renderReal: false }));

vi.mock('../TrackHeader/ResizeHandle', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../TrackHeader/ResizeHandle')>();
    return {
        ResizeHandle: (props: Parameters<typeof actual.ResizeHandle>[0]) =>
            resizeHandle.renderReal ? <actual.ResizeHandle {...props} /> : <div data-testid="resize-handle" />,
    };
});

vi.mock('../TrackHeader/TrackLevelIndicator', () => ({
    TrackLevelIndicator: () => <div data-testid="level-indicator" />,
}));

vi.mock('../TrackHeader/LevainLoadingSpinner', () => ({
    LevainLoadingSpinner: () => null,
}));

const mockTrack = TrackDummy.create({
    id: 'track1',
    name: 'Test Track',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    frozen: false,
    freezeState: { status: 'unfrozen' },
    collapsed: false,
    color: '#ff0000',
    inputMonitoring: 'auto',
    inputId: null,
    parentId: null,
    height: 64,
    devices: [],
});

const mockFolderTrack = TrackDummy.create({
    id: 'folder1',
    name: 'Folder Track',
    kind: 'folder',
    muted: false,
    soloed: false,
    armed: false,
    frozen: false,
    freezeState: { status: 'unfrozen' },
    collapsed: false,
    color: '#00ff00',
    inputMonitoring: 'auto',
    inputId: null,
    parentId: null,
    height: 26,
    devices: [],
});

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

const getHeader = (name: string): HTMLElement => {
    const header = screen.getByText(name).closest<HTMLElement>('[data-track-menu-anchor]');
    if (!header) {
        throw new Error(`Expected header container for ${name}`);
    }
    return header;
};

describe('TrackHeader', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        const { container } = renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(container.firstChild).toBeTruthy();
    });

    it('should render track name', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(screen.getByText('Test Track')).toBeInTheDocument();
    });

    it.each([
        ['regular', mockTrack],
        ['compact folder', mockFolderTrack],
    ] as const)('does not expose row or selection semantics on the %s header itself', (_variant, track) => {
        const { container } = renderWithTooltip(<TrackHeader track={track} isSelected={true} />);

        expect(screen.getByText(track.name)).toBeInTheDocument();
        expect(screen.queryByRole('row')).not.toBeInTheDocument();
        expect(container.querySelector('[aria-selected]')).toBeNull();
    });

    it.each([true, false])('draws mute and solo as latch keys lit by their meaning (on: %s)', (on) => {
        renderWithTooltip(<TrackHeader track={{ ...mockTrack, muted: on, soloed: on }} isSelected={false} />);
        const mute = on ? 'Unmute Test Track' : 'Mute Test Track';
        const solo = on ? 'Unsolo Test Track' : 'Solo Test Track';

        expect(latchKeyPaint(screen.getByRole('button', { name: mute }))).toEqual(
            expectedLatchKey({ light: 'mute', on })
        );
        expect(latchKeyPaint(screen.getByRole('button', { name: solo }))).toEqual(
            expectedLatchKey({ light: 'solo', on })
        );
    });

    it.each([true, false])('draws Arm and Monitor as latch keys lit by their meaning (on: %s)', (on) => {
        const inputMonitoring = on ? 'on' : 'off';
        renderWithTooltip(<TrackHeader track={{ ...mockTrack, armed: on, inputMonitoring }} isSelected={false} />);
        const arm = on ? 'Disarm Test Track' : 'Arm Test Track';

        expect(latchKeyPaint(screen.getByRole('button', { name: arm }))).toEqual(
            expectedLatchKey({ light: 'record', on })
        );
        expect(latchKeyPaint(screen.getByRole('button', { name: /^Input monitoring for Test Track:/ }))).toEqual(
            expectedLatchKey({ light: 'play', on })
        );
    });

    it('should render Mute button', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(screen.getByLabelText(/Mute/)).toBeInTheDocument();
    });

    it('should render Solo button', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(screen.getByLabelText(/Solo/)).toBeInTheDocument();
    });

    it('should render Arm button', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(screen.getByLabelText(/Arm/)).toBeInTheDocument();
    });

    it('routes arm changes through the canonical AppAction write path', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);

        fireEvent.click(screen.getByRole('button', { name: 'Arm Test Track' }));

        expect(vi.mocked(executeUserAppAction)).toHaveBeenCalledWith({
            type: 'armTrack',
            payload: { trackId: 'track1', armed: true },
        });
    });

    it('marks a hidden track as hidden and dims it, and marks nothing on a shown track', () => {
        const { unmount } = renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(screen.queryByTestId('track-hidden-badge')).not.toBeInTheDocument();
        expect(getHeader('Test Track')).not.toHaveClass('track-row-hidden');
        unmount();

        renderWithTooltip(<TrackHeader track={{ ...mockTrack, hidden: true }} isSelected={false} />);
        expect(screen.getByTestId('track-hidden-badge')).toHaveTextContent('Hidden');
        expect(getHeader('Test Track')).toHaveClass('track-row-hidden');
    });

    it('marks a hidden folder row as hidden', () => {
        renderWithTooltip(<TrackHeader track={{ ...mockFolderTrack, hidden: true }} isSelected={false} />);
        expect(screen.getByTestId('track-hidden-badge')).toHaveTextContent('Hidden');
    });

    it.each([
        ['channel', mockTrack],
        ['folder', mockFolderTrack],
    ] as const)('says Disabled on a disabled %s row, and nothing on an enabled one', (_row, track) => {
        const { unmount } = renderWithTooltip(<TrackHeader track={track} isSelected={false} />);
        expect(screen.queryByText('Disabled')).not.toBeInTheDocument();
        expect(screen.queryByTitle('Disabled')).not.toBeInTheDocument();
        unmount();

        renderWithTooltip(<TrackHeader track={{ ...track, disabled: true }} isSelected={false} />);
        expect(screen.getByText('Disabled')).toHaveClass('sr-only');
        expect(screen.getByTitle('Disabled').querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
        // The narrow row's stylesheet rule that clips the marks beside the name leaves this one whole by it.
        expect(screen.getByTitle('Disabled')).toHaveAttribute('data-disabled-mark');
    });

    it('dims a disabled folder name, and no enabled one', () => {
        const { unmount } = renderWithTooltip(<TrackHeader track={mockFolderTrack} isSelected={false} />);
        expect(screen.getByText('Folder Track')).not.toHaveClass('text-label-unavailable');
        unmount();

        renderWithTooltip(<TrackHeader track={{ ...mockFolderTrack, disabled: true }} isSelected={false} />);
        expect(screen.getByText('Folder Track')).toHaveClass('text-label-unavailable');
    });

    it('draws a glyph inside the Frozen, out-of-date, freeze error and Hidden marks', () => {
        const stale = { ...mockTrack, frozen: true, hidden: true, freezeState: { status: 'stale' as const } };
        const { unmount } = renderWithTooltip(<TrackHeader track={stale} isSelected={false} />);
        for (const mark of [
            screen.getByRole('img', { name: 'Frozen' }),
            screen.getByRole('img', { name: 'Freeze out of date' }),
            screen.getByTestId('track-hidden-badge'),
        ]) {
            expect(mark.querySelector('svg')).toBeInTheDocument();
        }
        unmount();

        renderWithTooltip(
            <TrackHeader track={{ ...mockTrack, freezeState: { status: 'error' } }} isSelected={false} />
        );
        expect(screen.getByTestId('track-freeze-error-badge').querySelector('svg')).toBeInTheDocument();
    });

    it('stands a colour strip down the whole height of a channel row', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);

        const strip = getHeader('Test Track').querySelector('.track-row-strip');

        expect(strip).toHaveAttribute('aria-hidden', 'true');
        expect(strip).toHaveClass('w-0.5', 'self-stretch');
    });

    it.each([
        ['channel', mockTrack, 'Test Track', 2],
        ['folder', mockFolderTrack, 'Folder Track', 1],
    ])('draws More on a selected %s row where the pointer cannot hover, and only there', (_row, track, name, rules) => {
        const drawing = stylesheetRules().filter(
            (rule) =>
                rule.conditional.includes('@media (hover: none)') &&
                rule.selector.endsWith('[data-more]') &&
                rule.declarations.some(({ property, value }) => property === 'opacity' && value === '1') &&
                rule.declarations.some(({ property, value }) => property === 'width' && value === '1.25rem')
        );
        const drawnFor = (selected: boolean) => {
            const { unmount } = renderWithTooltip(<TrackHeader track={track} isSelected={selected} />);
            const more = within(getHeader(name)).getByRole('button', { name: `More actions for ${name}` });
            const count = drawing.filter((rule) => more.closest('[data-more]')!.matches(rule.selector)).length;
            unmount();
            return count;
        };

        expect(drawnFor(true)).toBe(rules);
        expect(drawnFor(false)).toBe(0);
    });

    it('should render folder track differently', () => {
        renderWithTooltip(<TrackHeader track={mockFolderTrack} isSelected={false} />);
        expect(screen.getByRole('button', { name: 'Collapse folder Folder Track' })).toBeInTheDocument();
    });

    it('offers the track height handle on an ordinary track but not on a folder row', () => {
        const { unmount } = renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(screen.getByTestId('resize-handle')).toBeInTheDocument();
        unmount();

        renderWithTooltip(<TrackHeader track={mockFolderTrack} isSelected={false} />);
        expect(screen.queryByTestId('resize-handle')).not.toBeInTheDocument();
    });

    it('scales the actual header bounds on a local preference change and keeps folders fixed', () => {
        const previousMode = preferencesStore.value?.trackHeight ?? 'normal';
        const tallerTrack = { ...mockTrack, id: 'taller', name: 'Taller Track', height: 80 };
        try {
            setTrackHeight('normal');
            renderWithTooltip(
                <>
                    <TrackHeader track={mockTrack} isSelected={false} />
                    <TrackHeader track={tallerTrack} isSelected={false} />
                    <TrackHeader track={mockFolderTrack} isSelected={false} />
                </>
            );
            const readHeights = () =>
                ['Test Track', 'Taller Track', 'Folder Track'].map((name) => getHeader(name).style.height);

            expect(readHeights()).toEqual(['64px', '80px', '27px']);
            act(() => setTrackHeight('large'));
            expect(readHeights()).toEqual(['96px', '120px', '27px']);
            act(() => setTrackHeight('compact'));
            expect(readHeights()).toEqual(['40px', '50px', '27px']);
            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(tallerTrack.height).toBe(80);
        } finally {
            act(() => setTrackHeight(previousMode));
        }
    });

    it('should toggle folder collapse', () => {
        renderWithTooltip(<TrackHeader track={mockFolderTrack} isSelected={false} />);
        const collapseButton = screen.getByRole('button', { name: 'Collapse folder Folder Track' });
        fireEvent.click(collapseButton);
        expect(toggleFolderCollapse).toHaveBeenCalledWith('folder1');
    });

    it('should show frozen indicator when frozen', () => {
        const frozenTrack = { ...mockTrack, frozen: true };
        renderWithTooltip(<TrackHeader track={frozenTrack} isSelected={false} />);
        expect(screen.getByRole('img', { name: 'Frozen' })).toBeInTheDocument();
    });

    it.each(['audio', 'midi', 'bus', 'master', 'folder'] as const)(
        'shows a stored freeze error on a %s track and clears it on transition',
        (kind) => {
            const track = {
                ...mockTrack,
                kind,
                frozen: true,
                freezeState: { status: 'error' as const, errorMessage: 'Renderer ran out of memory' },
            };
            const { rerender } = renderWithTooltip(<TrackHeader track={track} isSelected={false} />);
            expect(
                screen.getByRole('button', { name: 'Freeze error: Renderer ran out of memory' })
            ).toBeInTheDocument();
            expect(screen.getByTestId('track-freeze-error-badge')).not.toHaveTextContent('ERROR');
            expect(screen.queryByTestId('track-frozen-badge')).not.toBeInTheDocument();

            rerender(
                <TooltipProvider>
                    <TrackHeader track={{ ...track, freezeState: { status: 'unfrozen' } }} isSelected={false} />
                </TooltipProvider>
            );
            expect(screen.queryByTestId('track-freeze-error-badge')).not.toBeInTheDocument();
        }
    );

    it('outlines the focused freeze error in the one outline colour', () => {
        renderWithTooltip(
            <TrackHeader track={{ ...mockTrack, freezeState: { status: 'error' } }} isSelected={false} />
        );

        const badge = screen.getByRole('button', { name: 'Freeze error: Freeze failed. Try again.' });

        expect(badge).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-ring');
        expect(badge).not.toHaveClass('focus-visible:ring-state-danger');
    });

    it('uses a fallback for a freeze error without a reason', () => {
        renderWithTooltip(
            <TrackHeader track={{ ...mockTrack, freezeState: { status: 'error' } }} isSelected={false} />
        );
        expect(screen.getByRole('button', { name: 'Freeze error: Freeze failed. Try again.' })).toBeInTheDocument();
    });

    it.each(['unfrozen', 'freezing', 'frozen', 'stale'] as const)(
        'does not show a freeze error in the %s state',
        (status) => {
            renderWithTooltip(<TrackHeader track={{ ...mockTrack, freezeState: { status } }} isSelected={false} />);
            expect(screen.queryByTestId('track-freeze-error-badge')).not.toBeInTheDocument();
        }
    );

    it.each(['focus', 'pointer'] as const)('reveals the full freeze error on %s', async (interaction) => {
        const track = { ...mockFolderTrack, freezeState: { status: 'error' as const, errorMessage: 'Render failed' } };
        render(
            <TooltipProvider delayDuration={0}>
                <TrackHeader track={track} isSelected={false} />
            </TooltipProvider>
        );
        const badge = screen.getByRole('button', { name: 'Freeze error: Render failed' });
        if (interaction === 'focus') {
            fireEvent.focus(badge);
        } else {
            fireEvent.pointerMove(badge, { pointerType: 'mouse' });
        }
        expect(await screen.findByRole('tooltip')).toHaveTextContent('Render failed');
    });

    it.each(['audio', 'midi'] as const)('keeps the input choice out of a selected %s row', (kind) => {
        renderWithTooltip(<TrackHeader track={{ ...mockTrack, kind }} isSelected={true} />);
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Input monitoring for Test Track: Auto')).toBeInTheDocument();
    });

    it.each([
        ['an armed track', { armed: true }, ['Disarm Test Track']],
        ['monitoring on', { inputMonitoring: 'on' as const }, ['Input monitoring for Test Track: On']],
        ['shown variation lanes', { showVariationLanes: true }, ['Variation lanes for Test Track']],
        ['monitoring off', { inputMonitoring: 'off' as const }, []],
        ['nothing switched on', {}, []],
    ])('keeps only what is switched on drawn at rest for %s', (_case, overrides, switchedOn) => {
        renderWithTooltip(<TrackHeader track={{ ...mockTrack, ...overrides }} isSelected={false} />);

        const drawnAtRest = screen
            .getAllByRole('button')
            .filter((button) => button.closest('[data-rest="shown"]') !== null)
            .map((button) => button.getAttribute('aria-label'));

        expect(drawnAtRest).toEqual(switchedOn);
    });

    it('lays the row out as name, secondary controls, mute, solo and meter', () => {
        renderWithTooltip(<TrackHeader track={{ ...mockTrack, showVariationLanes: true }} isSelected={false} />);
        const inOrder = [
            screen.getByText('Test Track'),
            screen.getByRole('button', { name: 'Variation lanes for Test Track' }),
            screen.getByRole('button', { name: 'Input monitoring for Test Track: Auto' }),
            screen.getByRole('button', { name: 'Arm Test Track' }),
            screen.getByRole('button', { name: 'More actions for Test Track' }),
            screen.getByRole('button', { name: 'Mute Test Track' }),
            screen.getByRole('button', { name: 'Solo Test Track' }),
            screen.getByTestId('level-indicator'),
        ];

        const positions = inOrder.slice(1).map((next, index) => inOrder[index]?.compareDocumentPosition(next));
        expect(positions).toEqual(Array(inOrder.length - 1).fill(Node.DOCUMENT_POSITION_FOLLOWING));
    });

    it('keeps a freeze error badge between the name and the keys in the tab order', () => {
        const failed = { ...mockTrack, freezeState: { status: 'error' as const, errorMessage: 'Disk full' } };
        renderWithTooltip(<TrackHeader track={failed} isSelected={false} />);

        const stops = within(getHeader('Test Track'))
            .getAllByRole('button')
            .map((button) => button.getAttribute('aria-label'));

        expect(stops).toEqual([
            'Freeze error: Disk full',
            'Input monitoring for Test Track: Auto',
            'Arm Test Track',
            'More actions for Test Track',
            'Mute Test Track',
            'Solo Test Track',
        ]);
    });

    it('asks for the row menu at the More button', () => {
        const { container } = renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        const more = screen.getByRole('button', { name: 'More actions for Test Track' });
        vi.spyOn(more, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 70, 20, 20));
        const asked: [number, number][] = [];
        container.addEventListener('contextmenu', (event) => asked.push([event.clientX, event.clientY]));

        fireEvent.click(more);

        expect(asked).toEqual([[40, 90]]);
    });

    it('should render level indicator', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(screen.getByTestId('level-indicator')).toBeInTheDocument();
    });

    it('should render resize handle', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(screen.getByTestId('resize-handle')).toBeInTheDocument();
    });

    it('should cycle input monitoring on click', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        const monitorButton = screen.getByLabelText('Input monitoring for Test Track: Auto');
        fireEvent.click(monitorButton);
        expect(setInputMonitoring).toHaveBeenCalledWith('track1', 'on');
    });

    it('cycles input monitoring from on to off', () => {
        const track = { ...mockTrack, inputMonitoring: 'on' as const };
        renderWithTooltip(<TrackHeader track={track} isSelected={false} />);
        fireEvent.click(screen.getByLabelText('Input monitoring for Test Track: On'));
        expect(setInputMonitoring).toHaveBeenCalledWith('track1', 'off');
    });

    it('toggles the mute state on click', async () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        fireEvent.click(screen.getByLabelText(/Mute/));
        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'muteTrack', payload: { trackId: 'track1', muted: true, expectedMuted: false } },
            expect.objectContaining({
                skipUndo: true,
                shouldExecute: expect.any(Function),
                shouldCommit: expect.any(Function),
                onCommitted: expect.any(Function),
            })
        );
    });

    it('solos exclusively on a plain click', async () => {
        const { soloTrackExclusive } = await import('../../../useCases/toggleTrackState/soloTrackExclusive');
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        fireEvent.click(screen.getByLabelText(/Solo/));
        expect(soloTrackExclusive).toHaveBeenCalledWith('track1');
    });

    it('solos additively on a meta-modified click', async () => {
        const { soloTrack } = await import('../../../useCases/toggleTrackState/soloTrack');
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        fireEvent.click(screen.getByLabelText(/Solo/), { metaKey: true });
        expect(soloTrack).toHaveBeenCalledWith('track1', true);
    });

    it.each([
        ['channel', mockTrack],
        ['folder', mockFolderTrack],
    ])('renders the freeze progress bar in a freezing %s row', (_row, track) => {
        const freezingTrack = {
            ...track,
            freezeState: { status: 'freezing' as const, renderProgress: 0.5 },
        };
        renderWithTooltip(<TrackHeader track={freezingTrack} isSelected={false} />);
        expect(screen.getByTestId('track-freezing-badge')).toHaveTextContent('Freezing');
    });

    it.each([
        ['channel', mockTrack],
        ['folder', mockFolderTrack],
    ])('renders the stale badge in a frozen %s row whose content changed', (_row, track) => {
        const staleTrack = {
            ...track,
            frozen: true,
            freezeState: { status: 'stale' as const },
        };
        renderWithTooltip(<TrackHeader track={staleTrack} isSelected={false} />);
        expect(screen.getByRole('img', { name: 'Frozen' })).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'Freeze out of date' })).toBeInTheDocument();
    });

    it('toggles variation lanes on click', async () => {
        const { toggleVariationLanes } = await import('../../../useCases/toggleTrackState/toggleVariationLanes');
        renderWithTooltip(<TrackHeader track={{ ...mockTrack, showVariationLanes: true }} isSelected={false} />);
        fireEvent.click(screen.getByLabelText('Variation lanes for Test Track'));
        expect(toggleVariationLanes).toHaveBeenCalledWith('track1');
    });

    it('draws the variation lanes key, pressed, only while the lanes are shown', () => {
        expect(mockTrack).not.toHaveProperty('showVariationLanes');
        renderWithTooltip(
            <>
                <TrackHeader track={mockTrack} isSelected={false} />
                <TrackHeader
                    track={{ ...mockTrack, id: 'closed', name: 'Closed', showVariationLanes: false }}
                    isSelected={false}
                />
                <TrackHeader
                    track={{ ...mockTrack, id: 'open', name: 'Open', showVariationLanes: true }}
                    isSelected={false}
                />
            </>
        );

        expect(screen.queryByRole('button', { name: 'Variation lanes for Test Track' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Variation lanes for Closed' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Variation lanes for Open' })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
    });

    it.each(['audio', 'midi', 'bus', 'master'] as const)('draws no kind icon in a %s row', (kind) => {
        const { container } = renderWithTooltip(<TrackHeader track={{ ...mockTrack, kind }} isSelected={false} />);

        expect(
            container.querySelector('.lucide-music, .lucide-audio-lines, .lucide-radio, .lucide-monitor')
        ).toBeNull();
    });

    it('carries the track colour as chosen for the edge strip and the wash', () => {
        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={true} />);

        expect(getHeader('Test Track').style.getPropertyValue('--track-color')).toBe('#ff0000');
    });

    // With no property the stylesheet's own fallback colours the strip and the wash.
    it.each([
        ['Test Track', { ...mockTrack, color: 'not a colour' }],
        ['Folder Track', { ...mockFolderTrack, color: 'oklch(broken)' }],
    ])('sets no track colour on the %s row when its colour cannot be read', (name, track) => {
        renderWithTooltip(<TrackHeader track={track} isSelected={true} />);

        expect(getHeader(name).style.getPropertyValue('--track-color')).toBe('');
    });

    const padHost = { id: 'd1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} };

    it.each([true, false])('says in the row of a folder with a live strip whether it is muted: %s', (muted) => {
        renderWithTooltip(<TrackHeader track={{ ...mockFolderTrack, devices: [padHost], muted }} isSelected={false} />);

        const row = getHeader('Folder Track');
        expect(within(row).queryByText('Muted') !== null).toBe(muted);
        expect(row.querySelector('.lucide-volume-x') !== null).toBe(muted);
        // A pointer resting on the sign reads the word.
        expect(within(row).queryByTitle('Muted') !== null).toBe(muted);
    });

    it('says nothing of the mute of a folder with no live strip, which silences nothing', () => {
        renderWithTooltip(<TrackHeader track={{ ...mockFolderTrack, muted: true }} isSelected={false} />);

        expect(within(getHeader('Folder Track')).queryByText('Muted')).toBeNull();
    });

    it('names the variation and monitoring buttons of two tracks after their own track', () => {
        const otherTrack = { ...mockTrack, id: 'track2', name: 'Second Track' };
        renderWithTooltip(
            <>
                <TrackHeader track={{ ...mockTrack, showVariationLanes: true }} isSelected={false} />
                <TrackHeader track={{ ...otherTrack, showVariationLanes: true }} isSelected={false} />
            </>
        );
        expect(screen.getByRole('button', { name: 'Variation lanes for Test Track' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Variation lanes for Second Track' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Input monitoring for Test Track: Auto' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Input monitoring for Second Track: Auto' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Toggle variation lanes' })).toBeNull();
    });

    it('names each track height separator after its own track', () => {
        const otherTrack = { ...mockTrack, id: 'track2', name: 'Second Track' };
        resizeHandle.renderReal = true;
        try {
            renderWithTooltip(
                <>
                    <TrackHeader track={mockTrack} isSelected={false} />
                    <TrackHeader track={otherTrack} isSelected={false} />
                </>
            );
            const first = screen.getByRole('separator', { name: 'Resize Test Track height' });
            const second = screen.getByRole('separator', { name: 'Resize Second Track height' });
            expect(first).not.toBe(second);
        } finally {
            resizeHandle.renderReal = false;
        }
    });

    it.each([
        ['two direct children and a grandchild', ['folder1', 'folder1', 'sub'], '2', '2 tracks'],
        ['one child', ['folder1'], '1', '1 track'],
        ['no children', [], '0', '0 tracks'],
    ] as const)('counts the direct children of a folder with %s', (_case, parents, shown, spoken) => {
        const children = parents.map((parentId, index) =>
            TrackDummy.create({ id: index === 1 ? 'sub' : `child-${index}`, kind: 'audio', parentId })
        );
        trackStore.set({ ...defaultTrackState, tracks: [mockFolderTrack, ...children] });

        renderWithTooltip(<TrackHeader track={mockFolderTrack} isSelected={false} />);

        expect(screen.getByText(shown)).toHaveAttribute('aria-hidden', 'true');
        expect(screen.getByText(spoken)).toBeInTheDocument();
        trackStore.set(defaultTrackState);
    });

    it('draws a folder row as its name in its own case behind a single chevron', () => {
        const drumFolder = {
            ...mockFolderTrack,
            name: 'Drum Bus',
            devices: [{ id: 'd1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
        };
        const { container } = renderWithTooltip(<TrackHeader track={drumFolder} isSelected={false} />);

        expect(screen.getByText('Drum Bus')).not.toHaveClass('uppercase');
        const drawnAtRest = Array.from(container.querySelectorAll('svg')).filter(
            (glyph) => glyph.closest('[data-rest="hidden"]') === null
        );
        expect(drawnAtRest).toHaveLength(1);
    });

    it('keeps the menu button of a folder row away at rest', () => {
        renderWithTooltip(<TrackHeader track={mockFolderTrack} isSelected={false} />);
        const more = within(getHeader('Folder Track')).getByRole('button', { name: 'More actions for Folder Track' });
        // The stylesheet draws this place for the hovered, focused and, on touch, selected row.
        const place = more.closest('[data-rest]');
        expect(place).toHaveAttribute('data-rest', 'hidden');
        expect(place).toHaveAttribute('data-more', 'true');
    });

    describe('a folder inside folders', () => {
        const folder = (id: string, parentId: string | null) =>
            TrackDummy.create({ id, name: `Folder ${id}`, kind: 'folder', parentId });
        const chain = [folder('a', null), folder('b', 'a'), folder('c', 'b'), folder('d', 'c'), folder('e', 'd')];

        afterEach(() => trackStore.set(defaultTrackState));

        it.each([
            ['a', ''],
            ['b', '24px'],
            ['c', '36px'],
            ['d', '48px'],
            ['e', '48px'],
        ])('moves folder %s in 12px a level, three levels at most', (id, padding) => {
            trackStore.set({ ...defaultTrackState, tracks: chain });
            const track = chain.find((candidate) => candidate.id === id)!;

            renderWithTooltip(<TrackHeader track={track} isSelected={false} />);

            expect(getHeader(`Folder ${id}`).style.paddingLeft).toBe(padding);
        });

        it('counts a parent cycle once round', () => {
            const looped = [folder('a', 'b'), folder('b', 'a')];
            trackStore.set({ ...defaultTrackState, tracks: looped });

            renderWithTooltip(<TrackHeader track={looped[0]!} isSelected={false} />);

            expect(getHeader('Folder a').style.paddingLeft).toBe('24px');
        });

        it('leaves a track inside a folder where it was', () => {
            const child = TrackDummy.create({ id: 'child', name: 'Child', kind: 'audio', parentId: 'b' });
            trackStore.set({ ...defaultTrackState, tracks: [...chain, child] });

            renderWithTooltip(<TrackHeader track={child} isSelected={false} />);

            expect(getHeader('Child').style.paddingLeft).toBe('');
        });
    });

    it('gives a selected folder row the selection wash in the folder colour', () => {
        const { unmount } = renderWithTooltip(<TrackHeader track={mockFolderTrack} isSelected={false} />);
        expect(getHeader('Folder Track')).not.toHaveAttribute('data-selected');
        unmount();

        renderWithTooltip(<TrackHeader track={mockFolderTrack} isSelected={true} />);
        const row = getHeader('Folder Track');
        expect(row).toHaveAttribute('data-selected', 'true');
        expect(row.style.getPropertyValue('--track-color')).toBe('#00ff00');
    });

    it.each([
        ['channel', mockTrack, 'Test Track'],
        ['folder', mockFolderTrack, 'Folder Track'],
    ] as const)('gives only a selected %s header the forced-colours mark', (_variant, track, name) => {
        const { unmount } = renderWithTooltip(<TrackHeader track={track} isSelected={false} />);
        expect(getHeader(name)).not.toHaveClass('daw-forced-on');
        unmount();

        renderWithTooltip(<TrackHeader track={track} isSelected={true} />);
        expect(getHeader(name)).toHaveClass('daw-forced-on');
    });

    it('names a channel row as the group its track name takes its hover and selected tone from', () => {
        const { unmount } = renderWithTooltip(<TrackHeader track={mockTrack} isSelected={false} />);
        expect(getHeader('Test Track')).toHaveClass('group/track-row');
        expect(getHeader('Test Track')).not.toHaveAttribute('data-selected');
        unmount();

        renderWithTooltip(<TrackHeader track={mockTrack} isSelected={true} />);
        expect(getHeader('Test Track')).toHaveClass('group/track-row');
        expect(getHeader('Test Track')).toHaveAttribute('data-selected', 'true');
    });

    it('renders a drum-machine folder like any other folder', () => {
        const drumFolder = {
            ...mockFolderTrack,
            devices: [{ id: 'd1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
        };
        renderWithTooltip(<TrackHeader track={drumFolder} isSelected={false} />);
        // collapsed=false renders the collapse (down-chevron) affordance.
        expect(screen.getByLabelText('Collapse folder Folder Track')).toBeInTheDocument();
    });

    it('renders the expand affordance when a folder is collapsed', () => {
        const collapsedFolder = { ...mockFolderTrack, collapsed: true };
        renderWithTooltip(<TrackHeader track={collapsedFolder} isSelected={false} />);
        expect(screen.getByLabelText('Expand folder Folder Track')).toBeInTheDocument();
    });

    it('omits the input monitoring button for a bus track', () => {
        const busTrack = { ...mockTrack, kind: 'bus' as const };
        renderWithTooltip(<TrackHeader track={busTrack} isSelected={true} />);
        expect(screen.queryByLabelText('Input monitoring for Test Track: Auto')).not.toBeInTheDocument();
    });
});
