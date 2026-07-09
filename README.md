# 🎬 Playwright MCP Server — HTML to Video / Screenshot

A **Model Context Protocol (MCP) server** that turns HTML content or URLs into
**MP4 videos**, **screenshots**, and **slideshow videos** using Playwright's
Chromium. Runs natively on Ubuntu/Linux — no Docker needed. Uses **VAAPI
hardware encoding** when available (falls back to `libx264` software encoding).

## Requirements

- **OS**: Ubuntu 20.04+ (or Debian-based Linux)
- **Node.js**: v20 or higher
- **ffmpeg**: required for MP4 output and slideshows (`sudo apt install ffmpeg`)
- **Disk**: ~150 MB for the Chromium headless shell
- **RAM**: 512 MB minimum (1 GB recommended for higher resolutions)

## Install

```bash
cd ~/playwright-mcp-server
bash install-native.sh
```

The installer will:
1. Check prerequisites (Node.js ≥ 20 — installs it if missing)
2. Install npm dependencies (MCP SDK, Playwright, Zod)
3. Install Chromium + system libraries via Playwright
4. Build TypeScript → `dist/index.js`
5. Auto-configure Claude Code and/or Claude Desktop
6. Run a smoke test

### Uninstall

```bash
bash ~/playwright-mcp-server/uninstall-native.sh
```

## Manual Setup

```bash
cd ~/playwright-mcp-server
npm install
npx playwright install chromium
npm run build
```

> **Note:** the Chromium build is pinned to the installed Playwright version.
> If you upgrade or reinstall Playwright, re-run `npx playwright install chromium`
> or the first recording will fail with *"Executable doesn't exist"*.

