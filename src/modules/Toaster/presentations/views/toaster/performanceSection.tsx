import { type ReactElement } from 'react';

import { Cpu, Play, Send, Square } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { Grid, Row, Stack } from '#/components/layout';

import { type NoteRepeatRate } from '../../../useCases/noteRepeat';
import { setToasterKitParam } from '../../../useCases/toasterParamBridge/setToasterKitParam';
import { PadGrid } from '../../components/PadGrid';
import { MasterKnob } from '../MasterKnob';

import { Knob, SectionCard, SixteenLevelsTargetSelect } from './panelControls';
import { type ToasterPanelModel } from './useToasterPanel';

type PanelSectionProps = { panel: ToasterPanelModel };

function SixteenLevelsControl({ panel }: PanelSectionProps): ReactElement {
    return (
        <Row align="center" gap={1.5}>
            <DawPluginToggle
                pressed={panel.is16Levels}
                tone="peach"
                size="xs"
                onClick={panel.onToggle16Levels}
                aria-label="16 Levels mode"
            >
                16 Levels
            </DawPluginToggle>
            {panel.is16Levels ? (
                <SixteenLevelsTargetSelect
                    value={panel.effectiveTarget}
                    capabilities={panel.capabilities}
                    onChange={panel.setSixteenLevelsTarget}
                />
            ) : null}
        </Row>
    );
}

function RepeatControl({ panel }: PanelSectionProps): ReactElement {
    return (
        <Row align="center" gap={1.5}>
            <DawPluginToggle
                pressed={panel.isRepeatActive}
                tone="amber"
                size="xs"
                onClick={panel.onToggleRepeat}
                aria-label="Note repeat mode"
            >
                Repeat
            </DawPluginToggle>
            {panel.isRepeatActive ? (
                <DawCompactSelect
                    size="micro"
                    value={panel.repeatRate}
                    onChange={(event) => panel.setRepeatRate(event.target.value as NoteRepeatRate)}
                    aria-label="Note repeat rate"
                >
                    <option value="1/4">1/4</option>
                    <option value="1/8">1/8</option>
                    <option value="1/16">1/16</option>
                    <option value="1/32">1/32</option>
                    <option value="1/4t">1/4T</option>
                    <option value="1/8t">1/8T</option>
                    <option value="1/16t">1/16T</option>
                    <option value="1/32t">1/32T</option>
                </DawCompactSelect>
            ) : null}
        </Row>
    );
}

function PadBayCard({ panel }: PanelSectionProps): ReactElement {
    const kit = panel.state.kit;
    return (
        <SectionCard title="Pad bay">
            <Row justify="between" wrap gap={2}>
                <SixteenLevelsControl panel={panel} />
                <RepeatControl panel={panel} />
            </Row>
            <PadGrid
                pads={kit.pads}
                selectedIndex={panel.state.selectedPadIndex}
                onSelectPad={panel.onSelectPad}
                onTriggerPad={panel.onTriggerPad}
                sixteenLevelsTarget={panel.is16Levels ? panel.effectiveTarget : null}
                targetPadName={panel.selectedPad?.name}
                onReleasePad={panel.onReleasePad}
            />
        </SectionCard>
    );
}

function TransportActions({ panel }: PanelSectionProps): ReactElement {
    const isPlaying = panel.state.isPlaying;
    return (
        <Row wrap gap={2}>
            <DawPluginChip
                active={isPlaying}
                disabled={!panel.isGrooveAvailable}
                tone="peach"
                size="sm"
                onClick={panel.onTogglePlay}
            >
                {isPlaying ? <Square className="size-3.5" /> : <Play className="size-3.5" />}
                {isPlaying ? 'Stop' : 'Play'}
            </DawPluginChip>
            <DawPluginChip
                type="button"
                disabled={!panel.isGrooveAvailable}
                tone="peach"
                size="sm"
                onClick={panel.onBakeToTimeline}
            >
                <Send className="size-3.5" />
                To timeline
            </DawPluginChip>
        </Row>
    );
}

