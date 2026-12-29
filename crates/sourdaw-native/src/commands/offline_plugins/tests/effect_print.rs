//! What an offline print contains: dry render through the live settings, stock
//! and hosted devices, latency alignment, trimmed heads and mid-render writes.

use super::support::*;
use super::*;

// ── (a) The print contains the plugin ───────────────────────────────────

fn the_print_is_the_dry_render_through_the_live_instances_settings(format: Format) {
    let fx = InstalledFx::create(&format!("print-{format:?}"));
    let (state, live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(Some(record_offline_state)));
    OFFLINE_STATE.with(|states| states.borrow_mut().clear());

    let dry = render(batch(impulse_track(json!([]))), &state, &ui, &seams, None)
        .expect("the dry render renders");
    let print = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the attached effect renders offline");

    assert!(
        dry[IMPULSE_FRAME] != 0.0,
        "the dry render carries the impulse"
    );
    assert_frames_equal(&print, &through_the_effect(&dry, |_| LIVE_GAIN as f32));

    let offline_states = OFFLINE_STATE.with(|states| states.borrow().clone());
    assert_eq!(offline_states.len(), 1, "one offline instance was built");
    let expected_offline = match format {
        Format::Clap => CLAP_RENDER_OFFLINE,
        Format::Vst3 => VST3_OFFLINE,
    };
    let (offline_chunk, offline_rate) = &offline_states[0];
    let offline_recorded = recorded(offline_chunk, format);
    assert_eq!(offline_recorded.configured_mode, expected_offline);
    assert_eq!(
        offline_recorded.gain, LIVE_GAIN,
        "the live state was restored"
    );
    assert_eq!(
        *offline_rate, EXPORT_RATE,
        "the offline instance runs at the export rate"
    );

    let live_state = read_plugin_state_chunk(INSTANCE, &state).expect("the live state reads");
    let live_recorded = recorded(&live_state, format);
    let expected_live = match format {
        Format::Clap => MODE_NEVER_SET,
        Format::Vst3 => VST3_REALTIME,
    };
    assert_eq!(
        live_recorded.configured_mode, expected_live,
        "the live instance is still realtime"
    );
    assert_eq!(live_recorded.gain, LIVE_GAIN);
    let live_rate = live
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, String>(plugin.activation_sample_rate())
        })
        .expect("the live instance answers");
    assert_eq!(live_rate, LIVE_RATE, "the live instance was never re-rated");
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "one construction and one release, both on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_clap_print_is_the_dry_render_through_the_live_instances_settings() {
    the_print_is_the_dry_render_through_the_live_instances_settings(Format::Clap);
}

#[test]
fn a_vst3_print_is_the_dry_render_through_the_live_instances_settings() {
    the_print_is_the_dry_render_through_the_live_instances_settings(Format::Vst3);
}

#[test]
fn stock_eq_and_hosted_plugins_both_sound_in_a_native_print() {
    for format in [Format::Clap, Format::Vst3] {
        let fx = InstalledFx::create(&format!("stock-eq-{format:?}"));
        let (state, _live) = state_with_live_fx(&fx, format);
        let ui = Arc::new(RecordingUiThread::start());
        let seams = fx.seams();
        // The narrow boosted band changes the impulse and keeps its tail in
        // the normal float range for the duration of this comparison.
        let eq = json!({
            "id": "d-eq", "type": "builtin-eq", "bypassed": false,
            "parameterValues": { "high_gain": 24, "high_freq": 7500, "high_q": 8 }
        });
        let print = |devices| render(batch(impulse_track(devices)), &state, &ui, &seams, None);

        let dry = print(json!([])).expect("dry material prints");
        let eq_only = print(json!([eq.clone()])).expect("stock EQ prints");
        let mixed = print(json!([eq, fx_device()])).expect("stock EQ and hosted plugin print");

        assert_eq!(dry[IMPULSE_FRAME], 1.0);
        assert!(eq_only[IMPULSE_FRAME] > dry[IMPULSE_FRAME] + 0.1);
        assert!(!eq_only.iter().any(|sample| (0.5 * sample).is_subnormal()));
        let expected = through_the_effect(&eq_only, |_| LIVE_GAIN as f32);
        assert!(!expected.iter().any(|sample| sample.is_subnormal()));
        assert_frames_equal(&mixed, &expected);
    }
}

