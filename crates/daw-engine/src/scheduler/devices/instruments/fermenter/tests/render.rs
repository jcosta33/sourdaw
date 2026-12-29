//! Tests for the owned built-in body.

// @generated-imports-begin
use daw_dsp::fermenter::FermenterInstance;
use daw_dsp::fermenter::FERMENTER_BLOCK_FRAMES;

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::fermenter::FermenterReading;
use crate::scheduler::devices::instruments::fermenter::FERMENTER_MAX_VOICES;
use crate::scheduler::devices::instruments::fermenter::FERMENTER_TELEMETRY_SCOPE_FRAMES;
use crate::scheduler::tests::support::*;
// @generated-imports-end

use super::*;

/// A [`FermenterInstance`] buffers exactly [`FERMENTER_BLOCK_FRAMES`], the
/// size `render_run`'s `from_raw_parts` slices trust without checking.
///
/// `FermenterInstance::new` and this file's `FERMENTER_BLOCK_FRAMES`
/// import both live in daw-dsp now, but nothing stops a future edit to
/// daw-dsp's constructor from sizing the buffers off a separate literal
/// again; this test is what would catch that.
#[test]
fn a_fermenter_instance_buffers_exactly_the_frames_a_run_reads() {
    let instance = FermenterInstance::new(FERMENTER_RATE, FERMENTER_MAX_VOICES);
    assert_eq!(
        instance.channel_buffer_frames(),
        (FERMENTER_BLOCK_FRAMES, FERMENTER_BLOCK_FRAMES),
        "FermenterInstance's left and right channel buffers must both be \
         exactly FERMENTER_BLOCK_FRAMES long, or render_run's from_raw_parts \
         slices read past the allocation"
    );
}

/// A note scheduled for a Fermenter sounds from the frame it was written
/// for, and the master is silent ahead of it.
///
/// The onset sits mid-block, three block boundaries into the render, so a
/// body that quantised the note to the head of the block it arrived in —
/// or to the head of the callback — would put the first non-zero sample
/// where the leading assertion reads silence.
#[test]
fn a_fermenter_note_on_sounds_from_the_frame_it_was_scheduled_for() {
    const BLOCK: usize = 128;
    const NOTE_ON: u64 = 300;
    const ONSET: usize = NOTE_ON as usize;

    let mut harness = Harness::new(32);
    track_with_fermenter(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(7, &[(NOTE_ON, 60, true)]));

    let (left, _right) = render_master(&mut harness, BLOCK, 4);

    assert!(
        left[..ONSET].iter().all(|sample| *sample == 0.0),
        "the master carried signal before the note was written for"
    );
    assert!(
        left[ONSET..ONSET + BLOCK]
            .iter()
            .any(|sample| *sample != 0.0),
        "the note never sounded in the block that renders its frame"
    );
}

