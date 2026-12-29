import { useEffect } from 'react';

import { currentKeyboardLayoutMap, loadKeyboardLayoutMap } from '#/infra/keyboardLayout/keyboardLayoutMap';
import { getHandlerMap } from '#/modules/Command/stores';
import { projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import { isDeviceEditorControlTarget } from '#/utils/UI/isDeviceEditorControlTarget';

import { isKeyboardEditableTarget } from '../../useCases/isKeyboardEditableTarget';
import { isWithinModalSurface } from '../../useCases/isWithinModalSurface';
import {
    handleKeydown,
    type KeyTarget,
} from '../../useCases/keyboardShortcutActions/handleKeyboardShortcut/handleKeydown';
import { handleKeyup } from '../../useCases/keyboardShortcutActions/handleKeyboardShortcut/handleKeyup';
import { resolveShortcutKey } from '../../useCases/resolveShortcutKey';

function resolveKeyTarget(isTextEntry: boolean, target: EventTarget | null): KeyTarget {
    if (isDeviceEditorControlTarget(target)) {
        return 'deviceEditor';
    }
    if (isTextEntry) {
        return 'textEntry';
    }
    return target instanceof Element && target.closest('[data-canvas-editor]') !== null ? 'noteEditor' : 'workspace';
}

function shouldDispatchShortcutAppActions(): boolean {
    if (projectLoadFailureStore.value !== null) {
        return false;
    }
    // First paint and iframe remount mount AppShell while bootstrap is still
    // importing WASM and the command-handler map is empty. Space would then
    // call executeAppAction and throw AppActionNotDispatchedError.
    if (projectStore.value?.loading !== false) {
        return false;
    }
    return Object.keys(getHandlerMap()).length > 0;
}

function preservesNativeTabTraversal(event: KeyboardEvent): boolean {
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) {
        return false;
    }
    const target = event.target;
    // A canvas never keeps native traversal here: the arrangement timeline
    // canvas is focusable (tabIndex 0) and takes focus on click, and Tab over
    // it toggles workspace mode. The focused piano-roll canvas still reaches
    // native traversal, because handleKeydown does not admit workspace-mode Tab
    // for a note editor and returns false, so nothing prevents the default.
    if (!(target instanceof HTMLElement) || target instanceof HTMLCanvasElement) {
        return false;
    }
    // Chromium can place native sequential focus on an overflow scrollport
    // with tabIndex -1. It is still the focused DOM surface, so preserve its
    // unmodified Tab traversal instead of treating it as workspace mode.
    if (
        target === target.ownerDocument.activeElement &&
        target !== target.ownerDocument.body &&
        target !== target.ownerDocument.documentElement
    ) {
        return true;
    }
    return (
        target instanceof HTMLButtonElement ||
        target instanceof HTMLInputElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLAnchorElement && target.hasAttribute('href')) ||
        target.isContentEditable ||
        target.getAttribute('contenteditable') === 'true' ||
        target.tabIndex >= 0
    );
}

function isUnmodifiedActivationKey(event: KeyboardEvent): boolean {
    return (
        (event.key === 'Enter' || event.key === ' ') &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
    );
}

// Only a focused button activates natively; a key event dispatched at any
// other button is not an activation and still reaches the shortcuts.
function isFocusedButton(target: EventTarget | null): target is HTMLButtonElement {
    return target instanceof HTMLButtonElement && target.ownerDocument.activeElement === target;
}

function preservesNativeButtonActivation(event: KeyboardEvent, pointerFocusedButton: Element | null): boolean {
    return isUnmodifiedActivationKey(event) && isFocusedButton(event.target) && event.target !== pointerFocusedButton;
}

// Stop returns false so Escape and Enter keep their default elsewhere, which
// would let Enter also click a mouse-focused button after stopping transport.
function claimsButtonActivation(event: KeyboardEvent, pointerFocusedButton: Element | null): boolean {
    return isUnmodifiedActivationKey(event) && isFocusedButton(event.target) && event.target === pointerFocusedButton;
}

function closestButton(target: EventTarget | null): HTMLButtonElement | null {
    return target instanceof Element ? target.closest('button') : null;
}

function isShortcutTextEntryTarget(target: EventTarget | null): boolean {
    // Portaled dialogs and menus keep shortcuts like Delete from reaching the
    // arrangement behind them (#3618). They share the input policy, including
    // the command palette exception.
    // A native select owns its navigation keys here. Native Edit routing
    // retains the narrower shared editable-target contract.
    return (
        target instanceof HTMLSelectElement ||
        (target instanceof Element && isKeyboardEditableTarget(target)) ||
        isWithinModalSurface(target)
    );
}

/**
 * View-layer keyboard shortcut contract exposed to other modules.
 */
