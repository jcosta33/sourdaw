import { createHandler } from '#/utils/createHandler';

import { toggleMetronome } from '../../useCases/transportControls/toggleMetronome';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { projectMetronomeEnabledThroughPriorBatchActions } from './projectTransportSettingThroughPriorBatchActions';

export const handleToggleMetronome = createHandler<'toggleMetronome'>({
    execute: () => {
        if (!getTransportState()) {
            return { status: 'no-write' };
        }
        toggleMetronome();
        return { status: 'written' };
    },
    isNoop: () => getTransportState() === null,
    describe: (_action, context) => {
        const live = getTransportState()?.metronomeEnabled;
        if (live === undefined) {
            return { label: 'Toggle metronome', inverseAction: null };
        }
        const previous = projectMetronomeEnabledThroughPriorBatchActions(live, context);
        const next = !previous;
        return {
            label: next ? 'Enable metronome' : 'Disable metronome',
            inverseAction: {
                type: 'setMetronomeEnabled',
                payload: { enabled: previous, expectedEnabled: next },
            },
            redoAction: {
                type: 'setMetronomeEnabled',
                payload: { enabled: next, expectedEnabled: previous },
            },
        };
    },
    undoable: true,
});
