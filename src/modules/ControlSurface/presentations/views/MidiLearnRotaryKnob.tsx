import { type MouseEvent, type ReactElement } from 'react';

import { RotaryKnob, type RotaryKnobProps } from '#/components/daw/RotaryKnob';
import { useStore } from '#/infra/store/useStore';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';

import {
    midiLearnStore,
    defaultMidiLearnState,
    type LearningTarget,
    type MidiLearnState,
} from '../../stores/midiLearnStore';
import { findMappingsForTarget } from '../../useCases/midiLearn/findMappingsForTarget';
import { removeMapping } from '../../useCases/midiLearn/removeMapping';
import { startMidiLearn } from '../../useCases/midiLearn/startMidiLearn';
import { stopMidiLearn } from '../../useCases/midiLearn/stopMidiLearn';

import { formatMidiMappingSummary } from './formatMidiMappingSummary';

// Discriminated on `targetType` so an incomplete target cannot type-check
// (F-11): `fermenterGlobalParam` accepts optional `deviceId` to target a
// specific Fermenter instance (omitted only for unaddressed/legacy usage) and
// requires no `trackId`, so it is the only variant with a default and no
// required companion props. No `trackId` sentinel is substituted for it — a
// consumer that means `trackGain`/`trackPan`/`deviceParam` must supply the
// props that target actually requires, or the JSX fails to compile.
type MidiLearnRotaryKnobTarget =
    | { targetType?: 'fermenterGlobalParam'; trackId?: string; deviceId?: string }
    | { targetType: 'trackGain' | 'trackPan'; trackId: string; deviceId?: undefined }
    | { targetType: 'deviceParam'; trackId: string; deviceId: string };

type MidiLearnRotaryKnobProps = RotaryKnobProps & MidiLearnRotaryKnobTarget;

function isSameTarget(left: LearningTarget | null, right: LearningTarget): boolean {
    return (
        left?.targetType === right.targetType &&
        left.trackId === right.trackId &&
        left.deviceId === right.deviceId &&
        left.paramId === right.paramId
    );
}

export const MidiLearnRotaryKnob = ({
    paramId,
    targetType = 'fermenterGlobalParam',
    trackId,
    deviceId,
    ...props
}: MidiLearnRotaryKnobProps): ReactElement => {
    const midiLearnState = useStore<MidiLearnState>(midiLearnStore, defaultMidiLearnState);
    const target: LearningTarget = { targetType, trackId, deviceId, paramId };
    const isLearning = Boolean(
        paramId && midiLearnState.isLearning && isSameTarget(midiLearnState.learningTarget, target)
    );
    const existingMappings = paramId ? findMappingsForTarget(target) : [];
    const [firstMapping] = existingMappings;
    const isMapped = existingMappings.length > 0;
    const mappingSummary = existingMappings.length > 1 ? formatMidiMappingSummary(existingMappings) : undefined;
    const capabilities = getPlatformCapabilities();
    let unavailableReason: string | undefined;
    if (paramId) {
        unavailableReason = capabilities.degradations.find((entry) => entry.feature === 'midi-input')?.message;
    }
    const title = [props.title, mappingSummary, unavailableReason].filter(Boolean).join(' — ') || undefined;

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
        if (!paramId) {
            return;
        }

        event.preventDefault();

        // Right-click on an armed knob cancels the pending learn instead of
        // re-arming it (F-10) — mirrors MidiLearnButton's click behavior.
        if (isLearning) {
            stopMidiLearn();
            return;
        }

        // Alt+right-click on an already-mapped, non-learning knob removes the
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

    return (
        <RotaryKnob
            {...props}
            paramId={paramId}
            isLearning={isLearning}
            isMapped={isMapped}
            title={title}
            onContextMenu={paramId ? handleContextMenu : undefined}
        />
    );
};
