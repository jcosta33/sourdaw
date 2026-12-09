import { type RefObject, useLayoutEffect, useState } from 'react';

import { VIRTUAL_KEYBOARD_HEIGHT_BOUNDS } from '#/utils/Layout/panelDimensionBounds';
import { clamp } from '#/utils/Math/clamp';

import { defaultWorkspaceState, type WorkspaceState } from '../../models/WorkspaceState';
import { workspaceStore } from '../../stores/workspaceStore';
import { updateWorkspaceState } from '../../useCases/workspaceState';

const EDITOR_MIN_HEIGHT = 280;
const MIXER_MIN_HEIGHT = 120;

type BottomDockElements = {
    columnRef: RefObject<HTMLDivElement | null>;
    mixerSeparatorRef: RefObject<HTMLDivElement | null>;
    keyboardSeparatorRef: RefObject<HTMLDivElement | null>;
};

type MixerDockSizing = {
    visible: boolean;
    preferredHeight: number;
    arrangementMinHeight: number;
    keyboardPreferredHeight: number | null;
};

function useMixerDockHeight(
    { visible, preferredHeight, arrangementMinHeight, keyboardPreferredHeight }: MixerDockSizing,
    { columnRef, mixerSeparatorRef, keyboardSeparatorRef }: BottomDockElements
) {
    const keyboardVisible = keyboardPreferredHeight !== null;
    const [panelSpace, setPanelSpace] = useState<number>();

    useLayoutEffect(() => {
        const column = columnRef.current;
        const mixerSeparator = mixerSeparatorRef.current;
        if (!visible || column === null || mixerSeparator === null) {
            return undefined;
        }

        const keyboardSeparator = keyboardVisible ? keyboardSeparatorRef.current : null;
        const measure = (): void => {
            if (column.getClientRects().length === 0) {
                return;
            }

            const separatorHeight =
                mixerSeparator.getBoundingClientRect().height +
                (keyboardSeparator?.getBoundingClientRect().height ?? 0);
            setPanelSpace(column.getBoundingClientRect().height - separatorHeight);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(column, { box: 'border-box' });
        observer.observe(mixerSeparator, { box: 'border-box' });
        if (keyboardSeparator !== null) {
            observer.observe(keyboardSeparator, { box: 'border-box' });
        }
        return () => observer.disconnect();
    }, [visible, keyboardVisible, columnRef, mixerSeparatorRef, keyboardSeparatorRef]);

    // Give the keyboard its preferred space while both panels fit. The column's
    // existing flex shrink and overflow handle contention once Mixer reaches its floor.
    const keyboardHeight =
        keyboardPreferredHeight === null ? 0 : Math.max(VIRTUAL_KEYBOARD_HEIGHT_BOUNDS.min, keyboardPreferredHeight);
    let maxHeight: number | undefined;
    if (panelSpace !== undefined) {
        maxHeight = Math.max(MIXER_MIN_HEIGHT, Math.floor(panelSpace - arrangementMinHeight - keyboardHeight));
    }
    const fit = (size: number): number => clamp(size, MIXER_MIN_HEIGHT, maxHeight ?? Infinity);

    const resize = (requested: (current: number) => number): void => {
        // Pointer events can arrive before the handle receives rerendered props.
        const current = fit(workspaceStore.value?.mixerHeight ?? preferredHeight);
        const next = fit(requested(current));
        if (next !== current) {
            updateWorkspaceState({ mixerHeight: next });
        }
    };

    const height = fit(preferredHeight);
    return {
        height,
        separatorProps: {
            'aria-valuenow': maxHeight === undefined ? undefined : height,
            'aria-valuemin': maxHeight === undefined ? undefined : MIXER_MIN_HEIGHT,
            'aria-valuemax': maxHeight,
            onResize: (delta: number) => resize((current) => current + delta),
            onSetSize: (size: number) => resize(() => size),
        },
    };
}

type BottomDockPreferences = Pick<
    WorkspaceState,
    'mixerOpen' | 'mixerHeight' | 'editorHeight' | 'virtualKeyboardOpen' | 'virtualKeyboardHeight'
>;

export function useBottomDockResize(
    activeTab: string,
    {
        mixerOpen,
        mixerHeight,
        editorHeight = defaultWorkspaceState.editorHeight,
        virtualKeyboardOpen,
        virtualKeyboardHeight,
    }: BottomDockPreferences,
    arrangementMinHeight: number,
    elements: BottomDockElements
) {
    const isMixer = activeTab === 'mixer';
    const isEditor = activeTab === 'editor';
    const mixer = useMixerDockHeight(
        {
            visible: mixerOpen && isMixer,
            preferredHeight: mixerHeight,
            arrangementMinHeight,
            keyboardPreferredHeight: virtualKeyboardOpen ? virtualKeyboardHeight : null,
        },
        elements
    );

    const height = isEditor ? editorHeight : mixerHeight;
    const minHeight = isEditor ? EDITOR_MIN_HEIGHT : MIXER_MIN_HEIGHT;
    const heightPreference = isEditor ? 'editorHeight' : 'mixerHeight';
    const onLegacyResize = (delta: number): void => {
        updateWorkspaceState({ [heightPreference]: Math.max(minHeight, height + delta) });
    };

    const resizeProps = isMixer ? mixer.separatorProps : { onResize: onLegacyResize };
    return {
        separatorProps: {
            'aria-label': isEditor ? 'Resize editor panel' : 'Resize mixer panel',
            ...resizeProps,
        },
        style: { height: isMixer ? mixer.height : height, minHeight },
    };
}
