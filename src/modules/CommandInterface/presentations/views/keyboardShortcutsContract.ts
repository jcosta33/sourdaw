import { useEffect } from 'react';

import { currentKeyboardLayoutMap, loadKeyboardLayoutMap } from '#/infra/keyboardLayout/keyboardLayoutMap';
import { getHandlerMap } from '#/modules/Command/stores';
import { projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import {
    isDocumentLike,
    isDomElement,
    isDomNode,
    isHtmlAnchorElement,
    isHtmlButtonElement,
    isHtmlCanvasElement,
    isHtmlElement,
    isHtmlInputElement,
    isHtmlSelectElement,
    isHtmlTextAreaElement,
    isWindowLike,
} from '#/utils/UI/domRealm';
import { isDeviceEditorControlTarget } from '#/utils/UI/isDeviceEditorControlTarget';

import { TRANSIENT_SURFACE_SELECTOR } from '../../useCases/hasOpenModalSurface';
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
    return isDomElement(target) && target.closest('[data-canvas-editor]') !== null ? 'noteEditor' : 'workspace';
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
    if (!isHtmlElement(target) || isHtmlCanvasElement(target)) {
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
    return isNativeTabControl(target);
}

function isNativeTabControl(target: HTMLElement): boolean {
    return (
        isHtmlButtonElement(target) ||
        isHtmlInputElement(target) ||
        isHtmlSelectElement(target) ||
        isHtmlTextAreaElement(target) ||
        (isHtmlAnchorElement(target) && target.hasAttribute('href')) ||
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
    return isHtmlButtonElement(target) && target.ownerDocument.activeElement === target;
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
    return isDomElement(target) ? target.closest('button') : null;
}

function isShortcutTextEntryTarget(target: EventTarget | null): boolean {
    // Portaled dialogs and menus keep shortcuts like Delete from reaching the
    // arrangement behind them. They share the input policy, including the
    // command palette exception.
    // A native select owns its navigation keys here. Native Edit routing
    // retains the narrower shared editable-target contract.
    return (
        isHtmlSelectElement(target) ||
        (isDomElement(target) && isKeyboardEditableTarget(target)) ||
        isWithinModalSurface(target)
    );
}

const NON_BUTTON_INTERACTIVE_CONTROL_SELECTOR = [
    'input',
    'select',
    'textarea',
    'a[href]',
    'summary',
    '[role="button"]',
    '[role="slider"]',
    '[role="spinbutton"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="scrollbar"]',
    '[role="separator"]',
    '[role="combobox"]',
    '[role="listbox"]',
    '[role="option"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="menuitemradio"]',
    '[role="treeitem"]',
    '[role="gridcell"]',
].join(', ');

function isPageRootTarget(target: EventTarget | null, targetWindow: Window): boolean {
    if (target === null || target === targetWindow || target === globalThis || target === targetWindow.document) {
        return true;
    }
    if (isWindowLike(target) || isDocumentLike(target)) {
        return true;
    }
    return (
        isDomElement(target) &&
        (target === target.ownerDocument.body || target === target.ownerDocument.documentElement)
    );
}

function allowsSelectionDeletion(
    target: EventTarget | null,
    pointerFocusedButton: Element | null,
    restoredPointerOwner: Element | null,
    targetWindow: Window
): boolean {
    if (isPageRootTarget(target, targetWindow)) {
        return true;
    }
    if (!isDomElement(target)) {
        return false;
    }
    if (target.closest('[data-block-selection-delete]') !== null) {
        return false;
    }
    if (target.matches('[data-focus-landmark]')) {
        return true;
    }
    if (target.closest('[data-selection-delete-scope]') === null) {
        return false;
    }
    const button = closestButton(target);
    if (button !== null) {
        return button === pointerFocusedButton || button === restoredPointerOwner;
    }
    if (target.closest(NON_BUTTON_INTERACTIVE_CONTROL_SELECTOR) !== null) {
        return false;
    }
    return true;
}

function dispatchShortcut(
    event: KeyboardEvent,
    pointerButton: Element | null,
    restoredPointerOwner: Element | null,
    targetWindow: Window
): void {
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
    if (event.defaultPrevented) {
        return;
    }

    const target = event.target;
    const isTextEntry = isShortcutTextEntryTarget(target);
    // A focused canvas editor (`data-canvas-editor`) keeps only the
    // editor-safe global shortcuts.
    const keyTarget = resolveKeyTarget(isTextEntry, target);

    const shouldPreventDefault = handleKeydown({
        key: resolveShortcutKey(event, currentKeyboardLayoutMap()),
        code: event.code,
        mod: event.metaKey || event.ctrlKey,
        shift: event.shiftKey,
        alt: event.altKey,
        repeat: event.repeat,
        keyTarget,
        blocksSelectionDeletion: !allowsSelectionDeletion(target, pointerButton, restoredPointerOwner, targetWindow),
    });

    if (shouldPreventDefault || (!isTextEntry && claimsButtonActivation(event, pointerButton))) {
        event.preventDefault();
    }
}

function isWithinControlledPopup(id: string, target: EventTarget | null, targetDoc: Document): boolean {
    return isDomNode(target) && targetDoc.getElementById(id)?.contains(target) === true;
}

// A button whose role cannot say it is expanded marks its open popup instead.
function isPopupOpen(trigger: HTMLButtonElement): boolean {
    return trigger.getAttribute('aria-expanded') === 'true' || trigger.hasAttribute('data-popup-open');
}

type PointerPopup = { trigger: HTMLButtonElement; id: string };

type WindowFocusSnapshot = {
    target: Element;
    pointerFocusedButton: Element | null;
    restoredPointerOwner: HTMLButtonElement | null;
};

function isPopupOrTrigger(popup: PointerPopup, target: EventTarget | null, targetDoc: Document): boolean {
    return target === popup.trigger || isWithinControlledPopup(popup.id, target, targetDoc);
}

function getPointerOpenedPopup(
    trigger: HTMLButtonElement | null,
    target: EventTarget | null,
    targetDoc: Document
): PointerPopup | null {
    if (!trigger || !isPopupOpen(trigger) || !isDomNode(target)) {
        return null;
    }
    const id = trigger.getAttribute('aria-controls');
    if (!id || !isWithinControlledPopup(id, target, targetDoc)) {
        return null;
    }
    return { trigger, id };
}

type PointerFocusState = {
    targetWindow: Window;
    pointerPressedButton: HTMLButtonElement | null;
    pointerFocusedButton: Element | null;
    pendingTrigger: HTMLButtonElement | null;
    popup: PointerPopup | null;
    restoredPointerOwner: HTMLButtonElement | null;
    activeTransientSurface: Element | null;
    pointerOwnedDialog: boolean;
    tabbingInPopup: boolean;
    windowBlurred: boolean;
    pendingWindowBlur: WindowFocusSnapshot | null;
    suspendedWindowFocus: WindowFocusSnapshot | null;
    restoredByWindowFocus: Element | null;
};

const MODAL_DIALOG_SELECTOR = '[aria-modal="true"], [role="alertdialog"]';

function isWithinModalDialog(target: EventTarget | null): boolean {
    return isDomElement(target) && target.closest(MODAL_DIALOG_SELECTOR) !== null;
}

function isPointerOwned(state: PointerFocusState, target: EventTarget | null): boolean {
    if (target === state.pointerFocusedButton || target === state.restoredPointerOwner) {
        return true;
    }
    return state.popup !== null && isPopupOrTrigger(state.popup, target, state.targetWindow.document);
}

// A press on an open dialog's backdrop drops focus to the body, so where a press or a key lands cannot tell whether
// the dialog has gone.
function forgetDialogOwnerOnceGone(state: PointerFocusState): void {
    if (state.targetWindow.document.querySelector(MODAL_DIALOG_SELECTOR) === null) {
        state.pointerOwnedDialog = false;
    }
}

function clearStaleTransientSurface(state: PointerFocusState): void {
    const surface = state.activeTransientSurface;
    if (surface !== null && (!surface.isConnected || !surface.contains(state.targetWindow.document.activeElement))) {
        state.activeTransientSurface = null;
    }
}

function pointerdownHandler(state: PointerFocusState, event: PointerEvent): void {
    clearStaleTransientSurface(state);
    forgetDialogOwnerOnceGone(state);
    state.pointerPressedButton = closestButton(event.target);
    state.pendingTrigger = state.pointerPressedButton;
    if (state.pointerPressedButton === state.restoredPointerOwner) {
        state.restoredPointerOwner = null;
    }
    // A button that already holds focus gets no focusin, so the press itself marks it as the pointer's.
    if (isFocusedButton(state.pointerPressedButton)) {
        state.pointerFocusedButton = state.pointerPressedButton;
        state.pointerPressedButton = null;
    }
}

function captureWindowFocusSnapshot(state: PointerFocusState, target: Element): WindowFocusSnapshot | null {
    if (state.pointerFocusedButton === null && state.restoredPointerOwner === null) {
        return null;
    }
    return {
        target,
        pointerFocusedButton: state.pointerFocusedButton,
        restoredPointerOwner: state.restoredPointerOwner,
    };
}

function restoreWindowFocusSnapshot(state: PointerFocusState, snapshot: WindowFocusSnapshot): void {
    state.pointerFocusedButton = snapshot.pointerFocusedButton;
    state.restoredPointerOwner = snapshot.restoredPointerOwner;
}

function windowBlurHandler(state: PointerFocusState): void {
    state.windowBlurred = true;
    state.pointerPressedButton = null;
    state.restoredByWindowFocus = null;
    state.tabbingInPopup = false;
    if (state.pendingWindowBlur !== null) {
        state.suspendedWindowFocus = state.pendingWindowBlur;
        state.pendingWindowBlur = null;
        return;
    }
    const activeElement = state.targetWindow.document.activeElement;
    if (state.suspendedWindowFocus === null && isDomElement(activeElement)) {
        state.suspendedWindowFocus = captureWindowFocusSnapshot(state, activeElement);
    }
}

function windowFocusHandler(state: PointerFocusState): void {
    void loadKeyboardLayoutMap();
    state.windowBlurred = false;
    state.pendingWindowBlur = null;
    const snapshot = state.suspendedWindowFocus;
    state.suspendedWindowFocus = null;
    if (snapshot === null || state.targetWindow.document.activeElement !== snapshot.target) {
        state.restoredByWindowFocus = null;
        return;
    }
    restoreWindowFocusSnapshot(state, snapshot);
    state.restoredByWindowFocus = snapshot.target;
}

function consumeWindowRefocus(state: PointerFocusState, event: FocusEvent): boolean {
    const target = event.target;
    if (event.relatedTarget !== null || !isDomElement(target)) {
        return false;
    }
    if (target === state.restoredByWindowFocus) {
        state.restoredByWindowFocus = null;
        if (target === state.pointerPressedButton) {
            state.pointerPressedButton = null;
        }
        return true;
    }
    if (state.suspendedWindowFocus !== null && target === state.suspendedWindowFocus.target) {
        const snapshot = state.suspendedWindowFocus;
        state.suspendedWindowFocus = null;
        state.pendingWindowBlur = null;
        restoreWindowFocusSnapshot(state, snapshot);
        if (target === state.pointerPressedButton) {
            state.pointerPressedButton = null;
        }
        return true;
    }
    return false;
}

function suspendBlurredTarget(state: PointerFocusState, target: Element): void {
    if (state.windowBlurred && target.ownerDocument.activeElement === target) {
        state.suspendedWindowFocus = captureWindowFocusSnapshot(state, target);
    }
}

function preservePendingPress(state: PointerFocusState, pressedButton: HTMLButtonElement): void {
    state.pointerPressedButton = pressedButton;
    if (state.pendingTrigger !== pressedButton) {
        state.pendingTrigger = null;
    }
}

function shouldPreservePressAfterTransientSurface(
    previousSurface: Element | null,
    event: FocusEvent,
    pressedButton: HTMLButtonElement | null
): pressedButton is HTMLButtonElement {
    if (
        previousSurface === null ||
        pressedButton === null ||
        !pressedButton.isConnected ||
        pressedButton === event.target ||
        previousSurface.contains(pressedButton)
    ) {
        return false;
    }
    if (event.relatedTarget === null) {
        return !previousSurface.isConnected;
    }
    return isDomNode(event.relatedTarget) && previousSurface.contains(event.relatedTarget);
}

function consumePendingTrigger(state: PointerFocusState, target: EventTarget | null): boolean {
    if (!state.pendingTrigger || target !== state.pendingTrigger) {
        return false;
    }
    if (state.popup && !isPopupOrTrigger(state.popup, target, state.targetWindow.document)) {
        state.popup = null;
    }
    return true;
}

function settlePopupFocus(
    state: PointerFocusState,
    event: FocusEvent,
    pressedButton: HTMLButtonElement | null,
    previousSurface: Element | null
): boolean {
    if (!state.popup) {
        return false;
    }
    const target = event.target;
    if (target === state.popup.trigger && !isPopupOpen(state.popup.trigger)) {
        const trigger = state.popup.trigger;
        state.restoredPointerOwner = trigger;
        state.popup = null;
        // A press on another button may be what closed this popup, so that press still awaits its own focus.
        state.pointerPressedButton = pressedButton;
        suspendBlurredTarget(state, trigger);
        return true;
    }
    // A popup entry can hand focus to the trigger before the trigger stops reading as open.
    if (!isPopupOrTrigger(state.popup, target, state.targetWindow.document)) {
        return false;
    }
    if (shouldPreservePressAfterTransientSurface(previousSurface, event, pressedButton)) {
        preservePendingPress(state, pressedButton);
        return true;
    }
    state.pendingTrigger = null;
    return true;
}

function focusinHandler(state: PointerFocusState, event: FocusEvent): void {
    const previousSurface = state.activeTransientSurface;
    const target = event.target;
    state.activeTransientSurface = isDomElement(target) ? target.closest(TRANSIENT_SURFACE_SELECTOR) : null;
    if (consumeWindowRefocus(state, event)) {
        return;
    }
    state.pendingWindowBlur = null;
    state.suspendedWindowFocus = null;
    state.restoredByWindowFocus = null;

    const pressedButton = state.pointerPressedButton;
    state.pointerFocusedButton = isDomElement(target) && target === pressedButton ? target : null;
    state.pointerPressedButton = null;

    if (consumePendingTrigger(state, target)) {
        return;
    }

    const openedPopup = getPointerOpenedPopup(state.pendingTrigger, target, state.targetWindow.document);
    if (openedPopup) {
        state.popup = openedPopup;
        state.pendingTrigger = null;
        state.restoredPointerOwner = null;
        return;
    }
    if (settlePopupFocus(state, event, pressedButton, previousSurface)) {
        return;
    }
    if (shouldPreservePressAfterTransientSurface(previousSurface, event, pressedButton)) {
        preservePendingPress(state, pressedButton);
        state.popup = null;
        state.restoredPointerOwner = null;
        return;
    }
    state.pendingTrigger = null;
    state.popup = null;
    state.restoredPointerOwner = null;
}

// A Tab pressed inside the popup keeps it only while focus stays inside, so landing on its trigger leaves it too.
function endPopupLeftByTab(state: PointerFocusState, target: EventTarget | null): void {
    if (
        state.tabbingInPopup &&
        state.popup &&
        !isWithinControlledPopup(state.popup.id, target, state.targetWindow.document)
    ) {
        state.popup = null;
    }
}

// A dialog can return focus to another button than the one that opened it, as when that one was deleted.
function claimFocusAfterDialog(state: PointerFocusState, target: EventTarget | null): void {
    if (state.pointerOwnedDialog && isHtmlButtonElement(target) && !isWithinModalDialog(target)) {
        state.restoredPointerOwner = target;
    }
}

function focusoutHandler(state: PointerFocusState, event: FocusEvent): void {
    const target = event.target;
    const entersDialog = !isWithinModalDialog(target) && isWithinModalDialog(event.relatedTarget);
    if (entersDialog && isPointerOwned(state, target)) {
        state.pointerOwnedDialog = true;
    }
    // Window blur keeps document.activeElement on the target while focusout has
    // relatedTarget === null; wait for window blur to confirm it was not a script blur.
    if (isDomElement(target) && event.relatedTarget === null && target.ownerDocument.activeElement === target) {
        const snapshot = captureWindowFocusSnapshot(state, target);
        if (state.windowBlurred) {
            if (snapshot !== null) {
                state.suspendedWindowFocus = snapshot;
            }
        } else {
            state.pendingWindowBlur = snapshot;
        }
    } else {
        state.pendingWindowBlur = null;
        state.suspendedWindowFocus = null;
        state.restoredByWindowFocus = null;
    }
    if (target === state.pointerFocusedButton) {
        state.pointerFocusedButton = null;
    }
    if (target === state.restoredPointerOwner) {
        state.restoredPointerOwner = null;
    }
}

function handler(state: PointerFocusState, event: KeyboardEvent): void {
    state.pointerPressedButton = null;
    state.pendingWindowBlur = null;
    state.restoredByWindowFocus = null;
    if (event.key === 'Tab') {
        state.pointerFocusedButton = null;
        state.restoredPointerOwner = null;
        if (!state.tabbingInPopup) {
            state.popup = null;
        }
    }
    dispatchShortcut(event, state.pointerFocusedButton, state.restoredPointerOwner, state.targetWindow);
}

function captureRestoredActivation(state: PointerFocusState, event: KeyboardEvent): void {
    state.pendingTrigger = null;
    if (
        !state.restoredPointerOwner ||
        event.target !== state.restoredPointerOwner ||
        !isFocusedButton(event.target) ||
        !isUnmodifiedActivationKey(event) ||
        event.defaultPrevented ||
        resolveKeyTarget(isShortcutTextEntryTarget(event.target), event.target) !== 'workspace'
    ) {
        return;
    }
    dispatchShortcut(event, state.restoredPointerOwner, state.restoredPointerOwner, state.targetWindow);
}

function isMenuKey(event: KeyboardEvent): boolean {
    return event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
}

// The menu key opens a button's popup just as a press does.
function claimMenuKeyTrigger(state: PointerFocusState, event: KeyboardEvent): void {
    const target = event.target;
    if (!isMenuKey(event) || !isFocusedButton(target)) {
        return;
    }
    if (target === state.pointerFocusedButton || target === state.restoredPointerOwner) {
        state.pendingTrigger = target;
    }
}

function keydownCaptureHandler(state: PointerFocusState, event: KeyboardEvent): void {
    state.pointerPressedButton = null;
    clearStaleTransientSurface(state);
    forgetDialogOwnerOnceGone(state);
    state.tabbingInPopup =
        event.key === 'Tab' &&
        state.popup !== null &&
        isWithinControlledPopup(state.popup.id, event.target, state.targetWindow.document);
    captureRestoredActivation(state, event);
    claimMenuKeyTrigger(state, event);
}

/**
 * Attach the global keyboard shortcut listeners to a window (main or detached child window).
 */
export function attachGlobalKeyboardShortcuts(targetWindow: Window): () => void {
    const state: PointerFocusState = {
        targetWindow,
        pointerPressedButton: null,
        pointerFocusedButton: null,
        pendingTrigger: null,
        popup: null,
        restoredPointerOwner: null,
        activeTransientSurface: null,
        pointerOwnedDialog: false,
        tabbingInPopup: false,
        windowBlurred: false,
        pendingWindowBlur: null,
        suspendedWindowFocus: null,
        restoredByWindowFocus: null,
    };
    const onPointerdown = (event: PointerEvent) => pointerdownHandler(state, event);
    const onFocusin = (event: FocusEvent) => {
        endPopupLeftByTab(state, event.target);
        focusinHandler(state, event);
        claimFocusAfterDialog(state, event.target);
    };
    const onFocusout = (event: FocusEvent) => focusoutHandler(state, event);
    const onWindowBlur = () => windowBlurHandler(state);
    const onWindowFocus = () => windowFocusHandler(state);
    const onKeydown = (event: KeyboardEvent) => handler(state, event);
    const onKeydownCapture = (event: KeyboardEvent) => keydownCaptureHandler(state, event);

    const keyupHandler = (event: KeyboardEvent) => {
        state.tabbingInPopup = false;
        handleKeyup(event.key);
    };

    void loadKeyboardLayoutMap();
    targetWindow.addEventListener('pointerdown', onPointerdown, true);
    targetWindow.addEventListener('focusin', onFocusin, true);
    targetWindow.addEventListener('focusout', onFocusout, true);
    targetWindow.addEventListener('blur', onWindowBlur);
    targetWindow.addEventListener('focus', onWindowFocus);
    targetWindow.addEventListener('keydown', onKeydownCapture, true);
    targetWindow.addEventListener('keydown', onKeydown);
    targetWindow.addEventListener('keyup', keyupHandler);

    return () => {
        targetWindow.removeEventListener('pointerdown', onPointerdown, true);
        targetWindow.removeEventListener('focusin', onFocusin, true);
        targetWindow.removeEventListener('focusout', onFocusout, true);
        targetWindow.removeEventListener('blur', onWindowBlur);
        targetWindow.removeEventListener('focus', onWindowFocus);
        targetWindow.removeEventListener('keydown', onKeydownCapture, true);
        targetWindow.removeEventListener('keydown', onKeydown);
        targetWindow.removeEventListener('keyup', keyupHandler);
    };
}

/**
 * View-layer keyboard shortcut contract exposed to other modules.
 */
export const useGlobalKeyboardShortcuts = (): void => {
    useEffect(() => attachGlobalKeyboardShortcuts(window), []);
};
