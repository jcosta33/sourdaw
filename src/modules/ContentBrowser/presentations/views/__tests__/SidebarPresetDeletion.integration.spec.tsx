import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { ConfirmDialog } from '#/infra/dialogService/ConfirmDialog';
import { createEventBus } from '#/infra/events/createEventBus';
import { clipSelectionStore, defaultClipSelectionState } from '#/modules/Arrangement/stores';
import { deleteUserPreset, getUserPresets, saveCurrentAsPreset } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { Sidebar } from '../Sidebar';

const arrangementMocks = vi.hoisted(() => ({
    compileLoadPresetActions: vi.fn(() => null),
    deleteTimeRange: vi.fn(() => Promise.resolve(false)),
}));

const previewMocks = vi.hoisted(() => ({
    playingId: '',
    play: vi.fn(),
    playTone: vi.fn(),
    playFile: vi.fn(() => Promise.resolve()),
    stop: vi.fn(),
}));

const commandMocks = vi.hoisted(() => ({ executeUserAppAction: vi.fn() }));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: commandMocks.executeUserAppAction,
}));

vi.mock('../../hooks/useTracks', () => ({ useTracks: () => ({ tracks: [], selectedTrackId: null }) }));

vi.mock('../../hooks/usePreviewAudio', () => ({ usePreviewAudio: () => previewMocks }));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    compileLoadPresetActions: arrangementMocks.compileLoadPresetActions,
    deleteTimeRange: arrangementMocks.deleteTimeRange,
    getPlatformPlugins: () => [],
    getFactoryPresets: () => [
        {
            id: 'factory-piano',
            name: 'Factory Piano',
            category: 'keys',
            description: '',
            trackKind: 'midi',
            devices: [],
            tags: [],
            author: 'Sourdaw',
            isFactory: true,
        },
    ],
}));

const notificationBus = createEventBus<{
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
}>();

const GlobalShortcuts = (): null => {
    useGlobalKeyboardShortcuts();
    return null;
};

const renderBrowser = () =>
    render(
        <TooltipProvider>
            <Sidebar />
            <main data-focus-landmark="" tabIndex={-1} />
            <ConfirmDialog />
            <GlobalShortcuts />
        </TooltipProvider>
    );

const savePreset = (name: string): string => {
    const saved = saveCurrentAsPreset({ name, category: 'keys', trackKind: 'midi', devices: [] });
    if (saved === null) {
        throw new Error(`The preset "${name}" was not saved`);
    }
    return saved.id;
};

const savedNames = (): string[] => getUserPresets().map((preset) => preset.name);

const presetRow = (name: string): HTMLElement => screen.getByRole('button', { name });

const openMyPresets = (): void => {
    fireEvent.click(screen.getByRole('button', { name: /^My Presets/ }));
};

const findDeleteQuestion = (name: string): Promise<HTMLElement> =>
    screen.findByRole('dialog', { name: `Delete "${name}"?` });

