use super::super::*;
use super::support::*;

#[test]
fn a_linear_ramp_interpolates_frame_by_frame_between_its_endpoints() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(1.0);
    param.schedule(ramp(0, 4, 0.0, RampShape::Linear));

    assert_eq!(
        walk(&mut param, 6, &mut diagnostics),
        vec![1.0, 0.75, 0.5, 0.25, 0.0, 0.0]
    );
}

#[test]
fn an_exponential_ramp_moves_at_a_constant_ratio_between_its_endpoints() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(1.0);
    param.schedule(ramp(0, 4, 0.25, RampShape::Exponential));

    // 1.0 -> 0.25 is two halvings, so the ramp's midpoint is the geometric
    // mean 0.5 rather than the arithmetic 0.625 a linear ramp would land
    // on. That difference is the whole reason a fader wants this shape.
    let values = walk(&mut param, 5, &mut diagnostics);
    let expected = [1.0, 0.25_f32.powf(0.25), 0.5, 0.25_f32.powf(0.75), 0.25];
    for (index, (value, want)) in values.iter().zip(expected.iter()).enumerate() {
        assert!(
            (value - want).abs() < 1e-6,
            "frame {index}: {value} should be {want}"
        );
    }
    assert!((values[2] - 0.5).abs() < 1e-6);
    assert_eq!(diagnostics.snapshot().exponential_ramp_fallbacks, 0);
}

#[test]
fn an_exponential_ramp_onto_zero_falls_back_to_linear_and_says_so() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(1.0);
    param.schedule(ramp(0, 4, 0.0, RampShape::Exponential));

    // A constant-ratio ramp cannot reach zero. Running it anyway produces
    // NaN, so the parameter runs the linear ramp and records the
    // substitution rather than emitting a silent fault into the mix.
    assert_eq!(
        walk(&mut param, 4, &mut diagnostics),
        vec![1.0, 0.75, 0.5, 0.25]
    );
    assert_eq!(diagnostics.snapshot().exponential_ramp_fallbacks, 1);
}

#[test]
fn a_stamp_the_playhead_has_already_passed_resolves_to_the_ramps_end_state() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(1.0);
    param.schedule(ramp(10, 4, 0.5, RampShape::Linear));

    assert_eq!(param.value_at(100, &mut diagnostics), 0.5);
}

#[test]
fn events_land_in_timeline_order_however_they_arrive() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(0.0);
    // Queued newest-stamp-first: the stamp is authoritative, not the
    // arrival order, or the same command stream would render differently
    // depending on how the control thread batched it.
    param.schedule(ramp(4, 0, 0.75, RampShape::Step));
    param.schedule(ramp(2, 0, 0.5, RampShape::Step));

    assert_eq!(
        walk(&mut param, 6, &mut diagnostics),
        vec![0.0, 0.0, 0.5, 0.5, 0.75, 0.75]
    );
}

#[test]
fn a_pending_step_is_history_at_its_stamp_whatever_duration_it_carries() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(0.0);
    // No producer stamps a duration onto a Step today, but `begin` lands
    // one instantly at its stamp regardless — so the cancel law must read
    // its landing the same way, or a replacing write would erase landed
    // history it should glide from.
    param.write(AutomationWrite::Append(ramp(2, 8, 0.5, RampShape::Step)));
    param.write(AutomationWrite::Replace(ramp(6, 0, 1.0, RampShape::Step)));

    assert_eq!(
        walk(&mut param, 8, &mut diagnostics),
        vec![0.0, 0.0, 0.5, 0.5, 0.5, 0.5, 1.0, 1.0]
    );
}

#[test]
fn a_settled_parameter_resolves_once_for_the_whole_block_and_a_ramped_one_does_not() {
    let mut param = RampedParam::new(0.5);
    assert_eq!(param.block_constant(0, 8), Some(0.5));

    param.schedule(ramp(4, 0, 1.0, RampShape::Step));
    assert_eq!(param.block_constant(0, 8), None);
    // The stamp falls beyond this block, so the block is still constant.
    assert_eq!(param.block_constant(0, 4), Some(0.5));
}

