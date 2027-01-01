import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import { disableLooping, seekPlayhead, setLoopRegion } from '#/modules/Transport/useCases';
import { liftSignalColor } from '#/utils/UI/signalInk';

import { MARKER_COLOR_PRESETS } from '../../../models/ColorPalette';
import { type Marker } from '../../../models/Marker';
import { markerStore } from '../../../stores/markerStore';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { cancelActiveTimelineGesture } from '../../../useCases/timelineInteractions/cancelActiveTimelineGesture';
import { BeatRulerBar } from '../BeatRulerBar';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    seekPlayhead: vi.fn(),
    setLoopRegion: vi.fn(),
    disableLooping: vi.fn(),
}));

const marker = (name: string, beat: number): Marker => ({ id: name, name, beat, color: MARKER_COLOR_PRESETS[0] });

function seedMarkers(...markers: Marker[]): void {
    markerStore.set({ markers, sections: [] });
}

function showView(pixelsPerBeat: number, scrollX = 0): void {
    timelineViewStore.set({ scrollX, scrollY: 0, pixelsPerBeat, autoScrollEnabled: true });
}

const ruler = () => screen.getByLabelText('Beat ruler');
const flag = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}, bar`) });
const group = () => screen.getByRole('group', { name: 'Timeline markers' });
const announcement = () => screen.getByRole('status').textContent;

/** A press on the flag and a pointer that travels to `toX` before the release. */
function dragFlag(name: string, fromX: number, toX: number): void {
    fireEvent.mouseDown(flag(name), { button: 0, clientX: fromX });
    fireEvent.mouseMove(window, { clientX: toX });
    fireEvent.mouseUp(window, { clientX: toX });
}

async function pressKey(target: Element, init: KeyboardEventInit): Promise<boolean> {
    let notClaimed = true;
    await act(async () => {
        notClaimed = fireEvent.keyDown(target, init);
    });
    return !notClaimed;
}

function focusFlag(name: string): HTMLElement {
    const button = flag(name);
    act(() => button.focus());
    return button;
}

function firstEnabledMenuEntry(menu: HTMLElement): HTMLElement {
    const entries = Array.from(
        menu.querySelectorAll<HTMLElement>(
            'button, a[href], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]'
        )
    );
    const entry = entries.find(
        (candidate) => !candidate.hasAttribute('disabled') && candidate.getAttribute('aria-disabled') !== 'true'
    );
    if (!entry) {
        throw new Error('Expected the menu to have an enabled entry');
    }
    return entry;
}

const openMenu = (target: Element, clientX: number) => fireEvent.contextMenu(target, { clientX, clientY: 10 });

beforeEach(() => {
    vi.clearAllMocks();
    configureAutomergeStoragePort(null);
    showView(10);
    timeSignatureMapStore.set({ changes: [] });
    seedMarkers();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    seedMarkers();
});

describe('marker flags on the ruler', () => {
    it('adds no group and no tab stop while there are no markers', () => {
        render(<BeatRulerBar />);

        expect(screen.queryByRole('group')).not.toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        // A drag along the ruler must not select text.
        expect(ruler()).toHaveClass('select-none');
    });

    it('names each flag with its marker and position, in a group named for the markers', () => {
        seedMarkers(marker('Intro', 0), marker('Chorus', 17));
        render(<BeatRulerBar />);

        expect(within(group()).getAllByRole('button')).toHaveLength(2);
        expect(flag('Chorus')).toHaveAccessibleName('Chorus, bar 5, beat 2');
        expect(flag('Chorus')).toHaveAttribute('title', 'Chorus');
    });

    it('counts the position through the meter map', () => {
        timeSignatureMapStore.set({ changes: [{ id: 'ts-1', beat: 0, numerator: 3, denominator: 4 }] });
        seedMarkers(marker('Verse', 24));
        render(<BeatRulerBar />);

        expect(flag('Verse')).toHaveAccessibleName('Verse, bar 9, beat 1');
    });

    it('draws each name on the ruler canvas and moves a numbered bar past its cloth', () => {
        const context = document.createElement('canvas').getContext('2d')!;
        const drawn = vi.spyOn(context, 'fillText');
        vi.spyOn(HTMLCanvasElement.prototype, 'offsetWidth', 'get').mockReturnValue(1000);
        showView(20);
        seedMarkers(marker('Intro', 8), marker('Chorus', 17));

        render(<BeatRulerBar />);

        const labels = drawn.mock.calls.map(([text, x]) => [text, x]);
        expect(labels).toContainEqual(['Intro', expect.any(Number)]);
        expect(labels).toContainEqual(['Chorus', 17 * 20 + 11]);
        // Bar 3 stands on the flag: cloth to 168px, number at 171px rather than at 165px.
        expect(labels).toContainEqual(['3', 171]);
    });

    it.each([20, 4, 2])(
        'keeps every marker’s button named in full at %ipx a beat, also where the canvas draws no name',
        (pixelsPerBeat) => {
            const context = document.createElement('canvas').getContext('2d')!;
            // The stand-in measures every text as empty, which would leave room for any name.
            vi.spyOn(context, 'measureText').mockImplementation(
                (text) =>
                    ({ width: text.length * 6, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 3 }) as TextMetrics
            );
            const drawn = vi.spyOn(context, 'fillText');
            vi.spyOn(HTMLCanvasElement.prototype, 'offsetWidth', 'get').mockReturnValue(1000);
            vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
            showView(pixelsPerBeat);
            const names = ['Intro', 'Verse', 'Build', 'Drop', 'The long outro with every string player tacet'];
            seedMarkers(...names.map((name, index) => marker(name, 8 + index)));

            render(<BeatRulerBar />);

            expect(within(group()).getAllByRole('button')).toHaveLength(names.length);
            for (const name of names) {
                expect(flag(name)).toHaveAttribute('title', name);
            }
            const drawnTexts = drawn.mock.calls.map(([text]) => text);
            expect(names.filter((name) => !drawnTexts.includes(name))).not.toEqual([]);
        }
    );

    it('stands a pole on beat times the zoom less the scroll, cloth below the loop line', () => {
        showView(12, 30);
        seedMarkers(marker('Verse', 8));
        render(<BeatRulerBar />);

        const pole = within(group()).getByTestId('marker-pole');
        expect(pole).toHaveStyle({ left: '66px', width: '1px' });
        // The loop line covers 3px to 5px.
        expect(pole).toHaveClass('top-[7px]');
        expect(flag('Verse')).toHaveClass('top-1.5');
        expect(within(flag('Verse')).getByTestId('marker-cloth')).toHaveClass('top-px');
    });

    it('leaves a flag scrolled out of the ruler undrawn', () => {
        showView(10, 100);
        seedMarkers(marker('Past', 0), marker('Shown', 20));
        render(<BeatRulerBar />);

        expect(screen.queryByRole('button', { name: /^Past/ })).not.toBeInTheDocument();
        expect(flag('Shown')).toBeInTheDocument();
    });
});

describe('a press on the ruler around the flags', () => {
    beforeEach(() => {
        seedMarkers(marker('Intro', 10));
    });

    it('never seeks, scrubs or ends the loop on a flag, and still seeks beside it', () => {
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseMove(flag('Intro'), { clientX: 104, buttons: 1 });
        fireEvent.mouseUp(flag('Intro'), { clientX: 104 });
        fireEvent.doubleClick(flag('Intro'));

        expect(seekPlayhead).not.toHaveBeenCalled();
        expect(disableLooping).not.toHaveBeenCalled();

        fireEvent.mouseDown(ruler(), { button: 0, clientX: 130 });

        expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(13);
    });

    it('never seeks for a press on the drawn name', () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
        render(<BeatRulerBar />);
        // The last child reaches over the name the canvas draws, right of the cloth.
        const name = flag('Intro').lastElementChild!;
        expect(name).not.toBe(within(flag('Intro')).getByTestId('marker-cloth'));

        fireEvent.mouseDown(name, { button: 0, clientX: 130 });
        fireEvent.mouseUp(name, { clientX: 130 });

        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it('seeks, loops and offers a marker at the beat under the pointer on a scrolled ruler', () => {
        showView(10, 100);
        render(<BeatRulerBar />);

        fireEvent.mouseDown(ruler(), { button: 0, clientX: 50 });
        fireEvent.mouseUp(ruler(), { clientX: 50 });
        expect(seekPlayhead).toHaveBeenLastCalledWith(15);

        fireEvent.mouseDown(ruler(), { button: 0, clientX: 50, shiftKey: true });
        fireEvent.mouseMove(ruler(), { clientX: 100, buttons: 1, shiftKey: true });
        fireEvent.mouseUp(ruler(), { clientX: 100, shiftKey: true });
        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(15, 20);

        openMenu(ruler(), 50);
        expect(screen.getByRole('button', { name: 'Add Marker at Beat 15' })).toBeInTheDocument();
    });

    it('keeps the add menu’s panel inside the window near its right edge', () => {
        render(<BeatRulerBar />);

        openMenu(ruler(), window.innerWidth - 5);

        expect(screen.getByRole('menu').style.left).toBe(`${String(window.innerWidth - 200)}px`);
    });

    it('sets the loop with Shift from the beat where a flag stands, and leaves the marker alone', () => {
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100, shiftKey: true });
        fireEvent.mouseMove(ruler(), { clientX: 180, buttons: 1, shiftKey: true });
        fireEvent.mouseUp(ruler(), { clientX: 180, shiftKey: true });

        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(10, 18);
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('opens no name field for a double press on a flag with Shift, and leaves the loop on', () => {
        render(<BeatRulerBar />);

        fireEvent.doubleClick(flag('Intro'), { shiftKey: true });

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(disableLooping).not.toHaveBeenCalled();
    });

    it('lets a scrub and a loop drag pass over a flag', () => {
        render(<BeatRulerBar />);

        fireEvent.mouseDown(ruler(), { button: 0, clientX: 50 });
        fireEvent.mouseMove(flag('Intro'), { clientX: 100, buttons: 1 });
        fireEvent.mouseUp(flag('Intro'));
        expect(seekPlayhead).toHaveBeenLastCalledWith(10);

        fireEvent.mouseDown(ruler(), { button: 0, clientX: 50, shiftKey: true });
        fireEvent.mouseMove(flag('Intro'), { clientX: 100, buttons: 1 });
        fireEvent.mouseUp(flag('Intro'));
        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(5, 10);
    });
});

describe('Ctrl with a left press', () => {
    beforeEach(() => {
        seedMarkers(marker('Intro', 10));
    });

    const onPlatform = (platform: string) => vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);

    /** What a browser sends for a Ctrl-press on macOS: the mousedown, then the context menu. */
    const ctrlClick = (target: Element, clientX: number) => {
        fireEvent.mouseDown(target, { button: 0, ctrlKey: true, clientX });
        fireEvent.contextMenu(target, { button: 0, ctrlKey: true, clientX, clientY: 10 });
    };

    it('only opens the add menu on the bare ruler on macOS', () => {
        onPlatform('MacIntel');
        render(<BeatRulerBar />);

        ctrlClick(ruler(), 200);
        fireEvent.mouseMove(ruler(), { clientX: 260, buttons: 1 });
        fireEvent.mouseUp(ruler(), { clientX: 260 });
        expect(screen.getByRole('button', { name: 'Add Marker at Beat 20' })).toBeInTheDocument();

        fireEvent.mouseDown(ruler(), { button: 0, ctrlKey: true, shiftKey: true, clientX: 200 });
        fireEvent.mouseMove(ruler(), { clientX: 260, buttons: 1 });
        fireEvent.mouseUp(ruler(), { clientX: 260 });

        expect(seekPlayhead).not.toHaveBeenCalled();
        expect(setLoopRegion).not.toHaveBeenCalled();
    });

    it('opens the flag menu on macOS without starting a drag', () => {
        onPlatform('MacIntel');
        render(<BeatRulerBar />);

        ctrlClick(flag('Intro'), 100);
        fireEvent.mouseMove(window, { clientX: 180 });
        fireEvent.mouseUp(window, { clientX: 180 });

        expect(screen.getByRole('button', { name: 'Rename Marker…' })).toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it.each(['Win32', 'Linux x86_64'])('still seeks and drags on %s', (platform) => {
        onPlatform(platform);
        render(<BeatRulerBar />);

        fireEvent.mouseDown(ruler(), { button: 0, ctrlKey: true, clientX: 200 });
        fireEvent.mouseUp(ruler(), { clientX: 200 });
        fireEvent.mouseDown(flag('Intro'), { button: 0, ctrlKey: true, clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 150 });
        fireEvent.mouseUp(window);

        expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(20);
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'moveMarker',
            payload: { markerId: 'Intro', beat: 15 },
        });
    });
});

describe('dragging a flag', () => {
    beforeEach(() => {
        seedMarkers(marker('Intro', 10));
    });

    const poleLeft = () => within(group()).getByTestId('marker-pole').style.left;

    it('previews live and moves the marker once on release', () => {
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 150 });
        expect(poleLeft()).toBe('150px');
        expect(executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.mouseUp(window);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'moveMarker',
            payload: { markerId: 'Intro', beat: 15 },
        });
    });

    it.each([
        { toX: 146, beat: 15 },
        { toX: 143, beat: 14 },
    ])('snaps a drag that lands between beats to the nearest whole beat, here $beat', ({ toX, beat }) => {
        render(<BeatRulerBar />);

        dragFlag('Intro', 100, toX);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'moveMarker',
            payload: { markerId: 'Intro', beat },
        });
    });

    it('writes nothing for a press without a move, a tremor, or a drag out and back', () => {
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseUp(window);
        dragFlag('Intro', 100, 102);
        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 150 });
        expect(poleLeft()).toBe('150px');
        fireEvent.mouseMove(window, { clientX: 100 });
        fireEvent.mouseUp(window, { clientX: 100 });

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('follows the pointer at another zoom on a scrolled ruler', () => {
        // Beat 10 at 20px, scrolled by 100px: the pole stands at 100px.
        showView(20, 100);
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 160 });
        expect(poleLeft()).toBe('160px');
        fireEvent.mouseUp(window, { clientX: 160 });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'moveMarker',
            payload: { markerId: 'Intro', beat: 13 },
        });
    });

    it('stops at beat 0 when dragged left past it', () => {
        render(<BeatRulerBar />);

        dragFlag('Intro', 100, -50);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'moveMarker',
            payload: { markerId: 'Intro', beat: 0 },
        });
    });

    it('leaves a marker between two beats there when the pointer only strays up or down', () => {
        seedMarkers(marker('Intro', 10.5));
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 105, clientY: 10 });
        fireEvent.mouseMove(window, { clientX: 105, clientY: 40 });
        fireEvent.mouseUp(window, { clientX: 105, clientY: 40 });

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('ignores a press with another button', () => {
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 2, clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 200 });
        fireEvent.mouseUp(window);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each([
        { way: 'the canceller Escape calls', cancel: () => expect(cancelActiveTimelineGesture()).toBe(true) },
        { way: 'a window blur', cancel: () => window.dispatchEvent(new Event('blur')) },
        {
            way: 'a hidden page',
            cancel: () => {
                vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
                document.dispatchEvent(new Event('visibilitychange'));
            },
        },
    ])('is cancelled by $way without a write', ({ cancel }) => {
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 150 });
        act(() => {
            cancel();
        });

        expect(poleLeft()).toBe('100px');
        fireEvent.mouseMove(window, { clientX: 200 });
        fireEvent.mouseUp(window);
        expect(poleLeft()).toBe('100px');
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('detaches its listeners when the ruler unmounts mid-drag', () => {
        const { unmount } = render(<BeatRulerBar />);
        const removed = vi.spyOn(window, 'removeEventListener');
        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 150 });

        unmount();
        fireEvent.mouseUp(window);

        expect(removed.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(['mousemove', 'mouseup']));
        expect(cancelActiveTimelineGesture()).toBe(false);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('opens no menu while a drag is in progress', () => {
        render(<BeatRulerBar />);
        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });

        openMenu(ruler(), 300);
        openMenu(flag('Intro'), 100);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        fireEvent.mouseUp(window);
    });
});

describe('the marker menus', () => {
    beforeEach(() => {
        showView(12);
        seedMarkers(marker('Intro', 10));
    });

    it('offers a marker at the beat under a right-click on the bare ruler, and adds it there', () => {
        render(<BeatRulerBar />);

        openMenu(ruler(), 100);
        const add = screen.getByRole('button', { name: 'Add Marker at Beat 8' });
        // The global shortcuts gate Delete on a menu role (#3618).
        expect(add.closest('[role="menu"]')).not.toBeNull();
        fireEvent.mouseDown(add, { button: 0 });
        fireEvent.click(add);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'addMarker',
            payload: { beat: 8, name: 'New Marker' },
        });
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    // With no section the arrange view draws no section row, so the first one is added here.
    it('offers a section at the beat under the same right-click, and adds it there', () => {
        render(<BeatRulerBar />);

        openMenu(ruler(), 100);
        const add = screen.getByRole('button', { name: 'Add Section at Beat 8' });
        fireEvent.mouseDown(add, { button: 0 });
        fireEvent.click(add);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'addSection',
            payload: { startBeat: 8, endBeat: 24, name: 'New Section' },
        });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('keeps the ruler menu as it is on a right-click inside it', () => {
        render(<BeatRulerBar />);
        openMenu(ruler(), 100);

        openMenu(screen.getByRole('menu'), 300);

        expect(screen.getByRole('button', { name: 'Add Marker at Beat 8' })).toBeInTheDocument();
    });

    it('keeps a flag menu as it is on a right-click inside it', () => {
        render(<BeatRulerBar />);
        openMenu(flag('Intro'), 120);

        openMenu(screen.getByRole('menu'), 300);

        expect(screen.getByRole('button', { name: 'Delete Marker' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Add Marker/ })).not.toBeInTheDocument();
    });

    it('offers rename, colour and delete on a flag', () => {
        render(<BeatRulerBar />);

        openMenu(flag('Intro'), 120);

        expect(screen.getByRole('button', { name: 'Rename Marker…' })).toBeInTheDocument();
        expect(screen.getByText('Color')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Delete Marker' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Add Marker/ })).not.toBeInTheDocument();
    });

    it('deletes the marker from its menu', async () => {
        render(<BeatRulerBar />);
        openMenu(flag('Intro'), 120);

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Delete Marker' }));
        });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'removeMarker',
            payload: { markerId: 'Intro' },
        });
    });

    it('sets the marker colour from a swatch', () => {
        render(<BeatRulerBar />);
        openMenu(flag('Intro'), 120);

        fireEvent.click(screen.getByRole('button', { name: 'Set color amber' }));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setMarkerColor',
            payload: { markerId: 'Intro', color: MARKER_COLOR_PRESETS[2] },
        });
    });

    it('closes on an outside press and stays open for a press inside', () => {
        render(<BeatRulerBar />);
        openMenu(flag('Intro'), 120);

        fireEvent.mouseDown(screen.getByText('Color'));
        expect(screen.getByRole('menu')).toBeInTheDocument();

        fireEvent.mouseDown(document.body);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
});

describe('renaming at the flag', () => {
    beforeEach(() => {
        seedMarkers(marker('Intro', 10), marker('Verse', 11));
    });

    it.each(['menu', 'double-click'])('preserves the marker draft and caret after %s rename entry', (entry) => {
        render(
            <>
                <button type="button">Prior control</button>
                <BeatRulerBar />
            </>
        );
        if (entry === 'menu') {
            screen.getByRole('button', { name: 'Prior control' }).focus();
            openMenu(flag('Intro'), 100);
            const rename = screen.getByRole('button', { name: 'Rename Marker…' });
            act(() => rename.focus());
            fireEvent.click(rename);
        } else {
            fireEvent.doubleClick(flag('Intro'));
        }

        const input = screen.getByRole<HTMLInputElement>('textbox');
        expect(input).toHaveFocus();
        expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);

        const typeCharacter = (character: string) => {
            input.setRangeText(character, input.selectionStart!, input.selectionEnd!, 'end');
            fireEvent.input(input, { data: character, inputType: 'insertText' });
        };
        for (const character of 'Verse') {
            typeCharacter(character);
        }
        expect(input).toHaveValue('Verse');
        expect([input.selectionStart, input.selectionEnd]).toEqual([5, 5]);

        input.setSelectionRange(2, 2);
        typeCharacter('X');
        typeCharacter('Y');
        expect(input).toHaveValue('VeXYrse');
        expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);
        fireEvent.doubleClick(input);
        expect(input).toHaveValue('VeXYrse');

        input.setSelectionRange(2, 4);
        typeCharacter('-');
        if (entry === 'menu') {
            fireEvent.keyDown(input, { key: 'Enter' });
        } else {
            act(() => screen.getByRole('button', { name: 'Prior control' }).focus());
        }
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameMarker',
            payload: { markerId: 'Intro', name: 'Ve-rse' },
        });
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('lets the mouse select in the field without moving the marker or seeking', () => {
        render(<BeatRulerBar />);
        fireEvent.doubleClick(flag('Intro'));
        const input = screen.getByRole('textbox');

        expect(fireEvent.mouseDown(input, { button: 0, clientX: 105 })).toBe(true);
        fireEvent.mouseMove(window, { clientX: 155 });
        fireEvent.mouseUp(window, { clientX: 155 });
        fireEvent.doubleClick(input);

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(seekPlayhead).not.toHaveBeenCalled();
        expect(disableLooping).not.toHaveBeenCalled();
    });

    it('keeps a double-click, a right-click and a held finger on the field from the ruler', () => {
        vi.useFakeTimers();
        render(<BeatRulerBar />);
        fireEvent.doubleClick(flag('Intro'));
        const input = screen.getByRole('textbox');

        fireEvent.doubleClick(input);
        // Not prevented, so the browser's own text menu still opens.
        expect(fireEvent.contextMenu(input, { clientX: 120, clientY: 10 })).toBe(true);
        fireEvent.pointerDown(input, { pointerType: 'touch', pointerId: 1, clientX: 120, clientY: 10 });
        act(() => {
            vi.advanceTimersByTime(500);
        });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(disableLooping).not.toHaveBeenCalled();
    });

    it('cancels on Escape and returns focus to the flag a key opened the field from', () => {
        render(<BeatRulerBar />);
        act(() => flag('Intro').focus());
        fireEvent.keyDown(flag('Intro'), { key: 'Enter' });
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: 'Ignore' } });

        fireEvent.keyDown(input, { key: 'Escape' });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(flag('Intro')).toHaveFocus();
    });

    it('changes nothing for an empty name', () => {
        render(<BeatRulerBar />);
        fireEvent.doubleClick(flag('Intro'));
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: '   ' } });

        fireEvent.blur(input);

        expect(input).not.toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('keeps the pole and cloth drawn, and only the name gives way to the field', () => {
        const context = document.createElement('canvas').getContext('2d')!;
        const drawn = vi.spyOn(context, 'fillText');
        vi.spyOn(HTMLCanvasElement.prototype, 'offsetWidth', 'get').mockReturnValue(1000);
        showView(40);
        render(<BeatRulerBar />);
        drawn.mockClear();

        fireEvent.doubleClick(flag('Intro'));

        const labels = drawn.mock.calls.map(([text]) => text);
        expect(labels).toContain('Verse');
        expect(labels).not.toContain('Intro');
        expect(within(group()).getAllByTestId('marker-pole')).toHaveLength(2);
        expect(within(flag('Intro')).getByTestId('marker-cloth')).toBeInTheDocument();
    });

    it.each([
        [22, '0px'],
        [32, '5px'],
    ])('keeps flags and the name field in the middle of a %ipx ruler, as far down as the numbers', (height, top) => {
        render(<BeatRulerBar height={height} />);
        const group = screen.getByRole('group', { name: 'Timeline markers' });
        fireEvent.doubleClick(flag('Intro'));

        expect(group).toHaveStyle({ top });
        expect(group).toContainElement(flag('Intro'));
        expect(group).toContainElement(screen.getByRole('textbox'));
    });

    it('commits and neither drags nor seeks for a press on the flag being named', () => {
        render(<BeatRulerBar />);
        fireEvent.doubleClick(flag('Intro'));
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: 'Bridge' } });

        // Prevented, so the flag takes no focus; the field is ended all the same.
        expect(fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 })).toBe(false);
        fireEvent.mouseMove(window, { clientX: 160 });
        fireEvent.mouseUp(window);

        expect(input).not.toBeInTheDocument();
        expect(flag('Intro')).not.toHaveFocus();

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameMarker',
            payload: { markerId: 'Intro', name: 'Bridge' },
        });
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it('keeps the field focused when the menu that opened it from the keyboard closes', async () => {
        render(<BeatRulerBar />);
        const button = focusFlag('Intro');
        await pressKey(button, { key: 'F10', shiftKey: true });

        fireEvent.click(screen.getByRole('button', { name: 'Rename Marker…' }));

        expect(screen.getByRole('textbox')).toHaveFocus();
    });

    // That it covers them on screen is the browser spec's to show.
    it('has a fixed width and a layer above the flags that follow', () => {
        render(<BeatRulerBar />);

        fireEvent.doubleClick(flag('Intro'));

        expect(screen.getByRole('textbox')).toHaveClass('w-36', 'z-10');
        expect(flag('Verse')).toBeInTheDocument();
    });
});

describe('the flags by keyboard', () => {
    beforeEach(() => {
        // Array order is not beat order.
        seedMarkers(marker('Outro', 40), marker('Intro', 0), marker('Verse', 8));
        vi.mocked(executeUserAppAction).mockImplementation(async (action) => {
            const state = markerStore.value!;
            if (action.type === 'removeMarker') {
                markerStore.set({
                    ...state,
                    markers: state.markers.filter((candidate) => candidate.id !== action.payload.markerId),
                });
            }
        });
    });

    const tabStops = () =>
        within(group())
            .getAllByRole('button')
            .filter((button) => button.tabIndex === 0)
            .map((button) => button.title);

    it('are one tab stop that follows the arrows, Home and End in beat order', async () => {
        render(<BeatRulerBar />);
        expect(tabStops()).toEqual(['Intro']);

        expect(await pressKey(focusFlag('Intro'), { key: 'ArrowRight' })).toBe(true);
        expect(flag('Verse')).toHaveFocus();
        expect(tabStops()).toEqual(['Verse']);

        await pressKey(flag('Verse'), { key: 'End' });
        expect(flag('Outro')).toHaveFocus();
        expect(await pressKey(flag('Outro'), { key: 'ArrowRight' })).toBe(true);
        expect(flag('Outro')).toHaveFocus();

        await pressKey(flag('Outro'), { key: 'ArrowLeft' });
        expect(flag('Verse')).toHaveFocus();
        await pressKey(flag('Verse'), { key: 'Home' });
        expect(flag('Intro')).toHaveFocus();
        expect(tabStops()).toEqual(['Intro']);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('scrolls a flag that is off screen into view as it takes focus', async () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
        render(<BeatRulerBar />);
        expect(screen.queryByRole('button', { name: /^Outro/ })).not.toBeInTheDocument();

        await pressKey(focusFlag('Intro'), { key: 'End' });

        expect(flag('Outro')).toHaveFocus();
        // Beat 40 at 10px: its cloth ends at 408px, shown 24px inside a 200px ruler.
        expect(timelineViewStore.value?.scrollX).toBe(232);
    });

    it.each([
        { key: 'ArrowLeft', name: 'Verse', beat: 7 },
        { key: 'ArrowRight', name: 'Verse', beat: 9 },
    ])('moves a marker one beat with Alt+$key', async ({ key, name, beat }) => {
        render(<BeatRulerBar />);

        expect(await pressKey(focusFlag(name), { key, altKey: true })).toBe(true);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'moveMarker',
            payload: { markerId: name, beat },
        });
    });

    it('scrolls with a flag that Alt+Right moves past the right edge', async () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
        seedMarkers(marker('Edge', 19));
        vi.mocked(executeUserAppAction).mockImplementation(async () => {
            seedMarkers(marker('Edge', 20));
        });
        render(<BeatRulerBar />);
        const edge = focusFlag('Edge');
        // At 10px a beat its cloth ends at 198px, inside the 200px ruler.
        expect(timelineViewStore.value?.scrollX).toBe(0);

        await pressKey(edge, { key: 'ArrowRight', altKey: true });

        // Beat 20 ends its cloth at 208px, shown 24px inside the ruler.
        expect(timelineViewStore.value?.scrollX).toBe(32);
        expect(flag('Edge')).toHaveFocus();
    });

    it('claims Alt+Left at beat 0, which the browser would read as Back, and writes nothing', async () => {
        render(<BeatRulerBar />);

        expect(await pressKey(focusFlag('Intro'), { key: 'ArrowLeft', altKey: true })).toBe(true);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each(['Delete', 'Backspace'])('deletes on %s and focuses the next flag, else the previous', async (key) => {
        render(<BeatRulerBar />);

        expect(await pressKey(focusFlag('Verse'), { key })).toBe(true);
        expect(flag('Outro')).toHaveFocus();
        expect(announcement()).toBe('Verse deleted');

        await pressKey(flag('Outro'), { key });
        expect(flag('Intro')).toHaveFocus();

        await pressKey(flag('Intro'), { key });
        expect(ruler()).toHaveFocus();
        expect(screen.queryByRole('group')).not.toBeInTheDocument();

        act(() => ruler().blur());
        expect(ruler()).not.toHaveAttribute('tabindex');
    });

    it('moves the focus on after a delete from a menu a key opened', async () => {
        render(<BeatRulerBar />);
        await pressKey(focusFlag('Verse'), { key: 'F10', shiftKey: true });

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Delete Marker' }));
        });

        expect(flag('Outro')).toHaveFocus();
    });

    it('does not work through the markers while Delete is held', async () => {
        render(<BeatRulerBar />);

        expect(await pressKey(focusFlag('Verse'), { key: 'Delete', repeat: true })).toBe(true);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('keeps focus and says nothing when the delete is refused', async () => {
        vi.mocked(executeUserAppAction).mockResolvedValue(undefined);
        render(<BeatRulerBar />);

        await pressKey(focusFlag('Verse'), { key: 'Delete' });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'removeMarker',
            payload: { markerId: 'Verse' },
        });
        expect(flag('Verse')).toHaveFocus();
        expect(announcement()).toBe('');
    });

    it('returns the focus to the flag after a rename from a menu a key opened', async () => {
        render(<BeatRulerBar />);
        await pressKey(focusFlag('Verse'), { key: 'F10', shiftKey: true });
        fireEvent.click(screen.getByRole('button', { name: 'Rename Marker…' }));

        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(flag('Verse')).toHaveFocus();
    });

    it('takes no focus to the flag after a rename from a menu the mouse opened', () => {
        render(<BeatRulerBar />);
        openMenu(flag('Verse'), 80);
        fireEvent.click(screen.getByRole('button', { name: 'Rename Marker…' }));

        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(flag('Verse')).not.toHaveFocus();
    });

    it('takes no focus to a neighbour after a delete the mouse asked for', async () => {
        render(<BeatRulerBar />);
        openMenu(flag('Verse'), 80);

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Delete Marker' }));
        });

        expect(screen.queryByRole('button', { name: /^Verse/ })).not.toBeInTheDocument();
        expect(document.body).toHaveFocus();
    });

    it('scrolls a flag left of the ruler into view on Home', async () => {
        seedMarkers(marker('Verse', 8), marker('Outro', 40));
        showView(10, 300);
        render(<BeatRulerBar />);

        await pressKey(focusFlag('Outro'), { key: 'Home' });

        expect(flag('Verse')).toHaveFocus();
        // Beat 8 at 10px, shown 24px inside the ruler's left edge.
        expect(timelineViewStore.value?.scrollX).toBe(56);
    });

    it('scrolls a flag left of the ruler into view as Tab lands on it', () => {
        seedMarkers(marker('Verse', 8), marker('Outro', 40));
        render(<BeatRulerBar />);
        focusFlag('Verse');
        act(() => flag('Verse').blur());
        act(() => showView(10, 300));
        expect(flag('Verse')).toHaveAttribute('tabindex', '0');

        focusFlag('Verse');

        expect(timelineViewStore.value?.scrollX).toBe(56);
    });

    it('opens the name field on Enter', async () => {
        render(<BeatRulerBar />);

        expect(await pressKey(focusFlag('Verse'), { key: 'Enter' })).toBe(true);

        expect(screen.getByRole('textbox')).toHaveValue('Verse');
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
        expect(flag('Verse')).toHaveFocus();
    });

    it.each([{ key: 'ContextMenu' }, { key: 'F10', shiftKey: true }])(
        'opens the flag menu on $key and returns focus on close',
        async (init) => {
            render(<BeatRulerBar />);
            const button = focusFlag('Verse');
            button.getBoundingClientRect = () => new DOMRect(80, 6, 12, 16);

            expect(await pressKey(button, init)).toBe(true);

            const menu = screen.getByRole('menu');
            const entry = firstEnabledMenuEntry(menu);
            expect(entry).toHaveFocus();
            expect(menu).toHaveStyle({ left: '80px', top: '22px' });
            fireEvent.keyDown(entry, { key: 'Escape' });
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(flag('Verse')).toHaveFocus();
        }
    );

    it('leaves a key it does not handle to the shortcuts', async () => {
        render(<BeatRulerBar />);
        const button = focusFlag('Verse');

        expect(await pressKey(button, { key: 'z', metaKey: true })).toBe(false);
    });

    it('opens the name field on Space, as on Enter', async () => {
        render(<BeatRulerBar />);

        expect(await pressKey(focusFlag('Verse'), { key: ' ' })).toBe(true);

        expect(screen.getByRole('textbox')).toHaveValue('Verse');
    });

    it('speaks the same announcement again when a move repeats after an undo', async () => {
        vi.mocked(executeUserAppAction).mockImplementation(async (action) => {
            const state = markerStore.value!;
            if (action.type === 'moveMarker') {
                const { markerId, beat } = action.payload;
                markerStore.set({
                    ...state,
                    markers: state.markers.map((each) => (each.id === markerId ? { ...each, beat } : each)),
                });
            }
        });
        render(<BeatRulerBar />);
        await pressKey(focusFlag('Verse'), { key: 'ArrowRight', altKey: true });
        const first = screen.getByText('Verse moved to bar 3, beat 2');
        act(() => seedMarkers(marker('Outro', 40), marker('Intro', 0), marker('Verse', 8)));

        await pressKey(flag('Verse'), { key: 'ArrowRight', altKey: true });

        const second = screen.getByText('Verse moved to bar 3, beat 2');
        expect(second).not.toBe(first);
        expect(screen.getByRole('status')).toContainElement(second);
    });
});

describe('what a drag from the ruler may write', () => {
    beforeEach(() => {
        seedMarkers(marker('Intro', 10));
    });

    const poleLeft = () => within(group()).getByTestId('marker-pole').style.left;

    it('does not move a marker for a pixel of jitter in a click at two pixels a beat', () => {
        showView(2);
        render(<BeatRulerBar />);

        dragFlag('Intro', 20, 21);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('leaves a marker between two beats where it was after a drag out and back', () => {
        seedMarkers(marker('Intro', 10.5));
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 105 });
        fireEvent.mouseMove(window, { clientX: 150 });
        fireEvent.mouseMove(window, { clientX: 105 });
        expect(poleLeft()).toBe('105px');
        fireEvent.mouseUp(window, { clientX: 105 });

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('moves a marker one beat at two pixels a beat, dragged out and back to two pixels', () => {
        showView(2);
        render(<BeatRulerBar />);

        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 20 });
        fireEvent.mouseMove(window, { clientX: 60 });
        fireEvent.mouseMove(window, { clientX: 22 });
        fireEvent.mouseUp(window, { clientX: 22 });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'moveMarker',
            payload: { markerId: 'Intro', beat: 11 },
        });
    });

    it('writes a flag drag only on the release of the primary button', () => {
        render(<BeatRulerBar />);
        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 150 });

        fireEvent.mouseUp(window, { button: 2, clientX: 150 });
        expect(executeUserAppAction).not.toHaveBeenCalled();

        fireEvent.mouseUp(window, { button: 0, clientX: 150 });
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'moveMarker',
            payload: { markerId: 'Intro', beat: 15 },
        });
    });

    it('sets a loop only on the release of the primary button', () => {
        render(<BeatRulerBar />);
        fireEvent.mouseDown(ruler(), { button: 0, clientX: 200, shiftKey: true });
        fireEvent.mouseMove(ruler(), { clientX: 260, buttons: 1, shiftKey: true });

        fireEvent.mouseUp(ruler(), { button: 2, clientX: 260 });
        expect(setLoopRegion).not.toHaveBeenCalled();

        fireEvent.mouseUp(ruler(), { button: 0, clientX: 260 });
        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(20, 26);
    });

    it('drops the drag of a marker that was moved elsewhere while it was held', () => {
        render(<BeatRulerBar />);
        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 150 });
        act(() => seedMarkers(marker('Intro', 3)));

        fireEvent.mouseUp(window, { clientX: 150 });

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});

describe('long press for touch and pen', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        seedMarkers(marker('Intro', 10));
    });

    const press = (target: Element, clientX: number, pointerType = 'touch') =>
        fireEvent.pointerDown(target, { pointerType, pointerId: 1, clientX, clientY: 10 });
    const wait = (ms: number): void => {
        act(() => {
            vi.advanceTimersByTime(ms);
        });
    };

    it('opens the flag menu after half a second, not before', () => {
        render(<BeatRulerBar />);

        press(flag('Intro'), 100);
        wait(499);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        wait(1);

        expect(screen.getByRole('button', { name: 'Rename Marker…' })).toBeInTheDocument();
    });

    it('opens the add menu on the bare ruler without seeking or ending the loop', () => {
        render(<BeatRulerBar />);

        press(ruler(), 200);
        wait(500);
        expect(screen.getByRole('button', { name: 'Add Marker at Beat 20' })).toBeInTheDocument();
        // What a browser may emulate after the release.
        fireEvent.mouseDown(ruler(), { button: 0, clientX: 200 });
        fireEvent.mouseUp(ruler(), { clientX: 200 });
        fireEvent.doubleClick(ruler());

        expect(screen.getByRole('button', { name: 'Add Marker at Beat 20' })).toBeInTheDocument();
        expect(seekPlayhead).not.toHaveBeenCalled();
        expect(disableLooping).not.toHaveBeenCalled();
    });

    it('keeps the flag menu open through the mouse press a browser emulates afterwards', () => {
        render(<BeatRulerBar />);
        press(flag('Intro'), 100);
        wait(500);

        expect(fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 })).toBe(false);
        fireEvent.mouseUp(flag('Intro'), { clientX: 100 });

        expect(screen.getByRole('button', { name: 'Rename Marker…' })).toBeInTheDocument();
    });

    it.each([
        { end: 'a move of 9px', act: () => fireEvent.pointerMove(window, { pointerId: 1, clientX: 209, clientY: 10 }) },
        { end: 'a release', act: () => fireEvent.pointerUp(window, { pointerId: 1 }) },
        { end: 'a cancelled pointer', act: () => fireEvent.pointerCancel(window, { pointerId: 1 }) },
    ])('is called off by $end', ({ act: endPress }) => {
        render(<BeatRulerBar />);

        press(ruler(), 200);
        endPress();
        wait(500);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('survives a few pixels of tremor', () => {
        render(<BeatRulerBar />);

        press(ruler(), 200);
        fireEvent.pointerMove(window, { pointerId: 1, clientX: 204, clientY: 12 });
        wait(500);

        expect(screen.getByRole('menu')).toBeInTheDocument();
    });

    it('leaves a held mouse button alone', () => {
        render(<BeatRulerBar />);

        press(ruler(), 200, 'mouse');
        wait(1000);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('seeks for a short pen press only once it is released', () => {
        render(<BeatRulerBar />);

        press(ruler(), 200, 'pen');
        fireEvent.mouseDown(ruler(), { button: 0, clientX: 200 });
        expect(seekPlayhead).not.toHaveBeenCalled();
        fireEvent.pointerUp(window, { pointerId: 1 });
        fireEvent.mouseUp(ruler(), { clientX: 200 });

        expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(20);
    });

    it('never seeks for a pen held into the menu', () => {
        render(<BeatRulerBar />);

        press(ruler(), 200, 'pen');
        fireEvent.mouseDown(ruler(), { button: 0, clientX: 200 });
        fireEvent.mouseMove(ruler(), { clientX: 203, buttons: 1 });
        wait(500);
        fireEvent.mouseUp(ruler(), { clientX: 203 });

        expect(screen.getByRole('menu')).toBeInTheDocument();
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it.each([
        { keys: 'with Shift', shiftKey: true },
        { keys: 'without Shift', shiftKey: false },
    ])('never seeks, loops or moves the marker for a pen held on a flag $keys', ({ shiftKey }) => {
        render(<BeatRulerBar />);

        press(flag('Intro'), 100, 'pen');
        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100, shiftKey });
        wait(500);
        fireEvent.pointerMove(window, { pointerId: 1, clientX: 180, clientY: 10 });
        fireEvent.mouseMove(ruler(), { clientX: 180, buttons: 1, shiftKey });
        fireEvent.pointerUp(window, { pointerId: 1 });
        fireEvent.mouseUp(ruler(), { clientX: 180, shiftKey });

        expect(seekPlayhead).not.toHaveBeenCalled();
        expect(setLoopRegion).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Rename Marker…' })).toBeInTheDocument();
    });

    it.each([
        { keys: 'with Shift', shiftKey: true },
        { keys: 'without Shift', shiftKey: false },
    ])('never seeks, loops or moves the marker when the device opens the flag menu first $keys', ({ shiftKey }) => {
        render(<BeatRulerBar />);

        press(flag('Intro'), 100, 'pen');
        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100, shiftKey });
        wait(200);
        fireEvent.contextMenu(flag('Intro'), { clientX: 100, clientY: 10 });
        fireEvent.pointerMove(window, { pointerId: 1, clientX: 180, clientY: 10 });
        fireEvent.mouseMove(ruler(), { clientX: 180, buttons: 1, shiftKey });
        fireEvent.pointerUp(window, { pointerId: 1 });
        fireEvent.mouseUp(ruler(), { clientX: 180, shiftKey });

        expect(screen.getByRole('button', { name: 'Rename Marker…' })).toBeInTheDocument();
        expect(seekPlayhead).not.toHaveBeenCalled();
        expect(setLoopRegion).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('keeps the menu a pen press opened through its release and the emulated mouse press', () => {
        render(<BeatRulerBar />);

        press(flag('Intro'), 100, 'pen');
        wait(200);
        fireEvent.contextMenu(flag('Intro'), { clientX: 100, clientY: 10 });
        fireEvent.pointerUp(window, { pointerId: 1 });
        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        fireEvent.mouseUp(flag('Intro'), { clientX: 100 });
        wait(500);

        expect(screen.getByRole('button', { name: 'Rename Marker…' })).toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it('keeps a press, a double-click, a right-click and a held finger on its menu from the ruler', () => {
        render(<BeatRulerBar />);
        openMenu(flag('Intro'), 100);
        const row = screen.getByText('Color');

        fireEvent.mouseDown(row, { button: 0, clientX: 100 });
        fireEvent.mouseUp(row, { clientX: 100 });
        fireEvent.doubleClick(row);
        fireEvent.contextMenu(row, { clientX: 100, clientY: 10 });
        press(row, 100);
        wait(500);

        expect(screen.getByRole('button', { name: 'Rename Marker…' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Add Marker/ })).not.toBeInTheDocument();
        expect(seekPlayhead).not.toHaveBeenCalled();
        expect(disableLooping).not.toHaveBeenCalled();
    });

    it('drops the drag a pen press armed on a flag', () => {
        render(<BeatRulerBar />);

        press(flag('Intro'), 100, 'pen');
        fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 100 });
        wait(500);
        fireEvent.mouseMove(window, { clientX: 180 });
        fireEvent.mouseUp(window);

        expect(screen.getByRole('menu')).toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});

describe('the name field near the right edge', () => {
    it('stays wholly inside the ruler', () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
        // Beat 17 at 10px: a pole at 170px, 30px from the edge, for a 144px field.
        seedMarkers(marker('Verse', 17));
        render(<BeatRulerBar />);

        fireEvent.doubleClick(flag('Verse'));

        expect(screen.getByRole('textbox')).toHaveStyle({ left: '56px' });
    });
});

describe('the name typed at the flag', () => {
    beforeEach(() => {
        seedMarkers(marker('Intro', 10));
    });

    const openField = (): HTMLElement => {
        render(<BeatRulerBar />);
        fireEvent.doubleClick(flag('Intro'));
        return screen.getByRole('textbox');
    };

    it('writes nothing for an untouched field, though the marker was renamed meanwhile', () => {
        const input = openField();
        act(() => seedMarkers({ ...marker('Intro', 10), name: 'Bridge' }));
        expect(input).toHaveValue('Bridge');

        fireEvent.blur(input);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each(['Enter', 'Escape'])('stays open for the %s that only ends an IME composition', (key) => {
        const input = openField();
        fireEvent.change(input, { target: { value: 'Brid' } });

        fireEvent.keyDown(input, { key, isComposing: true });

        expect(input).toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('takes its writing direction from the name', () => {
        expect(openField()).toHaveAttribute('dir', 'auto');
    });
});

describe('the colours of the flag menu', () => {
    const openColours = (color: string): void => {
        seedMarkers({ ...marker('Intro', 10), color });
        render(<BeatRulerBar />);
        openMenu(flag('Intro'), 120);
    };
    const swatch = (name: string) => screen.getByRole('button', { name });
    const chosen = () =>
        screen
            .getAllByRole('button')
            .filter((button) => button.getAttribute('aria-pressed') === 'true')
            .map((button) => button.getAttribute('aria-label'));

    it('offers Default and the seven colours that tint a flag, each by name', () => {
        openColours(MARKER_COLOR_PRESETS[2]);

        const names = screen
            .getAllByRole('button', { name: /^(Default|Set color)/ })
            .map((button) => button.getAttribute('aria-label'));

        expect(names).toEqual([
            'Default',
            'Set color sage',
            'Set color amber',
            'Set color rose',
            'Set color coral',
            'Set color blue',
            'Set color terracotta',
            'Set color plum',
        ]);
    });

    it('fills a colour chip from its colour', () => {
        openColours(MARKER_COLOR_PRESETS[2]);

        const chip = swatch('Set color amber');

        expect(chip.style.getPropertyValue('--signal')).toBe(liftSignalColor(MARKER_COLOR_PRESETS[2]));
    });

    it.each([
        { color: MARKER_COLOR_PRESETS[2], name: 'Set color amber' },
        { color: MARKER_COLOR_PRESETS[0], name: 'Default' },
        // The other colour a marker gets unasked, which the flag shows as neutral too.
        { color: MARKER_COLOR_PRESETS[4], name: 'Default' },
    ])('marks $name as chosen for $color', ({ color, name }) => {
        openColours(color);

        expect(chosen()).toEqual([name]);
    });

    it('writes the colour a new marker has for Default', () => {
        openColours(MARKER_COLOR_PRESETS[2]);

        fireEvent.click(swatch('Default'));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setMarkerColor',
            payload: { markerId: 'Intro', color: MARKER_COLOR_PRESETS[0] },
        });
    });

    it.each([
        { color: MARKER_COLOR_PRESETS[2], name: 'Set color amber' },
        { color: MARKER_COLOR_PRESETS[0], name: 'Default' },
    ])('writes nothing when $name is picked again', ({ color, name }) => {
        openColours(color);

        fireEvent.click(swatch(name));

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});

describe('a flag in forced colours and under the keyboard', () => {
    beforeEach(() => {
        seedMarkers(marker('Intro', 10));
    });

    it('draws its pole and cloth in a system colour', () => {
        render(<BeatRulerBar />);

        expect(within(group()).getByTestId('marker-pole')).toHaveClass('forced-colors:bg-[CanvasText]');
        expect(within(group()).getByTestId('marker-cloth')).toHaveClass('forced-colors:bg-[CanvasText]');
    });

    // Forced colours paint a hidden outline, so one set at rest would ring every flag alike.
    it('keeps an outline for forced colours on the focused flag alone, and rings in the full focus colour', () => {
        render(<BeatRulerBar />);

        expect(flag('Intro')).toHaveClass('outline-none', 'focus-visible:outline-hidden', 'focus-visible:ring-ring');
        expect(flag('Intro')).not.toHaveClass('outline-hidden');
    });
});
