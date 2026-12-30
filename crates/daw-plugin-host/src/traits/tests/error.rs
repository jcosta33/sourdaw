//! The seam's error mapping and text.

use crate::clap_wrapper::ClapError;
use crate::traits::PluginError;
use crate::vst3_wrapper::Vst3Error;

/// A backend's refusal keeps its format and its own text through the seam.
#[test]
fn a_backend_refusal_keeps_its_format_and_its_text() {
    let clap = PluginError::from(ClapError::GuiAlreadyOpen);
    let vst3 = PluginError::from(Vst3Error::StateForeign);

    assert!(matches!(clap, PluginError::Clap(ClapError::GuiAlreadyOpen)));
    assert_eq!(clap.to_string(), "GUI is already open");
    assert!(matches!(vst3, PluginError::Vst3(Vst3Error::StateForeign)));
    assert_eq!(vst3.to_string(), "VST3 state was not written by this host");
}
