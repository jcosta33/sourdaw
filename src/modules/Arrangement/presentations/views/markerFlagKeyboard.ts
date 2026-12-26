export type MarkerFlagKeyIntent =
    | { type: 'focus'; to: 'previous' | 'next' | 'first' | 'last' }
    | { type: 'move'; step: -1 | 1 }
    | { type: 'rename' }
    | { type: 'delete' }
    | { type: 'menu' };

type MarkerFlagKeyEvent = { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean };

const PLAIN_KEY_INTENTS: Record<string, MarkerFlagKeyIntent> = {
    ArrowLeft: { type: 'focus', to: 'previous' },
    ArrowRight: { type: 'focus', to: 'next' },
    Home: { type: 'focus', to: 'first' },
    End: { type: 'focus', to: 'last' },
    Enter: { type: 'rename' },
    // The shortcuts leave Space to a focused button, so it does what Enter does.
    ' ': { type: 'rename' },
    Delete: { type: 'delete' },
    Backspace: { type: 'delete' },
    ContextMenu: { type: 'menu' },
};

/** What a key on a focused flag or section means; null leaves it to the global shortcuts. */
export function getMarkerFlagKeyIntent(event: MarkerFlagKeyEvent): MarkerFlagKeyIntent | null {
    if (event.ctrlKey || event.metaKey) {
        return null;
    }
    if (event.altKey) {
        if (event.key === 'ArrowLeft') {
            return { type: 'move', step: -1 };
        }
        if (event.key === 'ArrowRight') {
            return { type: 'move', step: 1 };
        }
        return null;
    }
    if (event.shiftKey && event.key === 'F10') {
        return { type: 'menu' };
    }
    return PLAIN_KEY_INTENTS[event.key] ?? null;
}
