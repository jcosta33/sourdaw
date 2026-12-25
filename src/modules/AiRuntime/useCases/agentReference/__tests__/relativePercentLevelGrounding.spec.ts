import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';

/**
 * A percent figure a request states as a change is never grounded as a level.
 *
 * "lower Vocals by 5%" asks for a small cut. A linear level argument holds where the control
 * lands, so a provider answering it with `gain: 0.05` would drop the fader to near silence, and
 * one answering with its own arithmetic (0.76, or 0.75) has picked one of two readings the
 * request does not choose between. Either way the call is refused, naming the relative figure.
 * Every absolute form ("to 75%", "at 75%", "75% on Vocals", "from 80% to 60%") grounds as before.
 */

type ProjectTrack = ProjectContext['tracks'][number];
type ProviderCalls = Parameters<typeof bridgeGroundedLlmToolCalls>[0]['calls'];

function createTrack({
    id,
    name,
    gain,
    kind = 'audio',
}: {
    id: string;
    name: string;
    gain: number;
    kind?: ProjectTrack['kind'];
}): ProjectTrack {
    return {
        id,
        name,
        kind,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain,
        pan: 0,
        automationMode: 'read',
        outputId: 'master',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        sends: [],
    };
}

const projectContext: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 16,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [
        createTrack({ id: 'track-vocals', name: 'Vocals', gain: 0.8 }),
        createTrack({ id: 'track-pad', name: 'Pad', gain: 0.03 }),
        createTrack({ id: 'track-drums', name: 'Drums', gain: 0.8 }),
        createTrack({ id: 'bus-reverb', name: 'Reverb', gain: 0.8, kind: 'bus' }),
    ],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

