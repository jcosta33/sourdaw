import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

import { registerActiveKeyboardGesture } from '#/utils/UI/activeKeyboardGesture';

export type SliderGestureAuthority = {
    acquire: (finalize: () => void) => string | number;
    isCurrent: (token: string | number) => boolean;
};

export type SliderKeyStepInput = {
    key: string;
    shiftKey: boolean;
    liveValue: number;
};

export type UseSliderKeyboardGestureOptions = {
    value: number;
    isDraggingRef: RefObject<boolean>;
    currentValueRef: RefObject<number>;
    includePageKeys: boolean;
    disabled?: boolean;
    gestureOwner?: string | number;
    gestureAuthority?: SliderGestureAuthority;
    onChange: (val: number, isTransient?: boolean) => void;
    onGestureCancel?: () => void;
    computeNextValue: (input: SliderKeyStepInput) => number;
};

export type SliderKeyboardGesture = {
    handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    handleKeyUp: (event: KeyboardEvent<HTMLDivElement>) => void;
    finalize: () => boolean;
    cancel: () => void;
    isActive: () => boolean;
};

type KeyboardGestureRefs = {
    activeRef: RefObject<boolean>;
    heldKeysRef: RefObject<Set<string>>;
    hasEmittedTransientRef: RefObject<boolean>;
    ownerAtStartRef: RefObject<string | number | undefined>;
    optionsRef: RefObject<UseSliderKeyboardGestureOptions>;
    finalizeRef: RefObject<() => void>;
};

const BASE_SLIDER_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);
const PAGE_SLIDER_KEYS = new Set(['PageUp', 'PageDown']);

function isSliderKey(key: string, includePageKeys: boolean): boolean {
    if (BASE_SLIDER_KEYS.has(key)) {
        return true;
    }
    return includePageKeys && PAGE_SLIDER_KEYS.has(key);
}

function isCommandOrNonSliderKey(event: KeyboardEvent<HTMLDivElement>, includePageKeys: boolean): boolean {
    if (event.metaKey || event.ctrlKey || event.altKey) {
        return true;
    }
    return !isSliderKey(event.key, includePageKeys);
}

function isStrayPostFinalizeRepeat({ active, repeat }: { active: boolean; repeat: boolean }): boolean {
    return !active && repeat;
}

function isUnheldRetap(active: boolean, event: KeyboardEvent<HTMLDivElement>, heldKeys: ReadonlySet<string>): boolean {
    return active && !event.repeat && heldKeys.has(event.key);
}

function ownsKeyboardGesture(
    ownerAtStart: string | number | undefined,
    authority: SliderGestureAuthority | undefined,
    currentOwner: string | number | undefined
): boolean {
    if (authority) {
        return ownerAtStart !== undefined && authority.isCurrent(ownerAtStart);
    }
    return Object.is(ownerAtStart, currentOwner);
}

function shouldCancelOnRender(
    active: boolean,
    ownerAtStart: string | number | undefined,
    options: UseSliderKeyboardGestureOptions
): boolean {
    if (!active) {
        return false;
    }
    if (options.disabled) {
        return true;
    }
    return !ownsKeyboardGesture(ownerAtStart, options.gestureAuthority, options.gestureOwner);
}

function clearGestureState(refs: KeyboardGestureRefs): void {
    refs.activeRef.current = false;
    refs.heldKeysRef.current.clear();
    refs.hasEmittedTransientRef.current = false;
    refs.ownerAtStartRef.current = undefined;
}

function finalizeGesture(refs: KeyboardGestureRefs): boolean {
    if (!refs.activeRef.current) {
        return false;
    }
    const currentOptions = refs.optionsRef.current;
    const ownsCurrent = ownsKeyboardGesture(
        refs.ownerAtStartRef.current,
        currentOptions.gestureAuthority,
        currentOptions.gestureOwner
    );
    const shouldCommit = refs.hasEmittedTransientRef.current;
    const gestureValue = currentOptions.currentValueRef.current;
    clearGestureState(refs);
    if (!ownsCurrent) {
        currentOptions.currentValueRef.current = currentOptions.value;
    }
    if (ownsCurrent && shouldCommit) {
        currentOptions.onChange(gestureValue, false);
        return true;
    }
    if (shouldCommit) {
        currentOptions.onGestureCancel?.();
    }
    return false;
}

function cancelGesture(refs: KeyboardGestureRefs): void {
    if (!refs.activeRef.current) {
        return;
    }
    const currentOptions = refs.optionsRef.current;
    const hadTransient = refs.hasEmittedTransientRef.current;
    clearGestureState(refs);
    currentOptions.currentValueRef.current = currentOptions.value;
    if (hadTransient) {
        currentOptions.onGestureCancel?.();
    }
}