#[test]
fn a_parameter_queue_past_its_capacity_refuses_the_newest_event() {
    let mut param = RampedParam::new(1.0);
    for index in 0..AUTOMATION_QUEUE_CAPACITY {
        assert!(param.schedule(ramp(index as u64, 0, 0.5, RampShape::Step)));
    }

    // Growing the queue would have called the allocator inside the audio
    // deadline. A refusal the caller counts is the alternative.
    assert!(!param.schedule(ramp(100, 0, 0.5, RampShape::Step)));
}

#[test]
fn a_refused_automation_event_is_counted_rather_than_grown() {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    for index in 0..=AUTOMATION_QUEUE_CAPACITY {
        graph.automate(
            AutomationTarget::TrackGain(1),
            AutomationWrite::Append(ramp(1_000 + index as u64, 0, 0.5, RampShape::Step)),
        );
    }

    assert_eq!(graph.diagnostics().automation_queue_overflows, 1);
}

/// `from_name` is the inverse of `name`, so the named boundary the control
/// side resolves through and the addressed command the audio thread
/// applies cannot drift into meaning different things.
#[test]
fn device_param_from_name_is_the_inverse_of_name() {
    for param in [
        DeviceParam::ShiftSemitones,
        DeviceParam::RetuneSpeedMs,
        DeviceParam::FormantPreserve,
    ] {
        let name = param.name().expect("a named built-in parameter has a name");
        assert_eq!(DeviceParam::from_name(name), Some(param));
    }
    assert_eq!(DeviceParam::from_name("not_a_real_param"), None);
    let cutoff =
        BuiltinParamName::parse("cutoff").expect("'cutoff' is shaped like a parameter name");
    assert_eq!(
        DeviceParam::BuiltinNamed(cutoff).name(),
        None,
        "a built-in body's parameter carries that body's own name, not one of the engine's"
    );
}

/// A parameter name survives the wire unchanged: what the mapper parsed is
/// what the instrument's own `set_param` is handed.
///
/// The name is copied into a fixed buffer, so a length or an offset off by
/// one reads back as a different word — or as one with the buffer's zero
/// padding still on it.
#[test]
fn a_builtin_param_name_reads_back_as_the_name_it_was_parsed_from() {
    let parsed = BuiltinParamName::parse("cutoff").expect("'cutoff' is a well-shaped name");

    assert_eq!(parsed.as_str(), Some("cutoff"));
}

/// The inline name keeps a parameter address inside the size
/// [`BuiltinParamName`] documents.
///
/// The address sits in every slot of the [`DeviceParamQueue`] each effect
/// holds inline, so a byte here is multiplied by the queue's capacity and
/// again by the whole effect table. Widening it is a megabyte-scale
/// decision, and the documented figure has to move with it.
#[test]
fn builtin_param_name_keeps_device_param_within_its_stated_size() {
    let size = std::mem::size_of::<DeviceParam>();

    assert_eq!(
        size, 42,
        "a device parameter address is {size} bytes, not the 42 documented on \
         `BuiltinParamName` — move that figure, the `DeviceParamEvent` and per-queue \
         byte counts, and the per-scheduler total with it"
    );
}

/// A name exactly as long as the buffer parses.
///
/// The capacity is the wire's whole allowance for a built-in body's
/// vocabulary to grow, so a bound written as `>=` rather than `>` would
/// refuse the longest name that still fits.
#[test]
fn a_builtin_param_name_filling_the_buffer_parses() {
    let longest = "a".repeat(BUILTIN_PARAM_NAME_CAPACITY);

    let parsed =
        BuiltinParamName::parse(&longest).expect("a name the length of the buffer fits the buffer");

    assert_eq!(parsed.as_str(), Some(longest.as_str()));
}

