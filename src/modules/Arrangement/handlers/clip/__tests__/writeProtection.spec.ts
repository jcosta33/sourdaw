import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { trackStore } from '../../../stores/trackStore';
import { admitWriteTargets, findWriteProtectionRefusal } from '../writeProtection';

function seedProject(): void {
    trackStore.set({
        tracks: [
            TrackDummy.create({
                id: 'open',
                name: 'Open Track',
                clips: [
                    ClipDummy.create({ id: 'free', trackId: 'open', name: 'Free Clip', startBeat: 0, endBeat: 4 }),
                    ClipDummy.create({
                        id: 'held',
                        trackId: 'open',
                        name: 'Held Clip',
                        startBeat: 4,
                        endBeat: 8,
                        locked: true,
                    }),
                ],
            }),
            TrackDummy.create({
                id: 'frozen',
                name: 'Frozen Track',
                frozen: true,
                clips: [
                    ClipDummy.create({ id: 'baked', trackId: 'frozen', name: 'Baked Clip', startBeat: 0, endBeat: 4 }),
                ],
            }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
}

function seedAlternativeNameCollision(
    showVariationLanes: boolean,
    ownerVisibility: 'visible' | 'hidden' | 'hidden-descendant' | 'collapsed-grandchild' = 'visible'
): void {
    const parentIds = {
        visible: null,
        hidden: null,
        'hidden-descendant': 'folder',
        'collapsed-grandchild': 'inner-folder',
    } as const;
    const tracks = [
        TrackDummy.create({
            id: 'open',
            name: 'Open Track',
            parentId: parentIds[ownerVisibility],
            hidden: ownerVisibility === 'hidden',
            activeAlternativeId: 'active',
            showVariationLanes,
            clips: [
                ClipDummy.create({
                    id: 'held',
                    trackId: 'open',
                    name: 'Repeated Clip',
                    startBeat: 4,
                    endBeat: 8,
                    locked: true,
                }),
            ],
            alternatives: [
                { id: 'active', name: 'Active', clips: [] },
                {
                    id: 'inactive',
                    name: 'Inactive',
                    clips: [
                        ClipDummy.create({
                            id: 'other',
                            trackId: 'open',
                            name: 'Repeated Clip',
                            startBeat: 0,
                            endBeat: 4,
                        }),
                    ],
                },
            ],
        }),
    ];
    if (ownerVisibility === 'hidden-descendant') {
        tracks.unshift(TrackDummy.create({ id: 'folder', name: 'Hidden Folder', kind: 'folder', hidden: true }));
    }
    if (ownerVisibility === 'collapsed-grandchild') {
        tracks.unshift(TrackDummy.create({ id: 'inner-folder', kind: 'folder', parentId: 'outer-folder' }));
        tracks.unshift(TrackDummy.create({ id: 'outer-folder', kind: 'folder', collapsed: true }));
    }
    trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
}

const hiddenAlternativeOwnerCases = [
    { description: 'a hidden owning track', ownerVisibility: 'hidden' },
    { description: 'an owning track descended from a hidden folder', ownerVisibility: 'hidden-descendant' },
] as const;

function seedRepeatedTrackNameCollision(descendant: boolean, collapsed = false): void {
    const tracks = [
        TrackDummy.create({
            id: 'frozen',
            name: 'Repeated Track',
            frozen: true,
            clips: [ClipDummy.create({ id: 'baked', name: 'Baked Clip' })],
        }),
    ];
    if (descendant) {
        tracks.push(
            TrackDummy.create({
                id: 'folder',
                name: collapsed ? 'Collapsed Folder' : 'Hidden Folder',
                kind: 'folder',
                hidden: !collapsed,
                collapsed,
            })
        );
    }
    tracks.push(
        TrackDummy.create({
            id: 'hidden-match',
            name: 'Repeated Track',
            parentId: descendant ? 'folder' : null,
            hidden: !descendant,
        })
    );
    trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
}

function seedNestedTrackNameCollision(cyclic: boolean): void {
    trackStore.set({
        tracks: [
            TrackDummy.create({
                id: 'frozen',
                name: 'Repeated Track',
                frozen: true,
                clips: [ClipDummy.create({ id: 'baked', name: 'Baked Clip' })],
            }),
            TrackDummy.create({
                id: 'outer-folder',
                kind: 'folder',
                parentId: cyclic ? 'inner-folder' : null,
                collapsed: !cyclic,
            }),
            TrackDummy.create({ id: 'inner-folder', kind: 'folder', parentId: 'outer-folder' }),
            TrackDummy.create({ id: 'grandchild', name: 'Repeated Track', parentId: 'inner-folder' }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
}

const hiddenTrackCases = [
    { description: 'a same-named hidden track', descendant: false },
    { description: 'a same-named descendant of a hidden folder', descendant: true },
];

describe('findWriteProtectionRefusal', () => {
    beforeEach(() => {
        timelineEditingStore.set(defaultTimelineEditingState);
        seedProject();
    });

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        timelineEditingStore.set(defaultTimelineEditingState);
    });

    it('admits targets nothing protects, and targets the project does not hold', () => {
        expect(findWriteProtectionRefusal({ clipIds: ['free', 'missing'], trackIds: ['open', 'missing'] })).toBeNull();
        expect(findWriteProtectionRefusal({})).toBeNull();
    });

    it('names the first locked clip and its owning track among several declared clips', () => {
        expect(findWriteProtectionRefusal({ clipIds: ['free', 'held', 'baked'] })).toBe(
            'Clip "Held Clip" on track "Open Track" is locked'
        );
    });

    it('names the frozen track holding a declared clip', () => {
        expect(findWriteProtectionRefusal({ clipIds: ['baked'] })).toBe('Track "Frozen Track" is frozen');
    });

    it('names a declared frozen track', () => {
        expect(findWriteProtectionRefusal({ trackIds: ['open', 'frozen'] })).toBe('Track "Frozen Track" is frozen');
    });

    it('keeps a direct locked-clip refusal ahead of its owning track freeze', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'frozen',
                    name: 'Frozen Track',
                    frozen: true,
                    clips: [ClipDummy.create({ id: 'held', name: 'Held Clip', locked: true })],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
            'Clip "Held Clip" on track "Frozen Track" is locked'
        );
    });

    it('names the protected clip in a time edit and admits one past every clip', () => {
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
            'Clip "Held Clip" on track "Open Track" is locked and this edit would move it; unlock the clip first'
        );
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 8 })).toBeNull();
    });

    it('refuses a time edit for a locked clip held by an inactive alternative', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'open',
                    name: 'Open Track',
                    activeAlternativeId: 'active',
                    clips: [],
                    alternatives: [
                        { id: 'active', name: 'Active', clips: [] },
                        {
                            id: 'inactive',
                            name: 'Inactive',
                            clips: [
                                ClipDummy.create({
                                    id: 'alternative-locked',
                                    trackId: 'open',
                                    name: 'Alternative Locked Clip',
                                    startBeat: 4,
                                    endBeat: 8,
                                    locked: true,
                                }),
                            ],
                        },
                    ],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
            'Clip "Alternative Locked Clip" on track "Open Track" is locked and this edit would move it; unlock the clip first'
        );
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 8 })).toBeNull();
    });

    it('refuses a time edit for a frozen track holding only an inactive-alternative clip', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'frozen-alternative',
                    name: 'Frozen Alternative Track',
                    frozen: true,
                    activeAlternativeId: 'active',
                    clips: [],
                    alternatives: [
                        { id: 'active', name: 'Active', clips: [] },
                        {
                            id: 'inactive',
                            name: 'Inactive',
                            clips: [
                                ClipDummy.create({
                                    id: 'alternative-held',
                                    trackId: 'frozen-alternative',
                                    name: 'Alt Held Clip',
                                    startBeat: 4,
                                    endBeat: 8,
                                    locked: true,
                                }),
                            ],
                        },
                    ],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
            'Track "Frozen Alternative Track" is frozen and holds clip "Alt Held Clip", which this edit would move; unfreeze the track first'
        );
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 8 })).toBeNull();
    });

    it('keeps a time-edit track freeze ahead of its clip lock and retains the unfreeze guidance', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'frozen',
                    name: 'Frozen Track',
                    frozen: true,
                    clips: [ClipDummy.create({ id: 'held', name: 'Held Clip', locked: true })],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 0 })).toBe(
            'Track "Frozen Track" is frozen and holds clip "Held Clip", which this edit would move; unfreeze the track first'
        );
    });

    it('disambiguates repeated clip names on one track in direct and time-edit refusals', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'open',
                    name: 'Open Track',
                    clips: [
                        ClipDummy.create({ id: 'other', name: 'Repeated Clip', startBeat: 0, endBeat: 4 }),
                        ClipDummy.create({
                            id: 'held',
                            name: 'Repeated Clip',
                            startBeat: 4,
                            endBeat: 8,
                            locked: true,
                        }),
                    ],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
            'Clip "Repeated Clip" (held) on track "Open Track" is locked'
        );
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
            'Clip "Repeated Clip" (held) on track "Open Track" is locked and this edit would move it; unlock the clip first'
        );
    });

    it('disambiguates a direct refusal against a same-named displayed inactive-alternative clip', () => {
        seedAlternativeNameCollision(true);

        expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
            'Clip "Repeated Clip" (held) on track "Open Track" is locked'
        );
    });

    it('disambiguates a time-operation refusal against a same-named displayed inactive-alternative clip', () => {
        seedAlternativeNameCollision(true);

        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
            'Clip "Repeated Clip" (held) on track "Open Track" is locked and this edit would move it; unlock the clip first'
        );
    });

    it('does not qualify a direct refusal for a same-named hidden inactive-alternative clip', () => {
        seedAlternativeNameCollision(false);

        expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
            'Clip "Repeated Clip" on track "Open Track" is locked'
        );
    });

    it('does not qualify a time-operation refusal for a same-named hidden inactive-alternative clip', () => {
        seedAlternativeNameCollision(false);

        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
            'Clip "Repeated Clip" on track "Open Track" is locked and this edit would move it; unlock the clip first'
        );
    });

    it.each(hiddenAlternativeOwnerCases)(
        'does not qualify direct or time-operation refusals for alternatives on $description',
        ({ ownerVisibility }) => {
            seedAlternativeNameCollision(true, ownerVisibility);

            expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
                'Clip "Repeated Clip" on track "Open Track" is locked'
            );
            expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
                'Clip "Repeated Clip" on track "Open Track" is locked and this edit would move it; unlock the clip first'
            );
        }
    );

    it.each(hiddenAlternativeOwnerCases)(
        'qualifies direct and time-operation refusals for alternatives on $description when hidden tracks are shown',
        ({ ownerVisibility }) => {
            seedAlternativeNameCollision(true, ownerVisibility);
            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });

            expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
                'Clip "Repeated Clip" (held) on track "Open Track" is locked'
            );
            expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
                'Clip "Repeated Clip" (held) on track "Open Track" is locked and this edit would move it; unlock the clip first'
            );
        }
    );

    it('does not qualify direct or time-operation refusals for alternatives on an outer-collapsed inner-expanded grandchild', () => {
        seedAlternativeNameCollision(true, 'collapsed-grandchild');

        expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
            'Clip "Repeated Clip" on track "Open Track" is locked'
        );
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
            'Clip "Repeated Clip" on track "Open Track" is locked and this edit would move it; unlock the clip first'
        );
    });

    it('does not count the active alternative stale stored copy as a name collision', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'open',
                    name: 'Open Track',
                    activeAlternativeId: 'active',
                    showVariationLanes: true,
                    clips: [ClipDummy.create({ id: 'held', name: 'Held Clip', endBeat: 8, locked: true })],
                    alternatives: [
                        {
                            id: 'active',
                            name: 'Active',
                            clips: [ClipDummy.create({ id: 'stale', name: 'Held Clip' })],
                        },
                    ],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
            'Clip "Held Clip" on track "Open Track" is locked'
        );
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toBe(
            'Clip "Held Clip" on track "Open Track" is locked and this edit would move it; unlock the clip first'
        );
    });

    it('uses distinct owning track names to distinguish repeated clip names without exposing ids', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'first',
                    name: 'First Track',
                    clips: [ClipDummy.create({ id: 'free', name: 'Repeated Clip' })],
                }),
                TrackDummy.create({
                    id: 'second',
                    name: 'Second Track',
                    clips: [ClipDummy.create({ id: 'held', name: 'Repeated Clip', locked: true })],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
            'Clip "Repeated Clip" on track "Second Track" is locked'
        );
    });

    it('disambiguates repeated track names in direct and time-edit refusals', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'frozen-a',
                    name: 'Repeated Track',
                    frozen: true,
                    clips: [ClipDummy.create({ id: 'baked', name: 'Baked Clip' })],
                }),
                TrackDummy.create({ id: 'open-b', name: 'Repeated Track' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        expect(findWriteProtectionRefusal({ trackIds: ['frozen-a'] })).toBe(
            'Track "Repeated Track" (frozen-a) is frozen'
        );
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 0 })).toBe(
            'Track "Repeated Track" (frozen-a) is frozen and holds clip "Baked Clip", which this edit would move; unfreeze the track first'
        );
    });

    it.each(hiddenTrackCases)(
        'does not qualify direct or time-operation refusals for $description',
        ({ descendant }) => {
            seedRepeatedTrackNameCollision(descendant);

            expect(findWriteProtectionRefusal({ trackIds: ['frozen'] })).toBe('Track "Repeated Track" is frozen');
            expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 0 })).toBe(
                'Track "Repeated Track" is frozen and holds clip "Baked Clip", which this edit would move; unfreeze the track first'
            );
        }
    );

    it.each(hiddenTrackCases)(
        'qualifies direct and time-operation refusals for $description when hidden tracks are shown',
        ({ descendant }) => {
            seedRepeatedTrackNameCollision(descendant);
            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });

            expect(findWriteProtectionRefusal({ trackIds: ['frozen'] })).toBe(
                'Track "Repeated Track" (frozen) is frozen'
            );
            expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 0 })).toBe(
                'Track "Repeated Track" (frozen) is frozen and holds clip "Baked Clip", which this edit would move; unfreeze the track first'
            );
        }
    );

    it('does not qualify direct or time-operation refusals for a same-named descendant of a collapsed folder', () => {
        seedRepeatedTrackNameCollision(true, true);

        expect(findWriteProtectionRefusal({ trackIds: ['frozen'] })).toBe('Track "Repeated Track" is frozen');
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 0 })).toBe(
            'Track "Repeated Track" is frozen and holds clip "Baked Clip", which this edit would move; unfreeze the track first'
        );
    });

    it('does not qualify direct or time-operation refusals for an outer-collapsed inner-expanded grandchild', () => {
        seedNestedTrackNameCollision(false);

        expect(findWriteProtectionRefusal({ trackIds: ['frozen'] })).toBe('Track "Repeated Track" is frozen');
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 0 })).toBe(
            'Track "Repeated Track" is frozen and holds clip "Baked Clip", which this edit would move; unfreeze the track first'
        );
    });

    it('keeps direct and time-operation refusals qualified through an expanded ancestry cycle', () => {
        seedNestedTrackNameCollision(true);

        expect(findWriteProtectionRefusal({ trackIds: ['frozen'] })).toBe('Track "Repeated Track" (frozen) is frozen');
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 0 })).toBe(
            'Track "Repeated Track" (frozen) is frozen and holds clip "Baked Clip", which this edit would move; unfreeze the track first'
        );
    });

    it('disambiguates a locked clip owning track when track names repeat', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'first', name: 'Repeated Track' }),
                TrackDummy.create({
                    id: 'second',
                    name: 'Repeated Track',
                    clips: [ClipDummy.create({ id: 'held', name: 'Held Clip', locked: true })],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        expect(findWriteProtectionRefusal({ clipIds: ['held'] })).toBe(
            'Clip "Held Clip" on track "Repeated Track" (second) is locked'
        );
    });

    it('reads the targets a handler declares from the action payload', () => {
        const admit = admitWriteTargets((action: { payload: { clipIds: string[] } }) => ({
            clipIds: action.payload.clipIds,
        }));

        expect(admit({ payload: { clipIds: ['free'] } })).toBeNull();
        expect(admit({ payload: { clipIds: ['free', 'held'] } })).toBe(
            'Clip "Held Clip" on track "Open Track" is locked'
        );
    });
});
