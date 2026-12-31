import { type ComponentProps, type ReactElement, useState } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type BacteriaBand, DEFAULT_BAND } from '../../../models/BacteriaPatch';
import { drawModulePicture } from '../../helpers/drawModulePicture';
import { crossoverCurve } from '../../helpers/signalPathCrossover';
import { SignalPath } from '../SignalPath';

vi.mock('../../helpers/drawModulePicture', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../helpers/drawModulePicture')>();
    return { ...actual, drawModulePicture: vi.fn(actual.drawModulePicture) };
});

vi.mock('../../helpers/signalPathCrossover', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../helpers/signalPathCrossover')>();
    return { ...actual, crossoverCurve: vi.fn(actual.crossoverCurve) };
});

type Props = ComponentProps<typeof SignalPath>;

const band = (values: Partial<BacteriaBand> = {}): BacteriaBand => ({ ...DEFAULT_BAND, ...values });

const sixBands = (): BacteriaBand[] => [band(), band(), band(), band(), band(), band()];

const props = (values: Partial<Props> = {}): Props => ({
    width: 882,
    bands: sixBands(),
    levels: [-26, -39.3, -19.8, -17.6, -12, -54],
    inputLevel: -12,
    correctedLinear: true,
    routing: 'parallel',
    bandCount: 4,
    crossoverFrequencies: [200, 1200, 5000, 9000, 14_000],
    slope: 1,
    crossoverType: 'lr4',
    chosenBand: 1,
    chosenModule: 'filter',
    bypassed: false,
    movedModules: [],
    onChooseBand: vi.fn(),
    onChooseStation: vi.fn(),
    onCrossoverChange: vi.fn(),
    onCrossoverCommit: vi.fn(),
    onCrossoverCancel: vi.fn(),
    ...values,
});

const laneGroup = (container: HTMLElement, index: number) => container.querySelector(`g[data-lane="${index}"]`);

const strandOf = (container: HTMLElement, index: number) => laneGroup(container, index)?.querySelector('[data-strand]');

const station = (name: string) => screen.getByRole('button', { name });

const tabStops = () => screen.getByRole('grid').querySelectorAll('button[tabindex="0"]');

const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });

/** Saves what the path sends, as its caller does, so a drag is redrawn between moves. */
const Saving = (saved: Props): ReactElement => {
    const [frequencies, setFrequencies] = useState(saved.crossoverFrequencies);

    return (
        <SignalPath
            {...saved}
            crossoverFrequencies={frequencies}
            onCrossoverChange={(index, next) => {
                setFrequencies((current) => current.map((hz, other) => (other === index ? next : hz)));
                saved.onCrossoverChange(index, next);
            }}
        />
    );
};

const renderDraggable = (name: string) => {
    const onCrossoverChange = vi.fn();
    const onCrossoverCommit = vi.fn();
    const onCrossoverCancel = vi.fn();
    const { unmount } = render(<Saving {...props({ onCrossoverChange, onCrossoverCommit, onCrossoverCancel })} />);
    const slider = screen.getByRole('slider', { name });
    slider.setPointerCapture = vi.fn();
    return { slider, unmount, onCrossoverChange, onCrossoverCommit, onCrossoverCancel };
};