function bridge(calls: ProviderCalls, prompt: string) {
    return bridgeGroundedLlmToolCalls({
        calls,
        prompt,
        context: projectContext,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

function setTrackGain(trackId: string, gain: number): ProviderCalls {
    return [{ name: 'setTrackGain', arguments: { trackId, gain } }];
}

function refusalReason(argument: string, raw: string): string {
    return `Provider value ${argument} cannot read "${raw}" as a level, because the request states it as a change and a percent change names no single level: ask for a target such as "to 60%" or a change in decibels such as "down 1 dB"`;
}

describe('a relative percent level request', () => {
    it.each([
        ['lower Vocals by 5%', 'track-vocals', 0.05, '5%'],
        ['turn Vocals down 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals 5%', 'track-vocals', 0.05, '5%'],
        ['make Vocals 5% quieter', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by 5 percent', 'track-vocals', 0.05, '5 percent'],
        ['raise Pad by 5%', 'track-pad', 0.05, '5%'],
        ['turn Pad up 5%', 'track-pad', 0.05, '5%'],
        ['make Pad 5% louder', 'track-pad', 0.05, '5%'],
        ['lower Vocals by about 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by exactly 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by a full 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by an additional 5%', 'track-vocals', 0.05, '5%'],
        ['turn Vocals down about 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals about 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals so it is 5% quieter', 'track-vocals', 0.05, '5%'],
        ["lower Vocals so it's 5% quieter", 'track-vocals', 0.05, '5%'],
        ['lower Vocals to about 5% quieter', 'track-vocals', 0.05, '5%'],
        ['lower Vocals to 5% quieter', 'track-vocals', 0.05, '5%'],
        ['lower the Vocals fader 5%', 'track-vocals', 0.05, '5%'],
        ['turn down Vocals 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals another 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by a good 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by at least 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by 5 %', 'track-vocals', 0.05, '5 %'],
        ['lower Vocals by 5 pct', 'track-vocals', 0.05, '5 pct'],
        ['Vocals volume minus 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by up to 5%', 'track-vocals', 0.05, '5%'],
        ['Vocals volume lowered 5%', 'track-vocals', 0.05, '5%'],
        ['Vocals volume should be lowered 5%', 'track-vocals', 0.05, '5%'],
        ['Vocals volume should be dropped 5%', 'track-vocals', 0.05, '5%'],
        ['Vocals volume decrease of 5%', 'track-vocals', 0.05, '5%'],
        ['Vocals volume reduction of 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals now 5%', 'track-vocals', 0.05, '5%'],
        ['turn Vocals down near the top by 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by 5% right now', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by 5% right away', 'track-vocals', 0.05, '5%'],
        ['turn Vocals down 5% right now', 'track-vocals', 0.05, '5%'],
        ['raise Pad by 5% right now', 'track-pad', 0.05, '5%'],
        ['lower Vocals’s volume 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals’ volume 12%', 'track-vocals', 0.12, '12%'],
        ['lower the Vocals level 5% at about 60% width', 'track-vocals', 0.05, '5%'],
        ['lower the Vocals level 5% at around 60% wet', 'track-vocals', 0.05, '5%'],
        ['lower Vocals level 5% at about 60% of the song', 'track-vocals', 0.05, '5%'],
        ['lower Vocals level 5% to about 60%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals volume 80% to about 60%', 'track-vocals', 0.6, '80%'],
        ['lower Vocals by 3 to 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by 5% to 10%', 'track-vocals', 0.1, '5%'],
        ['lower Vocals by 5% at 60% width', 'track-vocals', 0.6, '5%'],
        ['lower my Vocals 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by close to 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals by 5% right from the start', 'track-vocals', 0.05, '5%'],
        ['lower Vocals down 20% to 60%', 'track-vocals', 0.6, '20%'],
        ['lower Vocals by 20% to 60%', 'track-vocals', 0.6, '20%'],
        ['lower Vocals by 20% to 60%', 'track-vocals', 0.2, '20%'],
        ['raise Pad by 5 to 10%', 'track-pad', 0.1, '10%'],
        ['lower Vocals by 5% (to 10%)', 'track-vocals', 0.1, '5%'],
        ['lower Vocals 3 to 5%', 'track-vocals', 0.05, '5%'],
        ['turn down Vocals 3 to 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals about 3 to 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals 3 up to 5%', 'track-vocals', 0.05, '5%'],
        ['lower Vocals 5 to 10 percent', 'track-vocals', 0.1, '10 percent'],
        ['Vocals volume lowered 3 to 5%', 'track-vocals', 0.05, '5%'],
        ['raise Pad 10 to 15%', 'track-pad', 0.15, '15%'],
        ['lower Vocals by 3 to 5% right now', 'track-vocals', 0.05, '5%'],
        ['lower Vocals 3 to 5% right away', 'track-vocals', 0.05, '5%'],
        ['turn down Vocals 3 to 5 percent right from the start', 'track-vocals', 0.05, '5 percent'],
        ['lower Vocals by 5 to 10% right now', 'track-vocals', 0.1, '10%'],
        ['lower Vocals by 3 to 5% left', 'track-vocals', 0.05, '5%'],
        ['Vocals volume plus 5%', 'track-vocals', 0.05, '5%'],
        ['lower our Vocals 5%', 'track-vocals', 0.05, '5%'],
        ['lower your Vocals 5%', 'track-vocals', 0.05, '5%'],
        ['lower his Vocals 5%', 'track-vocals', 0.05, '5%'],
        ['lower her Vocals 5%', 'track-vocals', 0.05, '5%'],
        ['lower their Vocals 5%', 'track-vocals', 0.05, '5%'],
        ['set Vocals volume 5% down', 'track-vocals', 0.05, '5%'],
        ['set Vocals volume 5% down to make room', 'track-vocals', 0.05, '5%'],
        ['set Vocals volume 5% up', 'track-vocals', 0.05, '5%'],
        ['set Vocals volume 5% cut', 'track-vocals', 0.05, '5%'],
        ['set Vocals volume 5% boost', 'track-vocals', 0.05, '5%'],
        ['set Vocals volume 5% off', 'track-vocals', 0.05, '5%'],
        ['lower Vocals so that it is 5% down', 'track-vocals', 0.05, '5%'],
        ['lower Vocals to 5% down', 'track-vocals', 0.05, '5%'],
        ['lower Vocals to about 5% down', 'track-vocals', 0.05, '5%'],
        ['Vocals volume should end up 5% down', 'track-vocals', 0.05, '5%'],
        ['set Vocals volume to 10% extra', 'track-vocals', 0.1, '10%'],
        ['set Vocals volume to an additional 5% cut', 'track-vocals', 0.05, '5%'],
    ])('refuses "%s" grounded as the absolute level the figure names', (prompt, trackId, gain, raw) => {
        const result = bridge(setTrackGain(trackId, gain), prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: refusalReason('gain', raw) }]);
    });

    it.each([
        ['lower Vocals by 5%', 0.76],
        ['lower Vocals by 5%', 0.75],
        ['turn Vocals down 5%', 0.76],
    ])('refuses "%s" answered with the provider\'s own arithmetic (%s)', (prompt, gain) => {
        const result = bridge(setTrackGain('track-vocals', gain), prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: refusalReason('gain', '5%') }]);
    });

    it('refuses both calls of a request that states a relative figure and an absolute one', () => {
        const result = bridge(
            [
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.05 } },
                { name: 'setTrackGain', arguments: { trackId: 'track-drums', gain: 0.6 } },
            ],
            'lower the volume by 5% on Vocals and 60% on Drums'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
            { index: 1, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
        ]);
    });

    it.each([
        ['set master volume 5% down', { name: 'setMasterGain', arguments: { gain: 0.05 } }, 'gain', '5%'],
        [
            'send Vocals to Reverb with 10% extra level',
            { name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.1 } },
            'level',
            '10%',
        ],
        [
            'send Vocals to Reverb with 10% additional level',
            { name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.1 } },
            'level',
            '10%',
        ],
    ])('refuses "%s" when the change word follows the unit', (prompt, call, argument, raw) => {
        const result = bridge([call], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: call.name, reason: refusalReason(argument, raw) }]);
    });

    it('refuses a send level stated as a percent change', () => {
        const result = bridge(
            [{ name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.1 } }],
            'send Vocals to Reverb by 10%'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'addSend', reason: refusalReason('level', '10%') }]);
    });

    it.each([['send Vocals to Reverb so the level drops 10%']])('refuses a send level stated as "%s"', (prompt) => {
        const result = bridge(
            [{ name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.1 } }],
            prompt
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'addSend', reason: refusalReason('level', '10%') }]);
    });
});

