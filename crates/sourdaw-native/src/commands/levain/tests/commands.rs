use super::super::commands::{
    begin_levain_bank, commit_levain_bank, register_levain_sample, release_levain_bank,
};
use super::support::*;
use crate::block_on_test;
use crate::state::AppState;
use serde_json::json;

#[test]
fn the_release_command_reports_the_bank_it_dropped_once() {
    let state = AppState::default();
    block_on_test(begin_levain_bank(
        BANK.to_string(),
        "strings".to_string(),
        &state,
    ))
    .expect("the begin command opens the bank");
    block_on_test(register_levain_sample(
        BANK.to_string(),
        SAMPLE.to_string(),
        48_000.0,
        1,
        pcm_bytes(&sine(48_000)),
        &state,
    ))
    .expect("the register command takes the sample");
    block_on_test(commit_levain_bank(
        BANK.to_string(),
        one_zone_layout(SAMPLE),
        &state,
    ))
    .expect("the commit command closes the bank");

    let first = block_on_test(release_levain_bank(BANK.to_string(), &state))
        .expect("the release command answers");
    let second = block_on_test(release_levain_bank(BANK.to_string(), &state))
        .expect("a second release answers rather than erroring");

    assert_eq!(first["bankKey"], json!(BANK));
    assert_eq!(first["released"], json!(true));
    assert_eq!(second["released"], json!(false));
    assert!(
        !state
            .levain_banks
            .lock()
            .expect("the bank lock opens")
            .is_committed(BANK),
        "the release left a store the mapper would still read as holding the bank"
    );
}

#[test]
fn the_command_bodies_fill_the_state_the_mapper_reads() {
    let state = AppState::default();

    block_on_test(begin_levain_bank(
        BANK.to_string(),
        "strings".to_string(),
        &state,
    ))
    .expect("the begin command opens the bank");
    let registered = block_on_test(register_levain_sample(
        BANK.to_string(),
        SAMPLE.to_string(),
        48_000.0,
        1,
        pcm_bytes(&sine(48_000)),
        &state,
    ))
    .expect("the register command takes the sample");
    let committed = block_on_test(commit_levain_bank(
        BANK.to_string(),
        one_zone_layout(SAMPLE),
        &state,
    ))
    .expect("the commit command closes the bank");

    assert_eq!(registered["frames"], json!(48_000));
    assert_eq!(committed["samples"], json!(1));
    assert_eq!(committed["zones"], json!(1));
    assert_eq!(committed["legatoTransitions"], json!(0));
    assert_eq!(committed["bytes"], json!(48_000 * 4));
    assert!(
        state
            .levain_banks
            .lock()
            .expect("the bank lock opens")
            .is_committed(BANK),
        "the commands filled a store the mapper would read as holding no bank"
    );
}