/// A live note reaches the Fermenter's meter and voice count through the
/// real scheduler render path, and the window it publishes is exactly the
/// instrument output of the last complete 128-frame window.
#[test]
fn a_live_fermenter_note_publishes_voices_peaks_and_the_scope_it_rendered() {
    const EFFECT_ID: usize = 7;
    const WINDOWS: usize = 2;
    let patch = [(fermenter_name("reverb_mix"), 0.0)];

    let mut harness = Harness::new(32);
    let telemetry = track_with_telemetry_fermenter(&mut harness, 1, EFFECT_ID, &patch);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(EFFECT_ID, note_on(60)));

    let (rendered_left, _rendered_right) =
        render_master(&mut harness, FERMENTER_BLOCK_FRAMES, WINDOWS);
    assert!(
        rendered_left.iter().any(|sample| *sample != 0.0),
        "the instrument never sounded, so the telemetry below proves nothing"
    );

    let mut reference = FermenterInstance::new(FERMENTER_RATE, FERMENTER_MAX_VOICES);
    reference.set_param("reverb_mix", 0.0);
    let mut last_left = vec![0.0_f32; FERMENTER_BLOCK_FRAMES];
    let mut last_right = vec![0.0_f32; FERMENTER_BLOCK_FRAMES];
    for window in 0..WINDOWS {
        if window == 0 {
            assert!(
                reference.push_note_on(60, 100, 0, 0),
                "the reference instance refused the note"
            );
        }
        let rendered_left = reference.process(FERMENTER_BLOCK_FRAMES as u32);
        let rendered_right = reference.get_right_ptr();
        // SAFETY: `process` has just rendered `FERMENTER_BLOCK_FRAMES`
        // frames into the instance's own pair of buffers, which are
        // exactly that long and are never resized.
        let left = unsafe { std::slice::from_raw_parts(rendered_left, FERMENTER_BLOCK_FRAMES) };
        // SAFETY: `rendered_right` names the separate right buffer of that
        // pair, rendered and sized exactly as the left one above.
        let right =
            unsafe { std::slice::from_raw_parts(rendered_right, FERMENTER_BLOCK_FRAMES) };
        last_left.copy_from_slice(left);
        last_right.copy_from_slice(right);
    }

    let expected_voices = reference.active_voices();
    let reading = telemetry.snapshot();
    assert!(expected_voices > 0, "the reference note never held a voice");
    assert_eq!(
        reading.active_voices, expected_voices,
        "the meter's voice count is not the instrument's own sounding-voice count"
    );
    let peak_l = last_left
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
    let peak_r = last_right
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
    assert_eq!(reading.peak_l, peak_l, "the left peak is not the window's");
    assert_eq!(reading.peak_r, peak_r, "the right peak is not the window's");
    assert_eq!(
        reading.scope.to_vec(),
        last_left,
        "the scope is not the instrument's last 128 rendered left samples"
    );
}

/// A released Fermenter note decays: once the voice and its tail have
/// ended the next window reports no voices and exactly zero peaks and
/// scope, so the panel can go dark instead of holding stale voices.
#[test]
fn a_released_fermenter_note_decays_to_zero_voices_and_silence() {
    const EFFECT_ID: usize = 7;
    const BLOCK: usize = 1024;
    let patch = [
        (fermenter_name("amp_release"), 0.01),
        (fermenter_name("reverb_mix"), 0.0),
    ];

    let mut harness = Harness::new(32);
    let telemetry = track_with_telemetry_fermenter(&mut harness, 1, EFFECT_ID, &patch);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(EFFECT_ID, note_on(60)));
    harness.render(FERMENTER_BLOCK_FRAMES);
    let sounding = telemetry.snapshot();
    assert!(
        sounding.active_voices > 0,
        "the note never held a voice, so the release below proves nothing"
    );
    assert!(sounding.peak_l > 0.0, "the note never produced a left peak");
    assert!(
        sounding.scope.iter().any(|sample| *sample != 0.0),
        "the note never produced a scope"
    );

    let mut release = note_on(60);
    release.is_note_on = false;
    harness.send(GraphCommand::SendMidiNote(EFFECT_ID, release));

    let mut silent = None;
    for _ in 0..200 {
        harness.render(BLOCK);
        let reading = telemetry.snapshot();
        if reading.active_voices == 0
            && reading.peak_l == 0.0
            && reading.peak_r == 0.0
            && reading.scope.iter().all(|sample| *sample == 0.0)
        {
            silent = Some(reading);
            break;
        }
    }

    assert!(
        silent.is_some(),
        "the released Fermenter never published a silent, zero-voice window"
    );
}

/// A clip control's notes reach the same telemetry: a phrase scheduled
/// through `ScheduleMidiNotes` sounds a voice and peaks in the meter.
#[test]
fn a_scheduled_clip_fermenter_phrase_publishes_voices_and_peaks() {
    const EFFECT_ID: usize = 7;
    let patch = [(fermenter_name("reverb_mix"), 0.0)];

    let mut harness = Harness::new(32);
    let telemetry = track_with_telemetry_fermenter(&mut harness, 1, EFFECT_ID, &patch);
    harness.playing();
    harness.send(schedule_phrase(
        EFFECT_ID,
        &[(0, 60, true), (4096, 60, false)],
    ));

    harness.render(FERMENTER_BLOCK_FRAMES * 2);

    let reading = telemetry.snapshot();
    assert!(
        reading.active_voices > 0,
        "a scheduled clip note did not reach the voice count"
    );
    assert!(
        reading.peak_l > 0.0,
        "the scheduled note produced no left peak"
    );
    assert!(
        reading.peak_r > 0.0,
        "the scheduled note produced no right peak"
    );
    assert!(
        reading.scope.iter().any(|sample| *sample != 0.0),
        "the scheduled note produced no scope"
    );
}

