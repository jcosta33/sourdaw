use super::super::resample::resample_to_16k;
use super::super::sensitive::{SensitiveResampler, SensitiveResamplerOutput};
use super::support::*;
use std::{cell::Cell, rc::Rc};

#[test]
fn resampler_guards_clean_up_on_success_error_and_unwind() {
    let success_reset = Rc::new(Cell::new(false));
    {
        let _resampler = SensitiveResampler(ResetProbe(Rc::clone(&success_reset)));
    }
    assert!(success_reset.get());

    let error_reset = Rc::new(Cell::new(false));
    let error = {
        let _resampler = SensitiveResampler(ResetProbe(Rc::clone(&error_reset)));
        Err::<(), _>("forced resampler error")
    };
    assert_eq!(error, Err("forced resampler error"));
    assert!(error_reset.get());

    let unwind_reset = Rc::new(Cell::new(false));
    let unwind = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _resampler = SensitiveResampler(ResetProbe(Rc::clone(&unwind_reset)));
        panic!("forced resampler unwind");
    }));
    assert!(unwind.is_err());
    assert!(unwind_reset.get());

    let success_output = Rc::new(Cell::new(false));
    {
        let _output = SensitiveResamplerOutput(EraseOutputProbe(Rc::clone(&success_output)));
    }
    assert!(success_output.get());

    let error_output = Rc::new(Cell::new(false));
    let error = {
        let _output = SensitiveResamplerOutput(EraseOutputProbe(Rc::clone(&error_output)));
        Err::<(), _>("forced output error")
    };
    assert_eq!(error, Err("forced output error"));
    assert!(error_output.get());

    let unwind_output = Rc::new(Cell::new(false));
    let unwind = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _output = SensitiveResamplerOutput(EraseOutputProbe(Rc::clone(&unwind_output)));
        panic!("forced output unwind");
    }));
    assert!(unwind.is_err());
    assert!(unwind_output.get());

    let result = resample_to_16k(&vec![0.25; 4_800], 48_000).unwrap();
    assert!(!result.is_empty());
}
