import { DAW_PROJECT_XML_TAGS } from './dawProjectXmlTagNames';
import { projectXmlArrangementClips } from './projectXmlArrangementClips';
import { projectXmlArrangementTiming } from './projectXmlArrangementTiming';
import { projectXmlTiming } from './projectXmlTiming';
import { projectXmlWarnings } from './projectXmlWarnings';

import type { ParseArrangementClipsInput } from './projectXmlArrangementTiming';

const { LANES } = DAW_PROJECT_XML_TAGS;

function parseArrangementClips(input: ParseArrangementClipsInput): void {
    const ctx = projectXmlArrangementTiming.createArrangementContext(input);
    const lanesRoot = input.arrangement.child(LANES);
    if (!lanesRoot) {
        return;
    }
    projectXmlWarnings.warnTimelineMetadata(ctx.context, lanesRoot, 'Arrangement');
    projectXmlArrangementClips.walkClips(
        ctx,
        lanesRoot,
        {
            ownerRef: projectXmlArrangementTiming.ownerRef(lanesRoot, null),
            unit: projectXmlTiming.readTimeUnit(lanesRoot, ctx.context.defaultTimeUnit),
            originBeat: 0,
            visibleStartBeat: null,
            visibleEndBeat: null,
            tempo: ctx.context.tempo > 0 ? ctx.context.tempo : 120,
        },
        { clipMediaHandled: false, ancestorMuted: false, insideClip: false }
    );
}

const parseMarkers = projectXmlArrangementClips.parseMarkers;

export const projectXmlArrangement = {
    parseArrangementClips,
    parseMarkers,
};