/// A key that was never shaped like any built-in's name is refused by
/// shape.
///
/// The instrument answers a name it does not know by doing nothing, so a
/// misspelled key would otherwise be a parameter write the producer
/// believes landed and the mix never heard. Shape is the whole of the
/// refusal the engine can make without keeping a copy of the instrument's
/// table, and each row here is a different way to miss every built-in's
/// vocabulary — snake_case and camelCase alike, since the shape admits
/// both.
#[test]
fn a_key_shaped_unlike_a_builtin_param_name_is_refused() {
    let too_long = "a".repeat(BUILTIN_PARAM_NAME_CAPACITY + 1);

    assert_eq!(
        BuiltinParamName::parse(""),
        None,
        "the empty key names no parameter"
    );
    assert_eq!(
        BuiltinParamName::parse("cut off"),
        None,
        "a space is not a character of any built-in's vocabulary"
    );
    assert_eq!(
        BuiltinParamName::parse("cut-off"),
        None,
        "a hyphen is not a character of any built-in's vocabulary"
    );
    assert_eq!(
        BuiltinParamName::parse(&too_long),
        None,
        "a name past the buffer would be truncated into a different word"
    );
}

/// A camelCase name — Grinder's own spelling — parses exactly like a
/// snake_case one, and the dynamic `neuralCustomConvWeight{layer}_{idx}`
/// family the capacity doc cites round-trips at its longest.
///
/// Shape admits both spellings because the carrier does not know which
/// vocabulary a name belongs to; it is the instrument's own `set_param`,
/// not this parser, that decides whether a camelCase key means anything.
#[test]
fn a_camel_case_builtin_param_name_parses() {
    let longest_dynamic = BuiltinParamName::parse("neuralCustomConvWeight3_2")
        .expect("a well-shaped camelCase name parses");
    assert_eq!(longest_dynamic.as_str(), Some("neuralCustomConvWeight3_2"));

    let round_tripped =
        BuiltinParamName::parse("inputGain").expect("a well-shaped camelCase name parses");
    assert_eq!(round_tripped.as_str(), Some("inputGain"));
}

#[test]
fn device_parameter_events_pop_in_stamp_order_once_the_block_reaches_them() {
    let mut queue = DeviceParamQueue::new();
    assert!(queue.is_empty());
    assert!(queue.schedule(DeviceParamEvent {
        param: DeviceParamTarget::Builtin(DeviceParam::RetuneSpeedMs),
        value: 20.0,
        at_frame: 8,
    }));
    assert!(queue.schedule(DeviceParamEvent {
        param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
        value: 5.0,
        at_frame: 4,
    }));
    assert_eq!(queue.len(), 2);

    // Nothing is due before the earliest stamp, and the earliest comes out
    // first whichever order the two arrived in.
    assert_eq!(queue.pop_due(3), None);
    assert_eq!(
        queue.pop_due(4).map(|event| (event.param, event.value)),
        Some((DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones), 5.0))
    );
    assert_eq!(queue.pop_due(4), None);
    assert_eq!(
        queue.pop_due(9).map(|event| (event.param, event.value)),
        Some((DeviceParamTarget::Builtin(DeviceParam::RetuneSpeedMs), 20.0))
    );
    assert!(queue.is_empty());
}

#[test]
fn a_device_parameter_queue_past_its_capacity_refuses_rather_than_growing() {
    let mut queue = DeviceParamQueue::new();
    for index in 0..DEVICE_PARAM_QUEUE_CAPACITY {
        assert!(queue.schedule(DeviceParamEvent {
            param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
            value: 1.0,
            at_frame: index as u64,
        }));
    }

    assert!(!queue.schedule(DeviceParamEvent {
        param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
        value: 1.0,
        at_frame: 100,
    }));
    assert_eq!(queue.len(), DEVICE_PARAM_QUEUE_CAPACITY);
}

