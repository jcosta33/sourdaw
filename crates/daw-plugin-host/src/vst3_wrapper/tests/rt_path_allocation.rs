//! Allocation behavior of the render path.

use super::*;

// ── RT-path allocation ──────────────────────────────────────────────────

/// The audio path must not allocate. The queues, the event list, the scratch
/// buffers and the process context are all built during load; a block that
/// grows any of them would allocate on the audio thread.
///
/// Observed rather than asserted by inspection: the counting allocator below
/// records every allocation this thread makes, and the assertion is over the
/// difference across one `process` call.
#[test]
fn a_render_block_performs_no_heap_allocation() {
    let state = FakeState::with_event_input();
    let mut wrapper = load(&state, COMBINED_CID);
    // The first block enters the processing state; measure a steady-state one.
    render(&mut wrapper, 1.0, 128);

    let inputs_left = vec![0.5f32; 128];
    let inputs_right = vec![0.5f32; 128];
    let mut out_left = vec![0.0f32; 128];
    let mut out_right = vec![0.0f32; 128];
    let updates = [HostParameterUpdate {
        param_id: GAIN_PARAM,
        value: 0.5,
        sample_offset: 0,
    }];
    let notes = [host_note(60, 100, 0, true, 0)];

    // A block that carries a full gesture queue rather than a token one: the
    // drain sorts what it collected, and a sort only reaches its allocating
    // path once the slice is long enough. Measuring a one-gesture block would
    // report zero and prove nothing about a busy one.
    for param_id in 0..MAX_PARAMETER_QUEUES as ParamID {
        state.perform_edit_on(param_id, 1.0);
    }

    let inputs: [&[f32]; 2] = [&inputs_left, &inputs_right];
    let mut outputs: Vec<&mut [f32]> = vec![&mut out_left, &mut out_right];

    let before = allocation_count();
    wrapper.process_with_midi_and_parameters(&inputs, &mut outputs, 128, &notes, &updates);
    let after = allocation_count();

    assert_eq!(
        state.parameter_queues_seen.load(Ordering::Acquire),
        MAX_PARAMETER_QUEUES as int32,
        "the measured block was not the busy one this test means to measure"
    );
    assert_eq!(
        after - before,
        0,
        "the render path allocated {} times",
        after - before
    );
}
