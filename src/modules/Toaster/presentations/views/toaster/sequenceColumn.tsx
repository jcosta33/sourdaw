import { type ReactElement } from 'react';

import { Play, Square } from 'lucide-react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { PadMixer } from '../../components/PadMixer';
import { useToasterPlayhead } from '../../hooks/useToasterPlayhead';

import { FillHoldButton } from './FillHoldButton';
import { KitShelf } from './kitShelf';
import { PatternPicker } from './patternPicker';
import { PatternWell } from './patternWell';
import { RecessFrame } from './recessFrame';
import { getSequenceBoxId, getViewTabPrefix } from './sequenceBoxId';
import { type ToasterPanelModel } from './useToasterPanel';

type PanelSectionProps = { panel: ToasterPanelModel };

const LIVE_ONLY_HINT =
    'Play sounds the pattern live only. To timeline writes it to the arrangement for export and native playback.';

// The panel widths that leave a message less than about 200px beside the keys: stacked under the pads, and beside
// them from 936px. There it takes a row of its own, and the readout takes over its spare room.
const MESSAGE_ROW_CLASS_NAME =
    '@max-[600px]:order-last @max-[600px]:basis-full @min-[936px]:@max-[1014px]:order-last @min-[936px]:@max-[1014px]:basis-full';
const BESIDE_MESSAGE_ROW_CLASS_NAME = '@max-[600px]:ml-auto @min-[936px]:@max-[1014px]:ml-auto';

// The playhead moves on every step, so only this readout and the grid subscribe to it.
function StepReadout({
    deviceId,
    stepCount,
    hasMessage,
}: {
    deviceId: string;
    stepCount: number;
    hasMessage: boolean;
}): ReactElement {
    const currentStep = useToasterPlayhead(deviceId);
    const isInPattern = currentStep >= 0 && currentStep < stepCount;
    return (
        // In a narrow window the readout takes the row's spare room, so it and To timeline end on the shared edge.
        <Row
            align="baseline"
            className={cn(
                'shrink-0 gap-1.5 @max-[384px]:ml-auto @min-[384px]:mr-1.5',
                hasMessage && BESIDE_MESSAGE_ROW_CLASS_NAME
            )}
            data-testid="toaster-step-readout"
        >
            <span className="text-[11px] text-text-tertiary">Step</span>
            <span className="w-[18px] text-right font-mono text-xs text-(--color-screen-lit) tabular-nums">
                {isInPattern ? currentStep + 1 : '—'}
            </span>
        </Row>
    );
}

/**
 * Bake, groove and morph problems share one line in the tool row. Where the keys leave it little room it takes a
 * row of its own, and what is below moves down.
 */
function MessageLine({ message }: { message: string }): ReactElement {
    // In a narrow window an empty line gives its gap up to the keys.
    return (
        <div className={cn('min-w-0 flex-1', message === '' ? '@max-[384px]:hidden' : MESSAGE_ROW_CLASS_NAME)}>
            {message === '' ? null : (
                <p role="alert" className="text-[11px] leading-[13px] break-words text-state-danger">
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
    // A fixed order by kind. A morph message stays until the next morph action, so it goes last.
    const message = [panel.bakeNotice, panel.grooveProblem, panel.morphFailure].filter(Boolean).join(' ');
    return (
        <Row align="center" className="min-h-7 flex-wrap gap-2 @min-[384px]:gap-2.5">
            <Button
                type="button"
                size="panel"
                // Its label already says whether it is playing.
                lamp={false}
                aria-pressed={isPlaying}
                disabled={!panel.canTogglePlay}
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
            <FillHoldButton key={panel.deviceId} deviceId={panel.deviceId} />
            <PatternPicker panel={panel} />
            <MessageLine message={message} />
            <StepReadout deviceId={panel.deviceId} stepCount={stepCount} hasMessage={message !== ''} />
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

function NoPadsMessage(): ReactElement {
    return (
        <Row justify="center" className="h-full text-center">
            <Stack gap={2}>
                <div className="text-xs font-[450] text-text-primary">This kit has no pads</div>
                <div className="text-[11px] text-text-tertiary">Choose one from Kits to get playing.</div>
            </Stack>
        </Row>
    );
}

function SequenceBox({ panel }: PanelSectionProps): ReactElement {
    if (panel.isKitsOpen) {
        return <KitShelf panel={panel} />;
    }
    if (!panel.selectedPad) {
        return <NoPadsMessage />;
    }
    if (panel.view === 'Mixer') {
        return (
            <RecessFrame>
                <div data-pad-mixer="" className="h-full overflow-auto rounded-sm bg-(--color-screen) pt-3 pb-2.5">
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

/** With no pads there is nothing to sequence: the column is only the box, without its tools and views. */
export const SequenceColumn = ({ panel }: PanelSectionProps): ReactElement => {
    const hasPads = panel.selectedPad !== undefined;
    const isTabPanel = hasPads && !panel.isKitsOpen;
    return (
        <section
            aria-label={hasPads ? 'Sequence' : undefined}
            className={cn('flex min-w-0 flex-1 flex-col gap-2.5', !hasPads && 'min-h-0')}
        >
            {hasPads ? <SequenceTools panel={panel} /> : null}
            {/* The box's content fills it and scrolls inside it, so a long pattern never grows the panel. */}
            <div
                id={getSequenceBoxId(panel.deviceId)}
                role={isTabPanel ? 'tabpanel' : undefined}
                aria-labelledby={isTabPanel ? getDawTabId(getViewTabPrefix(panel.deviceId), panel.view) : undefined}
                className={cn('relative flex-1', hasPads ? 'min-h-[406px]' : 'min-h-0')}
            >
                <div className="absolute inset-0">
                    <SequenceBox panel={panel} />
                </div>
            </div>
        </section>
    );
};