describe('SignalPath', () => {
    beforeEach(() => {
        vi.mocked(crossoverCurve).mockClear();
        vi.mocked(drawModulePicture).mockClear();
    });

    it('gives each of six bands its own part colour', () => {
        const { container } = render(<SignalPath {...props({ bandCount: 6 })} />);

        const colours = [0, 1, 2, 3, 4, 5].map((index) => laneGroup(container, index)?.getAttribute('class'));

        expect(colours).toEqual([
            '[--part-color:var(--color-part-yellow-green)]',
            '[--part-color:var(--color-part-mint)]',
            '[--part-color:var(--color-part-cyan)]',
            '[--part-color:var(--color-part-steel)]',
            '[--part-color:var(--color-part-lavender)]',
            '[--part-color:var(--color-part-peach)]',
        ]);
    });

    it('tells a screen reader each playing band’s measured level', () => {
        render(<SignalPath {...props()} />);

        const levels = ['−26.0 dB', '−39.3 dB', '−19.8 dB', '−17.6 dB'];
        for (const [index, level] of levels.entries()) {
            expect(screen.getByRole('button', { name: `Band ${index + 1}` })).toHaveAccessibleDescription(level);
        }
    });

    it('keeps focus on a lane whose name Mid/side changes', () => {
        const { rerender } = render(<SignalPath {...props()} />);
        station('Band 1').focus();

        rerender(<SignalPath {...props({ routing: 'mid-side' })} />);

        expect(station('Band 1, mid')).toHaveFocus();
    });

    it('takes the colour from a muted band and says it is muted', () => {
        const bands = sixBands();
        bands[2] = band({ mute: true });
        const { container } = render(<SignalPath {...props({ bands })} />);

        expect(laneGroup(container, 2)).not.toHaveAttribute('class');
        expect(strandOf(container, 2)).toHaveClass('stroke-choice-idle');
        expect(strandOf(container, 2)).toHaveAttribute('stroke-width', '1.2');
        expect(screen.getByRole('button', { name: 'Band 3' })).toHaveAccessibleDescription('Muted');
    });

    it.each([
        // The band before it sounds at -39.3 dB; nothing sounds before the first, so the input at -12 dB passes.
        { muted: 2, strand: '3.3' },
        { muted: 0, strand: '9.3' },
    ])('shows the signal passing muted band $muted in serial, as thick as it is', ({ muted, strand }) => {
        const bands = sixBands();
        bands[muted] = band({ mute: true });
        const { container } = render(<SignalPath {...props({ bands, routing: 'serial' })} />);

        expect(strandOf(container, muted)).toHaveAttribute('stroke-width', strand);
        expect(strandOf(container, muted)).not.toHaveClass('stroke-choice-idle');
        expect(laneGroup(container, muted)).toHaveAttribute('class');
        expect(screen.getByRole('button', { name: `Band ${muted + 1}` })).toHaveAccessibleDescription('Muted');
    });

    it('keeps a muted band’s hairline in parallel, where nothing passes it', () => {
        const bands = sixBands();
        bands[2] = band({ mute: true });
        const { container } = render(<SignalPath {...props({ bands, routing: 'parallel' })} />);

        expect(strandOf(container, 2)).toHaveAttribute('stroke-width', '1.2');
        expect(strandOf(container, 2)).toHaveClass('stroke-choice-idle');
    });

    it('shows the signal passing the muted chosen band in the narrow path', () => {
        const bands = sixBands();
        bands[1] = band({ mute: true });
        const { container } = render(<SignalPath {...props({ bands, routing: 'serial', width: 420 })} />);

        // Band 1 before it sounds at -26 dB.
        expect(container.querySelector('[data-strand]')).toHaveAttribute('stroke-width', '6.2');
        expect(container.querySelector('[data-strand]')).not.toHaveClass('stroke-choice-idle');
    });

    it.each([420, 882])('says on a station of a band that does nothing why, at %i px', (width) => {
        const bands = sixBands();
        bands[1] = band({ mute: true });
        render(<SignalPath {...props({ bands, width })} />);

        expect(station('Band 2 Filter, off')).toHaveAccessibleDescription('Muted');
    });

    it('gives a station of a playing band no description', () => {
        render(<SignalPath {...props()} />);

        expect(station('Band 2 Filter, off')).not.toHaveAccessibleDescription();
    });

    it('moves up and down a line of stations where the narrow lane wraps', () => {
        render(<SignalPath {...props({ width: 420 })} />);
        station('Band 2 Filter, off').focus();

        press('ArrowDown');
        expect(station('Band 2 Shift, off')).toHaveFocus();
        press('ArrowUp');
        expect(station('Band 2 Filter, off')).toHaveFocus();
        press('ArrowUp');
        expect(station('Band 2')).toHaveFocus();
        press('ArrowDown');
        expect(station('Band 2 Drive, off')).toHaveFocus();
    });

    it('moves focus to the lane’s name when the focused station leaves the narrow path', () => {
        const bands = sixBands();
        bands[2] = band({ chorusEnabled: true });
        const narrow = props({ bands, routing: 'mid-side', width: 420, chosenBand: 2 });
        const { rerender } = render(<SignalPath {...narrow} />);
        station('Band 3 Chorus, on').focus();

        rerender(<SignalPath {...narrow} bands={sixBands()} />);

        expect(station('Band 3')).toHaveFocus();
    });

    it('leaves a second crossover alone while one is held', () => {
        const onCrossoverChange = vi.fn();
        const onCrossoverCommit = vi.fn();
        render(<SignalPath {...props({ onCrossoverChange, onCrossoverCommit })} />);
        const first = screen.getByRole('slider', { name: 'Crossover 1' });
        const second = screen.getByRole('slider', { name: 'Crossover 2' });
        first.setPointerCapture = vi.fn();
        second.setPointerCapture = vi.fn();

        fireEvent.pointerDown(first, { pointerId: 1, button: 0, clientY: 100 });
        fireEvent.pointerDown(second, { pointerId: 2, button: 0, clientY: 100 });
        fireEvent.pointerMove(second, { pointerId: 2, clientY: 150 });
        fireEvent.pointerUp(second, { pointerId: 2 });
        expect(onCrossoverChange).not.toHaveBeenCalled();
        expect(onCrossoverCommit).not.toHaveBeenCalled();

        fireEvent.pointerUp(first, { pointerId: 1 });
        fireEvent.pointerDown(second, { pointerId: 3, button: 0, clientY: 100 });
        fireEvent.pointerMove(second, { pointerId: 3, clientY: 150 });

        expect(onCrossoverChange).toHaveBeenCalledTimes(1);
        expect(onCrossoverChange.mock.calls[0]?.[0]).toBe(1);
    });

    it('waits for 3px of travel before it moves a crossover', () => {
        const { slider, onCrossoverChange } = renderDraggable('Crossover 1');

        fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientY: 100 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientY: 102 });
        expect(onCrossoverChange).not.toHaveBeenCalled();

        fireEvent.pointerMove(slider, { pointerId: 1, clientY: 103 });
        expect(onCrossoverChange).toHaveBeenCalledTimes(1);
    });

    it('says the level of the soloed band and that the others are off', () => {
        const bands = sixBands();
        bands[1] = band({ solo: true });
        render(<SignalPath {...props({ bands })} />);

        expect(screen.getByRole('button', { name: 'Band 2' })).toHaveAccessibleDescription('−39.3 dB');
        expect(screen.getByRole('button', { name: 'Band 1' })).toHaveAccessibleDescription('Off');
    });

    it('turns every band off while the device is bypassed', () => {
        render(<SignalPath {...props({ bypassed: true })} />);

        expect(screen.getByRole('button', { name: 'Band 4' })).toHaveAccessibleDescription('Off');
    });

    it('says a disabled band is off', () => {
        const bands = sixBands();
        bands[0] = band({ enabled: false });
        render(<SignalPath {...props({ bands, routing: 'serial' })} />);

        expect(screen.getByRole('button', { name: 'Band 1' })).toHaveAccessibleDescription('Off');
    });

    it('takes no notice of a solo on a band that is not shown', () => {
        const bands = sixBands();
        bands[5] = band({ solo: true });
        render(<SignalPath {...props({ bands })} />);

        expect(screen.getByRole('button', { name: 'Band 1' })).toHaveAccessibleDescription('−26.0 dB');
    });

    it('says that solo is ignored in mid/side and plays both lanes', () => {
        const bands = sixBands();
        bands[0] = band({ solo: true });
        render(<SignalPath {...props({ bands, routing: 'mid-side' })} />);

        expect(screen.getByText('Solo ignored in M/S')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Band 2, side' })).toHaveAccessibleDescription('−39.3 dB');
        expect(screen.queryByText('Side passes direct')).not.toBeInTheDocument();
    });

    it('keeps the mid lane’s name and modules when it is muted', () => {
        const bands = sixBands();
        bands[0] = band({ mute: true, phaserEnabled: true });
        render(<SignalPath {...props({ bands, routing: 'mid-side' })} />);

        expect(screen.getByRole('button', { name: 'Band 1, mid' })).toHaveAccessibleDescription('Muted');
        expect(screen.getByRole('button', { name: 'Band 1 Phaser, on' })).toBeInTheDocument();
    });

    it('says the side passes direct when mid/side has one band', () => {
        render(<SignalPath {...props({ bandCount: 1, chosenBand: 0, routing: 'mid-side' })} />);

        expect(screen.getByText('Side passes direct')).toBeVisible();
    });

    it('stands a band’s stations in the order the engine runs them', () => {
        render(<SignalPath {...props({ bandCount: 1, chosenBand: 0 })} />);

        const cells = screen.getAllByRole('gridcell');
        const names = cells.map((cell) => cell.querySelector('button')?.getAttribute('aria-label'));

        expect(names).toEqual(
            ['Drive', 'Filter', 'Chorus', 'Phaser', 'Granular', 'Spectral', 'Shift', 'Lo-Fi', 'Body'].map(
                (label) => `Band 1 ${label}, off`
            )
        );
    });

    it.each([
        { routing: 'serial' as const, least: 658 },
        { routing: 'mid-side' as const, least: 658 },
        { routing: 'parallel' as const, least: 802 },
    ])('shows every lane in $routing from $least px and only the chosen one below', ({ routing, least }) => {
        const { rerender } = render(<SignalPath {...props({ routing, width: least })} />);
        expect(screen.getAllByRole('row')).toHaveLength(4);

        rerender(<SignalPath {...props({ routing, width: least - 1 })} />);

        expect(screen.getAllByRole('row')).toHaveLength(1);
        expect(screen.getByRole('button', { name: /^Band 2(, side)?$/ })).toBeInTheDocument();
        expect(screen.getAllByRole('gridcell')).toHaveLength(9);
    });

    it('keeps the crossover above the chosen lane in a narrow window, in parallel only', () => {
        const { rerender } = render(<SignalPath {...props({ width: 320 })} />);
        expect(screen.getAllByRole('slider')).toHaveLength(3);

        rerender(<SignalPath {...props({ width: 320, routing: 'serial' })} />);

        expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    });

    it('runs the narrow crossover across the width, its labels on the name’s left edge', () => {
        render(<SignalPath {...props({ width: 420 })} />);

        // The curves peak 16px short of the right edge, and the handle ends at that edge, 16px past the peak, so
        // that its ring's centre stands 6px past the peak.
        expect(screen.getByRole('slider', { name: 'Crossover 1' })).toHaveStyle({ left: '50px', width: '370px' });
        expect(screen.getByText('20 kHz')).toHaveStyle({ left: '10px' });
    });

    it.each([
        { width: 420, columns: 5 },
        { width: 288, columns: 5 },
        { width: 270, columns: 3 },
    ])('stands the narrow stations in $columns even columns at $width px', ({ width, columns }) => {
        render(<SignalPath {...props({ width })} />);

        expect(screen.getByRole('row')).toHaveStyle({ gridTemplateColumns: `repeat(${columns}, 55px)` });
    });

    it('walks and chooses the narrow lane by keyboard and click, with one tab stop', () => {
        const onChooseStation = vi.fn();
        render(<SignalPath {...props({ width: 320, onChooseStation })} />);
        expect(tabStops()).toHaveLength(1);
        station('Band 2 Filter, off').focus();

        press('ArrowRight');
        expect(station('Band 2 Chorus, off')).toHaveFocus();
        press('Home');
        expect(station('Band 2')).toHaveFocus();
        press('End');
        fireEvent.click(station('Band 2 Body, off'));

        expect(tabStops()).toHaveLength(1);
        expect(onChooseStation).toHaveBeenCalledExactlyOnceWith(1, 'convolution');
    });

    it('draws a louder band with a thicker strand, from 1.5px up to 12px', () => {
        const { container } = render(<SignalPath {...props({ levels: [6, -27, -80, -100, 0, 0] })} />);

        const widths = [0, 1, 2].map((index) => strandOf(container, index)?.getAttribute('stroke-width'));

        expect(widths).toEqual(['12.0', '6.0', '1.5']);
    });

    it('names each station with its module state and marks the chosen one', () => {
        const bands = sixBands();
        bands[1] = band({ filterEnabled: true });
        render(<SignalPath {...props({ bands, movedModules: [{ band: 1, module: 'filter' }] })} />);

        expect(station('Band 2 Filter, on, moved')).toHaveAttribute('aria-current', 'true');
        expect(station('Band 1 Filter, off')).not.toHaveAttribute('aria-current');
    });

    it('pictures the modules that are on, in colour while the band plays and grey at half strength when not', () => {
        const bands = sixBands();
        bands[0] = band({ filterEnabled: true });
        bands[1] = band({ filterEnabled: true, mute: true });
        render(<SignalPath {...props({ bands })} />);

        const playing = station('Band 1 Filter, on').querySelector('svg');
        const muted = station('Band 2 Filter, on').querySelector('svg');

        expect(playing).toHaveAttribute('width', '40');
        expect(playing).toHaveAttribute('height', '24');
        expect(playing?.querySelector('[data-role="line"]')).not.toHaveClass('stroke-choice-idle');
        expect(playing?.parentElement).not.toHaveClass('opacity-50');
        expect(muted?.querySelector('[data-role="line"]')).toHaveClass('stroke-choice-idle');
        expect(muted?.parentElement).toHaveClass('opacity-50');
        expect(station('Band 3 Filter, off').querySelector('svg')).not.toBeInTheDocument();
    });

    it('keeps the pictures as they are when only a level changes', () => {
        const bands = sixBands();
        bands[0] = band({ filterEnabled: true });
        const first = props({ bands });
        const { container, rerender } = render(<SignalPath {...first} />);
        expect(drawModulePicture).toHaveBeenCalledTimes(1);
        vi.mocked(drawModulePicture).mockClear();

        rerender(<SignalPath {...first} levels={[0, -39.3, -19.8, -17.6, -12, -54]} />);

        expect(strandOf(container, 0)).toHaveAttribute('stroke-width', '12.0');
        expect(drawModulePicture).not.toHaveBeenCalled();
    });

    it('chooses a station, and a band by its name', () => {
        const onChooseBand = vi.fn();
        const onChooseStation = vi.fn();
        render(<SignalPath {...props({ onChooseBand, onChooseStation })} />);

        fireEvent.click(station('Band 3 Lo-Fi, off'));
        fireEvent.click(screen.getByRole('button', { name: 'Band 4' }));

        expect(onChooseStation.mock.calls).toEqual([[2, 'lofi']]);
        expect(onChooseBand.mock.calls).toEqual([[3]]);
    });

    it('walks the grid with the arrows, Home and End, keeping one tab stop', () => {
        render(<SignalPath {...props()} />);

        expect(Array.from(tabStops())).toEqual([station('Band 2 Filter, off')]);

        act(() => station('Band 2 Filter, off').focus());
        press('ArrowRight');
        expect(station('Band 2 Chorus, off')).toHaveFocus();
        press('ArrowDown');
        expect(station('Band 3 Chorus, off')).toHaveFocus();
        press('ArrowUp');
        press('ArrowLeft');
        expect(station('Band 2 Filter, off')).toHaveFocus();
        press('End');
        expect(station('Band 2 Body, off')).toHaveFocus();
        press('Home');
        expect(screen.getByRole('button', { name: 'Band 2' })).toHaveFocus();
        expect(Array.from(tabStops())).toEqual([screen.getByRole('button', { name: 'Band 2' })]);
    });

    it('leads the end of one strand to the next in serial, with no crossover', () => {
        const { container } = render(<SignalPath {...props({ routing: 'serial' })} />);

        expect(screen.queryAllByRole('slider')).toHaveLength(0);
        expect(container.querySelectorAll('[data-curve]')).toHaveLength(0);
        expect(container.querySelectorAll('[data-serial-return]')).toHaveLength(3);
        expect(strandOf(container, 0)).toHaveAttribute('d', 'M16 70H868');
        expect(strandOf(container, 3)).toHaveAttribute('d', 'M16 286H882');
    });

    it('splits into mid and side and leaves the other bands unused', () => {
        const bands = sixBands();
        bands[0] = band({ solo: true });
        bands[2] = band({ filterEnabled: true });
        const { container } = render(<SignalPath {...props({ bands, routing: 'mid-side' })} />);

        expect(container.querySelector('[data-fork]')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Band 1, mid' })).toHaveAccessibleDescription('−26.0 dB');
        expect(screen.getByRole('button', { name: 'Band 2, side' })).toHaveAccessibleDescription('−39.3 dB');
        expect(screen.getByRole('button', { name: 'Band 3' })).toHaveAccessibleDescription('Not used');
        expect(strandOf(container, 2)).not.toBeInTheDocument();
        expect(station('Band 3 Filter, on')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Band 3 Drive, off' })).not.toBeInTheDocument();
    });

    it('moves a crossover by semitones, finely with Shift, to the ends with Home and End', () => {
        const onCrossoverChange = vi.fn();
        const onCrossoverCommit = vi.fn();
        render(<SignalPath {...props({ onCrossoverChange, onCrossoverCommit })} />);
        const slider = screen.getByRole('slider', { name: 'Crossover 1' });

        fireEvent.keyDown(slider, { key: 'ArrowUp' });
        fireEvent.keyDown(slider, { key: 'ArrowDown', shiftKey: true });
        fireEvent.keyDown(slider, { key: 'Home' });
        fireEvent.keyDown(slider, { key: 'End' });

        expect(onCrossoverChange.mock.calls).toEqual([
            [0, 212],
            [0, 199],
            [0, 20],
            [0, 1200],
        ]);
        expect(onCrossoverCommit).toHaveBeenCalledTimes(4);
    });

    it('writes nothing for a key that would pass a neighbour, and says where each slider stops', () => {
        const onCrossoverChange = vi.fn();
        const crossoverFrequencies = [900, 900, 5000, 9000, 14_000];
        render(<SignalPath {...props({ bandCount: 3, crossoverFrequencies, onCrossoverChange })} />);
        const lower = screen.getByRole('slider', { name: 'Crossover 1' });
        const upper = screen.getByRole('slider', { name: 'Crossover 2' });

        fireEvent.keyDown(lower, { key: 'ArrowUp' });
        fireEvent.keyDown(upper, { key: 'ArrowDown' });

        expect(onCrossoverChange).not.toHaveBeenCalled();
        expect(lower).toHaveAttribute('aria-valuemax', '900');
        expect(upper).toHaveAttribute('aria-valuemin', '900');
    });

    it.each([
        { toY: 20, taken: 0 },
        { toY: 180, taken: 1 },
    ])('drags crossover $taken out of two on one value when the pointer goes to $toY', ({ toY, taken }) => {
        const onCrossoverChange = vi.fn();
        const crossoverFrequencies = [900, 900, 5000, 9000, 14_000];
        render(<SignalPath {...props({ bandCount: 3, crossoverFrequencies, onCrossoverChange })} />);
        const slider = screen.getByRole('slider', { name: 'Crossover 2' });
        slider.setPointerCapture = vi.fn();

        fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientY: 100 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientY: toY });

        expect(onCrossoverChange).toHaveBeenCalledTimes(1);
        expect(onCrossoverChange.mock.calls[0]?.[0]).toBe(taken);
    });

    it('speaks a crossover as a frequency', () => {
        render(<SignalPath {...props()} />);

        expect(screen.getByRole('slider', { name: 'Crossover 1' })).toHaveAttribute('aria-valuetext', '200 Hz');
        expect(screen.getByRole('slider', { name: 'Crossover 2' })).toHaveAttribute('aria-valuetext', '1.2 kHz');
    });

    it('drags a crossover by how far the pointer goes, wherever on the handle it was grabbed', () => {
        const { slider, onCrossoverChange, onCrossoverCommit, onCrossoverCancel } = renderDraggable('Crossover 2');

        fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientY: 500 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientY: -500 });
        fireEvent.pointerUp(slider, { pointerId: 1 });
        fireEvent.lostPointerCapture(slider, { pointerId: 1 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientY: 500 });

        expect(onCrossoverChange.mock.calls).toEqual([[1, 200]]);
        expect(onCrossoverCommit).toHaveBeenCalledTimes(1);
        expect(onCrossoverCancel).not.toHaveBeenCalled();
    });

    it('stops at the neighbour and comes back with the pointer within one drag', () => {
        const { slider, onCrossoverChange } = renderDraggable('Crossover 1');

        fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientY: 100 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientY: 250 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientY: 100 });

        expect(onCrossoverChange.mock.calls).toEqual([
            [0, 1200],
            [0, 200],
        ]);
    });

    it.each(['pointerCancel', 'lostPointerCapture', 'Escape', 'unmount'] as const)(
        'gives the drag up, and commits nothing, on %s',
        (ending) => {
            const { slider, unmount, onCrossoverCommit, onCrossoverCancel } = renderDraggable('Crossover 1');
            const endings = {
                pointerCancel: () => fireEvent.pointerCancel(slider, { pointerId: 1 }),
                lostPointerCapture: () => fireEvent.lostPointerCapture(slider, { pointerId: 1 }),
                Escape: () => fireEvent.keyDown(window, { key: 'Escape' }),
                unmount,
            };

            fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientY: 100 });
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 250 });
            endings[ending]();
            fireEvent.pointerUp(slider, { pointerId: 1 });

            expect(onCrossoverCancel).toHaveBeenCalledTimes(1);
            expect(onCrossoverCommit).not.toHaveBeenCalled();
        }
    );

    it('keeps a corner saved between whole hertz when the pointer only moves sideways or comes back', () => {
        const onCrossoverChange = vi.fn();
        const crossoverFrequencies = [200.4, 1200, 5000, 9000, 14_000];
        render(<SignalPath {...props({ crossoverFrequencies, onCrossoverChange })} />);
        const slider = screen.getByRole('slider', { name: 'Crossover 1' });
        slider.setPointerCapture = vi.fn();

        fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 10, clientY: 100 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 40, clientY: 100 });
        expect(onCrossoverChange).not.toHaveBeenCalled();

        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 40, clientY: 120 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 10, clientY: 100 });

        expect(onCrossoverChange.mock.calls.at(-1)).toEqual([0, 200.4]);
    });

    it('calls nothing for another button or a press that does not move', () => {
        const { slider, onCrossoverChange, onCrossoverCommit, onCrossoverCancel } = renderDraggable('Crossover 1');

        fireEvent.pointerDown(slider, { pointerId: 1, button: 2, clientY: 100 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientY: 250 });
        fireEvent.pointerDown(slider, { pointerId: 2, button: 0, clientY: 100 });
        fireEvent.pointerMove(slider, { pointerId: 2, clientY: 100 });
        fireEvent.pointerMove(slider, { pointerId: 3, clientY: 250 });
        fireEvent.pointerUp(slider, { pointerId: 2 });

        expect(onCrossoverChange).not.toHaveBeenCalled();
        expect(onCrossoverCommit).not.toHaveBeenCalled();
        expect(onCrossoverCancel).not.toHaveBeenCalled();
    });

    it('chooses a band from its area in the crossover', () => {
        const onChooseBand = vi.fn();
        const { container } = render(<SignalPath {...props({ onChooseBand })} />);

        fireEvent.click(container.querySelector('[data-area="2"]') ?? document.body);

        expect(onChooseBand.mock.calls).toEqual([[2]]);
    });

    it('redraws a strand on a new level without rebuilding the crossover curves', () => {
        const first = props();
        const { container, rerender } = render(<SignalPath {...first} />);
        expect(crossoverCurve).toHaveBeenCalledTimes(4);
        vi.mocked(crossoverCurve).mockClear();

        rerender(<SignalPath {...first} levels={[0, -39.3, -19.8, -17.6, -12, -54]} />);

        expect(strandOf(container, 0)).toHaveAttribute('stroke-width', '12.0');
        expect(crossoverCurve).not.toHaveBeenCalled();

        rerender(<SignalPath {...first} slope={3} />);

        expect(crossoverCurve).toHaveBeenCalledTimes(4);
    });

    it.each([
        { frequencies: [20, 20, 20, 20, 20], level: -100, slope: 0 },
        { frequencies: [20_000, 20_000, 20_000, 20_000, 20_000], level: 24, slope: 3 },
        { frequencies: [20, 200, 2000, 8000, 20_000], level: 0, slope: 3 },
    ])('keeps every path finite and every curve inside the box at $frequencies', ({ frequencies, level, slope }) => {
        const { container } = render(
            <SignalPath
                {...props({
                    bandCount: 6,
                    crossoverFrequencies: frequencies,
                    levels: [level, level, level, level, level, level],
                    slope,
                    crossoverType: 'linear-phase',
                })}
            />
        );

        const paths = Array.from(container.querySelectorAll('path'), (path) => path.getAttribute('d') ?? '');
        const points = Array.from(container.querySelectorAll('[data-curve]')).flatMap((path) =>
            (path.getAttribute('d') ?? '').slice(1).split('L')
        );
        const outside = points.filter((point) => {
            const [x = Number.NaN, y = Number.NaN] = point.split(' ').map(Number);
            return !(x >= 0 && x <= 882 && y >= 0 && y <= 332);
        });

        expect(paths.join(' ')).not.toMatch(/NaN|Infinity/);
        expect(points).toHaveLength(6 * 141);
        expect(outside).toEqual([]);
    });
});
