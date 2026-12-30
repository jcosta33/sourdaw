/**
 * The Layers tab's add and remove buttons stand in the row the layer count puts them in, so a change of count
 * takes the pressed one away. This keeps the keyboard on the same button where it stands next, else on the other
 * one, else on the chosen layer's key.
 */
import { type RefCallback, useLayoutEffect, useRef } from 'react';

export type LayerAction = 'add' | 'remove';

type KeepLayerActionFocus = {
    actionRef: (action: LayerAction) => RefCallback<HTMLButtonElement>;
    chosenKeyRef: RefCallback<HTMLButtonElement>;
};

export function useKeepLayerActionFocus(): KeepLayerActionFocus {
    const actionsRef = useRef<Record<LayerAction, HTMLButtonElement | null>>({ add: null, remove: null });
    const chosenLayerKeyRef = useRef<HTMLButtonElement | null>(null);
    const focusedRef = useRef<LayerAction | null>(null);

    // Refs are detached before a button leaves the page, so a focused one is still the active element there.
    // This runs after every commit, so that what one commit noted never acts on a later one.
    useLayoutEffect(() => {
        const action = focusedRef.current;
        focusedRef.current = null;
        // A button that stayed still has the focus. Only focus that fell to the page is moved.
        if (action === null || document.activeElement !== document.body) {
            return;
        }
        const other = action === 'add' ? 'remove' : 'add';
        (actionsRef.current[action] ?? actionsRef.current[other] ?? chosenLayerKeyRef.current)?.focus();
    });

    function actionRef(action: LayerAction): RefCallback<HTMLButtonElement> {
        return (node) => {
            actionsRef.current[action] = node;
            return () => {
                if (document.activeElement === node) {
                    focusedRef.current = action;
                }
                actionsRef.current[action] = null;
            };
        };
    }

    function chosenKeyRef(node: HTMLButtonElement | null): () => void {
        chosenLayerKeyRef.current = node;
        return () => {
            chosenLayerKeyRef.current = null;
        };
    }

    return { actionRef, chosenKeyRef };
}
