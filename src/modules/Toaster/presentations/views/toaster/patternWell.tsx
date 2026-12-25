import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { setStepVelocity, toggleStep } from '../../../stores/toasterStore';
import { setSoundLock } from '../../../useCases/soundLocks/setSoundLock';
import { setStepCondition } from '../../../useCases/stepModifications/setStepCondition';
import { setStepMicroTiming } from '../../../useCases/stepModifications/setStepMicroTiming';
import { setStepProbability } from '../../../useCases/stepModifications/setStepProbability';
import { setStepRetrigger } from '../../../useCases/stepModifications/setStepRetrigger';
import { STEP_SCROLL_PADDING_CLASS_NAME } from '../../components/stepRowGeometry';
import { StepSequencer } from '../../components/StepSequencer';
import { useToasterPlayhead } from '../../hooks/useToasterPlayhead';

import { RecessFrame } from './recessFrame';
import { type ToasterPanelModel } from './useToasterPanel';

type LiveStepSequencerProps = Omit<ComponentProps<typeof StepSequencer>, 'currentStep'> & { deviceId: string };

// The playhead moves on every step, so only this grid and the step readout subscribe to it.
function LiveStepSequencer({ deviceId, ...sequencerProps }: LiveStepSequencerProps): ReactElement {
    const currentStep = useToasterPlayhead(deviceId);
    return <StepSequencer {...sequencerProps} currentStep={currentStep} />;
}

export const PatternWell = ({ panel }: { panel: ToasterPanelModel }): ReactElement => (
    <RecessFrame>
        <div
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- allow keyboard users to focus and scroll the overflow region
            tabIndex={0}
            className={cn(
                'h-full overflow-auto rounded-sm bg-(--color-recess-floor) focus-visible:outline-1 focus-visible:outline-ring focus-visible:outline-solid',
                STEP_SCROLL_PADDING_CLASS_NAME
            )}
            role="region"
            aria-label="Pattern steps"
        >
            {panel.activePattern ? (
                <LiveStepSequencer
                    deviceId={panel.deviceId}
                    pattern={panel.activePattern}
                    pads={panel.state.kit.pads}
                    selectedPadIndex={panel.state.selectedPadIndex}
                    onSelectPad={panel.onSelectPad}
                    modalVoicing={panel.state.kit.modalVoicing}
                    isPlaying={panel.state.isPlaying}
                    onToggleStep={(trackId, stepIndex) => toggleStep(panel.deviceId, trackId, stepIndex)}
                    onSetVelocity={(trackId, stepIndex, velocity) =>
                        setStepVelocity(panel.deviceId, trackId, stepIndex, velocity)
                    }
                    onSetSoundLock={(trackId, stepIndex, engine) =>
                        setSoundLock(panel.deviceId, trackId, stepIndex, engine)
                    }
                    onSetRetrigger={(trackId, stepIndex, count) =>
                        setStepRetrigger(panel.deviceId, trackId, stepIndex, count)
                    }
                    onSetCondition={(trackId, stepIndex, condition) =>
                        setStepCondition(panel.deviceId, trackId, stepIndex, condition)
                    }
                    onSetProbability={(trackId, stepIndex, probability) =>
                        setStepProbability(panel.deviceId, trackId, stepIndex, probability)
                    }
                    onSetMicroTiming={(trackId, stepIndex, microTiming) =>
                        setStepMicroTiming(panel.deviceId, trackId, stepIndex, microTiming)
                    }
                />
            ) : null}
        </div>
    </RecessFrame>
);
