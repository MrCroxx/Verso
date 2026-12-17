import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { StoredBook } from "../db/books.ts";
import { resolveBookPath, resolveRenderPath } from "../db/books.ts";
import type { VisionQuality } from "./ai-provider-settings.ts";
import { createConcurrencyLimiter } from "./concurrency-limiter.ts";

export const PAGE_RENDER_VERSION = "v3";

export type PageRenderProfile = "display" | "thumbnail" | "vision";
export type VisionImageFormat = "webp" | "jpeg";

type BoundaryProfile = "contexttop" | "contextbottom";
type RenderProfile = PageRenderProfile | BoundaryProfile
  | "visioncompact" | "visionbalanced" | "visionhigh"
  | `${BoundaryProfile}${VisionQuality}`;
type PageDimensions = { width: number; height: number };

// Three full 2,200px context pages can exceed 8k image tokens and stall vision
// gateways. Balanced (1,440px) keeps page text legible while cutting pixel and
// token counts by roughly 57%; lossless WebP avoids JPEG ringing around glyphs.
const PROFILE_OPTIONS: Record<RenderProfile, { maxDimension: number; quality: number }> = {
  display: { maxDimension: 1600, quality: 82 },
  thumbnail: { maxDimension: 480, quality: 76 },
  vision: { maxDimension: 1440, quality: 80 },
  visioncompact: { maxDimension: 1280, quality: 78 },
  visionbalanced: { maxDimension: 1440, quality: 80 },
  visionhigh: { maxDimension: 2200, quality: 88 },
  contexttop: { maxDimension: 1440, quality: 80 },
  contextbottom: { maxDimension: 1440, quality: 80 },
  contexttopcompact: { maxDimension: 1280, quality: 78 },
  contexttopbalanced: { maxDimension: 1440, quality: 80 },
  contexttophigh: { maxDimension: 2200, quality: 88 },
  contextbottomcompact: { maxDimension: 1280, quality: 78 },
  contextbottombalanced: { maxDimension: 1440, quality: 80 },
  contextbottomhigh: { maxDimension: 2200, quality: 88 },
};

// Photo-heavy pages can grow large under lossless compression; cap them with
// high-quality lossy WebP. Gateways rejecting WebP fall back to optimized JPEG.
const LOSSLESS_WEBP_LIMIT_BYTES = 400 * 1024;
const JPEG_FALLBACK_OPTIONS = "quality=85,optimize=y,progressive=y";

function visionProfile(quality: VisionQuality): RenderProfile {
  return quality === "high" ? "visionhigh" : quality === "compact" ? "visioncompact" : "visionbalanced";
}

function isVisionRenderProfile(profile: RenderProfile) {
  return profile !== "display" && profile !== "thumbnail";
}

function resolveRenderTarget(profile: RenderProfile, imageFormat: VisionImageFormat) {
  if (!isVisionRenderProfile(profile)) {
    return { cacheProfile: profile, extension: "jpg" as const, mimeType: "image/jpeg" as const };
  }
  if (imageFormat === "jpeg") {
    return { cacheProfile: `${profile}jpeg`, extension: "jpg" as const, mimeType: "image/jpeg" as const };
  }
  return { cacheProfile: profile, extension: "webp" as const, mimeType: "image/webp" as const };
}

const RENDER_CONCURRENCY = 2;
const RENDER_TIMEOUT_MS = 45_000;
const MAX_ERROR_OUTPUT_LENGTH = 32 * 1024;
const limiter = createConcurrencyLimiter();
const renderJobs = new Map<string, Promise<RenderedPage>>();

export type RenderedPage = {
  bytes: Buffer;
  cacheHit: boolean;
  etag: string;
  mimeType: "image/webp" | "image/jpeg";
};

export class PageRendererUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageRendererUnavailableError";
  }
}

export function parsePageRenderProfile(value: string | null): PageRenderProfile | null {
  return value === "display" || value === "thumbnail" || value === "vision" ? value : null;
}

function pageEtag(book: StoredBook, page: number, cacheProfile: string) {
  return `"${book.fingerprint}-${PAGE_RENDER_VERSION}-${cacheProfile}-${page}"`;
}

