import {
    type FocusEvent,
    type KeyboardEvent,
    type MouseEvent,
    type RefObject,
    useEffect,
    useRef,
    useState,
} from 'react';

import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { FADER_MAX_GAIN, formatGainDb } from '#/utils/audioLevelLaw';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { promptUser } from '#/utils/Notification/promptUser';
import { isHtmlElement } from '#/utils/UI/domRealm';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';
import { withMinusSign } from '#/utils/withMinusSign';

import { type Track } from '../../../../models/TrackViewTypes';
import { type ChannelStripActions } from '../../../hooks/useChannelStripActions';
import { GAIN_ENTRY_PROMPT, isUnchangedEntry, parseMasterGainEntry } from '../parseMasterGainEntry';

import { focusFirstMenuItem, isContextMenuKey } from './menuKeyboard';

type ValueMenuKind = 'gain' | 'pan';

export type ChannelValueMenuAnchor = { x: number; y: number };

export type ChannelValueMenuController = {
    menu: ChannelValueMenuAnchor | null;
    menuRef: RefObject<HTMLDivElement | null>;
    controlRef: RefObject<HTMLDivElement | null>;
    closeMenu: () => void;
    invalidate: () => void;
    onControlContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
    onControlKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    onMenuBlurCapture: (event: FocusEvent<HTMLDivElement>) => void;
    reset: () => void;
    enterValue: () => Promise<void>;
    copyValue: () => Promise<void>;
    pasteValue: () => Promise<void>;
};

type ValueTrack = Pick<Track, 'gain' | 'pan'>;
type ValueTrackRow = ValueTrack & { id: string };

type ValueMenuPrompt = { title: string; message: string; confirmLabel: string };

type ValueMenuSpec = {
    prefix: ValueMenuKind;
    resetValue: number;
    getValue: (track: ValueTrack) => number;
    initialValue: (value: number) => string;
    parseEntry: (input: string) => number | null;
    isInRange: (value: number) => boolean;
    prompt: ValueMenuPrompt;
    entryErrorMessage: string;
    copyErrorMessage: string;
    readErrorMessage: string;
    clipboardErrorMessage: string;
};

function parsePanEntry(input: string): number | null {
    const value = input.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
        return null;
    }
    const pan = Number(value);
    return Number.isFinite(pan) && pan >= -50 && pan <= 50 ? pan : null;
}

const VALUE_MENU_SPECS: Record<ValueMenuKind, ValueMenuSpec> = {
    gain: {
        prefix: 'gain',
        resetValue: 1,
        getValue: (track) => track.gain,
        initialValue: (value) => withMinusSign(`${formatGainDb(value)} dB`),
        parseEntry: parseMasterGainEntry,
        isInRange: (value) => value >= 0 && value <= FADER_MAX_GAIN,
        prompt: {
            title: 'Enter track gain',
            message: GAIN_ENTRY_PROMPT,
            confirmLabel: 'Set gain',
        },
        entryErrorMessage: 'Enter a valid track gain in dB, or −∞ for silence.',
        copyErrorMessage: 'Could not copy track gain to the clipboard.',
        readErrorMessage: 'Could not read track gain from the clipboard.',
        clipboardErrorMessage: 'Clipboard does not contain a valid track gain value.',
    },
    pan: {
        prefix: 'pan',
        resetValue: 0,
        getValue: (track) => track.pan,
        initialValue: (value) => String(value),
        parseEntry: parsePanEntry,
        isInRange: (value) => value >= -50 && value <= 50,
        prompt: {
            title: 'Enter track pan',
            message: 'From -50 (hard left) to 50 (hard right), with 0 at center.',
            confirmLabel: 'Set pan',
        },
        entryErrorMessage: 'Enter a finite track pan value from -50 to 50.',
        copyErrorMessage: 'Could not copy track pan to the clipboard.',
        readErrorMessage: 'Could not read track pan from the clipboard.',
        clipboardErrorMessage: 'Clipboard does not contain a valid track pan value.',
    },
};

type ValueMenuReceipt = {
    trackId: string;
    expectedValue: number;
    shouldExecute: () => boolean;
    ownsFocus: () => boolean;
    onCommitted: () => void;
};

