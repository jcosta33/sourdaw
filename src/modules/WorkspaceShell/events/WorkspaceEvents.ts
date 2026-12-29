import type { PreferencesSection } from '#/modules/Preferences/events';

/** Payload for the unified device-panel event — one event for every panel open. */
export type ShowDevicePanelGenericPayload = {
    deviceType: string;
    deviceId: string | null;
    openingPointer?: { x: number; y: number; pointerType?: string };
};

export type { NotifyPayload, ConfirmPayload, PromptPayload } from '#/utils/Notification/notificationEventBus';

/** Payload for the zoom-to-selection event. */
export type ZoomToSelectionPayload = { startBeat: number; endBeat: number };

/** Payload for opening Preferences; `undefined` keeps the section the user last viewed. */
export type OpenPreferencesPayload = { section: PreferencesSection } | undefined;