async function readCachedPage(book: StoredBook, page: number, profile: RenderProfile, imageFormat: VisionImageFormat) {
  const target = resolveRenderTarget(profile, imageFormat);
  const filePath = resolveRenderPath(book.fingerprint, PAGE_RENDER_VERSION, target.cacheProfile, page, target.extension);
  try {
    const file = await stat(/* turbopackIgnore: true */ filePath);
    if (!file.isFile() || file.size === 0) return null;
    return {
      bytes: await readFile(/* turbopackIgnore: true */ filePath),
      cacheHit: true,
      etag: pageEtag(book, page, target.cacheProfile),
      mimeType: target.mimeType,
    } satisfies RenderedPage;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function runRenderer(inputPath: string, outputPrefix: string, page: number, profile: RenderProfile, pngIntermediate: boolean, dimensions?: PageDimensions) {
  const options = PROFILE_OPTIONS[profile];
  const scale = dimensions ? options.maxDimension / Math.max(dimensions.width, dimensions.height) : 1;
  const halfHeight = dimensions ? Math.ceil(dimensions.height * scale / 2) : 0;
  const crop = dimensions && profile.startsWith("context")
    ? ["-x", "0", "-y", String(profile.startsWith("contextbottom") ? Math.floor(dimensions.height * scale / 2) : 0),
      "-W", String(Math.ceil(dimensions.width * scale)), "-H", String(halfHeight)] : [];
  const formatArguments = pngIntermediate
    ? ["-png"]
    : ["-jpeg", "-jpegopt", isVisionRenderProfile(profile) ? JPEG_FALLBACK_OPTIONS : `quality=${options.quality}`];
  const arguments_ = [
    ...formatArguments,
    "-f",
    String(page),
    "-l",
    String(page),
    "-singlefile",
    "-cropbox",
    "-scale-to",
    String(options.maxDimension),
    "-q",
    ...crop,
    inputPath,
    outputPrefix,
  ];

  return new Promise<void>((resolve, reject) => {
    const child = spawn("pdftocairo", arguments_, {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, RENDER_TIMEOUT_MS);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_ERROR_OUTPUT_LENGTH) {
        stderr += chunk.slice(0, MAX_ERROR_OUTPUT_LENGTH - stderr.length);
      }
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      if (error.code === "ENOENT") {
        reject(new PageRendererUnavailableError("PDF page renderer is unavailable: pdftocairo."));
        return;
      }
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve();
        return;
      }
      if (timedOut) {
        reject(new Error(`PDF page rendering exceeded ${RENDER_TIMEOUT_MS} ms.`));
        return;
      }
      const detail = stderr.trim() || `exit code ${code ?? "unknown"}, signal ${signal ?? "none"}`;
      reject(new Error(`PDF page rendering failed: ${detail}`));
    });
  });
}

async function encodeWebp(pngPath: string) {
  let bytes = await sharp(/* turbopackIgnore: true */ pngPath).webp({ lossless: true, effort: 4 }).toBuffer();
  if (bytes.byteLength > LOSSLESS_WEBP_LIMIT_BYTES) {
    bytes = await sharp(/* turbopackIgnore: true */ pngPath).webp({ quality: 85, smartSubsample: true }).toBuffer();
  }
  return bytes;
}

async function renderAndCachePage(book: StoredBook, page: number, profile: RenderProfile, imageFormat: VisionImageFormat, dimensions?: PageDimensions) {
  const cached = await readCachedPage(book, page, profile, imageFormat);
  if (cached) return cached;

  const target = resolveRenderTarget(profile, imageFormat);
  const outputPath = resolveRenderPath(book.fingerprint, PAGE_RENDER_VERSION, target.cacheProfile, page, target.extension);
  const outputDirectory = path.dirname(/* turbopackIgnore: true */ outputPath);
  const temporaryPrefix = path.join(
    /* turbopackIgnore: true */ outputDirectory,
    `.page-${page}-${randomUUID()}`,
  );
  const temporaryPath = `${temporaryPrefix}.${target.extension}`;
  const intermediatePath = target.extension === "webp" ? `${temporaryPrefix}.png` : temporaryPath;
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  try {
    await runRenderer(resolveBookPath(book.objectKey), temporaryPrefix, page, profile, target.extension === "webp", dimensions);
    let bytes: Buffer;
    if (target.extension === "webp") {
      bytes = await encodeWebp(intermediatePath);
      await writeFile(temporaryPath, bytes, { mode: 0o600 });
    } else {
      await chmod(temporaryPath, 0o600);
      bytes = await readFile(/* turbopackIgnore: true */ temporaryPath);
    }
    if (bytes.byteLength === 0) {
      throw new Error("PDF page renderer produced an empty image.");
    }
    await rename(temporaryPath, outputPath);
    return {
      bytes,
      cacheHit: false,
      etag: pageEtag(book, page, target.cacheProfile),
      mimeType: target.mimeType,
    } satisfies RenderedPage;
  } finally {
    await rm(intermediatePath, { force: true });
    if (intermediatePath !== temporaryPath) await rm(temporaryPath, { force: true });
  }
}

async function getPage(book: StoredBook, page: number, profile: RenderProfile, imageFormat: VisionImageFormat = "webp", dimensions?: PageDimensions) {
  if (!Number.isSafeInteger(page) || page < 1 || page > book.pageCount) {
    throw new RangeError("Invalid PDF page number.");
  }

  const key = `${book.fingerprint}:${PAGE_RENDER_VERSION}:${profile}:${imageFormat}:${page}`;
  const cached = await readCachedPage(book, page, profile, imageFormat);
  if (cached) return cached;

  let job = renderJobs.get(key);
  if (!job) {
    job = limiter.run(RENDER_CONCURRENCY, () => renderAndCachePage(book, page, profile, imageFormat, dimensions));
    renderJobs.set(key, job);
    void job.finally(() => renderJobs.delete(key)).catch(() => undefined);
  }
  return job;
}

export function getRenderedPage(book: StoredBook, page: number, profile: PageRenderProfile, visionQuality: VisionQuality = "balanced", imageFormat: VisionImageFormat = "webp") {
  return getPage(book, page, profile === "vision" ? visionProfile(visionQuality) : profile, imageFormat);
}

export function getRenderedBoundaryPage(book: StoredBook, page: number, side: "top" | "bottom", dimensions: PageDimensions, visionQuality: VisionQuality = "balanced", imageFormat: VisionImageFormat = "webp") {
  return getPage(book, page, `context${side}${visionQuality}`, imageFormat, dimensions);
}
