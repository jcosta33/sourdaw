import { readSecondsAtBeat } from '#/modules/Transport/stores';
import { type createMusicalPositionProjector } from '#/modules/Transport/useCases';

export type PlayheadSegments = [string, string, string];

type PlayheadReading = {
    position: number;
    clock: NonNullable<Parameters<typeof readSecondsAtBeat>[0]['clock']>;
    isMusical: boolean;
    projectMusicalPosition: ReturnType<typeof createMusicalPositionProjector>;
};

/** Bar, beat and tick in musical mode; minutes, seconds and milliseconds otherwise. */
export function readPlayheadSegments({
    position,
    clock,
    isMusical,
    projectMusicalPosition,
}: PlayheadReading): PlayheadSegments {
    if (isMusical) {
        const { barIndex, beatInBar } = projectMusicalPosition(position);
        const beatIndex = Math.floor(beatInBar);
        // The projector already quantizes to 480 ticks; rounding recovers that
        // integer after its tick fraction is combined with the beat index.
        const tick = Math.round((beatInBar - beatIndex) * 480);
        return [String(barIndex + 1), String(beatIndex + 1), String(tick).padStart(3, '0')];
    }

    const seconds = readSecondsAtBeat({ beat: position, clock });
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    const ms = Math.floor((seconds % 1) * 1000);
    return [String(mins).padStart(2, '0'), String(secs).padStart(2, '0'), String(ms).padStart(3, '0')];
}
