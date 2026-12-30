/** The piano roll's one tool row: clip slot, tools, Snap, Scale, Fold, Constrain, zoom and Options. */
import { type FocusEvent, type ReactElement, type ReactNode, type RefObject, useLayoutEffect, useRef } from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';

import { fitPianoRollToolbar, TOOL_ROW_PART_WIDTH } from '../../helpers/fitPianoRollToolbar';
import { type PianoRollChordType } from '../../hooks/pianoRollInteractions/interactionModel';
import { useElementWidth } from '../../hooks/useElementWidth';

import { ClipToolRow } from './ClipToolRow';
import { PianoRollOptions, type PianoRollOptionsProps } from './toolbar/PianoRollOptions';
import { PianoRollScaleSlot } from './toolbar/PianoRollScaleSlot';
import { PianoRollSnapSlot } from './toolbar/PianoRollSnapSlot';
import { HorizontalZoomIcon, VerticalZoomIcon } from './toolbar/PianoRollToolIcons';
import { type PianoRollTool, PianoRollToolKeys } from './toolbar/PianoRollToolKeys';
import { type PianoRollZoomProps, PianoRollZoomSlider } from './toolbar/PianoRollZoomSlider';

/** Until the row is measured it is taken to be wide enough for everything. */
const UNMEASURED_WIDTH = 1280;

type PianoRollToolbarProps = Omit<
    PianoRollOptionsProps,
    'triggerRef' | 'slidersInOptions' | 'constrainInOptions' | 'foldInOptions' | 'scaleInOptions' | 'snapInOptions'
> & {
    clipSlot: ReactNode;
    optionsRef: PianoRollOptionsProps['triggerRef'];
    tool: PianoRollTool;
    onChooseTool: (tool: PianoRollTool) => void;
    chordType: PianoRollChordType;
    onChordTypeChange: (chordType: PianoRollChordType) => void;
};

type ScaleLatchProps = {
    label: string;
    name: string;
    testId: string;
    on: boolean;
    onToggle: () => void;
    width: number;
};

function ScaleLatch({ label, name, testId, on, onToggle, width }: ScaleLatchProps): ReactElement {
    return (
        <LatchButton
            size="sm"
            className="shrink-0"
            style={{ width }}
            active={on}
            aria-pressed={on}
            aria-label={name}
            onClick={onToggle}
            data-testid={testId}
        >
            {label}
        </LatchButton>
    );
}

function RowZoomSliders(props: PianoRollZoomProps): ReactElement {
    return (
        <Row gap={2.5} shrink={false} className="text-text-tertiary">
            <Row gap={1} title="Horizontal zoom" data-testid="toolbar-zoom">
                <HorizontalZoomIcon />
                <PianoRollZoomSlider {...props} axis="horizontal" className="w-12" />
            </Row>
            <Row gap={1} title="Vertical zoom" data-testid="toolbar-vertical-zoom">
                <VerticalZoomIcon />
                <PianoRollZoomSlider {...props} axis="vertical" className="w-12" />
            </Row>
        </Row>
    );
}

type FocusHandOff = {
    /** Changes whenever a control joins or leaves the row. */
    layout: string;
    optionsRef: RefObject<HTMLButtonElement | null>;
    rowRef: RefObject<HTMLDivElement | null>;
};

/**
 * A focused control that a change of width takes away hands the focus on: a tool to the key that now stands
 * for the chosen tool, anything else to Options, where it has gone.
 */
function useFocusHandOff({ layout, optionsRef, rowRef }: FocusHandOff): (event: FocusEvent<HTMLDivElement>) => void {
    const lastFocusedRef = useRef<HTMLElement | null>(null);

    useLayoutEffect(() => {
        const lastFocused = lastFocusedRef.current;
        if (!lastFocused || lastFocused.isConnected || document.activeElement !== document.body) {
            return;
        }
        if (lastFocused.dataset.toolControl === undefined) {
            optionsRef.current?.focus();
            return;
        }
        // The folded key, or the chosen one of the five: the others are not Tab stops.
        rowRef.current?.querySelector<HTMLElement>('[data-tool-control]:not([tabindex="-1"])')?.focus();
    }, [layout, optionsRef, rowRef]);

    return (event) => {
        lastFocusedRef.current = event.target;
    };
}

export function PianoRollToolbar({ clipSlot, optionsRef, ...props }: PianoRollToolbarProps): ReactElement {
    const rowRef = useRef<HTMLDivElement>(null);
    const rowWidth = useElementWidth(rowRef, UNMEASURED_WIDTH);
    const fit = fitPianoRollToolbar({
        rowWidth,
        showsChordType: props.tool === 'chord',
        constrainOn: props.constrainToScale,
        foldOn: props.isFolded,
    });
    const rememberFocus = useFocusHandOff({
        layout: [
            fit.toolsFolded,
            fit.slidersInOptions,
            fit.snapInOptions,
            fit.scaleInOptions,
            fit.foldInRow,
            fit.constrainInRow,
        ].join(),
        optionsRef,
        rowRef,
    });

    return (
        <div ref={rowRef} className="w-full min-w-0 shrink-0" onFocus={rememberFocus}>
            <ClipToolRow slot={clipSlot}>
                <PianoRollToolKeys
                    folded={fit.toolsFolded}
                    tool={props.tool}
                    onChooseTool={props.onChooseTool}
                    chordType={props.chordType}
                    onChordTypeChange={props.onChordTypeChange}
                />
                {fit.snapInOptions ? null : (
                    <PianoRollSnapSlot gridSnap={props.gridSnap} onGridSnapChange={props.onGridSnapChange} />
                )}
                {/* Never narrower than its parts, so the clip slot is what gives way. */}
                {fit.scaleGroupWidth > 0 ? (
                    <Row gap={1} style={{ flex: `1 0 ${fit.scaleGroupWidth}px` }}>
                        {fit.scaleInOptions ? null : (
                            <PianoRollScaleSlot
                                scaleRoot={props.scaleRoot}
                                onScaleRootChange={props.onScaleRootChange}
                                scaleType={props.scaleType}
                                onScaleTypeChange={props.onScaleTypeChange}
                            />
                        )}
                        {fit.foldInRow ? (
                            <ScaleLatch
                                label="Fold"
                                name="Toggle fold to scale"
                                testId="toolbar-fold-to-scale"
                                on={props.isFolded}
                                onToggle={props.onToggleFolded}
                                width={TOOL_ROW_PART_WIDTH.fold}
                            />
                        ) : null}
                        {fit.constrainInRow ? (
                            <ScaleLatch
                                label="Constrain"
                                name="Constrain notes to scale"
                                testId="toolbar-constrain"
                                on={props.constrainToScale}
                                onToggle={props.onToggleConstrainToScale}
                                width={TOOL_ROW_PART_WIDTH.constrain}
                            />
                        ) : null}
                    </Row>
                ) : null}
                {fit.slidersInOptions ? null : <RowZoomSliders {...props} />}
                <PianoRollOptions {...props} {...fit} triggerRef={optionsRef} />
            </ClipToolRow>
        </div>
    );
}