function acquireKeyboardOwner(
    options: UseSliderKeyboardGestureOptions,
    onTakeoverFinalize: () => void
): { acquired: boolean; owner: string | number | undefined } {
    const authority = options.gestureAuthority;
    if (!authority) {
        return { acquired: true, owner: options.gestureOwner };
    }
    const token = authority.acquire(onTakeoverFinalize);
    return { acquired: authority.isCurrent(token), owner: token };
}

function ensureGestureOwnership(refs: KeyboardGestureRefs): boolean {
    const currentOptions = refs.optionsRef.current;
    if (!refs.activeRef.current) {
        const { acquired, owner } = acquireKeyboardOwner(currentOptions, () => refs.finalizeRef.current());
        if (acquired) {
            refs.ownerAtStartRef.current = owner;
        }
        return acquired;
    }
    const { gestureAuthority, gestureOwner } = currentOptions;
    if (!ownsKeyboardGesture(refs.ownerAtStartRef.current, gestureAuthority, gestureOwner)) {
        cancelGesture(refs);
        return false;
    }
    return true;
}

function stepWithKey(refs: KeyboardGestureRefs, event: KeyboardEvent<HTMLDivElement>): void {
    const currentOptions = refs.optionsRef.current;
    const liveValue = currentOptions.currentValueRef.current;
    const nextValue = currentOptions.computeNextValue({
        key: event.key,
        shiftKey: event.shiftKey,
        liveValue,
    });
    if (!refs.activeRef.current && Object.is(nextValue, liveValue)) {
        return;
    }
    if (!ensureGestureOwnership(refs)) {
        return;
    }
    refs.activeRef.current = true;
    refs.heldKeysRef.current.add(event.key);
    if (Object.is(nextValue, liveValue)) {
        return;
    }
    currentOptions.currentValueRef.current = nextValue;
    refs.hasEmittedTransientRef.current = true;
    currentOptions.onChange(nextValue, true);
}

function handleSliderKeyDown(refs: KeyboardGestureRefs, event: KeyboardEvent<HTMLDivElement>): void {
    const currentOptions = refs.optionsRef.current;
    if (currentOptions.disabled || currentOptions.isDraggingRef.current) {
        return;
    }
    if (isCommandOrNonSliderKey(event, currentOptions.includePageKeys)) {
        if (event.key !== 'Shift') {
            finalizeGesture(refs);
        }
        return;
    }
    if (isStrayPostFinalizeRepeat({ active: refs.activeRef.current, repeat: event.repeat })) {
        event.preventDefault();
        return;
    }
    if (isUnheldRetap(refs.activeRef.current, event, refs.heldKeysRef.current)) {
        finalizeGesture(refs);
    }
    event.preventDefault();
    stepWithKey(refs, event);
}

function handleSliderKeyUp(refs: KeyboardGestureRefs, event: KeyboardEvent<HTMLDivElement>): void {
    if (!refs.activeRef.current || !refs.heldKeysRef.current.delete(event.key)) {
        return;
    }
    if (refs.heldKeysRef.current.size === 0) {
        finalizeGesture(refs);
    }
}

/**
 * Coordinates keyboard slider interactions as transient-then-settled gestures
 * matching pointer drags so held keys, repeats, and direction switches commit once.
 */
export function useSliderKeyboardGesture(options: UseSliderKeyboardGestureOptions): SliderKeyboardGesture {
    const activeRef = useRef(false);
    const heldKeysRef = useRef<Set<string>>(new Set());
    const hasEmittedTransientRef = useRef(false);
    const ownerAtStartRef = useRef<string | number | undefined>(options.gestureOwner);
    const optionsRef = useRef(options);
    const finalizeRef = useRef<() => void>(() => {});

    const refs: KeyboardGestureRefs = {
        activeRef,
        heldKeysRef,
        hasEmittedTransientRef,
        ownerAtStartRef,
        optionsRef,
        finalizeRef,
    };

    useLayoutEffect(() => {
        optionsRef.current = options;
        finalizeRef.current = () => finalizeGesture(refs);
        if (shouldCancelOnRender(activeRef.current, ownerAtStartRef.current, options)) {
            cancelGesture(refs);
        }
    });

    useEffect(() => {
        const unregister = registerActiveKeyboardGesture(() => finalizeRef.current());
        const handleWindowBlur = (): void => finalizeRef.current();
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                finalizeRef.current();
            }
        };

        window.addEventListener('blur', handleWindowBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            finalizeRef.current();
            unregister();
            window.removeEventListener('blur', handleWindowBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    return {
        handleKeyDown: (event) => handleSliderKeyDown(refs, event),
        handleKeyUp: (event) => handleSliderKeyUp(refs, event),
        finalize: () => finalizeGesture(refs),
        cancel: () => cancelGesture(refs),
        isActive: () => activeRef.current,
    };
}
