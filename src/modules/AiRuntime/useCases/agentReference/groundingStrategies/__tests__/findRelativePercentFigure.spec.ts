import { describe, expect, it } from 'vitest';

import { findRelativePercentFigure } from '../findRelativePercentFigure';
import { PROJECT_REFERENCE_MASK_GLYPH } from '../maskProjectReferences';

/**
 * The closed change grammar on its own, over scopes masked as the bridge masks them. The bridge
 * reaches this reader only for verbs it grounds, so a verb it does not ground ("bring", "pull")
 * is read here directly.
 */

const TRACK = PROJECT_REFERENCE_MASK_GLYPH.repeat(6);
const REVERB = PROJECT_REFERENCE_MASK_GLYPH.repeat(6);

describe('findRelativePercentFigure', () => {
    it.each([
        [`bring down ${TRACK} 5%`],
        [`pull down the ${TRACK} fader 5%`],
        [`bring up ${TRACK} 5%`],
        [`knock ${TRACK} down 5%`],
        [`lower ${TRACK} send to ${REVERB} 5%`],
        [`lower ${TRACK} 5%`],
        [`turn down ${TRACK} 5%`],
        [`${TRACK} volume lowered 5%`],
        [`lower the ${TRACK} fader 5%`],
        [`lower ${TRACK} now 5%`],
        [`lower ${TRACK} 5% to make room`],
        [`lower the ${TRACK} level 5% at about 60% width`],
        [`lower the ${TRACK} level 5% at around 60% wet`],
        [`lower ${TRACK} level 5% at about 60% of the song`],
        [`lower ${TRACK} by 5% to about 60%`],
        [`lower ${TRACK} by 5% right now`],
        [`lower ${TRACK} by 5% right away`],
        [`turn ${TRACK} down 5% right now`],
        [`lower ${TRACK}’s volume 5%`],
        [`lower ${TRACK}’ volume 5%`],
        [`lower ${TRACK} by 3 to 5%`],
        [`lower ${TRACK} by 5% to 10%`],
        [`lower ${TRACK} by 5% at 60% width`],
        [`lower my ${TRACK} 5%`],
        [`lower ${TRACK} by close to 5%`],
        [`lower ${TRACK} by 5% right from the start`],
        [`lower ${TRACK} by 5% (to 10%)`],
        [`lower ${TRACK} by 3 to 5% right now`],
        [`lower ${TRACK} 3 to 5% right away`],
        [`lower ${TRACK} by 3 to 5% left`],
        [`${TRACK} volume plus 5%`],
        [`lower our ${TRACK} 5%`],
        [`lower your ${TRACK} 5%`],
        [`lower his ${TRACK} 5%`],
        [`lower her ${TRACK} 5%`],
        [`lower their ${TRACK} 5%`],
    ])('reads "%s" as a change of 5%%', (scope) => {
        expect(findRelativePercentFigure(scope)?.raw).toBe('5%');
    });

    it.each([
        [`lower ${TRACK} down 20% to 60%`, '20%'],
        [`lower ${TRACK} by 20% to 60%`, '20%'],
        [`raise ${TRACK} by 5 to 10%`, '10%'],
        [`lower ${TRACK} 3 to 5%`, '5%'],
        [`raise ${TRACK} 10 to 15%`, '15%'],
        [`lower ${TRACK} by 5 to 10% right now`, '10%'],
    ])('reads "%s" as a change of %s, a narrow word reaching before the landing', (scope, raw) => {
        expect(findRelativePercentFigure(scope)?.raw).toBe(raw);
    });

    it('reads a hedged "to about 60%" as a landing main binds', () => {
        expect(findRelativePercentFigure(`lower ${TRACK} volume 80% to about 60%`)).toBeNull();
        expect(findRelativePercentFigure(`lower ${TRACK} level 5% to about 60%`)).toBeNull();
    });

    it.each([[`lower ${TRACK} by up to 5%`], [`lower ${TRACK} to about 5% quieter`], [`lower ${TRACK} to 5% quieter`]])(
        'reads "%s" as a change of 5%%, no landing standing apart from it',
        (scope) => {
            expect(findRelativePercentFigure(scope)?.raw).toBe('5%');
        }
    );

    it.each([
        [`set ${TRACK} volume 5% down`, '5%'],
        [`set ${TRACK} volume 5% down to make room`, '5%'],
        [`set ${TRACK} volume 5% down to taste`, '5%'],
        [`set ${TRACK} volume 5% down to the 2nd chorus`, '5%'],
        [`set ${TRACK} volume 5% down to 4 bars`, '5%'],
        [`set ${TRACK} volume 5% up to balance it`, '5%'],
        [`set master volume 5% down`, '5%'],
        [`lower ${TRACK} so that it is 5% down`, '5%'],
        [`lower ${TRACK} to 5% down`, '5%'],
        [`lower ${TRACK} to about 5% down`, '5%'],
        [`${TRACK} volume should end up 5% down`, '5%'],
        [`set ${TRACK} volume to 10% extra`, '10%'],
        [`set ${TRACK} volume to an additional 5% cut`, '5%'],
        [`send ${TRACK} to ${REVERB} with 10% extra level`, '10%'],
        [`set ${TRACK} volume 5% up`, '5%'],
        [`send ${TRACK} to ${REVERB} with 10% additional level`, '10%'],
        [`set ${TRACK} volume 5% further`, '5%'],
        [`set ${TRACK} volume 5% cut`, '5%'],
        [`set ${TRACK} volume 5% boost`, '5%'],
        [`set ${TRACK} volume 5% drop`, '5%'],
        [`set ${TRACK} volume 5% reduction`, '5%'],
        [`set ${TRACK} volume 5% decrease`, '5%'],
        [`set ${TRACK} volume 5% increase`, '5%'],
        [`set ${TRACK} volume 5% off`, '5%'],
    ])('reads "%s" as a change of %s stated after the unit', (scope, raw) => {
        expect(findRelativePercentFigure(scope)?.raw).toBe(raw);
    });

    it.each([
        [`bring ${TRACK} down to 60%`],
        [`lower ${TRACK} to 60%`],
        [`set ${TRACK} volume to 60%`],
        [`set ${TRACK} volume 60%`],
        [`${TRACK} volume 60% to cut through`],
        [`set ${TRACK} volume to 60% now`],
        [`set ${TRACK} volume 80% down to 60%`],
        [`set ${TRACK} volume from 80% down to 60%`],
        [`set ${TRACK} volume from 80% down to about 60%`],
        [`set ${TRACK} volume 80% down to about 60%`],
        [`set ${TRACK} volume 80% down to no more than 60%`],
        [`set ${TRACK} volume 80% down to somewhere near 60%`],
        [`set ${TRACK} volume 30% up to 60%`],
        [`set ${TRACK} volume 30% up to about 60%`],
        [`set ${TRACK} volume to 60% up front`],
        [`set ${TRACK} volume to 60% cut through the mix`],
        [`set ${TRACK} volume 60% up front`],
        [`set ${TRACK} volume 60% up-front`],
        [`set ${TRACK} volume 60% up in the mix`],
        [`set ${TRACK} level 60% up in the mix`],
        [`set ${TRACK} volume 60% cut through the mix`],
        [`set ${TRACK} volume 60% cut-through`],
        [`set ${TRACK} volume to roughly 60% cut through the mix`],
        [`set ${TRACK} volume to about 60% up in the mix`],
        [`send ${TRACK} to ${REVERB} at 60% up front`],
        [`${TRACK} volume down toward 60%`],
        [`${TRACK} volume should end up around 60%`],
        [`set up ${TRACK} volume 60%`],
        [`lower ${TRACK} volume: 60%`],
        [`lower ${TRACK} volume landing on 60%`],
        [`set ${TRACK} volume to 60% (20% lower)`],
        [`set ${TRACK} volume to 60% (down 20%)`],
        [`set ${TRACK} volume to 60% (20% quieter)`],
        [`set ${TRACK} volume to 60% - 20% lower`],
        [`lower ${TRACK} to 60% (20% lower)`],
        [`lower ${TRACK} volume 80% all the way down to 60%`],
        [`lower ${TRACK} volume 80% further down to 60%`],
        [`lower ${TRACK} volume 80% down a bit to 60%`],
        [`lower ${TRACK} volume 80% over to 60%`],
        [`lower ${TRACK} 80% to 60%`],
        [`lower ${TRACK} 80% down to 60%`],
        [`pan it 20% left`],
        [`pan ${TRACK} 20% right`],
        [`pan ${TRACK} right 20%`],
        [`pan ${TRACK} 30% right`],
        [`set ${TRACK} volume to 60% panned 20 to 30% right`],
        [`move ${TRACK} right 20%`],
    ])('reads "%s" as no change', (scope) => {
        expect(findRelativePercentFigure(scope)).toBeNull();
    });
});
