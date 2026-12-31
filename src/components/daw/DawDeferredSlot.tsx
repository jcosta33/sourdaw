import { type ReactNode, useEffect, useState } from 'react';

type DawDeferredSlotProps = {
    /** Resolves to what takes the fallback's place; resolving to null keeps the fallback. */
    load: () => Promise<ReactNode>;
    /** Shown until `load` resolves, and for good where it rejects. */
    fallback: ReactNode;
    onLoadError: (error: unknown) => void;
};

/** A place for something whose code may arrive late or never. Both functions must keep one identity across renders. */
export const DawDeferredSlot = ({ load, fallback, onLoadError }: DawDeferredSlotProps): ReactNode => {
    const [loaded, setLoaded] = useState<ReactNode>(null);

    useEffect(() => {
        let isMounted = true;
        void load()
            .then((content) => {
                if (isMounted) {
                    setLoaded(content);
                }
                return content;
            })
            .catch(onLoadError);

        return () => {
            isMounted = false;
        };
    }, [load, onLoadError]);

    return loaded ?? fallback;
};
