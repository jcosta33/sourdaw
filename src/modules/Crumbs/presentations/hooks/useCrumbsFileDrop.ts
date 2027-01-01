import { type DragEvent, useRef, useState } from 'react';

import { logger } from '#/infra/logger/appLogger';

import { handleCrumbsFileDrop } from '../../useCases/handleFileDrop';

type DropFeedback = Awaited<ReturnType<typeof handleCrumbsFileDrop>>;

type CrumbsFileDrop = {
    isDragOver: boolean;
    dropFeedback: DropFeedback;
    dropHandlers: {
        onDragOver: (event: DragEvent) => void;
        onDragLeave: () => void;
        onDrop: (event: DragEvent) => void;
    };
};

/** Takes a sample file dropped anywhere on the panel. */
export function useCrumbsFileDrop(deviceId: string): CrumbsFileDrop {
    const [isDragOver, setIsDragOver] = useState(false);
    const [dropFeedback, setDropFeedback] = useState<DropFeedback>();
    const latestDropRef = useRef(0);

    return {
        isDragOver,
        dropFeedback,
        dropHandlers: {
            onDragOver: (event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
                setIsDragOver(true);
            },
            onDragLeave: () => setIsDragOver(false),
            onDrop: (event) => {
                setIsDragOver(false);
                setDropFeedback(undefined);
                const request = ++latestDropRef.current;
                void handleCrumbsFileDrop(deviceId, event.nativeEvent)
                    .then((feedback) => {
                        if (request === latestDropRef.current) {
                            setDropFeedback(feedback);
                        }
                        return undefined;
                    })
                    .catch((error: unknown) => logger.warn('[Crumbs] Could not finish the sample drop:', error));
            },
        },
    };
}
