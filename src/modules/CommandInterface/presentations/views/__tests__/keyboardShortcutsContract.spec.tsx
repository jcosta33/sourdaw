import { type ReactElement, useRef, useState } from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { currentKeyboardLayoutMap, loadKeyboardLayoutMap } from '#/infra/keyboardLayout/keyboardLayoutMap';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { defaultProjectStoreState, projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import { type ActionHandler } from '#/utils/handlerContract';

import { useGlobalKeyboardShortcuts } from '../keyboardShortcutsContract';

import type { KeyDescriptor } from '../../../useCases/keyboardShortcutActions/handleKeyboardShortcut/handleKeydown';

const mocks = vi.hoisted(() => ({
    handleKeydown: vi.fn<(desc: KeyDescriptor) => boolean>(() => false),
    handleKeyup: vi.fn<(key: string) => void>(() => undefined),
}));

vi.mock('../../../useCases/keyboardShortcutActions/handleKeyboardShortcut/handleKeydown', () => ({
    handleKeydown: mocks.handleKeydown,
}));
vi.mock('../../../useCases/keyboardShortcutActions/handleKeyboardShortcut/handleKeyup', () => ({
    handleKeyup: mocks.handleKeyup,
}));

const Host = (): null => {
    useGlobalKeyboardShortcuts();
    return null;
};

// A radio cannot say it is expanded, so its open list is told by the mark alone.
function MarkedRadioWithList(): ReactElement {
    const [open, setOpen] = useState(false);
    const radioRef = useRef<HTMLButtonElement>(null);
    return (
        <>
            <button
                ref={radioRef}
                type="button"
                role="radio"
                aria-checked="true"
                aria-controls={open ? 'marked-radio-list' : undefined}
                data-popup-open={open ? '' : undefined}
                onClick={() => setOpen(true)}
            >
                Marked radio
            </button>
            <DropdownMenu open={open} onOpenChange={setOpen}>
                <DropdownMenuTrigger asChild>
                    <span aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                    id="marked-radio-list"
                    onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        radioRef.current?.focus();
                    }}
                >
                    <DropdownMenuItem>Choose item</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </>
    );
}

// Reports whether the contract classified the most recent keydown as text entry.
// jsdom returns `undefined` (not `false`) for `HTMLElement.isContentEditable`
// on non-editable nodes, so the contract's `... || target.isContentEditable`
// can yield `undefined` for an ungated target; that is still "not gated".
// We therefore assert on truthiness (gated vs not) rather than `=== false`.
function lastIsInput(): boolean {
    const calls = mocks.handleKeydown.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    return calls[calls.length - 1]![0].keyTarget === 'textEntry';
}

function lastKeyTarget(): string {
    const calls = mocks.handleKeydown.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    return calls[calls.length - 1]![0].keyTarget;
}

function stubTogglePlaybackHandler(): ActionHandler {
    return {
        undoable: false,
        execute: () => {},
        describe: () => ({ label: 'togglePlayback' }),
    };
}

