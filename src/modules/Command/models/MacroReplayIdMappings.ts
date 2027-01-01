import { type AppAction } from '#/utils/handlerContract';
import { type TempoMapRowPlan } from '#/utils/tempoMapRowPlan';

type TempoCapture = {
    plan: TempoMapRowPlan;
    promotion: Extract<AppAction, { type: 'restoreTempoMapEdit' }>['payload']['audioSourcePromotion'];
    actual: Extract<AppAction, { type: 'editTempoMap' }> | null;
};

export type MacroReplayIdMappings = {
    tempoRowIds: Map<string, string>;
    tempoAdds: Map<string, TempoCapture[]>;
    automationLaneIds: Map<string, string>;
    automationPointIds: Map<string, string>;
    sidechainRouteIds: Map<string, string>;
    chordEventIds: Map<string, string>;
    layerIds: Map<string, string>;
    regionIds: Map<string, string>;
    vcaGroupIds: Map<string, string>;
    markerIds: Map<string, string>;
    sectionIds: Map<string, string>;
    trackAlternativeIds: Map<string, string>;
    scratchPadSectionIds: Map<string, string>;
    clipIds: Map<string, string>;
};
