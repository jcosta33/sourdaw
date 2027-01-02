import { type DeviceParameterGuidance } from '../DeviceParameterTypes';

import { parameterGuidance } from './DescriptorGuidance';
import { NO_SOURCE_SPECIFIC_MODULATION, instrumentGuidance } from './GuidanceProfiles';

/**
 * Guidance for the Faust Morphing Synth, Additive Synth and Physical Model
 * String instruments. They share the polyphonic voice contract where the
 * allocator writes `freq`, `gate` and `gain` (velocity / 127) on note-on.
 */

const noExternalModulation = NO_SOURCE_SPECIFIC_MODULATION;

export const MORPHING_SYNTH_GUIDANCE = instrumentGuidance(
    'Play a single-oscillator voice whose waveform crossfades from sine through triangle and saw to square under an ADSR and note velocity.',
    [
        'Each voice multiplies the crossed waveform by its ADSR and gain; note-on sets gain to velocity/127 and up to eight voices sum into the same output.',
    ],
    [
        'morph selects the waveform, the ADSR stages shape the amplitude, gain carries note velocity and freq and gate are written per voice.',
    ],
    ['With morph at the saw or square segment a dense full-velocity chord of eight voices can exceed full scale.']
);

export const MORPHING_SYNTH_PARAMETER_GUIDANCE: Readonly<Record<string, DeviceParameterGuidance>> = {
    morph: parameterGuidance(
        'Waveform crossfade position across four oscillators',
        'Moves the voice from sine (0) through triangle (one third) and saw (two thirds) to square (1) by linear crossfades between adjacent waves.',
        0,
        0.8,
        [
            'The four waveform levels are linear in morph; gain scales the chosen wave and attack, decay, sustain and release shape its envelope.',
        ],
        [
            'At exact segment boundaries only one of sine, triangle, saw or square is heard; moving just past introduces a phase-misaligned neighbouring wave that changes the timbre.',
        ],
        noExternalModulation
    ),
    attack: parameterGuidance(
        'Amplitude-envelope attack time',
        'Sets the linear rise from silence to full level after note-on.',
        0.001,
        0.05,
        ['decay starts only after the attack completes; morph changes the waveform being heard during the rise.'],
        [
            'An attack longer than the note never reaches full level, and the release then fades from wherever the rise stopped.',
        ],
        noExternalModulation
    ),
    decay: parameterGuidance(
        'Amplitude-envelope decay time',
        'Sets the linear fall from full level to the sustain level.',
        0.05,
        1,
        [
            'Has no audible effect when sustain is 1, since the envelope is already at its sustain level after the attack.',
        ],
        ['A short decay with a low sustain turns every note into a pluck that fades under held chords.'],
        noExternalModulation
    ),
    sustain: parameterGuidance(
        'Amplitude-envelope sustain level',
        'Sets the held level while the key stays down.',
        0.2,
        0.9,
        ['decay sets how fast the level reaches sustain; release fades from it after note-off.'],
        [
            'At 0 held notes fall silent after decay yet remain allocated until note-off, so silent held notes still occupy their share of the eight voices.',
        ],
        noExternalModulation
    ),
    release: parameterGuidance(
        'Amplitude-envelope release time',
        'Sets the linear fade to silence after note-off and so the instrument tail.',
        0.1,
        2,
        [
            'Starts from the level attack, decay and sustain reached at note-off; the descriptor reports release as the tail.',
        ],
        [
            'Long releases keep voices allocated, so fast passages run out of the eight voices and steal released voices mid-fade.',
        ],
        noExternalModulation
    ),
    gain: parameterGuidance(
        'Per-voice velocity level',
        'Scales the waveform after the envelope; each note-on overwrites it on that voice with velocity/127.',
        0.3,
        0.8,
        ['morph selects which wave gain scales, and a level change does not change its timbre.'],
        [
            'A value written from the inspector lasts only until that voice next plays, so it cannot hold a steady level across notes.',
        ],
        noExternalModulation
    ),
    freq: parameterGuidance(
        'Per-voice oscillator frequency',
        'Sets the pitch of the selected waveform; each note-on overwrites it with the played MIDI pitch.',
        27.5,
        4186,
        ['morph changes the harmonic content of the wave that freq sets, without changing its pitch.'],
        [
            'Writing freq from automation retunes every sounding voice to one pitch at once, collapsing a chord until each voice next plays.',
        ],
        noExternalModulation
    ),
    gate: parameterGuidance(
        'Per-voice amplitude-envelope trigger',
        'Starts (1) or releases (0) the ADSR; note-on and note-off set it on the voice that plays the note.',
        0,
        0,
        ['Writing gate 0 releases every voice over release; attack restarts when gate rises again.'],
        [
            'Writing gate 1 reopens every allocated voice at once, including voices note-off already released, and they hold at sustain until a later gate 0 write.',
        ],
        noExternalModulation
    ),
};

