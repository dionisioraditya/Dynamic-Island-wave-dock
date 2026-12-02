# Dynamic-Island-wave-dock

A custom **GNOME Shell 42** extension that replaces the default top bar with a centered, morphing **Liquid Glass Dynamic Island** and transforms **Ubuntu Dock / Dash to Dock** with a **60fps Cairo Liquid Wave** hover effect.

## Features

### 1. Centered Dynamic Island (Top Bar)
- **Collapsed Pill:** Shows *Activities* shortcut, clock & date, active MPRIS media badge (Spotify / browser), Wi-Fi, volume, battery percentage, and a live red **Stop** pill when GNOME screen recording is active.
- **Expanded Control Card:** Click to morph into a control center with:
  - Full date and quick shortcuts (*Overview*, *Settings*, *Lock*, *Edit Theme*).
  - **Media Player (MPRIS):** Album art, title/artist, and Previous / Play-Pause / Next controls.
  - **Quick Toggles:** Wi-Fi, Bluetooth, and Audio mute.
  - **Live Sliders:** Volume and screen brightness.
  - **Non-blocking Dismiss:** Click anywhere outside (or switch windows / press `Esc`) to collapse without blocking clicks on other apps or Ubuntu Screenshot.
- **Configurable Morph Animation:** Toggle **Bounce** (`Spring` / `Bounce`) and adjust animation **Speed** (`150ms–550ms`).

### 2. Liquid Wave Bottom Dock
- Renders a translucent **Liquid Glass** surface with a luminous top rim using `St.DrawingArea` + `Cairo`.
- Smoothly raises a Gaussian liquid wave along the top edge (including rounded corners) following the hovered cursor `X` coordinate at 60 FPS.

### 3. Live Theme Editor (Synced Island & Dock)
- Click the **pencil icon** in the expanded Dynamic Island to customize both the Dynamic Island and Bottom Dock in real time:
  - **Gradient** slide switch (Single Color vs. Top/Bottom vertical gradient).
  - **7 Preset Swatches** + live **Opacity**, **Hue**, **Saturation**, and **Lightness** sliders.
  - Persisted automatically to `~/.config/liquid-island-shell/theme.json`.

## Requirements
- **GNOME Shell 42** (tested on Ubuntu 22.04 LTS, X11, with `ubuntu-dock`).

## Installation

```bash
git clone https://github.com/dionisioraditya/Dynamic-Island-wave-dock.git
cd Dynamic-Island-wave-dock
./install.sh
```

Then reload GNOME Shell:
- **X11:** Press `Alt + F2`, type `r`, and press `Enter`.
- **Wayland:** Log out and log back in.

## Uninstall / Restore Default

Disable via **Extension Manager** or terminal:

```bash
gnome-extensions disable liquid-island@wave-dock.github.io
rm -rf ~/.local/share/gnome-shell/extensions/liquid-island@wave-dock.github.io
```

Then reload GNOME Shell (`Alt + F2` → `r` → `Enter`) to return to the stock top bar and dock.
