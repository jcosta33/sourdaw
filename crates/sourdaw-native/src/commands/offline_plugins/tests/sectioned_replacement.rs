//! Renderer replacement aborting or cancelling retained sectioned sessions and
//! returning their upload slots and instances.

use super::support::*;
use super::*;

/// A renderer replacement that lands after a sectioned begin has mapped,
/// built and settled its hosted instance but before the session is registered
/// must abort that begin: no session is registered, no worker spawns, the
/// plugin is released on the UI thread and the admission slot is given back.
/// Two such replacements recover both slots, and a fresh begin succeeds.
fn a_renderer_replacement_before_registration_aborts_the_sectioned_begin_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-pre-registration-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let generation_before = state.session_generation();

    for cycle in 0..2 {
        seams.after_settle = Some(Box::new(|state: &AppState| {
            state.begin_renderer_session();
        }));
        let render_id = sectioned_render_id(&format!("pre-registration-{cycle}"));
        let refusal = request_sectioned(
            batch(impulse_track(json!([fx_device()]))),
            (OFFLINE_SECTION_FRAMES + 1) as u32,
            OfflineRenderHead::EngineFrameZero,
            &render_id,
            &state,
            &ui,
            &seams,
        )
        .expect_err("a replacement before registration aborts the begin");
        assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");

        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "the aborted begin retains no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "the aborted begin gives its slot back"
        );
    }
    assert_eq!(
        state.session_generation(),
        generation_before + 2,
        "two replacements advanced the generation"
    );

    seams.after_settle = None;
    let fresh_id = sectioned_render_id("pre-registration-fresh");
    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &fresh_id,
        &state,
        &ui,
        &seams,
    )
    .expect("a fresh-id begin succeeds after both aborted begins");
    cancel_graph_offline(fresh_id.clone(), &state).expect("the fresh cancel lands");
    wait_until_render_released(&state, &fresh_id);

    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        6,
        "two aborted constructions and one fresh construction, each released on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_renderer_replacement_before_registration_aborts_a_clap_sectioned_begin() {
    a_renderer_replacement_before_registration_aborts_the_sectioned_begin_in(Format::Clap);
}

#[test]
fn a_renderer_replacement_before_registration_aborts_a_vst3_sectioned_begin() {
    a_renderer_replacement_before_registration_aborts_the_sectioned_begin_in(Format::Vst3);
}

/// A renderer replacement loses every render id the old renderer held. Each
/// retained sectioned session must be cancelled by the actual replacement
/// path, release its worker's renderer, plugin instance and admission slot,
/// and leave admission open: twice over, so both slots are recovered and a
/// fresh-id begin still succeeds.
fn a_renderer_replacement_cancels_retained_sectioned_sessions_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-replacement-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let frames = (OFFLINE_SECTION_FRAMES + 1) as u32;

    for cycle in 0..2 {
        let render_id = sectioned_render_id(&format!("replacement-{cycle}"));
        request_sectioned(
            batch(impulse_track(json!([fx_device()]))),
            frames,
            OfflineRenderHead::EngineFrameZero,
            &render_id,
            &state,
            &ui,
            &seams,
        )
        .expect("the session begins under the old renderer");
        {
            let renders = state.offline_renders.lock().expect("renders");
            assert!(renders.session(&render_id).is_some());
            assert!(renders.in_flight(&render_id).is_some());
        }

        let generation = state.begin_renderer_session();
        assert!(
            generation > cycle as u64,
            "each replacement advances the generation"
        );
        wait_until_render_released(&state, &render_id);
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "a replacement retains no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "a replacement recovers its slot"
        );
    }

    let fresh_id = sectioned_render_id("replacement-fresh");
    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &fresh_id,
        &state,
        &ui,
        &seams,
    )
    .expect("a fresh-id begin succeeds after both replacements recovered their slots");
    cancel_graph_offline(fresh_id.clone(), &state).expect("the fresh cancel lands");
    wait_until_render_released(&state, &fresh_id);
    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&fresh_id).is_none());
        assert!(renders.in_flight(&fresh_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "the fresh cancel leaves no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "the fresh cancel gives its slot back"
        );
    }

    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        6,
        "three constructions and three releases, all on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_renderer_replacement_cancels_a_clap_sectioned_session_and_frees_its_slot() {
    a_renderer_replacement_cancels_retained_sectioned_sessions_in(Format::Clap);
}

#[test]
fn a_renderer_replacement_cancels_a_vst3_sectioned_session_and_frees_its_slot() {
    a_renderer_replacement_cancels_retained_sectioned_sessions_in(Format::Vst3);
}
