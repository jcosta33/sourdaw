import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { selectTrackRevealingHidden } from '#/modules/Arrangement/useCases';
import { executeAppAction } from '#/modules/Command/useCases';

import { useTracks } from '../../hooks/useTracks';
import { RoutingMatrix } from '../RoutingMatrix';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    selectTrackRevealingHidden: vi.fn(),
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: vi.fn(),
}));

type Send = { busId: string; level: number; preFader: boolean };
type TrackFixture = {
    id: string;
    name: string;
    kind: 'audio' | 'midi' | 'bus' | 'folder' | 'master';
    color: string;
    sends: Send[];
    outputId: string;
    parentId: string | null;
    hidden: boolean;
    collapsed: boolean;
};

const track = (over: Partial<TrackFixture> & Pick<TrackFixture, 'id' | 'name' | 'kind'>): TrackFixture => ({
    color: '#888',
    sends: [],
    outputId: 'master',
    parentId: null,
    hidden: false,
    collapsed: false,
    ...over,
});

const findMarks = (mark: string, lineId: string): Element[] =>
    Array.from(document.querySelectorAll(`[data-mark="${mark}"][data-line="${lineId}"]`));

const findOutputRow = (lineId: string): string | null | undefined =>
    findMarks('output', lineId)[0]?.getAttribute('data-row');

const kit = (levels: [number, number]): TrackFixture[] => [
    track({ id: 'kit', name: 'Kit', kind: 'folder', collapsed: true }),
    track({
        id: 'clap',
        name: 'Clap',
        kind: 'audio',
        parentId: 'kit',
        outputId: 'kit',
        sends: [{ busId: 'bus-1', level: levels[0], preFader: false }],
    }),
    track({
        id: 'hat',
        name: 'Hat',
        kind: 'audio',
        parentId: 'kit',
        outputId: 'kit',
        sends: [{ busId: 'bus-1', level: levels[1], preFader: false }],
    }),
    track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
];

const mockTracks = (tracks: TrackFixture[]): void => {
    vi.mocked(useTracks).mockReturnValue({ tracks, selectedTrackId: null });
};

/**
 * Gives every element this height, reports it to whoever observes its size, lists what was observed and
 * reports it again on request.
 */
const stubPanelHeight = (height: number): { observed: Element[]; reportAgain: () => void } => {
    const observed: Element[] = [];
    const reports: (() => void)[] = [];
    class ImmediateResizeObserver {
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
            this.callback = callback;
        }
        observe(target: Element): void {
            observed.push(target);
            reports.push(() => this.callback([], this));
            this.callback([], this);
        }
        unobserve(): void {}
        disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', ImmediateResizeObserver);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(930);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(height);

    const reportAgain = (): void => {
        for (const report of reports) {
            report();
        }
    };

    return { observed, reportAgain };
};

/** Three columns and ten buses, taller than a 200 high panel. */
const tallProject = (columnCount = 3): TrackFixture[] => [
    ...Array.from({ length: columnCount }, (_, position) =>
        track({ id: `src-${String(position)}`, name: `Source ${String(position)}`, kind: 'audio' })
    ),
    ...Array.from({ length: 10 }, (_, position) =>
        track({ id: `bus-${String(position)}`, name: `Bus ${String(position)}`, kind: 'bus' })
    ),
];

/** The box is 930 wide; the scroller is `scrollerWidth()` wide inside its vertical bar. */
const stubScrollerWidth = (scrollerWidth: () => number): void => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
        return this.classList.contains('overflow-auto') ? scrollerWidth() : 930;
    });
};

/** The right edge of a place on the first bus line, which is the rightmost one. */
const getRightmostEdge = (): number => {
    const { style } = screen.getByRole('button', { name: 'Connect send Bus 0 → Bus 1' });
    return Number.parseFloat(style.left) + Number.parseFloat(style.width);
};

const getScroller = (): HTMLElement | null =>
    screen.getByRole('region', { name: 'Routing matrix' }).querySelector<HTMLElement>('.overflow-auto');

const getVerticalBox = (name: string): { top: number; height: number; bottom: number } => {
    const { style } = screen.getByRole('button', { name });
    const top = Number.parseFloat(style.top);
    const height = Number.parseFloat(style.height);
    return { top, height, bottom: top + height };
};

