import { type DragEvent, useState } from 'react';

import { handleCrumbsFileDrop } from '../../useCases/handleFileDrop';

type CrumbsFileDrop = {
    isDragOver: boolean;
    dropHandlers: {
        onDragOver: (event: DragEvent) => void;
        onDragLeave: () => void;
        onDrop: (event: DragEvent) => void;
    };
};

/** Takes a sample file dropped anywhere on the panel. */
export function useCrumbsFileDrop(deviceId: string): CrumbsFileDrop {
    const [isDragOver, setIsDragOver] = useState(false);

    return {
        isDragOver,
        dropHandlers: {
            onDragOver: (event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
                setIsDragOver(true);
            },
            onDragLeave: () => setIsDragOver(false),
            onDrop: (event) => {
                setIsDragOver(false);
                void handleCrumbsFileDrop(deviceId, event.nativeEvent);
            },
        },
    };
}
