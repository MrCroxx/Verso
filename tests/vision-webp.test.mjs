import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { parsePdfWordLayout } from "../lib/source-alignment.ts";
import { makeSourcePdf } from "./fixtures/source-pages.mjs";

let baseUrl;
let serverProcess;
let testDataDirectory;

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeServer(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

test("encodes lossless WebP and caps large photographic pages with lossy WebP", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "verso-webp-encode-"));
  try {
    const { default: sharp } = await import("sharp");
    const { encodeVisionWebp } = await import("../lib/server-page-renderer.ts");
    const flat = Buffer.alloc(600 * 800 * 3, 255);
    for (let row = 100; row < 700; row += 20) flat.fill(0, (row * 600 + 60) * 3, (row * 600 + 540) * 3);
    const cleanPng = path.join(directory, "clean.png");
    await sharp(flat, { raw: { width: 600, height: 800, channels: 3 } }).png().toFile(cleanPng);
    const lossless = await encodeVisionWebp(cleanPng);
    assert.equal((await sharp(lossless).metadata()).format, "webp");
    assert.deepEqual(await sharp(lossless).raw().toBuffer(), flat, "lossless WebP must preserve every pixel");

    // Smooth gradients with mild sensor grain mimic a photo-heavy page whose
    // lossless WebP exceeds 400 KB while lossy q85 stays compact.
    const width = 1400, height = 1800;
    const noise = randomBytes(width * height * 3);
    const photo = Buffer.alloc(width * height * 3);
    for (let i = 0; i < photo.length; i += 3) {
      const y = Math.floor(i / 3 / width), x = Math.floor(i / 3 % width);
      photo[i] = Math.min(255, 80 + y * 0.08 + (noise[i] % 12));
      photo[i + 1] = Math.min(255, 60 + x * 0.06 + (noise[i + 1] % 12));
      photo[i + 2] = Math.min(255, 90 + (x + y) * 0.04 + (noise[i + 2] % 12));
    }
    const noisyPng = path.join(directory, "photo.png");
    await sharp(photo, { raw: { width, height, channels: 3 } }).png().toFile(noisyPng);
    const losslessPhoto = await sharp(noisyPng).webp({ lossless: true, effort: 4 }).toBuffer();
    assert.ok(losslessPhoto.byteLength > 400 * 1024, `expected fixture above 400 KB, got ${losslessPhoto.byteLength}`);
    const capped = await encodeVisionWebp(noisyPng);
    assert.equal((await sharp(capped).metadata()).format, "webp");
    assert.ok(capped.byteLength < 400 * 1024, `expected lossy fallback below 400 KB, got ${capped.byteLength}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("keeps JPEG as the default vision format and renders opt-in WebP at matching dimensions", async () => {
  try {
    execFileSync("pdftocairo", ["-v"], { stdio: "ignore" });
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
  } catch {
    return;
  }
  const previousDataDir = process.env.VERSO_DATA_DIR;
  const directory = testDataDirectory;
  try {
    const fingerprint = "d4".repeat(32);
    const book = { fingerprint, objectKey: `books/${fingerprint}.pdf`, pageCount: 1 };
    await mkdir(path.join(directory, "books"), { recursive: true });
    await writeFile(path.join(directory, book.objectKey), makeSourcePdf());
    const layout = parsePdfWordLayout(execFileSync("pdftotext", ["-bbox-layout", path.join(directory, book.objectKey), "-"], { encoding: "utf8" }));
    const { default: sharp } = await import("sharp");

    const { getRenderedBoundaryPage, getRenderedPage } = await import("../lib/server-page-renderer.ts");
    const defaultRender = await getRenderedPage(book, 1, "vision");
    assert.equal(defaultRender.mimeType, "image/jpeg");
    assert.equal((await sharp(defaultRender.bytes).metadata()).format, "jpeg");

    const display = await getRenderedPage(book, 1, "display");
    assert.equal(display.mimeType, "image/jpeg");
    await stat(path.join(directory, "renders", fingerprint, "v1", "display", "000001.jpg"));

    const balanced = await getRenderedPage(book, 1, "vision", "balanced", "webp");
    assert.equal(balanced.mimeType, "image/webp");
    const balancedMeta = await sharp(balanced.bytes).metadata();
    assert.deepEqual({ format: balancedMeta.format, width: balancedMeta.width, height: balancedMeta.height },
      { format: "webp", width: 1080, height: 1440 });
    await stat(path.join(directory, "renders", fingerprint, "v1", "visionbalanced", "000001.webp"));

    const compact = await getRenderedPage(book, 1, "vision", "compact", "webp");
    assert.deepEqual({ width: (await sharp(compact.bytes).metadata()).width, height: (await sharp(compact.bytes).metadata()).height }, { width: 960, height: 1280 });
    const crop = await getRenderedBoundaryPage(book, 1, "top", layout, "balanced", "webp");
    assert.deepEqual({ width: (await sharp(crop.bytes).metadata()).width, height: (await sharp(crop.bytes).metadata()).height }, { width: 1080, height: 720 });
  } finally {
    if (previousDataDir === undefined) delete process.env.VERSO_DATA_DIR;
    else process.env.VERSO_DATA_DIR = previousDataDir;
  }
});

before(async () => {
  testDataDirectory = await mkdtemp(path.join(tmpdir(), "verso-webp-server-"));
  process.env.VERSO_DATA_DIR = testDataDirectory;
  const rendererPath = path.join(testDataDirectory, "pdftocairo");
  await writeFile(rendererPath, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const outputPrefix = process.argv.at(-1);
if (!outputPrefix) process.exit(2);
if (process.argv.includes("-png")) {
  writeFileSync(outputPrefix + ".png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
} else {
  writeFileSync(outputPrefix + ".jpg", Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
}
`);
  await chmod(rendererPath, 0o700);
  for (const [tool, source] of Object.entries({
    pdftotext: `console.log('<page width="100" height="100"></page>')`,
    pdfinfo: 'console.log("Page rot: 0")',
    tesseract: `console.log("level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext")`,
  })) {
    const executable = path.join(testDataDirectory, tool);
    await writeFile(executable, `#!/usr/bin/env node\n${source}\n`);
    await chmod(executable, 0o700);
  }
  const port = await new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(address.port));
    });
  });
  baseUrl = `http://127.0.0.1:${port}`;
  serverProcess = spawn(process.execPath, [".next/standalone/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOSTNAME: "127.0.0.1",
      PORT: String(port),
      VERSO_DATA_DIR: testDataDirectory,
      PATH: `${testDataDirectory}:${process.env.PATH || ""}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${baseUrl}/api/books`)).ok) return;
    } catch { /* Server is still starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("WebP test server did not start.");
});

after(async () => {
  if (serverProcess && serverProcess.exitCode === null && serverProcess.signalCode === null) {
    const closed = new Promise((resolve) => serverProcess.once("close", resolve));
    const timeout = setTimeout(() => serverProcess.kill("SIGKILL"), 5000);
    try {
      serverProcess.kill("SIGTERM");
      await closed;
    } finally {
      clearTimeout(timeout);
    }
  }
  if (testDataDirectory) await rm(testDataDirectory, { recursive: true, force: true });
});

test("defaults to JPEG, validates format settings, sends WebP on request, and retries as JPEG when rejected", async () => {
  const initial = await (await fetch(`${baseUrl}/api/settings/ai-provider`)).json();
  assert.equal(initial.visionImageFormat, "jpeg");
  const invalid = await fetch(`${baseUrl}/api/settings/ai-provider`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "compatible", endpoint: "http://127.0.0.1:9/v1", model: "m", reasoningEffort: "none", visionImageFormat: "gif" }),
  });
  assert.equal(invalid.status, 400);

  const calls = [];
  let rejectWebp = true;
  let rejectAllImages = false;
  const provider = createHttpServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(payload);
    if (rejectAllImages || (rejectWebp && JSON.stringify(payload).includes("data:image/webp"))) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unsupported image format: image/webp" } }));
      return;
    }
    const isResponses = Boolean(payload.input);
    const translation = JSON.stringify({ page: 1, blocks: [], sourceSummary: "", previousPageRevision: null });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(isResponses
      ? { output_text: translation, usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 } }
      : { choices: [{ message: { content: translation } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }));
  });
  const providerUrl = await listen(provider);
  try {
    const upload = await (await fetch(`${baseUrl}/api/books/uploads`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fingerprint: "b3".repeat(32), name: "webp.pdf", size: 15, pageCount: 1, contentType: "application/pdf" }),
    })).json();
    const bytes = new TextEncoder().encode("%PDF-webp-test");
    const part = await (await fetch(`${baseUrl}/api/books/uploads/${upload.uploadId}/parts/1`, {
      method: "PUT", headers: { "x-object-key": upload.objectKey }, body: bytes,
    })).json();
    assert.equal((await fetch(`${baseUrl}/api/books/uploads/${upload.uploadId}/complete`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fingerprint: "b3".repeat(32), name: "webp.pdf", size: bytes.length, pageCount: 1, contentType: "application/pdf", objectKey: upload.objectKey, parts: [part] }),
    })).status, 200);

    // Compatible Chat Completions rejects WebP and falls back to JPEG.
    const compatibleSave = await fetch(`${baseUrl}/api/settings/ai-provider`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "compatible", endpoint: `${providerUrl}/v1`, apiKey: "test-key", model: "webp-model", reasoningEffort: "none", visionImageFormat: "webp" }),
    });
    assert.equal(compatibleSave.status, 200);
    const fallbackResponse = await fetch(`${baseUrl}/api/translate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookId: "b3".repeat(32), page: 1, totalPages: 1, contextPages: [1], targetLanguage: "English" }),
    });
    assert.equal(fallbackResponse.status, 200);
    const fallbackResult = await fallbackResponse.json();
    assert.equal(calls.length, 2);
    assert.match(JSON.stringify(calls[0]), /data:image\/webp/);
    assert.match(JSON.stringify(calls[1]), /data:image\/jpeg/);
    assert.equal(fallbackResult.trace.attributes.webpFallback, true);
    assert.equal(fallbackResult.trace.attributes.providerAttempts, 2);

    // OpenAI Responses API sends the WebP data URL directly.
    rejectWebp = false;
    calls.length = 0;
    await fetch(`${baseUrl}/api/settings/ai-provider`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "openai", endpoint: `${providerUrl}/v1`, apiKey: "test-key", model: "webp-model", reasoningEffort: "none", visionImageFormat: "webp" }),
    });
    const responsesResponse = await fetch(`${baseUrl}/api/translate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookId: "b3".repeat(32), page: 1, totalPages: 1, contextPages: [1], targetLanguage: "German" }),
    });
    assert.equal(responsesResponse.status, 200);
    const responsesResult = await responsesResponse.json();
    assert.equal(calls.length, 1);
    const userContent = calls[0].input.find((message) => message.role === "user").content;
    assert.equal(userContent.find((item) => item.type === "input_image").image_url.startsWith("data:image/webp;base64,"), true);
    assert.equal(responsesResult.trace.attributes.webpFallback, undefined);
    assert.equal(responsesResult.trace.attributes.providerAttempts, 1);

    // Requests that did not send WebP images never trigger WebP fallback even on an image-format 400.
    rejectAllImages = true;
    calls.length = 0;
    const clientImageResponse = await fetch(`${baseUrl}/api/translate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        page: 1, totalPages: 1, targetLanguage: "French",
        images: [{ page: 1, dataUrl: "data:image/jpeg;base64,/9j/2Q==" }],
      }),
    });
    assert.equal(clientImageResponse.status, 400);
    assert.equal(calls.length, 1);
  } finally {
    await closeServer(provider);
  }
});