describe('useGlobalKeyboardShortcuts — canvas editors claim their own keys (#21)', () => {
    let cleanupNodes: HTMLElement[] = [];

    beforeEach(() => {
        mocks.handleKeydown.mockClear();
        mocks.handleKeyup.mockClear();
        cleanupNodes = [];
        projectLoadFailureStore.set(null);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: true });
        clearHandlerRegistry();
    });

    afterEach(() => {
        for (const node of cleanupNodes) {
            node.remove();
        }
        clearHandlerRegistry();
    });

    function dispatchSpace(target: HTMLElement): void {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    }

    function dispatchKey(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
        const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
        target.dispatchEvent(event);
        return event;
    }

    function openSessionWithCommandHandlers(): void {
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            loading: false,
            initialized: true,
        });
        registerHandlerMap({ togglePlayback: stubTogglePlaybackHandler() });
    }

    // A mouse click presses the pointer on the button, then focus follows.
    function focusByPointer(element: HTMLElement): void {
        element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        element.focus();
    }

    function mount<T extends HTMLElement>(node: T): T {
        document.body.appendChild(node);
        cleanupNodes.push(node);
        return node;
    }

    // Focus moves into the popup the trigger controls; closing it hands focus back to the trigger.
    function openPopup(trigger: HTMLElement): () => void {
        const popup = mount(document.createElement('div'));
        popup.id = 'controlled-popup';
        const entry = popup.appendChild(document.createElement('button'));
        trigger.setAttribute('aria-expanded', 'true');
        trigger.setAttribute('aria-controls', popup.id);
        entry.focus();
        return () => {
            trigger.removeAttribute('aria-expanded');
            popup.remove();
            trigger.focus();
        };
    }

    // A dialog that takes focus on a button of its own, as a question does.
    function openDialog(attribute = 'aria-modal', value = 'true'): HTMLElement {
        const dialog = mount(document.createElement('div'));
        dialog.setAttribute(attribute, value);
        dialog.appendChild(document.createElement('button')).focus();
        return dialog;
    }

    function simulateWindowBlurAndRefocus(target: HTMLElement): void {
        target.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
        window.dispatchEvent(new FocusEvent('blur'));
        window.dispatchEvent(new FocusEvent('focus'));
        target.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));
    }

    /**
     * A load that replaced the CRDT authority and then failed leaves the stores
     * empty while `projectStore` still carries the previous project's
     * `createdAt` — so `saveProject` keys the recent entry off the user's real
     * project and serialises the emptied stores over it. The failure surface's
     * button is not an input and not a canvas editor, so every global shortcut
     * was still live behind it.
     */
    it('routes no shortcut to the app while the project is still loading', () => {
        render(<Host />);
        const button = mount(document.createElement('button'));
        registerHandlerMap({ togglePlayback: stubTogglePlaybackHandler() });

        dispatchSpace(button);

        expect(mocks.handleKeydown).not.toHaveBeenCalled();
    });

    it('routes no shortcut to the app while command handlers are not registered', () => {
        render(<Host />);
        const button = mount(document.createElement('button'));
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            loading: false,
            initialized: true,
        });

        dispatchSpace(button);

        expect(mocks.handleKeydown).not.toHaveBeenCalled();
    });

    it('routes no shortcut to the app while a failed load is on screen', () => {
        render(<Host />);
        const button = mount(document.createElement('button'));
        openSessionWithCommandHandlers();
        projectLoadFailureStore.set({ message: 'session gone', projectName: 'Half Finished Song' });

        button.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));

        expect(mocks.handleKeydown).not.toHaveBeenCalled();
    });

    it('routes shortcuts normally once a project is open again', () => {
        render(<Host />);
        const button = mount(document.createElement('button'));
        openSessionWithCommandHandlers();
        projectLoadFailureStore.set(null);

        button.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));

        expect(mocks.handleKeydown).toHaveBeenCalledTimes(1);
    });

    it('routes Space dispatched at window as a workspace shortcut', () => {
        openSessionWithCommandHandlers();
        mocks.handleKeydown.mockReturnValueOnce(true);
        render(<Host />);

        const event = dispatchKey(window, { key: ' ' });

        expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ key: ' ', keyTarget: 'workspace' })
        );
        expect(event.defaultPrevented).toBe(true);
    });

    it('recognizes the floating editor only while a device control owns focus', () => {
        openSessionWithCommandHandlers();
        render(<Host />);
        const editor = mount(document.createElement('div'));
        editor.setAttribute('role', 'dialog');
        editor.setAttribute('aria-modal', 'false');
        const control = editor.appendChild(document.createElement('button'));
        control.focus();
        dispatchKey(control, { key: 'z', metaKey: true });
        expect(lastKeyTarget()).toBe('textEntry');
        editor.setAttribute('data-device-editor', '');
        dispatchKey(control, { key: 'z', metaKey: true });
        expect(lastKeyTarget()).toBe('deviceEditor');
        const nested = editor.appendChild(document.createElement('div'));
        nested.setAttribute('role', 'menu');
        for (const target of [
            editor.appendChild(document.createElement('input')),
            editor.appendChild(document.createElement('select')),
            nested.appendChild(document.createElement('button')),
        ]) {
            target.focus();
            dispatchKey(target, { key: 'z', metaKey: true });
            expect(lastKeyTarget()).toBe('textEntry');
        }
    });

    it('routes undo to the global layer while a [data-canvas-editor] has focus', () => {
        openSessionWithCommandHandlers();
        render(<Host />);
        const editor = mount(document.createElement('div'));
        editor.setAttribute('data-canvas-editor', '');
        const canvas = editor.appendChild(document.createElement('canvas'));

        dispatchKey(canvas, { key: 'z', metaKey: true });

        expect(mocks.handleKeydown).toHaveBeenCalledTimes(1);
        expect(mocks.handleKeydown.mock.calls[0]![0]).toMatchObject({ key: 'z', mod: true });
        expect(lastKeyTarget()).toBe('noteEditor');
    });

    it('routes Space to the global layer while a [data-canvas-editor] has focus', () => {
        openSessionWithCommandHandlers();
        render(<Host />);
        const editor = mount(document.createElement('div'));
        editor.setAttribute('data-canvas-editor', '');
        const canvas = editor.appendChild(document.createElement('canvas'));

        dispatchKey(canvas, { key: ' ' });

        expect(mocks.handleKeydown).toHaveBeenCalledTimes(1);
        expect(lastKeyTarget()).toBe('noteEditor');
    });

    it('skips a key the focused canvas editor claimed with preventDefault in its React handler', () => {
        openSessionWithCommandHandlers();
        const claimedKeys = ['Delete', 'Enter', '5'];
        render(
            <>
                <Host />
                <div data-canvas-editor="">
                    <canvas
                        data-testid="claiming-canvas"
                        tabIndex={0}
                        onKeyDown={(event) => {
                            if (claimedKeys.includes(event.key)) {
                                event.preventDefault();
                            }
                        }}
                    />
                </div>
            </>
        );
        const canvas = document.querySelector<HTMLElement>('[data-testid="claiming-canvas"]')!;

        const claimed = dispatchKey(canvas, { key: 'Delete' });
        expect(claimed.defaultPrevented).toBe(true);
        expect(mocks.handleKeydown).not.toHaveBeenCalled();

        for (const key of ['Enter', '5']) {
            const claimedOther = dispatchKey(canvas, { key });
            expect(claimedOther.defaultPrevented, key).toBe(true);
        }
        expect(mocks.handleKeydown).not.toHaveBeenCalled();

        dispatchKey(canvas, { key: 'z', metaKey: true });
        expect(mocks.handleKeydown).toHaveBeenCalledTimes(1);
    });

    it('does NOT gate the global shortcut when Delete fires on an unmarked timeline surface', () => {
        openSessionWithCommandHandlers();
        render(<Host />);
        const timeline = mount(document.createElement('div'));

        timeline.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));

        // The arrangement timeline is not marked, so Delete must still reach the
        // global clip-delete path — the gate is not always-true.
        expect(lastIsInput()).toBe(false);
    });

    it('still gates real text inputs (INPUT / TEXTAREA / contentEditable)', () => {
        openSessionWithCommandHandlers();
        render(<Host />);
        const input = mount(document.createElement('input'));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
        expect(lastIsInput()).toBe(true);

        mocks.handleKeydown.mockClear();
        const textarea = mount(document.createElement('textarea'));
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
        expect(lastIsInput()).toBe(true);
    });

    it.each(['Home', 'End', ' '])('keeps native %s navigation inside a select', (key) => {
        openSessionWithCommandHandlers();
        mocks.handleKeydown.mockImplementation((descriptor) => descriptor.keyTarget !== 'textEntry');
        render(<Host />);
        const select = mount(document.createElement('select'));

        const event = dispatchKey(select, { key });

        expect(lastIsInput()).toBe(true);
        expect(event.defaultPrevented).toBe(false);
    });

    it('still delegates the command-palette exception from a select', () => {
        openSessionWithCommandHandlers();
        mocks.handleKeydown.mockImplementation((descriptor) => descriptor.key === 'k' && descriptor.mod);
        render(<Host />);
        const select = mount(document.createElement('select'));

        const event = dispatchKey(select, { key: 'k', metaKey: true });

        expect(lastIsInput()).toBe(true);
        expect(event.defaultPrevented).toBe(true);
    });

    describe('native Tab traversal', () => {
        it.each([
            ['Tab', false],
            ['Shift+Tab', true],
        ])('leaves %s on an interactive control for native focus traversal', (_label, shiftKey) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));

            const event = dispatchKey(button, { key: 'Tab', shiftKey });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('leaves Tab on native form, link, contenteditable, and tabindex controls for native traversal', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const contentEditable = document.createElement('div');
            contentEditable.setAttribute('contenteditable', 'true');
            const controls = [
                document.createElement('input'),
                document.createElement('select'),
                document.createElement('textarea'),
                Object.assign(document.createElement('a'), { href: '#toolbar' }),
                contentEditable,
                Object.assign(document.createElement('span'), { tabIndex: 0 }),
            ];

            for (const control of controls) {
                mount(control);
                const event = dispatchKey(control, { key: 'Tab' });
                expect(event.defaultPrevented, control.outerHTML).toBe(false);
            }

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
        });

        it.each([
            ['Tab', false],
            ['Shift+Tab', true],
        ])('leaves %s on a browser-focused negative-tabindex surface for native traversal', (_label, shiftKey) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const scrollport = mount(document.createElement('div'));
            scrollport.tabIndex = -1;
            scrollport.focus();
            expect(document.activeElement).toBe(scrollport);

            const event = dispatchKey(scrollport, { key: 'Tab', shiftKey });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it.each([
            ['Tab', false],
            ['Shift+Tab', true],
        ])('leaves %s on the focused piano-roll canvas to the note-editor policy', (_label, shiftKey) => {
            openSessionWithCommandHandlers();
            // handleKeydown does not admit workspace-mode Tab for a note
            // editor, so it returns false and the default is not prevented.
            mocks.handleKeydown.mockReturnValue(false);
            render(<Host />);
            const editor = mount(document.createElement('div'));
            editor.setAttribute('data-canvas-editor', '');
            const canvas = editor.appendChild(document.createElement('canvas'));
            canvas.tabIndex = 0;
            canvas.focus();
            expect(document.activeElement).toBe(canvas);

            const event = dispatchKey(canvas, { key: 'Tab', shiftKey });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ key: 'Tab', keyTarget: 'noteEditor' })
            );
            expect(event.defaultPrevented).toBe(false);
        });

        it('still delegates workspace-mode Tab from the body and a focused arrangement canvas', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const canvas = mount(document.createElement('canvas'));
            canvas.tabIndex = 0;
            canvas.focus();
            expect(document.activeElement).toBe(canvas);

            const bodyEvent = dispatchKey(document.body, { key: 'Tab' });
            const canvasEvent = dispatchKey(canvas, { key: 'Tab' });

            expect(mocks.handleKeydown).toHaveBeenCalledTimes(2);
            for (const call of mocks.handleKeydown.mock.calls) {
                expect(call[0]).toMatchObject({ key: 'Tab', keyTarget: 'workspace' });
            }
            expect(bodyEvent.defaultPrevented).toBe(true);
            expect(canvasEvent.defaultPrevented).toBe(true);
        });

        it('still delegates unrelated and modified shortcuts from controls', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));

            const unrelatedEvent = dispatchKey(button, { key: 'b' });
            const modifiedTabEvent = dispatchKey(button, { key: 'Tab', ctrlKey: true });

            expect(mocks.handleKeydown).toHaveBeenCalledTimes(2);
            expect(unrelatedEvent.defaultPrevented).toBe(true);
            expect(modifiedTabEvent.defaultPrevented).toBe(true);
        });
    });

    describe('focus restored after transient surfaces', () => {
        it.each([
            ['selection', ' '],
            ['selection', 'Enter'],
            ['Escape', ' '],
            ['Escape', 'Enter'],
        ])('routes %s menu dismissal followed by %s to transport', async (dismissal, key) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(
                <>
                    <Host />
                    <DropdownMenu>
                        <DropdownMenuTrigger>Menu trigger</DropdownMenuTrigger>
                        <DropdownMenuContent>
                            <DropdownMenuItem>Choose item</DropdownMenuItem>
                        </DropdownMenuContent>
                    </DropdownMenu>
                </>
            );
            const trigger = screen.getByRole('button', { name: 'Menu trigger' });
            fireEvent.pointerDown(trigger, { pointerId: 1 });
            const item = await screen.findByRole('menuitem', { name: 'Choose item' });
            expect(trigger).not.toContainElement(item);
            const menu = screen.getByRole('menu');
            await waitFor(() => {
                expect(menu.contains(document.activeElement)).toBe(true);
            });
            const focusedMenuElement = document.activeElement!;

            if (dismissal === 'selection') {
                fireEvent.pointerDown(item, { pointerId: 1 });
                fireEvent.click(item);
            } else {
                fireEvent.keyDown(focusedMenuElement, { key: 'Escape' });
            }

            await waitFor(() => {
                expect(screen.queryByRole('menu')).not.toBeInTheDocument();
                expect(trigger).toHaveFocus();
            });
            mocks.handleKeydown.mockClear();

            mocks.handleKeydown.mockReturnValue(key === ' ');
            const accepted = fireEvent.keyDown(trigger, { key });
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ key, keyTarget: 'workspace' })
            );
            expect(accepted).toBe(false);
        });

        it('routes Space after pointer-opened transport settings close with Escape', async () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(
                <>
                    <Host />
                    <Popover>
                        <PopoverTrigger>Transport settings</PopoverTrigger>
                        <PopoverContent>
                            <button>Setting</button>
                        </PopoverContent>
                    </Popover>
                </>
            );
            const trigger = screen.getByRole('button', { name: 'Transport settings' });
            fireEvent.pointerDown(trigger, { pointerId: 1 });
            trigger.focus();
            fireEvent.click(trigger);
            const settings = await screen.findByRole('dialog');
            expect(trigger).not.toContainElement(settings);
            expect(settings).toContainElement(document.activeElement as HTMLElement);
            fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

            await waitFor(() => {
                expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
                expect(trigger).toHaveFocus();
            });
            mocks.handleKeydown.mockClear();

            const accepted = fireEvent.keyDown(trigger, { key: ' ' });
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ key: ' ', keyTarget: 'workspace' })
            );
            expect(accepted).toBe(false);
        });

        it('keeps Space activation after a keyboard-opened menu closes', async () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(
                <>
                    <Host />
                    <DropdownMenu>
                        <DropdownMenuTrigger>Menu trigger</DropdownMenuTrigger>
                        <DropdownMenuContent>
                            <DropdownMenuItem>Choose item</DropdownMenuItem>
                        </DropdownMenuContent>
                    </DropdownMenu>
                </>
            );
            const trigger = screen.getByRole('button', { name: 'Menu trigger' });
            trigger.focus();
            fireEvent.keyDown(trigger, { key: ' ' });
            const item = await screen.findByRole('menuitem', { name: 'Choose item' });
            fireEvent.keyDown(item, { key: 'Escape' });

            await waitFor(() => {
                expect(screen.queryByRole('menu')).not.toBeInTheDocument();
                expect(trigger).toHaveFocus();
            });
            mocks.handleKeydown.mockClear();
            fireEvent.keyDown(trigger, { key: ' ' });
            expect(await screen.findByRole('menuitem', { name: 'Choose item' })).toBeInTheDocument();
            expect(mocks.handleKeydown).not.toHaveBeenCalled();
        });

        it('routes Space from a second trigger whose press closed the first trigger popup', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const first = mount(document.createElement('button'));
            const second = mount(document.createElement('button'));

            focusByPointer(first);
            const closeFirst = openPopup(first);
            second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            closeFirst();
            second.focus();
            const closeSecond = openPopup(second);
            closeSecond();
            const event = dispatchKey(second, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it('routes Space from a button whose press closed another trigger popup', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const trigger = mount(document.createElement('button'));
            const other = mount(document.createElement('button'));

            focusByPointer(trigger);
            const close = openPopup(trigger);
            other.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            close();
            other.focus();
            const event = dispatchKey(other, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it('routes Space from a restored trigger the pointer presses again', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const trigger = mount(document.createElement('button'));

            focusByPointer(trigger);
            const close = openPopup(trigger);
            close();
            trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            const event = dispatchKey(trigger, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it('routes Space to transport after a pointer choice from a list its marked trigger opened', async () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(
                <>
                    <Host />
                    <MarkedRadioWithList />
                </>
            );
            const trigger = screen.getByRole('radio', { name: 'Marked radio' });
            fireEvent.pointerDown(trigger, { pointerId: 1 });
            trigger.focus();
            fireEvent.click(trigger);
            const item = await screen.findByRole('menuitem', { name: 'Choose item' });
            await waitFor(() => {
                expect(screen.getByRole('menu').contains(document.activeElement)).toBe(true);
            });
            fireEvent.pointerDown(item, { pointerId: 1 });
            fireEvent.click(item);
            await waitFor(() => {
                expect(screen.queryByRole('menu')).not.toBeInTheDocument();
                expect(trigger).toHaveFocus();
            });
            mocks.handleKeydown.mockClear();

            const accepted = fireEvent.keyDown(trigger, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ key: ' ', keyTarget: 'workspace' })
            );
            expect(accepted).toBe(false);
        });

        it('leaves Space to a marked trigger whose list was opened by keyboard', async () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(
                <>
                    <Host />
                    <MarkedRadioWithList />
                </>
            );
            const trigger = screen.getByRole('radio', { name: 'Marked radio' });
            trigger.focus();
            // jsdom does not turn a key press into the click a browser gives a button.
            fireEvent.keyDown(trigger, { key: 'Enter' });
            fireEvent.click(trigger);
            const item = await screen.findByRole('menuitem', { name: 'Choose item' });
            fireEvent.keyDown(item, { key: 'Escape' });
            await waitFor(() => {
                expect(screen.queryByRole('menu')).not.toBeInTheDocument();
                expect(trigger).toHaveFocus();
            });
            mocks.handleKeydown.mockClear();

            const accepted = fireEvent.keyDown(trigger, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(accepted).toBe(true);
        });

        const tabKeys: [label: string, shiftKey: boolean][] = [
            ['Tab', false],
            ['Shift+Tab', true],
        ];

        // Focus moves as the browser's default for the key, between the key going down and coming up.
        function tabTo(destination: HTMLElement, shiftKey: boolean): void {
            dispatchKey(document.activeElement!, { key: 'Tab', shiftKey });
            destination.focus();
            destination.dispatchEvent(new KeyboardEvent('keyup', { key: 'Tab', shiftKey, bubbles: true }));
        }

        it.each(tabKeys)('keeps the popup owner through %s inside the popup', (_label, shiftKey) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const trigger = mount(document.createElement('button'));

            focusByPointer(trigger);
            const close = openPopup(trigger);
            const next = document.getElementById('controlled-popup')!.appendChild(document.createElement('button'));
            tabTo(next, shiftKey);
            close();
            mocks.handleKeydown.mockClear();
            const event = dispatchKey(trigger, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it.each(tabKeys)('ends the popup owner when %s leaves it for another button', (_label, shiftKey) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const trigger = mount(document.createElement('button'));
            const outside = mount(document.createElement('button'));

            focusByPointer(trigger);
            const close = openPopup(trigger);
            tabTo(outside, shiftKey);
            mocks.handleKeydown.mockClear();
            const onOutside = dispatchKey(outside, { key: ' ' });
            close();
            const onTrigger = dispatchKey(trigger, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(onOutside.defaultPrevented).toBe(false);
            expect(onTrigger.defaultPrevented).toBe(false);
        });

        it.each(tabKeys)('claims no trigger reached by %s as its popup closes behind it', (_label, shiftKey) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const trigger = mount(document.createElement('button'));

            focusByPointer(trigger);
            openPopup(trigger);
            // A popup that closes as focus leaves it can stop reading as open before the focus arrives.
            trigger.removeAttribute('aria-expanded');
            tabTo(trigger, shiftKey);
            mocks.handleKeydown.mockClear();
            const event = dispatchKey(trigger, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it.each(tabKeys)('ends the popup owner when %s lands on its still-open trigger', (_label, shiftKey) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const trigger = mount(document.createElement('button'));

            focusByPointer(trigger);
            openPopup(trigger);
            tabTo(trigger, shiftKey);
            // Only a popup still owned would carry the pointer through this dialog.
            openDialog().remove();
            trigger.focus();
            mocks.handleKeydown.mockClear();
            const event = dispatchKey(trigger, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it.each([
            ['role', 'alertdialog'],
            ['aria-modal', 'true'],
        ])('routes Space from a button focused after a [%s="%s"] the pointer owner opened', (attribute, value) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const neighbour = mount(document.createElement('button'));

            focusByPointer(opener);
            openDialog(attribute, value).remove();
            neighbour.focus();
            const event = dispatchKey(neighbour, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it.each([
            ['role', 'dialog'],
            ['aria-modal', 'false'],
        ])('claims no button focused after a non-modal [%s="%s"]', (attribute, value) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const neighbour = mount(document.createElement('button'));

            focusByPointer(opener);
            openDialog(attribute, value).remove();
            neighbour.focus();
            const event = dispatchKey(neighbour, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('keeps the pointer as owner through a press on the backdrop of its open dialog', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const backdrop = mount(document.createElement('div'));

            focusByPointer(opener);
            const dialog = openDialog();
            backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            dialog.remove();
            opener.focus();
            const event = dispatchKey(opener, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it('keeps the pointer as owner through a key outside its open dialog', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));

            focusByPointer(opener);
            const dialog = openDialog();
            dispatchKey(document.body, { key: 'Escape' });
            dialog.remove();
            opener.focus();
            mocks.handleKeydown.mockClear();
            const event = dispatchKey(opener, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it('keeps the pointer as owner through keys and presses inside its dialog', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));

            focusByPointer(opener);
            const dialog = openDialog();
            const second = dialog.appendChild(document.createElement('button'));
            dispatchKey(document.activeElement!, { key: 'Tab' });
            focusByPointer(second);
            dispatchKey(second, { key: 'Escape' });
            dialog.remove();
            opener.focus();
            mocks.handleKeydown.mockClear();
            const event = dispatchKey(opener, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it.each([
            ['pointer press', new MouseEvent('pointerdown', { bubbles: true })],
            ['key', new KeyboardEvent('keydown', { key: 'a', bubbles: true })],
        ])('forgets the dialog owner on a later %s once the dialog is gone', (_label, outsideEvent) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const neighbour = mount(document.createElement('button'));
            const elsewhere = mount(document.createElement('div'));

            focusByPointer(opener);
            openDialog().remove();
            elsewhere.dispatchEvent(outsideEvent);
            neighbour.focus();
            mocks.handleKeydown.mockClear();
            const event = dispatchKey(neighbour, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('leaves Space to a keyboard-reached button whose dialog the pointer then worked in', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));

            opener.focus();
            const dialog = openDialog();
            const first = dialog.querySelector('button')!;
            const second = dialog.appendChild(document.createElement('button'));
            focusByPointer(second);
            first.focus();
            dialog.remove();
            opener.focus();
            const event = dispatchKey(opener, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('keeps the pointer as owner when focus goes from its popup straight into a dialog', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const trigger = mount(document.createElement('button'));

            focusByPointer(trigger);
            const close = openPopup(trigger);
            const dialog = openDialog();
            dialog.remove();
            close();
            const event = dispatchKey(trigger, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it('keeps the pointer as owner when its popup hands focus back while still open, then to a dialog', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const trigger = mount(document.createElement('button'));

            focusByPointer(trigger);
            const close = openPopup(trigger);
            trigger.focus();
            const dialog = openDialog();
            dialog.remove();
            close();
            const event = dispatchKey(trigger, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it.each([{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }])(
            'routes Space after $key opens and closes a popup of a pointer-focused button',
            (menuKey) => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const button = mount(document.createElement('button'));

                focusByPointer(button);
                dispatchKey(button, menuKey);
                openPopup(button)();
                mocks.handleKeydown.mockClear();
                const event = dispatchKey(button, { key: ' ' });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
                expect(event.defaultPrevented).toBe(true);
            }
        );

        it.each([{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }])(
            'leaves Space to a keyboard-reached button after $key opens and closes its popup',
            (menuKey) => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const button = mount(document.createElement('button'));

                button.focus();
                dispatchKey(button, menuKey);
                openPopup(button)();
                mocks.handleKeydown.mockClear();
                const event = dispatchKey(button, { key: ' ' });

                expect(mocks.handleKeydown).not.toHaveBeenCalled();
                expect(event.defaultPrevented).toBe(false);
            }
        );

        it.each([
            [' ', 'after menu unmount'],
            ['Enter', 'after menu unmount'],
            [' ', 'before menu unmount'],
            ['Enter', 'before menu unmount'],
        ])(
            'routes %s to shortcuts when a pointer press dismisses an untracked menu returning focus %s',
            (key, timing) => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const opener = mount(document.createElement('button'));
                const second = mount(document.createElement('button'));
                const menu = mount(document.createElement('div'));
                menu.setAttribute('role', 'menu');
                const menuItem = menu.appendChild(document.createElement('button'));
                menuItem.setAttribute('role', 'menuitem');
                menuItem.focus();

                second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
                if (timing === 'after menu unmount') {
                    menu.remove();
                    opener.focus();
                } else {
                    opener.focus();
                    menu.remove();
                }
                second.focus();
                const event = dispatchKey(second, { key });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key }));
                expect(event.defaultPrevented).toBe(true);
            }
        );

        it.each(['direct', 'reopened'] as const)(
            'routes Space to shortcuts when a controlled popup returns focus while still expanded (%s)',
            (mode) => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const opener = mount(document.createElement('button'));
                const second = mount(document.createElement('button'));
                focusByPointer(opener);
                const popup = mount(document.createElement('div'));
                popup.id = 'controlled-menu-popup';
                popup.setAttribute('role', 'menu');
                const entry = popup.appendChild(document.createElement('button'));
                opener.setAttribute('aria-expanded', 'true');
                opener.setAttribute('aria-controls', popup.id);
                entry.focus();

                second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
                opener.focus();
                opener.removeAttribute('aria-expanded');
                popup.remove();
                second.focus();
                if (mode === 'reopened') {
                    openPopup(second)();
                }
                const event = dispatchKey(second, { key: ' ' });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
                expect(event.defaultPrevented).toBe(true);
            }
        );

        it('clears the stale popup after a direct press on second so later focusing opener keeps Space native', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const second = mount(document.createElement('button'));
            focusByPointer(opener);
            const popup = mount(document.createElement('div'));
            popup.id = 'controlled-menu-popup';
            popup.setAttribute('role', 'menu');
            const entry = popup.appendChild(document.createElement('button'));
            opener.setAttribute('aria-expanded', 'true');
            opener.setAttribute('aria-controls', popup.id);
            entry.focus();

            second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            opener.focus();
            opener.removeAttribute('aria-expanded');
            popup.remove();
            second.focus();
            const secondEvent = dispatchKey(second, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(secondEvent.defaultPrevented).toBe(true);

            mocks.handleKeydown.mockClear();
            opener.focus();
            const openerEvent = dispatchKey(opener, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(openerEvent.defaultPrevented).toBe(false);
        });

        it('clears pointerPressedButton on a stopped-propagation keydown after returning focus from a menu', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const second = mount(document.createElement('button'));
            const menu = mount(document.createElement('div'));
            menu.setAttribute('role', 'menu');
            const menuItem = menu.appendChild(document.createElement('button'));
            menuItem.setAttribute('role', 'menuitem');
            menuItem.focus();
            opener.addEventListener('keydown', (event) => {
                if (event.key === 'Delete') {
                    event.stopPropagation();
                }
            });

            second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            menu.remove();
            opener.focus();
            dispatchKey(opener, { key: 'Delete' });
            second.focus();
            mocks.handleKeydown.mockClear();
            const event = dispatchKey(second, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('leaves Space to an unfocused menuitem pressed inside a still-connected menu', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const menu = mount(document.createElement('div'));
            menu.setAttribute('role', 'menu');
            const menuItem1 = menu.appendChild(document.createElement('button'));
            menuItem1.setAttribute('role', 'menuitem');
            const menuItem2 = menu.appendChild(document.createElement('button'));
            menuItem2.setAttribute('role', 'menuitem');
            menuItem1.focus();

            menuItem2.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            opener.focus();
            menuItem2.focus();
            const event = dispatchKey(menuItem2, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('does not preserve pointerPressedButton on synthetic focusin with null relatedTarget while menu stays connected', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const second = mount(document.createElement('button'));
            const menu = mount(document.createElement('div'));
            menu.setAttribute('role', 'menu');
            const menuItem = menu.appendChild(document.createElement('button'));
            menuItem.setAttribute('role', 'menuitem');
            menuItem.focus();

            second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            opener.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));
            second.focus();
            const event = dispatchKey(second, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('does not preserve pointerPressedButton from a menu that already unmounted before pointerdown', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const second = mount(document.createElement('button'));
            const menu = mount(document.createElement('div'));
            menu.setAttribute('role', 'menu');
            const menuItem = menu.appendChild(document.createElement('button'));
            menuItem.setAttribute('role', 'menuitem');
            menuItem.focus();

            menu.remove();
            second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            opener.focus();
            second.focus();
            const event = dispatchKey(second, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('routes Space to shortcuts after a right-click closes an untracked menu and opens the second popup', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const second = mount(document.createElement('button'));
            const menu = mount(document.createElement('div'));
            menu.setAttribute('role', 'menu');
            const menuItem = menu.appendChild(document.createElement('button'));
            menuItem.setAttribute('role', 'menuitem');
            menuItem.focus();

            second.dispatchEvent(new MouseEvent('pointerdown', { button: 2, bubbles: true }));
            opener.focus();
            menu.remove();
            second.focus();
            const closeSecond = openPopup(second);
            closeSecond();
            const event = dispatchKey(second, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it('leaves Space to the opener when an untracked menu is dismissed by clicking a menuitem inside it', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const menu = mount(document.createElement('div'));
            menu.setAttribute('role', 'menu');
            const menuItem = menu.appendChild(document.createElement('button'));
            menuItem.setAttribute('role', 'menuitem');
            menuItem.focus();

            menuItem.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            opener.focus();
            menu.remove();
            const event = dispatchKey(opener, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it.each(['Escape', 'empty space'])(
            'leaves Space to the opener when an untracked menu is dismissed by %s',
            (dismissal) => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const opener = mount(document.createElement('button'));
                const empty = mount(document.createElement('div'));
                const menu = mount(document.createElement('div'));
                menu.setAttribute('role', 'menu');
                const menuItem = menu.appendChild(document.createElement('button'));
                menuItem.setAttribute('role', 'menuitem');
                menuItem.focus();

                if (dismissal === 'Escape') {
                    dispatchKey(menuItem, { key: 'Escape' });
                    mocks.handleKeydown.mockClear();
                } else {
                    empty.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
                }
                opener.focus();
                menu.remove();
                const event = dispatchKey(opener, { key: ' ' });

                expect(mocks.handleKeydown).not.toHaveBeenCalled();
                expect(event.defaultPrevented).toBe(false);
            }
        );

        it('does not preserve pointerPressedButton when focus leaves a persistent [role="listbox"]', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const second = mount(document.createElement('button'));
            const listbox = mount(document.createElement('div'));
            listbox.setAttribute('role', 'listbox');
            const option = listbox.appendChild(document.createElement('div'));
            option.setAttribute('role', 'option');
            option.tabIndex = 0;
            option.focus();

            second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            opener.focus();
            second.focus();
            const event = dispatchKey(second, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('does not preserve pointerPressedButton when pointerdown targeted a detached button', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const opener = mount(document.createElement('button'));
            const backdropButton = mount(document.createElement('button'));
            const menu = mount(document.createElement('div'));
            menu.setAttribute('role', 'menu');
            const menuItem = menu.appendChild(document.createElement('button'));
            menuItem.setAttribute('role', 'menuitem');
            menuItem.focus();

            backdropButton.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            backdropButton.remove();
            opener.focus();
            menu.remove();
            document.body.appendChild(backdropButton);
            backdropButton.focus();
            const event = dispatchKey(backdropButton, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('does not preserve pointerPressedButton on an unrelated focusin without a closing transient surface', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const other = mount(document.createElement('button'));
            const second = mount(document.createElement('button'));

            second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            other.focus();
            second.focus();
            const event = dispatchKey(second, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });
    });

    describe('native button activation', () => {
        it.each(['Enter', ' '])('leaves unmodified %s to a Tab-focused button', (key) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));
            button.focus();

            const event = dispatchKey(button, { key });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('stops claiming a pointer-focused button once Tab is pressed', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));
            focusByPointer(button);
            dispatchKey(button, { key: 'Tab' });
            mocks.handleKeydown.mockClear();

            const event = dispatchKey(button, { key: 'Enter' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it.each(['Enter', ' '])('routes %s from a button the pointer pressed and focused', (key) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));
            focusByPointer(button);

            const event = dispatchKey(button, { key });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key }));
            expect(event.defaultPrevented).toBe(true);
        });

        it.each(['Enter', ' '])(
            'leaves %s to a button focused by script after the pointer pressed elsewhere',
            (key) => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const button = mount(document.createElement('button'));
                const elsewhere = mount(document.createElement('div'));
                elsewhere.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
                button.focus();

                const event = dispatchKey(button, { key });

                expect(mocks.handleKeydown).not.toHaveBeenCalled();
                expect(event.defaultPrevented).toBe(false);
            }
        );

        it('prevents the default of Enter on a pointer-focused button even when the shortcut reports false (stop)', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(false);
            render(<Host />);
            const button = mount(document.createElement('button'));
            focusByPointer(button);

            const event = dispatchKey(button, { key: 'Enter' });

            expect(mocks.handleKeydown).toHaveBeenCalledOnce();
            expect(event.defaultPrevented).toBe(true);
        });

        it('routes Space from a button focused by keyboard once the pointer presses it', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));
            button.focus();
            button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));

            const event = dispatchKey(button, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
            expect(event.defaultPrevented).toBe(true);
        });

        it('forgets pointer focus when the button is refocused by script', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));
            focusByPointer(button);
            button.blur();
            button.focus();

            const event = dispatchKey(button, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it('forgets pointer focus when an already-focused clicked button is refocused by script', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));
            button.focus();
            button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            button.blur();
            button.focus();

            const event = dispatchKey(button, { key: ' ' });

            expect(mocks.handleKeydown).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        });

        it.each(['Enter', ' '])('routes modified %s from a focused button', (key) => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));
            button.focus();

            const event = dispatchKey(button, { key, metaKey: true });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ key, mod: true, keyTarget: 'workspace' })
            );
            expect(event.defaultPrevented).toBe(true);
        });

        it('continues routing unrelated keys and unmarked workspace Enter and Space', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockReturnValue(true);
            render(<Host />);
            const button = mount(document.createElement('button'));
            const canvas = mount(document.createElement('canvas'));
            button.focus();

            const unrelated = dispatchKey(button, { key: 'b' });
            const workspaceEnter = dispatchKey(canvas, { key: 'Enter' });
            const workspaceSpace = dispatchKey(document.body, { key: ' ' });

            expect(mocks.handleKeydown).toHaveBeenCalledTimes(3);
            expect(unrelated.defaultPrevented).toBe(true);
            expect(workspaceEnter.defaultPrevented).toBe(true);
            expect(workspaceSpace.defaultPrevented).toBe(true);
        });

        it('keeps modal and input gates and keyup cleanup', () => {
            openSessionWithCommandHandlers();
            const { unmount } = render(<Host />);
            const input = mount(document.createElement('input'));
            const dialog = mount(document.createElement('div'));
            dialog.setAttribute('role', 'dialog');
            const dialogButton = dialog.appendChild(document.createElement('button'));

            dispatchKey(input, { key: 'Enter' });
            expect(lastIsInput()).toBe(true);
            dispatchKey(dialogButton, { key: 'Enter' });
            expect(lastIsInput()).toBe(true);
            dialogButton.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
            expect(mocks.handleKeyup).toHaveBeenCalledExactlyOnceWith('Enter');

            unmount();
            dialogButton.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
            expect(mocks.handleKeyup).toHaveBeenCalledTimes(1);
        });

        describe('window blur and refocus', () => {
            it.each([' ', 'Enter'])(
                'preserves %s routing on a pointer-focused button across window blur and refocus',
                (key) => {
                    openSessionWithCommandHandlers();
                    mocks.handleKeydown.mockReturnValue(true);
                    render(<Host />);
                    const button = mount(document.createElement('button'));
                    focusByPointer(button);

                    simulateWindowBlurAndRefocus(button);
                    const event = dispatchKey(button, { key });

                    expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key }));
                    expect(event.defaultPrevented).toBe(true);
                }
            );

            it('preserves Space routing across inverse window blur/focusout and focusin/focus order', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const button = mount(document.createElement('button'));
                focusByPointer(button);

                window.dispatchEvent(new FocusEvent('blur'));
                button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
                button.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));
                window.dispatchEvent(new FocusEvent('focus'));

                const event = dispatchKey(button, { key: ' ' });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
                expect(event.defaultPrevented).toBe(true);
            });

            it('preserves Space routing when window focus is followed directly by keydown without focusin', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const button = mount(document.createElement('button'));
                focusByPointer(button);

                button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
                window.dispatchEvent(new FocusEvent('blur'));
                window.dispatchEvent(new FocusEvent('focus'));

                const event = dispatchKey(button, { key: ' ' });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
                expect(event.defaultPrevented).toBe(true);
            });

            it.each([' ', 'Enter'])(
                'keeps native %s activation on a keyboard-focused button across window blur and refocus',
                (key) => {
                    openSessionWithCommandHandlers();
                    mocks.handleKeydown.mockReturnValue(true);
                    render(<Host />);
                    const button = mount(document.createElement('button'));
                    button.focus();

                    simulateWindowBlurAndRefocus(button);
                    const event = dispatchKey(button, { key });

                    expect(mocks.handleKeydown).not.toHaveBeenCalled();
                    expect(event.defaultPrevented).toBe(false);
                }
            );

            it('preserves restoredPointerOwner across window blur and refocus', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const trigger = mount(document.createElement('button'));
                focusByPointer(trigger);
                openPopup(trigger)();

                simulateWindowBlurAndRefocus(trigger);
                const event = dispatchKey(trigger, { key: ' ' });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
                expect(event.defaultPrevented).toBe(true);
            });

            it('preserves restoredPointerOwner when a pointer-opened popup closes while the window is blurred', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const trigger = mount(document.createElement('button'));
                focusByPointer(trigger);
                const close = openPopup(trigger);
                const entry = document.activeElement as HTMLElement;

                entry.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
                window.dispatchEvent(new FocusEvent('blur'));
                close();
                window.dispatchEvent(new FocusEvent('focus'));
                trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));

                const event = dispatchKey(trigger, { key: ' ' });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
                expect(event.defaultPrevented).toBe(true);
            });

            it('resets tabbingInPopup on window blur so refocusing a still-open trigger keeps popup ownership', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const trigger = mount(document.createElement('button'));
                focusByPointer(trigger);
                const close = openPopup(trigger);
                const entry = document.activeElement as HTMLElement;

                entry.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
                entry.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
                window.dispatchEvent(new FocusEvent('blur'));
                window.dispatchEvent(new FocusEvent('focus'));
                trigger.focus();
                entry.focus();
                close();

                const event = dispatchKey(trigger, { key: ' ' });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
                expect(event.defaultPrevented).toBe(true);
            });

            it('preserves pointerOwnedDialog across window blur and refocus while a modal dialog is open', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const opener = mount(document.createElement('button'));
                const neighbour = mount(document.createElement('button'));
                focusByPointer(opener);
                const dialog = openDialog();

                simulateWindowBlurAndRefocus(document.activeElement as HTMLElement);
                dialog.remove();
                neighbour.focus();
                const event = dispatchKey(neighbour, { key: ' ' });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
                expect(event.defaultPrevented).toBe(true);
            });

            it('does not preserve pointer focus on a synthetic focusout without a window blur', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const button = mount(document.createElement('button'));
                focusByPointer(button);

                button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
                button.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));
                const event = dispatchKey(button, { key: ' ' });

                expect(mocks.handleKeydown).not.toHaveBeenCalled();
                expect(event.defaultPrevented).toBe(false);
            });

            it('does not transfer or preserve pointer focus if focus moves to another button while blurred', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const button = mount(document.createElement('button'));
                const other = mount(document.createElement('button'));
                focusByPointer(button);

                button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
                window.dispatchEvent(new FocusEvent('blur'));
                other.focus();
                window.dispatchEvent(new FocusEvent('focus'));
                other.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));

                const event = dispatchKey(other, { key: ' ' });

                expect(mocks.handleKeydown).not.toHaveBeenCalled();
                expect(event.defaultPrevented).toBe(false);
            });

            it('forgets pointer focus if button.blur(); button.focus(); runs while the window is blurred', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const button = mount(document.createElement('button'));
                focusByPointer(button);

                button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
                window.dispatchEvent(new FocusEvent('blur'));
                button.blur();
                button.focus();
                window.dispatchEvent(new FocusEvent('focus'));
                button.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));

                const event = dispatchKey(button, { key: ' ' });

                expect(mocks.handleKeydown).not.toHaveBeenCalled();
                expect(event.defaultPrevented).toBe(false);
            });

            it('clears restored pointer focus on Tab and on button.blur(); button.focus();', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const button = mount(document.createElement('button'));

                focusByPointer(button);
                simulateWindowBlurAndRefocus(button);
                dispatchKey(button, { key: 'Tab' });
                mocks.handleKeydown.mockClear();
                const enterEvent = dispatchKey(button, { key: 'Enter' });

                expect(mocks.handleKeydown).not.toHaveBeenCalled();
                expect(enterEvent.defaultPrevented).toBe(false);

                focusByPointer(button);
                simulateWindowBlurAndRefocus(button);
                button.blur();
                button.focus();
                const spaceEvent = dispatchKey(button, { key: ' ' });

                expect(mocks.handleKeydown).not.toHaveBeenCalled();
                expect(spaceEvent.defaultPrevented).toBe(false);
            });

            it('claims a second button pressed right after window focus before deferred focusin completes', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const first = mount(document.createElement('button'));
                const second = mount(document.createElement('button'));
                focusByPointer(first);

                first.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
                window.dispatchEvent(new FocusEvent('blur'));
                window.dispatchEvent(new FocusEvent('focus'));
                second.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
                first.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));
                second.focus();

                const event = dispatchKey(second, { key: ' ' });

                expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: ' ' }));
                expect(event.defaultPrevented).toBe(true);
            });

            it('clears same-button pointerPressedButton during deferred focusin so a later script refocus does not claim it', () => {
                openSessionWithCommandHandlers();
                mocks.handleKeydown.mockReturnValue(true);
                render(<Host />);
                const first = mount(document.createElement('button'));
                focusByPointer(first);

                first.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
                window.dispatchEvent(new FocusEvent('blur'));
                window.dispatchEvent(new FocusEvent('focus'));
                first.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
                first.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));
                first.blur();
                first.focus();

                const event = dispatchKey(first, { key: ' ' });

                expect(mocks.handleKeydown).not.toHaveBeenCalled();
                expect(event.defaultPrevented).toBe(false);
            });
        });
    });

    describe('modal and menu portal surfaces (#3618)', () => {
        it('classifies Delete from an SVG child of a dialog as text entry', () => {
            openSessionWithCommandHandlers();
            mocks.handleKeydown.mockImplementationOnce(({ keyTarget }) => keyTarget === 'workspace');
            render(<Host />);
            const dialog = mount(document.createElement('div'));
            dialog.setAttribute('role', 'dialog');
            const icon = dialog.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'svg'));
            const path = icon.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'path'));

            const event = dispatchKey(path, { key: 'Delete' });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ key: 'Delete', keyTarget: 'textEntry' })
            );
            expect(event.defaultPrevented).toBe(false);
        });

        it('gates the global shortcut (isInput=true) when Delete fires inside a [role="dialog"] surface', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            // Radix Dialog and Popover content render role="dialog" and hold
            // focus while open; the hand-rolled dialogService portals mark the
            // same role. A keydown originating inside must not fall through to
            // the arrangement clip-delete behind the surface.
            const dialog = mount(document.createElement('div'));
            dialog.setAttribute('role', 'dialog');
            const surfaceButton = dialog.appendChild(document.createElement('button'));

            surfaceButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));

            expect(lastIsInput()).toBe(true);
        });

        it('gates the global shortcut (isInput=true) when Backspace fires inside a [role="menu"] surface', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            // Radix DropdownMenu content renders role="menu" and moves focus
            // into it on open; the context-menu portals mark the same role.
            const menu = mount(document.createElement('div'));
            menu.setAttribute('role', 'menu');
            const menuItem = menu.appendChild(document.createElement('div'));
            menuItem.setAttribute('role', 'menuitem');

            menuItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));

            expect(lastIsInput()).toBe(true);
        });

        it('gates the global shortcut (isInput=true) when Delete fires inside a [role="listbox"] surface', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            // Selection popups such as the mixer's routing menus render
            // role="listbox" with tab-focusable option buttons.
            const listbox = mount(document.createElement('div'));
            listbox.setAttribute('role', 'listbox');
            const option = listbox.appendChild(document.createElement('div'));
            option.setAttribute('role', 'option');

            option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));

            expect(lastIsInput()).toBe(true);
        });

        it('gates the global shortcut (isInput=true) when Delete fires inside a [role="alertdialog"] surface', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            // Alert surfaces such as the load-failure overlay render
            // role="alertdialog" and hold focus while on screen.
            const alert = mount(document.createElement('div'));
            alert.setAttribute('role', 'alertdialog');
            const surfaceButton = alert.appendChild(document.createElement('button'));

            surfaceButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));

            expect(lastIsInput()).toBe(true);
        });

        it('does NOT gate a keydown originating outside an open dialog surface', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            // The gate is origin-based, not presence-based: an open dialog
            // elsewhere in the document must not steal the timeline's Delete.
            const dialog = mount(document.createElement('div'));
            dialog.setAttribute('role', 'dialog');
            const timeline = mount(document.createElement('div'));

            timeline.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));

            expect(lastIsInput()).toBe(false);
        });
    });

    describe('key identity', () => {
        afterEach(async () => {
            Object.defineProperty(navigator, 'keyboard', {
                configurable: true,
                value: { getLayoutMap: () => Promise.resolve(new Map()) },
            });
            await loadKeyboardLayoutMap();
            Reflect.deleteProperty(navigator, 'keyboard');
        });

        it('hands handleKeydown the physical key for a modifier-altered character', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const timeline = mount(document.createElement('div'));

            dispatchKey(timeline, { key: '∂', code: 'KeyD', altKey: true });
            dispatchKey(timeline, { key: '!', code: 'Digit1', shiftKey: true });

            expect(mocks.handleKeydown.mock.calls.map(([desc]) => desc)).toMatchObject([
                { key: 'd', code: 'KeyD', alt: true, shift: false },
                { key: '1', code: 'Digit1', alt: false, shift: true },
            ]);
        });

        it('resolves through the loaded keyboard layout map rather than the US table', async () => {
            // AZERTY: the physical KeyQ key types `a`; Option+A reports `æ` there.
            Object.defineProperty(navigator, 'keyboard', {
                configurable: true,
                value: { getLayoutMap: () => Promise.resolve(new Map([['KeyQ', 'a']])) },
            });
            openSessionWithCommandHandlers();
            render(<Host />);
            const timeline = mount(document.createElement('div'));
            await vi.waitFor(() => {
                expect(currentKeyboardLayoutMap()?.get('KeyQ')).toBe('a');
            });

            dispatchKey(timeline, { key: 'æ', code: 'KeyQ', altKey: true });

            expect(mocks.handleKeydown.mock.calls.at(-1)?.[0]).toMatchObject({ key: 'a', code: 'KeyQ', alt: true });
        });

        it('passes physical code alongside key for AZERTY Digit1 and Shift+Digit1', async () => {
            Object.defineProperty(navigator, 'keyboard', {
                configurable: true,
                value: { getLayoutMap: () => Promise.resolve(new Map([['Digit1', '&']])) },
            });
            openSessionWithCommandHandlers();
            render(<Host />);
            const timeline = mount(document.createElement('div'));
            await vi.waitFor(() => {
                expect(currentKeyboardLayoutMap()?.get('Digit1')).toBe('&');
            });

            dispatchKey(timeline, { key: '&', code: 'Digit1' });
            dispatchKey(timeline, { key: '1', code: 'Digit1', shiftKey: true });

            expect(mocks.handleKeydown.mock.calls.map(([desc]) => desc)).toMatchObject([
                { key: '&', code: 'Digit1', shift: false },
                { key: '&', code: 'Digit1', shift: true },
            ]);
        });

        it('refreshes the keyboard layout map when the window regains focus', async () => {
            Object.defineProperty(navigator, 'keyboard', {
                configurable: true,
                value: { getLayoutMap: () => Promise.resolve(new Map([['KeyQ', 'a']])) },
            });
            openSessionWithCommandHandlers();
            render(<Host />);
            const timeline = mount(document.createElement('div'));
            await vi.waitFor(() => {
                expect(currentKeyboardLayoutMap()?.get('KeyQ')).toBe('a');
            });

            Object.defineProperty(navigator, 'keyboard', {
                configurable: true,
                value: {
                    getLayoutMap: () =>
                        Promise.resolve(
                            new Map([
                                ['KeyQ', 'q'],
                                ['KeyY', 'z'],
                            ])
                        ),
                },
            });
            window.dispatchEvent(new FocusEvent('focus'));

            await vi.waitFor(() => {
                expect(currentKeyboardLayoutMap()?.get('KeyY')).toBe('z');
            });

            dispatchKey(timeline, { key: '¥', code: 'KeyY', altKey: true });

            expect(mocks.handleKeydown.mock.calls.at(-1)?.[0]).toMatchObject({ key: 'z', code: 'KeyY', alt: true });
        });
    });

    describe('Delete Selection focus scoping (#10697)', () => {
        function lastBlocksSelectionDeletion(): boolean | undefined {
            const calls = mocks.handleKeydown.mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            return calls[calls.length - 1]![0].blocksSelectionDeletion;
        }

        function mountScopedSurface(): {
            scope: HTMLDivElement;
            canvas: HTMLCanvasElement;
            scopedButton: HTMLButtonElement;
        } {
            const scope = mount(document.createElement('div'));
            scope.setAttribute('data-selection-delete-scope', '');
            const canvas = scope.appendChild(document.createElement('canvas'));
            canvas.tabIndex = 0;
            const scopedButton = scope.appendChild(document.createElement('button'));
            scopedButton.type = 'button';
            return { scope, canvas, scopedButton };
        }

        it('admits Delete on page root targets (window, document, document.body, document.documentElement)', () => {
            openSessionWithCommandHandlers();
            render(<Host />);

            const pageRoots = [
                ['window', window],
                ['document', document],
                ['body', document.body],
                ['documentElement', document.documentElement],
            ] as const;

            for (const [label, target] of pageRoots) {
                mocks.handleKeydown.mockClear();
                dispatchKey(target, { key: 'Delete' });
                expect(lastBlocksSelectionDeletion(), label).toBe(false);
            }
        });

        it('admits Delete on [data-focus-landmark] itself while blocking child controls and blocked landmarks', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const landmark = mount(document.createElement('main'));
            landmark.setAttribute('data-focus-landmark', '');
            landmark.tabIndex = -1;
            const childButton = landmark.appendChild(document.createElement('button'));
            childButton.type = 'button';
            const childFocusable = landmark.appendChild(document.createElement('div'));
            childFocusable.tabIndex = 0;

            landmark.focus();
            dispatchKey(landmark, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(false);

            focusByPointer(childButton);
            dispatchKey(childButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);

            childFocusable.focus();
            dispatchKey(childFocusable, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);

            landmark.setAttribute('data-block-selection-delete', '');
            landmark.focus();
            dispatchKey(landmark, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);
        });

        it('admits Delete on a timeline canvas inside [data-selection-delete-scope]', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { canvas } = mountScopedSurface();
            canvas.focus();

            dispatchKey(canvas, { key: 'Delete' });

            expect(lastBlocksSelectionDeletion()).toBe(false);
        });

        it('admits Delete on a pointer-clicked button inside [data-selection-delete-scope]', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scopedButton } = mountScopedSurface();
            focusByPointer(scopedButton);

            dispatchKey(scopedButton, { key: 'Delete' });

            expect(lastBlocksSelectionDeletion()).toBe(false);
        });

        it('admits Delete on a scoped button with restoredPointerOwner after a pointer-opened popup closes', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scopedButton } = mountScopedSurface();
            const popup = mount(document.createElement('div'));
            popup.id = 'scoped-popup';
            const popupItem = popup.appendChild(document.createElement('button'));

            focusByPointer(scopedButton);
            scopedButton.setAttribute('aria-expanded', 'true');
            scopedButton.setAttribute('aria-controls', popup.id);
            popupItem.focus();
            scopedButton.removeAttribute('aria-expanded');
            popup.remove();
            scopedButton.focus();

            dispatchKey(scopedButton, { key: 'Delete' });

            expect(lastBlocksSelectionDeletion()).toBe(false);
        });

        it('blocks Delete on a keyboard-tabbed scoped button and after Tab clears pointer focus', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scopedButton } = mountScopedSurface();

            scopedButton.focus();
            dispatchKey(scopedButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);

            focusByPointer(scopedButton);
            dispatchKey(scopedButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(false);

            dispatchKey(scopedButton, { key: 'Tab' });
            dispatchKey(scopedButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);
        });

        it('blocks Delete on an outside button whether keyboard-tabbed or pointer-clicked', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const mixerTabButton = mount(document.createElement('button'));
            mixerTabButton.type = 'button';

            mixerTabButton.focus();
            dispatchKey(mixerTabButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);

            focusByPointer(mixerTabButton);
            dispatchKey(mixerTabButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);
        });

        it('blocks Delete on faders and sliders both outside and inside [data-selection-delete-scope]', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scope } = mountScopedSurface();

            const outsideRange = mount(document.createElement('input'));
            outsideRange.type = 'range';
            const outsideSlider = mount(document.createElement('div'));
            outsideSlider.setAttribute('role', 'slider');
            outsideSlider.tabIndex = 0;

            const insideRange = scope.appendChild(document.createElement('input'));
            insideRange.type = 'range';
            const insideSlider = scope.appendChild(document.createElement('div'));
            insideSlider.setAttribute('role', 'slider');
            insideSlider.tabIndex = 0;

            for (const control of [outsideRange, outsideSlider, insideRange, insideSlider]) {
                mocks.handleKeydown.mockClear();
                control.focus();
                dispatchKey(control, { key: 'Delete' });
                expect(lastBlocksSelectionDeletion(), control.outerHTML).toBe(true);
            }
        });

        it('blocks Delete on [role="scrollbar"] and [role="separator"] inside [data-selection-delete-scope]', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scope } = mountScopedSurface();

            const scrollbar = scope.appendChild(document.createElement('div'));
            scrollbar.setAttribute('role', 'scrollbar');
            scrollbar.tabIndex = 0;

            const separator = scope.appendChild(document.createElement('div'));
            separator.setAttribute('role', 'separator');
            separator.tabIndex = 0;

            for (const control of [scrollbar, separator]) {
                mocks.handleKeydown.mockClear();
                control.focus();
                dispatchKey(control, { key: 'Delete' });
                expect(lastBlocksSelectionDeletion(), control.outerHTML).toBe(true);
            }
        });

        it('blocks Delete when [data-block-selection-delete] is present inside [data-selection-delete-scope]', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scope } = mountScopedSurface();

            const blockedSurface = scope.appendChild(document.createElement('div'));
            blockedSurface.setAttribute('data-block-selection-delete', '');
            blockedSurface.tabIndex = 0;
            blockedSurface.focus();
            dispatchKey(blockedSurface, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);

            const blockedButton = blockedSurface.appendChild(document.createElement('button'));
            blockedButton.type = 'button';
            focusByPointer(blockedButton);
            dispatchKey(blockedButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);
        });

        it('admits Delete on a span inside a pointer-clicked scoped button and blocks it when keyboard-focused', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scopedButton } = mountScopedSurface();
            const label = scopedButton.appendChild(document.createElement('span'));
            label.textContent = 'Play';
            focusByPointer(scopedButton);

            dispatchKey(label, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(false);

            scopedButton.blur();
            scopedButton.focus();
            dispatchKey(label, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);
        });

        it('blocks Delete on a non-<button> [role="button"] inside [data-selection-delete-scope]', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scope } = mountScopedSurface();
            const roleButton = scope.appendChild(document.createElement('div'));
            roleButton.setAttribute('role', 'button');
            roleButton.tabIndex = 0;

            roleButton.focus();
            dispatchKey(roleButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);

            focusByPointer(roleButton);
            dispatchKey(roleButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);
        });

        it('handles <button role="radio"> vs non-button [role="radio"] inside [data-selection-delete-scope]', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scope } = mountScopedSurface();

            const radioButton = scope.appendChild(document.createElement('button'));
            radioButton.type = 'button';
            radioButton.setAttribute('role', 'radio');

            focusByPointer(radioButton);
            dispatchKey(radioButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(false);

            radioButton.blur();
            radioButton.focus();
            dispatchKey(radioButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);

            const divRadio = scope.appendChild(document.createElement('div'));
            divRadio.setAttribute('role', 'radio');
            divRadio.tabIndex = 0;
            focusByPointer(divRadio);
            dispatchKey(divRadio, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);
        });

        it('blocks Delete on a button outside [data-selection-delete-scope] even with restoredPointerOwner', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const outsideButton = mount(document.createElement('button'));
            outsideButton.type = 'button';
            const popup = mount(document.createElement('div'));
            popup.id = 'outside-popup';
            const popupItem = popup.appendChild(document.createElement('button'));

            focusByPointer(outsideButton);
            outsideButton.setAttribute('aria-expanded', 'true');
            outsideButton.setAttribute('aria-controls', popup.id);
            popupItem.focus();
            outsideButton.removeAttribute('aria-expanded');
            popup.remove();
            outsideButton.focus();

            dispatchKey(outsideButton, { key: 'Delete' });

            expect(lastBlocksSelectionDeletion()).toBe(true);
        });

        it('blocks Delete on a focusable non-button <div tabIndex={0}> outside [data-selection-delete-scope]', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const outsideSurface = mount(document.createElement('div'));
            outsideSurface.tabIndex = 0;
            outsideSurface.focus();

            dispatchKey(outsideSurface, { key: 'Delete' });

            expect(lastBlocksSelectionDeletion()).toBe(true);
        });

        it('sets blocksSelectionDeletion to true for Mod+Shift+Delete on an outside button', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const outsideButton = mount(document.createElement('button'));
            outsideButton.type = 'button';
            focusByPointer(outsideButton);

            dispatchKey(outsideButton, { key: 'Delete', metaKey: true, shiftKey: true });

            expect(mocks.handleKeydown).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    key: 'Delete',
                    mod: true,
                    shift: true,
                    blocksSelectionDeletion: true,
                })
            );
        });

        it('preserves Delete selection scoping across window blur and refocus', () => {
            openSessionWithCommandHandlers();
            render(<Host />);
            const { scopedButton } = mountScopedSurface();
            const outsideButton = mount(document.createElement('button'));
            outsideButton.type = 'button';

            focusByPointer(scopedButton);
            simulateWindowBlurAndRefocus(scopedButton);
            dispatchKey(scopedButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(false);

            focusByPointer(scopedButton);
            openPopup(scopedButton)();
            simulateWindowBlurAndRefocus(scopedButton);
            dispatchKey(scopedButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(false);

            scopedButton.blur();
            scopedButton.focus();
            simulateWindowBlurAndRefocus(scopedButton);
            dispatchKey(scopedButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);

            focusByPointer(outsideButton);
            simulateWindowBlurAndRefocus(outsideButton);
            dispatchKey(outsideButton, { key: 'Delete' });
            expect(lastBlocksSelectionDeletion()).toBe(true);
        });
    });
});
