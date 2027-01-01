import { type Track } from '#/modules/Arrangement/stores';

const TOASTER_PAD_COUNT = 16;

type ToasterPadWithholding = {
    withheldPadIndexes: ReadonlySet<number>;
    isPadKeptOutOfKit: (pad: Track, honorMuted: boolean) => boolean;
};

type ToasterPadWithholdingInput = {
    allTracks: ReadonlyArray<Track> | undefined;
    withheldPadHostTrackIds: ReadonlySet<string> | undefined;
    withheldPadTrackIds: ReadonlySet<string> | undefined;
};

/** Whether a Toaster pad stays out of the kit: muted where mutes are honoured, disabled, or withheld by solo. */
function isPadKeptOutOfKit(
    pad: Track,
    honorMuted: boolean,
    withheldPadTrackIds: ReadonlySet<string> | undefined
): boolean {
    if (honorMuted && pad.muted) {
        return true;
    }
    if (pad.disabled) {
        return true;
    }
    return withheldPadTrackIds?.has(pad.id) ?? false;
}

export function resolveToasterPadWithholding(
    track: Track,
    isToaster: boolean,
    { allTracks, withheldPadHostTrackIds, withheldPadTrackIds }: ToasterPadWithholdingInput
): ToasterPadWithholding {
    const withheldPadIndexes = new Set<number>();
    if (isToaster && withheldPadHostTrackIds?.has(track.id)) {
        const children = allTracks?.filter((candidate) => candidate.parentId === track.id) ?? [];
        for (let index = 0; index < TOASTER_PAD_COUNT; index++) {
            const child = children[index];
            // The clip path already keeps a disabled pad out of the kit. A
            // direct host note bypasses that path, so the withheld index set
            // carries the same disabled/withheld rule (minus pad mute) or a
            // disabled sibling still sounds through the shared kit while the
            // host is withheld by solo.
            if (!child || isPadKeptOutOfKit(child, false, withheldPadTrackIds)) {
                withheldPadIndexes.add(index);
            }
        }
    }
    return {
        withheldPadIndexes,
        isPadKeptOutOfKit: (pad, honorMuted) => isPadKeptOutOfKit(pad, honorMuted, withheldPadTrackIds),
    };
}
