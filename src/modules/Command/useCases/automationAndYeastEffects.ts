import { type ExecutableAppActionEffect } from '../models/ExecutableAppActionEffect';

import { type ExecutableAppActionType } from './executableAppActionRegistry';

/** The effect declarations of the automation edits and the Yeast rack edits. */
export const automationAndYeastEffectsByType = {
    automateSendRange: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane', 'automation-point'],
    },
    automateTrackGainRange: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane', 'automation-point'],
    },
    automateSendRanges: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane', 'automation-point'],
    },
    // The lane is created only when the track does not automate the parameter yet, and the points
    // already inside the range are replaced.
    automateParameterRange: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane', 'automation-point'],
        removes: ['automation-point'],
    },
    addAutomationLane: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane'],
    },
    addAutomationPoint: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-point'],
    },
    setAutomationLaneEnabled: {
        dimensions: ['automation'],
        scope: 'target',
    },
    setAutomationMode: {
        dimensions: ['automation'],
        scope: 'target',
    },
    scaleAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
    },
    stretchAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
    },
    invertAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
    },
    reverseAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
    },
    thinAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
        removes: ['automation-point'],
    },
    quantizeAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
        removes: ['automation-point'],
    },
    // The Yeast rack (#2111): every action writes only the named processor row
    // (per-key guards), so the write never reaches past the target. The worker
    // projection those writes feed is the MIDI processing surface.
    addYeastProcessor: {
        dimensions: ['processing'],
        scope: 'target',
        creates: ['device'],
    },
    removeYeastProcessor: {
        dimensions: ['processing'],
        scope: 'target',
        removes: ['device'],
    },
    reorderYeastProcessor: {
        dimensions: ['processing'],
        scope: 'target',
    },
    setYeastArpPattern: {
        dimensions: ['processing'],
        scope: 'target',
    },
    setYeastProcessorBypass: {
        dimensions: ['processing'],
        scope: 'target',
    },
    setYeastProcessorParam: {
        dimensions: ['processing'],
        scope: 'target',
    },
} as const satisfies Partial<Record<ExecutableAppActionType, ExecutableAppActionEffect>>;
