#!/usr/bin/env node

/**
 * Playwright MCP Server — HTML → Video (MP4/WebM)
 *
 * Converts HTML content or URLs into video recordings using Playwright's
 * Chromium screen recording. Designed for teaching workflows:
 *  - Record lecture slides as video
 *  - Capture animated HTML content
 *  - Auto-scroll long documents
 *
 * Output format: MP4 (default, via ffmpeg) or WebM (native Playwright).
 * Default resolution matches the host screen.
 * The browser stays warm between calls for fast repeated conversions.
 *
 * Transport: stdio (for Claude Code / claude_desktop_config.json)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { chromium, Browser, BrowserContext, Page } from "playwright";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync, execFileSync, execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

// ─── Configuration ──────────────────────────────────────────────────────────

const OUTPUT_DIR =
  process.env.OUTPUT_DIR ||
  (process.env.HOME ? `${process.env.HOME}/Videos/playwright-mcp` : "/output");
const DEFAULT_DURATION_MS = parseInt(
  process.env.DEFAULT_DURATION_MS || "5000",
  10
);
const MAX_DURATION_MS = parseInt(process.env.MAX_DURATION_MS || "600000", 10);
const DEFAULT_FORMAT = (process.env.DEFAULT_FORMAT || "mp4") as "mp4" | "webm";

// ─── Screen resolution detection ───────────────────────────────────────────

function detectScreenResolution(): { width: number; height: number } {
  const fallback = { width: 1920, height: 1080 };

  try {
    // Try xdpyinfo first (works on X11)
    const xdpy = execSync("xdpyinfo 2>/dev/null | grep dimensions", {
      encoding: "utf-8",
      timeout: 3000,
    });
    const match = xdpy.match(/(\d+)x(\d+)/);
    if (match) {
      return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
    }
  } catch {
    // xdpyinfo not available
  }

  try {
    // Try xrandr (also X11, more common)
    const xrandr = execSync("xrandr 2>/dev/null | grep '\\*'", {
      encoding: "utf-8",
      timeout: 3000,
    });
    const match = xrandr.match(/(\d+)x(\d+)/);
    if (match) {
      return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
    }
  } catch {
    // xrandr not available
  }

  try {
    // Try Wayland via wlr-randr or swaymsg
    const wlr = execSync(
      "wlr-randr 2>/dev/null | head -5 || swaymsg -t get_outputs 2>/dev/null",
      { encoding: "utf-8", timeout: 3000 }
    );
    const match = wlr.match(/(\d{3,5})x(\d{3,5})/);
    if (match) {
      return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
    }
  } catch {
    // Wayland tools not available
  }

  // Check env var override
  if (process.env.SCREEN_WIDTH && process.env.SCREEN_HEIGHT) {
    return {
      width: parseInt(process.env.SCREEN_WIDTH, 10),
      height: parseInt(process.env.SCREEN_HEIGHT, 10),
    };
  }

  return fallback;
}

const SCREEN = detectScreenResolution();
const DEFAULT_WIDTH = parseInt(
  process.env.DEFAULT_WIDTH || String(SCREEN.width),
  10
);
const DEFAULT_HEIGHT = parseInt(
  process.env.DEFAULT_HEIGHT || String(SCREEN.height),
  10
);

// ─── ffmpeg & VAAPI detection ──────────────────────────────────────────────

let ffmpegAvailable = false;
let vaapiAvailable = false;
const VAAPI_DEVICE = process.env.VAAPI_DEVICE || "/dev/dri/renderD128";

try {
  execSync("ffmpeg -version", { stdio: "ignore", timeout: 3000 });
  ffmpegAvailable = true;
} catch {
  // ffmpeg not installed
}

if (ffmpegAvailable) {
  try {
    // Check if VAAPI device exists and ffmpeg has h264_vaapi encoder
    if (fs.existsSync(VAAPI_DEVICE)) {
      const encoders = execSync("ffmpeg -encoders 2>/dev/null", {
        encoding: "utf-8",
        timeout: 3000,
      });
      if (encoders.includes("h264_vaapi")) {
        vaapiAvailable = true;
      }
    }
  } catch {
    // VAAPI not available, will fall back to software
  }
}

// ─── Persistent Browser ────────────────────────────────────────────────────

let browser: Browser | null = null;
let launchPromise: Promise<Browser> | null = null;

// Idle auto-shutdown: close the warm browser after inactivity to reclaim RAM.
// It transparently relaunches on the next call. Set IDLE_TIMEOUT_MS=0 to disable.
const IDLE_TIMEOUT_MS = parseInt(process.env.IDLE_TIMEOUT_MS || "300000", 10);
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleShutdown(): void {
  clearIdleTimer();
  if (IDLE_TIMEOUT_MS <= 0) return;
  idleTimer = setTimeout(async () => {
    idleTimer = null;
    if (browser?.isConnected()) {
      log(`Idle for ${IDLE_TIMEOUT_MS}ms — closing Chromium to free memory.`);
      try {
        await browser.close();
      } catch {
        // best-effort
      }
    }
    browser = null;
    launchPromise = null;
  }, IDLE_TIMEOUT_MS);
  // Don't let the idle timer keep the Node event loop alive.
  idleTimer.unref?.();
}

async function getBrowser(): Promise<Browser> {
  clearIdleTimer(); // work is starting — cancel any pending idle shutdown
  if (browser?.isConnected()) {
    return browser;
  }
  browser = null; // drop any stale/disconnected handle
  // Memoize the launch so concurrent callers share ONE Chromium (no race/leak).
  if (!launchPromise) {
    log("Launching persistent Chromium...");
    launchPromise = chromium
      .launch({
        timeout: 30000,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
        ],
      })
      .then((b) => {
        browser = b;
        log("Chromium ready.");
        return b;
      })
      .finally(() => {
        launchPromise = null;
      });
  }
  return launchPromise;
}

/**
 * Run `count` tasks with at most `limit` in flight at once.
 * Used to fan ffmpeg encodes out across CPU cores. Latches the first error,
 * stops scheduling new work, and rethrows once in-flight tasks settle.
 */
