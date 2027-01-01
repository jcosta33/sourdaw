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
    secondaryActions?: readonly NotificationAction[];
};

/** One of several things that go. Two may bear one name, so the id tells them apart. */
type NamedLoss = { id: string; name: string };

/** What goes: one thing in words, or several by name. */
type ConfirmRemoval = { detail?: string } & ({ what: string; names?: never } | { what?: never; names: NamedLoss[] });

/** What an act takes away and whether undo brings it back: the two fixed lines of a confirmation. */
export type ConfirmFate = {
    removes: ConfirmRemoval;
    /** A second loss the same act brings, listed under the first. */
    alsoRemoves?: { what: string; detail?: string };
    undo: string;
};

/** A confirmation explains itself in running text or in its two fixed lines, never both. */
export type ConfirmQuestion = (
    { message: string; fate?: never } | { message?: never; title: string; fate: ConfirmFate }
) & {
    title?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    variant?: 'default' | 'danger';
};

/**
 * Payload for the async confirmation dialog event. Carries a correlation id and
 * a resolver callback. The caller awaits a Promise wrapping this round-trip, so
 * the audio thread is never blocked by a synchronous `window.confirm`.
 */
export type ConfirmPayload = ConfirmQuestion & {
    id: string;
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