type ValueMenuContext = {
    kind: ValueMenuKind;
    spec: ValueMenuSpec;
    track: Track;
    actions: ChannelStripActions;
    mountedRef: RefObject<boolean>;
    focusFrameRef: RefObject<number | null>;
    intentRef: RefObject<number>;
    controlRef: RefObject<HTMLDivElement | null>;
    setMenu: (menu: ChannelValueMenuAnchor | null) => void;
};

type ValueMenuClosers = { closeContextMenu: () => void; closePeerMenu: () => void };

type UseChannelValueMenuOptions = {
    kind: ValueMenuKind;
    track: Track;
    actions: ChannelStripActions;
    mountedRef: RefObject<boolean>;
    focusFrameRef: RefObject<number | null>;
    intentRef: RefObject<number>;
    menu: ChannelValueMenuAnchor | null;
    setMenu: (menu: ChannelValueMenuAnchor | null) => void;
    closePeerMenu: () => void;
    closeContextMenu: () => void;
};

function findTrack(trackId: string): ValueTrackRow | undefined {
    return trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
}

function getSlider(controlRef: RefObject<HTMLDivElement | null>): HTMLElement | null {
    return controlRef.current?.querySelector<HTMLElement>('[role="slider"]') ?? null;
}

type ClipboardAccess = {
    writeText?: (data: string) => Promise<void>;
    readText?: () => Promise<string>;
};

function getClipboard(): ClipboardAccess | undefined {
    return navigator.clipboard;
}

function cancelFocusFrame(focusFrameRef: RefObject<number | null>): void {
    if (focusFrameRef.current !== null) {
        window.cancelAnimationFrame(focusFrameRef.current);
    }
}

function captureValueMenuReceipt(context: ValueMenuContext): ValueMenuReceipt | null {
    const authority = captureProjectTransitionAuthority();
    const target = findTrack(context.track.id);
    const intent = ++context.intentRef.current;
    context.setMenu(null);
    if (!target) {
        return null;
    }
    const expectedValue = context.spec.getValue(target);
    let focusOwner = target;
    return {
        trackId: target.id,
        expectedValue,
        shouldExecute: () =>
            context.mountedRef.current &&
            context.intentRef.current === intent &&
            authority.isCurrent() &&
            findTrack(target.id) === target &&
            context.spec.getValue(target) === expectedValue,
        ownsFocus: () =>
            context.mountedRef.current &&
            context.intentRef.current === intent &&
            authority.isCurrent() &&
            findTrack(target.id) === focusOwner,
        onCommitted: () => {
            focusOwner = findTrack(target.id) ?? focusOwner;
        },
    };
}

function restoreValueMenuFocus(context: ValueMenuContext, receipt: ValueMenuReceipt): void {
    if (context.focusFrameRef.current !== null) {
        window.cancelAnimationFrame(context.focusFrameRef.current);
    }
    context.focusFrameRef.current = window.requestAnimationFrame(() => {
        context.focusFrameRef.current = null;
        const ownerDoc = context.controlRef.current?.ownerDocument ?? context.menuRef.current?.ownerDocument ?? document;
        if (receipt.ownsFocus() && ownerDoc.activeElement === ownerDoc.body) {
            getSlider(context.controlRef)?.focus();
        }
    });
}

function dispatchValueMenuCommit(context: ValueMenuContext, receipt: ValueMenuReceipt, value: number): void {
    if (context.kind === 'gain') {
        context.actions.setGainFromMenu({
            trackId: receipt.trackId,
            expectedGain: receipt.expectedValue,
            gain: value,
            shouldExecute: receipt.shouldExecute,
            onCommitted: receipt.onCommitted,
        });
        return;
    }
    context.actions.setPanFromMenu({
        trackId: receipt.trackId,
        expectedPan: receipt.expectedValue,
        pan: value,
        shouldExecute: receipt.shouldExecute,
        onCommitted: receipt.onCommitted,
    });
}