/**
 * A scope that already states a percent landing is read by main's absolute reading, which binds
 * the landing and rejects any other value, so the relative-percent refusal yields there. Nothing
 * else about the scope changes: a scope with no landing keeps the refusal.
 */
describe('a percent request whose scope states a landing', () => {
    const MAIN_MISMATCH = 'Provider value gain does not match the user request';

    it.each([
        ['lower Vocals 80% to 60%'],
        ['lower Vocals 80% down to 60%'],
        ['set Vocals volume to 60% (20% lower)'],
        ['set Vocals volume to 60% (down 20%)'],
        ['set Vocals volume to 60% (20% quieter)'],
        ['set Vocals volume to 60% - 20% lower'],
        ['lower Vocals to 60% (20% lower)'],
        ['lower Vocals volume 80% all the way down to 60%'],
        ['lower Vocals volume 80% further down to 60%'],
        ['lower Vocals volume 80% down a bit to 60%'],
        ['lower Vocals volume 80% over to 60%'],
    ])('grounds "%s" as the landing', (prompt) => {
        const result = bridge(setTrackGain('track-vocals', 0.6), prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: 'track-vocals', gain: 0.6 } }]);
    });

    it.each([['lower Vocals 80% to 60%', 0.8]])('rejects "%s" with %s as main does', (prompt, gain) => {
        const result = bridge(setTrackGain('track-vocals', gain), prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: MAIN_MISMATCH }]);
    });

    const vocalsCall = { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.6 } };
    const drumsCall = { name: 'setTrackGain', arguments: { trackId: 'track-drums', gain: 0.05 } };

    it('grounds the landing beside a change in its own action scope', () => {
        const result = bridge([vocalsCall, drumsCall], 'set Vocals volume to 60% and lower Drums volume by 5%');

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: 'track-vocals', gain: 0.6 } }]);
        expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: refusalReason('gain', '5%') }]);
    });

    it.each([
        ['set Vocals to 60% and lower Drums by 5%'],
        ['lower Drums by 5% and set Vocals to 60%'],
        ['set Vocals to 60%, lower Drums by 5%'],
    ])('refuses the Drums change alone in "%s"', (prompt) => {
        const result = bridge([drumsCall], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: refusalReason('gain', '5%') }]);
    });

    it.each([
        ['lower Drums by 5% and Vocals to 60%'],
        ['lower Drums 5% and Vocals to 60%'],
        ['turn Drums down 5% and Vocals to 60%'],
    ])('refuses the Drums change whose scope holds the landing in "%s"', (prompt) => {
        const result = bridge([vocalsCall, drumsCall], prompt);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: 'track-vocals', gain: 0.6 } }]);
        expect(result.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: refusalReason('gain', '5%') }]);
    });

    it('still refuses a change a "to" that states no landing follows', () => {
        const result = bridge(setTrackGain('track-vocals', 0.05), 'lower Vocals 5% to make room');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: refusalReason('gain', '5%') }]);
    });
});

