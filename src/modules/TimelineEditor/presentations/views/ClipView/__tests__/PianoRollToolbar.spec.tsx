import { type ComponentProps, type ReactElement, useRef } from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { ROW_HEIGHT } from '../../../helpers/pianoRollConstants';
import { PianoRollToolbar } from '../PianoRollToolbar';

const measured = vi.hoisted(() => ({ width: 1280 }));

vi.mock('../../../hooks/useElementWidth', () => ({
    useElementWidth: () => measured.width,
}));

// The shared stand-in drops what a trigger is handed, so the Options key inside one would open nothing.
vi.unmock('#/components/ui/tooltip');

type ToolbarProps = ComponentProps<typeof PianoRollToolbar>;

const handlers = {
    onGridSnapChange: vi.fn(),
    onScaleRootChange: vi.fn(),
    onScaleTypeChange: vi.fn(),
    onToggleFolded: vi.fn(),
    onToggleConstrainToScale: vi.fn(),
    onToggleGhostNotes: vi.fn(),
    onToggleNotePreview: vi.fn(),
    onChooseTool: vi.fn(),
    onChordTypeChange: vi.fn(),
    onZoomChange: vi.fn(),
    onRowHeightChange: vi.fn(),
    onToggleExpressionView: vi.fn(),
    onActiveExpressionLaneChange: vi.fn(),
    onOpenNavigator: vi.fn(),
    onToggleFirstLane: vi.fn(),
};

function Toolbar(overrides: Partial<ToolbarProps>): ReactElement {
    const optionsRef = useRef<HTMLButtonElement>(null);
    return (
        <PianoRollToolbar
            clipSlot={<button type="button">Verse</button>}
            optionsRef={optionsRef}
            tool="select"
            chordType="major"
            gridSnap={0.25}
            scaleRoot={0}
            scaleType="chromatic"
            isFolded={false}
            constrainToScale={false}
            showGhostNotes={true}
            notePreviewEnabled={false}
            zoom={1}
            rowHeight={ROW_HEIGHT}
            firstLane={{ shown: true, name: 'Velocity', onToggle: handlers.onToggleFirstLane }}
            showExpressionView={false}
            activeExpressionLane="velocity"
            mpeExpressionLanes={[]}
            {...handlers}
            {...overrides}
        />
    );
}

const renderToolbar = (overrides: Partial<ToolbarProps> = {}) =>
    render(<Toolbar {...overrides} />, { wrapper: TooltipProvider });

const openOptions = (): HTMLElement => {
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    return screen.getByRole('dialog', { name: 'Options' });
};

const openScale = (): HTMLElement => {
    fireEvent.click(screen.getByTestId('toolbar-scale'));
    return screen.getByRole('dialog', { name: 'Scale' });
};

const tool = (name: string): HTMLElement => screen.getByRole('radio', { name });