export const ADDITIVE_SYNTH_GUIDANCE = instrumentGuidance(
    'Play a 16-partial additive voice whose harmonic levels fall as 1/n^rolloff and fade near the Nyquist limit under a fixed ADSR.',
    ['The 16 partials are summed, divided by 16 and scaled by gain; up to eight voices sum into the same output.'],
    [
        'rolloff sets how fast upper partials fall away; gain scales the level and freq sets the pitch of every partial; gate runs the fixed envelope.',
    ],
    [
        'At rolloff 0.5 the upper partials remain strong, so high notes can add level before the Nyquist fade attenuates or removes them.',
    ]
);

export const ADDITIVE_SYNTH_PARAMETER_GUIDANCE: Readonly<Record<string, DeviceParameterGuidance>> = {
    rolloff: parameterGuidance(
        'Harmonic amplitude exponent',
        'Sets how quickly each of the 16 partials falls in level: harmonic n is scaled by 1/n^rolloff, so higher values darken the tone.',
        0.8,
        2.5,
        [
            'Works on every harmonic of freq and is bounded by the Nyquist weight that fades partials approaching half the sample rate; gain sets the final level.',
        ],
        [
            'Lowering rolloff toward 0.5 raises the upper harmonics sharply and can add level; the anti-alias fade still passes partials below 0.45 times the sample rate.',
        ],
        noExternalModulation
    ),
    gain: parameterGuidance(
        'Output level after the partial sum',
        'Scales the summed 16-partial waveform; each note-on replaces the value with velocity/127.',
        0.4,
        1,
        ['The partial levels are set by rolloff; gain then scales the envelope-shaped sum.'],
        [
            'A value written from the inspector lasts only until that voice next plays, so it cannot hold a steady level across notes.',
        ],
        noExternalModulation
    ),
    freq: parameterGuidance(
        'Per-voice fundamental frequency',
        'Sets the pitch of the 16-partial series; each note-on overwrites it with the played MIDI pitch.',
        27.5,
        4186,
        [
            'Harmonic n sits at n times freq and is weighted by rolloff; the Nyquist fade attenuates partials from 0.45 to 0.49 times the sample rate and removes those at or above 0.49 times the sample rate.',
        ],
        [
            'Writing freq from automation retunes every sounding voice to one pitch at once, collapsing a chord until each voice next plays.',
        ],
        noExternalModulation
    ),
    gate: parameterGuidance(
        'Per-voice fixed-envelope trigger',
        'Starts (1) or releases (0) the fixed ADSR: 0.01 s attack, 0.2 s decay to 0.7 sustain and 0.5 s release.',
        0,
        0,
        ['Writing gate 0 releases every voice over the fixed 0.5 s release while gain scales the level it fades from.'],
        [
            'Writing gate 1 reopens every allocated voice at once, including voices already released, and they hold at the 0.7 sustain until a later gate 0 write.',
        ],
        noExternalModulation
    ),
};

