use super::support::descriptors::features;
use crate::scanner::category_from_clap_features;

// ── Category derived from CLAP features ─────────────────────────────
//
// Every scanned plugin used to be reported as an "effect". The plugin
// browser routes on that string — an instrument added as an effect lands in
// the wrong place — and the descriptor that answers the question was already
// being read and thrown away.

#[test]
fn an_instrument_is_categorised_as_an_instrument_not_an_effect() {
    assert_eq!(
        category_from_clap_features(&features(&["instrument", "synthesizer", "stereo"])),
        "instrument"
    );
}

#[test]
fn a_synthesizer_or_sampler_without_the_instrument_feature_still_reads_as_one() {
    // The spec lists `instrument` as the primary category, but plugins in
    // the wild ship the sub-feature alone. Routing on it is still correct.
    assert_eq!(
        category_from_clap_features(&features(&["synthesizer"])),
        "instrument"
    );
    assert_eq!(
        category_from_clap_features(&features(&["sampler", "stereo"])),
        "instrument"
    );
    assert_eq!(
        category_from_clap_features(&features(&["drum-machine"])),
        "instrument"
    );
}

#[test]
fn a_note_effect_is_not_an_audio_effect() {
    // An arpeggiator takes notes and emits notes; sending it down an audio
    // chain is the wrong routing decision.
    assert_eq!(
        category_from_clap_features(&features(&["note-effect"])),
        "note-effect"
    );
}

#[test]
fn an_analyzer_is_reported_as_an_analyzer() {
    assert_eq!(
        category_from_clap_features(&features(&["analyzer", "stereo"])),
        "analyzer"
    );
}

#[test]
fn an_audio_effect_and_an_unlabelled_plugin_both_read_as_effect() {
    assert_eq!(
        category_from_clap_features(&features(&["audio-effect", "reverb"])),
        "effect"
    );
    // No features at all: "effect" is the safe default, and it is the same
    // answer the old hardcode gave, so nothing regresses.
    assert_eq!(category_from_clap_features(&[]), "effect");
}

#[test]
fn instrument_wins_over_a_co_listed_effect_feature() {
    // Plugins that both synthesise and process list several categories.
    // Instrument is the routing-relevant one.
    assert_eq!(
        category_from_clap_features(&features(&["audio-effect", "instrument"])),
        "instrument"
    );
}
