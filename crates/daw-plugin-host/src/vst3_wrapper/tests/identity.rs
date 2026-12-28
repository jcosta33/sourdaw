//! Class identity spelling and wrapper class reporting.

use super::*;

// ── Identity ────────────────────────────────────────────────────────────

/// The scan publishes this spelling and a project stores it, so parsing and
/// formatting must be inverses or a saved plugin never loads again.
#[test]
fn a_class_id_round_trips_through_the_spelling_projects_store() {
    let spelling = "1122334455667788AABBCCDDEEFF0011";

    let parsed = parse_class_id(spelling).expect("32 hex characters");

    assert_eq!(format_class_id(&parsed), spelling);
}

#[test]
fn a_lowercase_class_id_parses_to_the_same_identity() {
    assert_eq!(
        parse_class_id("aabbccddeeff00112233445566778899").expect("hex is case insensitive"),
        parse_class_id("AABBCCDDEEFF00112233445566778899").expect("hex is case insensitive")
    );
}

/// Anything that is not a class id must be refused before it reaches a factory,
/// where the bytes would be read as some other class entirely.
#[test]
fn a_malformed_class_id_is_refused_rather_than_padded() {
    assert!(parse_class_id("").is_err());
    assert!(parse_class_id("1122").is_err());
    assert!(parse_class_id("com.example.plugin").is_err());
    assert!(parse_class_id("zz22334455667788AABBCCDDEEFF0011").is_err());
}

/// A bundle's `moduleinfo.json` is an unsigned side-car file, so a class id read
/// out of one may name a class the binary beside it does not implement — or one
/// that belongs to somebody else's plugin. The factory is the only authority,
/// and it is asked before anything is instantiated.
#[test]
fn a_class_the_bundles_own_factory_does_not_list_is_not_declared() {
    let state = FakeState::new();
    let factory = factory_for(&state);

    assert!(factory_declares_class(&factory, &COMBINED_CID));
    assert!(factory_declares_class(&factory, &SPLIT_COMPONENT_CID));
    assert!(
        !factory_declares_class(&factory, &UNKNOWN_CID),
        "a class id the factory never lists was accepted as this bundle's own"
    );
}

/// The identity the wrapper reports is the one it was created from — a saved
/// project reloads by this string.
#[test]
fn the_wrapper_reports_the_class_it_was_created_from() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);

    assert_eq!(
        wrapper.descriptor_id(),
        format_class_id(&COMBINED_CID).as_str()
    );
    assert_eq!(wrapper.get_name(), "Fake Plugin");
}
