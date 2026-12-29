//! Tests for the owned built-in body.

// @generated-imports-begin
use daw_dsp::levain::LevainInstance;

use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::instruments::levain::LevainBody;
use crate::scheduler::devices::instruments::levain::LEVAIN_RUN_FRAMES;
use crate::scheduler::devices::registry::PluginCore;
use crate::timeline::BuiltinParamName;
// @generated-imports-end

use super::*;

/// A release MIDI has no channel address for lifts every voice at its
/// pitch.
///
/// The key is down whether or not its channel was addressable, and a key
/// nothing can ever lift is worse than releasing more than was asked
/// (`crates/daw-engine/AGENTS.md`). So an unaddressable channel reaches the
/// instrument's unnarrowed `note_off`, which is also what the worklet sends
/// for a message carrying no channel at all (`_dispatch`,
/// `src/modules/AudioEngine/worklets/levainProcessor.ts`).
///
/// Two notes of one pitch are struck on two channels so the two answers
/// differ: the narrowed release leaves one of them sounding, the broad one
/// leaves neither. Both are held to the instrument's own output, and the
/// inequality between them is what refuses a body that quietly narrowed the
/// unaddressable channel to 0.
#[test]
fn a_levain_body_releases_every_voice_at_a_pitch_for_an_unaddressable_channel() {
    /// A channel outside `0..16`, which is what a negative or oversized
    /// wire value reaches the body as.
    const UNADDRESSABLE: i16 = -1;
    /// The second channel the pitch is struck on.
    const OTHER: i16 = 3;

    let strikes = [
        levain_hit(LEVAIN_SPEC_NOTE, 0, 0),
        levain_hit(LEVAIN_SPEC_NOTE, OTHER, 0),
    ];
    let events = |channel: i16| {
        [
            strikes[0],
            strikes[1],
            levain_release(LEVAIN_SPEC_NOTE, channel, LEVAIN_RELEASE_FRAME),
        ]
    };
    let (broad_left, _) = levain_render(
        &mut levain_body(&[]),
        LEVAIN_PARITY_FRAMES,
        &events(UNADDRESSABLE),
    );
    let (narrow_left, _) =
        levain_render(&mut levain_body(&[]), LEVAIN_PARITY_FRAMES, &events(0));

    let reference = |release: fn(&mut LevainInstance)| {
        render_levain_reference(LEVAIN_PARITY_FRAMES, move |run, instance| {
            if run == 0 {
                instance.note_on_with_channel(LEVAIN_SPEC_NOTE, LEVAIN_SPEC_VELOCITY, 0);
                instance.note_on_with_channel(
                    LEVAIN_SPEC_NOTE,
                    LEVAIN_SPEC_VELOCITY,
                    OTHER as u8,
                );
            }
            if run == LEVAIN_RELEASE_RUN {
                release(instance);
            }
        })
    };
    let (broad_reference, _) = reference(|instance| instance.note_off(LEVAIN_SPEC_NOTE));
    let (narrow_reference, _) =
        reference(|instance| instance.note_off_on_channel(LEVAIN_SPEC_NOTE, 0));

    assert_eq!(
        broad_left, broad_reference,
        "a release on an unaddressable channel does not render what the instrument's \
         unnarrowed note_off renders, so some voice was left holding a key nothing can lift"
    );
    assert_eq!(
        narrow_left, narrow_reference,
        "a release on channel 0 does not render what the instrument's narrowed note_off \
         renders"
    );
    assert_ne!(
        broad_left, narrow_left,
        "the broad release and the channel-0 release render the same block, so this fixture \
         cannot tell an unnarrowed note_off from one narrowed to channel 0"
    );
}

/// A sampler the name path built holds no bank, and renders silence.
///
/// [`PluginCore::builtin`] carries no bank source, so the instance it
/// builds has no recordings to sound and the honest answer is nothing at
/// all: the instrument's own fallback tone is constructed disarmed
/// (`crates/daw-dsp/src/levain/fallback.rs`) precisely so a bankless
/// sampler does not stand a sine in for missing content, and
/// `levain_unloaded_instance_is_silent` in `daw-dsp` pins that for the
/// instance. What this adds is the body's side of it: the pair it was
/// handed comes back carrying exactly what stood in it, so a bankless
/// Levain on a strip neither sings nor erases the chain it sits in.
#[test]
fn a_bankless_levain_body_renders_silence() {
    /// What the chain has already written where this body renders.
    const STANDING: f32 = 0.25;
    /// Runs rendered, enough that a voice with any attack at all would
    /// have opened by the end of them.
    const RUNS: usize = 8;

    let PluginCore::Levain(mut body) =
        PluginCore::builtin(BuiltinEffectType::Levain, LEVAIN_RATE).unwrap()
    else {
        unreachable!("the name path builds the levain variant");
    };
    let frames = LEVAIN_RUN_FRAMES * RUNS;
    let mut left = vec![STANDING; frames];
    let mut right = vec![STANDING; frames];
    body.process(
        &mut left,
        &mut right,
        frames,
        &[levain_hit(LEVAIN_SPEC_NOTE, 0, 0)],
    );

    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| *sample == STANDING),
        "a sampler with no bank moved the chain's own material, so it either sounded content \
         it does not have or overwrote what stood where it renders"
    );
}

