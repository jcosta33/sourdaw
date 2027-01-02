export const DETACHED_PANEL_IDS = ['mixer', 'editor', 'device'] as const;

export type DetachedPanelId = (typeof DETACHED_PANEL_IDS)[number];

export const DETACHED_PANEL_FRAME_PREFIX = 'sourdaw-panel:';

export const detachedPanelFrameName = (panelId: DetachedPanelId): string => `${DETACHED_PANEL_FRAME_PREFIX}${panelId}`;
