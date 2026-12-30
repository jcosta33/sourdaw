import { type ComponentProps, type ReactElement, type RefObject } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type WaveformCanvasAreaProps = {
    scrollerRef: RefObject<HTMLDivElement | null>;
    onScroll: () => void;
    spacerWidth: number;
    dropHandlers: Pick<ComponentProps<'div'>, 'onDragOver' | 'onDragLeave' | 'onDrop'>;
    isDraggingFile: boolean;
    hasAudio: boolean;
    canvasProps: ComponentProps<'canvas'>;
};

export const WaveformCanvasArea = ({
    scrollerRef,
    onScroll,
    spacerWidth,
    dropHandlers,
    isDraggingFile,
    hasAudio,
    canvasProps,
}: WaveformCanvasAreaProps): ReactElement => (
    <div className="relative min-w-0 flex-1" {...dropHandlers}>
        <div ref={scrollerRef} className="absolute inset-0 overflow-x-auto overflow-y-hidden" onScroll={onScroll}>
            <div className="h-full min-w-full" style={{ width: spacerWidth }}>
                <canvas aria-label="Waveform editor" {...canvasProps} />
            </div>
        </div>
        {isDraggingFile || !hasAudio ? (
            <Row
                justify="center"
                className={cn(
                    'pointer-events-none absolute inset-0',
                    isDraggingFile && 'bg-[var(--color-choice-fill)]'
                )}
            >
                <span className="text-xs text-foreground">Drop an audio file here</span>
            </Row>
        ) : null}
    </div>
);
