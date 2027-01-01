import { type ReactElement } from 'react';

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import {
    CRUMBS_SCREEN_HEIGHT,
    CRUMBS_SCREEN_WIDTH,
    CRUMBS_SLICE_COUNT,
    type CrumbsSliceSample,
    describeCrumbsEnvelopeLine,
    describeCrumbsSlice,
    describeCrumbsSlicePicture,
} from '../helpers/describeCrumbsSlices';
import { useCrumbsSlicePlayhead } from '../hooks/useCrumbsSlicePlayhead';

import { CrumbsKeyboard } from './CrumbsKeyboard';

const SLICES = Array.from({ length: CRUMBS_SLICE_COUNT }, (_, slice) => slice);
const LANE_WIDTH = CRUMBS_SCREEN_WIDTH / CRUMBS_SLICE_COUNT;

type SliceTooltipsProps = {
    frameCount: number;
    sampleRate: number;
};

const SliceTooltips = ({ frameCount, sampleRate }: SliceTooltipsProps): ReactElement => (
    <TooltipProvider>
        <div aria-hidden="true" className="absolute inset-x-0 top-9 grid h-[267px] grid-cols-16">
            {SLICES.map((slice) => (
                <Tooltip key={slice}>
                    <TooltipTrigger asChild>
                        <div data-slice={slice} />
                    </TooltipTrigger>
                    <TooltipContent>{describeCrumbsSlice(slice, frameCount, sampleRate)}</TooltipContent>
                </Tooltip>
            ))}
        </div>
    </TooltipProvider>
);

type CrumbsSlicePictureProps = {
    instanceId: string;
    sample: CrumbsSliceSample;
    onPositionSubscribe: (instanceId: string, callback: (pos: number) => void) => () => void;
};

/** The sample in 16 slices, each on the key that plays it. */
export const CrumbsSlicePicture = ({
    instanceId,
    sample,
    onPositionSubscribe,
}: CrumbsSlicePictureProps): ReactElement => {
    const { frameCount, sampleRate } = sample;
    const { playingSlice, playheadRef } = useCrumbsSlicePlayhead({ instanceId, frameCount, onPositionSubscribe });
    const picture = describeCrumbsSlicePicture(sample);
    let envelopeLine: string | null = null;
    if (playingSlice !== null) {
        envelopeLine = describeCrumbsEnvelopeLine(sample, playingSlice);
    }

    return (
        <>
            <svg
                role="img"
                aria-label="The sample in 16 equal slices, on the keys C2 to D sharp 3"
                viewBox={`0 0 ${CRUMBS_SCREEN_WIDTH} ${CRUMBS_SCREEN_HEIGHT}`}
                preserveAspectRatio="none"
                className="absolute inset-x-0 top-0 h-[373px] w-full"
            >
                {playingSlice === null ? null : (
                    <rect
                        data-slot="playing-lane"
                        x={playingSlice * LANE_WIDTH}
                        y={36}
                        width={LANE_WIDTH}
                        height={267}
                        vectorEffect="non-scaling-stroke"
                        className="fill-choice-fill forced-colors:fill-none forced-colors:stroke-[Highlight]"
                    />
                )}
                <path d={picture.recorded} className="fill-screen-crumbs-rest forced-colors:fill-[GrayText]" />
                <path d={picture.even} className="fill-screen-crumbs forced-colors:fill-[CanvasText]" />
                <path
                    d={picture.odd}
                    className="fill-screen-crumbs-alt forced-colors:fill-[CanvasText] forced-colors:opacity-80"
                />
                {envelopeLine === null ? null : (
                    <path
                        data-slot="envelope-line"
                        d={envelopeLine}
                        fill="none"
                        strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke"
                        className="stroke-part-coral forced-colors:stroke-[Highlight]"
                    />
                )}
            </svg>
            <div aria-hidden="true" className="absolute inset-x-0 top-[41px] grid grid-cols-16 text-center">
                {SLICES.map((slice) => (
                    <span
                        key={slice}
                        className={cn(
                            'text-[11px] leading-[14px]',
                            slice === playingSlice ? 'text-text-primary' : 'text-screen-label',
                            slice % 2 === 1 && '@max-[448px]/crumbs-screen:invisible'
                        )}
                    >
                        {slice + 1}
                    </span>
                ))}
            </div>
            <SliceTooltips frameCount={frameCount} sampleRate={sampleRate} />
            <div
                ref={playheadRef}
                aria-hidden="true"
                data-slot="playhead"
                className="pointer-events-none absolute top-16 h-[224px] border-l border-text-primary ring-1 ring-screen forced-colors:border-[Highlight] forced-colors:forced-color-adjust-none"
                style={{ display: 'none' }}
            />
            <CrumbsKeyboard litKey={playingSlice} />
        </>
    );
};