async function runPool(
  count: number,
  limit: number,
  worker: (index: number) => Promise<void>
): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const runners = Array.from(
    { length: Math.max(1, Math.min(limit, count)) },
    async () => {
      while (failed === null) {
        const i = next++;
        if (i >= count) return;
        try {
          await worker(i);
        } catch (e) {
          failed = e;
          return;
        }
      }
    }
  );
  await Promise.all(runners);
  if (failed !== null) throw failed;
}

/** Log to stderr so it doesn't interfere with stdio MCP transport */
function log(msg: string): void {
  process.stderr.write(`[playwright-mcp] ${msg}\n`);
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** Sanitize filename to prevent path traversal and invalid characters */
function sanitizeFilename(name: string): string {
  return name
    .replace(/[^a-zA-Z0-9_\-. ]/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 200);
}

type FfmpegTune = "animation" | "stillimage" | "film";
// Containers we can transcode the Playwright WebM into (all carry H.264).
type VideoContainer = "mp4" | "mkv";

// `-movflags faststart` is a MOV/MP4-only muxer option — Matroska rejects it,
// so it's only emitted for mp4 output.
function faststartArgs(container: VideoContainer): string[] {
  return container === "mp4" ? ["-movflags", "faststart"] : [];
}

/** Transcode the Playwright WebM into an H.264 file — VAAPI hardware or libx264 software */
function convertVideo(
  webmPath: string,
  outPath: string,
  container: VideoContainer,
  tune: FfmpegTune = "animation"
): void {
  const label = container.toUpperCase();
  if (vaapiAvailable) {
    try {
      log(`Converting to ${label} (VAAPI hardware): ${outPath}`);
      execFileSync("ffmpeg", [
        "-vaapi_device", VAAPI_DEVICE,
        "-i", webmPath,
        "-vf", "format=nv12,hwupload",
        "-c:v", "h264_vaapi",
        "-profile:v", "high",
        "-bf", "3",
        "-qp", "21",
        "-rc_mode", "CQP",
        "-an",                  // no audio (Playwright has none)
        ...faststartArgs(container),
        "-y",
        outPath,
      ], {
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 120000,
      });
      return;
    } catch (hwErr: unknown) {
      const msg = hwErr instanceof Error ? hwErr.message : String(hwErr);
      log(`⚠ VAAPI encoding failed, falling back to software: ${msg}`);
    }
  }

  // Software fallback — libx264, optimized for text/slides
  log(`Converting to ${label} (software): ${outPath}`);
  execFileSync("ffmpeg", [
    "-i", webmPath,
    "-c:v", "libx264",
    "-profile:v", "high",
    "-preset", "slow",        // better compression for text
    "-tune", tune,            // animation, stillimage, or film
    "-crf", "21",
    "-bf", "3",
    "-an",                    // no audio
    ...faststartArgs(container),
    "-pix_fmt", "yuv420p",    // maximum compatibility
    "-y",
    outPath,
  ], {
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 120000,
  });
}

// ─── Scroll animation helper ───────────────────────────────────────────────

async function autoScroll(page: Page, durationMs: number): Promise<void> {
  await page.evaluate(async (duration: number) => {
    const totalHeight = document.body.scrollHeight;
    const viewportHeight = window.innerHeight;
    const scrollable = totalHeight - viewportHeight;

    if (scrollable <= 0) {
      await new Promise((r) => setTimeout(r, duration));
      return;
    }

    const fps = 60;
    const totalFrames = (duration / 1000) * fps;
    const scrollPerFrame = scrollable / totalFrames;

    for (let i = 0; i < totalFrames; i++) {
      window.scrollBy(0, scrollPerFrame);
      await new Promise((r) => setTimeout(r, 1000 / fps));
    }
  }, durationMs);
}

// ─── Wait for page to be visually ready ────────────────────────────────────

async function waitForReady(page: Page): Promise<void> {
  await page
    .waitForLoadState("networkidle", { timeout: 5000 })
    .catch(() => {});
  // Wait for web fonts to finish loading (Google Fonts, etc.)
  await page.evaluate(() => document.fonts.ready).catch(() => {});
  // Extra margin for SVG gradients, CSS transitions, and final paint
  await page.waitForTimeout(500);
}

// ─── MCP Server Setup ──────────────────────────────────────────────────────

const server = new McpServer({
  name: "playwright-video",
  version: "1.4.0",
});

// ─── Tool: html_to_video ───────────────────────────────────────────────────

server.tool(
  "html_to_video",
  "Convert HTML content or a URL into a video recording. " +
    "Default output is MP4 (requires ffmpeg) at the host's screen resolution. " +
    "Supports auto-scrolling for long content, custom viewport size, " +
    "and configurable duration. The Chromium browser stays warm for fast repeated calls.",
  {
    html: z
      .string()
      .optional()
      .describe(
        "HTML string to render and record. Mutually exclusive with 'url'."
      ),
    url: z
      .string()
      .url()
      .optional()
      .describe(
        "URL to navigate to and record. Mutually exclusive with 'html'."
      ),
    filename: z
      .string()
      .optional()
      .describe(
        "Output filename (without extension). Defaults to timestamped name."
      ),
    format: z
      .enum(["mp4", "mkv", "webm"])
      .optional()
      .describe(
        `Output format. "mp4" (default) and "mkv" require ffmpeg (both H.264); ` +
          `"webm" is native (VP8). Note: MKV is not playable in browser <video> tags.`
      ),
    width: z
      .number()
      .int()
      .min(320)
      .max(3840)
      .optional()
      .describe(
        `Viewport width in pixels. Default: ${DEFAULT_WIDTH} (screen width)`
      ),
    height: z
      .number()
      .int()
      .min(240)
      .max(2160)
      .optional()
      .describe(
        `Viewport height in pixels. Default: ${DEFAULT_HEIGHT} (screen height)`
      ),
    duration_ms: z
      .number()
      .int()
      .min(1000)
      .max(MAX_DURATION_MS)
      .optional()
      .describe(
        `Recording duration in milliseconds. Default: ${DEFAULT_DURATION_MS}. Max: ${MAX_DURATION_MS}`
      ),
    auto_scroll: z
      .boolean()
      .optional()
      .describe("Auto-scroll the page during recording. Default: false."),
    wait_for_selector: z
      .string()
      .optional()
      .describe("CSS selector to wait for before starting recording."),
    dark_mode: z
      .boolean()
      .optional()
      .describe("Emulate dark color scheme. Default: false."),
    ffmpeg_tune: z
      .enum(["animation", "stillimage", "film"])
      .optional()
      .describe(
        'ffmpeg x264 tune preset. "animation" (default) for animated content, ' +
        '"stillimage" for static slides, "film" for photographic content.'
      ),
  },
  async (params) => {
    const {
      html,
      url,
      filename,
      format = DEFAULT_FORMAT,
      width = DEFAULT_WIDTH,
      height = DEFAULT_HEIGHT,
      duration_ms = DEFAULT_DURATION_MS,
      auto_scroll = false,
      wait_for_selector,
      dark_mode = false,
      ffmpeg_tune = "animation",
    } = params;

    // ── Validate input ────────────────────────────────────────────
    if (!html && !url) {
      return {
        content: [
          {
            type: "text" as const,
            text: "Error: You must provide either 'html' or 'url'.",
          },
        ],
        isError: true,
      };
    }
    if (html && url) {
      return {
        content: [
          {
            type: "text" as const,
            text: "Error: Provide either 'html' or 'url', not both.",
          },
        ],
        isError: true,
      };
    }
    if ((format === "mp4" || format === "mkv") && !ffmpegAvailable) {
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Error: ${format.toUpperCase()} format requires ffmpeg. Install it with:\n` +
              '  sudo apt install ffmpeg\n' +
              'Or use format: "webm" instead.',
          },
        ],
        isError: true,
      };
    }

    ensureDir(OUTPUT_DIR);

    const outName = filename
      ? sanitizeFilename(filename)
      : `recording-${timestamp()}`;
    const tempDir = path.join(OUTPUT_DIR, `.tmp-${timestamp()}`);
    ensureDir(tempDir);

    let context: BrowserContext | null = null;
    try {
      const b = await getBrowser();

      context = await b.newContext({
        viewport: { width, height },
        recordVideo: {
          dir: tempDir,
          size: { width, height },
        },
        colorScheme: dark_mode ? "dark" : "light",
      });

      const page = await context.newPage();

      // ── Load content ──────────────────────────────────────────
      if (url) {
        log(`Navigating to ${url}`);
        await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
      } else if (html) {
        log("Setting HTML content...");
        await page.setContent(html, { waitUntil: "domcontentloaded" });
      }

      await waitForReady(page);

      if (wait_for_selector) {
        log(`Waiting for selector: ${wait_for_selector}`);
        await page.waitForSelector(wait_for_selector, { timeout: 10000 });
      }

      // ── Record ────────────────────────────────────────────────
      log(`Recording ${duration_ms}ms at ${width}x${height}...`);

      if (auto_scroll) {
        await autoScroll(page, duration_ms);
      } else {
        await page.waitForTimeout(duration_ms);
      }

      // ── Finalize video ────────────────────────────────────────
      const video = page.video();
      await page.close();

      if (!video) {
        throw new Error("No video was recorded.");
      }

      const webmPath = path.join(OUTPUT_DIR, `${outName}.webm`);
      await video.saveAs(webmPath);

      // ── Transcode to H.264 (mp4/mkv) if requested ─────────────
      let finalPath = webmPath;
      let finalFormat = "WebM (VP8)";

      if (format === "mp4" || format === "mkv") {
        const outPath = path.join(OUTPUT_DIR, `${outName}.${format}`);
        try {
          convertVideo(webmPath, outPath, format, ffmpeg_tune);
          // Remove the intermediate WebM
          fs.unlinkSync(webmPath);
          finalPath = outPath;
          finalFormat = `${format.toUpperCase()} (H.264)`;
        } catch (convErr: unknown) {
          const convMsg =
            convErr instanceof Error ? convErr.message : String(convErr);
          log(`⚠ ffmpeg conversion failed: ${convMsg}`);
          log("Keeping WebM file instead.");
          finalFormat = "WebM (VP8) — ffmpeg conversion failed";
        }
      }

      const stats = fs.statSync(finalPath);
      const sizeMB = (stats.size / (1024 * 1024)).toFixed(2);

      log(`✓ Video saved: ${finalPath} (${sizeMB} MB)`);

      return {
        content: [
          {
            type: "text" as const,
            text: [
              `✅ Video recorded successfully!`,
              ``,
              `📁 File: ${finalPath}`,
              `📐 Resolution: ${width}x${height}`,
              `⏱️  Duration: ${(duration_ms / 1000).toFixed(1)}s`,
              `💾 Size: ${sizeMB} MB`,
              `🎬 Format: ${finalFormat}`,
              auto_scroll ? `📜 Auto-scroll: enabled` : "",
              dark_mode ? `🌙 Dark mode: enabled` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`✗ Error: ${msg}`);

      return {
        content: [
          {
            type: "text" as const,
            text: `Error recording video: ${msg}`,
          },
        ],
        isError: true,
      };
    } finally {
      // Always release the browser context — prevents leaks on error paths.
      if (context) {
        await context.close().catch(() => {});
      }
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      scheduleIdleShutdown();
    }
  }
);

// ─── Tool: html_to_screenshot ───────────────────────────────────────────────

server.tool(
  "html_to_screenshot",
  "Capture a PNG or JPEG screenshot from HTML content or a URL. " +
    "Much faster than video recording for static content. " +
    "Supports optional element-level capture via CSS selector.",
  {
    html: z
      .string()
      .optional()
      .describe(
        "HTML string to render and capture. Mutually exclusive with 'url'."
      ),
    url: z
      .string()
      .url()
      .optional()
      .describe(
        "URL to navigate to and capture. Mutually exclusive with 'html'."
      ),
    filename: z
      .string()
      .optional()
      .describe(
        "Output filename (without extension). Defaults to timestamped name."
      ),
    format: z
      .enum(["png", "jpeg"])
      .optional()
      .describe('Image format. "png" (default, lossless) or "jpeg" (smaller).'),
    width: z
      .number()
      .int()
      .min(320)
      .max(3840)
      .optional()
      .describe(
        `Viewport width in pixels. Default: ${DEFAULT_WIDTH} (screen width)`
      ),
    height: z
      .number()
      .int()
      .min(240)
      .max(2160)
      .optional()
      .describe(
        `Viewport height in pixels. Default: ${DEFAULT_HEIGHT} (screen height)`
      ),
    wait_for_selector: z
      .string()
      .optional()
      .describe("CSS selector to wait for before capturing."),
    selector: z
      .string()
      .optional()
      .describe(
        "CSS selector of a specific element to capture. If omitted, captures the viewport (or the full page when full_page is true)."
      ),
    full_page: z
      .boolean()
      .optional()
      .describe(
        "Capture the entire scrollable page height, not just the viewport. Ignored when 'selector' is set. Default: false."
      ),
    transparent: z
      .boolean()
      .optional()
      .describe(
        "Preserve page transparency instead of compositing on a white background (PNG only). Default: false."
      ),
    dark_mode: z
      .boolean()
      .optional()
      .describe("Emulate dark color scheme. Default: false."),
  },
  async (params) => {
    const {
      html,
      url,
      filename,
      format = "png",
      width = DEFAULT_WIDTH,
      height = DEFAULT_HEIGHT,
      wait_for_selector,
      selector,
      full_page = false,
      transparent = false,
      dark_mode = false,
    } = params;

    // ── Validate input ────────────────────────────────────────────
    if (!html && !url) {
      return {
        content: [
          {
            type: "text" as const,
            text: "Error: You must provide either 'html' or 'url'.",
          },
        ],
        isError: true,
      };
    }
    if (html && url) {
      return {
        content: [
          {
            type: "text" as const,
            text: "Error: Provide either 'html' or 'url', not both.",
          },
        ],
        isError: true,
      };
    }

    ensureDir(OUTPUT_DIR);

    const outName = filename
      ? sanitizeFilename(filename)
      : `screenshot-${timestamp()}`;
    const ext = format === "jpeg" ? "jpg" : "png";
    const outPath = path.join(OUTPUT_DIR, `${outName}.${ext}`);

    let context: BrowserContext | null = null;
    try {
      const b = await getBrowser();

      context = await b.newContext({
        viewport: { width, height },
        colorScheme: dark_mode ? "dark" : "light",
      });

      const page = await context.newPage();

      // ── Load content ──────────────────────────────────────────
      if (url) {
        log(`[screenshot] Navigating to ${url}`);
        await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
      } else if (html) {
        log("[screenshot] Setting HTML content...");
        await page.setContent(html, { waitUntil: "domcontentloaded" });
      }

      await waitForReady(page);

      if (wait_for_selector) {
        log(`[screenshot] Waiting for selector: ${wait_for_selector}`);
        await page.waitForSelector(wait_for_selector, { timeout: 10000 });
      }

      // ── Capture screenshot ──────────────────────────────────────
      log(
        `[screenshot] Capturing ${
          selector
            ? `element ${selector}`
            : full_page
            ? "full page"
            : `${width}x${height}`
        } ${format}...`
      );

      const shotType = format === "jpeg" ? ("jpeg" as const) : ("png" as const);
      const omitBackground = format === "png" && transparent;

      if (selector) {
        const element = await page.$(selector);
        if (!element) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: Element not found for selector: ${selector}`,
              },
            ],
            isError: true,
          };
        }
        await element.screenshot({
          path: outPath,
          type: shotType,
          omitBackground,
        });
      } else {
        await page.screenshot({
          path: outPath,
          type: shotType,
          fullPage: full_page,
          omitBackground,
        });
      }

      const stats = fs.statSync(outPath);
      const sizeKB = (stats.size / 1024).toFixed(1);

      log(`✓ Screenshot saved: ${outPath} (${sizeKB} KB)`);

      return {
        content: [
          {
            type: "text" as const,
            text: [
              `✅ Screenshot captured successfully!`,
              ``,
              `📁 File: ${outPath}`,
              `📐 Resolution: ${width}x${height}`,
              `💾 Size: ${sizeKB} KB`,
              `🖼️  Format: ${format.toUpperCase()}`,
              selector ? `🎯 Selector: ${selector}` : "",
              full_page && !selector ? `📄 Full page: enabled` : "",
              omitBackground ? `🫥 Transparent: enabled` : "",
              dark_mode ? `🌙 Dark mode: enabled` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`✗ Screenshot error: ${msg}`);

      return {
        content: [
          {
            type: "text" as const,
            text: `Error capturing screenshot: ${msg}`,
          },
        ],
        isError: true,
      };
    } finally {
      if (context) {
        await context.close().catch(() => {});
      }
      scheduleIdleShutdown();
    }
  }
);

