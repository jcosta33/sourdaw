import { type ReactElement, useId, useState } from 'react';

import { RadioGroup } from 'radix-ui';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { MAX_MANUAL_TAIL_SECONDS } from '../../models/ExportSettings';

import { clampManualTailSeconds, type ExportRange, resolveAutoTailSeconds } from './exportDialogDraft';
import { ExportFieldUnit } from './ExportDialogSettingRow';
import {
    formatRangeLength,
    getLoopRangeDetail,
    getLoopRangeLabel,
    getMarqueeRangeDetail,
    getMarqueeRangeLabel,
    TAIL_NOTICE_ID,
    type TailNotice,
} from './exportDialogText';
import { type ExportDialogViewData } from './exportDialogViewData';
import { type DetectedTail } from './useDetectedTail';
import { type ExportDialogDraftModel } from './useExportDialogDraft';
import { useProjectRangeSeconds } from './useProjectRangeSeconds';

const TAIL_HELP = 'Extra seconds so reverb/delay can ring out.';

type RangeChoice = {
    value: ExportRange;
    accessibleName: string;
    name: string;
    detail: string;
    descriptionId?: string;
    available: boolean;
};

const RenderRangeChoice = ({
    draft,
    view,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    view: ExportDialogViewData;
    exporting: boolean;
}): ReactElement => {
    const projectLengthId = useId();
    const projectSeconds = useProjectRangeSeconds({ view, mode: draft.mode });
    const loop = { loopAvailable: view.loopAvailable, loopStart: view.loopStart, loopEnd: view.loopEnd };

    const choices: readonly RangeChoice[] = [
        {
            value: 'project',
            accessibleName: 'Whole project',
            name: 'Whole project',
            detail: formatRangeLength(projectSeconds),
            descriptionId: projectLengthId,
            available: true,
        },
        {
            value: 'loop',
            accessibleName: getLoopRangeLabel(loop),
            name: 'Loop region',
            detail: getLoopRangeDetail(loop),
            available: view.loopAvailable,
        },
        {
            value: 'marquee',
            accessibleName: getMarqueeRangeLabel(view.marqueeSelection),
            name: 'Marquee selection',
            detail: getMarqueeRangeDetail(view.marqueeSelection),
            available: view.marqueeAvailable,
        },
    ];

    return (
        <RadioGroup.Root
            asChild
            aria-label="Render range"
            value={draft.range}
            disabled={exporting}
            onValueChange={(value) => {
                const chosen = choices.find((choice) => choice.value === value);
                if (chosen) {
                    draft.setRange(chosen.value);
                }
            }}
        >
            <DawKeySlot>
                {choices.map((choice) => (
                    <RadioGroup.Item key={choice.value} value={choice.value} disabled={!choice.available} asChild>
                        <Button
                            variant="segment"
                            size="sm"
                            aria-label={choice.accessibleName}
                            aria-describedby={choice.descriptionId}
                        >
                            {choice.name}
                            <span
                                id={choice.descriptionId}
                                className={cn(
                                    'text-caption',
                                    (exporting || !choice.available) && READABLE_WHEN_UNAVAILABLE_CLASS_NAME
                                )}
                            >
                                {choice.detail}
                            </span>
                        </Button>
                    </RadioGroup.Item>
                ))}
            </DawKeySlot>
        </RadioGroup.Root>
    );
};

const TailField = ({
    draft,
    exporting,
    detectedTail,
    describedBy,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
    detectedTail: DetectedTail | null;
    describedBy: string;
}): ReactElement => {
    // What the field holds while it is edited: an emptied field is not a tail of zero.
    const [typed, setTyped] = useState<string | null>(null);

    let shownTail: number | string = typed ?? draft.tailSeconds;
    if (detectedTail) {
        shownTail = resolveAutoTailSeconds(detectedTail).toFixed(2);
    }

    const editTail = (text: string): void => {
        const parsed = Number(text);
        if (text === '' || !Number.isFinite(parsed)) {
            setTyped(text);
            return;
        }
        const next = clampManualTailSeconds(parsed);
        draft.setTailSeconds(next);
        // A value outside the bounds is shown as the one it became.
        setTyped(next === parsed ? text : null);
    };

    return (
        <ExportFieldUnit unit="s" className="w-[78px]">
            <DawCompactInput
                type="number"
                min={0}
                max={MAX_MANUAL_TAIL_SECONDS}
                step={0.1}
                value={shownTail}
                disabled={exporting || draft.autoTail}
                onChange={(e) => editTail(e.target.value)}
                onBlur={() => setTyped(null)}
                aria-label="Tail seconds"
                aria-describedby={describedBy}
                className="pr-5"
            />
        </ExportFieldUnit>
    );
};

const TailControls = ({
    draft,
    exporting,
    detectedTail,
    tailNotice,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
    detectedTail: DetectedTail | null;
    tailNotice: TailNotice | null;
}): ReactElement => {
    const helpId = useId();
    const describedBy = [helpId, tailNotice ? TAIL_NOTICE_ID : undefined].filter(Boolean).join(' ');
    // A capped tail cuts the file short, so it is warned about on screen. The minimum is only worth asking about.
    const detail = tailNotice && !tailNotice.clamped ? tailNotice.text : null;
    const optionNameClassName = exporting ? 'text-label-unavailable' : undefined;

    return (
        <Row gap={1.5}>
            {/* The key stands outside this row, so that the row's hover text does not cover its own. */}
            <Row gap={2.5} title={TAIL_HELP}>
                <span id={helpId} className="sr-only">
                    {TAIL_HELP}
                </span>
                <span className="text-dense text-text-secondary">Tail</span>
                <TailField
                    draft={draft}
                    exporting={exporting}
                    detectedTail={detectedTail}
                    describedBy={describedBy}
                />
                <Row as="label" gap={1.5} className="text-compact text-muted-foreground">
                    <DawCompactCheckbox
                        type="checkbox"
                        checked={draft.autoTail}
                        onChange={(e) => draft.setAutoTail(e.target.checked)}
                        disabled={exporting}
                    />
                    <span className={optionNameClassName}>Auto-detect</span>
                </Row>
            </Row>
            {detail ? (
                <>
                    <span id={TAIL_NOTICE_ID} className="sr-only">
                        {detail}
                    </span>
                    <DawInfoTip about="tail minimum">{detail}</DawInfoTip>
                </>
            ) : null}
        </Row>
    );
};

export const ExportDialogRangeRow = ({
    draft,
    view,
    exporting,
    detectedTail,
    tailNotice,
}: {
    draft: ExportDialogDraftModel;
    view: ExportDialogViewData;
    exporting: boolean;
    detectedTail: DetectedTail | null;
    tailNotice: TailNotice | null;
}): ReactElement => (
    <Row justify="between" gap={3} wrap shrink={false}>
        <RenderRangeChoice draft={draft} view={view} exporting={exporting} />
        <TailControls draft={draft} exporting={exporting} detectedTail={detectedTail} tailNotice={tailNotice} />
    </Row>
);
