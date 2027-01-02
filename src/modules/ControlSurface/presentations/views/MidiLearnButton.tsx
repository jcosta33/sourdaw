import { type ReactElement, type MouseEvent } from 'react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipTrigger, TooltipContent } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';
import { cn } from '#/utils/Styles/cn';

import {
    midiLearnStore,
    defaultMidiLearnState,
    type LearningTarget,
    type MidiMapping,
    type MidiMappingTargetType,
} from '../../stores/midiLearnStore';
import { findMappingsForTarget } from '../../useCases/midiLearn/findMappingsForTarget';
import { removeMapping } from '../../useCases/midiLearn/removeMapping';
import { startMidiLearn } from '../../useCases/midiLearn/startMidiLearn';
import { stopMidiLearn } from '../../useCases/midiLearn/stopMidiLearn';

import { formatMidiMappingSummary } from './formatMidiMappingSummary';

type MidiLearnButtonProps = {
    targetType: MidiMappingTargetType;
    trackId: string;
    deviceId?: string;
    paramId?: string;
};

function isTargetMatch(firstTarget: LearningTarget, secondTarget: LearningTarget): boolean {
    return (
        firstTarget.targetType === secondTarget.targetType &&
        firstTarget.trackId === secondTarget.trackId &&
        firstTarget.deviceId === secondTarget.deviceId &&
        firstTarget.paramId === secondTarget.paramId
    );
}

function getMidiLearnLabel(isLearningThis: boolean, existingMappings: readonly MidiMapping[]): string {
    if (isLearningThis) {
        return 'Listening for MIDI CC...';
    }
    if (existingMappings.length > 0) {
        return formatMidiMappingSummary(existingMappings);
    }
    return 'MIDI Learn';
}

export const MidiLearnButton = ({ targetType, trackId, deviceId, paramId }: MidiLearnButtonProps): ReactElement => {
    const state = useStore(midiLearnStore, defaultMidiLearnState);

    const target: LearningTarget = { targetType, trackId, deviceId, paramId };

    const isLearningThis =
        state.isLearning === true && state.learningTarget !== null && isTargetMatch(state.learningTarget, target);

    const existingMappings = findMappingsForTarget(target);
    const [firstMapping] = existingMappings;
    const isMapped = existingMappings.length > 0;
    const capabilities = getPlatformCapabilities();
    const unavailableReason = capabilities.degradations.find((entry) => entry.feature === 'midi-input')?.message;

    const handleClick = (event: MouseEvent): void => {
        event.stopPropagation();

        if (isLearningThis) {
            stopMidiLearn();
            return;
        }

        // Alt+click on an already-mapped, non-learning control removes the
        // single mapping instead of starting a new learn (F-10) — the panic
        // clear-all was previously the only way to drop one binding.
        if (event.altKey && firstMapping) {
            removeMapping(firstMapping.id);
            return;
        }

        if (!capabilities.hasMidiInput) {
            return;
        }

        startMidiLearn(target);
    };

    const label = getMidiLearnLabel(isLearningThis, existingMappings);
    const accessibleLabel = unavailableReason ? `${label}. ${unavailableReason}` : label;

    let buttonText: string | number = 'M';
    if (!isLearningThis && firstMapping) {
        buttonText = existingMappings.length === 1 ? firstMapping.cc : `${String(existingMappings.length)}×`;
    }

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={accessibleLabel}
                    aria-pressed={isLearningThis}
                    className={cn(
                        'size-6 text-label font-bold',
                        isLearningThis && 'animate-pulse text-[var(--color-accent-peach)]',
                        !isLearningThis && isMapped && 'text-[var(--color-accent-cyan)]'
                    )}
                    onClick={handleClick}
                >
                    {buttonText}
                </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{accessibleLabel}</TooltipContent>
        </Tooltip>
    );
};
