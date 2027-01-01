use super::*;
use crate::tone::Tone;
use clap_sys::events::{
    clap_event_header, clap_event_param_value, clap_output_events, CLAP_EVENT_PARAM_GESTURE_BEGIN,
    CLAP_EVENT_PARAM_GESTURE_END, CLAP_EVENT_PARAM_VALUE,
};

fn event(response_type: u8, detail: u8, x: i16, y: i16) -> PointerEvent {
    PointerEvent {
        response_type,
        detail,
        sequence: 0,
        time: 0,
        root: 1,
        event: 99,
        child: 0,
        root_x: x,
        root_y: y,
        event_x: x,
        event_y: y,
        state: 1 << 8,
        same_screen: 1,
        pad: 0,
    }
}

unsafe extern "C" fn collect(
    output: *const clap_output_events,
    header: *const clap_event_header,
) -> bool {
    // SAFETY: the test owns the descriptor passed to the real output drain.
    let context = unsafe { (*output).ctx };
    // SAFETY: this callback exclusively borrows its test-owned event vector.
    let events = unsafe { &mut *context.cast::<Vec<(u16, Option<f64>)>>() };
    // SAFETY: the drain supplies a complete live CLAP event during try_push.
    let type_ = unsafe { (*header).type_ };
    let value = if type_ == CLAP_EVENT_PARAM_VALUE {
        // SAFETY: the parameter type identifies the complete parameter payload.
        Some(unsafe { (*header.cast::<clap_event_param_value>()).value })
    } else {
        None
    };
    events.push((type_, value));
    true
}

#[test]
fn only_real_primary_press_in_control_starts_and_release_outside_ends_once() {
    let gesture = Gesture::new(ptr::null());
    let mut events: Vec<(u16, Option<f64>)> = Vec::new();
    let output = clap_output_events {
        ctx: (&mut events as *mut Vec<(u16, Option<f64>)>).cast(),
        try_push: Some(collect),
    };
    let tone = Tone::new();
    pointer(&gesture, 99, &event(4, 2, 192, 80));
    pointer(&gesture, 99, &event(4, 1, 192, 20));
    pointer(&gesture, 100, &event(4, 1, 192, 80));
    pointer(&gesture, 99, &event(4 | 0x80, 1, 192, 80));
    let mut other_screen = event(4, 1, 192, 80);
    other_screen.same_screen = 0;
    pointer(&gesture, 99, &other_screen);
    pointer(&gesture, 99, &event(6, 0, 100, 80));
    // SAFETY: the output descriptor and tone remain live for this synchronous call.
    unsafe { gesture.drain(&tone, &output) };
    assert!(events.is_empty());
    pointer(&gesture, 99, &event(4, 1, 192, 80));
    pointer(&gesture, 99, &event(4, 1, 96, 80));
    let mut no_button = event(6, 0, 250, 80);
    no_button.state = 0;
    pointer(&gesture, 99, &no_button);
    pointer(&gesture, 99, &event(6, 0, 400, -40));
    pointer(&gesture, 99, &event(5, 2, 100, 80));
    pointer(&gesture, 99, &event(5, 1, -40, 150));
    pointer(&gesture, 99, &event(5, 1, 300, 80));
    // SAFETY: the output descriptor remains live; the drain exercises the real ABI encoder.
    unsafe { gesture.drain(&tone, &output) };
    assert_eq!(
        events,
        [
            (CLAP_EVENT_PARAM_GESTURE_BEGIN, None),
            (CLAP_EVENT_PARAM_VALUE, Some(0.5)),
            (CLAP_EVENT_PARAM_VALUE, Some(1.0)),
            (CLAP_EVENT_PARAM_VALUE, Some(0.0)),
            (CLAP_EVENT_PARAM_VALUE, Some(0.0)),
            (CLAP_EVENT_PARAM_GESTURE_END, None),
        ]
    );
    assert_eq!(tone.level(), 0.0);
}