function PatternChooser({ panel }: PanelSectionProps): ReactElement {
    const kit = panel.state.kit;
    return (
        <Row align="center" wrap gap={1} role="group" aria-label="Active pattern">
            <span className="text-[10px] text-muted-foreground">Pattern</span>
            {kit.patterns.length > 1 ? (
                kit.patterns.map((pattern) => (
                    <DawPluginChip
                        key={pattern.id}
                        active={pattern.id === kit.activePatternId}
                        tone="peach"
                        size="sm"
                        aria-pressed={pattern.id === kit.activePatternId}
                        onClick={() => panel.onSelectPattern(pattern.id)}
                    >
                        {pattern.name}
                    </DawPluginChip>
                ))
            ) : (
                <span className="text-[10px] text-foreground">{panel.activePattern?.name ?? 'A1'}</span>
            )}
        </Row>
    );
}

function TransportCard({ panel }: PanelSectionProps): ReactElement {
    return (
        <SectionCard title="Transport" detail="Keep the rhythm tools tight and ready.">
            <TransportActions panel={panel} />
            <PatternChooser panel={panel} />
            <DawInlineHint>
                Play sounds the pattern live only. To timeline writes it to the arrangement for export and native
                playback.
            </DawInlineHint>
            {panel.bakeNotice ? (
                <div role="alert" className="text-[9px] text-destructive">
                    {panel.bakeNotice}
                </div>
            ) : null}
            <div role="status" className="text-[9px] leading-4 text-muted-foreground">
                {panel.grooveStatusMessage}
            </div>
            <DawPluginLed tone="peach" className="flex items-center gap-1">
                <Cpu className="size-3" />
                {panel.state.activeVoices} voices
            </DawPluginLed>
        </SectionCard>
    );
}

function MacrosCard({ panel }: PanelSectionProps): ReactElement {
    const kit = panel.state.kit;
    return (
        <SectionCard title="Macros" detail="Master motion and room stay within reach." className="@[42rem]:flex-1">
            <Grid cols={3} gapX={2} gapY={3} className="@[42rem]:flex-1">
                <Knob
                    value={kit.swing}
                    onChange={(value) => setToasterKitParam(panel.deviceId, 'swing', value)}
                    label="Swing"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    readout={`${Math.round(kit.swing * 100)}%`}
                />
                <MasterKnob deviceId={panel.deviceId} value={kit.masterGain} />
                <Knob
                    value={kit.reverbMix}
                    onChange={(value) => setToasterKitParam(panel.deviceId, 'reverbMix', value)}
                    label="Space"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.15}
                    readout={`${Math.round(kit.reverbMix * 100)}%`}
                />
                <Knob
                    value={kit.delayMix}
                    onChange={(value) => setToasterKitParam(panel.deviceId, 'delayMix', value)}
                    label="Spray"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    readout={`${Math.round(kit.delayMix * 100)}%`}
                />
                <Knob
                    value={kit.lofiBits}
                    onChange={(value) => setToasterKitParam(panel.deviceId, 'lofiBits', value)}
                    label="Bits"
                    min={4}
                    max={16}
                    step={1}
                    defaultValue={16}
                    readout={`${kit.lofiBits.toFixed(0)} bit`}
                />
                <Knob
                    value={kit.lofiMix}
                    onChange={(value) => setToasterKitParam(panel.deviceId, 'lofiMix', value)}
                    label="Dust"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    readout={`${Math.round(kit.lofiMix * 100)}%`}
                />
            </Grid>
        </SectionCard>
    );
}

export const PerformanceRow = ({ panel }: PanelSectionProps): ReactElement => (
    <div
        data-testid="toaster-performance-row"
        className="grid gap-3 @[42rem]:grid-cols-[minmax(19rem,26rem)_minmax(0,1fr)]"
    >
        <PadBayCard panel={panel} />
        <Stack gap={3} className="toaster-window min-w-0 p-3">
            <TransportCard panel={panel} />
            <MacrosCard panel={panel} />
        </Stack>
    </div>
);
