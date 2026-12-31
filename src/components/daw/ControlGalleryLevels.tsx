import { useState, type ReactElement } from 'react';

import { BipolarSlider } from '#/components/ui/bipolar-slider';
import { Slider } from '#/components/ui/slider';

import { GallerySection } from './ControlGallerySection';
import { DawCompactCheckbox } from './DawCompactCheckbox';
import { DawInfoTip } from './DawInfoTip';
import { LED } from './LED';

export function InfoTipGallery(): ReactElement {
    return (
        <GallerySection title="Info tip">
            {['WAV', 'Ogg'].map((format) => (
                <div key={format} className="flex items-center gap-1.5 text-[11px] text-text-secondary">
                    <label className="flex items-center gap-1.5">
                        <DawCompactCheckbox type="radio" name="gallery-format" defaultChecked={format === 'WAV'} />
                        {format}
                    </label>
                    <DawInfoTip about={format}>
                        {format === 'WAV' ? 'Lossless, larger files.' : 'Lossy, smaller files.'}
                    </DawInfoTip>
                </div>
            ))}
        </GallerySection>
    );
}

export function SliderGallery(): ReactElement {
    const [level, setLevel] = useState([40]);
    const [pan, setPan] = useState(0);
    const [send, setSend] = useState([70]);
    const [offSend, setOffSend] = useState([55]);
    const [fader, setFader] = useState([65]);
    return (
        <GallerySection title="Slider">
            <Slider className="w-48" value={level} onValueChange={setLevel} aria-label="Gallery level slider" />
            <Slider className="w-48" value={[60]} disabled aria-label="Gallery disabled slider" />
            <Slider orientation="vertical" value={[70]} aria-label="Gallery vertical slider" />
            <div className="w-48">
                <BipolarSlider value={pan} onValueChange={setPan} min={-1} max={1} label="Pan" />
            </div>
            <Slider look="bar" className="w-48" value={send} onValueChange={setSend} aria-label="Gallery level bar" />
            <Slider
                look="bar"
                off
                className="w-48"
                value={offSend}
                onValueChange={setOffSend}
                aria-label="Gallery off bar"
            />
            <Slider look="bar" className="w-48" value={[60]} disabled aria-label="Gallery disabled bar" />
            <Slider look="fader" className="w-48" value={fader} onValueChange={setFader} aria-label="Gallery fader" />
            <Slider look="fader" className="w-48" value={[40]} disabled aria-label="Gallery disabled fader" />
        </GallerySection>
    );
}

export function LedGallery(): ReactElement {
    return (
        <GallerySection title="LED">
            <div className="flex items-center gap-2">
                <LED on={false} variant="cyan" />
                <span>Idle</span>
            </div>
            <div className="flex items-center gap-2">
                <LED on variant="mint" />
                <span>Signal</span>
            </div>
            <div className="flex items-center gap-2">
                <LED on variant="red" />
                <span>Clipping</span>
            </div>
            <LED on variant="amber" size="sm" />
            <LED on variant="cyan" size="lg" />
            <LED on={false} variant="mint" />
            <LED on={false} variant="amber" />
            <LED on={false} variant="red" />
            <div className="flex items-center gap-2">
                <LED on variant="mint" size="xs" />
                <span>Row lamp on</span>
            </div>
            <div className="flex items-center gap-2">
                <LED on={false} variant="mint" size="xs" />
                <span>Row lamp off</span>
            </div>
        </GallerySection>
    );
}