// ── (b) Plugin delay compensation ───────────────────────────────────────

fn a_dry_track_lands_aligned_with_the_offline_instances_latency_in(format: Format) {
    let fx = InstalledFx::create(&format!("pdc-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let dry_track = vec![
        strip("t2", json!([])),
        clip("t2", "impulse", DRY_IMPULSE_FRAME, 4),
    ];

    let dry_alone =
        render(batch(dry_track.clone()), &state, &ui, &seams, None).expect("the dry track renders");
    let plugin_track_dry =
        render(batch(impulse_track(json!([]))), &state, &ui, &seams, None).expect("renders");
    let mut both = impulse_track(json!([fx_device()]));
    both.extend(dry_track);
    let print = render(batch(both), &state, &ui, &seams, None).expect("both tracks render");

    let through = through_the_effect(&plugin_track_dry, |_| LIVE_GAIN as f32);
    let expected: Vec<f32> = (0..FRAMES)
        .map(|frame| {
            let held = frame
                .checked_sub(LATENCY_FRAMES)
                .map_or(0.0, |at| dry_alone[at]);
            through[frame] + held
        })
        .collect();
    assert!(dry_alone[DRY_IMPULSE_FRAME] != 0.0);
    assert_eq!(
        print[DRY_IMPULSE_FRAME], 0.0,
        "the dry track no longer leads"
    );
    assert_eq!(
        print[DRY_IMPULSE_FRAME + LATENCY_FRAMES],
        dry_alone[DRY_IMPULSE_FRAME],
        "the dry impulse lands the plugin's latency late"
    );
    assert_frames_equal(&print, &expected);
}

/// An export prints the compensation from the head: the engine renders the
/// depth it holds the master to, the hosted instance's own latency, ahead of
/// the requested frames and drops it, so the dry track keeps its timeline
/// frame, the latent strip arrives on it too, and the print keeps its length.
fn a_trimmed_print_starts_on_the_masters_timeline_frame_zero_in(format: Format) {
    let fx = InstalledFx::create(&format!("pdc-head-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let dry_track = vec![
        strip("t2", json!([])),
        clip("t2", "impulse", DRY_IMPULSE_FRAME, 4),
    ];
    let mut both = impulse_track(json!([fx_device()]));
    both.extend(dry_track.clone());

    let dry_alone =
        render(batch(dry_track), &state, &ui, &seams, None).expect("the dry track renders");
    let untrimmed = render(batch(both.clone()), &state, &ui, &seams, None).expect("renders");
    let trimmed = render_frames_from(
        batch(both),
        FRAMES as u32,
        OfflineRenderHead::MasterCompensationTrimmed,
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the trimmed print renders");

    assert_eq!(
        trimmed.len(),
        FRAMES,
        "the print keeps the frames it was asked for"
    );
    assert_eq!(
        trimmed[DRY_IMPULSE_FRAME], dry_alone[DRY_IMPULSE_FRAME],
        "the dry impulse is back on its own timeline frame"
    );
    let untrimmed_tail = FRAMES - LATENCY_FRAMES;
    assert_frames_equal(&trimmed[..untrimmed_tail], &untrimmed[LATENCY_FRAMES..]);
}

#[test]
fn a_trimmed_clap_print_starts_on_the_masters_timeline_frame_zero() {
    a_trimmed_print_starts_on_the_masters_timeline_frame_zero_in(Format::Clap);
}

#[test]
fn a_trimmed_vst3_print_starts_on_the_masters_timeline_frame_zero() {
    a_trimmed_print_starts_on_the_masters_timeline_frame_zero_in(Format::Vst3);
}

/// A trimmed print whose requested frames sit on the ceiling, behind a hosted
/// instance that declares latency, is refused as a head past the ceiling —
/// the distinct refusal the caller answers by rendering elsewhere — before a
/// block renders.
fn a_trimmed_print_whose_head_passes_the_ceiling_is_refused_as_such_in(format: Format) {
    let fx = InstalledFx::create(&format!("pdc-head-ceiling-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let frames = u32::try_from(MAX_OFFLINE_RENDER_FRAMES).expect("the ceiling fits a u32");

    let refusal = render_frames_from(
        batch(impulse_track(json!([fx_device()]))),
        frames,
        OfflineRenderHead::MasterCompensationTrimmed,
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("the head takes the print past the ceiling");

    assert_eq!(
        refusal,
        format!(
            "offline-render-head-past-ceiling: frame count {MAX_OFFLINE_RENDER_FRAMES} plus the \
             {LATENCY_FRAMES}-frame compensation head exceeds the offline render ceiling of \
             {MAX_OFFLINE_RENDER_FRAMES}"
        )
    );
}

#[test]
fn a_trimmed_clap_print_whose_head_passes_the_ceiling_is_refused_as_such() {
    a_trimmed_print_whose_head_passes_the_ceiling_is_refused_as_such_in(Format::Clap);
}

#[test]
fn a_trimmed_vst3_print_whose_head_passes_the_ceiling_is_refused_as_such() {
    a_trimmed_print_whose_head_passes_the_ceiling_is_refused_as_such_in(Format::Vst3);
}

#[test]
fn a_dry_track_lands_aligned_with_an_offline_clap_instances_latency() {
    a_dry_track_lands_aligned_with_the_offline_instances_latency_in(Format::Clap);
}

#[test]
fn a_dry_track_lands_aligned_with_an_offline_vst3_instances_latency() {
    a_dry_track_lands_aligned_with_the_offline_instances_latency_in(Format::Vst3);
}

// ── (c) Automation reaches the offline instance ─────────────────────────

fn a_hosted_parameter_write_mid_render_moves_the_offline_instance_in(format: Format) {
    // Two points inside one render block, neither on its head: the whole path
    // — mapping, engine stamp, bridge queue, wrapper, plugin — has to carry
    // each one to its own sample for the print to match.
    const BLOCK_HEAD: usize = 8_192;
    const FIRST_WRITE: usize = BLOCK_HEAD + 10;
    const SECOND_WRITE: usize = BLOCK_HEAD + 200;
    let fx = InstalledFx::create(&format!("automation-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let dc_track = |devices: Value| vec![strip("t1", devices), clip("t1", "dc", 0, FRAMES)];
    let write = |value: f64, frame: usize| {
        json!({ "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d-fx",
                        "parameterId": GAIN_PARAM_ID.to_string() },
            "write": { "shape": "step", "value": value, "time": frame as f64 / EXPORT_RATE } })
    };

    let dry = render(batch(dc_track(json!([]))), &state, &ui, &seams, None).expect("renders");
    let mut automated = dc_track(json!([fx_device()]));
    automated.push(write(1.0, FIRST_WRITE));
    automated.push(write(0.5, SECOND_WRITE));
    let print = render(batch(automated), &state, &ui, &seams, None).expect("renders");

    assert_eq!(BLOCK_HEAD % daw_engine::offline::OFFLINE_BLOCK_FRAMES, 0);
    const { assert!(SECOND_WRITE < BLOCK_HEAD + daw_engine::offline::OFFLINE_BLOCK_FRAMES) };
    let expected = through_the_effect(&dry, |frame| match frame {
        frame if frame < FIRST_WRITE => LIVE_GAIN as f32,
        frame if frame < SECOND_WRITE => 1.0,
        _ => 0.5,
    });
    assert_frames_equal(&print, &expected);
}

#[test]
fn a_hosted_parameter_write_mid_render_moves_an_offline_clap_instance_on_its_sample() {
    a_hosted_parameter_write_mid_render_moves_the_offline_instance_in(Format::Clap);
}

#[test]
fn a_hosted_parameter_write_mid_render_moves_an_offline_vst3_instance_on_its_sample() {
    a_hosted_parameter_write_mid_render_moves_the_offline_instance_in(Format::Vst3);
}