export const useGlobalKeyboardShortcuts = (): void => {
    useEffect(() => {
        // Track pointer focus separately from a trigger that opens a portaled surface.
        // Focus restoration alone does not identify how the surface was opened.
        let pointerPressedButton: HTMLButtonElement | null = null;
        let pointerFocusedButton: Element | null = null;
        let pendingTrigger: HTMLButtonElement | null = null;
        let popup: { trigger: HTMLButtonElement; id: string } | null = null;
        let restoredPointerOwner: HTMLButtonElement | null = null;
        const pointerdownHandler = (event: PointerEvent) => {
            pointerPressedButton = closestButton(event.target);
            pendingTrigger = pointerPressedButton;
            if (pointerPressedButton === restoredPointerOwner) {
                restoredPointerOwner = null;
            }
        };
        const focusinHandler = (event: FocusEvent) => {
            const target = event.target;
            pointerFocusedButton = target instanceof Element && target === pointerPressedButton ? target : null;
            pointerPressedButton = null;

            if (pendingTrigger && target === pendingTrigger) {
                return;
            }

            const controlledId = pendingTrigger?.getAttribute('aria-controls');
            const controlledPopup = controlledId ? document.getElementById(controlledId) : null;
            if (
                pendingTrigger?.getAttribute('aria-expanded') === 'true' &&
                controlledId &&
                target instanceof Node &&
                controlledPopup?.contains(target)
            ) {
                popup = { trigger: pendingTrigger, id: controlledId };
                pendingTrigger = null;
                restoredPointerOwner = null;
                return;
            }
            if (popup && target === popup.trigger && popup.trigger.getAttribute('aria-expanded') !== 'true') {
                restoredPointerOwner = popup.trigger;
                popup = null;
                pendingTrigger = null;
                return;
            }
            if (popup && target instanceof Node && document.getElementById(popup.id)?.contains(target)) {
                pendingTrigger = null;
                return;
            }
            pendingTrigger = null;
            popup = null;
            restoredPointerOwner = null;
        };
        const focusoutHandler = (event: FocusEvent) => {
            if (event.target === pointerFocusedButton) {
                pointerFocusedButton = null;
            }
            if (event.target === restoredPointerOwner) {
                restoredPointerOwner = null;
            }
        };
        const dispatchShortcut = (event: KeyboardEvent, pointerButton: Element | null) => {
            if (preservesNativeTabTraversal(event) || preservesNativeButtonActivation(event, pointerButton)) {
                return;
            }
            // A load that replaced the CRDT authority and then failed leaves the
            // stores holding an empty project while `projectStore` still carries
            // the *previous* project's `name`/`createdAt` — the metadata write
            // lives in the batch that never ran. Every global shortcut is still
            // reachable from the failure dialog, because its button is not an
            // input and not a canvas editor, and the worst of them is a save:
            // `saveProject` keys the recent entry off `project.createdAt`, so it
            // would serialise the emptied stores straight over the user's real
            // project. Nothing routes to the app until the session is replaced.
            //
            // Deliberately no `preventDefault` — the browser's own handling is
            // harmless here, and swallowing the event would also take the reload
            // that the failure surface tells the user to perform.
            if (!shouldDispatchShortcutAppActions()) {
                return;
            }

            // A focused editor claims the keys it handles by calling
            // `preventDefault` in its own handler (the piano roll canvas does,
            // for Delete / Backspace and its note edits). React's root listener
            // runs before this bubbling `window` listener, so the flag is
            // visible here; a claimed key is the editor's alone and must not
            // also reach a global shortcut such as arrangement clip-delete.
            // Keys the editor does not claim (undo, redo, Space, save, ...)
            // keep routing globally, as in every other DAW's note editor.
            //
            // Not covered by a claim, by design:
            //   • Elastic editor — its Delete is a `window` listener and its
            //     canvas is not focusable, so no React handler can claim it.
            //     Its double-fire with the global clip-delete needs a
            //     different mechanism — see
            //     FINDING-inventory-decisions-backlog.md (#21 residual).
            //   • Mixer — has no keyboard Delete of its own, so claiming
            //     would disable delete with no replacement (same finding).
            if (event.defaultPrevented) {
                return;
            }

            const target = event.target;
            const isTextEntry = isShortcutTextEntryTarget(target);
            // A focused canvas editor (`data-canvas-editor`) keeps only the
            // editor-safe global shortcuts; see NOTE_EDITOR_SHORTCUT_IDS.
            const keyTarget = resolveKeyTarget(isTextEntry, target);

            const shouldPreventDefault = handleKeydown({
                key: resolveShortcutKey(event, currentKeyboardLayoutMap()),
                mod: event.metaKey || event.ctrlKey,
                shift: event.shiftKey,
                alt: event.altKey,
                repeat: event.repeat,
                keyTarget,
            });

            if (shouldPreventDefault || (!isTextEntry && claimsButtonActivation(event, pointerButton))) {
                event.preventDefault();
            }
        };

        const handler = (event: KeyboardEvent) => {
            pointerPressedButton = null;
            if (event.key === 'Tab') {
                pointerFocusedButton = null;
                popup = null;
                restoredPointerOwner = null;
            }
            dispatchShortcut(event, pointerFocusedButton);
        };

        const captureRestoredActivation = (event: KeyboardEvent) => {
            pendingTrigger = null;
            if (
                !restoredPointerOwner ||
                event.target !== restoredPointerOwner ||
                !isFocusedButton(event.target) ||
                !isUnmodifiedActivationKey(event) ||
                event.defaultPrevented ||
                resolveKeyTarget(isShortcutTextEntryTarget(event.target), event.target) !== 'workspace'
            ) {
                return;
            }
            dispatchShortcut(event, restoredPointerOwner);
        };

        const keyupHandler = (event: KeyboardEvent) => {
            handleKeyup(event.key);
        };

        void loadKeyboardLayoutMap();
        window.addEventListener('pointerdown', pointerdownHandler, true);
        window.addEventListener('focusin', focusinHandler, true);
        window.addEventListener('focusout', focusoutHandler, true);
        window.addEventListener('keydown', captureRestoredActivation, true);
        window.addEventListener('keydown', handler);
        window.addEventListener('keyup', keyupHandler);

        return () => {
            window.removeEventListener('pointerdown', pointerdownHandler, true);
            window.removeEventListener('focusin', focusinHandler, true);
            window.removeEventListener('focusout', focusoutHandler, true);
            window.removeEventListener('keydown', captureRestoredActivation, true);
            window.removeEventListener('keydown', handler);
            window.removeEventListener('keyup', keyupHandler);
        };
    }, []);
};