export const PHYSICAL_MODEL_STRING_GUIDANCE = instrumentGuidance(
    'Pluck a Karplus-Strong string: an up-to-3 ms noise burst capped within one period enters a phase-compensated Thiran all-pass delay loop with a body lowpass and per-second T60 damping.',
    [
        'Burst level is scaled by excitation, loop output is DC-blocked and scaled by gain, and soft-limiting keeps each voice below full scale; up to eight strings sum into the same output.',
    ],
    [
        'damping sets the per-second T60 decay and body raises the loop lowpass cutoff; excitation sets the burst level and freq sets the delay length.',
    ],
    [
        'At damping near 0 the loop T60 approaches 19.2 s, so low notes sustain long and dense full-velocity chords of eight voices can still clip when summed.',
    ]
);

export const PHYSICAL_MODEL_STRING_PARAMETER_GUIDANCE: Readonly<Record<string, DeviceParameterGuidance>> = {
    damping: parameterGuidance(
        'Feedback damping amount',
        'Sets per-second loop T60 decay from 19.2 s at 0 through 2.4 s at 0.5 to 0.3 s at 1, shortening the ring-out and making the string decay faster.',
        0.2,
        0.8,
        [
            'body sets the loop lowpass corner whose loss adds to damping; excitation sets how hard the string is struck.',
        ],
        ['Near 0 the loop T60 reaches 19.2 s so notes ring long across voices; near 1 notes decay in 0.3 s.'],
        noExternalModulation
    ),
    excitation: parameterGuidance(
        'Noise-burst excitation level',
        'Scales the up-to-3 ms noise burst (capped within one period) that excites the string; higher values give a louder, more present pluck.',
        0.4,
        0.95,
        ['damping and body set how long and how bright that burst then rings in the loop.'],
        [
            'At 1 with high gain the burst drives the output soft-limiter harder, though single voices stay below full scale.',
        ],
        noExternalModulation
    ),
    body: parameterGuidance(
        'Loop-lowpass cutoff multiple',
        'Raises the phase-compensated loop lowpass cutoff from 8 to 32 times freq (capped below Nyquist) as body goes 0 to 1, brightening the string without shifting pitch.',
        0.2,
        0.8,
        [
            'The cutoff tracks freq with bilinear phase-delay compensation, keeping pitch invariant while damping sets per-second T60 decay.',
        ],
        [
            'At 1 the cutoff reaches 32 times freq (capped below Nyquist), keeping upper harmonics bright and audible longer on top notes.',
        ],
        noExternalModulation
    ),
    gain: parameterGuidance(
        'String output level',
        'Scales the feedback-loop output before soft-limiting; each note-on sets it to velocity/127.',
        0.3,
        0.8,
        ['excitation sets the burst strength that gain then scales; damping decides where the ring ends.'],
        [
            'A value written from the inspector lasts only until that voice next plays, so it cannot hold a steady level across notes.',
        ],
        noExternalModulation
    ),
    freq: parameterGuidance(
        'Per-voice string frequency',
        'Sets the phase-compensated Thiran all-pass delay length, burst cap, and body lowpass multiple; each note-on writes the played MIDI pitch.',
        27.5,
        4186,
        [
            'body scales the loop lowpass corner as 8 to 32 times freq; damping sets per-second T60 decay across pitches.',
        ],
        [
            'Changing freq from automation retunes every sounding voice at once and moves the delay-line read position, producing a click.',
        ],
        noExternalModulation
    ),
    gate: parameterGuidance(
        'Per-voice excitation trigger',
        'Triggers the up-to-3 ms noise burst on a rising gate; gate 0 does not release an already-started burst, and the feedback loop keeps ringing after the burst ends regardless of gate.',
        0,
        0,
        [
            'gate starts the burst from excitation; the burst releases itself, and damping and body keep the string sounding after it ends.',
        ],
        [
            'Taking gate from 0 to 1 retriggers a burst on every allocated voice whose gate was 0, adding excitation to ringing strings while soft-limiting bounds each voice below full scale.',
        ],
        noExternalModulation
    ),
};
