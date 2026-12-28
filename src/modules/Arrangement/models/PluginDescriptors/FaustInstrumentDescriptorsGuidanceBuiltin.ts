import { type DeviceParameterGuidance } from '../DeviceParameterTypes';

import { parameterGuidance } from './DescriptorGuidance';
import { NO_SOURCE_SPECIFIC_MODULATION, instrumentGuidance } from './GuidanceProfiles';

/**
 * Guidance for the Faust instruments registered by PluginHost's builtinDSP.ts:
 * Acid Bass 303 and Minimoog Lead. Both compile as polyphonic Faust instruments
 * whose voice allocator writes `freq`, `gate` and `gain` (velocity / 127) on
 * note-on; inspector and automation writes reach every voice at once.
 */

const noExternalModulation = NO_SOURCE_SPECIFIC_MODULATION;

export const ACID_BASS_303_GUIDANCE = instrumentGuidance(
    'Play a single sawtooth bass through a diode-ladder lowpass with a decaying accent envelope, a shared pitch and cutoff LFO, slide smoothing and tanh drive.',
    ['The tanh drive sits before the fixed 0.05 s amplitude release; up to eight voices sum into the same output.'],
    [
        'cutoff, resonance, envmod and decay set the filter accent; slide smooths pitch; lfo_rate and lfo_depth swing pitch and cutoff; drive saturates and gain sets level.',
    ],
    [
        'High resonance with envmod near 1 and cutoff high can produce a strong resonant peak at cutoff, which the drive then saturates.',
    ]
);

export const ACID_BASS_303_PARAMETER_GUIDANCE: Readonly<Record<string, DeviceParameterGuidance>> = {
    lfo_rate: parameterGuidance(
        'Frequency of the shared pitch and cutoff LFO',
        'Sets how fast the sine LFO sweeps the sawtooth pitch and the diode-ladder cutoff; inaudible while lfo_depth is 0.',
        0.3,
        8,
        [
            'Only acts while lfo_depth is above zero; the same LFO modulates pitch by ±2 percent and cutoff by ±50 percent.',
        ],
        ['At lfo_rate 20 the pitch and cutoff flutter fast enough to sound as a rough edge rather than vibrato.'],
        noExternalModulation
    ),
    lfo_depth: parameterGuidance(
        'Depth of the shared pitch and cutoff LFO',
        'Scales the LFO to ±2 percent of pitch and ±50 percent of cutoff at depth 1; zero leaves both steady.',
        0,
        0.6,
        ['lfo_rate sets how fast this depth swings; cutoff sets the base the cutoff swing multiplies.'],
        ['At depth 1 the pitch swing is about ±34 cents, enough to pull a sustained bass note audibly out of tune.'],
        noExternalModulation
    ),
    cutoff: parameterGuidance(
        'Normalised diode-ladder cutoff',
        'Sets the corner of the diode-ladder lowpass as a 0.01..1 normalised frequency; lower values darken the sawtooth.',
        0.05,
        0.7,
        [
            'resonance sets the peak at this corner; envmod adds the accent envelope and lfo_depth adds the LFO swing to this base.',
        ],
        [
            'The descriptor declares log knob scaling, so equal knob travel gives equal ratios and a small move changes the value less near the bottom than near the top; high resonance can then make that corner strongly resonant.',
        ],
        noExternalModulation
    ),
    resonance: parameterGuidance(
        'Diode-ladder resonance amount',
        'Raises the filter peak at cutoff from a flat response at 0.7 toward a strong resonance near 20; the value is smoothed before the filter.',
        1,
        12,
        ['cutoff decides where the peak sits; envmod and decay sweep the filter through it.'],
        ['Near 20 the peak at cutoff is at its strongest, so the drive stage can saturate that band.'],
        noExternalModulation
    ),
    envmod: parameterGuidance(
        'Filter accent-envelope depth',
        'Scales the accent contour (0.003 s attack then decay to zero) that is added to the normalised cutoff; zero leaves the accent silent.',
        0,
        0.7,
        ['decay sets how fast that added contour falls; cutoff is the base value the contour is added to.'],
        ['At 1 a long decay adds a full cutoff span and keeps the filter open for the whole accent.'],
        noExternalModulation
    ),
    decay: parameterGuidance(
        'Accent-envelope decay time',
        'Sets how quickly the filter accent falls from its peak to zero after its 0.003 s attack; it is the filter envelope, not the fixed 0.05 s amplitude release.',
        0.05,
        0.4,
        ['envmod scales the peak this decay falls from; cutoff is the base value the contour is added to.'],
        [
            'A long decay lengthens the filter accent within the note, but the fixed amplitude envelope falls to silence in 0.2 s while held and 0.05 s after release, so the accent cannot carry between notes.',
        ],
        noExternalModulation
    ),
    slide: parameterGuidance(
        'Pitch-smoothing time from note to note',
        'Smooths changes to freq through a one-pole glide so consecutive notes slide into one another.',
        0.01,
        0.2,
        ['slide smooths the freq that the LFO multiplies; lfo_depth adds its own pitch wobble on top.'],
        ['At 0.5 the glide is long enough that fast lines never reach the written pitch.'],
        noExternalModulation
    ),
    drive: parameterGuidance(
        'Pre-envelope tanh drive gain',
        'Multiplies the filtered sawtooth before a tanh saturator, adding harmonics as it compresses peaks; 1 leaves the drive at unity.',
        1,
        3,
        ['cutoff and resonance decide what reaches the drive stage; gain then scales the saturated output.'],
        ['At 5 the tanh saturator adds strong upper harmonics that even a low cutoff cannot remove.'],
        noExternalModulation
    ),
    gain: parameterGuidance(
        'Amplitude-envelope output level',
        'Scales the fixed amplitude envelope (0.003 s attack, 0.2 s decay to zero, 0.05 s release); each note-on replaces it with velocity/127.',
        0.3,
        0.8,
        [
            'drive sets the level entering this gain stage; decay shapes the separate filter accent that colours the saturated signal.',
        ],
        [
            'A value written from the inspector lasts only until that voice next plays, so it cannot hold a steady level across notes.',
        ],
        noExternalModulation
    ),
    freq: parameterGuidance(
        'Per-voice note frequency in the bass range',
        'Sets the sawtooth pitch that slide smooths; each note-on writes the played MIDI pitch.',
        60,
        400,
        ['slide smooths changes to freq; lfo_depth adds up to ±2 percent pitch wobble.'],
        [
            'Writing freq from automation retunes every sounding voice to one pitch at once, collapsing a chord until each voice next plays.',
        ],
        noExternalModulation
    ),
    gate: parameterGuidance(
        'Per-voice filter-accent and amplitude trigger',
        'Starts (1) the accent attack and the fixed amplitude envelope; gate 0 releases only the amplitude envelope.',
        0,
        0,
        [
            'Writing gate 0 starts the fixed 0.05 s amplitude release; the accent started at gate 1 decays over decay whether or not gate stays high.',
        ],
        [
            'Taking gate from 0 to 1 retriggers both envelopes on every allocated voice whose gate was 0, including voices already released; the amplitude holds at sustain until a later gate 0 write.',
        ],
        noExternalModulation
    ),
};