describe('RoutingMatrix', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(executeAppAction).mockResolvedValue(undefined);
        mockTracks([
            track({ id: 'src-1', name: 'Kick', kind: 'audio' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('names each bus rail and the Master bar, leaving out a folder that takes no output', () => {
        mockTracks([
            track({ id: 'src-1', name: 'Kick', kind: 'audio' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
            track({ id: 'folder-1', name: 'Group Folder', kind: 'folder' }),
        ]);

        render(<RoutingMatrix />);

        expect(screen.getByText('Drum Bus')).toBeInTheDocument();
        expect(screen.getByText('Master')).toBeInTheDocument();
        expect(screen.queryByText('Group Folder')).not.toBeInTheDocument();
    });

    it('includes bus tracks as sources so bus sends are routable', () => {
        mockTracks([
            track({
                id: 'bus-1',
                name: 'Drum Bus',
                kind: 'bus',
                sends: [{ busId: 'bus-2', level: 0.5, preFader: false }],
            }),
            track({ id: 'bus-2', name: 'Reverb Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        // The send FROM the Drum Bus TO the Reverb Bus proves buses are sources.
        expect(screen.getByRole('button', { name: 'Disconnect send Drum Bus → Reverb Bus' })).toBeInTheDocument();
    });

    it('does not draw an open folder that takes no output', () => {
        mockTracks([
            track({ id: 'folder-1', name: 'Group Folder', kind: 'folder' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        expect(screen.queryByText('Group Folder')).not.toBeInTheDocument();
    });

    it('reflects a real, non-unity send from the track read-model as a connected send cell', () => {
        mockTracks([
            track({
                id: 'src-1',
                name: 'Kick',
                kind: 'audio',
                sends: [{ busId: 'bus-1', level: 0.6, preFader: false }],
            }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        const cell = screen.getByRole('button', { name: 'Disconnect send Kick → Drum Bus' });
        expect(cell).toHaveAttribute('title', 'Send -4.4 dB, click to remove');
        expect(cell).not.toBeDisabled();
        expect(findMarks('send', 'src-1')).toHaveLength(1);
    });

    it('dispatches one addSend action at unit level when a disconnected send cell is clicked', () => {
        render(<RoutingMatrix />);

        fireEvent.click(screen.getByRole('button', { name: 'Connect send Kick → Drum Bus' }));

        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'addSend',
            payload: { trackId: 'src-1', busId: 'bus-1', level: 1 },
        });
    });

    it('raises an existing silent send with setSend instead of adding a duplicate when connect is clicked', () => {
        mockTracks([
            track({
                id: 'src-1',
                name: 'Kick',
                kind: 'audio',
                sends: [{ busId: 'bus-1', level: 0, preFader: true }],
            }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);
        render(<RoutingMatrix />);

        fireEvent.click(screen.getByRole('button', { name: 'Connect send Kick → Drum Bus' }));

        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSend',
            payload: { trackId: 'src-1', busId: 'bus-1', level: 1, expectedLevel: 0, expectedPreFader: true },
        });
    });

    it('removes a tuned send on disconnect and re-creates it fresh on reconnect (explicit round-trip)', () => {
        // Disconnect is an explicit removal, not a level-0 write, so a matrix
        // round-trip does not silently keep a muted phantom send around.
        mockTracks([
            track({
                id: 'src-1',
                name: 'Kick',
                kind: 'audio',
                sends: [{ busId: 'bus-1', level: 0.6, preFader: false }],
            }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);
        const { rerender } = render(<RoutingMatrix />);

        fireEvent.click(screen.getByRole('button', { name: 'Disconnect send Kick → Drum Bus' }));
        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'removeSend',
            payload: { trackId: 'src-1', busId: 'bus-1', expectedLevel: 0.6, expectedPreFader: false },
        });
        vi.mocked(executeAppAction).mockClear();

        // After the store drops the send, the cell is a fresh route-on at unity.
        mockTracks([
            track({ id: 'src-1', name: 'Kick', kind: 'audio' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);
        rerender(<RoutingMatrix />);

        fireEvent.click(screen.getByRole('button', { name: 'Connect send Kick → Drum Bus' }));
        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'addSend',
            payload: { trackId: 'src-1', busId: 'bus-1', level: 1 },
        });
    });

    it('renders an output edge distinctly and does not stack a send where the output already routes', () => {
        // Kick's OUTPUT routes to Drum Bus. The crossing must show the output dot
        // rather than a send block, be read-only, and never let a click add a
        // second, duplicate signal path via setSend.
        mockTracks([
            track({
                id: 'src-1',
                name: 'Kick',
                kind: 'audio',
                outputId: 'bus-1',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
            }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        const outputCell = screen.getByRole('button', { name: 'Kick output routed to Drum Bus' });
        expect(findOutputRow('src-1')).toBe('bus-1');
        expect(findMarks('send', 'src-1')).toHaveLength(0);
        expect(findMarks('output-on-send', 'src-1')).toHaveLength(0);
        expect(outputCell).toHaveAttribute(
            'title',
            'Track output — routes to Drum Bus (change in the mixer I/O section)'
        );
        expect(outputCell).toBeDisabled();

        fireEvent.click(outputCell);
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('dispatches one undoable setTrackOutput action when a non-master output cell is clicked', () => {
        mockTracks([
            track({ id: 'src-1', name: 'Kick', kind: 'audio', outputId: 'bus-1' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        fireEvent.click(screen.getByRole('button', { name: 'Route Kick output to Master' }));

        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setTrackOutput',
            payload: { trackId: 'src-1', outputId: 'master', expectedOutputId: 'bus-1' },
        });
    });

    it('ends a line on the Master bar and disables that place when already routed to master', () => {
        render(<RoutingMatrix />);

        const masterCell = screen.getByRole('button', { name: 'Kick output routed to Master' });
        expect(masterCell).toBeDisabled();
        expect(findOutputRow('src-1')).toBe('master');
    });

    it('puts no control where a bus meets its own rail', () => {
        mockTracks([
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
            track({ id: 'bus-2', name: 'Reverb Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        expect(screen.queryByRole('button', { name: /Drum Bus → Drum Bus/ })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Connect send Drum Bus → Reverb Bus' })).toBeEnabled();
    });

    // FX-2: the guard in setSend rejects loop-closing edges, so the cell must
    // not present itself as an ordinary connect target that quietly no-ops.
    it('disables a send cell whose destination already routes back to the source', () => {
        // Reverb Bus outputs into Drum Bus, so Drum Bus → Reverb Bus is a loop.
        mockTracks([
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
            track({ id: 'bus-2', name: 'Reverb Bus', kind: 'bus', outputId: 'bus-1' }),
        ]);

        render(<RoutingMatrix />);

        expect(screen.queryByRole('button', { name: 'Connect send Drum Bus → Reverb Bus' })).not.toBeInTheDocument();
        const blocked = screen.getByRole('button', {
            name: 'Cannot send Drum Bus → Reverb Bus: would create a feedback loop',
        });
        expect(blocked).toBeDisabled();

        fireEvent.click(blocked);
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('still offers the send cell for a source the destination does not reach', () => {
        mockTracks([
            track({ id: 'src-1', name: 'Kick', kind: 'audio' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
            track({ id: 'bus-2', name: 'Reverb Bus', kind: 'bus', outputId: 'bus-1' }),
        ]);

        render(<RoutingMatrix />);

        // Reverb Bus routes to Drum Bus, never back to Kick, so this is a DAG edge.
        const connect = screen.getByRole('button', { name: 'Connect send Kick → Reverb Bus' });
        expect(connect).toBeEnabled();

        fireEvent.click(connect);
        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'addSend',
            payload: { trackId: 'src-1', busId: 'bus-2', level: 1 },
        });
    });

    it('draws a closed folder as one column whose sends a press cannot change', () => {
        mockTracks(kit([0.5, 0.5]));

        render(<RoutingMatrix />);

        expect(screen.getByRole('button', { name: 'Kit, 2 column, select track' })).toBeInTheDocument();
        expect(document.querySelectorAll('[data-mark="column"]')).toHaveLength(1);
        expect(screen.queryByRole('button', { name: /Clap|Hat/ })).not.toBeInTheDocument();
        expect(findMarks('send', 'kit')).toHaveLength(1);
        expect(findMarks('several-levels', 'kit')).toHaveLength(0);
        expect(findOutputRow('kit')).toBe('master');

        const title = 'Send -6.0 dB. Open the folder to change its sends';
        const inert = screen.getByRole('button', { name: `Kit → Drum Bus: ${title}` });
        expect(inert).toBeDisabled();
        expect(inert).toHaveAttribute('title', title);
        fireEvent.click(inert);
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('lists the sending tracks of a bundle loudest first when their levels differ', () => {
        mockTracks([...kit([0.25, 0.5]), track({ id: 'snare', name: 'Snare', kind: 'audio', parentId: 'kit' })]);

        render(<RoutingMatrix />);

        const title = 'Several levels: Hat -6.0 dB, Clap -12.0 dB. Open the folder to change its sends';
        const inert = screen.getByRole('button', { name: `Kit → Drum Bus: ${title}` });
        expect(inert).toBeDisabled();
        expect(inert).toHaveAttribute('title', title);
        fireEvent.click(inert);
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('says only how to change the sends on a rail no bundled track sends to', () => {
        mockTracks([...kit([0.5, 0.5]), track({ id: 'bus-2', name: 'Reverb Bus', kind: 'bus' })]);

        render(<RoutingMatrix />);

        const title = 'Open the folder to change its sends';
        const inert = screen.getByRole('button', { name: `Kit → Reverb Bus: ${title}` });
        expect(inert).toBeDisabled();
        expect(inert).toHaveAttribute('title', title);
        fireEvent.click(inert);
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('names the rail a closed folder outputs to as its output', () => {
        mockTracks([
            track({ id: 'kit', name: 'Kit', kind: 'folder', collapsed: true, outputId: 'bus-1' }),
            track({ id: 'clap', name: 'Clap', kind: 'audio', parentId: 'kit', outputId: 'kit' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        const output = screen.getByRole('button', { name: 'Kit output routed to Drum Bus' });
        expect(output).toBeDisabled();
        fireEvent.click(output);
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it.each([
        ['one of its tracks sends', [0.5, 0], 'Send -6.0 dB from Clap only'],
        ['its tracks send at several levels', [0.25, 0.5], 'Several levels: Hat -6.0 dB, Clap -12.0 dB'],
    ] as const)('shows the send of a closed folder to its own output bus when %s', (_, levels, sent) => {
        const [clapLevel, hatLevel] = levels;
        mockTracks([
            track({ id: 'kit', name: 'Kit', kind: 'folder', collapsed: true, outputId: 'bus-1' }),
            track({
                id: 'clap',
                name: 'Clap',
                kind: 'audio',
                parentId: 'kit',
                outputId: 'kit',
                sends: [{ busId: 'bus-1', level: clapLevel, preFader: false }],
            }),
            track({
                id: 'hat',
                name: 'Hat',
                kind: 'audio',
                parentId: 'kit',
                outputId: 'kit',
                sends: [{ busId: 'bus-1', level: hatLevel, preFader: false }],
            }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        const held = `${sent}. Open the folder to change its sends`;
        const place = screen.getByRole('button', { name: `Kit output routed to Drum Bus. ${held}` });
        expect(place).toHaveAttribute(
            'title',
            `Track output — routes to Drum Bus (change in the mixer I/O section). ${held}`
        );
        expect(place).toBeDisabled();
        fireEvent.click(place);
        expect(executeAppAction).not.toHaveBeenCalled();
        expect(findMarks('send', 'kit')).toHaveLength(1);
        expect(findMarks('several-levels', 'kit')).toHaveLength(1);
        expect(findMarks('output-on-send', 'kit')).toHaveLength(1);
    });

    it('says only where a closed folder outputs when none of its tracks sends there', () => {
        mockTracks([
            track({ id: 'kit', name: 'Kit', kind: 'folder', collapsed: true, outputId: 'bus-1' }),
            track({ id: 'clap', name: 'Clap', kind: 'audio', parentId: 'kit', outputId: 'kit' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        const place = screen.getByRole('button', { name: 'Kit output routed to Drum Bus' });
        expect(place).toHaveAttribute('title', 'Track output — routes to Drum Bus (change in the mixer I/O section)');
        expect(findMarks('send', 'kit')).toHaveLength(0);
        expect(findMarks('output-on-send', 'kit')).toHaveLength(0);
    });

    it('names who sends when the sending tracks agree and the others do not send', () => {
        mockTracks([
            ...kit([0.5, 0.5]),
            track({ id: 'snare', name: 'Snare', kind: 'audio', parentId: 'kit', outputId: 'kit' }),
        ]);

        render(<RoutingMatrix />);

        const title = 'Send -6.0 dB from Clap, Hat only. Open the folder to change its sends';
        expect(screen.getByRole('button', { name: `Kit → Drum Bus: ${title}` })).toHaveAttribute('title', title);
        expect(findMarks('several-levels', 'kit')).toHaveLength(1);
    });

    it('says in words that a closed folder goes to Master', () => {
        mockTracks(kit([0.5, 0.5]));

        render(<RoutingMatrix />);

        const output = screen.getByRole('button', { name: 'Kit output routed to Master' });
        expect(output).toBeDisabled();
        expect(output).toHaveAttribute('title', 'Track output — already routed to Master');
    });

    it('says in words which folder row a closed folder ends on', () => {
        mockTracks([
            track({ id: 'group', name: 'Group', kind: 'folder' }),
            track({ id: 'kit', name: 'Kit', kind: 'folder', collapsed: true, outputId: 'group' }),
            track({ id: 'clap', name: 'Clap', kind: 'audio', parentId: 'kit', outputId: 'kit' }),
        ]);

        render(<RoutingMatrix />);

        expect(screen.getByRole('button', { name: 'Kit output routed to Group' })).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Kit output routed to Master' })).not.toBeInTheDocument();
    });

    it('lists where each track of a closed folder goes when they go to different places', () => {
        mockTracks([
            track({ id: 'kit', name: 'Kit', kind: 'folder', collapsed: true }),
            track({ id: 'clap', name: 'Clap', kind: 'audio', parentId: 'kit', outputId: 'kit' }),
            track({ id: 'hat', name: 'Hat', kind: 'audio', parentId: 'kit', outputId: 'bus-1' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        const title = 'Kit has several outputs: Clap → Master, Hat → Drum Bus';
        expect(screen.getByRole('button', { name: title })).toBeDisabled();
        expect(screen.getByRole('button', { name: title })).toHaveAttribute('title', title);
        expect(
            screen.getByRole('button', { name: 'Kit, 2 column, select track, several outputs' })
        ).toBeInTheDocument();
        expect(findOutputRow('kit')).toBe('master');
    });

    it('draws a hidden bus, folder row and column at half strength, names included', () => {
        mockTracks([
            track({ id: 'group', name: 'Group', kind: 'folder', hidden: true }),
            track({ id: 'src-1', name: 'Kick', kind: 'audio', outputId: 'group', hidden: true }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus', hidden: true }),
            track({ id: 'bus-2', name: 'Reverb Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        const opacityOf = (mark: string, lineId: string): string | null | undefined =>
            findMarks(mark, lineId)[0]?.getAttribute('opacity');
        expect(opacityOf('bus-path', 'bus-1')).toBe('0.5');
        expect(opacityOf('bus-path', 'bus-2')).toBe('1');
        expect(opacityOf('folder-path', 'group')).toBe('0.5');
        expect(findMarks('output', 'src-1')[0]?.parentElement).toHaveAttribute('opacity', '0.5');
        expect(screen.getByRole('button', { name: 'Drum Bus row, select track' })).toHaveClass('opacity-50');
        expect(screen.getByRole('button', { name: 'Group row, select track' })).toHaveClass('opacity-50');
        expect(screen.getByRole('button', { name: 'Kick column, select track' })).toHaveClass('opacity-50');
        expect(screen.getByRole('button', { name: 'Reverb Bus row, select track' })).not.toHaveClass('opacity-50');
    });

    it('pads the scroll by the label column and gives a row name the matching negative margin', () => {
        render(<RoutingMatrix />);

        expect(getScroller()?.style.scrollPaddingLeft).toBe('112px');
        expect(screen.getByRole('button', { name: 'Drum Bus row, select track' }).style.scrollMarginLeft).toBe(
            '-112px'
        );
    });

    it('reads its width from the box around the scroller and watches both', () => {
        const { observed } = stubPanelHeight(250);
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
            return this.classList.contains('overflow-auto') ? 500 : 1200;
        });

        render(<RoutingMatrix />);

        const scroller = getScroller();
        expect(observed).toContain(scroller?.parentElement);
        expect(observed).toContain(scroller);
        expect(scroller?.parentElement).toHaveClass('overflow-hidden');
        expect(scroller?.querySelector('svg')).toHaveAttribute('width', '1200');
    });

    it('takes its height from the scroller, which a sideways scrollbar leaves 11px lower than the box', () => {
        stubPanelHeight(250);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
            return this.classList.contains('overflow-auto') ? 239 : 250;
        });

        render(<RoutingMatrix />);

        expect(getScroller()?.firstElementChild).toHaveStyle({ height: '239px' });
    });

    it('draws the recess edge over the panel without taking pointer events', () => {
        render(<RoutingMatrix />);

        const edge = screen.getByRole('region', { name: 'Routing matrix' }).querySelector('[data-recess-edge]');
        expect(edge).toHaveClass('pointer-events-none', 'absolute', 'inset-0', 'z-30', 'shadow-(--shadow-recess)');
    });

    it.each([
        ['an empty colour', ''],
        ['a colour of only spaces', '   '],
        ['a colour CSS cannot read', '#12345'],
    ])('draws a track, a bus and an open folder with %s in the neutral colour', (_, color) => {
        mockTracks([
            track({ id: 'group', name: 'Group', kind: 'folder', color }),
            track({
                id: 'src-1',
                name: 'Kick',
                kind: 'audio',
                color,
                outputId: 'group',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
            }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus', color }),
        ]);

        render(<RoutingMatrix />);

        const neutral = 'var(--color-text-tertiary)';
        const styleOf = (selector: string): CSSStyleDeclaration | undefined =>
            document.querySelector<SVGElement>(selector)?.style;

        expect(styleOf('[data-mark="column"][data-line="src-1"]')?.fill).toBe(neutral);
        expect(styleOf('[data-mark="output"][data-line="src-1"]')?.fill).toBe(neutral);
        expect(styleOf('[data-mark="send"][data-line="src-1"]')?.fill).toBe(neutral);
        for (const path of ['[data-mark="bus-path"]', '[data-mark="folder-path"]']) {
            expect(styleOf(`${path} path`)?.stroke).toBe(neutral);
            expect(styleOf(`${path} circle`)?.fill).toBe(neutral);
        }
        for (const name of ['Drum Bus row, select track', 'Group row, select track']) {
            const strip = screen.getByRole('button', { name }).querySelector('span[aria-hidden="true"]');

            expect(strip).toHaveClass('bg-text-tertiary');
            expect(strip).not.toHaveAttribute('style');
        }
    });

    it.each([
        ['neutrally for an empty colour', '', 'var(--color-text-tertiary)'],
        ['neutrally for a colour of only spaces', '   ', 'var(--color-text-tertiary)'],
        ['in the colour of the track', 'rgb(10, 20, 30)', 'color(srgb 0.0392157 0.0784314 0.117647)'],
    ])('tints the selected column %s', (_, color, tint) => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [track({ id: 'src-1', name: 'Kick', kind: 'audio', color })],
            selectedTrackId: 'src-1',
        });

        render(<RoutingMatrix />);

        const tinted = document.querySelector<SVGElement>('rect[class*="--routing-selected-weight"]');
        expect(tinted?.style.color).toBe(tint);
    });

    it('runs a column and a bundle past their output to a lower rail they send to', () => {
        const sends = [{ busId: 'bus-2', level: 0.5, preFader: false }];
        mockTracks([
            track({ id: 'kit', name: 'Kit', kind: 'folder', collapsed: true, outputId: 'bus-1' }),
            track({ id: 'clap', name: 'Clap', kind: 'audio', parentId: 'kit', outputId: 'kit', sends }),
            track({ id: 'src-1', name: 'Kick', kind: 'audio', outputId: 'bus-1', sends }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
            track({ id: 'bus-2', name: 'Reverb Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        const numberOf = (mark: Element | undefined, attribute: string): number =>
            Number(mark?.getAttribute(attribute) ?? Number.NaN);

        for (const lineId of ['src-1', 'kit']) {
            const [column] = findMarks('column', lineId);
            const [block] = findMarks('send', lineId);
            const [dot] = findMarks('output', lineId);
            const columnFoot = numberOf(column, 'y') + numberOf(column, 'height');

            // A block stands half a pixel below the middle of its rail.
            expect(columnFoot).toBeCloseTo(numberOf(block, 'y') + numberOf(block, 'height') - 0.5);
            expect(numberOf(dot, 'cy')).toBeLessThan(columnFoot);
            expect(findOutputRow(lineId)).toBe('bus-1');
        }
    });

    it.each([
        ['beside a vertical scrollbar', 200, 919, 915.5],
        ['with no scrollbar', 400, 930, 926.5],
    ])('keeps the rightmost place whole %s', (_, panelHeight, scrollerWidth, rightEdge) => {
        stubPanelHeight(panelHeight);
        stubScrollerWidth(() => scrollerWidth);
        mockTracks(tallProject());

        render(<RoutingMatrix />);

        expect(getRightmostEdge()).toBeCloseTo(rightEdge);
        expect(rightEdge).toBeLessThanOrEqual(scrollerWidth);
        expect(getScroller()?.firstElementChild).toHaveStyle({ width: '100%' });
    });

    it('moves the rightmost place in once the scrollbar is measured, and stays there', () => {
        let scrollerWidth = 930;
        const { reportAgain } = stubPanelHeight(200);
        stubScrollerWidth(() => scrollerWidth);
        mockTracks(tallProject());

        render(<RoutingMatrix />);
        expect(getRightmostEdge()).toBeCloseTo(926.5);

        scrollerWidth = 919;
        act(reportAgain);
        expect(getRightmostEdge()).toBeCloseTo(915.5);

        act(reportAgain);
        expect(getRightmostEdge()).toBeCloseTo(915.5);
    });

    it('keeps a drawing wider than the panel at its own width beside a vertical scrollbar', () => {
        stubPanelHeight(200);
        stubScrollerWidth(() => 919);
        mockTracks(tallProject(60));

        render(<RoutingMatrix />);

        const drawingWidth = getScroller()?.querySelector('svg')?.getAttribute('width') ?? '';
        expect(Number(drawingWidth)).toBeGreaterThan(930);
        expect(getScroller()?.firstElementChild).toHaveStyle({ width: `${drawingWidth}px` });
    });

    it.each([
        ['at half strength when all its tracks are hidden', true, '0.5', true],
        ['at full strength when one of its tracks shows', false, '1', false],
    ])('draws a closed folder %s', (_, isSecondHidden, opacity, isNameDimmed) => {
        mockTracks([
            track({ id: 'kit', name: 'Kit', kind: 'folder', collapsed: true }),
            track({ id: 'clap', name: 'Clap', kind: 'audio', parentId: 'kit', outputId: 'kit', hidden: true }),
            track({ id: 'hat', name: 'Hat', kind: 'audio', parentId: 'kit', outputId: 'kit', hidden: isSecondHidden }),
        ]);

        render(<RoutingMatrix />);

        const name = screen.getByRole('button', { name: 'Kit, 2 column, select track' });
        expect(findMarks('output', 'kit')[0]?.parentElement).toHaveAttribute('opacity', opacity);
        expect(name.classList.contains('opacity-50')).toBe(isNameDimmed);
    });

    it('lets a drawing that fits take the width of its scroller, cut at that edge', () => {
        render(<RoutingMatrix />);

        const content = getScroller()?.firstElementChild;
        expect(content).toHaveStyle({ width: '100%' });
        expect(content).toHaveClass('overflow-x-clip');
    });

    it('keeps a drawing wider than the panel at its own width, to be scrolled', () => {
        const sources = Array.from({ length: 60 }, (_, position) =>
            track({ id: `src-${String(position)}`, name: `Source ${String(position)}`, kind: 'audio' })
        );
        mockTracks(sources);

        render(<RoutingMatrix />);

        const content = getScroller()?.firstElementChild;
        const drawingWidth = getScroller()?.querySelector('svg')?.getAttribute('width') ?? '';
        expect(Number(drawingWidth)).toBeGreaterThan(930);
        expect(content).toHaveStyle({ width: `${drawingWidth}px` });
    });

    it.each([1, 3, 18])('keeps the places of the first of %i columns out from under the label column', (count) => {
        const sources = Array.from({ length: count }, (_, position) =>
            track({ id: `src-${String(position)}`, name: `Source ${String(position)}`, kind: 'audio' })
        );
        mockTracks([...sources, track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' })]);

        render(<RoutingMatrix />);

        for (const name of ['Connect send Source 0 → Drum Bus', 'Source 0 output routed to Master']) {
            const place = screen.getByRole('button', { name });
            const left = Number.parseFloat(place.style.left);

            expect(left).toBeGreaterThanOrEqual(112);
            // The first line stands at 126, and the place stays centred on it.
            expect(left + Number.parseFloat(place.style.width) / 2).toBeCloseTo(126);
            expect(place.style.width).toBe('28px');
            expect(place).toHaveClass('focus-visible:ring-inset');
        }
    });

    it.each([
        ['with', [track({ id: 'master', name: 'Master', kind: 'master' })]],
        ['without', []],
    ])('writes Master in primary text with a neutral strip %s a master track', (_, masterTracks) => {
        mockTracks([track({ id: 'src-1', name: 'Kick', kind: 'audio' }), ...masterTracks]);

        render(<RoutingMatrix />);

        const label = screen.getByText('Master');
        const strip = label.previousElementSibling;
        expect(label.parentElement).toHaveClass('text-text-primary');
        expect(strip).toHaveClass('bg-text-tertiary');
        expect(strip).not.toHaveAttribute('style');
    });

    it('selects the master track from Master’s name, ringed inside its box', () => {
        mockTracks([track({ id: 'master', name: 'Master', kind: 'master' })]);

        render(<RoutingMatrix />);

        const name = screen.getByRole('button', { name: 'Master row, select track' });
        expect(name).toHaveClass('focus-visible:ring-inset');
        fireEvent.click(name);
        expect(selectTrackRevealingHidden).toHaveBeenCalledExactlyOnceWith('master');
    });

    it('pins the names and pads the scroll for them where a rail and Master still fit below', () => {
        stubPanelHeight(250);

        render(<RoutingMatrix />);

        const name = screen.getByRole('button', { name: 'Kick column, select track' });
        const header = name.parentElement;
        const scroller = getScroller();
        const headerHeight = Number.parseFloat(header?.style.height ?? '');

        expect(header).toHaveClass('sticky');
        expect(Number.parseFloat(scroller?.style.scrollPaddingTop ?? '')).toBe(headerHeight);
        expect(Number.parseFloat(name.style.scrollMarginTop)).toBe(-headerHeight);
    });

    it('lets the names scroll away, without top padding, in a panel too low for a rail and Master', () => {
        stubPanelHeight(50);

        render(<RoutingMatrix />);

        const name = screen.getByRole('button', { name: 'Kick column, select track' });
        const scroller = getScroller();

        expect(name.parentElement).not.toHaveClass('sticky');
        expect(Number.parseFloat(scroller?.style.scrollPaddingTop ?? '')).toBe(0);
        expect(Number.parseFloat(name.style.scrollMarginTop)).toBeCloseTo(0);
    });

    it('meets rail names, folder rows and places and Master without overlap', () => {
        mockTracks([
            track({ id: 'group-a', name: 'Group A', kind: 'folder' }),
            track({ id: 'group-b', name: 'Group B', kind: 'folder' }),
            track({ id: 'src-1', name: 'Kick', kind: 'audio', outputId: 'group-a' }),
            track({ id: 'src-2', name: 'Snare', kind: 'audio', outputId: 'group-b' }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
            track({ id: 'master', name: 'Master', kind: 'master' }),
        ]);

        render(<RoutingMatrix />);

        const rail = getVerticalBox('Drum Bus row, select track');
        const first = getVerticalBox('Group A row, select track');
        const second = getVerticalBox('Group B row, select track');
        const master = getVerticalBox('Master row, select track');

        expect(rail.bottom).toBe(first.top);
        expect(first.bottom).toBe(second.top);
        expect(second.bottom).toBe(master.top);
        expect(getVerticalBox('Kick output routed to Group A')).toEqual(first);
        expect(getVerticalBox('Snare output routed to Group B')).toEqual(second);
        expect(getVerticalBox('Route Kick output to Master')).toEqual(master);
    });

    it('draws the send blocks of a hidden track at half strength', () => {
        mockTracks([
            track({
                id: 'src-1',
                name: 'Kick',
                kind: 'audio',
                hidden: true,
                sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
            }),
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
        ]);

        render(<RoutingMatrix />);

        expect(findMarks('send', 'src-1')[0]?.closest('[opacity]')).toHaveAttribute('opacity', '0.5');
    });

    it('marks a bundled send whose tracks differ in level', () => {
        mockTracks(kit([0.5, 0.25]));

        render(<RoutingMatrix />);

        expect(findMarks('several-levels', 'kit')).toHaveLength(1);
    });

    it('gives a track in nested closed folders to the outermost one', () => {
        mockTracks([
            track({ id: 'outer', name: 'Outer', kind: 'folder', collapsed: true }),
            track({ id: 'inner', name: 'Inner', kind: 'folder', collapsed: true, parentId: 'outer' }),
            track({ id: 'src-1', name: 'Kick', kind: 'audio', parentId: 'inner' }),
        ]);

        render(<RoutingMatrix />);

        expect(screen.getByRole('button', { name: 'Outer, 1 column, select track' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Inner|Kick/ })).not.toBeInTheDocument();
    });

    it('ends a track that outputs to an open folder on that folder row and offers Master', () => {
        mockTracks([
            track({ id: 'folder-1', name: 'Group Folder', kind: 'folder' }),
            track({ id: 'src-1', name: 'Kick', kind: 'audio', parentId: 'folder-1', outputId: 'folder-1' }),
        ]);

        render(<RoutingMatrix />);

        expect(screen.getByRole('button', { name: 'Kick output routed to Group Folder' })).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Kick output routed to Master' })).not.toBeInTheDocument();
        expect(findOutputRow('src-1')).toBe('folder-1');

        fireEvent.click(screen.getByRole('button', { name: 'Route Kick output to Master' }));
        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setTrackOutput',
            payload: { trackId: 'src-1', outputId: 'master', expectedOutputId: 'folder-1' },
        });
    });

    it('removes a send from a bus to a bus whose rail is above its own', () => {
        mockTracks([
            track({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }),
            track({
                id: 'bus-2',
                name: 'Reverb Bus',
                kind: 'bus',
                sends: [{ busId: 'bus-1', level: 1, preFader: true }],
            }),
        ]);

        render(<RoutingMatrix />);

        const send = screen.getByRole('button', { name: 'Disconnect send Reverb Bus → Drum Bus' });
        expect(send).toHaveAttribute('title', 'Send 0.0 dB pre, click to remove');
        fireEvent.click(send);
        expect(executeAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'removeSend',
            payload: { trackId: 'bus-2', busId: 'bus-1', expectedLevel: 1, expectedPreFader: true },
        });
    });

    it('selects a track from its column name and a bus from its rail name', () => {
        render(<RoutingMatrix />);

        fireEvent.click(screen.getByRole('button', { name: 'Kick column, select track' }));
        expect(selectTrackRevealingHidden).toHaveBeenLastCalledWith('src-1');

        fireEvent.click(screen.getByRole('button', { name: 'Drum Bus row, select track' }));
        expect(selectTrackRevealingHidden).toHaveBeenLastCalledWith('bus-1');
    });

    it('draws a hidden track at half strength beside a shown one', () => {
        mockTracks([
            track({ id: 'src-1', name: 'Kick', kind: 'audio', hidden: true }),
            track({ id: 'src-2', name: 'Snare', kind: 'audio' }),
        ]);

        render(<RoutingMatrix />);

        expect(findMarks('output', 'src-1')[0]?.parentElement).toHaveAttribute('opacity', '0.5');
        expect(findMarks('output', 'src-2')[0]?.parentElement).toHaveAttribute('opacity', '1');
    });

    it('says there are no buses yet when tracks run straight to Master', () => {
        mockTracks([track({ id: 'src-1', name: 'Kick', kind: 'audio' })]);

        render(<RoutingMatrix />);

        expect(screen.getByText('No buses yet')).toHaveClass('text-text-secondary');
    });

    it('says there is no routing to display without tracks', () => {
        mockTracks([]);

        render(<RoutingMatrix />);

        expect(screen.getByText('No routing to display')).toBeInTheDocument();
    });
});