const answerDeleteQuestion = async (name: string, answer: 'Delete' | 'Cancel'): Promise<void> => {
    const dialog = await findDeleteQuestion(name);
    fireEvent.click(within(dialog).getByRole('button', { name: answer }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
};

const chooseFromMenu = (presetName: string, entry: string): void => {
    fireEvent.contextMenu(presetRow(presetName));
    const menu = screen.getByRole('menu', { name: `${presetName} actions` });
    fireEvent.click(within(menu).getByRole('menuitem', { name: entry }));
};

// A real press: the pointer goes down, then the pressed button takes focus if it lacks it.
const pressPointer = (button: HTMLElement, mouseButton: number): void => {
    fireEvent.pointerDown(button, { button: mouseButton });
    fireEvent.mouseDown(button, { button: mouseButton });
    act(() => button.focus());
};

const leftClick = (button: HTMLElement): void => {
    pressPointer(button, 0);
    fireEvent.click(button, { detail: 1 });
};

const rightClick = (button: HTMLElement): void => {
    pressPointer(button, 2);
    fireEvent.contextMenu(button);
};

const clickMenuEntry = (name: string): void => {
    const entry = screen.getByRole('menuitem', { name });
    fireEvent.pointerDown(entry);
    act(() => entry.focus());
    fireEvent.click(entry);
};

const pressEscape = (): void => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
};

const clickInDeleteQuestion = async (name: string, answer: 'Delete' | 'Cancel'): Promise<void> => {
    const dialog = await findDeleteQuestion(name);
    leftClick(within(dialog).getByRole('button', { name: answer }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
};

// The dialog dismisses a primary press on its backdrop at the click, so the whole press is sent. jsdom moves no focus
// for it, so the drop to the body that a browser makes is done by hand.
const clickBackdropOfDeleteQuestion = async (name: string): Promise<void> => {
    const dialog = await findDeleteQuestion(name);
    const backdrop = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    fireEvent.pointerDown(backdrop, { button: 0 });
    fireEvent.mouseDown(backdrop, { button: 0 });
    act(() => within(dialog).getByRole('button', { name: 'Cancel' }).blur());
    fireEvent.pointerUp(backdrop, { button: 0 });
    fireEvent.mouseUp(backdrop, { button: 0 });
    fireEvent.click(backdrop, { detail: 1 });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
};

// A right press on the backdrop dismisses nothing, yet a browser still drops focus to the body for it.
const rightPressBackdropOfDeleteQuestion = async (name: string): Promise<void> => {
    const dialog = await findDeleteQuestion(name);
    const backdrop = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    fireEvent.pointerDown(backdrop, { button: 2 });
    fireEvent.mouseDown(backdrop, { button: 2 });
    act(() => within(dialog).getByRole('button', { name: 'Cancel' }).blur());
    fireEvent.pointerUp(backdrop, { button: 2 });
    fireEvent.mouseUp(backdrop, { button: 2 });
    fireEvent.contextMenu(backdrop);
    expect(dialog).toBeInTheDocument();
    expect(document.body).toHaveFocus();
};

// jsdom performs no default action for a key, so this presses Space as a browser would: the focused button
// activates on keyup unless something claimed the key.
const pressSpace = (button: HTMLElement): void => {
    const keyDownAllowed = fireEvent.keyDown(button, { key: ' ' });
    const keyUpAllowed = fireEvent.keyUp(button, { key: ' ' });
    if (keyDownAllowed && keyUpAllowed) {
        fireEvent.click(button);
    }
};

describe('saved presets in the Instruments tab', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        previewMocks.playingId = '';
        for (const preset of getUserPresets()) {
            deleteUserPreset(preset.id);
        }
        localStorage.clear();
        setNotificationEventBus(notificationBus);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        clearHandlerRegistry();
        registerHandlerMap({
            togglePlayback: { undoable: false, execute: () => {}, describe: () => ({ label: 'togglePlayback' }) },
        });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: ['track-1'] },
        });
    });

    it('opens a menu on a right click and deletes nothing', () => {
        savePreset('Warm Keys');
        renderBrowser();
        openMyPresets();
        expect(presetRow('Warm Keys')).not.toHaveAttribute('aria-haspopup');
        expect(presetRow('Warm Keys')).not.toHaveAttribute('aria-expanded');
        expect(presetRow('Warm Keys')).not.toHaveAttribute('aria-controls');

        fireEvent.contextMenu(presetRow('Warm Keys'));

        const menu = screen.getByRole('menu', { name: 'Warm Keys actions' });
        const entries = within(menu).getAllByRole('menuitem');
        expect(entries.map((entry) => entry.textContent)).toEqual(['Load', 'Preview', 'Add to favorites', 'Delete']);
        expect(within(menu).getByRole('menuitem', { name: 'Delete' })).toHaveClass('text-destructive');
        expect(savedNames()).toEqual(['Warm Keys']);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(presetRow('Warm Keys')).not.toHaveAttribute('aria-haspopup');
        expect(presetRow('Warm Keys')).toHaveAttribute('aria-expanded', 'true');
        expect(presetRow('Warm Keys')).toHaveAttribute('aria-controls', menu.id);

        pressEscape();

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(presetRow('Warm Keys')).toHaveFocus();
        expect(presetRow('Warm Keys')).not.toHaveAttribute('aria-expanded');
        expect(presetRow('Warm Keys')).not.toHaveAttribute('aria-controls');
    });

    it.each([
        ['Escape', pressEscape],
        ['Preview', () => clickMenuEntry('Preview')],
        ['Add to favorites', () => clickMenuEntry('Add to favorites')],
    ])('keeps Space on the transport after a right click and then %s', (_, closeMenu) => {
        savePreset('Warm Keys');
        renderBrowser();
        openMyPresets();

        rightClick(presetRow('Warm Keys'));
        closeMenu();
        expect(presetRow('Warm Keys')).toHaveFocus();
        pressSpace(presetRow('Warm Keys'));

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        expect(arrangementMocks.compileLoadPresetActions).not.toHaveBeenCalled();
    });

    it.each(['Preview Warm Keys', 'Add Warm Keys to favorites'])(
        'keeps Space on the transport after a right click on "%s" and Escape',
        (name) => {
            savePreset('Warm Keys');
            renderBrowser();
            openMyPresets();
            const pressed = screen.getByRole('button', { name });

            rightClick(pressed);
            expect(pressed).toHaveAttribute('aria-expanded', 'true');
            expect(presetRow('Warm Keys')).not.toHaveAttribute('aria-expanded');
            pressEscape();
            expect(pressed).toHaveFocus();
            expect(pressed).not.toHaveAttribute('aria-expanded');
            pressSpace(pressed);

            expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
            expect(previewMocks.play).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: 'Add Warm Keys to favorites' })).toBeInTheDocument();
            expect(arrangementMocks.compileLoadPresetActions).not.toHaveBeenCalled();
        }
    );

    it('keeps Space on the transport after a right click on one row and then on another', () => {
        savePreset('Warm Keys');
        savePreset('Cold Keys');
        renderBrowser();
        openMyPresets();

        rightClick(presetRow('Warm Keys'));
        rightClick(presetRow('Cold Keys'));
        expect(screen.getByRole('menu')).toHaveAccessibleName('Cold Keys actions');
        pressEscape();
        expect(presetRow('Cold Keys')).toHaveFocus();
        pressSpace(presetRow('Cold Keys'));

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        expect(arrangementMocks.compileLoadPresetActions).not.toHaveBeenCalled();
    });

    it('keeps Space on the transport after a left click on another row closes the menu', () => {
        savePreset('Warm Keys');
        const presetId = savePreset('Cold Keys');
        renderBrowser();
        openMyPresets();

        rightClick(presetRow('Warm Keys'));
        leftClick(presetRow('Cold Keys'));
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        pressSpace(presetRow('Cold Keys'));

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        expect(arrangementMocks.compileLoadPresetActions).toHaveBeenCalledExactlyOnceWith({ presetId });
    });

    it('keeps Space on the transport after Escape and then a left click on the same row', () => {
        const presetId = savePreset('Warm Keys');
        renderBrowser();
        openMyPresets();

        rightClick(presetRow('Warm Keys'));
        pressEscape();
        leftClick(presetRow('Warm Keys'));
        pressSpace(presetRow('Warm Keys'));

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        expect(arrangementMocks.compileLoadPresetActions).toHaveBeenCalledExactlyOnceWith({ presetId });
    });

    it.each([
        {
            route: 'Shift+F10 and Escape',
            openAndClose: async () => {
                fireEvent.keyDown(presetRow('Warm Keys'), { key: 'F10', shiftKey: true });
                pressEscape();
            },
        },
        {
            route: 'Delete and Cancel',
            openAndClose: async () => {
                fireEvent.keyDown(presetRow('Warm Keys'), { key: 'Delete' });
                await answerDeleteQuestion('Warm Keys', 'Cancel');
            },
        },
        {
            route: "Shift+F10, the menu's Delete and Cancel",
            openAndClose: async () => {
                fireEvent.keyDown(presetRow('Warm Keys'), { key: 'F10', shiftKey: true });
                fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
                await answerDeleteQuestion('Warm Keys', 'Cancel');
            },
        },
    ])('lets Space press a row reached by keyboard after $route', async ({ openAndClose }) => {
        const presetId = savePreset('Warm Keys');
        renderBrowser();
        openMyPresets();
        act(() => presetRow('Warm Keys').focus());

        await openAndClose();
        await waitFor(() => expect(presetRow('Warm Keys')).toHaveFocus());
        pressSpace(presetRow('Warm Keys'));

        expect(arrangementMocks.compileLoadPresetActions).toHaveBeenCalledExactlyOnceWith({ presetId });
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalledWith({ type: 'togglePlayback' });
    });

    it.each([
        {
            route: 'a right click, Delete and Cancel',
            focused: 'Warm Keys',
            openAndClose: async () => {
                rightClick(presetRow('Warm Keys'));
                clickMenuEntry('Delete');
                await clickInDeleteQuestion('Warm Keys', 'Cancel');
            },
        },
        {
            route: 'a right click, Tab in the menu and Escape',
            focused: 'Warm Keys',
            openAndClose: async () => {
                rightClick(presetRow('Warm Keys'));
                const next = screen.getByRole('menuitem', { name: 'Preview' });
                fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Load' }), { key: 'Tab' });
                act(() => next.focus());
                fireEvent.keyUp(next, { key: 'Tab' });
                pressEscape();
            },
        },
        {
            route: 'a right click, Delete and a press on the backdrop',
            focused: 'Warm Keys',
            openAndClose: async () => {
                rightClick(presetRow('Warm Keys'));
                clickMenuEntry('Delete');
                await clickBackdropOfDeleteQuestion('Warm Keys');
            },
        },
        {
            route: 'a right click, Delete, a right press on the backdrop and Escape',
            focused: 'Warm Keys',
            openAndClose: async () => {
                rightClick(presetRow('Warm Keys'));
                clickMenuEntry('Delete');
                await rightPressBackdropOfDeleteQuestion('Warm Keys');
                pressEscape();
                await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            },
        },
        {
            route: 'a right click, Delete and confirm',
            focused: 'Cold Keys',
            openAndClose: async () => {
                rightClick(presetRow('Warm Keys'));
                clickMenuEntry('Delete');
                await clickInDeleteQuestion('Warm Keys', 'Delete');
            },
        },
        {
            route: 'a left click, the Delete key and Cancel',
            focused: 'Warm Keys',
            openAndClose: async () => {
                leftClick(presetRow('Warm Keys'));
                arrangementMocks.compileLoadPresetActions.mockClear();
                fireEvent.keyDown(presetRow('Warm Keys'), { key: 'Delete' });
                await clickInDeleteQuestion('Warm Keys', 'Cancel');
            },
        },
        {
            route: 'a left click, Shift+F10 and Escape',
            focused: 'Warm Keys',
            openAndClose: async () => {
                leftClick(presetRow('Warm Keys'));
                arrangementMocks.compileLoadPresetActions.mockClear();
                fireEvent.keyDown(presetRow('Warm Keys'), { key: 'F10', shiftKey: true });
                expect(screen.getByRole('menu')).toHaveAccessibleName('Warm Keys actions');
                pressEscape();
            },
        },
    ])('keeps Space on the transport after $route', async ({ focused, openAndClose }) => {
        savePreset('Warm Keys');
        savePreset('Cold Keys');
        renderBrowser();
        openMyPresets();

        await openAndClose();
        await waitFor(() => expect(presetRow(focused)).toHaveFocus());
        pressSpace(presetRow(focused));

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        expect(arrangementMocks.compileLoadPresetActions).not.toHaveBeenCalled();
    });

    it.each([
        {
            route: 'a right click on the star, Delete and Cancel',
            focused: 'Add Warm Keys to favorites',
            openAndClose: async () => {
                rightClick(screen.getByRole('button', { name: 'Add Warm Keys to favorites' }));
                clickMenuEntry('Delete');
                await clickInDeleteQuestion('Warm Keys', 'Cancel');
            },
        },
        {
            route: 'a right click on Preview, Delete and confirm',
            focused: 'Cold Keys',
            openAndClose: async () => {
                rightClick(screen.getByRole('button', { name: 'Preview Warm Keys' }));
                clickMenuEntry('Delete');
                await clickInDeleteQuestion('Warm Keys', 'Delete');
            },
        },
        {
            route: 'a left click on Preview, the Delete key and Cancel',
            focused: 'Preview Warm Keys',
            openAndClose: async () => {
                const preview = screen.getByRole('button', { name: 'Preview Warm Keys' });
                leftClick(preview);
                fireEvent.keyDown(preview, { key: 'Delete' });
                await clickInDeleteQuestion('Warm Keys', 'Cancel');
            },
        },
        {
            route: 'a left click on Preview, Shift+F10 and Escape',
            focused: 'Preview Warm Keys',
            openAndClose: async () => {
                const preview = screen.getByRole('button', { name: 'Preview Warm Keys' });
                leftClick(preview);
                fireEvent.keyDown(preview, { key: 'F10', shiftKey: true });
                screen.getByRole('menu', { name: 'Warm Keys actions' });
                pressEscape();
            },
        },
    ])('keeps Space on the transport after $route', async ({ focused, openAndClose }) => {
        savePreset('Warm Keys');
        savePreset('Cold Keys');
        renderBrowser();
        openMyPresets();

        await openAndClose();
        const landed = screen.getByRole('button', { name: focused });
        await waitFor(() => expect(landed).toHaveFocus());
        pressSpace(landed);

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        expect(arrangementMocks.compileLoadPresetActions).not.toHaveBeenCalled();
    });

    it('lets Space press a Preview button reached by keyboard after Delete and Cancel', async () => {
        const presetId = savePreset('Warm Keys');
        renderBrowser();
        openMyPresets();
        const preview = screen.getByRole('button', { name: 'Preview Warm Keys' });
        act(() => preview.focus());

        fireEvent.keyDown(preview, { key: 'Delete' });
        await answerDeleteQuestion('Warm Keys', 'Cancel');
        await waitFor(() => expect(preview).toHaveFocus());
        pressSpace(preview);

        expect(previewMocks.play).toHaveBeenCalledExactlyOnceWith(presetId, { kind: 'preset', presetId });
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('does what the row controls do from the menu and hands focus back to the row', () => {
        const presetId = savePreset('Warm Keys');
        renderBrowser();
        openMyPresets();

        chooseFromMenu('Warm Keys', 'Load');
        expect(arrangementMocks.compileLoadPresetActions).toHaveBeenCalledWith({ presetId });
        expect(presetRow('Warm Keys')).toHaveFocus();

        chooseFromMenu('Warm Keys', 'Preview');
        expect(previewMocks.play).toHaveBeenCalledWith(presetId, { kind: 'preset', presetId });

        chooseFromMenu('Warm Keys', 'Add to favorites');
        expect(screen.getByRole('button', { name: 'Remove Warm Keys from favorites' })).toBeInTheDocument();
        expect(presetRow('Warm Keys')).toHaveFocus();
    });

    it('asks once from the menu, and Cancel keeps the preset with focus on its row', async () => {
        savePreset('Warm Keys');
        renderBrowser();
        openMyPresets();

        chooseFromMenu('Warm Keys', 'Delete');
        await answerDeleteQuestion('Warm Keys', 'Cancel');

        expect(savedNames()).toEqual(['Warm Keys']);
        await waitFor(() => expect(presetRow('Warm Keys')).toHaveFocus());
    });

    it.each([
        { deleted: 'Cold Keys', remaining: ['Warm Keys', 'Soft Keys'], focused: 'Soft Keys' },
        { deleted: 'Soft Keys', remaining: ['Warm Keys', 'Cold Keys'], focused: 'Cold Keys' },
    ])('removes $deleted once confirmed and focuses $focused', async ({ deleted, remaining, focused }) => {
        savePreset('Warm Keys');
        savePreset('Cold Keys');
        savePreset('Soft Keys');
        renderBrowser();
        openMyPresets();

        chooseFromMenu(deleted, 'Delete');
        await answerDeleteQuestion(deleted, 'Delete');

        await waitFor(() => expect(screen.queryByRole('button', { name: deleted })).not.toBeInTheDocument());
        expect(savedNames()).toEqual(remaining);
        await waitFor(() => expect(presetRow(focused)).toHaveFocus());
    });

    it('focuses the Back control once the last saved preset is gone', async () => {
        savePreset('Warm Keys');
        renderBrowser();
        openMyPresets();

        chooseFromMenu('Warm Keys', 'Delete');
        await answerDeleteQuestion('Warm Keys', 'Delete');

        expect(await screen.findByText('No presets in this category.')).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole('button', { name: 'My Presets, back' })).toHaveFocus());
    });

    it('offers the same menu in search results, and focuses the search field once nothing is left', async () => {
        savePreset('Warm Keys');
        renderBrowser();
        const search = screen.getByRole('searchbox', { name: 'Search browser' });
        fireEvent.change(search, { target: { value: 'warm' } });

        chooseFromMenu('Warm Keys', 'Delete');
        await answerDeleteQuestion('Warm Keys', 'Delete');

        await waitFor(() => expect(search).toHaveFocus());
        expect(savedNames()).toEqual([]);
    });

    it.each([{ key: 'ContextMenu' }, { key: 'F10', shiftKey: true }])(
        'opens the menu from a focused row with $key',
        (press) => {
            savePreset('Warm Keys');
            renderBrowser();
            openMyPresets();
            presetRow('Warm Keys').focus();

            const passedOn = fireEvent.keyDown(presetRow('Warm Keys'), press);

            expect(passedOn).toBe(false);
            const menu = screen.getByRole('menu', { name: 'Warm Keys actions' });
            expect(within(menu).getByRole('menuitem', { name: 'Load' })).toHaveFocus();
        }
    );

    it.each(['Delete', 'Backspace'])(
        '%s on a saved preset row asks first and leaves the timeline selection alone',
        async (key) => {
            savePreset('Warm Keys');
            renderBrowser();
            openMyPresets();

            fireEvent.keyDown(presetRow('Warm Keys'), { key });
            await answerDeleteQuestion('Warm Keys', 'Cancel');
            fireEvent.keyDown(screen.getByRole('button', { name: 'Preview Warm Keys' }), { key });
            await answerDeleteQuestion('Warm Keys', 'Cancel');
            fireEvent.keyDown(presetRow('Warm Keys'), { key, repeat: true });

            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(savedNames()).toEqual(['Warm Keys']);
            expect(arrangementMocks.deleteTimeRange).not.toHaveBeenCalled();
        }
    );

    it.each([
        { chord: 'Cmd+Backspace', press: { key: 'Backspace', metaKey: true } },
        { chord: 'Ctrl+Backspace', press: { key: 'Backspace', ctrlKey: true } },
        { chord: 'Alt+Delete', press: { key: 'Delete', altKey: true } },
        { chord: 'Shift+Delete', press: { key: 'Delete', shiftKey: true } },
    ])('claims $chord on a saved preset row without asking', ({ press }) => {
        savePreset('Warm Keys');
        renderBrowser();
        openMyPresets();

        const passedOn = fireEvent.keyDown(presetRow('Warm Keys'), press);

        expect(passedOn).toBe(false);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(savedNames()).toEqual(['Warm Keys']);
        expect(arrangementMocks.deleteTimeRange).not.toHaveBeenCalled();
    });

    it.each([
        { playing: 'Warm Keys', stops: 1 },
        { playing: 'Cold Keys', stops: 0 },
    ])('stops the preview $stops time(s) when Warm Keys is deleted as $playing plays', async ({ playing, stops }) => {
        savePreset('Warm Keys');
        savePreset('Cold Keys');
        previewMocks.playingId = getUserPresets().find((preset) => preset.name === playing)?.id ?? '';
        renderBrowser();
        openMyPresets();

        chooseFromMenu('Warm Keys', 'Delete');
        await answerDeleteQuestion('Warm Keys', 'Cancel');
        expect(previewMocks.stop).not.toHaveBeenCalled();
        chooseFromMenu('Warm Keys', 'Delete');
        await answerDeleteQuestion('Warm Keys', 'Delete');

        await waitFor(() => expect(savedNames()).toEqual(['Cold Keys']));
        expect(previewMocks.stop).toHaveBeenCalledTimes(stops);
    });

    it('offers no menu or deletion on a factory row', () => {
        renderBrowser();
        fireEvent.click(screen.getByRole('button', { name: /^Keys/ }));
        const factoryRow = presetRow('Factory Piano');

        fireEvent.contextMenu(factoryRow);
        fireEvent.keyDown(factoryRow, { key: 'F10', shiftKey: true });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it.each(['Delete', 'Backspace'])('%s on a factory row asks nothing and leaves the timeline alone', (key) => {
        renderBrowser();
        fireEvent.click(screen.getByRole('button', { name: /^Keys/ }));

        fireEvent.keyDown(presetRow('Factory Piano'), { key });

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(arrangementMocks.deleteTimeRange).not.toHaveBeenCalled();
        // A sidebar button outside the timeline scope also leaves the timeline alone.
        fireEvent.keyDown(screen.getByRole('button', { name: 'Keys, back' }), { key });
        expect(arrangementMocks.deleteTimeRange).not.toHaveBeenCalled();
        // The same press on the page root does reach the timeline, so the silences above are real.
        fireEvent.keyDown(document.body, { key });
        expect(arrangementMocks.deleteTimeRange).toHaveBeenCalledExactlyOnceWith(0, 4, ['track-1']);
    });
});