#[test]
fn device_hold_compacts_only_the_old_canonical_tail_without_a_slot_or_value() {
    let a = DeviceParamTarget::Hosted { id: 4 };
    let b = DeviceParamTarget::Hosted { id: 7 };
    let mut queue = DeviceParamQueue::new();
    queue.hold(a, 0);
    assert!(queue.is_empty());
    for index in 0..DEVICE_PARAM_QUEUE_CAPACITY {
        assert!(queue.schedule(DeviceParamEvent {
            param: if index % 2 == 0 { a } else { b },
            at_frame: index as u64 / 2,
            value: index as f64 + 0.123_456_789_012_345,
        }));
    }
    queue.hold(a, 1);
    queue.hold(a, 1);
    assert_eq!(queue.len(), 33);
    assert!(queue.schedule(DeviceParamEvent {
        param: a,
        at_frame: 1,
        value: 0.75,
    }));
    let mut actual = Vec::new();
    while let Some(event) = queue.pop_due(u64::MAX) {
        actual.push((event.param, event.at_frame, event.value));
    }
    assert_eq!(actual[0], (a, 0, 0.123_456_789_012_345));
    assert_eq!(actual[1], (b, 0, 1.123_456_789_012_345));
    assert_eq!(actual[2], (b, 1, 3.123_456_789_012_345));
    assert_eq!(actual[3], (a, 1, 0.75));
    assert!(actual[4..].iter().all(|event| event.0 == b));
    assert!(queue.schedule(DeviceParamEvent {
        param: b,
        at_frame: 0,
        value: 0.4,
    }));
    assert!(queue.schedule(DeviceParamEvent {
        param: a,
        at_frame: 0,
        value: 0.5,
    }));
    queue.hold(b, 0);
    let retained = queue.pop_due(u64::MAX).unwrap();
    assert_eq!((retained.param, retained.value), (a, 0.5));
    assert!(queue.is_empty());
}

#[test]
fn a_replacing_write_supersedes_the_queue_and_an_appending_one_fills_it() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut replaced = RampedParam::new(0.0);
    let mut appended = RampedParam::new(0.0);

    // Twenty ticks of a dragged fader, each meaning to supersede the last.
    for tick in 0..20u64 {
        let event = ramp(tick, 4, tick as f32, RampShape::Linear);
        assert!(
            replaced.write(AutomationWrite::Replace(event)),
            "tick {tick} of a replacing stream must always find a slot"
        );
        // The same stream appended runs out of queue in eight ticks, which
        // is the failure this primitive exists to remove.
        assert_eq!(
            appended.write(AutomationWrite::Append(event)),
            tick < AUTOMATION_QUEUE_CAPACITY as u64
        );
    }

    // The replacing stream lands on the target the user actually dragged
    // to. The appending one is stranded on the eighth tick's target,
    // however long the drag went on.
    assert_eq!(replaced.value_at(100, &mut diagnostics), 19.0);
    assert_eq!(appended.value_at(100, &mut diagnostics), 7.0);
}

#[test]
fn a_replacing_ramp_continues_the_trajectory_instead_of_compounding_onto_it() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(1.0);
    param.write(AutomationWrite::Replace(ramp(0, 8, 0.0, RampShape::Linear)));
    assert_eq!(param.value_at(2, &mut diagnostics), 0.75);

    // A second tick, aimed at 1.0 four frames out. It has to start from
    // where the parameter actually is at frame 4 — mid-glide at 0.5 — not
    // from the 0.0 the first ramp was still aiming at.
    param.write(AutomationWrite::Replace(ramp(4, 4, 1.0, RampShape::Linear)));
    assert_eq!(param.value_at(4, &mut diagnostics), 0.5);
    assert_eq!(param.value_at(6, &mut diagnostics), 0.75);
    assert_eq!(param.value_at(8, &mut diagnostics), 1.0);
}

#[test]
fn a_replacing_ramp_keeps_a_change_that_lands_before_it_starts() {
    // The offline shape: the whole window queues before the playhead
    // moves, and the strip's creation state is itself a queued step at
    // frame 0. A ramp replacing at frame 8 must glide *from* that state,
    // not erase it — Web Audio's `cancelScheduledValues(startTime)` drops
    // events by the frame they land on, and frame 0 is history at 8.
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(1.0);
    param.write(AutomationWrite::Append(ramp(0, 0, 0.5, RampShape::Step)));
    param.write(AutomationWrite::Replace(ramp(8, 8, 1.0, RampShape::Linear)));

    // Erasing the step would leave both of these flat at the 1.0 the
    // parameter was constructed with.
    assert_eq!(param.value_at(0, &mut diagnostics), 0.5);
    assert_eq!(param.value_at(12, &mut diagnostics), 0.75);
    assert_eq!(param.value_at(16, &mut diagnostics), 1.0);
}

