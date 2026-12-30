import { type ReactElement, useSyncExternalStore } from 'react';

import { DawGridHeaderCell } from '#/components/daw/DawGridHeaderCell';
import { DawSideRail } from '#/components/daw/DawSideRail';
import { getScalePattern } from '#/utils/Music/MusicalScale';
import { formatMidiNoteName } from '#/utils/noteNames';
import { cn } from '#/utils/Styles/cn';

import { PITCH_RAIL_WIDTH, RULER_HEIGHT, getPianoRollRowTop } from '../../../helpers/pianoRollConstants';
import { isBlackKeyPitch } from '../../../helpers/pianoRollPitchKind';
import { type PianoRollPointedSignal } from '../../../helpers/pianoRollPointedSignal';

/** The height of a name's one line of 11px text. */
const KEY_NAME_HEIGHT = 11;

type KeyNameProps = { pitch: number; rowHeight: number };

/** A key's name, centred 1px above the middle of its row and free to overflow a low one. */
function KeyName({ pitch, rowHeight }: KeyNameProps): ReactElement {
    const name = formatMidiNoteName(pitch);

    if (isBlackKeyPitch(pitch)) {
        // As high as the key above its bottom line, so it reads as the key's light part reaching left.
        const plateHeight = Math.max(rowHeight - 1, KEY_NAME_HEIGHT);
        return (
            <span
                className="piano-key-name-on-black absolute right-0 z-[1] flex items-center pb-px pl-[3px] pr-[5px] text-caption leading-none"
                style={{ top: (rowHeight - 1 - plateHeight) / 2, height: plateHeight }}
            >
                {name}
            </span>
        );
    }

    return (
        <span
            className="piano-key-name absolute right-[5px] z-[1] -translate-y-1/2 text-caption leading-none"
            style={{ top: rowHeight / 2 - 1 }}
        >
            {name}
        </span>
    );
}

type PointedKeyNameProps = {
    pointed: PianoRollPointedSignal;
    visiblePitches: readonly number[];
    namedPitchClasses: ReadonlySet<number>;
    rowHeight: number;
};

/** Names the pointed row's key, and alone re-renders as the pointer moves. */
function PointedKeyName({
    pointed,
    visiblePitches,
    namedPitchClasses,
    rowHeight,
}: PointedKeyNameProps): ReactElement | null {
    const pitch = useSyncExternalStore(pointed.subscribe, () => pointed.get()?.pitch ?? null);
    if (pitch === null || namedPitchClasses.has(pitch % 12)) {
        return null;
    }
    const row = visiblePitches.indexOf(pitch);
    if (row === -1) {
        return null;
    }
    return (
        <div className="absolute inset-x-0" style={{ top: getPianoRollRowTop(row, rowHeight) }}>
            <KeyName pitch={pitch} rowHeight={rowHeight} />
        </div>
    );
}

/** C is always named; a scale narrower than all twelve pitches names its root too. */
function resolveNamedPitchClasses(scaleName: string, scaleRoot: number): ReadonlySet<number> {
    const scalePattern = getScalePattern(scaleName);
    if (scalePattern !== undefined && scalePattern.length < 12) {
        return new Set([0, scaleRoot]);
    }
    return new Set([0]);
}

type PianoRollKeyRailProps = {
    visiblePitches: readonly number[];
    rowHeight: number;
    contentHeight: number;
    scaleName: string;
    scaleRoot: number;
    pointed: PianoRollPointedSignal;
};

/** The keys beside the rows: a picture for the eye, the note list is the accessible view of the pitches. */
export function PianoRollKeyRail({
    visiblePitches,
    rowHeight,
    contentHeight,
    scaleName,
    scaleRoot,
    pointed,
}: PianoRollKeyRailProps): ReactElement {
    const namedPitchClasses = resolveNamedPitchClasses(scaleName, scaleRoot);
    return (
        <DawSideRail
            aria-hidden="true"
            // The rail's usual edge would take a pixel off the keys and cover the first bar line.
            className="sticky left-0 z-10 border-r-0 shadow-none"
            style={{ width: PITCH_RAIL_WIDTH, height: contentHeight }}
        >
            <div className="sticky top-0 z-[2] bg-piano-roll-ruler" style={{ height: RULER_HEIGHT }}>
                <DawGridHeaderCell height={RULER_HEIGHT} />
            </div>
            {visiblePitches.map((pitch, row) => (
                <div
                    key={pitch}
                    data-pitch={pitch}
                    className={cn('absolute inset-x-0', isBlackKeyPitch(pitch) ? 'piano-key-black' : 'piano-key-white')}
                    style={{ top: getPianoRollRowTop(row, rowHeight), height: rowHeight }}
                >
                    {namedPitchClasses.has(pitch % 12) ? <KeyName pitch={pitch} rowHeight={rowHeight} /> : null}
                </div>
            ))}
            <PointedKeyName
                pointed={pointed}
                visiblePitches={visiblePitches}
                namedPitchClasses={namedPitchClasses}
                rowHeight={rowHeight}
            />
        </DawSideRail>
    );
}
