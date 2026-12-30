import { Container } from '#/infra/di/Container';

// These dialog-service payload contracts live in utils because utils must not
// import from modules; producers and consumers both import them from here.
export type NotificationAction = {
    label: string;
    /** Revalidate the captured target immediately before execution. */
    isValid: () => boolean;
    /** Return false or reject to report a refused/failed action honestly. */
    execute: () => boolean | void | Promise<boolean | void>;
    staleMessage?: string;
    refusedMessage?: string;
    successMessage?: string;
    failureMessage?: string;
};

/** Payload for the notification (`ui.notify`) event. */
export type NotifyPayload = {
    message: string;
    level: 'info' | 'success' | 'warning' | 'error';
    action?: NotificationAction;
};

/**
 * Payload for the async confirmation dialog event. Carries a correlation id and
 * a resolver callback. The caller awaits a Promise wrapping this round-trip, so
 * the audio thread is never blocked by a synchronous `window.confirm`.
 */
export type ConfirmPayload = {
    id: string;
    message: string;
    title?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    variant?: 'default' | 'danger';
    resolve: (ok: boolean) => void;
};

/**
 * Payload for the async text-prompt dialog event. Sibling of ConfirmPayload:
 * carries a correlation id and a resolver callback invoked with the trimmed
 * text on submit or `null` on cancel/dismiss, so `window.prompt` (which blocks
 * the JS event loop) is never used.
 */
export type PromptPayload = {
    id: string;
    message: string;
    title?: string;
    initialValue?: string;
    placeholder?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    resolve: (value: string | null) => void;
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

export abstract class NotificationEventBus {
    abstract emit<TEventName extends keyof NotificationEvents>(
        event: TEventName,
        payload: NotificationEvents[TEventName]
    ): Promise<void>;
    abstract on<TEventName extends keyof NotificationEvents>(
        event: TEventName,
        handler: (payload: NotificationEvents[TEventName]) => void | Promise<void>
    ): () => void;
}

export function setNotificationEventBus(event_bus: NotificationEventBus): void {
    Container.set(NotificationEventBus, event_bus);
}
