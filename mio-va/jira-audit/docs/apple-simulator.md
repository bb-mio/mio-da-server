# iOS Simulator for WebKit / Safari / iPhone tickets (parked)

A whole class of SRCH tickets are **native-app or Safari/WebKit-specific** and cannot be
reproduced with API calls or headless Chrome. Examples from the real audit:
- **SRCH-5359** — mobile app text inputs overlapped by the soft keyboard (login + DM). Needs the **real iOS soft keyboard** → iOS Simulator (Playwright WebKit can't fake keyboard-resize).
- **SRCH-6278** — Safari playback stuttering. Needs **real WebKit**; can be made objective by measuring `getVideoPlaybackQuality().droppedVideoFrames` + `waiting`/stall events rather than eyeballing "stutter."

## What needs an Apple ID and what doesn't
- **Running** the simulator (boot an iPhone, load a hub in iOS Safari, sideload the app build, run repros) needs **no Apple ID**. Simulator builds are not code-signed.
- The **only** Apple-gated step is **acquiring Xcode** (Apple puts the download behind a login). Options that keep a personal Apple ID out of it: use the **membership.io org Apple Developer account** (they ship iOS apps via the `mio-mobile-ios-builder` repo → App Store Connect), or install from an **Xcode `.xip`** obtained anywhere (`xip -x`, no sign-in).

## Setup (status: tooling installed, Xcode download parked)
Machine: macOS 15.5 arm64, ~733GB free. `xcodes` + `aria2` are installed via Homebrew.
```bash
# 1. Download + install Xcode (interactive Apple auth — run in a real terminal, 2FA prompts):
xcodes install --latest            # authenticate with the chosen Apple Developer account
# 2. Point the toolchain at it + accept license:
sudo xcode-select -s /Applications/Xcode.app
sudo xcodebuild -license accept
# 3. Get an iOS runtime + boot a device:
xcodebuild -downloadPlatform iOS
xcrun simctl list devices available | grep -i iphone
xcrun simctl boot "iPhone 15"; open -a Simulator
# 4a. WebKit/Safari repro (6278): open a hub URL in the sim's Safari
xcrun simctl openurl booted "https://hub-XXXX.membership.io/..."
# 4b. Native-app repro (5359): sideload the built app, then interact
xcrun simctl install booted /path/to/Mio.app     # build comes from mio-mobile-ios-builder
xcrun simctl launch booted <bundle-id>
```

## The plan when resumed
1. Get Xcode onto the machine (org Apple Developer login or a `.xip`).
2. Build a reusable `simctl` harness: boot iPhone → load hub URL or sideload app → drive the flow → capture screenshot + DOM/video metrics.
3. Run **6278** (measure dropped frames / stalls during HLS playback; confirm the 2000ms buffer-monitor + Kinesis-during-playback path) and **5359** (trigger the soft keyboard over login/DM inputs, observe overlap).
4. Fold the results back into the audit verdicts (both are currently KEEP only because they're unverified).
