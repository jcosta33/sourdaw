import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type LaneState } from '../helpers/signalPathLayout';

const SILENT_CLASS_NAME = 'stroke-choice-idle forced-colors:stroke-[GrayText]';
const CHOSEN_CLASS_NAME = 'stroke-[var(--part-color)] forced-colors:stroke-[Highlight]';
const UNCHOSEN_CLASS_NAME =
    'stroke-[color-mix(in_srgb,var(--part-color)_var(--strand-mix),var(--color-screen))] forced-colors:stroke-[CanvasText]';

export const strandClassName = (state: LaneState, chosen: boolean): string => {
    if (state !== 'live') {
        return SILENT_CLASS_NAME;
    }
    return chosen ? CHOSEN_CLASS_NAME : UNCHOSEN_CLASS_NAME;
};

type SignalPathStrandProps = {
    d: string;
    width: number;
    state: LaneState;
    chosen: boolean;
};

export const SignalPathStrand = ({ d, width, state, chosen }: SignalPathStrandProps): ReactElement => (
    <path
        data-strand=""
        d={d}
        className={cn('fill-none', strandClassName(state, chosen))}
        strokeWidth={width.toFixed(1)}
    />
);