// ─── Tool: slideshow_to_video ───────────────────────────────────────────────

server.tool(
  "slideshow_to_video",
  "Generate a complete video from a list of slides (URLs) with individual durations, " +
    "all in a single call. Each slide is captured as a screenshot, then ffmpeg assembles " +
    "them into a final MP4. Ideal for lecture/presentation videos from static HTML slides. " +
    "Requires ffmpeg.",
  {
    slides: z
      .array(
        z.object({
          url: z
            .string()
            .url()
            .describe("URL of the slide to capture."),
          duration_s: z
            .number()
            .min(0.5)
            .max(300)
            .describe("How long this slide should appear in the video (seconds)."),
        })
      )
      .min(1)
      .describe("Ordered list of slides with their display durations."),
    width: z
      .number()
      .int()
      .min(320)
      .max(3840)
      .optional()
      .describe(
        `Viewport width in pixels. Default: ${DEFAULT_WIDTH} (screen width)`
      ),
    height: z
      .number()
      .int()
      .min(240)
      .max(2160)
      .optional()
      .describe(
        `Viewport height in pixels. Default: ${DEFAULT_HEIGHT} (screen height)`
      ),
    format: z
      .enum(["mp4", "mkv", "webm"])
      .optional()
      .describe('Output format. "mp4" (default), "mkv" (both H.264), or "webm" (VP9).'),
    filename: z
      .string()
      .optional()
      .describe(
        "Output filename (without extension). Defaults to timestamped name."
      ),
    dark_mode: z
      .boolean()
      .optional()
      .describe("Emulate dark color scheme. Default: false."),
    wait_for_selector: z
      .string()
      .optional()
      .describe(
        "CSS selector to wait for on each slide before capturing."
      ),
    ffmpeg_tune: z
      .enum(["animation", "stillimage", "film"])
      .optional()
      .describe(
        'ffmpeg x264 tune preset. "stillimage" (default) for static slides, ' +
        '"animation" for animated content, "film" for photographic content.'
      ),
  },
  async (params) => {
    const {
      slides,
      width = DEFAULT_WIDTH,
      height = DEFAULT_HEIGHT,
      format = "mp4",
      filename,
      dark_mode = false,
      wait_for_selector,
      ffmpeg_tune = "stillimage",
    } = params;

    // ── Validate ───────────────────────────────────────────────
    if (!ffmpegAvailable) {
      return {
        content: [
          {
            type: "text" as const,
            text:
              "Error: slideshow_to_video requires ffmpeg. Install with:\n" +
              "  sudo apt install ffmpeg",
          },
        ],
        isError: true,
      };
    }

    ensureDir(OUTPUT_DIR);

    const outName = filename
      ? sanitizeFilename(filename)
      : `slideshow-${timestamp()}`;
    const tempDir = path.join(OUTPUT_DIR, `.tmp-slideshow-${timestamp()}`);
    ensureDir(tempDir);

    const totalDuration = slides.reduce((sum, s) => sum + s.duration_s, 0);

    let context: BrowserContext | null = null;
    try {
      const b = await getBrowser();
      context = await b.newContext({
        viewport: { width, height },
        colorScheme: dark_mode ? "dark" : "light",
      });
      const page = await context.newPage();

      // ── Phase 1: capture every slide as a PNG (serial — one browser page) ──
      const pngPaths: string[] = [];
      for (let i = 0; i < slides.length; i++) {
        const slide = slides[i];
        const padIdx = String(i).padStart(4, "0");
        const pngPath = path.join(tempDir, `slide-${padIdx}.png`);

        log(`[slideshow] Capturing slide ${i + 1}/${slides.length}: ${slide.url} (${slide.duration_s}s)`);

        await page.goto(slide.url, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });

        await waitForReady(page);

        if (wait_for_selector) {
          await page.waitForSelector(wait_for_selector, { timeout: 10000 });
        }

        await page.screenshot({ path: pngPath, type: "png" });
        pngPaths.push(pngPath);
      }

      await context.close();
      context = null;

      // ── Phase 2: encode each slide → clip, in parallel across CPU cores ──
      // Each libx264 still-image encode is tiny; the speedup comes from running
      // many at once (pool sized to nproc) rather than threading a single one.
      const concurrency = Math.max(
        1,
        Math.min(os.cpus().length, slides.length)
      );
      log(
        `[slideshow] Encoding ${slides.length} clips (${concurrency}-way parallel, tune=${ffmpeg_tune})...`
      );

      const clipPaths: string[] = new Array(slides.length);
      await runPool(slides.length, concurrency, async (i) => {
        const slide = slides[i];
        const padIdx = String(i).padStart(4, "0");
        const pngPath = pngPaths[i];
        const clipPath = path.join(tempDir, `clip-${padIdx}.mp4`);

        // -threads 1 keeps each encode single-threaded so the pool — not one
        // ffmpeg — is what fills the cores (avoids oversubscription).
        await execFileAsync(
          "ffmpeg",
          [
            "-loop", "1",
            "-i", pngPath,
            "-c:v", "libx264",
            "-tune", ffmpeg_tune,
            "-crf", "18",
            "-t", String(slide.duration_s),
            "-vf", `fps=1,format=yuv420p`,
            "-threads", "1",
            "-an",
            "-y",
            clipPath,
          ],
          { timeout: 60000, maxBuffer: 8 * 1024 * 1024 }
        );

        clipPaths[i] = clipPath;
      });

      // ── Concatenate clips ──────────────────────────────────────
      log(`[slideshow] Concatenating ${clipPaths.length} clips...`);

      const concatListPath = path.join(tempDir, "concat.txt");
      const concatContent = clipPaths
        .map((p) => `file '${p}'`)
        .join("\n");
      fs.writeFileSync(concatListPath, concatContent);

      const finalPath = path.join(OUTPUT_DIR, `${outName}.${format}`);

      if (format === "webm") {
        execFileSync("ffmpeg", [
          "-f", "concat",
          "-safe", "0",
          "-i", concatListPath,
          "-c:v", "libvpx-vp9",
          "-crf", "30",
          "-b:v", "0",
          "-an",
          "-y",
          finalPath,
        ], {
          stdio: ["ignore", "ignore", "pipe"],
          timeout: 600000,
        });
      } else {
        // MP4/MKV: re-mux without re-encoding (clips are already H.264).
        // +faststart is a MOV/MP4-only muxer option — omit it for Matroska.
        execFileSync("ffmpeg", [
          "-f", "concat",
          "-safe", "0",
          "-i", concatListPath,
          "-c", "copy",
          ...(format === "mp4" ? ["-movflags", "+faststart"] : []),
          "-an",
          "-y",
          finalPath,
        ], {
          stdio: ["ignore", "ignore", "pipe"],
          timeout: 600000,
        });
      }

      const stats = fs.statSync(finalPath);
      const sizeMB = (stats.size / (1024 * 1024)).toFixed(2);

      log(`✓ Slideshow video saved: ${finalPath} (${sizeMB} MB)`);

      return {
        content: [
          {
            type: "text" as const,
            text: [
              `✅ Slideshow video generated successfully!`,
              ``,
              `📁 File: ${finalPath}`,
              `📐 Resolution: ${width}x${height}`,
              `🎞️  Slides: ${slides.length}`,
              `⏱️  Total duration: ${totalDuration.toFixed(1)}s`,
              `💾 Size: ${sizeMB} MB`,
              `🎬 Format: ${format.toUpperCase()}`,
              `🔧 Tune: ${ffmpeg_tune}`,
              dark_mode ? `🌙 Dark mode: enabled` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`✗ Slideshow error: ${msg}`);

      return {
        content: [
          {
            type: "text" as const,
            text: `Error generating slideshow video: ${msg}`,
          },
        ],
        isError: true,
      };
    } finally {
      if (context) {
        await context.close().catch(() => {});
      }
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      scheduleIdleShutdown();
    }
  }
);

// ─── Tool: list_recordings ─────────────────────────────────────────────────

server.tool(
  "list_recordings",
  "List all recorded video files in the output directory.",
  {},
  async () => {
    ensureDir(OUTPUT_DIR);

    const files = fs
      .readdirSync(OUTPUT_DIR)
      .filter((f) => /\.(webm|mp4|png|jpg)$/.test(f))
      .map((f) => {
        const stats = fs.statSync(path.join(OUTPUT_DIR, f));
        return {
          name: f,
          size: `${(stats.size / (1024 * 1024)).toFixed(2)} MB`,
          modified: stats.mtime.toISOString(),
        };
      })
      .sort((a, b) => b.modified.localeCompare(a.modified));

    if (files.length === 0) {
      return {
        content: [{ type: "text" as const, text: "No recordings found." }],
      };
    }

    const listing = files
      .map((f, i) => `${i + 1}. ${f.name} (${f.size}) — ${f.modified}`)
      .join("\n");

    return {
      content: [
        {
          type: "text" as const,
          text: `📹 ${files.length} recording(s) in ${OUTPUT_DIR}:\n\n${listing}`,
        },
      ],
    };
  }
);

// ─── Tool: browser_status ──────────────────────────────────────────────────

server.tool(
  "browser_status",
  "Check if the persistent Chromium browser is running and healthy.",
  {},
  async () => {
    const isRunning = browser?.isConnected() ?? false;

    return {
      content: [
        {
          type: "text" as const,
          text: [
            isRunning
              ? "🟢 Chromium is running and connected."
              : "🔴 Chromium is not running. It will start on the next recording.",
            "",
            `📐 Default resolution: ${DEFAULT_WIDTH}x${DEFAULT_HEIGHT} (${SCREEN.width === DEFAULT_WIDTH ? "from screen" : "custom"})`,
            `🎬 Default format: ${DEFAULT_FORMAT.toUpperCase()}`,
            `📦 ffmpeg: ${ffmpegAvailable ? "available ✓" : "not found ✗ (install with: sudo apt install ffmpeg)"}`,
            `⚡ VAAPI: ${vaapiAvailable ? `enabled ✓ (${VAAPI_DEVICE})` : "not available (using software encoding)"}`,
            `💤 Idle shutdown: ${IDLE_TIMEOUT_MS > 0 ? `${Math.round(IDLE_TIMEOUT_MS / 1000)}s of inactivity` : "disabled"}`,
            `📁 Output: ${OUTPUT_DIR}`,
          ].join("\n"),
        },
      ],
    };
  }
);

// ─── Tool: warm_browser ────────────────────────────────────────────────────

server.tool(
  "warm_browser",
  "Pre-launch the Chromium browser so the first recording is fast.",
  {},
  async () => {
    const start = Date.now();
    await getBrowser();
    const elapsed = Date.now() - start;
    scheduleIdleShutdown();

    return {
      content: [
        {
          type: "text" as const,
          text: `🟢 Chromium warmed up in ${elapsed}ms. Ready for recordings.`,
        },
      ],
    };
  }
);

// ─── Graceful shutdown ─────────────────────────────────────────────────────

async function shutdown(): Promise<void> {
  log("Shutting down...");
  try {
    if (browser?.isConnected()) {
      await browser.close();
    }
  } catch {
    // Best-effort cleanup
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// ─── Start server ──────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("MCP Server started (stdio transport)");
  log(`Output directory: ${OUTPUT_DIR}`);
  log(`Screen resolution: ${SCREEN.width}x${SCREEN.height}`);
  log(`Default format: ${DEFAULT_FORMAT.toUpperCase()}`);
  log(`ffmpeg: ${ffmpegAvailable ? "available" : "NOT FOUND — MP4 output disabled"}`);
  log(`VAAPI: ${vaapiAvailable ? `enabled (${VAAPI_DEVICE})` : "not available — using software encoding"}`);
  log(`Encoding: ${vaapiAvailable ? "h264_vaapi / High / bf=3 / CQP qp=21" : "libx264 / High / bf=3 / CRF 21 / tune=animation"}`);
  log(`Idle shutdown: ${IDLE_TIMEOUT_MS > 0 ? `${Math.round(IDLE_TIMEOUT_MS / 1000)}s of inactivity` : "disabled"}`);
}

main().catch((err) => {
  log(`Fatal error: ${err}`);
  process.exit(1);
});
