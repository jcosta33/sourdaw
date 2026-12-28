import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';
import { type KneadClipState } from '#/modules/Knead/stores';

import {
    KNEAD_PITCH_RAIL_WIDTH,
    KNEAD_TIME_RULER_HEIGHT,
    getKneadPitchRailLanes,
    getKneadTimeTicks,
    resolveKneadContourAverageCents,
} from './kneadEditorModel';

const KNEAD_TIME_LABEL_FIT_PX = 48;

export const KneadPitchRail = ({ kneadState }: { kneadState: KneadClipState | undefined }): ReactElement => {
    const lanes = getKneadPitchRailLanes(resolveKneadContourAverageCents(kneadState));

    return (
        <Stack
            shrink={false}
            className="sticky left-0 z-10 border-r border-border bg-surface-base"
            style={{ width: KNEAD_PITCH_RAIL_WIDTH }}
        >
            <Row
                align="center"
                className="shrink-0 border-b border-border px-1.5 text-[10px] font-medium leading-none text-muted-foreground"
                style={{ height: KNEAD_TIME_RULER_HEIGHT }}
            >
                Clip time
            </Row>
            <div className="relative min-h-0 flex-1 overflow-hidden">
                {lanes.map((lane) => (
                    <span
                        key={lane.midiNote}
                        className="absolute right-1.5 -translate-y-1/2 text-[10px] leading-none tabular-nums text-muted-foreground"
                        style={{ top: `calc(50% + ${lane.offsetY}px)` }}
                    >
                        {lane.label}
                    </span>
                ))}
            </div>
        </Stack>
    );
};

type KneadTimeRulerProps = {
    durationSeconds: number;
    pixelsPerSecond: number;
    width: number;
};

export const KneadTimeRuler = ({ durationSeconds, pixelsPerSecond, width }: KneadTimeRulerProps): ReactElement => {
    const ticks = getKneadTimeTicks(durationSeconds, pixelsPerSecond);

    return (
        <div
            className="relative shrink-0 overflow-hidden border-b border-border bg-surface-base"
            style={{ width, height: KNEAD_TIME_RULER_HEIGHT }}
        >
            {ticks.map((tick) => {
                const x = tick.seconds * pixelsPerSecond;
                return (
                    <div key={tick.seconds} className="absolute inset-y-0" style={{ left: x }}>
                        <span aria-hidden="true" className="absolute bottom-0 left-0 h-1 w-px bg-border" />
                        {x + KNEAD_TIME_LABEL_FIT_PX <= width ? (
                            <span className="absolute left-0 top-1 whitespace-nowrap pl-1 text-[10px] leading-none tabular-nums text-muted-foreground">
                                {tick.label}
                            </span>
                        ) : null}
                    </div>
                );
            })}
        </div>
    );
};
