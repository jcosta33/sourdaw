import { type ReactElement } from 'react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';

import { MAX_MANUAL_TAIL_SECONDS } from '../../models/ExportSettings';

import { type ExportRange, clampManualTailSeconds } from './exportDialogDraft';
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
    <DawDialogSection tone="warm" title="Export type">
        <Grid cols={3} gap={2}>
            <Button
                variant={draft.mode === 'mixdown' ? 'default' : 'outline'}
                size="sm"
                onClick={() => draft.setMode('mixdown')}
                data-testid="export-mode-mixdown"
                className={
                    draft.mode === 'mixdown'
                        ? 'w-full border-orange-500/30 bg-orange-700/20 text-orange-300 hover:bg-orange-700/30'
                        : 'w-full border-orange-900/40 text-muted-foreground hover:border-orange-500/20 hover:bg-orange-950/20 hover:text-orange-200'
                }
                disabled={exporting}
                style={draft.mode === 'mixdown' ? { boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05)' } : {}}
            >
                Mixdown <span className="ml-1 text-[10px] opacity-60">(Whole loaf)</span>
            </Button>
            <Button
                variant={draft.mode === 'stems' ? 'default' : 'outline'}
                size="sm"
                onClick={() => draft.setMode('stems')}
                data-testid="export-mode-stems"
                className={
                    draft.mode === 'stems'
                        ? 'w-full border-amber-500/30 bg-amber-700/20 text-amber-300 hover:bg-amber-700/30'
                        : 'w-full border-orange-900/40 text-muted-foreground hover:border-amber-500/20 hover:bg-amber-950/20 hover:text-amber-200'
                }
                disabled={exporting}
                style={draft.mode === 'stems' ? { boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05)' } : {}}
            >
                Stems <span className="ml-1 text-[10px] opacity-60">(Slices)</span>
            </Button>
            <Button
                variant={draft.mode === 'render-to-clip' ? 'default' : 'outline'}
                size="sm"
                onClick={() => draft.setMode('render-to-clip')}
                className={
                    draft.mode === 'render-to-clip'
                        ? 'w-full border-amber-500/30 bg-amber-700/20 text-amber-300 hover:bg-amber-700/30'
                        : 'w-full border-orange-900/40 text-muted-foreground hover:border-amber-500/20 hover:bg-amber-950/20 hover:text-amber-200'
                }
                disabled={exporting}
                style={draft.mode === 'render-to-clip' ? { boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05)' } : {}}
            >
                Render to clip <span className="ml-1 text-[10px] opacity-60">(Inline)</span>
            </Button>
        </Grid>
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
    return (
        <label
            className={`flex cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-compact transition-all ${
                active
                    ? 'border-orange-500/30 bg-orange-950/40 text-orange-200'
                    : 'border-border-hairline bg-surface-raised text-muted-foreground hover:border-border hover:text-foreground'
            } ${disabled ? 'cursor-not-allowed opacity-40' : ''}`}
        >
            <input
                type="radio"
                name="export-range"
                value={value}
                checked={active}
                disabled={disabled}
                onChange={() => onChange(value)}
                className="accent-orange-500"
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
    <DawDialogSection tone="warm" title="Render Range">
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
}): ReactElement => (
    <DawDialogSection tone="warm" title="Tail" detail="Extra seconds so reverb/delay can ring out.">
        <Row gap={3}>
            <Row gap={2}>
                <Input
                    type="number"
                    min={0}
                    max={MAX_MANUAL_TAIL_SECONDS}
                    step={0.1}
                    value={draft.autoTail ? '' : draft.tailSeconds}
                    disabled={exporting || draft.autoTail}
                    onChange={(e) => {
                        const next = Number(e.target.value);
                        if (Number.isFinite(next)) {
                            draft.setTailSeconds(clampManualTailSeconds(next));
                        }
                    }}
                    aria-label="Tail seconds"
                    className="h-auto w-20 rounded-md border border-border-hairline bg-surface-well px-2 py-1 text-xs text-foreground disabled:opacity-40"
                />
                <span className="text-dense text-muted-foreground">seconds</span>
            </Row>
            <Row as="label" gap={1.5} className="text-compact text-muted-foreground">
                <DawCompactCheckbox
                    type="checkbox"
                    checked={draft.autoTail}
                    onChange={(e) => draft.setAutoTail(e.target.checked)}
                    disabled={exporting}
                    className="accent-orange-500"
                />
                Auto-detect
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

export const TargetTrackSection = ({
    draft,
    view,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    view: ExportDialogViewData;
    exporting: boolean;
}): ReactElement => (
    <DawDialogSection tone="warm" title="Target Track" detail="Where to place the rendered audio clip.">
        <DawCompactSelect
            value={draft.renderTargetTrackId}
            onChange={(e) => draft.setRenderTargetTrackId(e.target.value)}
            disabled={exporting}
            aria-label="Target track"
            className="w-full rounded-md border border-border-hairline bg-surface-well px-2 py-1.5 text-xs text-foreground"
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