export const MINIMOOG_LEAD_GUIDANCE = instrumentGuidance(
    'Play a three-sawtooth lead through a resonant ladder filter with glide, a shared pitch and cutoff LFO, and its own ADSR.',
    [
        'Each voice is scaled by 0.8 after its gain stage; up to eight voices sum into the same output and can exceed full scale at high gain and resonance.',
    ],
    [
        'detune sets the pitch spread; glide sets the pitch-smoothing time; osc3 sets the third saw level; lfo_rate and lfo_depth modulate pitch and cutoff; cutoff, resonance, env_amount and the ADSR shape the filter.',
    ],
    [
        'At resonance near 25 the ladder self-oscillates, and a dense full-level chord of eight voices can overdrive the output.',
    ]
);

export const MINIMOOG_LEAD_PARAMETER_GUIDANCE: Readonly<Record<string, DeviceParameterGuidance>> = {
    glide: parameterGuidance(
        'Pitch-smoothing time from note to note',
        'Slows every pitch change into an exponential portamento; a short note hears only part of the slide.',
        0.02,
        0.2,
        ['Feeds the smoothed freq that the LFO and detune act on, so glide sets how fast a new pitch settles.'],
        ['At 0.5 the time constant is long enough that rapid passages never reach their written pitch.'],
        noExternalModulation
    ),
    lfo_rate: parameterGuidance(
        'Frequency of the shared pitch and cutoff LFO',
        'Sets how fast the sine LFO wobbles pitch by ±5 percent and cutoff by ±50 percent at lfo_depth 1.',
        0.3,
        8,
        ['Only acts while lfo_depth is above zero; the same LFO drives both pitch and cutoff.'],
        ['At lfo_rate 20 the wobble is fast enough to sound as a flutter or sideband rather than vibrato.'],
        noExternalModulation
    ),
    lfo_depth: parameterGuidance(
        'Depth of the shared pitch and cutoff LFO',
        'Scales the LFO to ±5 percent of pitch and ±50 percent of cutoff at depth 1; zero leaves both steady.',
        0,
        0.6,
        ['lfo_rate sets how fast this depth swings; cutoff sets the base the cutoff swing multiplies.'],
        ['At depth 1 the pitch swing is about ±85 cents, enough to pull sustained notes out of tune.'],
        noExternalModulation
    ),
    detune: parameterGuidance(
        'Spread of the second and third sawtooths',
        'Sets osc2 above the note by detune percent and osc3 below by one and a half times that, thickening the lead into a detuned chorus.',
        3,
        20,
        [
            'osc3 sets the level of the lowered third saw; glide and lfo change the base frequency this spread applies to.',
        ],
        [
            'At 50 osc2 sits a fifth above and osc3 two octaves below the played note, so the timbre is heard an octave or more away from the written pitch.',
        ],
        noExternalModulation
    ),
    osc3: parameterGuidance(
        'Level of the third, flattened sawtooth',
        'Blends the third sawtooth into the mix of the first two; zero leaves only the two upper saws.',
        0.1,
        0.6,
        ['detune sets how far below the note that third saw sits; gain sets the level of the summed mix.'],
        ['At 1 the third saw contributes an equal share and, with detune high, can dominate as a sub-octave rumble.'],
        noExternalModulation
    ),
    cutoff: parameterGuidance(
        'Base ladder-filter cutoff',
        'Sets the corner of the four-pole ladder filter before the envelope and LFO swings are added; lower values darken the saw mix.',
        300,
        6000,
        [
            'resonance sets the peak at this corner; env_amount adds the envelope and lfo_depth adds the LFO swing to this base.',
        ],
        [
            'The filter reads cutoff on a logarithmic scale up to 18 kHz, so high cutoff with high resonance can self-oscillate.',
        ],
        noExternalModulation
    ),
    resonance: parameterGuidance(
        'Ladder-filter resonance amount',
        'Raises the peak at cutoff from a flat response at 0.707 toward self-oscillation at 25.',
        1,
        8,
        ['cutoff decides where the resonant peak sits; env_amount and lfo_depth sweep the filter through it.'],
        ['Near 25 the ladder self-oscillates at cutoff, adding a sine tone that the gain stage can amplify.'],
        noExternalModulation
    ),
    env_amount: parameterGuidance(
        'Depth of the filter envelope',
        'Adds the ADSR contour, up to a full 0..1 ladder span, to the normalised cutoff so each note brightens as it attacks.',
        0,
        0.6,
        [
            'attack, decay, sustain and release shape the contour that env_amount applies to cutoff; resonance decides how strongly the moving corner rings.',
        ],
        [
            'At 1 the envelope adds the whole cutoff span to the base, so a low cutoff can be swept from the bottom to the top of the filter by one note.',
        ],
        noExternalModulation
    ),
    attack: parameterGuidance(
        'Amplitude-envelope attack time',
        'Sets the linear rise from silence to full level after note-on.',
        0.001,
        0.05,
        ['decay begins only when attack finishes; env_amount applies the same envelope to cutoff.'],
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
        ['Has no audible effect when sustain is 1, since the envelope is already at its sustain level after attack.'],
        ['A short decay with a low sustain turns each note into a pluck that fades under held chords.'],
        noExternalModulation
    ),
    sustain: parameterGuidance(
        'Amplitude-envelope sustain level',
        'Sets the held level while the key stays down.',
        0.2,
        0.9,
        ['decay sets how fast the level reaches sustain; release fades from it after note-off.'],
        ['At 0 held notes fall silent after decay yet remain allocated until note-off, still using a voice.'],
        noExternalModulation
    ),
    release: parameterGuidance(
        'Amplitude-envelope release time',
        'Sets the fade to silence after note-off and so the instrument tail.',
        0.05,
        0.8,
        [
            'Starts from the level attack, decay and sustain reached at note-off; the descriptor reports release as the tail.',
        ],
        ['Long releases keep voices allocated, so fast lines on the eight-voice pool steal released voices mid-fade.'],
        noExternalModulation
    ),
    gain: parameterGuidance(
        'Voice output level',
        'Scales the summed, filtered voice after its 0.8 headroom factor; each note-on replaces it with velocity/127.',
        0.3,
        0.8,
        [
            'env_amount and cutoff decide how much of the tone reaches gain; each note-on overwrites the value with velocity/127.',
        ],
        [
            'A value written from the inspector lasts only until that voice next plays, so it cannot hold a steady level across notes.',
        ],
        noExternalModulation
    ),
    freq: parameterGuidance(
        'Per-voice note frequency',
        'Sets the pitch of the three sawtooth oscillators; each note-on overwrites it with the played MIDI pitch.',
        27.5,
        4186,
        ['glide smooths changes to freq; detune and lfo adjust the frequencies the saws receive.'],
        [
            'Writing freq from automation retunes every sounding voice to one pitch at once, collapsing a chord until each voice next plays.',
        ],
        noExternalModulation
    ),
    gate: parameterGuidance(
        'Per-voice envelope trigger',
        'Opens (1) or releases (0) the ADSR and the filter envelope; note-on and note-off set it on the voice playing the note.',
        0,
        0,
        ['Writing gate 0 releases every voice over release; attack restarts when gate rises again.'],
        [
            'Writing gate 1 reopens every allocated voice at once, including voices already released, and they hold at sustain until a later gate 0 write.',
        ],
        noExternalModulation
    ),
};
