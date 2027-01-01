import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPoint } from '../../models/Automation';
import { type OrdinaryGainRecordingSegment } from '../../models/AutomationRecordingHistory';
import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import {
    followsOrdinaryGainRecordingSegment,
    matchesOrdinaryGainHistoryEndpoint,
} from '../../services/ordinaryGainRecordingHistory';
import { automationStore, is_exact_automation_point } from '../../stores/automationStore';
import { readAutomationWritePassComp } from '../../stores/readAutomationWritePassComp';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { commitOrdinaryGainHistoryPrefix } from './commitOrdinaryGainHistoryPrefix';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';
import { ordinaryGainHistory, pendingOrdinaryGainHistory } from './recordingSessionState';
import { type writePassCompBaselines } from './writePassCompBaselines';

type CompoundSegment = NonNullable<ReturnType<typeof writePassCompBaselines.get>>;

function hasPublishedEndpoint(
    segment: OrdinaryGainRecordingSegment,
    points: AutomationPoint[],
    comp: OrdinaryGainRecordingSegment['comp']
): boolean {
    const document = getCrdtDoc('root');
    const raw = document && findRawAutomationLane(document, segment.laneId);
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === segment.laneId);
    return Boolean(
        raw &&
        lane &&
        valuesEqual(captureGainWriteIdentity(segment.trackId), segment.pin) &&
        valuesEqual(raw.points, points) &&
        valuesEqual(lane.points, points) &&
        valuesEqual(readAutomationWritePassComp(raw, is_exact_automation_point) ?? null, comp) &&
        valuesEqual(lane.writePassComp ?? null, comp)
    );
}

export function commitOrdinaryGainHistoryPrefixes(compounds: ReadonlyMap<string, CompoundSegment>): void {
    for (const [laneId, prefix] of pendingOrdinaryGainHistory) {
        const last = prefix.at(-1);
        if (!last) {
            continue;
        }
        const compound = compounds.get(laneId);
        let published = hasPublishedEndpoint(last, last.afterPoints, last.comp);
        if (
            compound &&
            matchesOrdinaryGainHistoryEndpoint(prefix, {
                points: compound.beforePoints,
                comp: compound.beforeComp,
                pin: captureGainWriteIdentity(last.trackId),
            })
        ) {
            published = hasPublishedEndpoint(last, compound.afterPoints, compound.afterComp);
        }
        const ordinary = ordinaryGainHistory.get(gainWriteIdentityKey(last.pin));
        if (ordinary && followsOrdinaryGainRecordingSegment(last, ordinary)) {
            published = hasPublishedEndpoint(last, ordinary.afterPoints, ordinary.comp);
        }
        if (published) {
            commitOrdinaryGainHistoryPrefix(laneId, prefix);
        }
    }
}
