/** The piano roll's one tool row: clip slot, tools, Snap, Scale, Fold, Constrain, zoom and Options. */
import {
    type CSSProperties,
    type FocusEvent,
    type KeyboardEvent,
    type ReactElement,
    type ReactNode,
    type RefObject,
    useLayoutEffect,
    useRef,
} from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';

import { fitPianoRollToolbar, type PianoRollToolbarFit, TOOL_ROW_PART_WIDTH } from '../../helpers/fitPianoRollToolbar';
import { type PianoRollChordType } from '../../hooks/pianoRollInteractions/interactionModel';
import { useElementWidth } from '../../hooks/useElementWidth';

import { ClipToolRow } from './ClipToolRow';
import { PianoRollOptions, type PianoRollOptionsProps } from './toolbar/PianoRollOptions';
import { PianoRollScaleSlot, type PianoRollScaleSlotProps } from './toolbar/PianoRollScaleSlot';
import { PianoRollSnapSlot } from './toolbar/PianoRollSnapSlot';
import { HorizontalZoomIcon, VerticalZoomIcon } from './toolbar/PianoRollToolIcons';
import { type PianoRollTool, PianoRollToolKeys } from './toolbar/PianoRollToolKeys';
import { type PianoRollZoomProps, PianoRollZoomSlider } from './toolbar/PianoRollZoomSlider';

/** Until the row is measured it is taken to be wide enough for everything. */
const UNMEASURED_WIDTH = 1280;

type PianoRollToolbarProps = Omit<
    PianoRollOptionsProps,
    | 'triggerRef'
    | 'slidersInOptions'
    | 'constrainInOptions'
    | 'foldInOptions'
    | 'scaleInOptions'
    | 'snapInOptions'
    | 'optionsAsIcon'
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

type ScaleGroupProps = PianoRollScaleSlotProps &
    PianoRollToolbarFit &
    Pick<PianoRollToolbarProps, 'isFolded' | 'onToggleFolded' | 'constrainToScale' | 'onToggleConstrainToScale'>;

/** Scale, Fold and Constrain, as many as the row holds. Never narrower than them, so the clip slot gives way. */
function ScaleGroup(props: ScaleGroupProps): ReactElement {
    return (
        <Row gap={1} style={{ flex: `1 0 ${props.scaleGroupWidth}px` }}>
            {props.scaleInOptions ? null : (
                <PianoRollScaleSlot
                    scaleRoot={props.scaleRoot}
                    onScaleRootChange={props.onScaleRootChange}
                    scaleType={props.scaleType}
                    onScaleTypeChange={props.onScaleTypeChange}
                    maxWidth={props.scaleMaxWidth}
                />
            )}
            {props.foldInRow ? (
                <ScaleLatch
                    label="Fold"
                    name="Toggle fold to scale"
                    testId="toolbar-fold-to-scale"
                    on={props.isFolded}
                    onToggle={props.onToggleFolded}
                    width={TOOL_ROW_PART_WIDTH.fold}
                />
            ) : null}
            {props.constrainInRow ? (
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
    );
}

type FocusHandOff = {
    /** Changes whenever a control joins or leaves the row. */
    layout: string;
    optionsRef: RefObject<HTMLButtonElement | null>;
    rowRef: RefObject<HTMLDivElement | null>;
};

type RowFocusHandlers = {
    onFocus: (event: FocusEvent<HTMLDivElement>) => void;
    onBlur: (event: FocusEvent<HTMLDivElement>) => void;
    onPointerDown: () => void;
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    onKeyUp: (event: KeyboardEvent<HTMLDivElement>) => void;
};

const FOCUS_KEYS = new Set(['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);

/**
 * A focused control that a change of width takes away hands the focus on: a tool to the key that now stands
 * for the chosen tool, anything else to Options, where it has gone. A change the pointer made hands nothing
 * on, so that the next Space plays and does not press whatever took the focus.
 */
function useFocusHandOff({ layout, optionsRef, rowRef }: FocusHandOff): RowFocusHandlers {
    const lastFocusedRef = useRef<HTMLElement | null>(null);
    const byPointerRef = useRef(false);

    useLayoutEffect(() => {
        const lastFocused = lastFocusedRef.current;
        const lost = lastFocused && !lastFocused.isConnected && document.activeElement === document.body;
        if (!lost || byPointerRef.current) {
            return;
        }
        if (lastFocused.dataset.toolControl === undefined) {
            optionsRef.current?.focus();
            return;
        }
        // The folded key, or the chosen one of the five: the others are not Tab stops.
        rowRef.current?.querySelector<HTMLElement>('[data-tool-control]:not([tabindex="-1"])')?.focus();
    }, [layout, optionsRef, rowRef]);

    // Only the keys that move the focus: Space or a shortcut after a click leaves it the pointer's.
    const movedByKey = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (FOCUS_KEYS.has(event.key)) {
            byPointerRef.current = false;
        }
    };
    return {
        // What is focused in the Options list is no control of the row.
        onFocus: (event) => {
            lastFocusedRef.current = event.target.closest('[data-toolbar-options]') ? null : event.target;
        },
        // Focus that leaves a control which stays is forgotten; a control taken away is not.
        onBlur: (event) => {
            if (event.target.isConnected) {
                lastFocusedRef.current = null;
            }
        },
        onPointerDown: () => {
            byPointerRef.current = true;
        },
        onKeyDown: movedByKey,
        // Tab's key up is what reaches the row when the keys bring the focus in from outside it.
        onKeyUp: movedByKey,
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
    const focusHandlers = useFocusHandOff({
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

    const rowStyle: CSSProperties & { '--clip-slot-max': string } = { '--clip-slot-max': `${fit.slotMaxWidth}px` };

    return (
        <div ref={rowRef} className="w-full min-w-0 shrink-0" style={rowStyle} {...focusHandlers}>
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
                {fit.scaleGroupWidth > 0 ? <ScaleGroup {...props} {...fit} /> : null}
                {fit.slidersInOptions ? null : <RowZoomSliders {...props} />}
                <PianoRollOptions {...props} {...fit} triggerRef={optionsRef} />
            </ClipToolRow>
        </div>
    );
}
