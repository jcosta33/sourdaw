import { type ComponentProps, type ReactElement, useEffect, useState } from 'react';

import { logger } from '#/infra/logger/appLogger';

import { loadPresenceOverlay } from './loadPresenceOverlay';

type LoadedPresenceOverlay = Awaited<ReturnType<typeof loadPresenceOverlay>>;
type PresenceOverlayHostProps = ComponentProps<LoadedPresenceOverlay>;

const INITIAL_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;

export const PresenceOverlayHost = (props: PresenceOverlayHostProps): ReactElement | null => {
    const [overlay, setOverlay] = useState<LoadedPresenceOverlay | null>(null);

    useEffect(() => {
        if (overlay !== null) {
            return undefined;
        }

        let disposed = false;
        const isDisposed = (): boolean => disposed;
        let loading = false;
        let retryTimer: number | null = null;
        let retryDelayMs = INITIAL_RETRY_DELAY_MS;

        const clearRetryTimer = (): void => {
            if (retryTimer === null) {
                return;
            }
            window.clearTimeout(retryTimer);
            retryTimer = null;
        };

        const attemptLoad = async (): Promise<void> => {
            if (disposed || loading) {
                return;
            }
            loading = true;

            try {
                const loadedOverlay = await loadPresenceOverlay();
                if (!isDisposed()) {
                    setOverlay(() => loadedOverlay);
                }
            } catch (error: unknown) {
                if (isDisposed()) {
                    return;
                }
                logger.warn('[Arrangement] Could not load the presence overlay; retrying later', error);
                clearRetryTimer();
                const delayMs = retryDelayMs;
                retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_DELAY_MS);
                retryTimer = window.setTimeout(() => {
                    retryTimer = null;
                    void attemptLoad();
                }, delayMs);
            } finally {
                loading = false;
            }
        };

        const retryOnOnline = (): void => {
            clearRetryTimer();
            retryDelayMs = INITIAL_RETRY_DELAY_MS;
            void attemptLoad();
        };

        window.addEventListener('online', retryOnOnline);
        void attemptLoad();

        return () => {
            disposed = true;
            clearRetryTimer();
            window.removeEventListener('online', retryOnOnline);
        };
    }, [overlay]);

    if (overlay === null) {
        return null;
    }

    const LoadedOverlay = overlay;
    return <LoadedOverlay {...props} />;
};
