import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { describeCrumbsSample } from '../helpers/describeCrumbsSample';

import type { SampleMeta } from '../../models/CrumbsTypes';

export type CrumbsRecorderKeys = {
    /** A take is being prepared, awaited, captured or finished. */
    active: boolean;
    /** Sound is being captured now. */
    capturing: boolean;
    onArm: () => void;
    onStop: () => void;
};

type CrumbsKeyRowProps = {
    sample: SampleMeta | null;
    /** The message that says why a key that needs a sample can't be used. */
    emptyMessageId: string;
    /** Null outside Slice mode. */
    onDetectSlices: (() => void) | null;
    /** Null outside Record mode. */
    recorder: CrumbsRecorderKeys | null;
    onDetectLoopPoints: () => void;
};

export const CrumbsKeyRow = ({
    sample,
    emptyMessageId,
    onDetectSlices,
    recorder,
    onDetectLoopPoints,
}: CrumbsKeyRowProps): ReactElement => {
    const describedBy = sample ? undefined : emptyMessageId;

    return (
        <Row align="center" wrap gap={2} className="min-h-7 font-medium tabular-nums">
            {onDetectSlices ? (
                <Button
                    type="button"
                    size="panel"
                    disabled={!sample}
                    aria-describedby={describedBy}
                    onClick={onDetectSlices}
                >
                    Detect slices
                </Button>
            ) : null}
            {recorder ? (
                <>
                    <Button
                        type="button"
                        size="panel"
                        className={cn(recorder.capturing && '[--lamp:var(--color-lamp-record)]')}
                        aria-pressed={recorder.active}
                        disabled={recorder.active}
                        onClick={recorder.onArm}
                    >
                        Arm
                    </Button>
                    <Button type="button" size="panel" disabled={!recorder.active} onClick={recorder.onStop}>
                        Stop
                    </Button>
                </>
            ) : null}
            <Button
                type="button"
                size="panel"
                disabled={!sample}
                aria-describedby={describedBy}
                onClick={onDetectLoopPoints}
            >
                Detect loop points
            </Button>
            <Row as="dl" wrap className="ml-auto gap-x-7 text-xs leading-[1.3]">
                {describeCrumbsSample(sample).map(({ term, value }) => (
                    <Row key={term} className="gap-[7px]">
                        <dt className="text-text-tertiary">{term}</dt>
                        <dd className="text-text-primary">{value}</dd>
                    </Row>
                ))}
            </Row>
        </Row>
    );
};