/// The sampler answers the wire name the mapper resolves it by, says it
/// sounds notes, and declares no latency.
///
/// The wire name is the whole of the contract between a saved device and
/// this body: a project naming `levain` must reach the Levain variant, and
/// the mapper reads the name off the device rather than off an index, so
/// the round trip is what a renamed variant would break.
///
/// `sounds_notes` is what puts the device on the note-carrying side of the
/// chain, so a strip's MIDI reaches it at all.
///
/// The latency is two readings of one fact from the two sides the graph
/// uses: [`LevainBody::latency_samples`] is what the body reports, and
/// [`PluginCore::declared_latency_frames`] is what the mapper publishes at
/// registration — `None`, because the instrument publishes no latency to
/// read, so no `SetEffectLatency` follows the body across the ring at all.
#[test]
fn levain_answers_its_wire_name_and_declares_no_latency() {
    assert_eq!(
        BuiltinEffectType::from_name("levain"),
        Some(BuiltinEffectType::Levain),
        "the wire name a saved Levain device carries does not resolve to this variant"
    );
    assert_eq!(
        BuiltinEffectType::Levain.name(),
        "levain",
        "the variant spells a name the mapper cannot resolve it back from"
    );
    assert!(
        BuiltinEffectType::Levain.sounds_notes(),
        "a sampler that does not sound notes is handed no MIDI, so nothing would ever play it"
    );
    assert_eq!(
        levain_body(&[]).latency_samples(),
        0,
        "the body reports a group delay the sampler does not have"
    );
    assert_eq!(
        PluginCore::levain_with_patch(levain_instance(), &[]).declared_latency_frames(),
        None,
        "the record path declares a figure for a body whose instance publishes none, so the \
         graph holds every route meeting this strip back by it"
    );
}

/// Levain's two longest parameter names fit the carrier.
///
/// `legato_portamento_velocity_threshold` (36 bytes) and
/// `expression_dynamic_crossfade_time` (33 bytes) are `LevainEngine::set_param`'s
/// own widest names (`crates/daw-dsp/src/levain/engine.rs`), and the web
/// patch projection emits both
/// (`projectLevainPatchToEngineParameters.ts`). [`BuiltinParamName::parse`]
/// refusing either would silently drop the entry the mapper builds for it —
/// a name shaped exactly like the instrument's own that this carrier
/// cannot hold.
///
/// This is the whole of what this spec observes: the carrier admits both
/// names. It does not observe that a patch carrying either name reaches
/// the instrument — `legato_portamento_velocity_threshold` is read only
/// inside a legato transition with a held note
/// (`crates/daw-dsp/src/levain/legato.rs`), a state the one-note fixture
/// below never enters, so a render comparison here would pass whether or
/// not the patch landed. Patch delivery in general is
/// `a_levain_patch_lands_on_the_instance_before_it_sounds`'s claim, not
/// this one's.
#[test]
fn levain_longest_parameter_names_fit_the_carrier() {
    assert!(
        BuiltinParamName::parse("legato_portamento_velocity_threshold").is_some(),
        "the carrier refuses Levain's own 36-byte parameter name"
    );
    assert!(
        BuiltinParamName::parse("expression_dynamic_crossfade_time").is_some(),
        "the carrier refuses Levain's own 33-byte parameter name"
    );
}

/// A Levain patch lands on the instance before the body ever renders, not
/// after.
///
/// [`PluginCore::levain_with_patch`] writes the patch into the instance
/// before wrapping it into a body, so every entry must already be applied
/// by the time the body's first `process` call reaches it. A patch
/// dropped at that boundary would sound the fixture's untouched defaults
/// while every other spec in this file still reported success, because
/// they all render through [`levain_body`]`(&[])` alone.
///
/// `master_gain` and `mic_0_pan` are applied in that order because that is
/// the record's own field order, and there is no precedence law
/// (`LEVAIN_PATCH_PRECEDENCE` is empty) to reorder them.
#[test]
fn a_levain_patch_lands_on_the_instance_before_it_sounds() {
    const FRAMES: usize = LEVAIN_RUN_FRAMES * 8;

    let events = [levain_hit(LEVAIN_SPEC_NOTE, 0, 0)];

    let mut patched_body = levain_body(&[
        (levain_name("master_gain"), 0.25),
        (levain_name("mic_0_pan"), 0.6),
    ]);
    let (patched_left, patched_right) = levain_render(&mut patched_body, FRAMES, &events);

    let mut reference = levain_instance();
    reference.set_param("master_gain", 0.25);
    reference.set_param("mic_0_pan", 0.6);
    let mut reference_body = LevainBody::new(reference);
    let (reference_left, reference_right) = levain_render(&mut reference_body, FRAMES, &events);

    assert_eq!(
        patched_left, reference_left,
        "the patched body's left channel differs from a bare instance carrying the same \
         writes in the same order"
    );
    assert_eq!(
        patched_right, reference_right,
        "the patched body's right channel differs from a bare instance carrying the same \
         writes in the same order"
    );

    let mut unpatched_body = levain_body(&[]);
    let (unpatched_left, unpatched_right) = levain_render(&mut unpatched_body, FRAMES, &events);
    let difference = patched_left
        .iter()
        .zip(&unpatched_left)
        .chain(patched_right.iter().zip(&unpatched_right))
        .fold(0.0_f32, |peak, (a, b)| peak.max((a - b).abs()));

    assert!(
        difference > 0.001,
        "the patched render does not differ from an unpatched body's render by more than \
         0.001, so the equalities above hold on two identical-by-default buffers rather than \
         because the patch landed"
    );
}