/**
 * A pan figure names a side, never a level. These pin the outcomes the reader gave before the
 * "right now" idiom table: a pan call grounds where the request words a pan, and a linear-level
 * call is never grounded from a pan figure.
 */
describe('a percent pan request', () => {
    const NOT_GROUNDED = 'Provider action is not grounded in the user request';

    it.each([
        ['pan Vocals right 20%', 20],
        ['pan Vocals 20% left', -20],
        ['pan Vocals 30% right', 30],
    ])('grounds the pan call for "%s"', (prompt, pan) => {
        const result = bridge([{ name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan } }], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackPan', payload: { trackId: 'track-vocals', pan } }]);
    });

    // Main's binder takes the last connector-bound figure (30%) as the level, the known class tracked
    // on #8580. The rejection is main's own mismatch, never the relative-percent refusal, which shows
    // the pan range is not read as a change.
    it('rejects a level beside a pan range with main mismatch, not the relative percent refusal', () => {
        const result = bridge(setTrackGain('track-vocals', 0.6), 'set Vocals volume to 60% panned 20 to 30% right');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: 'Provider value gain does not match the user request' },
        ]);
        expect(result.rejections[0]?.reason).not.toContain('percent change names no single level');
    });

    it('leaves a pan call without a pan verb ungrounded, as it was', () => {
        const result = bridge(
            [{ name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: 20 } }],
            'move Vocals right 20%'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackPan', reason: NOT_GROUNDED }]);
    });

    it.each([['pan Vocals right 20%'], ['pan Vocals 20% left'], ['move Vocals right 20%']])(
        'never grounds a linear level from "%s"',
        (prompt) => {
            const result = bridge(setTrackGain('track-vocals', 0.2), prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: NOT_GROUNDED }]);
        }
    );
});