function commitValueMenu(context: ValueMenuContext, receipt: ValueMenuReceipt, value: number): void {
    if (receipt.shouldExecute() && value !== receipt.expectedValue) {
        dispatchValueMenuCommit(context, receipt, value);
    }
    restoreValueMenuFocus(context, receipt);
}

function resetValueMenu(context: ValueMenuContext): void {
    const receipt = captureValueMenuReceipt(context);
    if (receipt) {
        commitValueMenu(context, receipt, context.spec.resetValue);
    }
}

async function enterValueMenu(context: ValueMenuContext): Promise<void> {
    // The prompt hands focus back to whatever holds it as it opens, and the menu's entry goes with the menu.
    getSlider(context.controlRef)?.focus();
    const receipt = captureValueMenuReceipt(context);
    if (!receipt) {
        return;
    }
    const initialValue = context.spec.initialValue(receipt.expectedValue);
    const input = await promptUser({
        title: context.spec.prompt.title,
        message: context.spec.prompt.message,
        initialValue,
        confirmLabel: context.spec.prompt.confirmLabel,
    });
    if (!receipt.shouldExecute()) {
        return;
    }
    restoreValueMenuFocus(context, receipt);
    if (input === null || isUnchangedEntry(input, initialValue)) {
        return;
    }
    const value = context.spec.parseEntry(input);
    if (value === null) {
        notifyUser(context.spec.entryErrorMessage, 'error');
        return;
    }
    commitValueMenu(context, receipt, value);
}

async function copyValueMenu(context: ValueMenuContext): Promise<void> {
    const receipt = captureValueMenuReceipt(context);
    if (!receipt) {
        return;
    }
    try {
        const clipboard = getClipboard();
        if (!clipboard?.writeText) {
            throw new Error('Clipboard unavailable');
        }
        await clipboard.writeText(`${context.spec.prefix}:${String(receipt.expectedValue)}`);
        if (receipt.shouldExecute()) {
            restoreValueMenuFocus(context, receipt);
        }
    } catch {
        if (receipt.shouldExecute()) {
            notifyUser(context.spec.copyErrorMessage, 'error');
            restoreValueMenuFocus(context, receipt);
        }
    }
}

function parseClipboardValue(spec: ValueMenuSpec, text: string): number | null {
    const prefix = `${spec.prefix}:`;
    const encoded = text.startsWith(prefix) ? text.slice(prefix.length) : '';
    const value = Number(encoded);
    if (!encoded || String(value) !== encoded || !Number.isFinite(value) || !spec.isInRange(value)) {
        return null;
    }
    return value;
}

async function pasteValueMenu(context: ValueMenuContext): Promise<void> {
    const receipt = captureValueMenuReceipt(context);
    if (!receipt) {
        return;
    }
    let text: string;
    try {
        const clipboard = getClipboard();
        if (!clipboard?.readText) {
            throw new Error('Clipboard unavailable');
        }
        text = await clipboard.readText();
    } catch {
        if (receipt.shouldExecute()) {
            notifyUser(context.spec.readErrorMessage, 'error');
            restoreValueMenuFocus(context, receipt);
        }
        return;
    }
    if (!receipt.shouldExecute()) {
        return;
    }
    const value = parseClipboardValue(context.spec, text);
    if (value === null) {
        notifyUser(context.spec.clipboardErrorMessage, 'error');
        restoreValueMenuFocus(context, receipt);
        return;
    }
    commitValueMenu(context, receipt, value);
}

function openValueMenu(context: ValueMenuContext, closers: ValueMenuClosers, position: ChannelValueMenuAnchor): void {
    context.intentRef.current += 1;
    closers.closeContextMenu();
    closers.closePeerMenu();
    getSlider(context.controlRef)?.focus();
    context.setMenu(position);
}

function openValueMenuFromPointer(
    context: ValueMenuContext,
    closers: ValueMenuClosers,
    event: MouseEvent<HTMLDivElement>
): void {
    event.preventDefault();
    event.stopPropagation();
    openValueMenu(context, closers, { x: event.clientX, y: event.clientY });
}

