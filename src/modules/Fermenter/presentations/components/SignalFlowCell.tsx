/**
 * One stage of the Signal Flow tab, as one key: its name and state, its settings in words, and a small picture
 * in the height that is left.
 */
import { type ReactElement, useRef } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { useElementVisible } from '../hooks/useElementVisible';
import { type StagePicture, useStagePicture } from '../hooks/useStagePicture';

import { type SignalFlowStage } from './signalFlowStages';

const Picture = ({ picture }: { picture: StagePicture }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const visible = useElementVisible(canvasRef);
    useStagePicture(canvasRef, picture, visible);

    // In a row under 64px the words fill the cell, and the picture goes.
    return (
        <canvas
            ref={canvasRef}
            aria-hidden="true"
            className="absolute inset-0 size-full [@container_(height<29px)]:hidden"
        />
    );
};

type SignalFlowCellProps = {
    stage: SignalFlowStage;
    onClick: () => void;
};

export const SignalFlowCell = ({ stage, onClick }: SignalFlowCellProps): ReactElement => (
    <Button
        type="button"
        variant="bare"
        size="bare"
        aria-label={[stage.name, stage.state, stage.detail, 'open'].filter(Boolean).join(', ')}
        onClick={onClick}
        className={cn(
            'flex size-full min-h-10 min-w-0 flex-col items-stretch justify-start gap-0 rounded-[3px] px-1.5 py-1 text-left font-[450]',
            'hover:bg-choice-fill-hover focus-visible:ring-0 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid',
            'forced-colors:border forced-colors:border-[ButtonBorder]',
            stage.on ? 'text-text-primary' : 'text-screen-label'
        )}
    >
        <span className="flex min-w-0 justify-between gap-1.5 text-[11px] leading-[14px]">
            <span className="truncate">{stage.name}</span>
            <span className="shrink-0 font-mono tabular-nums">{stage.state}</span>
        </span>
        <span className="min-h-[13px] min-w-0 truncate text-[11px] leading-[13px] text-screen-label">
            {stage.detail}
        </span>
        <span className="relative min-h-0 flex-1 [container-type:size]">
            {stage.picture ? <Picture picture={stage.picture} /> : null}
        </span>
    </Button>
);
