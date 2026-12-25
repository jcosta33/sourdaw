import { type ReactElement } from 'react';

import { padColorStyle } from '#/components/daw/padColorStyle';
import { Row } from '#/components/layout';

import { type PadState, type Step } from '../../models/ToasterKit';

import { StepSequencerCell } from './StepSequencerCell';
import { StepSequencerRowName } from './StepSequencerRowName';

type CellHandlers = Pick<
    Parameters<typeof StepSequencerCell>[0],
    'onPointerDown' | 'onToggle' | 'onSetVelocity' | 'onOpenMenu'
>;

type StepSequencerRowProps = CellHandlers & {
    pad: PadState;
    padIndex: number;
    steps: readonly Step[];
    selected: boolean;
    /** The playing step's index, or -1 while nothing plays. */
    playingStep: number;
    narrowSteps: boolean;
    onSelectPad?: (padIndex: number) => void;
};

export const StepSequencerRow = (props: StepSequencerRowProps): ReactElement => {
    const { pad, padIndex, onSelectPad } = props;

    return (
        <Row
            className="pad-tint gap-[3px]"
            data-chosen={props.selected ? '' : undefined}
            style={padColorStyle(pad.color)}
        >
            <StepSequencerRowName
                name={pad.name}
                selected={props.selected}
                onSelect={onSelectPad ? () => onSelectPad(padIndex) : undefined}
            />

            {props.steps.map((step, stepIndex) => (
                <StepSequencerCell
                    key={`step-${stepIndex + 1}`}
                    padIndex={padIndex}
                    stepIndex={stepIndex}
                    padName={pad.name}
                    step={step}
                    isCurrent={stepIndex === props.playingStep}
                    narrowSteps={props.narrowSteps}
                    onPointerDown={props.onPointerDown}
                    onToggle={props.onToggle}
                    onSetVelocity={props.onSetVelocity}
                    onOpenMenu={props.onOpenMenu}
                />
            ))}
        </Row>
    );
};