#[test]
fn a_replacing_ramp_drops_a_pending_ramp_still_gliding_across_its_start() {
    // The earlier ramp starts before the replacement but lands after it:
    // stale by the stamp law even though its start frame is earlier, and
    // gone whole rather than truncated — nothing glides toward 0.0 first.
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(0.75);
    param.write(AutomationWrite::Append(ramp(4, 8, 0.0, RampShape::Linear)));
    param.write(AutomationWrite::Replace(ramp(
        8,
        4,
        0.25,
        RampShape::Linear,
    )));

    assert_eq!(param.value_at(6, &mut diagnostics), 0.75);
    assert_eq!(param.value_at(10, &mut diagnostics), 0.5);
    assert_eq!(param.value_at(12, &mut diagnostics), 0.25);
}

#[test]
fn a_hold_keeps_a_change_that_landed_before_the_frame_it_names() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(1.0);
    param.write(AutomationWrite::Append(ramp(0, 0, 0.5, RampShape::Step)));
    param.write(AutomationWrite::Append(ramp(8, 0, 0.9, RampShape::Step)));
    param.write(AutomationWrite::Hold { at_frame: 4 });

    // The step at 0 is history and lands; the step at 8 was aimed past
    // the hold and dies with it.
    assert_eq!(param.value_at(100, &mut diagnostics), 0.5);
}

#[test]
fn a_hold_freezes_the_parameter_on_the_frame_it_names_and_drops_what_was_queued() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut param = RampedParam::new(1.0);
    param.write(AutomationWrite::Append(ramp(0, 8, 0.0, RampShape::Linear)));
    param.write(AutomationWrite::Append(ramp(8, 0, 0.9, RampShape::Step)));
    assert_eq!(param.value_at(2, &mut diagnostics), 0.75);

    param.write(AutomationWrite::Hold { at_frame: 4 });

    // Frozen on frame 4, not on the frame the block happened to reach the
    // hold on, and holding rather than jumping.
    assert_eq!(param.value_at(3, &mut diagnostics), 0.625);
    assert_eq!(param.value_at(4, &mut diagnostics), 0.5);
    assert_eq!(param.value_at(5, &mut diagnostics), 0.5);
    // The change stamped behind the hold went with it: it was aimed at a
    // trajectory the hold ended.
    assert_eq!(param.value_at(100, &mut diagnostics), 0.5);
}

#[test]
fn a_locate_drops_the_window_beyond_it_and_keeps_what_the_playhead_passed() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    graph.automate(
        AutomationTarget::TrackGain(1),
        AutomationWrite::Append(ramp(4, 0, 0.5, RampShape::Step)),
    );
    graph.automate(
        AutomationTarget::TrackGain(1),
        AutomationWrite::Append(ramp(12, 0, 0.25, RampShape::Step)),
    );

    graph.seek(8);

    // The change the locate skipped over still lands, which is what puts
    // the fader on the curve where the playhead now stands. The change
    // beyond the locate is gone: it belongs to a window the control thread
    // pushed for the old position and will re-issue for the new one.
    let gain = &mut graph.track_mut(1).expect("the track").gain;
    assert_eq!(gain.value_at(8, &mut diagnostics), 0.5);
    assert_eq!(gain.value_at(100, &mut diagnostics), 0.5);
}

#[test]
fn a_locate_drops_a_change_stamped_exactly_on_its_frame() {
    // The boundary is the law the control thread orders itself around: a
    // write stamped on the locate frame belongs to the stale window and
    // dies with it, so the window pushed *after* the locate is the only
    // thing that can land there. Pinned separately because the straddling
    // test above cannot tell `>=` from `>`.
    let mut diagnostics = TimelineRtDiagnostics::new();
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    graph.automate(
        AutomationTarget::TrackGain(1),
        AutomationWrite::Append(ramp(8, 0, 0.25, RampShape::Step)),
    );

    graph.seek(8);

    let gain = &mut graph.track_mut(1).expect("the track").gain;
    assert_eq!(gain.value_at(8, &mut diagnostics), 1.0);
    assert_eq!(gain.value_at(100, &mut diagnostics), 1.0);
}
