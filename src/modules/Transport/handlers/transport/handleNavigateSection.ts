import { readMusicalRange } from '#/modules/Arrangement/stores';
import { getMarkerState } from '#/modules/Arrangement/useCases';
import { createHandler } from '#/utils/createHandler';

import { secondsBetweenBeats } from '../../models/TempoMap';
import { captureGestureBeat } from '../../stores/captureGestureBeat';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { transportStore } from '../../stores/transportStore';
import { seekPlayhead } from '../../useCases/transportControls/seekPlayhead';

type ArrangementSection = NonNullable<ReturnType<typeof getMarkerState>>['sections'][number];

/**
 * Playback moves on after a jump, so a second press shortly after would find the same section start again.
 * Elapsed wall-clock time within this window counts as still standing on that start.
 */
const PREVIOUS_SECTION_GRACE_SECONDS = 1;

function compareSections(first: ArrangementSection, second: ArrangementSection): number {
    return first.startBeat - second.startBeat || first.endBeat - second.endBeat || first.id.localeCompare(second.id);
}

function pickPreviousSection(
    sections: readonly ArrangementSection[],
    playhead: number
): ArrangementSection | undefined {
    const passed = sections.filter((section) => section.startBeat < playhead);
    const current = passed.at(-1);
    if (!current) {
        return undefined;
    }
    const transport = transportStore.value;
    if (!transport?.isPlaying) {
        return current;
    }
    const earlier = passed.findLast((section) => section.startBeat < current.startBeat);
    if (!earlier) {
        return current;
    }
    const changes = tempoMapStore.value?.changes ?? [];
    const elapsedSeconds = secondsBetweenBeats(changes, current.startBeat, playhead, transport.tempo);
    if (elapsedSeconds < PREVIOUS_SECTION_GRACE_SECONDS) {
        return earlier;
    }
    return current;
}

export const handleNavigateSection = createHandler<'navigateSection'>({
    execute: (action) => {
        const playhead = captureGestureBeat();
        const sections = (getMarkerState()?.sections ?? [])
            .filter((section) => section.endBeat > section.startBeat)
            .sort(compareSections);
        let target: ArrangementSection | undefined;
        if (action.payload.direction === 'next') {
            target = sections.find((section) => section.startBeat > playhead);
        } else {
            target = pickPreviousSection(sections, playhead);
        }
        if (!target) {
            return;
        }
        const range = readMusicalRange({ range: { startBeat: target.startBeat, endBeat: target.endBeat } });
        if (range.kind === 'resolved') {
            void seekPlayhead(range.startBeat);
        }
    },
    describe: (action) => ({ label: action.payload.direction === 'next' ? 'Next section' : 'Previous section' }),
    executionKind: 'runtime',
    undoable: false,
});
