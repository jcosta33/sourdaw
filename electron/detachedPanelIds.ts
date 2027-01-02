export const DETACHED_PANEL_IDS = ['mixer', 'editor', 'device'] as const;

export type DetachedPanelId = (typeof DETACHED_PANEL_IDS)[number];

export const DETACHED_PANEL_TITLE_MAX_LENGTH = 160;

export const isDetachedPanelId = (value: unknown): value is DetachedPanelId =>
    typeof value === 'string' && (DETACHED_PANEL_IDS as readonly string[]).includes(value);

export const isValidDetachedPanelTitle = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= DETACHED_PANEL_TITLE_MAX_LENGTH;

export const assertDetachedPanelId = (value: unknown): DetachedPanelId => {
    if (!isDetachedPanelId(value)) {
        throw new TypeError('Invalid detached panel ID');
    }
    return value;
};

export const assertDetachedPanelTitle = (value: unknown): string => {
    if (!isValidDetachedPanelTitle(value)) {
        throw new TypeError(
            `Detached panel title must be a non-empty string of at most ${String(DETACHED_PANEL_TITLE_MAX_LENGTH)} characters`
        );
    }
    return value;
};
