import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultTrackState,
    trackStore,
    type Clip,
} from '#/modules/Arrangement/stores';
import { clearClipSelection, createTrack, deleteClips, deleteTimeRange, setMarqueeSelection } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeUserAppAction, setCommandEventBus } from '#/modules/Command/useCases';
import { defaultProjectStoreState, projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import { type ActionHandler } from '#/utils/handlerContract';

import { shortcutStore, type ShortcutStoreState } from '../../../stores/shortcutStore';
import { useGlobalKeyboardShortcuts } from '../keyboardShortcutsContract';

const mocks = vi.hoisted(() => ({
    deleteClips: vi.fn<typeof deleteClips>(() => Promise.resolve(true)),
    clearClipSelection: vi.fn<typeof clearClipSelection>(),
    deleteTimeRange: vi.fn<typeof deleteTimeRange>(() => Promise.resolve(true)),
    setMarqueeSelection: vi.fn<typeof setMarqueeSelection>(),
    executeUserAppAction: vi.fn<typeof executeUserAppAction>(() => Promise.resolve()),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    deleteClips: mocks.deleteClips,
    clearClipSelection: mocks.clearClipSelection,
    deleteTimeRange: mocks.deleteTimeRange,
    setMarqueeSelection: mocks.setMarqueeSelection,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));

const Host = (): null => {
    useGlobalKeyboardShortcuts();
    return null;
};

const initialShortcutState: ShortcutStoreState = structuredClone(
    shortcutStore.value ?? { definitions: [], customMappings: {} }
);

function stubTogglePlaybackHandler(): ActionHandler {
    return {
        undoable: false,
        execute: () => {},
        describe: () => ({ label: 'togglePlayback' }),
    };
}

function createSelectedClipFixture(): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip 1',
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function dispatchKey(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
}

function focusByPointer(element: HTMLElement): void {
    element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    element.focus();
}

describe('Delete Selection focus scope integration (#10697)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        Container.clear();
        setCommandEventBus({ emit: () => Promise.resolve() });
        shortcutStore.set(structuredClone(initialShortcutState));
        projectLoadFailureStore.set(null);
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            loading: false,
            initialized: true,
        });
        clearHandlerRegistry();
        registerHandlerMap({ togglePlayback: stubTogglePlaybackHandler() });

        const clip = createSelectedClipFixture();
        const track = createTrack({ id: 'track-1', name: 'Track 1', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({
            ...defaultTrackState,
            selectedTrackId: 'track-1',
            tracks: [{ ...track, clips: [clip] }],
        });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            selectedClipId: clip.id,
            selectedClipIds: [clip.id],
        });
    });

    afterEach(() => {
        cleanup();
        clearHandlerRegistry();
        shortcutStore.set(structuredClone(initialShortcutState));
        projectLoadFailureStore.set(null);
        projectStore.set(structuredClone(defaultProjectStoreState));
        trackStore.set(defaultTrackState);
        clipSelectionStore.set(defaultClipSelectionState);
        Container.clear();
    });

    it('deletes the selected clip when Delete fires on document.body', () => {
        render(<Host />);

        const event = dispatchKey(document.body, { key: 'Delete' });

        expect(event.defaultPrevented).toBe(true);
        expect(mocks.deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-1']);
        expect(mocks.clearClipSelection).toHaveBeenCalledTimes(1);
    });

    it('deletes the selected clip when Delete fires on a timeline canvas inside [data-selection-delete-scope]', () => {
        render(
            <>
                <Host />
                <div data-selection-delete-scope="">
                    <canvas data-testid="timeline-canvas" tabIndex={0} />
                </div>
            </>
        );
        const canvas = screen.getByTestId('timeline-canvas');
        canvas.focus();

        const event = dispatchKey(canvas, { key: 'Delete' });

        expect(event.defaultPrevented).toBe(true);
        expect(mocks.deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-1']);
        expect(mocks.clearClipSelection).toHaveBeenCalledTimes(1);
    });

    it('deletes the selected clip when Delete fires on a pointer-clicked button inside [data-selection-delete-scope]', () => {
        render(
            <>
                <Host />
                <div data-selection-delete-scope="">
                    <button type="button">Play</button>
                </div>
            </>
        );
        const playButton = screen.getByRole('button', { name: 'Play' });
        focusByPointer(playButton);

        const event = dispatchKey(playButton, { key: 'Delete' });

        expect(event.defaultPrevented).toBe(true);
        expect(mocks.deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-1']);
        expect(mocks.clearClipSelection).toHaveBeenCalledTimes(1);
    });

    it('does not delete the selected clip when Delete fires on a keyboard-focused button inside [data-selection-delete-scope]', () => {
        render(
            <>
                <Host />
                <div data-selection-delete-scope="">
                    <button type="button">Play</button>
                </div>
            </>
        );
        const playButton = screen.getByRole('button', { name: 'Play' });
        playButton.focus();

        const event = dispatchKey(playButton, { key: 'Delete' });

        expect(event.defaultPrevented).toBe(false);
        expect(mocks.deleteClips).not.toHaveBeenCalled();
        expect(mocks.clearClipSelection).not.toHaveBeenCalled();
    });

    it('does not delete the selected clip when Delete fires on an outside mixer button (pointer-clicked or keyboard-focused)', () => {
        render(
            <>
                <Host />
                <div data-testid="mixer-panel">
                    <button type="button">Mute</button>
                </div>
            </>
        );
        const muteButton = screen.getByRole('button', { name: 'Mute' });

        muteButton.focus();
        const keyboardEvent = dispatchKey(muteButton, { key: 'Delete' });
        expect(keyboardEvent.defaultPrevented).toBe(false);

        focusByPointer(muteButton);
        const pointerEvent = dispatchKey(muteButton, { key: 'Delete' });
        expect(pointerEvent.defaultPrevented).toBe(false);

        expect(mocks.deleteClips).not.toHaveBeenCalled();
        expect(mocks.clearClipSelection).not.toHaveBeenCalled();
    });

    it('does not delete the selected clip when Delete fires on faders or sliders (role="slider" and input[type="range"])', () => {
        render(
            <>
                <Host />
                <div data-selection-delete-scope="">
                    <div role="slider" aria-label="Scoped slider" aria-valuenow={50} tabIndex={0} />
                    <input type="range" aria-label="Scoped range" defaultValue={50} />
                </div>
                <div role="slider" aria-label="Mixer fader" aria-valuenow={50} tabIndex={0} />
                <input type="range" aria-label="Mixer range" defaultValue={50} />
            </>
        );

        const controls = [
            screen.getByRole('slider', { name: 'Scoped slider' }),
            screen.getByRole('slider', { name: 'Scoped range' }),
            screen.getByRole('slider', { name: 'Mixer fader' }),
            screen.getByRole('slider', { name: 'Mixer range' }),
        ];

        for (const control of controls) {
            control.focus();
            const event = dispatchKey(control, { key: 'Delete' });
            expect(event.defaultPrevented).toBe(false);
        }

        expect(mocks.deleteClips).not.toHaveBeenCalled();
        expect(mocks.clearClipSelection).not.toHaveBeenCalled();
    });

    it('admits Backspace on the timeline canvas and blocks it on an outside button or keyboard-focused scoped button', () => {
        render(
            <>
                <Host />
                <div data-selection-delete-scope="">
                    <canvas data-testid="timeline-canvas" tabIndex={0} />
                    <button type="button">Play</button>
                </div>
                <button type="button">Mixer solo</button>
            </>
        );
        const canvas = screen.getByTestId('timeline-canvas');
        const playButton = screen.getByRole('button', { name: 'Play' });
        const soloButton = screen.getByRole('button', { name: 'Mixer solo' });

        playButton.focus();
        expect(dispatchKey(playButton, { key: 'Backspace' }).defaultPrevented).toBe(false);

        focusByPointer(soloButton);
        expect(dispatchKey(soloButton, { key: 'Backspace' }).defaultPrevented).toBe(false);
        expect(mocks.deleteClips).not.toHaveBeenCalled();

        canvas.focus();
        expect(dispatchKey(canvas, { key: 'Backspace' }).defaultPrevented).toBe(true);
        expect(mocks.deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-1']);
        expect(mocks.clearClipSelection).toHaveBeenCalledTimes(1);
    });

    it('deletes the selected clip on [data-focus-landmark] itself while blocking child buttons outside scope', () => {
        render(
            <>
                <Host />
                <main data-focus-landmark="" tabIndex={-1} data-testid="workspace-main">
                    <button type="button">Sidebar button</button>
                </main>
            </>
        );
        const main = screen.getByTestId('workspace-main');
        const sidebarButton = screen.getByRole('button', { name: 'Sidebar button' });

        focusByPointer(sidebarButton);
        expect(dispatchKey(sidebarButton, { key: 'Delete' }).defaultPrevented).toBe(false);
        expect(mocks.deleteClips).not.toHaveBeenCalled();

        main.focus();
        expect(dispatchKey(main, { key: 'Delete' }).defaultPrevented).toBe(true);
        expect(mocks.deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-1']);
        expect(mocks.clearClipSelection).toHaveBeenCalledTimes(1);
    });

    it('admits Delete on a pointer-clicked <button role="radio"> inside scope and blocks it when keyboard-focused', () => {
        render(
            <>
                <Host />
                <div data-selection-delete-scope="">
                    <button type="button" role="radio" aria-checked="true">
                        Select tool
                    </button>
                </div>
            </>
        );
        const toolRadio = screen.getByRole('radio', { name: 'Select tool' });

        toolRadio.focus();
        expect(dispatchKey(toolRadio, { key: 'Delete' }).defaultPrevented).toBe(false);
        expect(mocks.deleteClips).not.toHaveBeenCalled();

        focusByPointer(toolRadio);
        expect(dispatchKey(toolRadio, { key: 'Delete' }).defaultPrevented).toBe(true);
        expect(mocks.deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-1']);
        expect(mocks.clearClipSelection).toHaveBeenCalledTimes(1);
    });

    it('deletes a marquee time selection on the timeline canvas while blocking it on an outside button', async () => {
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: ['track-1'] },
        });
        render(
            <>
                <Host />
                <div data-selection-delete-scope="">
                    <canvas data-testid="timeline-canvas" tabIndex={0} />
                </div>
                <button type="button">Mixer mute</button>
            </>
        );
        const canvas = screen.getByTestId('timeline-canvas');
        const muteButton = screen.getByRole('button', { name: 'Mixer mute' });

        focusByPointer(muteButton);
        expect(dispatchKey(muteButton, { key: 'Delete' }).defaultPrevented).toBe(false);
        expect(mocks.deleteTimeRange).not.toHaveBeenCalled();

        canvas.focus();
        expect(dispatchKey(canvas, { key: 'Delete' }).defaultPrevented).toBe(true);
        expect(mocks.deleteTimeRange).toHaveBeenCalledExactlyOnceWith(0, 4, ['track-1']);
        await vi.waitFor(() => {
            expect(mocks.setMarqueeSelection).toHaveBeenCalledWith(null);
        });
    });

    it('gates editing.deleteSelection regardless of key binding: rebound mod+shift+F8 is blocked outside and admitted in scope while Delete rebound to togglePlayback still fires outside', () => {
        shortcutStore.set({
            definitions: initialShortcutState.definitions,
            customMappings: {
                'editing.deleteSelection': ['mod+shift+F8'],
                'transport.togglePlayback': ['Delete'],
            },
        });
        render(
            <>
                <Host />
                <div data-selection-delete-scope="">
                    <canvas data-testid="timeline-canvas" tabIndex={0} />
                </div>
                <div>
                    <button type="button">Mixer solo</button>
                </div>
            </>
        );
        const canvas = screen.getByTestId('timeline-canvas');
        const soloButton = screen.getByRole('button', { name: 'Mixer solo' });

        focusByPointer(soloButton);
        const blockedRebound = dispatchKey(soloButton, { key: 'F8', metaKey: true, shiftKey: true });
        expect(blockedRebound.defaultPrevented).toBe(false);
        expect(mocks.deleteClips).not.toHaveBeenCalled();

        const admittedOtherCommand = dispatchKey(soloButton, { key: 'Delete' });
        expect(admittedOtherCommand.defaultPrevented).toBe(true);
        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });

        canvas.focus();
        const admittedRebound = dispatchKey(canvas, { key: 'F8', metaKey: true, shiftKey: true });
        expect(admittedRebound.defaultPrevented).toBe(true);
        expect(mocks.deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-1']);
        expect(mocks.clearClipSelection).toHaveBeenCalledTimes(1);
    });

    it('protects selected clips from both a claiming Elastic editor panel and a non-claiming toolbar button outside [data-selection-delete-scope]', () => {
        const panelDeleteHandled = vi.fn();
        render(
            <>
                <Host />
                <div data-testid="elastic-panel">
                    <button type="button">Elastic toolbar</button>
                    <canvas
                        data-testid="elastic-canvas"
                        tabIndex={0}
                        onKeyDown={(event) => {
                            if (event.key === 'Delete') {
                                event.preventDefault();
                                panelDeleteHandled();
                            }
                        }}
                    />
                </div>
            </>
        );
        const elasticCanvas = screen.getByTestId('elastic-canvas');
        const elasticToolbarButton = screen.getByRole('button', { name: 'Elastic toolbar' });

        elasticCanvas.focus();
        const canvasEvent = dispatchKey(elasticCanvas, { key: 'Delete' });
        expect(canvasEvent.defaultPrevented).toBe(true);
        expect(panelDeleteHandled).toHaveBeenCalledTimes(1);
        expect(mocks.deleteClips).not.toHaveBeenCalled();

        focusByPointer(elasticToolbarButton);
        const toolbarEvent = dispatchKey(elasticToolbarButton, { key: 'Delete' });
        expect(toolbarEvent.defaultPrevented).toBe(false);
        expect(mocks.deleteClips).not.toHaveBeenCalled();
        expect(mocks.clearClipSelection).not.toHaveBeenCalled();
    });
});