Then add to your Claude config (`~/.claude.json` or
`~/.config/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "playwright-video": {
      "command": "node",
      "args": ["/home/YOUR_LINUX_USER/playwright-mcp-server/dist/index.js"],
      "env": {
        "OUTPUT_DIR": "/home/YOUR_LINUX_USER/Videos/playwright-mcp"
      }
    }
  }
}
```

## Architecture

```
┌─────────────────┐     stdio      ┌──────────────────────────────────┐
│   Claude Code   │ ◄────────────► │  Node.js process                 │
│   or Claude     │                │  ┌──────────────────────────────┐ │
│   Desktop       │                │  │  MCP Server (dist/index.js)  │ │
│                 │                │  │  ├─ html_to_video            │ │
│                 │                │  │  ├─ html_to_screenshot       │ │
│                 │                │  │  ├─ slideshow_to_video       │ │
│                 │                │  │  ├─ list_recordings          │ │
│                 │                │  │  ├─ browser_status           │ │
│                 │                │  │  └─ warm_browser             │ │
│                 │                │  ├──────────────────────────────┤ │
│                 │                │  │  Persistent Chromium (warm,  │ │
│                 │                │  │  auto-closes when idle)      │ │
│                 │                │  └──────────────────────────────┘ │
└─────────────────┘                └──────────────┬───────────────────┘
                                                  │  ffmpeg (VAAPI / libx264)
                                                  ▼
                                        ~/Videos/playwright-mcp/
```

The Chromium instance stays **warm** between calls for fast repeated
conversions, and **auto-closes after `IDLE_TIMEOUT_MS` of inactivity** to free
RAM (it relaunches transparently on the next call).

## Tools

### `html_to_video`

Convert HTML content or a URL into a video. Default output is **MP4** (H.264,
VAAPI-accelerated when available) at the host's screen resolution.

| Parameter          | Type    | Default    | Description                                        |
| ------------------ | ------- | ---------- | -------------------------------------------------- |
| `html`             | string  | —          | HTML string to render (mutually exclusive w/ `url`)|
| `url`              | string  | —          | URL to navigate to (mutually exclusive w/ `html`)  |
| `filename`         | string  | auto       | Output filename (no extension)                     |
| `format`           | enum    | `mp4`      | `mp4` / `mkv` (H.264, need ffmpeg) or `webm` (native VP8) |
| `width`            | number  | screen w   | Viewport width (320–3840)                          |
| `height`           | number  | screen h   | Viewport height (240–2160)                         |
| `duration_ms`      | number  | 5000       | Recording duration (1000–`MAX_DURATION_MS`)        |
| `auto_scroll`      | boolean | false      | Smooth auto-scroll during recording                |
| `wait_for_selector`| string  | —          | CSS selector to wait for before recording          |
| `dark_mode`        | boolean | false      | Emulate dark color scheme                          |
| `ffmpeg_tune`      | enum    | `animation`| x264 tune: `animation` / `stillimage` / `film`     |

### `html_to_screenshot`

Capture a PNG or JPEG from HTML or a URL. Much faster than video for static
content.

| Parameter          | Type    | Default | Description                                          |
| ------------------ | ------- | ------- | ---------------------------------------------------- |
| `html` / `url`     | string  | —       | Content source (mutually exclusive)                  |
| `filename`         | string  | auto    | Output filename (no extension)                       |
| `format`           | enum    | `png`   | `png` (lossless) or `jpeg` (smaller)                 |
| `width` / `height` | number  | screen  | Viewport size                                        |
| `wait_for_selector`| string  | —       | CSS selector to wait for before capture              |
| `selector`         | string  | —       | Capture only this element (overrides `full_page`)    |
| `full_page`        | boolean | false   | Capture the entire scrollable page height            |
| `transparent`      | boolean | false   | Preserve transparency instead of white bg (PNG only) |
| `dark_mode`        | boolean | false   | Emulate dark color scheme                            |

### `slideshow_to_video`

Build one MP4 from a list of slide URLs, each shown for its own duration. Each
slide is screenshotted, then the per-slide clips are **encoded in parallel
across CPU cores** and concatenated. Requires ffmpeg.

| Parameter          | Type   | Default      | Description                                    |
| ------------------ | ------ | ------------ | ---------------------------------------------- |
| `slides`           | array  | —            | `[{ url, duration_s }, …]` (ordered)           |
| `width` / `height` | number | screen       | Viewport size                                  |
| `format`           | enum   | `mp4`        | `mp4` / `mkv` (H.264) or `webm` (VP9)          |
| `filename`         | string | auto         | Output filename (no extension)                 |
| `dark_mode`        | boolean| false        | Emulate dark color scheme                      |
| `wait_for_selector`| string | —            | CSS selector to wait for on each slide         |
| `ffmpeg_tune`      | enum   | `stillimage` | x264 tune: `stillimage` / `animation` / `film` |

### `list_recordings`

List all output files (`.mp4`, `.webm`, `.png`, `.jpg`) with sizes and dates.

### `browser_status`

Report whether the persistent Chromium is running, plus resolution, format,
ffmpeg/VAAPI availability, idle-shutdown timeout, and output directory.

### `warm_browser`

Pre-launch Chromium so the first recording is instant.

## Usage Examples

### Record HTML

```
"Record a video of this HTML:
<html><body style='display:flex;align-items:center;justify-content:center;
height:100vh;background:#1a1a2e;color:white;font-family:sans-serif'>
<h1 style='font-size:4rem'>Welcome to DAM/DAW</h1></body></html>"
```

### Full-page screenshot

```
"Take a full_page PNG screenshot of https://example.com in dark_mode"
```

### Slideshow from slides

```
"Make a slideshow video from these slide URLs, 4s each: <url1>, <url2>, <url3>"
```

## Environment Variables

| Variable             | Default                      | Description                                   |
| -------------------- | ---------------------------- | --------------------------------------------- |
| `OUTPUT_DIR`         | `~/Videos/playwright-mcp`    | Video/screenshot output directory             |
| `DEFAULT_FORMAT`     | `mp4`                        | Default video format (`mp4` or `webm`)        |
| `DEFAULT_WIDTH`      | screen width                 | Default viewport width                        |
| `DEFAULT_HEIGHT`     | screen height                | Default viewport height                       |
| `DEFAULT_DURATION_MS`| `5000`                       | Default recording duration                    |
| `MAX_DURATION_MS`    | `600000`                     | Maximum allowed duration (10 min)             |
| `IDLE_TIMEOUT_MS`    | `300000`                     | Close warm browser after N ms idle (0 = off)  |
| `VAAPI_DEVICE`       | `/dev/dri/renderD128`        | DRM render node for VAAPI hardware encoding   |
| `SCREEN_WIDTH` / `SCREEN_HEIGHT` | auto-detected    | Override screen-resolution detection          |

## Encoding

- **MP4 / MKV (VAAPI)** — when `VAAPI_DEVICE` exists and ffmpeg has `h264_vaapi`:
  hardware-encoded on the GPU (`High` profile, `bf=3`, CQP `qp=21`). Minimal CPU.
- **MP4 / MKV (software fallback)** — `libx264`, `preset slow`, `CRF 21`,
  auto-threaded across all cores, tuned per `ffmpeg_tune`.
- **WebM** — native Playwright VP8 (video) / VP9 (slideshow), no ffmpeg needed
  for `html_to_video`.

`mp4` and `mkv` carry the same H.264 stream — same encode, different container.
MKV is handy for archival/editing (VLC, editors); prefer **MP4** for anything
embedded in a browser `<video>` tag, since MKV isn't natively web-playable.

## Useful Commands

```bash
# View output
ls -la ~/Videos/playwright-mcp/

# Rebuild after code changes
cd ~/playwright-mcp-server && npm run build

# Reinstall the matching browser after a Playwright upgrade
npx playwright install chromium
```

## License

MIT — Built for teaching at DAM/DAW vocational training programs.
