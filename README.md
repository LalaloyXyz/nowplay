<div align="center">

<img src="https://extensions.gnome.org/extension-data/icons/icon_10105.png" width="128" alt="Now Play">

# Now Play

### A beautiful media controller for GNOME Shell that opens from your own hover area.

<br>

![GNOME Shell](https://img.shields.io/badge/GNOME%20Shell-46%20|%2047%20|%2048%20|%2049%20|%2050%20|%2051-4A86CF)
![Platform](https://img.shields.io/badge/Platform-Linux-FCC624)
![License](https://img.shields.io/badge/License-GPL--3.0-green)

<br>

<a href="https://extensions.gnome.org/extension/10105/now-play/">
  <img src="https://img.shields.io/badge/Download-GNOME%20Extensions-4A86CF?style=for-the-badge">
</a>

<a href="https://buymeacoffee.com/banditpetsw">
  <img src="https://img.shields.io/badge/Buy%20Me%20A%20Coffee-Support-orange?style=for-the-badge">
</a>

<br><br>

<img src="https://cdn.extensions.gnome.org/extension-data/screenshots/screenshot_10105_Gaz7OKV.gif" alt="Now Play Preview">

</div>

---

## ✨ Overview

**Now Play** is a lightweight and elegant GNOME Shell extension that gives you quick access to media controls directly from the top panel.

Move the pointer into the invisible hover area to open a popup displaying album artwork, track information, playback progress, and media controls. The area starts at the top center of your primary display and works independently of the clock.

Designed to feel native to GNOME while staying clean, fast.

---

## 🎵 Features

### 🎮 Playback Controls

- Play / Pause
- Previous Track
- Next Track
- Click or drag the seek bar to change position in players that support seeking

### 📀 Media Information

- Album artwork display
- Song title
- Artist name
- Media player application icon
- Playback status indicator

### Frosted Background

- Translucent cards with rounded corners and soft borders
- A soft bottom glow that follows the album artwork's dominant color
- Built-in rounded backdrop blur, with no extra libraries or Blur my Shell required

### 🖱 Easy Access

- Hover over a configurable invisible screen area to open
- Set its position and size in the extension preferences, with an optional placement outline
- Automatically hides when inactive
- Stays open while hovered
- Close instantly with the Escape key

---

## 🎧 Supported Media Players

Now Play works with any **MPRIS-compatible** media player.

Examples include:

- Spotify
- VLC
- Rhythmbox
- Firefox
- Chromium
- MPV
- Celluloid
- Amberol

And many more.

---

## 🔧 Requirements

### Platform

- Linux

### GNOME Shell

- 46
- 47
- 48
- 49
- 50
- 51

### Media Player

Any MPRIS-compatible media player.

---

## 📦 Installation

### Install from GNOME Extensions

Visit:

https://extensions.gnome.org/extension/10105/now-play/

or use the Download button above.

### Manual Installation

Install the downloaded ZIP with GNOME's installer, which also compiles the settings schema:

```bash
gnome-extensions install --force nowplay@LalaloyXyz.shell-extension.zip
```

To build and install from source:

```bash
git clone https://github.com/LalaloyXyz/nowplay.git
cd nowplay

out=$(mktemp -d)
gnome-extensions pack --force \
  --extra-source=datafetch.js --extra-source=ui.js --extra-source=debug.js \
  -o "$out" .
gnome-extensions install --force "$out/nowplay@LalaloyXyz.shell-extension.zip"
```

Enable the extension:

```bash
gnome-extensions enable nowplay@LalaloyXyz
```

Restart GNOME Shell or log out and back in.

If you copied or unzipped the files directly and Settings reports a missing
`schemas/gschemas.compiled`, compile the installed schema, then close and reopen Settings:

```bash
glib-compile-schemas --strict ~/.local/share/gnome-shell/extensions/nowplay@LalaloyXyz/schemas/
```

---

## 🚀 Usage

1. Start playing music.
2. Move the pointer into the hover area (top center of the primary display by default).
3. The Now Play popup will appear.
4. Control playback directly from the popup.

Open **Now Play → Settings** in Extensions or Extension Manager to change the area. You can also run `gnome-extensions prefs nowplay@LalaloyXyz`. Position is a percentage of the primary display; width and height are in logical pixels. Enable **Show area outline** while adjusting it. The area lets clicks pass through, and the popup stays inside the display even when the area is near an edge.

The popup provides:

- Album artwork
- Track title
- Artist information
- Media player icon
- Playback progress
- Media controls

---

## 🤝 Contributing

Contributions, bug reports, and feature requests are welcome.

Feel free to open an issue or submit a pull request.

---

<div align="center">

Made with ❤️ for GNOME

</div>