function openValueMenuFromKeyboard(
    context: ValueMenuContext,
    closers: ValueMenuClosers,
    event: KeyboardEvent<HTMLDivElement>
): void {
    if (!context.controlRef.current?.contains(event.target as Node) || !isContextMenuKey(event)) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    const bounds = getSlider(context.controlRef)?.getBoundingClientRect();
    openValueMenu(context, closers, {
        x: bounds?.left ?? 0,
        y: bounds?.bottom ?? 0,
    });
}

function preserveOutsideFocus(context: ValueMenuContext, event: FocusEvent<HTMLDivElement>): void {
    const destination = event.relatedTarget;
    if (!isHtmlElement(destination) || event.currentTarget.contains(destination)) {
        return;
    }
    const ownerDoc = event.currentTarget.ownerDocument;
    const intent = context.intentRef.current;
    window.requestAnimationFrame(() => {
        if (
            context.mountedRef.current &&
            context.intentRef.current === intent &&
            destination.isConnected &&
            (ownerDoc.activeElement === getSlider(context.controlRef) || ownerDoc.activeElement === ownerDoc.body)
        ) {
            destination.focus();
        }
    });
}

function useChannelValueMenu(options: UseChannelValueMenuOptions): ChannelValueMenuController {
    const {
        kind,
        track,
        actions,
        mountedRef,
        focusFrameRef,
        intentRef,
        menu,
        setMenu,
        closePeerMenu,
        closeContextMenu,
    } = options;
    const spec = VALUE_MENU_SPECS[kind];
    const menuRef = useRef<HTMLDivElement>(null);
    const controlRef = useRef<HTMLDivElement>(null);
    const context: ValueMenuContext = {
        kind,
        spec,
        track,
        actions,
        mountedRef,
        focusFrameRef,
        intentRef,
        controlRef,
        setMenu,
    };
    const closers: ValueMenuClosers = { closeContextMenu, closePeerMenu };
    const closeMenu = (): void => setMenu(null);
    useContextMenuDismiss(menuRef, closeMenu);
    useEffect(() => {
        if (menu) {
            focusFirstMenuItem(menuRef.current);
        }
    }, [menu]);
    return {
        menu,
        menuRef,
        controlRef,
        closeMenu,
        invalidate: () => {
            intentRef.current += 1;
        },
        onControlContextMenu: (event) => openValueMenuFromPointer(context, closers, event),
        onControlKeyDown: (event) => openValueMenuFromKeyboard(context, closers, event),
        onMenuBlurCapture: (event) => preserveOutsideFocus(context, event),
        reset: () => resetValueMenu(context),
        enterValue: () => enterValueMenu(context),
        copyValue: () => copyValueMenu(context),
        pasteValue: () => pasteValueMenu(context),
    };
}

export type ChannelValueMenus = {
    gain: ChannelValueMenuController;
    pan: ChannelValueMenuController;
};

export function useChannelValueMenus(
    track: Track,
    actions: ChannelStripActions,
    closeContextMenu: () => void
): ChannelValueMenus {
    const [gainMenu, setGainMenu] = useState<ChannelValueMenuAnchor | null>(null);
    const [panMenu, setPanMenu] = useState<ChannelValueMenuAnchor | null>(null);
    const mountedRef = useRef(false);
    const focusFrameRef = useRef<number | null>(null);
    const gainIntentRef = useRef(0);
    const panIntentRef = useRef(0);
    const gain = useChannelValueMenu({
        kind: 'gain',
        track,
        actions,
        mountedRef,
        focusFrameRef,
        intentRef: gainIntentRef,
        menu: gainMenu,
        setMenu: setGainMenu,
        closePeerMenu: () => setPanMenu(null),
        closeContextMenu,
    });
    const pan = useChannelValueMenu({
        kind: 'pan',
        track,
        actions,
        mountedRef,
        focusFrameRef,
        intentRef: panIntentRef,
        menu: panMenu,
        setMenu: setPanMenu,
        closePeerMenu: () => setGainMenu(null),
        closeContextMenu,
    });
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            gainIntentRef.current += 1;
            panIntentRef.current += 1;
            cancelFocusFrame(focusFrameRef);
        };
    }, []);
    return { gain, pan };
}
