import { describe, expect, it } from 'vitest';

import { preservesTrimCoordinatesByActionType } from '../PreservesTrimCoordinatesByActionType';

describe('preservesTrimCoordinatesByActionType', () => {
    it('marks exactly the actions that leave clip trim coordinates alone', () => {
        const preserving = Object.entries(preservesTrimCoordinatesByActionType)
            .filter(([, preserves]) => preserves)
            .map(([type]) => type);

        expect(preserving.toSorted()).toEqual([
            'muteClip',
            'recordHostedParameterTouch',
            'renameClip',
            'setClipColor',
            'setClipFade',
            'setClipFollowAction',
            'setClipGain',
        ]);
    });

    it('answers false for an action that can move project content', () => {
        expect(preservesTrimCoordinatesByActionType.trimClipStart).toBe(false);
    });
});