describe('level requests the relative percent refusal leaves alone', () => {
    it('still grounds a send level stated as a landing', () => {
        const result = bridge(
            [{ name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.6 } }],
            'send Vocals to Reverb at 60%'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            {
                type: 'addSend',
                payload: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.6, expectedAbsent: true },
            },
        ]);
    });

    it.each([['send Vocals up to Reverb 60%'], ['set up a 60% send from Vocals to Reverb']])(
        'still grounds a send level stated as "%s"',
        (prompt) => {
            const result = bridge(
                [{ name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.6 } }],
                prompt
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                {
                    type: 'addSend',
                    payload: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.6, expectedAbsent: true },
                },
            ]);
        }
    );

    it('still grounds a send level stated as a landing before a trailing phrase', () => {
        const result = bridge(
            [{ name: 'addSend', arguments: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.6 } }],
            'send Vocals to Reverb at 60% up front'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            {
                type: 'addSend',
                payload: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.6, expectedAbsent: true },
            },
        ]);
    });

    it('still grounds a relative decibel change', () => {
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -3 } }],
            'turn Vocals down 3 dB'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: 'track-vocals', deltaDb: -3 } }]);
    });

    it('still grounds an absolute level beside a percent pan', () => {
        const result = bridge(
            [
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.5 } },
                { name: 'setTrackPan', arguments: { trackId: 'track-drums', pan: -20 } },
            ],
            'set Vocals volume to 50% and pan Drums 20% left'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: 'track-vocals', gain: 0.5 } },
            { type: 'setTrackPan', payload: { trackId: 'track-drums', pan: -20 } },
        ]);
    });
});

describe('an absolute percent level request', () => {
    it.each([
        ['set Vocals volume to 75%', 0.75],
        ['lower Vocals to 60%', 0.6],
        ['turn Vocals down to 60%', 0.6],
        ['lower Vocals down to 60%', 0.6],
        ['set Vocals volume to 60% up front', 0.6],
        ['set Vocals volume to 60% cut through the mix', 0.6],
        ['set Vocals volume to roughly 60% cut through the mix', 0.6],
        ['set Vocals volume to about 60% up in the mix', 0.6],
        ['Vocals volume down toward 60%', 0.6],
        ['Vocals volume down towards 60%', 0.6],
        ['Vocals volume down near 60%', 0.6],
        ['Vocals volume lowered towards 60%', 0.6],
        ['Vocals volume should end up around 60%', 0.6],
        ['Vocals volume should end up 60%', 0.6],
        ['Vocals volume ends up 60%', 0.6],
        ['lower Vocals volume landing on 60%', 0.6],
        ['lower Vocals volume aiming for 60%', 0.6],
        ['lower Vocals volume reaching 60%', 0.6],
        ['lower Vocals volume I want 60%', 0.6],
        ['set up Vocals volume 60%', 0.6],
        ['lower Vocals volume: 60%', 0.6],
        ['lower Vocals volume = 60%', 0.6],
        ['lower Vocals volume -> 60%', 0.6],
        ['lower Vocals volume (60%)', 0.6],
        ['Vocals volume down nearer 60%', 0.6],
        ['Vocals volume down approaching 60%', 0.6],
        ['lower Vocals from 80% to 60%', 0.6],
        ['set the gain at 60% on Vocals', 0.6],
        ['set Vocals volume to 60% now', 0.6],
        ['lower Vocals now to 60%', 0.6],
        ['lower Vocals from 80% down to 60%', 0.6],
        ['set Vocals volume from 80% down to 60%', 0.6],
        ['set Vocals volume 80% down to 60%', 0.6],
        ['set Vocals volume 60% up front', 0.6],
        ['set Vocals volume 60% up-front', 0.6],
        ['set Vocals volume 60% up in the mix', 0.6],
        ['set Vocals volume 60% cut through the mix', 0.6],
        ['set Vocals volume 60% cut-through', 0.6],
    ])('grounds "%s" as the level it names (%s)', (prompt, gain) => {
        const result = bridge(setTrackGain('track-vocals', gain), prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: 'track-vocals', gain } }]);
    });

    // `setTrackGain.intentPhrases` omits "level", so the bridge rejects this as ungrounded before
    // grounding accepts it; assert it is not rejected as a relative percent change.
    it('does not refuse "set Vocals level 60% up in the mix" as a relative percent change', () => {
        const result = bridge(setTrackGain('track-vocals', 0.6), 'set Vocals level 60% up in the mix');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
        ]);
        expect(result.rejections[0]?.reason).not.toContain('percent change names no single level');
    });

    it.each([
        ['lower Vocals to about 60%', 'track-vocals', 0.6],
        ['lower Vocals to exactly 60%', 'track-vocals', 0.6],
        ['lower Vocals to roughly 60%', 'track-vocals', 0.6],
        ['turn Vocals down to approximately 60%', 'track-vocals', 0.6],
        ['lower Vocals so it is 60%', 'track-vocals', 0.6],
        ['lower Vocals to no more than 60%', 'track-vocals', 0.6],
        ['raise Pad to a full 100%', 'track-pad', 1],
        ['raise Pad from 30% up to 60%', 'track-pad', 0.6],
        ['set Vocals volume to 60% more or less', 'track-vocals', 0.6],
        ['set Vocals volume to 60%, more or less', 'track-vocals', 0.6],
        ['lower Vocals to a solid 60%', 'track-vocals', 0.6],
        ['lower Vocals to somewhere near 60%', 'track-vocals', 0.6],
        ['lower Vocals until it reads 60%', 'track-vocals', 0.6],
        ['lower Vocals so it would be 60%', 'track-vocals', 0.6],
        ['lower Vocals making it 60%', 'track-vocals', 0.6],
        ['lower Vocals to 60% (currently 80%)', 'track-vocals', 0.6],
        ['lower Vocals to 60% for the last 50% of the song', 'track-vocals', 0.6],
    ])('grounds "%s" as the level it lands at across a hedge (%s)', (prompt, trackId, gain) => {
        const result = bridge(setTrackGain(trackId, gain), prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId, gain } }]);
    });
});

