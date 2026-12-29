use super::super::*;
use super::support::runtime::*;
use crate::state::AppState;
use daw_core::PluginInstanceId;

#[test]
fn get_plugin_state_reads_engine_owned_runtime_owner_through_command_state() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", vec![1, 2, 3]);

    let result = read_plugin_state_chunk("engine-owned-fixture", &state);

    assert_eq!(result.map_err(|error| error.to_string()), Ok(vec![1, 2, 3]));
}

#[test]
fn set_plugin_state_writes_engine_owned_runtime_owner_through_command_state() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", vec![1, 2, 3]);

    let set_result = write_plugin_state_chunk("engine-owned-fixture", &[9, 8, 7], &state);
    let get_result = read_plugin_state_chunk("engine-owned-fixture", &state);

    assert_eq!(set_result.map_err(|error| error.to_string()), Ok(()));
    assert_eq!(
        get_result.map_err(|error| error.to_string()),
        Ok(vec![9, 8, 7])
    );
}

/// The body's contract is the bytes; how they cross the wire is the
/// shell's business.
#[test]
fn get_plugin_state_bytes_returns_the_stored_chunk() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", vec![1, 2, 3]);

    let response = crate::block_on_test(get_plugin_state_bytes(
        PluginInstanceId("engine-owned-fixture".to_string()),
        &state,
    ))
    .expect("state read should succeed");

    assert_eq!(response, vec![1, 2, 3]);
}

#[test]
fn get_plugin_state_bytes_preserves_zero_and_high_bytes_verbatim() {
    let state = AppState::default();
    let chunk = vec![0u8, 1, 127, 128, 200, 254, 255, 0];
    insert_engine_owned_fixture(&state, "engine-owned-fixture", chunk.clone());

    let response = crate::block_on_test(get_plugin_state_bytes(
        PluginInstanceId("engine-owned-fixture".to_string()),
        &state,
    ))
    .expect("state read should succeed");

    assert_eq!(response, chunk);
}

#[test]
fn plugin_state_round_trips_every_byte_value_through_the_shared_chunk_accessors() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", Vec::new());
    let chunk: Vec<u8> = (0..=255u8).collect();

    write_plugin_state_chunk("engine-owned-fixture", &chunk, &state)
        .expect("state write should succeed");
    let restored =
        read_plugin_state_chunk("engine-owned-fixture", &state).expect("state read should succeed");

    assert_eq!(restored, chunk);
}

#[test]
fn plugin_state_accessors_reject_an_unknown_instance() {
    let state = AppState::default();

    let read = read_plugin_state_chunk("no-such-instance", &state);
    let write = write_plugin_state_chunk("no-such-instance", &[1], &state);

    assert_eq!(
        read.map_err(|error| error.to_string()),
        Err("No plugin instance: no-such-instance".to_string())
    );
    assert_eq!(
        write.map_err(|error| error.to_string()),
        Err("No plugin instance: no-such-instance".to_string())
    );
}
