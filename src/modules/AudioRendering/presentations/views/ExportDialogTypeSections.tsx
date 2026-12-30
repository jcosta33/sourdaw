import { type ReactElement } from 'react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { MAX_MANUAL_TAIL_SECONDS } from '../../models/ExportSettings';
import { AUDIO_EXPORT_LABELS } from '../../useCases/audioExportLabels';

import { type ExportRange } from './exportDialogDraft';
import { AutoDetectedTailLabel } from './ExportDialogTailLabel';
import { getLoopRangeLabel, getMarqueeRangeLabel } from './exportDialogText';
import { type ExportDialogViewData } from './exportDialogViewData';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

export const ExportTypeSection = ({
    draft,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
}): ReactElement => (
    <DawDialogSection title="Export type">
        <DawKeySlot fullWidth>
            <Button
                variant="segment"
                size="sm"
                aria-pressed={draft.mode === 'mixdown'}
                onClick={() => draft.setMode('mixdown')}
                data-testid="export-mode-mixdown"
                disabled={exporting}
            >
                {AUDIO_EXPORT_LABELS.mixdown}{' '}
                <span className="ml-1 text-[11px]">{AUDIO_EXPORT_LABELS.mixdownDetail}</span>
            </Button>
            <Button
                variant="segment"
                size="sm"
                aria-pressed={draft.mode === 'stems'}
                onClick={() => draft.setMode('stems')}
                data-testid="export-mode-stems"
                disabled={exporting}
            >
                Stems <span className="ml-1 text-[11px]">(Slices)</span>
            </Button>
            <Button
                variant="segment"
                size="sm"
                aria-pressed={draft.mode === 'render-to-clip'}
                onClick={() => draft.setMode('render-to-clip')}
                disabled={exporting}
            >
                Render to clip <span className="ml-1 text-[11px]">(Inline)</span>
            </Button>
        </DawKeySlot>
    </DawDialogSection>
);

type RangeRadioProps = {
    label: string;
    value: ExportRange;
    activeValue: ExportRange;
    disabled: boolean;
    onChange: (value: ExportRange) => void;
};

const RangeRadio = ({ label, value, activeValue, disabled, onChange }: RangeRadioProps): ReactElement => {
    const active = activeValue === value;

    let stateClassName = 'cursor-pointer text-text-primary hover:bg-choice-fill-hover';
    if (active) {
        stateClassName = cn('cursor-pointer', PICK_ONE_ROW_CLASS_NAMES.selected);
    }
    // Not now: the label goes quiet at full strength, and the chosen row keeps its flat fill.
    if (disabled && active) {
        stateClassName = cn(
            PICK_ONE_ROW_CLASS_NAMES.selected,
            'daw-quiet-chosen cursor-not-allowed text-(--quiet-label)'
        );
    } else if (disabled) {
        stateClassName = 'cursor-not-allowed text-label-unavailable';
    }

    return (
        <label
            className={cn(
                'flex items-center gap-2 rounded-md px-[9px] py-[7px] text-compact transition-all',
                FORCED_EDGE_CLASS_NAME,
                stateClassName
            )}
        >
            <DawCompactCheckbox
                type="radio"
                name="export-range"
                value={value}
                checked={active}
                disabled={disabled}
                onChange={() => onChange(value)}
            />
            {label}
        </label>
    );
};

export const RenderRangeSection = ({
    draft,
    view,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    view: ExportDialogViewData;
    exporting: boolean;
}): ReactElement => (
    <DawDialogSection title="Render Range">
        <Stack gap={1.5} role="radiogroup" aria-label="Render range">
            <RangeRadio
                label="Whole project"
                value="project"
                activeValue={draft.range}
                onChange={draft.setRange}
                disabled={exporting}
            />
            <RangeRadio
                label={getLoopRangeLabel({
                    loopAvailable: view.loopAvailable,
                    loopStart: view.loopStart,
                    loopEnd: view.loopEnd,
                })}
                value="loop"
                activeValue={draft.range}
                onChange={draft.setRange}
                disabled={exporting || !view.loopAvailable}
            />
            <RangeRadio
                label={getMarqueeRangeLabel(view.marqueeSelection)}
                value="marquee"
                activeValue={draft.range}
                onChange={draft.setRange}
                disabled={exporting || !view.marqueeAvailable}
            />
        </Stack>
    </DawDialogSection>
);

export const TailSection = ({
    draft,
    view,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    view: ExportDialogViewData;
    exporting: boolean;
}): ReactElement => {
    const optionNameClassName = exporting ? 'text-label-unavailable' : undefined;
    return (
        <DawDialogSection title="Tail" detail="Extra seconds so reverb/delay can ring out.">
            <Row gap={3}>
                <Row gap={2}>
                    <DawCompactInput
                        type="number"
                        min={0}
                        max={MAX_MANUAL_TAIL_SECONDS}
                        step={0.1}
                        value={draft.autoTail ? '' : draft.tailSeconds}
                        disabled={exporting || draft.autoTail}
                        onChange={(e) => {
                            const next = Number(e.target.value);
                            if (Number.isFinite(next)) {
                                draft.setTailSeconds(Math.max(0, Math.min(MAX_MANUAL_TAIL_SECONDS, next)));
                            }
                        }}
                        aria-label="Tail seconds"
                        className="w-20"
                    />
                    <span className="text-dense text-muted-foreground">seconds</span>
                </Row>
                <Row as="label" gap={1.5} className="text-compact text-muted-foreground">
                    <DawCompactCheckbox
                        type="checkbox"
                        checked={draft.autoTail}
                        onChange={(e) => draft.setAutoTail(e.target.checked)}
                        disabled={exporting}
                    />
                    <span className={optionNameClassName}>Auto-detect</span>
                </Row>
                {draft.autoTail ? (
                    <AutoDetectedTailLabel
                        honorMuted={draft.mode !== 'stems'}
                        tracks={view.tracks}
                        soloMode={view.soloMode}
                        automationLanes={view.automationLanes}
                    />
                ) : null}
            </Row>
        </DawDialogSection>
    );
};

export const TargetTrackSection = ({
    draft,
    view,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    view: ExportDialogViewData;
    exporting: boolean;
}): ReactElement => (
    <DawDialogSection title="Target Track" detail="Where to place the rendered audio clip.">
        <DawCompactSelect
            value={draft.renderTargetTrackId}
            onChange={(e) => draft.setRenderTargetTrackId(e.target.value)}
            disabled={exporting}
            aria-label="Target track"
            size="md"
            className="w-full"
        >
            <option value="new">New audio track</option>
            {view.audioTracks.map((t) => (
                <option key={t.id} value={t.id}>
                    {t.name || t.id}
                </option>
            ))}
        </DawCompactSelect>
    </DawDialogSection>
);
