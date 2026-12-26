import { describe, it, expect, beforeEach, vi } from 'vitest';

import { type TimelineRenderModel } from '../../../models/TimelineRenderModel';
import { hitTestClipEdge } from '../hitTestClipEdge';

const { mockTimelineViewValue, mockBuildTimelineRenderModel, mockGetTrackAtY } = vi.hoisted(() => ({
    mockTimelineViewValue: { value: null } as any,
    mockBuildTimelineRenderModel: vi.fn(),
    mockGetTrackAtY: vi.fn(),
}));

vi.mock('../../../stores/timelineViewStore', () => ({
    timelineViewStore: {
        get value() {
            return mockTimelineViewValue.value;
        },
    },
}));

vi.mock('../../buildTimelineRenderModel', () => ({
    buildTimelineRenderModel: () => mockBuildTimelineRenderModel(),
}));

vi.mock('../getTrackAtY', () => ({
    getTrackAtY: (...args: any[]) => mockGetTrackAtY(...args),
}));

describe('hitTestClipEdge', () => {
    const baseModel: TimelineRenderModel = {
        dataDirty: false,
        tracks: [
            {
                id: 't1',
                name: 'One',
                index: 0,
                kind: 'midi',
                color: '#000',
                muted: false,
                soloed: false,
                height: 64,
                clips: [
                    {
                        id: 'c1',
                        startBeat: 0,
                        endBeat: 8,
                        name: 'Clip',
                        color: '#000',
                        type: 'midi',
                        muted: false,
                        midiNotes: [],
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                ],
                automationMode: 'read',
            },
        ],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        playheadPosition: 0,
        viewportStartBeat: 0,
        viewportEndBeat: 32,
        beatsPerPixel: 0.1,
        pixelsPerBeat: 10,
        trackHeight: 48,
        scrollY: 0,
        tempo: 120,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
    };

    function setup(): void {
        mockTimelineViewValue.value = { pixelsPerBeat: 10, scrollX: 0, scrollY: 0 };
        mockBuildTimelineRenderModel.mockReturnValue(baseModel);
        mockGetTrackAtY.mockReturnValue({ index: 0, id: 't1' });
    }

    beforeEach(() => {
        mockTimelineViewValue.value = null;
        mockBuildTimelineRenderModel.mockReset();
        mockGetTrackAtY.mockReset();
    });

    it('detects left edge near clip start in pixels', () => {
        setup();
        expect(hitTestClipEdge(5, 10)).toEqual({ clipId: 'c1', trackId: 't1', edge: 'left' });
    });

    it('detects right edge near clip end in pixels', () => {
        setup();
        expect(hitTestClipEdge(75, 10)).toEqual({ clipId: 'c1', trackId: 't1', edge: 'right' });
    });

    it('detects body away from edges', () => {
        setup();
        expect(hitTestClipEdge(40, 10)).toEqual({ clipId: 'c1', trackId: 't1', edge: 'body' });
    });

    it('returns null when view state is missing', () => {
        mockTimelineViewValue.value = null;
        mockBuildTimelineRenderModel.mockReturnValue(baseModel);
        mockGetTrackAtY.mockReturnValue({ index: 0, id: 't1' });
        expect(hitTestClipEdge(0, 0)).toBeNull();
    });

    it('returns null when no track lane contains the y coordinate', () => {
        setup();
        mockGetTrackAtY.mockReturnValue(null);

        expect(hitTestClipEdge(40, 500)).toBeNull();
    });

    it('returns null when the beat falls outside every clip on the hit track', () => {
        setup();
        // pixelsPerBeat is 10; x=200 -> beat 20, past the clip end (beat 8).
        expect(hitTestClipEdge(200, 10)).toBeNull();
    });

    it('falls back to a zero scroll offset when the view state omits scrollY', () => {
        mockTimelineViewValue.value = { pixelsPerBeat: 10, scrollX: 0 } as any;
        mockBuildTimelineRenderModel.mockReturnValue(baseModel);
        mockGetTrackAtY.mockReturnValue({ index: 0, id: 't1' });

        // scrollY undefined -> contentY clamps from canvasY 10 with no offset.
        expect(hitTestClipEdge(40, 10)).toEqual({ clipId: 'c1', trackId: 't1', edge: 'body' });
    });

    describe('overlapping clips', () => {
        function setupOverlap(): void {
            const model: TimelineRenderModel = {
                ...baseModel,
                tracks: [
                    {
                        ...baseModel.tracks[0]!,
                        clips: [
                            {
                                id: 'c1',
                                startBeat: 0,
                                endBeat: 8,
                                name: 'Bottom',
                                color: '#000',
                                type: 'midi',
                                muted: false,
                                midiNotes: [],
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                            },
                            {
                                id: 'c2',
                                startBeat: 4,
                                endBeat: 12,
                                name: 'Top',
                                color: '#000',
                                type: 'midi',
                                muted: false,
                                midiNotes: [],
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                            },
                        ],
                    },
                ],
            };
            mockTimelineViewValue.value = { pixelsPerBeat: 10, scrollX: 0, scrollY: 0 };
            mockBuildTimelineRenderModel.mockReturnValue(model);
            mockGetTrackAtY.mockReturnValue({ index: 0, id: 't1' });
        }

        it('hits the top clip left edge inside the overlap', () => {
            setupOverlap();
            expect(hitTestClipEdge(45, 10)).toEqual({ clipId: 'c2', trackId: 't1', edge: 'left' });
        });

        it('hits the top clip body inside the overlap', () => {
            setupOverlap();
            expect(hitTestClipEdge(60, 10)).toEqual({ clipId: 'c2', trackId: 't1', edge: 'body' });
        });

        it('hits the top clip body near the covered bottom clip right edge', () => {
            setupOverlap();
            expect(hitTestClipEdge(75, 10)).toEqual({ clipId: 'c2', trackId: 't1', edge: 'body' });
        });

        it('hits the uncovered portion of the bottom clip', () => {
            setupOverlap();
            expect(hitTestClipEdge(35, 10)).toEqual({ clipId: 'c1', trackId: 't1', edge: 'body' });
        });

        it('hits the uncovered left edge of the bottom clip', () => {
            setupOverlap();
            expect(hitTestClipEdge(5, 10)).toEqual({ clipId: 'c1', trackId: 't1', edge: 'left' });
        });
    });
});