/**
 * Every action that takes a linear level argument refuses a percent change, not only the track
 * fader and the add-send form. The project below adds the clip, send, VCA group and automation
 * lane those actions target.
 */
describe('a relative percent level request on every linear-level action', () => {
    const otherTracks = projectContext.tracks.filter((track) => track.id !== 'track-vocals');
    const richContext: ProjectContext = {
        ...projectContext,
        tracks: [
            {
                ...createTrack({ id: 'track-vocals', name: 'Vocals', gain: 0.8 }),
                clipCount: 1,
                clips: [{ id: 'clip-verse', name: 'Verse', type: 'audio', startBeat: 0, endBeat: 16, noteCount: 0 }],
                sends: [{ busId: 'bus-reverb', level: 0.5, preFader: false }],
            },
            ...otherTracks,
            { ...createTrack({ id: 'vca-drums', name: 'Drum VCA', gain: 1 }), kind: 'vca' as const },
        ],
        automationLanes: [
            {
                id: 'lane-vocals-volume',
                trackId: 'track-vocals',
                parameterId: 'gain',
                name: 'Gain',
                enabled: true,
                minValue: 0,
                maxValue: 1,
                points: [],
            },
        ],
    };

    it.each([
        ['change master volume by 5%', { name: 'setMasterGain', arguments: { gain: 0.05 } }, 'gain'],
        ['change metronome volume by 5%', { name: 'setMetronomeVolume', arguments: { volume: 0.05 } }, 'volume'],
        [
            'change vca volume on the Drum VCA by 5%',
            { name: 'setTrackGain', arguments: { trackId: 'vca-drums', gain: 0.05 } },
            'gain',
        ],
        [
            'change send on Vocals to Reverb by 5%',
            { name: 'setSend', arguments: { trackId: 'track-vocals', busId: 'bus-reverb', level: 0.05 } },
            'level',
        ],
        [
            'set clip gain on Verse by 5%',
            { name: 'setClipGain', arguments: { clipId: 'clip-verse', gain: 0.05 } },
            'gain',
        ],
        [
            'add automation point to Gain on Vocals at beat 4 by 5%',
            { name: 'addAutomationPoint', arguments: { laneId: 'lane-vocals-volume', beat: 4, value: 0.05 } },
            'value',
        ],
    ])('refuses "%s" as the absolute level the figure names', (prompt, call, argument) => {
        const result = bridgeGroundedLlmToolCalls({
            calls: [call],
            prompt,
            context: richContext,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: call.name, reason: refusalReason(argument, '5%') }]);
    });
});
