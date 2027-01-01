import { type Track } from '#/modules/Arrangement/stores';

export const SONG_PICTURE_WIDTH = 792;
const LANES_TOP = 32;
const LANES_HEIGHT = 66;
const LANE_PITCH = 2;
const LINE_HEIGHT = 1.25;
const MIN_TAIL_HEIGHT = 24;
const LABEL_CHARACTER_WIDTH = 5.8;
const TAIL_LABEL_OFFSET = 3;

type Span = { from: number; to: number };

type NamedRange = { id: string; startBeat: number; endBeat: number; name: string; color: string };

type NamedPoint = { id: string; beat: number; name: string; color: string };

type BeatRange = { startBeat: number; endBeat: number };

export type SongPictureInput = {
    tracks: readonly Track[];
    /** The tracks the run includes, by the run's own mute, solo and disabled rules. */
    exportedTracks: ReadonlySet<Track>;
    sections: readonly NamedRange[];
    markers: readonly NamedPoint[];
    range: BeatRange;
    extentBeat: number;
    songSeconds: number;
    tailSeconds: number;
    /** The width drawn into, in pixels. */
    width: number;
};

/** The last beat the picture has to show: every clip and section, and the range being exported. */
export const resolveSongExtentBeat = (input: {
    tracks: readonly Track[];
    sections: readonly NamedRange[];
    rangeEndBeat: number;
}): number => {
    let extent = input.rangeEndBeat;
    for (const section of input.sections) {
        extent = Math.max(extent, section.endBeat);
    }
    for (const track of input.tracks) {
        for (const clip of track.clips) {
            extent = Math.max(extent, clip.endBeat);
        }
    }
    return extent;
};

const rectPath = (rect: { x: number; y: number; width: number; height: number }): string =>
    `M${rect.x.toFixed(2)} ${rect.y.toFixed(2)}h${rect.width.toFixed(2)}v${rect.height.toFixed(2)}h-${rect.width.toFixed(2)}z`;

/** Spans closer than a pixel are drawn as one, so a line's length in the page does not grow with its clips. */
const linePath = (spans: Span[], y: number, height: number): string => {
    spans.sort((left, right) => left.from - right.from);
    const merged: Span[] = [];
    for (const span of spans) {
        const last = merged.at(-1);
        if (last && span.from - last.to < 1) {
            last.to = Math.max(last.to, span.to);
            continue;
        }
        merged.push({ from: span.from, to: span.to });
    }
    return merged
        .map((span) => rectPath({ x: span.from, y, width: Math.max(1, span.to - span.from), height }))
        .join('');
};

const layoutLanes = (input: SongPictureInput, pixelsPerBeat: number) => {
    const withClips = input.tracks.filter((track) => track.clips.length > 0);
    // Past one line per pixel, neighbouring tracks share a line.
    const groupSize = Math.max(1, Math.ceil(withClips.length / LANES_HEIGHT));
    const count = Math.ceil(withClips.length / groupSize);
    const pitch = Math.min(LANE_PITCH, LANES_HEIGHT / Math.max(1, count));
    const lanes: { id: string; color: string; dimPath: string; litPath: string }[] = [];
    let exportedTrackCount = 0;

    for (let start = 0; start < withClips.length; start += groupSize) {
        const group = withClips.slice(start, start + groupSize);
        const all: Span[] = [];
        const lit: Span[] = [];
        for (const track of group) {
            const exported = input.exportedTracks.has(track);
            let sounds = false;
            for (const clip of track.clips) {
                all.push({ from: clip.startBeat * pixelsPerBeat, to: clip.endBeat * pixelsPerBeat });
                const from = Math.max(clip.startBeat, input.range.startBeat);
                const to = Math.min(clip.endBeat, input.range.endBeat);
                if (exported && !clip.muted && to > from) {
                    sounds = true;
                    lit.push({ from: from * pixelsPerBeat, to: to * pixelsPerBeat });
                }
            }
            if (sounds) {
                exportedTrackCount += 1;
            }
        }
        const y = LANES_TOP + lanes.length * pitch;
        const height = Math.min(LINE_HEIGHT, pitch);
        const [first] = group;
        if (first) {
            lanes.push({
                id: first.id,
                color: first.color,
                dimPath: linePath(all, y, height),
                litPath: linePath(lit, y, height),
            });
        }
    }

    return { lanes, height: count * pitch, trackCount: withClips.length, exportedTrackCount };
};

/** Sections name the song; a project without any is named by its markers, each up to the next. */
const namedRanges = (input: SongPictureInput): NamedRange[] => {
    if (input.sections.length > 0) {
        return [...input.sections].sort((left, right) => left.startBeat - right.startBeat);
    }
    const markers = [...input.markers].sort((left, right) => left.beat - right.beat);
    return markers.map((marker, position) => ({
        id: marker.id,
        name: marker.name,
        color: marker.color,
        startBeat: marker.beat,
        endBeat: markers[position + 1]?.beat ?? input.extentBeat,
    }));
};

const layoutBands = (input: SongPictureInput, pixelsPerBeat: number) =>
    namedRanges(input)
        .filter((range) => range.startBeat < input.extentBeat)
        .map((range) => {
            const x = range.startBeat * pixelsPerBeat;
            const width = (Math.min(range.endBeat, input.extentBeat) - range.startBeat) * pixelsPerBeat;
            return {
                id: range.id,
                name: range.name,
                color: range.color,
                x,
                width: Math.max(0.5, width - 1),
                fits: range.name.length * LABEL_CHARACTER_WIDTH < width,
                inRange: range.startBeat < input.range.endBeat && range.endBeat > input.range.startBeat,
            };
        });

/** The tail drawn as a decay, from the end of the range over the width its seconds take. */
const tailPath = (input: { x: number; width: number; height: number; seconds: number }): string => {
    if (input.seconds <= 0) {
        return '';
    }
    const count = Math.max(1, Math.floor((input.width - 2) / 4));
    let path = '';
    for (let bar = 0; bar < count; bar += 1) {
        const height = input.height * Math.exp((-3 * bar) / count);
        const y = LANES_TOP + (input.height - height) / 2;
        path += rectPath({ x: input.x + 3 + bar * 4, y, width: 2, height });
    }
    return path;
};

export const layoutSongPicture = (input: SongPictureInput) => {
    const songWidth = (input.width * input.songSeconds) / (input.songSeconds + input.tailSeconds);
    const tailWidth = input.width - songWidth;
    const pixelsPerBeat = songWidth / input.extentBeat;
    const lanes = layoutLanes(input, pixelsPerBeat);
    const startX = input.range.startBeat * pixelsPerBeat;
    const endX = input.range.endBeat * pixelsPerBeat;
    const tailHeight = Math.max(MIN_TAIL_HEIGHT, lanes.height);
    const endsWithSong = input.range.endBeat >= input.extentBeat;
    const labelX = endX + TAIL_LABEL_OFFSET;
    const tailLabelFits = labelX + 'Tail'.length * LABEL_CHARACTER_WIDTH <= input.width;

    return {
        lanes: lanes.lanes,
        trackCount: lanes.trackCount,
        exportedTrackCount: lanes.exportedTrackCount,
        bands: layoutBands(input, pixelsPerBeat),
        startX,
        endX,
        tailWidth,
        tailPath: tailPath({ x: endX, width: tailWidth, height: tailHeight, seconds: input.tailSeconds }),
        edgeHeight: tailHeight + 8,
        showEdges: input.range.startBeat > 0 || !endsWithSong,
        tailLabelX: endsWithSong && tailLabelFits ? labelX : null,
    };
};
