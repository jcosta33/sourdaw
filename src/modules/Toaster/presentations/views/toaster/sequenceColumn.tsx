import { type ReactElement } from 'react';

import { Play, Square } from 'lucide-react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { PadMixer } from '../../components/PadMixer';
import { useToasterPlayhead } from '../../hooks/useToasterPlayhead';

import { KitShelf } from './kitShelf';
import { PatternPicker } from './patternPicker';
import { PatternWell } from './patternWell';
import { RecessFrame } from './recessFrame';
import { getSequenceBoxId, getViewTabPrefix } from './sequenceBoxId';
import { type ToasterPanelModel } from './useToasterPanel';

type PanelSectionProps = { panel: ToasterPanelModel };

const LIVE_ONLY_HINT =
    'Play sounds the pattern live only. To timeline writes it to the arrangement for export and native playback.';

// The playhead moves on every step, so only this readout and the grid subscribe to it.
function StepReadout({ deviceId, stepCount }: { deviceId: string; stepCount: number }): ReactElement {
    const currentStep = useToasterPlayhead(deviceId);
    const isInPattern = currentStep >= 0 && currentStep < stepCount;
    return (
        // In a narrow window the readout takes the row's spare room, so it and To timeline end on the shared edge.
        <Row
            align="baseline"
            className="shrink-0 gap-1.5 @max-[384px]:ml-auto @min-[384px]:mr-1.5"
            data-testid="toaster-step-readout"
        >
            <span className="text-[11px] text-text-tertiary">Step</span>
            <span className="w-[18px] text-right font-mono text-xs text-text-primary tabular-nums">
                {isInPattern ? currentStep + 1 : '—'}
            </span>
        </Row>
    );
}

/** Bake, groove and morph problems share one line in the tool row, so nothing below them moves. */
function MessageLine({ panel }: PanelSectionProps): ReactElement {
    const message = [panel.morphFailure, panel.grooveProblem, panel.bakeNotice].filter(Boolean).join(' ');
    // In a narrow window an empty line gives its gap up to the keys, and a message takes a row of its own.
    return (
        <div
            className={cn(
                'min-w-0 flex-1',
                message === '' ? '@max-[384px]:hidden' : '@max-[384px]:order-last @max-[384px]:basis-full'
            )}
        >
            {message === '' ? null : (
                <p role="alert" className="truncate text-[11px] text-state-danger" title={message}>
                    {message}
                </p>
            )}
        </div>
    );
}

function SequenceTools({ panel }: PanelSectionProps): ReactElement {
    const isPlaying = panel.state.isPlaying;
    const pattern = panel.activePattern;
    const stepCount = pattern ? pattern.stepsPerBar * pattern.bars : 0;
    return (
        <Row align="center" className="min-h-7 flex-wrap gap-2 @min-[384px]:gap-2.5">
            <Button
                type="button"
                size="panel"
                // Its label already says whether it is playing.
                lamp={false}
                aria-pressed={isPlaying}
                disabled={!panel.isGrooveAvailable}
                title={LIVE_ONLY_HINT}
                onClick={panel.onTogglePlay}
            >
                {isPlaying ? (
                    <Square aria-hidden="true" className="size-2.5 fill-current" />
                ) : (
                    <Play aria-hidden="true" className="size-2.5 fill-current" />
                )}
                {isPlaying ? 'Stop' : 'Play'}
            </Button>
            <PatternPicker panel={panel} />
            <MessageLine panel={panel} />
            <StepReadout deviceId={panel.deviceId} stepCount={stepCount} />
            <Button
                type="button"
                size="panel"
                disabled={!panel.isGrooveAvailable}
                title={LIVE_ONLY_HINT}
                onClick={panel.onBakeToTimeline}
            >
                To timeline
            </Button>
        </Row>
    );
}

function SequenceBox({ panel }: PanelSectionProps): ReactElement {
    if (panel.isKitsOpen) {
        return <KitShelf panel={panel} />;
    }
    if (panel.view === 'Mixer') {
        return (
            <RecessFrame>
                <div
                    data-pad-mixer=""
                    className="h-full overflow-auto rounded-sm bg-(--color-recess-floor) pt-3 pb-2.5"
                >
                    <PadMixer
                        pads={panel.state.kit.pads}
                        selectedIndex={panel.state.selectedPadIndex}
                        onSelectPad={panel.onSelectPad}
                        onPadParam={panel.onPadParam}
                    />
                </div>
            </RecessFrame>
        );
    }
    return <PatternWell panel={panel} />;
}

export const SequenceColumn = ({ panel }: PanelSectionProps): ReactElement => (
    <section aria-label="Sequence" className="flex min-w-0 flex-1 flex-col gap-2.5">
        <SequenceTools panel={panel} />
        {/* The box's content fills it and scrolls inside it, so a long pattern never grows the panel. */}
        <div
            id={getSequenceBoxId(panel.deviceId)}
            role={panel.isKitsOpen ? undefined : 'tabpanel'}
            aria-labelledby={panel.isKitsOpen ? undefined : getDawTabId(getViewTabPrefix(panel.deviceId), panel.view)}
            className="relative min-h-[406px] flex-1"
        >
            <div className="absolute inset-0">
                <SequenceBox panel={panel} />
            </div>
        </div>
    </section>
);
