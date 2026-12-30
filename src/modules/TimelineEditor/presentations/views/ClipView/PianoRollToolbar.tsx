/** The piano roll's one tool row: clip slot, tools, Snap, Scale, Fold, Constrain, zoom and Options. */
import { type FocusEvent, type ReactElement, type ReactNode, type RefObject, useLayoutEffect, useRef } from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';

import { fitPianoRollToolbar } from '../../helpers/fitPianoRollToolbar';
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
    'triggerRef' | 'slidersInOptions' | 'constrainInOptions' | 'foldInOptions'
> & {
    clipSlot: ReactNode;
    optionsRef: PianoRollOptionsProps['triggerRef'];
    tool: PianoRollTool;
    onChooseTool: (tool: PianoRollTool) => void;
    chordType: PianoRollChordType;
    onChordTypeChange: (chordType: PianoRollChordType) => void;
    gridSnap: number;
    onGridSnapChange: (gridSnap: number) => void;
    scaleRoot: number;
    onScaleRootChange: (scaleRoot: number) => void;
    scaleType: string;
    onScaleTypeChange: (scaleType: string) => void;
};

type ScaleLatchProps = {
    label: string;
    name: string;
    testId: string;
    on: boolean;
    onToggle: () => void;
};

function ScaleLatch({ label, name, testId, on, onToggle }: ScaleLatchProps): ReactElement {
    return (
        <LatchButton
            size="sm"
            className="shrink-0"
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
    targetRef: RefObject<HTMLButtonElement | null>;
};

/** A focused control that narrowing takes out of the row hands the focus to Options, where it has gone. */
function useFocusHandOff({ layout, targetRef }: FocusHandOff): (event: FocusEvent<HTMLDivElement>) => void {
    const lastFocusedRef = useRef<HTMLElement | null>(null);

    useLayoutEffect(() => {
        const lastFocused = lastFocusedRef.current;
        if (lastFocused && !lastFocused.isConnected && document.activeElement === document.body) {
            targetRef.current?.focus();
        }
    }, [layout, targetRef]);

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
    });
    const foldInRow = !fit.foldInOptions || props.isFolded;
    const constrainInRow = !fit.constrainInOptions || props.constrainToScale;
    const rememberFocus = useFocusHandOff({
        layout: [fit.slidersInOptions, foldInRow, constrainInRow].join(),
        targetRef: optionsRef,
    });

    return (
        <div ref={rowRef} className="w-full min-w-0 shrink-0" onFocus={rememberFocus}>
            <ClipToolRow slot={clipSlot}>
                <PianoRollToolKeys
                    tool={props.tool}
                    onChooseTool={props.onChooseTool}
                    chordType={props.chordType}
                    onChordTypeChange={props.onChordTypeChange}
                />
                <PianoRollSnapSlot gridSnap={props.gridSnap} onGridSnapChange={props.onGridSnapChange} />
                <Row gap={1} grow className="min-w-0">
                    <PianoRollScaleSlot
                        scaleRoot={props.scaleRoot}
                        onScaleRootChange={props.onScaleRootChange}
                        scaleType={props.scaleType}
                        onScaleTypeChange={props.onScaleTypeChange}
                    />
                    {foldInRow ? (
                        <ScaleLatch
                            label="Fold"
                            name="Toggle fold to scale"
                            testId="toolbar-fold-to-scale"
                            on={props.isFolded}
                            onToggle={props.onToggleFolded}
                        />
                    ) : null}
                    {constrainInRow ? (
                        <ScaleLatch
                            label="Constrain"
                            name="Constrain notes to scale"
                            testId="toolbar-constrain"
                            on={props.constrainToScale}
                            onToggle={props.onToggleConstrainToScale}
                        />
                    ) : null}
                </Row>
                {fit.slidersInOptions ? null : <RowZoomSliders {...props} />}
                <PianoRollOptions {...props} {...fit} triggerRef={optionsRef} />
            </ClipToolRow>
        </div>
    );
}