/// Two Fermenters on different strips publish their own readings: a note
/// on one does not light the other's meter or voice count.
#[test]
fn two_fermenter_devices_publish_independent_readings() {
    const SOUNDING_ID: usize = 7;
    const SILENT_ID: usize = 8;
    let patch = [(fermenter_name("reverb_mix"), 0.0)];

    let mut harness = Harness::new(32);
    let sounding = track_with_telemetry_fermenter(&mut harness, 1, SOUNDING_ID, &patch);
    let silent = track_with_telemetry_fermenter(&mut harness, 2, SILENT_ID, &patch);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(SOUNDING_ID, note_on(60)));

    harness.render(FERMENTER_BLOCK_FRAMES * 2);

    let sounding = sounding.snapshot();
    let silent = silent.snapshot();
    assert!(
        sounding.active_voices > 0,
        "the noted device never held a voice"
    );
    assert!(
        sounding.peak_l > 0.0,
        "the noted device never produced a peak"
    );
    assert_eq!(
        silent.active_voices, 0,
        "a silent Fermenter reported another device's voices"
    );
    assert_eq!(silent.peak_l, 0.0);
    assert_eq!(silent.peak_r, 0.0);
    assert!(
        silent.scope.iter().all(|sample| *sample == 0.0),
        "a silent Fermenter reported another device's scope"
    );
}

/// A bypassed Fermenter publishes silence instead of holding the last
/// window it rendered. The clear also ends the window in progress, so the
/// first window published after bypass is lifted holds only samples from
/// after it.
#[test]
fn a_bypassed_fermenter_publishes_silence_and_resumes_with_a_fresh_window() {
    const EFFECT_ID: usize = 7;
    const HALF_WINDOW: usize = FERMENTER_TELEMETRY_SCOPE_FRAMES / 2;
    let patch = [(fermenter_name("reverb_mix"), 0.0)];

    let mut harness = Harness::new(32);
    let telemetry = track_with_telemetry_fermenter(&mut harness, 1, EFFECT_ID, &patch);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(EFFECT_ID, note_on(60)));

    harness.render(FERMENTER_BLOCK_FRAMES);
    let (partial_left, _partial_right) = harness.render(HALF_WINDOW);
    assert!(
        partial_left.iter().any(|sample| *sample != 0.0),
        "the held note rendered no samples into the window bypass interrupts"
    );
    let sounding = telemetry.snapshot();
    assert!(
        sounding.active_voices > 0,
        "the note never held a voice, so the bypass below proves nothing"
    );
    assert!(sounding.peak_l > 0.0, "the note never produced a left peak");
    assert!(
        sounding.scope.iter().any(|sample| *sample != 0.0),
        "the note never produced a scope"
    );

    harness.send(GraphCommand::SetBypass(EFFECT_ID, true));
    for block in 0..2 {
        harness.render(FERMENTER_BLOCK_FRAMES);
        assert_eq!(
            telemetry.snapshot(),
            FermenterReading::default(),
            "bypassed block {block} still reported a reading from before the bypass"
        );
    }

    harness.send(GraphCommand::SetBypass(EFFECT_ID, false));
    harness.send(GraphCommand::SendMidiNote(EFFECT_ID, note_on(64)));
    harness.render(HALF_WINDOW);
    assert_eq!(
        telemetry.snapshot(),
        FermenterReading::default(),
        "the first window after bypass still carried samples from before it"
    );

    harness.render(FERMENTER_BLOCK_FRAMES);
    let resumed = telemetry.snapshot();
    assert!(
        resumed.active_voices > 0,
        "the fresh note did not hold a voice after the bypass"
    );
    assert!(
        resumed.peak_l > 0.0,
        "the fresh note published no left peak after the bypass"
    );
    assert!(
        resumed.peak_r > 0.0,
        "the fresh note published no right peak after the bypass"
    );
    assert!(
        resumed.scope.iter().any(|sample| *sample != 0.0),
        "the fresh note published no scope after the bypass"
    );
}