describe('PianoRollToolbar', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        measured.width = 1280;
    });

    it('lays the slot, the tools, Snap, Scale, Fold, Constrain, both sliders and Options in one row', () => {
        renderToolbar();

        const row = screen.getByRole('toolbar', { name: 'Clip editor tools' });
        expect(within(row).getByRole('button', { name: 'Verse' })).toBeInTheDocument();
        expect(within(row).getByRole('radiogroup', { name: 'Editing tools' })).toBeInTheDocument();
        expect(within(row).getByRole('button', { name: 'Snap 1/16' })).toBeInTheDocument();
        expect(within(row).getByRole('button', { name: 'Scale, Chromatic' })).toBeInTheDocument();
        expect(within(row).getByRole('button', { name: 'Toggle fold to scale' })).toBeInTheDocument();
        expect(within(row).getByRole('button', { name: 'Constrain notes to scale' })).toBeInTheDocument();
        expect(within(row).getByRole('slider', { name: 'Horizontal zoom' })).toBeInTheDocument();
        expect(within(row).getByRole('slider', { name: 'Vertical zoom' })).toBeInTheDocument();
        expect(within(row).getByRole('button', { name: 'Options' })).toBeInTheDocument();
    });

    it('checks only the tool in use and names all five', () => {
        renderToolbar({ tool: 'paint' });

        const radios = within(screen.getByRole('radiogroup', { name: 'Editing tools' })).getAllByRole('radio');
        expect(radios.map((radio) => radio.getAttribute('aria-label'))).toEqual([
            'Select',
            'Paint',
            'Chord',
            'Lasso',
            'Step input',
        ]);
        expect(radios.filter((radio) => radio.getAttribute('aria-checked') === 'true')).toEqual([tool('Paint')]);
    });

    it.each([
        ['Select', 'select'],
        ['Paint', 'paint'],
        ['Chord', 'chord'],
        ['Lasso', 'lasso'],
        ['Step input', 'step'],
    ])('chooses %s on a click', (name, chosen) => {
        renderToolbar();

        fireEvent.click(tool(name));

        expect(handlers.onChooseTool).toHaveBeenCalledExactlyOnceWith(chosen);
    });

    it('moves the focus between the tools with the arrows without choosing one', () => {
        renderToolbar();
        act(() => tool('Select').focus());

        fireEvent.keyDown(tool('Select'), { key: 'ArrowRight' });
        expect(tool('Paint')).toHaveFocus();
        fireEvent.keyDown(tool('Paint'), { key: 'ArrowLeft' });
        fireEvent.keyDown(tool('Select'), { key: 'ArrowLeft' });

        expect(tool('Step input')).toHaveFocus();
        expect(handlers.onChooseTool).not.toHaveBeenCalled();
    });

    it('lets Tab leave the tools from the key the arrows reached, and come back to the chosen one', () => {
        renderToolbar({ tool: 'step' });
        const stops = () => screen.getAllByRole('radio').filter((radio) => radio.tabIndex === 0);
        act(() => tool('Step input').focus());

        fireEvent.keyDown(tool('Step input'), { key: 'ArrowRight' });
        const inside = stops();
        act(() => screen.getByRole('button', { name: 'Verse' }).focus());

        expect(inside).toEqual([tool('Select')]);
        expect(stops()).toEqual([tool('Step input')]);
    });

    it('shows the chord type on the chosen Chord key and lists the types on a second click', () => {
        renderToolbar({ tool: 'chord' });

        fireEvent.click(tool('Chord, major'));
        const types = screen.getAllByRole('menuitemradio');
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'minor' }));

        expect(types).toHaveLength(17);
        expect(handlers.onChordTypeChange).toHaveBeenCalledExactlyOnceWith('minor');
        expect(handlers.onChooseTool).not.toHaveBeenCalled();
    });

    it('names the list it controls only while the list is open', () => {
        renderToolbar({ tool: 'chord' });
        const key = tool('Chord, major');
        const closed = key.getAttribute('aria-controls');

        fireEvent.click(key);
        const list = screen.getByRole('menu');

        expect(closed).toBeNull();
        expect(list.id).not.toBe('');
        expect(key).toHaveAttribute('aria-controls', list.id);
        expect(within(list).getByRole('menuitemradio', { name: 'major' })).toBeVisible();
        expect(key).toHaveAttribute('data-popup-open');

        fireEvent.keyDown(list, { key: 'Escape' });

        expect(key).not.toHaveAttribute('aria-controls');
        expect(key).not.toHaveAttribute('data-popup-open');
    });

    it.each<[ToolbarProps['tool'], string, string]>([
        ['chord', 'Chord, major', 'Chord: press again to choose the type'],
        ['select', 'Chord', 'Chord'],
    ])('describes the Chord key while the tool is %s', async (chosenTool, name, words) => {
        renderToolbar({ tool: chosenTool });

        act(() => tool(name).focus());

        expect((await screen.findByRole('tooltip')).textContent).toBe(words);
    });

    it('lists the chord types on arrow down', () => {
        renderToolbar({ tool: 'chord' });

        fireEvent.keyDown(tool('Chord, major'), { key: 'ArrowDown' });

        expect(screen.getByRole('menuitemradio', { name: 'major' })).toHaveAttribute('aria-checked', 'true');
    });

    it('offers the four Snap values and reports the chosen one', () => {
        renderToolbar();

        fireEvent.keyDown(screen.getByRole('button', { name: 'Snap 1/16' }), { key: 'Enter' });
        const values = screen.getAllByRole('menuitemradio');
        expect(values.map((value) => value.textContent)).toEqual(['1/4', '1/8', '1/16', '1/32']);
        expect(screen.getByRole('menuitemradio', { name: '1/16' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(screen.getByRole('menuitemradio', { name: '1/32' }));

        expect(handlers.onGridSnapChange).toHaveBeenCalledExactlyOnceWith(0.125);
    });

    it('names the key and the scale on the Scale slot, and the scale alone when it is chromatic', () => {
        const toolbar = renderToolbar({ scaleRoot: 5, scaleType: 'minor' });
        expect(screen.getByTestId('toolbar-scale')).toHaveTextContent('F Minor');

        toolbar.rerender(<Toolbar scaleRoot={5} scaleType="chromatic" />);

        expect(screen.getByTestId('toolbar-scale')).toHaveTextContent('Chromatic');
        expect(screen.getByTestId('toolbar-scale')).not.toHaveTextContent('F');
    });

    it('chooses a root and a scale type from the Scale window and returns the focus on Escape', async () => {
        renderToolbar();
        const slot = screen.getByTestId('toolbar-scale');
        act(() => slot.focus());
        const scale = openScale();

        const roots = within(scale).getByRole('radiogroup', { name: 'Scale root note' });
        const types = within(scale).getByRole('radiogroup', { name: 'Scale type' });
        expect(within(roots).getAllByRole('radio')).toHaveLength(12);
        expect(within(roots).getByRole('radio', { name: 'C' })).toHaveAttribute('aria-checked', 'true');
        expect(within(types).getByRole('radio', { name: 'Chromatic' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(within(roots).getByRole('radio', { name: 'D#' }));
        fireEvent.click(within(types).getByRole('radio', { name: 'Minor' }));
        fireEvent.keyDown(scale, { key: 'Escape' });

        expect(handlers.onScaleRootChange).toHaveBeenCalledExactlyOnceWith(3);
        expect(handlers.onScaleTypeChange).toHaveBeenCalledExactlyOnceWith('minor');
        expect(screen.queryByRole('dialog', { name: 'Scale' })).not.toBeInTheDocument();
        await waitFor(() => expect(slot).toHaveFocus());
    });

    const SCALE_TYPES = [
        ['major', 'Major'],
        ['minor', 'Minor'],
        ['harmonicMinor', 'Harmonic Minor'],
        ['melodicMinor', 'Melodic Minor'],
        ['dorian', 'Dorian'],
        ['phrygian', 'Phrygian'],
        ['lydian', 'Lydian'],
        ['mixolydian', 'Mixolydian'],
        ['pentatonicMajor', 'Pentatonic Major'],
        ['pentatonicMinor', 'Pentatonic Minor'],
        ['blues', 'Blues'],
        ['wholeTone', 'Whole Tone'],
        ['diminished', 'Diminished'],
        ['chromatic', 'Chromatic'],
    ];

    it('lists every scale type by its name as a word, under its identifier', () => {
        renderToolbar();

        const types = within(openScale()).getByRole('radiogroup', { name: 'Scale type' });
        const listed = within(types)
            .getAllByRole('radio')
            .map((type) => [type.getAttribute('value'), type.textContent]);

        expect(listed).toEqual(SCALE_TYPES);
    });

    it('reports each scale type by its own identifier when chosen', () => {
        // A chosen type reports nothing when chosen again, so none may be chosen at the start.
        renderToolbar({ scaleType: 'none' });
        const types = within(openScale()).getByRole('radiogroup', { name: 'Scale type' });

        for (const [, name] of SCALE_TYPES) {
            fireEvent.click(within(types).getByRole('radio', { name }));
        }

        expect(handlers.onScaleTypeChange.mock.calls).toEqual(SCALE_TYPES.map(([value]) => [value]));
    });

    it('keeps the Scale slot at its width and cuts a long scale name inside it', () => {
        renderToolbar({ scaleType: 'pentatonicMajor' });

        const slot = screen.getByTestId('toolbar-scale');

        expect(slot).toHaveStyle({ minWidth: '96px' });
        expect(within(slot).getByText('C Pentatonic Major')).toHaveClass('min-w-0', 'truncate');
    });

    it('presses Fold and Constrain only while they are on', () => {
        renderToolbar({ isFolded: true });

        fireEvent.click(screen.getByRole('button', { name: 'Constrain notes to scale' }));

        expect(screen.getByRole('button', { name: 'Toggle fold to scale' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Constrain notes to scale' })).toHaveAttribute(
            'aria-pressed',
            'false'
        );
        expect(handlers.onToggleConstrainToScale).toHaveBeenCalledOnce();
    });

    it('turns Fold on from the row', () => {
        renderToolbar();

        fireEvent.click(screen.getByRole('button', { name: 'Toggle fold to scale' }));

        expect(handlers.onToggleFolded).toHaveBeenCalledOnce();
    });

    it.each([
        ['Ghost notes', 'true', handlers.onToggleGhostNotes],
        ['Preview on hover', 'false', handlers.onToggleNotePreview],
        [/^First lane\s*Velocity$/, 'true', handlers.onToggleFirstLane],
        [/^Second lane$/, 'false', handlers.onToggleExpressionView],
    ])('toggles %s from its Options row', (name, checked, handler) => {
        renderToolbar();
        const row = within(openOptions()).getByRole('checkbox', { name });
        expect(row).toHaveAttribute('aria-checked', checked);

        fireEvent.click(row);

        expect(handler).toHaveBeenCalledOnce();
    });

    it.each([
        { shown: true, first: /^First lane\s*Velocity$/, second: /^Second lane\s*Velocity$/ },
        { shown: false, first: /^First lane$/, second: /^Second lane$/ },
    ])('says what a lane shows only while the lane is shown: $shown', ({ shown, first, second }) => {
        renderToolbar({
            firstLane: { shown, name: 'Velocity', onToggle: handlers.onToggleFirstLane },
            showExpressionView: shown,
        });

        const options = openOptions();

        expect(within(options).getByRole('checkbox', { name: first })).toHaveAttribute('aria-checked', String(shown));
        expect(within(options).getByRole('checkbox', { name: second })).toHaveAttribute('aria-checked', String(shown));
    });

    it('opens the note navigator from its Options row and leaves Options', () => {
        renderToolbar();

        fireEvent.click(within(openOptions()).getByRole('button', { name: 'Note navigator…' }));

        expect(handlers.onOpenNavigator).toHaveBeenCalledOnce();
        expect(screen.queryByRole('dialog', { name: 'Options' })).not.toBeInTheDocument();
    });

    it('offers no choice of second lane to an instrument that plays none of them (MD-2)', () => {
        renderToolbar({ showExpressionView: true });

        const options = openOptions();

        expect(within(options).queryByRole('radiogroup', { name: 'Second lane shows' })).not.toBeInTheDocument();
    });

    it('offers the expression lanes the instrument plays and reports the chosen one (MD-2)', () => {
        renderToolbar({ showExpressionView: true, mpeExpressionLanes: ['pressure', 'slide', 'pitchBend'] });
        const lanes = within(openOptions()).getByRole('radiogroup', { name: 'Second lane shows' });

        const names = within(lanes)
            .getAllByRole('radio')
            .map((lane) => lane.textContent);
        fireEvent.click(within(lanes).getByRole('radio', { name: 'Slide' }));

        expect(names).toEqual(['Velocity', 'Pressure', 'Slide', 'Pitch Bend']);
        expect(handlers.onActiveExpressionLaneChange).toHaveBeenCalledExactlyOnceWith('slide');
    });

    it('still offers Velocity when the instrument no longer plays the chosen lane', () => {
        renderToolbar({ showExpressionView: true, activeExpressionLane: 'pressure' });

        fireEvent.click(within(openOptions()).getByRole('radio', { name: 'Velocity' }));

        expect(handlers.onActiveExpressionLaneChange).toHaveBeenCalledExactlyOnceWith('velocity');
    });
});

describe('PianoRollToolbar in a narrow row', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    const rowSliders = () => screen.queryAllByRole('slider');
    const rowKey = (name: string) => screen.queryByRole('button', { name });

    it.each([
        { width: 1280, sliders: 2, constrain: true, fold: true, scale: true, snap: true },
        { width: 800, sliders: 0, constrain: true, fold: true, scale: true, snap: true },
        { width: 640, sliders: 0, constrain: false, fold: true, scale: true, snap: true },
        { width: 600, sliders: 0, constrain: false, fold: false, scale: true, snap: true },
        { width: 500, sliders: 0, constrain: false, fold: false, scale: false, snap: true },
        { width: 390, sliders: 0, constrain: false, fold: false, scale: false, snap: false },
    ])('keeps what fits at $width px', ({ width, sliders, constrain, fold, scale, snap }) => {
        measured.width = width;

        renderToolbar();

        expect(rowSliders()).toHaveLength(sliders);
        expect(screen.queryAllByRole('button', { name: 'Constrain notes to scale' })).toHaveLength(Number(constrain));
        expect(screen.queryAllByRole('button', { name: 'Toggle fold to scale' })).toHaveLength(Number(fold));
        expect(screen.queryAllByTestId('toolbar-scale')).toHaveLength(Number(scale));
        expect(screen.queryAllByTestId('toolbar-snap')).toHaveLength(Number(snap));
    });

    it('keeps a key that is on in the row while Options also lists it', () => {
        measured.width = 540;

        renderToolbar({ isFolded: true, constrainToScale: true });

        expect(rowKey('Toggle fold to scale')).toHaveAttribute('aria-pressed', 'true');
        expect(rowKey('Constrain notes to scale')).toHaveAttribute('aria-pressed', 'true');
        const options = openOptions();
        expect(within(options).getByRole('checkbox', { name: 'Fold' })).toHaveAttribute('aria-checked', 'true');
        expect(within(options).getByRole('checkbox', { name: 'Constrain' })).toHaveAttribute('aria-checked', 'true');
    });

    it('takes a key that is on out of the row where five tool keys leave it no room, on in Options', () => {
        measured.width = 400;

        renderToolbar({ isFolded: true, constrainToScale: true });

        expect(rowKey('Toggle fold to scale')).not.toBeInTheDocument();
        expect(rowKey('Constrain notes to scale')).not.toBeInTheDocument();
        const options = openOptions();
        expect(within(options).getByRole('checkbox', { name: 'Fold' })).toHaveAttribute('aria-checked', 'true');
        expect(within(options).getByRole('checkbox', { name: 'Constrain' })).toHaveAttribute('aria-checked', 'true');
    });

    it('opens the Snap choices from their Options row and leaves Options open', () => {
        measured.width = 390;
        renderToolbar();
        const snap = within(openOptions()).getByRole('button', { name: 'Snap 1/16' });

        fireEvent.keyDown(snap, { key: 'Enter' });
        fireEvent.click(screen.getByRole('menuitemradio', { name: '1/8' }));

        expect(handlers.onGridSnapChange).toHaveBeenCalledExactlyOnceWith(0.5);
        expect(screen.getByRole('dialog', { name: 'Options' })).toBeInTheDocument();
    });

    it('closes the Scale window and then Options with one Escape each', () => {
        measured.width = 390;
        renderToolbar();
        fireEvent.click(within(openOptions()).getByRole('button', { name: 'Scale, Chromatic' }));
        const root = within(screen.getByRole('dialog', { name: 'Scale' })).getByRole('radio', { name: 'D' });
        fireEvent.click(root);

        fireEvent.keyDown(root, { key: 'Escape' });
        const afterOne = screen.queryByRole('dialog', { name: 'Options' });
        const scaleAfterOne = screen.queryByRole('dialog', { name: 'Scale' });
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

        expect(handlers.onScaleRootChange).toHaveBeenCalledExactlyOnceWith(2);
        expect(scaleAfterOne).not.toBeInTheDocument();
        expect(afterOne).not.toBeNull();
        expect(screen.queryByRole('dialog', { name: 'Options' })).not.toBeInTheDocument();
    });

    it('hands the focus to Options when the focused Snap slot leaves the row', () => {
        measured.width = 1280;
        const toolbar = renderToolbar();
        act(() => screen.getByTestId('toolbar-snap').focus());

        measured.width = 390;
        toolbar.rerender(<Toolbar />);

        expect(screen.getByRole('button', { name: 'Options' })).toHaveFocus();
    });

    it('draws Options as an ellipsis alone in the narrowest row, by the same name, and takes the focus back', async () => {
        measured.width = 218;
        renderToolbar();
        const key = screen.getByRole('button', { name: 'Options' });
        const word = key.textContent;
        act(() => key.focus());

        const icon = key.querySelector('svg.lucide-ellipsis');
        fireEvent.click(key);
        fireEvent.keyDown(screen.getByRole('dialog', { name: 'Options' }), { key: 'Escape' });

        expect(word).toBe('');
        expect(icon).not.toBeNull();
        expect(key).toHaveAttribute('data-testid', 'toolbar-options');
        expect(screen.queryByRole('dialog', { name: 'Options' })).not.toBeInTheDocument();
        await waitFor(() => expect(key).toHaveFocus());
    });

    it.each([
        { from: 265, to: 264 },
        { from: 264, to: 265 },
    ])('keeps the Options key, its focus and its open list from $from px to $to px', ({ from, to }) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        measured.width = from;
        const toolbar = renderToolbar();
        const key = screen.getByRole('button', { name: 'Options' });
        const list = openOptions();
        act(() => key.focus());

        measured.width = to;
        toolbar.rerender(<Toolbar />);

        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        warn.mockRestore();
        error.mockRestore();
        expect(screen.getByRole('button', { name: 'Options' })).toBe(key);
        expect(key).toHaveFocus();
        expect(screen.getByRole('dialog', { name: 'Options' })).toBe(list);
        expect(key).toHaveAttribute('aria-expanded', 'true');
    });

    it.each([
        { width: 265, described: false },
        { width: 264, described: true },
    ])('describes the focused Options key only as an ellipsis: $width px', ({ width, described }) => {
        measured.width = width;
        renderToolbar();
        const key = screen.getByRole('button', { name: 'Options' });

        act(() => key.focus());

        expect(key.hasAttribute('aria-describedby')).toBe(described);
    });

    it('presses the ellipsis in while its list is open', () => {
        measured.width = 264;
        renderToolbar();
        const key = screen.getByRole('button', { name: 'Options' });

        openOptions();

        expect(key).toHaveAttribute('aria-expanded', 'true');
        expect(key).toHaveClass('aria-expanded:daw-key-on', 'aria-expanded:text-text-primary');
    });

    it('shows no tooltip over an ellipsis that lost the focus while the key showed its word', () => {
        measured.width = 218;
        const toolbar = renderToolbar();
        const key = screen.getByRole('button', { name: 'Options' });
        act(() => key.focus());

        measured.width = 1280;
        toolbar.rerender(<Toolbar />);
        act(() => screen.getByRole('button', { name: 'Verse' }).focus());
        measured.width = 218;
        toolbar.rerender(<Toolbar />);

        expect(key).not.toHaveFocus();
        expect(key).not.toHaveAttribute('aria-describedby');
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });

    const toolMenuKey = (name: string) => screen.getByRole('button', { name: `Tool: ${name}` });

    it('folds the five tools into one key whose menu chooses a tool and gives the focus back', async () => {
        measured.width = 218;
        renderToolbar();
        const key = toolMenuKey('Select');

        fireEvent.keyDown(key, { key: 'Enter' });
        const names = screen.getAllByRole('menuitemradio').map((item) => item.textContent);
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Paint' }));

        expect(screen.queryByRole('radiogroup', { name: 'Editing tools' })).not.toBeInTheDocument();
        expect(names).toEqual(['Select', 'Paint', 'Chord', 'Lasso', 'Step input']);
        expect(handlers.onChooseTool).toHaveBeenCalledExactlyOnceWith('paint');
        await waitFor(() => expect(key).toHaveFocus());
    });

    it('lists the chord types under the tools while Chord is chosen', () => {
        measured.width = 218;
        renderToolbar({ tool: 'chord' });

        fireEvent.keyDown(toolMenuKey('Chord'), { key: 'Enter' });
        const types = screen.getByRole('group', { name: 'Chord type' });
        fireEvent.click(within(types).getByRole('menuitemradio', { name: 'minor' }));

        expect(handlers.onChordTypeChange).toHaveBeenCalledExactlyOnceWith('minor');
    });

    it('hands the focus from a tool key to the folded key and back to the chosen tool', () => {
        measured.width = 1280;
        const toolbar = renderToolbar({ tool: 'paint' });
        act(() => tool('Paint').focus());

        measured.width = 218;
        toolbar.rerender(<Toolbar tool="paint" />);
        expect(toolMenuKey('Paint')).toHaveFocus();
        measured.width = 1280;
        toolbar.rerender(<Toolbar tool="paint" />);

        expect(tool('Paint')).toHaveFocus();
    });

    it('works the moved sliders and keys from Options', () => {
        measured.width = 540;
        renderToolbar();
        const options = openOptions();

        fireEvent.click(within(options).getByRole('checkbox', { name: 'Fold' }));
        fireEvent.click(within(options).getByRole('checkbox', { name: 'Constrain' }));
        fireEvent.keyDown(within(options).getByRole('slider', { name: 'Vertical zoom' }), { key: 'End' });
        fireEvent.keyDown(within(options).getByRole('slider', { name: 'Horizontal zoom' }), { key: 'End' });

        expect(handlers.onToggleFolded).toHaveBeenCalledOnce();
        expect(handlers.onToggleConstrainToScale).toHaveBeenCalledOnce();
        expect(handlers.onRowHeightChange).toHaveBeenCalledWith(32);
        expect(handlers.onZoomChange).toHaveBeenCalledWith(4);
    });

    it('lays both zoom rows of Options on one grid, so that their tracks line up', () => {
        measured.width = 540;
        renderToolbar();
        const options = openOptions();

        const horizontal = within(options).getByTestId('toolbar-zoom');
        const vertical = within(options).getByTestId('toolbar-vertical-zoom');

        expect(vertical.parentElement).toBe(horizontal.parentElement);
        expect(horizontal.parentElement).toHaveClass('grid', 'grid-cols-[auto_minmax(0,1fr)]');
        expect(horizontal).toHaveClass('grid', 'col-span-2', 'grid-cols-subgrid');
        expect(vertical).toHaveClass('grid', 'col-span-2', 'grid-cols-subgrid');
    });

    it('hands the focus to Options when the focused control leaves the row', () => {
        measured.width = 1280;
        const toolbar = renderToolbar();
        act(() => screen.getByRole('button', { name: 'Toggle fold to scale' }).focus());

        measured.width = 540;
        toolbar.rerender(<Toolbar />);

        expect(screen.getByRole('button', { name: 'Options' })).toHaveFocus();
    });

    it('leaves the focus where it went after a control was left, when that control leaves the row later', () => {
        measured.width = 1280;
        const toolbar = renderToolbar();
        const fold = screen.getByRole('button', { name: 'Toggle fold to scale' });
        act(() => fold.focus());
        act(() => fold.blur());

        measured.width = 540;
        toolbar.rerender(<Toolbar />);

        expect(document.body).toHaveFocus();
    });

    it('hands the focus to Options when a focused row of its list goes back to the toolbar', () => {
        measured.width = 540;
        const toolbar = renderToolbar();
        const row = within(openOptions()).getByRole('checkbox', { name: 'Fold' });
        act(() => row.focus());

        measured.width = 1280;
        toolbar.rerender(<Toolbar />);

        expect(row).not.toBeInTheDocument();
        expect(screen.getByTestId('toolbar-options')).toHaveFocus();
    });

    it('hands no focus on after the pointer, so that the next Space is left to playback', () => {
        measured.width = 1280;
        const toolbar = renderToolbar();
        const fold = screen.getByRole('button', { name: 'Toggle fold to scale' });
        fireEvent.pointerDown(fold);
        act(() => fold.focus());

        measured.width = 540;
        toolbar.rerender(<Toolbar />);

        expect(document.body).toHaveFocus();
    });

    it('keeps the focus the pointer’s when Space follows the click, so a later resize hands nothing on', () => {
        measured.width = 1280;
        const toolbar = renderToolbar();
        const fold = screen.getByRole('button', { name: 'Toggle fold to scale' });
        fireEvent.pointerDown(fold);
        act(() => fold.focus());
        fireEvent.click(fold);
        fireEvent.keyDown(fold, { key: ' ' });
        fireEvent.keyUp(fold, { key: ' ' });

        measured.width = 540;
        toolbar.rerender(<Toolbar />);

        expect(document.body).toHaveFocus();
    });

    it.each([
        {
            window: 'Scale window',
            open: () => fireEvent.click(screen.getByTestId('toolbar-scale')),
            choice: () => screen.getByRole('radio', { name: 'D' }),
        },
        {
            window: 'Snap menu',
            open: () => fireEvent.keyDown(screen.getByTestId('toolbar-snap'), { key: 'Enter' }),
            choice: () => screen.getByRole('menuitemradio', { name: '1/8' }),
        },
    ])('hands the focus to Options when the $window opened from a row of it goes too', ({ open, choice }) => {
        measured.width = 390;
        const toolbar = renderToolbar();
        openOptions();
        open();
        const focused = choice();
        act(() => focused.focus());

        measured.width = 1280;
        toolbar.rerender(<Toolbar />);

        expect(focused).not.toBeInTheDocument();
        expect(screen.getByTestId('toolbar-options')).toHaveFocus();
    });

    it('hands the focus on again once the keys have been used', () => {
        measured.width = 1280;
        const toolbar = renderToolbar();
        const fold = screen.getByRole('button', { name: 'Toggle fold to scale' });
        fireEvent.pointerDown(fold);
        act(() => fold.focus());
        fireEvent.keyUp(fold, { key: 'Tab' });

        measured.width = 540;
        toolbar.rerender(<Toolbar />);

        expect(screen.getByRole('button', { name: 'Options' })).toHaveFocus();
    });
});
