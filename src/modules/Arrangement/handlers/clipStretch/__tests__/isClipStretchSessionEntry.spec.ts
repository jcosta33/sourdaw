import { describe, expect, it } from 'vitest';

import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import {
    isFitClipToBeatsSessionEntry,
    isRestoreClipStretchStatePayload,
    isSetClipStretchModeSessionEntry,
    isSetClipStretchRatioSessionEntry,
} from '../isClipStretchSessionEntry';

function asEntry(entry: unknown): HandlerSessionActionEntry {
    return entry as HandlerSessionActionEntry;
}

function makeStretchEntry(
    type: 'setClipStretchMode' | 'setClipStretchRatio' | 'fitClipToBeats',
    payload: Record<string, unknown>,
    previous: Record<string, unknown>,
    next: Record<string, unknown>
) {
    return asEntry({
        action: { type, payload },
        inverseAction: {
            type: 'restoreClipStretchState',
            payload: { clipId: payload.clipId, expected: next, replacement: previous },
        },
        redoAction: {
            type: 'restoreClipStretchState',
            payload: { clipId: payload.clipId, expected: previous, replacement: next },
        },
    });
}

describe('clip stretch session validators (#8312 slice 2)', () => {
    const base = {
        startBeat: 0,
        endBeat: 4,
        mode: { present: true, value: 'repitch' as const },
        ratio: { present: false, value: 1 },
    };

    it('validates restoreClipStretchState bounds, absent defaults, and no-op rejection', () => {
        const halved = { ...base, endBeat: 2, ratio: { present: true, value: 2 } };
        expect(isRestoreClipStretchStatePayload({ clipId: 'c1', expected: halved, replacement: base })).toBe(true);
        expect(isRestoreClipStretchStatePayload({ clipId: 'c1', expected: base, replacement: base })).toBe(false);
        expect(
            isRestoreClipStretchStatePayload({
                clipId: 'c1',
                expected: { ...halved, startBeat: 1 },
                replacement: base,
            })
        ).toBe(false);
        expect(
            isRestoreClipStretchStatePayload({
                clipId: 'c1',
                expected: { ...halved, mode: { present: false, value: 'repitch' } },
                replacement: base,
            })
        ).toBe(false);
        expect(
            isRestoreClipStretchStatePayload({
                clipId: 'c1',
                expected: { ...halved, ratio: { present: false, value: 2 } },
                replacement: base,
            })
        ).toBe(false);
    });

    it('validates setClipStretchMode and rejects no-ops, wrong next mode, and altered endBeat', () => {
        const next = { ...base, mode: { present: true, value: 'timestretch' as const } };
        expect(
            isSetClipStretchModeSessionEntry(
                makeStretchEntry('setClipStretchMode', { clipId: 'c1', mode: 'timestretch' }, base, next)
            )
        ).toBe(true);
        expect(
            isSetClipStretchModeSessionEntry(
                makeStretchEntry('setClipStretchMode', { clipId: 'c1', mode: 'repitch' }, base, base)
            )
        ).toBe(false);
        expect(
            isSetClipStretchModeSessionEntry(
                makeStretchEntry('setClipStretchMode', { clipId: 'c1', mode: 'off' }, base, next)
            )
        ).toBe(false);
        expect(
            isSetClipStretchModeSessionEntry(
                makeStretchEntry('setClipStretchMode', { clipId: 'c1', mode: 'timestretch' }, base, {
                    ...next,
                    endBeat: 5,
                })
            )
        ).toBe(false);
    });

    it('validates setClipStretchRatio for repitch geometry, timestretch invariance, and clamped no-ops', () => {
        const halved = { ...base, endBeat: 2, ratio: { present: true, value: 2 } };
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, base, halved)
            )
        ).toBe(true);
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, base, { ...halved, endBeat: 4 })
            )
        ).toBe(false);

        const tsBase = { ...base, mode: { present: true, value: 'timestretch' as const } };
        const tsNext = { ...tsBase, ratio: { present: true, value: 2 } };
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, tsBase, tsNext)
            )
        ).toBe(true);
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, tsBase, { ...tsNext, endBeat: 2 })
            )
        ).toBe(false);

        const maxed = { ...base, endBeat: 1, ratio: { present: true, value: 4 } };
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 10 }, maxed, maxed)
            )
        ).toBe(false);
    });

    it('validates fitClipToBeats off-to-repitch promotion and rejects absent promotion, wrong ratio, and no-op', () => {
        const offPrev = { ...base, mode: { present: true, value: 'off' as const } };
        const fitNext = {
            startBeat: 0,
            endBeat: 8,
            mode: { present: true, value: 'repitch' as const },
            ratio: { present: true, value: 0.5 },
        };
        expect(
            isFitClipToBeatsSessionEntry(
                makeStretchEntry('fitClipToBeats', { clipId: 'c1', targetBeats: 8 }, offPrev, fitNext)
            )
        ).toBe(true);

        const absentPrev = { ...base, mode: { present: false, value: 'off' as const } };
        const absentNext = { ...fitNext, mode: absentPrev.mode };
        expect(
            isFitClipToBeatsSessionEntry(
                makeStretchEntry('fitClipToBeats', { clipId: 'c1', targetBeats: 8 }, absentPrev, absentNext)
            )
        ).toBe(true);
        expect(
            isFitClipToBeatsSessionEntry(
                makeStretchEntry('fitClipToBeats', { clipId: 'c1', targetBeats: 8 }, absentPrev, fitNext)
            )
        ).toBe(false);
        expect(
            isFitClipToBeatsSessionEntry(
                makeStretchEntry('fitClipToBeats', { clipId: 'c1', targetBeats: 8 }, offPrev, {
                    ...fitNext,
                    ratio: { present: true, value: 0.75 },
                })
            )
        ).toBe(false);
        expect(
            isFitClipToBeatsSessionEntry(
                makeStretchEntry('fitClipToBeats', { clipId: 'c1', targetBeats: 4 }, offPrev, offPrev)
            )
        ).toBe(false);
    });

    it('accepts stretch ratio and fit entries whose loop fields scale with the effective source rate', () => {
        const loopedBase = {
            ...base,
            loopLength: 8,
            loopOriginBeat: 2,
            audioLoopPassOriginBeat: 2,
        };
        const ratioNext = {
            ...loopedBase,
            endBeat: 2,
            ratio: { present: true, value: 2 },
            loopLength: 4,
            loopOriginBeat: 1,
            audioLoopPassOriginBeat: 1,
        };
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, loopedBase, ratioNext)
            )
        ).toBe(true);

        const fitPrevious = { ...loopedBase, mode: { present: true, value: 'off' as const } };
        const fitNext = {
            startBeat: 0,
            endBeat: 8,
            mode: { present: true, value: 'repitch' as const },
            ratio: { present: true, value: 0.5 },
            loopLength: 16,
            loopOriginBeat: 4,
            audioLoopPassOriginBeat: 4,
        };
        expect(
            isFitClipToBeatsSessionEntry(
                makeStretchEntry('fitClipToBeats', { clipId: 'c1', targetBeats: 8 }, fitPrevious, fitNext)
            )
        ).toBe(true);

        const timestretchBase = {
            ...loopedBase,
            mode: { present: true, value: 'timestretch' as const },
        };
        const timestretchNext = {
            ...timestretchBase,
            ratio: { present: true, value: 2 },
            loopLength: 4,
            loopOriginBeat: 1,
            audioLoopPassOriginBeat: 1,
        };
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, timestretchBase, timestretchNext)
            )
        ).toBe(true);
    });

    it('accepts stretch mode entries whose retained rate scales their loop fields', () => {
        const previous = {
            startBeat: 0,
            endBeat: 4,
            mode: { present: true, value: 'off' as const },
            ratio: { present: true, value: 0.5 },
            loopLength: 8,
            loopOriginBeat: 2,
            audioLoopPassOriginBeat: 2,
        };
        const next = {
            ...previous,
            mode: { present: true, value: 'timestretch' as const },
            loopLength: 16,
            loopOriginBeat: 4,
            audioLoopPassOriginBeat: 4,
        };
        expect(
            isSetClipStretchModeSessionEntry(
                makeStretchEntry('setClipStretchMode', { clipId: 'c1', mode: 'timestretch' }, previous, next)
            )
        ).toBe(true);

        const boundedPrevious = {
            ...previous,
            ratio: { present: true, value: 200 },
            loopLength: 100,
            loopOriginBeat: 100,
            audioLoopPassOriginBeat: 100,
        };
        const boundedNext = {
            ...boundedPrevious,
            mode: { present: true, value: 'timestretch' as const },
            loopLength: 1,
            loopOriginBeat: 1,
            audioLoopPassOriginBeat: 1,
        };
        expect(
            isSetClipStretchModeSessionEntry(
                makeStretchEntry(
                    'setClipStretchMode',
                    { clipId: 'c1', mode: 'timestretch' },
                    boundedPrevious,
                    boundedNext
                )
            )
        ).toBe(true);
    });

    it('accepts a beat-offset-only stretch that adds canonical source anchors and restores their original absence', () => {
        const previous = {
            startBeat: 5,
            endBeat: 9,
            mode: { present: true, value: 'timestretch' as const },
            ratio: { present: true, value: 1 },
            loopLength: 4,
            loopOriginBeat: 0,
            audioOffsetSeconds: null,
            audioUnwrappedOffsetSeconds: null,
            audioLoopStartSeconds: null,
            audioLoopPassEntrySeconds: null,
            audioLoopPassOriginBeat: null,
        };
        const next = {
            ...previous,
            ratio: { present: true, value: 2 },
            loopLength: 2,
            loopOriginBeat: 2.5,
            audioOffsetSeconds: -1.5,
            audioUnwrappedOffsetSeconds: 0.5,
            audioLoopStartSeconds: -2,
            audioLoopPassEntrySeconds: -1.5,
            audioLoopPassOriginBeat: 5,
        };
        const entry = makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, previous, next);

        expect(isSetClipStretchRatioSessionEntry(entry)).toBe(true);
        expect(isRestoreClipStretchStatePayload({ clipId: 'c1', expected: next, replacement: previous })).toBe(true);
        expect(isRestoreClipStretchStatePayload({ clipId: 'c1', expected: previous, replacement: next })).toBe(true);
    });

    it('rejects a beat-offset-only stretch that canonicalizes an incomplete or mistimed source state', () => {
        const previous = {
            startBeat: 5,
            endBeat: 9,
            mode: { present: true, value: 'timestretch' as const },
            ratio: { present: true, value: 1 },
            loopLength: 4,
            loopOriginBeat: 0,
            audioOffsetSeconds: null,
            audioUnwrappedOffsetSeconds: null,
            audioLoopStartSeconds: null,
            audioLoopPassEntrySeconds: null,
            audioLoopPassOriginBeat: null,
        };
        const next = {
            ...previous,
            ratio: { present: true, value: 2 },
            loopLength: 2,
            loopOriginBeat: 2.5,
            audioOffsetSeconds: -1.5,
            audioUnwrappedOffsetSeconds: 0.5,
            audioLoopStartSeconds: -2,
            audioLoopPassEntrySeconds: -1.5,
            audioLoopPassOriginBeat: 5,
        };

        const { audioLoopStartSeconds: _omitted, ...partialNext } = next;
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, previous, partialNext)
            )
        ).toBe(false);
        const { audioOffsetSeconds: _unnamed, ...partialPrevious } = previous;
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, partialPrevious, next)
            )
        ).toBe(false);
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, previous, {
                    ...next,
                    audioLoopPassOriginBeat: 6,
                })
            )
        ).toBe(false);
    });

    it('rejects stretch and fit entries whose loop transition does not scale, is partial, or is malformed', () => {
        const loopedBase = {
            ...base,
            loopLength: 8,
            loopOriginBeat: 2,
            audioLoopPassOriginBeat: 2,
        };
        const ratioNext = {
            ...loopedBase,
            endBeat: 2,
            ratio: { present: true, value: 2 },
            loopLength: 4,
            loopOriginBeat: 1,
            audioLoopPassOriginBeat: 1,
        };
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, loopedBase, {
                    ...ratioNext,
                    loopLength: 5,
                })
            )
        ).toBe(false);
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, loopedBase, {
                    ...ratioNext,
                    loopOriginBeat: 2,
                })
            )
        ).toBe(false);
        const { audioLoopPassOriginBeat: _omitted, ...partialNext } = ratioNext;
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, loopedBase, partialNext)
            )
        ).toBe(false);
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, loopedBase, {
                    ...ratioNext,
                    loopLength: Number.NaN,
                })
            )
        ).toBe(false);

        const fitPrevious = { ...loopedBase, mode: { present: true, value: 'off' as const } };
        const fitNext = {
            startBeat: 0,
            endBeat: 8,
            mode: { present: true, value: 'repitch' as const },
            ratio: { present: true, value: 0.5 },
            loopLength: 16,
            loopOriginBeat: 4,
            audioLoopPassOriginBeat: 4,
        };
        expect(
            isFitClipToBeatsSessionEntry(
                makeStretchEntry('fitClipToBeats', { clipId: 'c1', targetBeats: 8 }, fitPrevious, {
                    ...fitNext,
                    loopLength: 17,
                })
            )
        ).toBe(false);
    });

    it('keeps legacy stretch entries that omit every loop field valid', () => {
        const ratioNext = { ...base, endBeat: 2, ratio: { present: true, value: 2 } };
        expect(
            isSetClipStretchRatioSessionEntry(
                makeStretchEntry('setClipStretchRatio', { clipId: 'c1', ratio: 2 }, base, ratioNext)
            )
        ).toBe(true);
        expect(
            isSetClipStretchModeSessionEntry(
                makeStretchEntry('setClipStretchMode', { clipId: 'c1', mode: 'timestretch' }, base, {
                    ...base,
                    mode: { present: true, value: 'timestretch' },
                })
            )
        ).toBe(true);
        const ratePrevious = {
            ...base,
            mode: { present: false, value: 'off' as const },
            ratio: { present: true, value: 0.5 },
        };
        expect(
            isSetClipStretchModeSessionEntry(
                makeStretchEntry('setClipStretchMode', { clipId: 'c1', mode: 'timestretch' }, ratePrevious, {
                    ...ratePrevious,
                    mode: { present: true, value: 'timestretch' },
                })
            )
        ).toBe(true);
        expect(
            isFitClipToBeatsSessionEntry(
                makeStretchEntry('fitClipToBeats', { clipId: 'c1', targetBeats: 8 }, base, {
                    startBeat: 0,
                    endBeat: 8,
                    mode: base.mode,
                    ratio: { present: true, value: 0.5 },
                })
            )
        ).toBe(true);
    });

    it.each([
        { name: 'loop length', fields: { loopLength: 8 } },
        { name: 'loop anchor', fields: { loopOriginBeat: 2 } },
        { name: 'audio loop pass origin', fields: { audioLoopPassOriginBeat: 2 } },
    ])('rejects setClipStretchMode entries carrying $name on both snapshots', ({ fields }) => {
        const previous = { ...base, ...fields };
        const next = { ...previous, mode: { present: true, value: 'timestretch' as const } };
        expect(
            isSetClipStretchModeSessionEntry(
                makeStretchEntry('setClipStretchMode', { clipId: 'c1', mode: 'timestretch' }, previous, next)
            )
        ).toBe(false);
    });
});
