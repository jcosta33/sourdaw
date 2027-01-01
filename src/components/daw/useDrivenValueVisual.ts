import { type Ref, type RefObject, useImperativeHandle, useLayoutEffect, useRef } from 'react';

import { type DrivenValueHandle } from './drivenValueHandle';

export function resolveDrivenInitialValue({
    value,
    currentValue,
    drivenValue,
    didCommitKeyboard,
}: {
    value: number;
    currentValue: number;
    drivenValue: number | null;
    didCommitKeyboard: boolean;
}): number {
    if (didCommitKeyboard) {
        return currentValue;
    }
    if (drivenValue !== null) {
        return drivenValue;
    }
    return value;
}

export function isWithinDrivenTakeoverDeadzone({
    drivenValue,
    hasEmittedTransient,
    rawValue,
    startValue,
    step,
}: {
    drivenValue: number | null;
    hasEmittedTransient: boolean;
    rawValue: number;
    startValue: number;
    step: number;
}): boolean {
    return drivenValue !== null && !hasEmittedTransient && Math.abs(rawValue - startValue) < step / 2;
}

export type UseDrivenValueVisualOptions = {
    drivenValueRef?: Ref<DrivenValueHandle>;
    draggingRef: RefObject<boolean>;
    hasEmittedTransientRef: RefObject<boolean>;
    isKeyboardActive: () => boolean;
    applyDrivenValue: (drivenValue: number) => void;
    clearDrivenValue: () => void;
};

export type DrivenValueVisual = {
    drivenValueStateRef: RefObject<number | null>;
    hasKeyboardTakeoverRef: RefObject<boolean>;
    syncDrivenVisual: () => void;
    syncDrivenVisualRef: RefObject<() => void>;
};

export function useDrivenValueVisual({
    drivenValueRef,
    draggingRef,
    hasEmittedTransientRef,
    isKeyboardActive,
    applyDrivenValue,
    clearDrivenValue,
}: UseDrivenValueVisualOptions): DrivenValueVisual {
    const drivenValueStateRef = useRef<number | null>(null);
    const hasKeyboardTakeoverRef = useRef(false);
    const syncDrivenVisualRef = useRef<() => void>(() => {});

    const syncDrivenVisual = (): void => {
        const isUserControlling =
            (draggingRef.current && (hasEmittedTransientRef.current || hasKeyboardTakeoverRef.current)) ||
            isKeyboardActive();
        const drivenValue = drivenValueStateRef.current;
        if (drivenValue === null || isUserControlling) {
            clearDrivenValue();
            return;
        }
        applyDrivenValue(drivenValue);
    };

    useLayoutEffect(() => {
        syncDrivenVisualRef.current = syncDrivenVisual;
        syncDrivenVisual();
    });

    useImperativeHandle(
        drivenValueRef,
        (): DrivenValueHandle => ({
            show: (drivenValue) => {
                drivenValueStateRef.current = drivenValue;
                syncDrivenVisualRef.current();
            },
        }),
        []
    );

    return {
        drivenValueStateRef,
        hasKeyboardTakeoverRef,
        syncDrivenVisual,
        syncDrivenVisualRef,
    };
}
