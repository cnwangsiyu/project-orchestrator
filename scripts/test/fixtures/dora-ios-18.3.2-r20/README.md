# Dora iOS 18.3.2 permission captures

Source: Lynx T426 `results/round20-retry`, iPhone 16, carrier 1025774758. `before.png` and `accepted.png` both show Local Network (the first tap did not clear it); `accepted-2.png` shows the next Wireless Data prompt. `url-prompt-2.png` shows the later Microphone prompt during Bamboo's `open-url`. There is no Camera image in this set.

The pixels of the prompt text and buttons are from the device. The feed, debug overlay and map are masked, leaving the original 1178×2556 canvas and prompt positions. `alerts.json` preserves only the text and buttons from the paired provider observations for deterministic native-path replay. These files are not Vision OCR goldens. The separate `dora-ios-18-mic-derived.json` is still a derived iOS 18.5 OCR fixture.
