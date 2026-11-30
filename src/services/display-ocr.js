import { createRequire } from 'node:module';
import { createWorker, OEM, PSM } from 'tesseract.js';
import englishData from '@tesseract.js-data/eng';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const jsQR = require('jsqr');
const jpeg = require('jpeg-js');

const DEFAULT_DISPLAY_REGION = Object.freeze({
  x: 0.1195,
  y: 0.6510,
  width: 0.7537,
  height: 0.1198,
  coordinateSpace: 'normalized-video-frame',
});
const SAFE_FALLBACK_DISPLAY_REGION = Object.freeze({
  x: 0.04,
  y: 0.58,
  width: 0.92,
  height: 0.16,
  coordinateSpace: 'normalized-video-frame',
});
const MAX_RELATIVE_ERROR = 0.005;
// Nominal points are used to validate ordinary OCR candidates. Once the time
// sequence has established the active point, a genuinely out-of-tolerance
// reading must still enter the evidence chain so that it can produce an
// OVER_LIMIT decision instead of being silently discarded. This wider bound is
// intentionally small and applies only to high-confidence readings assigned by
// the established sequence state.
const MAX_STATE_ASSISTED_RELATIVE_ERROR = 0.02;
const MIN_STABLE_SECONDS = 2;
const MIN_STABLE_COVERAGE = 0.4;
export const MIN_SEGMENT_CONFIDENCE = 0.9;
const MAX_OCR_FRAMES = 1800;
const MAX_PLATEAU_MERGE_GAP_SECONDS = 4;
const MAX_SAME_WEIGHING_DRIFT_D = 20;
const MAX_TRANSIENT_SEGMENT_SECONDS = 5;
const TRANSIENT_NEIGHBOR_GAP_SECONDS = 12;
const MIN_UNLOADED_SEPARATOR_SECONDS = 2;
const MIN_FORMAL_READING_CONFIDENCE = MIN_SEGMENT_CONFIDENCE;

let workerPromise = null;

function run(command, args, { timeoutMs = 600_000, binary = false } = {}) {
  return new Promise((resolvePromise) => {
    let stdout = binary ? [] : '';
    let stderr = '';
    let settled = false;
    let child;

    try {
      child = spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolvePromise({ code: -1, stdout, stderr: error.message });
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: -1, stdout, stderr: `${stderr}\nOCR 帧提取超时`, timedOut: true });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (binary) stdout.push(chunk);
      else stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-150_000);
    });
    child.on('error', (error) => {
      finish({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });
}

async function getOcrWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const worker = await createWorker(englishData.code, OEM.LSTM_ONLY, {
        langPath: englishData.langPath,
        gzip: englishData.gzip,
        cacheMethod: 'none',
        logger: () => {},
      });
      await worker.setParameters({
        tessedit_pageseg_mode: PSM.SINGLE_LINE,
        tessedit_char_whitelist: '0123456789.gm-+',
        preserve_interword_spaces: '1',
      });
      return worker;
    })();
  }
  return workerPromise;
}

export async function terminateDisplayOcr() {
  if (!workerPromise) return;
  const worker = await workerPromise;
  workerPromise = null;
  await worker.terminate();
}

function normalizeRegion(region = DEFAULT_DISPLAY_REGION) {
  const values = {
    x: Number(region.x),
    y: Number(region.y),
    width: Number(region.width),
    height: Number(region.height),
  };
  if (!Object.values(values).every(Number.isFinite)
    || values.x < 0 || values.y < 0
    || values.width <= 0 || values.height <= 0
    || values.x + values.width > 1.001
    || values.y + values.height > 1.001) {
    throw new Error('显示屏 ROI 必须是画面内有效的归一化矩形');
  }
  return {
    ...values,
    coordinateSpace: 'normalized-video-frame',
  };
}

function extractDisplayFrames(ffmpegPath, filePath, media, region, workDir) {
  const width = Math.max(2, Math.round(media.width * region.width));
  const height = Math.max(2, Math.round(media.height * region.height));
  const x = Math.max(0, Math.round(media.width * region.x));
  const y = Math.max(0, Math.round(media.height * region.y));
  const output = join(workDir, 'frame-%05d.jpg');
  const cropAspect = width / height;
  const targetAspect = 1230 / 345;
  const filter = [
    'fps=1',
    `crop=${width}:${height}:${x}:${y}`,
    Math.abs(cropAspect - targetAspect) / targetAspect <= 0.05
      ? 'scale=1230:345:flags=lanczos'
      : 'scale=1230:-2:flags=lanczos',
  ].join(',');
  return run(ffmpegPath, [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', filePath,
    '-vf', filter,
    '-q:v', '1',
    '-y',
    output,
  ], { timeoutMs: 10 * 60_000 });
}

function normalizeDigits(text) {
  return String(text || '')
    .toUpperCase()
    .replaceAll('O', '0')
    .replaceAll('Q', '0')
    .replaceAll('I', '1')
    .replaceAll('L', '1')
    .replaceAll('|', '1')
    .replaceAll(',', '.')
    .replace(/\bM\s+G\b/g, 'MG');
}

function sevenSegmentDecimalVariants(numberText) {
  const hasDecimal = numberText.includes('.');
  const digits = numberText.replace('.', '');
  if (digits.length < 3 || digits.length > 9) {
    return [{ numberText, decimalShift: 0 }];
  }
  const sources = [{
    digits,
    decimalIndex: hasDecimal ? numberText.indexOf('.') : null,
    shiftPenalty: 0,
  }];
  if (digits.length === 8 && (digits.startsWith('1') || digits.startsWith('0'))) {
    sources.push({
      digits: digits.slice(1),
      decimalIndex: hasDecimal
        ? Math.max(1, numberText.indexOf('.') - 1)
        : null,
      shiftPenalty: 2,
    });
  }
  const variants = [];
  const seen = new Set();
  for (const source of sources) {
    if (source.decimalIndex === null) {
      if (!seen.has(source.digits)) {
        seen.add(source.digits);
        variants.push({
          numberText: source.digits,
          decimalShift: source.shiftPenalty,
        });
      }
      continue;
    }
    for (let index = 1; index < source.digits.length; index += 1) {
      const text = `${source.digits.slice(0, index)}.${source.digits.slice(index)}`;
      if (seen.has(text)) continue;
      seen.add(text);
      variants.push({
        numberText: text,
        decimalShift: Math.abs(index - source.decimalIndex) + source.shiftPenalty,
      });
    }
  }
  return variants.sort((left, right) => left.decimalShift - right.decimalShift);
}

export function isUnloadedDisplayText(text) {
  const cleaned = normalizeDigits(text);
  if (!/\d/.test(cleaned)) return false;
  const values = [...cleaned.matchAll(/(\d+(?:\.\d+)?)/g)]
    .map((match) => Number(match[1]))
    .filter(Number.isFinite);
  return values.length > 0 && values.every((value) => value === 0);
}

function columnRuns(active, maxGap = 2) {
  if (!active.length) return [];
  const runs = [];
  let start = active[0];
  let previous = active[0];
  for (let index = 1; index < active.length; index += 1) {
    const value = active[index];
    if (value <= previous + maxGap) {
      previous = value;
    } else {
      runs.push([start, previous]);
      start = value;
      previous = value;
    }
  }
  runs.push([start, previous]);
  return runs;
}

function decodeJpeg(buffer) {
  const decoded = jpeg.decode(buffer, {
    useTArray: true,
    formatAsRGBA: true,
  });
  const gray = new Uint8Array(decoded.width * decoded.height);
  for (let index = 0, pixel = 0; index < decoded.data.length; index += 4, pixel += 1) {
    gray[pixel] = Math.round(
      decoded.data[index] * 0.299
      + decoded.data[index + 1] * 0.587
      + decoded.data[index + 2] * 0.114,
    );
  }
  return {
    ...decoded,
    gray,
  };
}

function cropGrayImage(image, region) {
  const x = Math.max(0, Math.min(image.width - 1, Math.round(image.width * region.x)));
  const y = Math.max(0, Math.min(image.height - 1, Math.round(image.height * region.y)));
  const width = Math.max(1, Math.min(image.width - x, Math.round(image.width * region.width)));
  const height = Math.max(1, Math.min(image.height - y, Math.round(image.height * region.height)));
  const gray = new Uint8Array(width * height);
  for (let row = 0; row < height; row += 1) {
    const sourceOffset = (y + row) * image.width + x;
    gray.set(image.gray.subarray(sourceOffset, sourceOffset + width), row * width);
  }
  return { width, height, gray };
}

async function extractProbeFrame(ffmpegPath, filePath, media, workDir, fraction) {
  const offset = Math.max(1, Math.min(media.duration - 1, media.duration * fraction));
  const outputPath = join(workDir, `display-probe-${Math.round(fraction * 100)}.jpg`);
  const result = await run(ffmpegPath, [
    '-hide_banner',
    '-loglevel', 'error',
    '-ss', String(offset),
    '-i', filePath,
    '-frames:v', '1',
    '-q:v', '2',
    '-y',
    outputPath,
  ], { timeoutMs: 30_000 });
  return result.code === 0 ? outputPath : null;
}

export function rankDisplayCandidates(candidates = [], { preferPrior = false } = {}) {
  const precision = 1e-9;
  return [...candidates].filter(Boolean).sort((left, right) => {
    const countDifference = right.matches - left.matches
      || right.pointCount - left.pointCount
      || right.deviceCount - left.deviceCount;
    if (countDifference) return countDifference;
    if (preferPrior && Number(right.prior) !== Number(left.prior)) {
      return Number(right.prior) - Number(left.prior);
    }

    const leftError = Math.max(precision, Number(left.averageError) || 0);
    const rightError = Math.max(precision, Number(right.averageError) || 0);
    if (rightError * 1.75 < leftError) return 1;
    if (leftError * 1.75 < rightError) return -1;

    const confidenceDifference =
      Number(right.confidence || 0) - Number(left.confidence || 0);
    if (Math.abs(confidenceDifference) >= 0.02) {
      return confidenceDifference;
    }
    const leftArea = Number(left.region?.width || 0) * Number(left.region?.height || 0);
    const rightArea = Number(right.region?.width || 0) * Number(right.region?.height || 0);
    if (Math.abs(leftArea - rightArea) > 1e-9) {
      return leftArea - rightArea;
    }
    return Number(right.prior) - Number(left.prior)
      || leftError - rightError
      || confidenceDifference;
  });
}

async function autoLocateDisplayRegion({
  ffmpegPath,
  filePath,
  media,
  workDir,
  devices,
  debug = false,
  probeFractions = [0.25, 0.5, 0.75],
  preferPrior = false,
}) {
  const candidates = [];
  const seen = new Set();
  const addCandidate = (region, prior = false) => {
    let normalized;
    try {
      normalized = normalizeRegion(region);
    } catch {
      return;
    }
    const key = [normalized.x, normalized.y, normalized.width, normalized.height]
      .map((value) => Number(value).toFixed(3)).join('/');
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ ...normalized, prior });
  };
  addCandidate(DEFAULT_DISPLAY_REGION, true);
  addCandidate(SAFE_FALLBACK_DISPLAY_REGION);
  for (const device of devices) {
    if (device?.displayRegion) addCandidate(device.displayRegion);
  }
  for (const x of [0.04, 0.05, 0.10, 0.15]) {
    for (const y of [0.55, 0.58, 0.60, 0.62, 0.64, 0.66, 0.70, 0.74]) {
      for (const width of [0.76, 0.84, 0.92]) {
        for (const height of [0.12, 0.16]) {
          addCandidate({ x, y, width, height });
        }
      }
    }
  }

  const frames = [];
  for (const fraction of probeFractions) {
    const framePath = await extractProbeFrame(
      ffmpegPath,
      filePath,
      media,
      workDir,
      fraction,
    );
    if (framePath) frames.push(decodeJpeg(readFileSync(framePath)));
  }
  if (!frames.length) return null;

  const rankCandidates = (items) => rankDisplayCandidates(items, { preferPrior });
  const scoreCandidates = (polarity) => rankCandidates(
    candidates.map((region) => {
      const deviceVotes = new Map();
      const pointVotes = new Map();
      let matches = 0;
      let errorSum = 0;
      let confidenceSum = 0;
      for (const frame of frames) {
        const recognized = recognizeSevenSegment(
          cropGrayImage(frame, region),
          { polarity },
        );
        if (!recognized || recognized.edgeClipped) continue;
        const sample = inferReadout(
          recognized.text,
          devices,
          recognized.confidence,
          recognized.method,
          recognized.digits,
        );
        if (!sample) continue;
        matches += 1;
        errorSum += Number(sample.relativeError || 0);
        confidenceSum += Number(sample.confidence || recognized.confidence || 0);
        deviceVotes.set(sample.deviceId, (deviceVotes.get(sample.deviceId) || 0) + 1);
        pointVotes.set(sample.point, (pointVotes.get(sample.point) || 0) + 1);
      }
      if (matches < Math.min(2, frames.length)) return null;
      return {
        region,
        prior: region.prior === true,
        matches,
        deviceCount: deviceVotes.size,
        pointCount: pointVotes.size,
        averageError: errorSum / matches,
        confidence: confidenceSum / matches,
        polarity,
      };
    }).filter(Boolean),
  );
  const ranked = scoreCandidates('dark-on-light');
  let sevenSegmentBest = ranked[0] || null;
  let tesseractRanked = [];
  let sevenSegmentNeedsValidation = !sevenSegmentBest
    || sevenSegmentBest.matches < 2
    || sevenSegmentBest.pointCount < 2
    || Number(sevenSegmentBest.confidence || 0) < 0.82;
  if (sevenSegmentNeedsValidation) {
    const invertedRanked = scoreCandidates('light-on-dark');
    ranked.push(...invertedRanked);
    sevenSegmentBest = rankCandidates([
      ...ranked,
      sevenSegmentBest,
    ].filter(Boolean))[0] || null;
    sevenSegmentNeedsValidation = !sevenSegmentBest
      || sevenSegmentBest.matches < 2
      || sevenSegmentBest.pointCount < 2
      || Number(sevenSegmentBest.confidence || 0) < 0.82;
  }
  if (sevenSegmentNeedsValidation) {
    const fallbackRegions = [
      { x: 0.03, y: 0.58, width: 0.94, height: 0.16 },
      { x: 0.03, y: 0.58, width: 0.94, height: 0.14 },
      { x: 0.03, y: 0.60, width: 0.94, height: 0.14 },
      { x: 0.04, y: 0.60, width: 0.92, height: 0.12 },
      { x: 0.04, y: 0.60, width: 0.92, height: 0.14 },
      { x: 0.05, y: 0.60, width: 0.84, height: 0.14 },
      { x: 0.05, y: 0.62, width: 0.84, height: 0.12 },
    ].map((region) => normalizeRegion(region));
    const worker = await getOcrWorker();
    const scoredTesseractRegions = [];
    for (const region of fallbackRegions) {
      const deviceVotes = new Map();
      const pointVotes = new Map();
      let matches = 0;
      let errorSum = 0;
      let confidenceSum = 0;
      for (const frame of frames) {
        const crop = cropGrayImage(frame, region);
        const result = await recognizeWithTesseract(
          worker,
          crop,
          { preprocessed: false },
        );
        const sample = inferReadout(
          resultText(result),
          devices,
          resultConfidence(result),
          'tesseract-locator',
        );
        if (!sample) continue;
        matches += 1;
        errorSum += Number(sample.relativeError || 0);
        confidenceSum += Number(sample.confidence || 0);
        deviceVotes.set(sample.deviceId, (deviceVotes.get(sample.deviceId) || 0) + 1);
        pointVotes.set(sample.point, (pointVotes.get(sample.point) || 0) + 1);
      }
      if (!matches) continue;
      scoredTesseractRegions.push({
        region,
        prior: false,
        matches,
        deviceCount: deviceVotes.size,
        pointCount: pointVotes.size,
        averageError: errorSum / matches,
        confidence: confidenceSum / matches,
        locatorEngine: 'tesseract',
      });
    }
    tesseractRanked = rankCandidates(
      scoredTesseractRegions.filter(Boolean),
    );
  }
  const best = rankCandidates([sevenSegmentBest, ...tesseractRanked].filter(Boolean))[0];
  if (!best) return null;
  const combinedRanked = rankCandidates([
    ...ranked,
    ...tesseractRanked,
  ]);
  return {
    ...best,
    candidates: debug ? combinedRanked.slice(0, 12).map((item) => ({
      ...item,
      region: { ...item.region }
    })) : undefined
  };
}

function preprocessForTesseract(image, { polarity = 'dark-on-light' } = {}) {
  const output = Buffer.alloc(image.width * image.height * 4);
  for (let pixel = 0, offset = 0; pixel < image.gray.length; pixel += 1, offset += 4) {
    const value = polarity === 'light-on-dark'
      ? (image.gray[pixel] > 120 ? 255 : 0)
      : (image.gray[pixel] < 120 ? 255 : 0);
    output[offset] = value;
    output[offset + 1] = value;
    output[offset + 2] = value;
    output[offset + 3] = 255;
  }
  return Buffer.from(jpeg.encode({
    data: output,
    width: image.width,
    height: image.height,
  }, 92).data);
}

function encodeImage(image) {
  let data = image.data;
  if (!data) {
    data = Buffer.alloc(image.width * image.height * 4);
    for (let pixel = 0, offset = 0; pixel < image.gray.length; pixel += 1, offset += 4) {
      const value = image.gray[pixel];
      data[offset] = value;
      data[offset + 1] = value;
      data[offset + 2] = value;
      data[offset + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({
    data,
    width: image.width,
    height: image.height,
  }, 92).data);
}

async function recognizeWithTesseract(
  worker,
  image,
  { preprocessed = true, polarity = 'dark-on-light' } = {},
) {
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  try {
    return await worker.recognize(
      preprocessed ? preprocessForTesseract(image, { polarity }) : encodeImage(image),
    );
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

function rowBand(mask, width, height, maxFraction = 0.45, maxSpan = Infinity) {
  const fractions = new Float32Array(height);
  for (let y = 0; y < height; y += 1) {
    let dark = 0;
    for (let x = 15; x < width - 15; x += 1) {
      if (mask[y * width + x]) dark += 1;
    }
    fractions[y] = dark / Math.max(1, width - 30);
  }
  const active = [];
  for (let y = 0; y < height; y += 1) {
    if (fractions[y] > 0.015 && fractions[y] < maxFraction) active.push(y);
  }
  const runs = columnRuns(active, 2);
  if (Number.isFinite(maxSpan)) {
    const groups = [];
    for (const run of runs) {
      const current = groups.at(-1);
      if (current
        && run[0] - current.at(-1)[1] <= Math.max(2, Math.round(height * 0.15))
        && run[1] - current[0][0] <= maxSpan) {
        current.push(run);
      } else {
        groups.push([run]);
      }
    }
    return groups
      .map((group) => [group[0][0], group.at(-1)[1]])
      .filter(([start, end]) => end - start > 40)
      .sort((left, right) => (
        (right[1] - right[0]) - (left[1] - left[0])
      ))[0] || null;
  }
  return runs
    .filter(([start, end]) => end - start > 40)
    .sort((left, right) => (
      (right[1] - right[0]) - (left[1] - left[0])
    ))[0] || null;
}

function hasDigitBand(image) {
  const masks = [
    Uint8Array.from(image.gray, (value) => Number(value < 100)),
    Uint8Array.from(image.gray, (value) => Number(value > 170)),
  ];
  for (const mask of masks) {
    if (rowBand(mask, image.width, image.height)) return true;
  }
  return false;
}

function segmentFraction(mask, width, x0, x1, y0, y1, fx0, fx1, fy0, fy1) {
  const boxWidth = x1 - x0 + 1;
  const boxHeight = y1 - y0 + 1;
  const left = x0 + Math.floor(boxWidth * fx0);
  const right = Math.min(x1 + 1, x0 + Math.max(left - x0 + 1, Math.floor(boxWidth * fx1)));
  const top = y0 + Math.floor(boxHeight * fy0);
  const bottom = Math.min(y1 + 1, y0 + Math.max(top - y0 + 1, Math.floor(boxHeight * fy1)));
  let dark = 0;
  let total = 0;
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      total += 1;
      if (mask[y * width + x]) dark += 1;
    }
  }
  return total ? dark / total : 0;
}

const DIGIT_PATTERNS = Object.freeze({
  0: [1, 1, 1, 1, 1, 1, 0],
  1: [0, 1, 1, 0, 0, 0, 0],
  2: [1, 1, 0, 1, 1, 0, 1],
  3: [1, 1, 1, 1, 0, 0, 1],
  4: [0, 1, 1, 0, 0, 1, 1],
  5: [1, 0, 1, 1, 0, 1, 1],
  6: [1, 0, 1, 1, 1, 1, 1],
  7: [1, 1, 1, 0, 0, 0, 0],
  8: [1, 1, 1, 1, 1, 1, 1],
  9: [1, 1, 1, 1, 0, 1, 1],
});

const SEGMENT_THRESHOLDS = Object.freeze([0.18, 0.45, 0.38, 0.35, 0.42, 0.45, 0.24]);
// White-on-dark LCDs use outlined strokes. Their vertical and middle strokes
// occupy less area inside the template boxes than a filled dark-on-light LCD.
const OUTLINED_SEGMENT_THRESHOLDS = Object.freeze([0.18, 0.38, 0.38, 0.28, 0.38, 0.38, 0.18]);

export function classifyDigitScores(
  rawScores,
  thresholds = SEGMENT_THRESHOLDS,
) {
  const scores = rawScores.map((value) => Number(value) || 0);
  const pattern = scores.map(
    (score, index) => Number(score > thresholds[index]),
  );
  let bestDigit = null;
  let bestDistance = Infinity;
  for (const [digit, expected] of Object.entries(DIGIT_PATTERNS)) {
    const distance = expected.reduce(
      (sum, value, index) => sum + (value === pattern[index] ? 0 : 1),
      0,
    );
    if (distance < bestDistance) {
      bestDistance = distance;
      bestDigit = Number(digit);
    }
  }
  if (bestDigit === 8
    && scores[6] < 0.35
    && pattern.slice(0, 6).every((value) => value === 1)) {
    bestDigit = 0;
    pattern[6] = 0;
    bestDistance = 0;
  }
  const rightSideAverage = (scores[1] + scores[2]) / 2;
  const leftSideAverage = (scores[4] + scores[5]) / 2;
  const thickZeroLikeFive = bestDigit === 0
    && scores[0] > 0.45
    && scores[3] > 0.45
    && scores[6] < 0.24
    && rightSideAverage > leftSideAverage * 1.2
    && rightSideAverage - leftSideAverage > 0.15;
  const threeLikeFive = bestDigit === 3
    && scores[0] > 0.45
    && scores[2] > 0.6
    && scores[3] > 0.45
    && scores[2] > scores[1] + 0.2
    && scores[5] > scores[1] + 0.15
    && scores[5] > scores[4] - 0.1;
  const slantedSeven = bestDigit === 2
    && scores[0] > 0.45
    && scores[1] > 0.2
    && scores[2] < 0.1
    && scores[3] > 0.25
    && scores[3] < 0.6
    && scores[4] < 0.1
    && scores[5] < 0.1
    && scores[6] > 0.2
    && scores[6] < 0.55;
  if (thickZeroLikeFive || threeLikeFive || slantedSeven) {
    // Thick LCD strokes bleed into adjacent segment sample boxes. These
    // asymmetric right/left patterns distinguish a real 5 from 0 and 3.
    bestDigit = slantedSeven ? 7 : 5;
    pattern[0] = 1;
    pattern[1] = 0;
    pattern[2] = 1;
    pattern[3] = 1;
    pattern[4] = 0;
    pattern[5] = 1;
    pattern[6] = 1;
    bestDistance = 0;
    if (slantedSeven) {
      pattern[0] = 1;
      pattern[1] = 1;
      pattern[2] = 0;
      pattern[3] = 0;
      pattern[4] = 0;
      pattern[5] = 0;
      pattern[6] = 0;
    }
  }
  return {
    digit: bestDistance <= 2 ? bestDigit : null,
    confidence: Math.max(0, 1 - bestDistance / 7),
    pattern,
    segmentScores: scores.map((value) => Number(value.toFixed(3))),
  };
}

function classifyDigit(mask, width, box, narrow, outlined = false) {
  if (narrow) return { digit: 1, confidence: 0.98 };
  const { x0, x1, y0, y1 } = box;
  const scores = [
    segmentFraction(mask, width, x0, x1, y0, y1, .18, .82, .04, .17),
    segmentFraction(mask, width, x0, x1, y0, y1, .72, .96, .16, .45),
    segmentFraction(mask, width, x0, x1, y0, y1, .72, .96, .55, .84),
    segmentFraction(mask, width, x0, x1, y0, y1, .18, .82, .83, .97),
    segmentFraction(mask, width, x0, x1, y0, y1, .04, .28, .55, .84),
    segmentFraction(mask, width, x0, x1, y0, y1, .04, .28, .16, .45),
    segmentFraction(mask, width, x0, x1, y0, y1, .18, .82, .43, .57),
  ];
  return classifyDigitScores(
    scores,
    outlined ? OUTLINED_SEGMENT_THRESHOLDS : SEGMENT_THRESHOLDS,
  );
}

export function detectDecimalCandidates(mask, width, boxes) {
  const candidates = [];
  for (let index = 0; index < boxes.length - 1; index += 1) {
    const leftBox = boxes[index];
    const rightBox = boxes[index + 1];
    // Dot pixels can touch the preceding digit and therefore be included in
    // its bounding box. Scan a short tail of that box as part of the gap while
    // rejecting tall strokes by the compact-blob checks below.
    const gapLeft = Math.max(
      leftBox.x0 + 1,
      leftBox.x1 - Math.round(leftBox.width * 0.18) + 1,
    );
    const gapRight = rightBox.x0 - 1;
    const gapWidth = gapRight - gapLeft + 1;
    if (gapWidth < 2) continue;
    const top = Math.max(
      leftBox.y0,
      Math.min(leftBox.y1, rightBox.y1) - Math.round((leftBox.y1 - leftBox.y0) * .28),
    );
    const bottom = Math.max(leftBox.y1, rightBox.y1);
    const verticalSpan = Math.max(1, bottom - top + 1);
    const columnDark = new Uint16Array(gapWidth);
    for (let y = top; y <= bottom; y += 1) {
      for (let x = gapLeft; x <= gapRight; x += 1) {
        const value = mask[y * width + x];
        columnDark[x - gapLeft] += value;
      }
    }
    const maximumDotHeight = Math.max(8, Math.ceil(verticalSpan * 0.45));
    const maximumDotWidth = Math.max(
      6,
      Math.round(Math.max(leftBox.width, rightBox.width) * 0.22),
    );
    const upperHalfEnd = top + Math.floor(verticalSpan * 0.5);
    const activeColumns = [];
    for (let column = 0; column < columnDark.length; column += 1) {
      let upperDark = 0;
      for (let y = top; y <= upperHalfEnd; y += 1) {
        upperDark += mask[y * width + gapLeft + column];
      }
      if (columnDark[column] > 0 && upperDark <= 1) {
        activeColumns.push(column);
      }
    }
    const compactBlobs = columnRuns(activeColumns, 1)
      .map(([start, end]) => {
        const width = end - start + 1;
        let dark = 0;
        let peakDark = 0;
        for (let column = start; column <= end; column += 1) {
          dark += columnDark[column];
          peakDark = Math.max(peakDark, columnDark[column]);
        }
        return {
          width,
          dark,
          peakDark,
          score: peakDark / Math.max(1, width),
        };
      })
      .filter((blob) => (
        blob.dark >= 6
        && blob.peakDark >= 4
        && blob.peakDark <= maximumDotHeight
        && blob.width <= maximumDotWidth
        && blob.score >= 0.12
      ))
      .sort((left, right) => (
        right.dark - left.dark
        || right.peakDark - left.peakDark
        || right.score - left.score
      ));
    const compactBlob = compactBlobs[0];
    if (compactBlob) {
      candidates.push({
        index: index + 1,
        ...compactBlob,
        gapWidth,
        verticalSpan,
      });
    }
  }
  return candidates.sort((left, right) => (
    right.dark - left.dark
    || right.peakDark - left.peakDark
    || right.score - left.score
  ));
}

export function detectDecimalIndex(mask, width, boxes) {
  return detectDecimalCandidates(mask, width, boxes)[0]?.index ?? null;
}

export function alignOversizedDigitBoxes(boxes, scale) {
  const minimumHeight = Math.round(60 * scale);
  const plausible = boxes.filter((box) => box.height >= minimumHeight);
  if (plausible.length < 3) return boxes;
  const sortedHeights = plausible
    .map((box) => box.height)
    .sort((left, right) => left - right);
  const medianHeight = sortedHeights[Math.floor(sortedHeights.length / 2)];
  const ordinary = plausible.filter((box) => (
    box.height >= medianHeight * 0.75
    && box.height <= medianHeight * 1.25
  ));
  if (ordinary.length < 2) return boxes;
  const sortedTops = ordinary.map((box) => box.y0).sort((left, right) => left - right);
  const sortedBottoms = ordinary.map((box) => box.y1).sort((left, right) => left - right);
  const medianTop = sortedTops[Math.floor(sortedTops.length / 2)];
  const medianBottom = sortedBottoms[Math.floor(sortedBottoms.length / 2)];
  return boxes.map((box) => {
    if (box.height <= medianHeight * 1.3) return box;
    return {
      ...box,
      y0: medianTop,
      y1: medianBottom,
      height: medianBottom - medianTop + 1,
    };
  });
}

export function removeInteriorNarrowArtifacts(boxes) {
  if (boxes.length < 3) return boxes;
  const wideWidths = boxes
    .map((box) => box.width)
    .filter((width) => width >= 35)
    .sort((left, right) => left - right);
  const medianWidth = wideWidths[Math.floor(wideWidths.length / 2)] || 0;
  if (!medianWidth) return boxes;
  return boxes.filter((box, index) => {
    if (index === 0
      || index === boxes.length - 1
      || box.width >= medianWidth * 0.4) {
      return true;
    }
    const leftGap = box.x0 - boxes[index - 1].x1;
    const rightGap = boxes[index + 1].x0 - box.x1;
    return leftGap > medianWidth * 0.12
      || rightGap > medianWidth * 0.12;
  });
}

export function includeAdjacentNarrowBoxes(boxes, candidates) {
  if (!boxes.length) return boxes;
  const bodyWidths = boxes
    .map((box) => box.width)
    .filter((width) => width >= 35)
    .sort((left, right) => left - right);
  const medianWidth = bodyWidths[Math.floor(bodyWidths.length / 2)] || 1;
  const medianHeight = [...boxes]
    .map((box) => box.height)
    .sort((left, right) => left - right)[Math.floor(boxes.length / 2)] || 1;
  const first = boxes[0];
  const last = boxes.at(-1);
  const adjacentNarrow = candidates.filter((box) => (
    box.width < medianWidth * 0.5
    && box.height >= medianHeight * 0.65
  ));
  const leading = [...adjacentNarrow]
    .reverse()
    .find((box) => (
      box.x1 < first.x0
      && first.x0 - box.x1 <= Math.max(3, Math.round(medianWidth * 1.3))
    ));
  const trailing = adjacentNarrow.find((box) => (
    box.x0 > last.x1
    && box.x0 - last.x1 <= Math.max(3, Math.round(medianWidth * 1.3))
  ));
  return [
    ...(leading ? [leading] : []),
    ...boxes,
    ...(trailing ? [trailing] : []),
  ];
}

export function trimLeadingDecorationBoxes(boxes) {
  let trimmed = [...boxes];
  while (trimmed.length > 7) {
    const widths = trimmed
      .map((box) => box.width)
      .filter((width) => width >= 35)
      .sort((left, right) => left - right);
    const medianWidth = widths[Math.floor(widths.length / 2)] || 1;
    const first = trimmed[0];
    const second = trimmed[1];
    const separatedDecoration = second
      && first.width < medianWidth * 0.85
      && second.x0 - first.x1 > medianWidth * 0.35;
    if (!separatedDecoration) break;
    trimmed = trimmed.slice(1);
  }
  return trimmed;
}

function splitMergedColumnRuns(runs, scale) {
  const plausibleWidths = runs
    .map(([start, end]) => end - start + 1)
    .filter((width) => (
      width >= Math.round(45 * scale)
      && width <= Math.round(125 * scale)
    ))
    .sort((left, right) => left - right);
  const medianWidth = plausibleWidths[Math.floor(plausibleWidths.length / 2)];
  if (!medianWidth) return runs;
  return runs.flatMap(([start, end]) => {
    const width = end - start + 1;
    const digitCount = Math.round(width / medianWidth);
    if (digitCount < 2 || width < medianWidth * 1.45) {
      return [[start, end]];
    }
    return Array.from({ length: digitCount }, (_, index) => {
      const sliceStart = start + Math.floor((width * index) / digitCount);
      const sliceEnd = index === digitCount - 1
        ? end
        : start + Math.floor((width * (index + 1)) / digitCount) - 1;
      return [sliceStart, sliceEnd];
    });
  });
}

function coalesceNarrowFragmentRuns(runs, scale) {
  const plausibleWidths = runs
    .map(([start, end]) => end - start + 1)
    .filter((width) => (
      width >= Math.round(35 * scale)
      && width <= Math.round(125 * scale)
    ))
    .sort((left, right) => left - right);
  const medianWidth = plausibleWidths[Math.floor(plausibleWidths.length / 2)];
  if (!medianWidth) return runs;
  const merged = [];
  for (const run of runs) {
    const width = run[1] - run[0] + 1;
    const previous = merged.at(-1);
    const narrow = width < medianWidth * 0.35;
    const closeToPrevious = previous
      && run[0] - previous[1] <= Math.max(2, Math.round(medianWidth * 0.15));
    const combinedWidth = previous
      ? run[1] - previous[0] + 1
      : Number.POSITIVE_INFINITY;
    if (narrow
      && closeToPrevious
      && combinedWidth <= medianWidth * 1.4) {
      previous[1] = run[1];
    } else {
      merged.push([...run]);
    }
  }
  return merged;
}

function segmentSharpness(details, thresholds) {
  if (!details.length) return 0;
  return details.reduce((sum, detail) => (
    sum + (detail.segmentScores || []).reduce((inner, score, index) => (
      inner + Math.min(1, Math.abs(score - thresholds[index]) / 0.08)
    ), 0) / thresholds.length
  ), 0) / details.length;
}

function recognizeSevenSegment(
  image,
  {
    allowLeadingNarrowDigit = false,
    polarity = 'auto',
    expandLightBand = true,
  } = {},
) {
  const { width, height, gray } = image;
  const scale = width / 1230;
  const recognizedCandidates = [];
  const polarityMasks = [];
  if (polarity !== 'light-on-dark') {
    for (const threshold of [90, 100, 108]) {
      polarityMasks.push({
        polarity: 'dark-on-light',
        threshold,
        mask: Uint8Array.from(gray, (value) => Number(value < threshold)),
      });
    }
  }
  if (polarity !== 'dark-on-light') {
    for (const threshold of [170, 190]) {
      polarityMasks.push({
        polarity: 'light-on-dark',
        threshold,
        mask: Uint8Array.from(gray, (value) => Number(value > threshold)),
      });
    }
  }
  for (const { polarity, threshold, mask } of polarityMasks) {
    let band = rowBand(mask, width, height);
    if (!band) continue;
    if (polarity === 'light-on-dark'
      && expandLightBand
      && band[1] - band[0] + 1 < height * 0.75) {
      const wideBand = rowBand(
        mask,
        width,
        height,
        0.45,
        Math.round(height * 0.66),
      );
      if (wideBand
        && wideBand[1] - wideBand[0] > band[1] - band[0]) {
        band = wideBand;
      }
    }
    const scanY0 = polarity === 'light-on-dark' && expandLightBand
      ? Math.round(height * 0.35)
      : band[0];
    const scanSpan = polarity === 'light-on-dark' && expandLightBand
      ? Math.round(height * 0.58)
      : Math.max(
        Math.round(190 * scale * (scale < 0.9 ? 1.35 : 1)),
        band[1] - band[0] + 8,
      );
    const scanY1 = Math.min(height, scanY0 + scanSpan);
    const projection = new Uint16Array(width);
    for (let y = scanY0; y < scanY1; y += 1) {
      for (let x = 0; x < width; x += 1) {
        projection[x] += mask[y * width + x];
      }
    }
    const active = [];
    const minProjection = Math.max(5, Math.round(8 * scale));
    for (let x = 0; x < width; x += 1) {
      if (projection[x] > minProjection) active.push(x);
    }
    const projectionRuns = columnRuns(active, Math.max(2, Math.round(2 * scale)));
    const coalescedRuns = coalesceNarrowFragmentRuns(projectionRuns, scale);
    const runs = polarity === 'light-on-dark' && expandLightBand
      ? splitMergedColumnRuns(
        coalescedRuns,
        scale,
      )
      : coalescedRuns;
    const allBoxes = [];
    for (const [x0, x1] of runs) {
      if (x0 < Math.round(40 * scale) || x1 >= Math.round(1100 * scale)) continue;
      let top = scanY1;
      let bottom = scanY0;
      for (let y = scanY0; y < scanY1; y += 1) {
        let dark = 0;
        for (let x = x0; x <= x1; x += 1) {
          dark += mask[y * width + x];
        }
        if (dark > 2) {
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
      }
      const boxHeight = bottom - top + 1;
      const boxWidth = x1 - x0 + 1;
      if (boxHeight < Math.round(60 * scale) || boxWidth < Math.round(7 * scale)) continue;
      allBoxes.push({ x0, x1, y0: top, y1: bottom, width: boxWidth, height: boxHeight });
    }
    const alignedCandidates = (
      polarity === 'light-on-dark' && expandLightBand
        ? [...allBoxes]
        : alignOversizedDigitBoxes(allBoxes, scale)
    ).sort((left, right) => left.x0 - right.x0);
    const alignedBoxes = polarity === 'light-on-dark' && expandLightBand
      ? removeInteriorNarrowArtifacts(alignedCandidates)
      : alignedCandidates;
    allBoxes.length = 0;
    allBoxes.push(...alignedBoxes);
    let boxes = allBoxes.filter((box) => box.x0 >= Math.round(150 * scale));
    if (allowLeadingNarrowDigit && boxes.length) {
      const firstBodyBox = boxes[0];
      const bodyHeights = boxes.map((box) => box.height).sort((left, right) => left - right);
      const medianHeight = bodyHeights[Math.floor(bodyHeights.length / 2)] || 1;
      const leadingBox = [...allBoxes]
        .reverse()
        .find((box) => (
          box.x1 < firstBodyBox.x0
          && box.x0 >= Math.round(40 * scale)
          && box.height >= medianHeight * 0.72
          && (box.width < Math.round(35 * scale)
            || box.width >= Math.round(45 * scale))
          && firstBodyBox.x0 - box.x1 <= Math.round(220 * scale)
        ));
      if (leadingBox) boxes = [leadingBox, ...boxes];
    } else if (!allowLeadingNarrowDigit && boxes.length) {
      // A right-aligned five-digit value can start just inside the left guard.
      // Recover one matching wide glyph without admitting small status icons.
      const firstBodyBox = boxes[0];
      const bodyHeights = boxes.map((box) => box.height).sort((left, right) => left - right);
      const medianHeight = bodyHeights[Math.floor(bodyHeights.length / 2)] || 1;
      const bodyWidths = boxes
        .map((box) => box.width)
        .filter((value) => value >= Math.round(35 * scale))
        .sort((left, right) => left - right);
      const medianWidth = bodyWidths[Math.floor(bodyWidths.length / 2)] || 1;
      const leadingBox = [...allBoxes].reverse().find((box) => (
        box.x1 < firstBodyBox.x0
        && box.height >= medianHeight * 0.72
        && box.width >= medianWidth * 0.55
        && box.width <= medianWidth * 1.45
        && firstBodyBox.x0 - box.x1 <= medianWidth * 1.8
      ));
      if (leadingBox) boxes = [leadingBox, ...boxes];
    }
    const clusters = [];
    for (const box of boxes) {
      const current = clusters.at(-1);
      const clusterGap = polarity === 'light-on-dark'
        ? 40
        : (allowLeadingNarrowDigit ? 150 : 100);
      if (current && box.x0 - current.at(-1).x1 <= Math.round(clusterGap * scale)) {
        current.push(box);
      } else {
        clusters.push([box]);
      }
    }
    boxes = clusters.sort((left, right) => (
      right.length - left.length
      || (right.at(-1).x1 - right[0].x0) - (left.at(-1).x1 - left[0].x0)
    ))[0] || [];
    boxes = trimLeadingDecorationBoxes(boxes);
    boxes = includeAdjacentNarrowBoxes(boxes, allBoxes);
    if (allowLeadingNarrowDigit) {
      const firstWideIndex = boxes.findIndex(
        (box) => box.width >= Math.round(35 * scale),
      );
      if (firstWideIndex > 0) {
        boxes = [
          boxes[firstWideIndex - 1],
          ...boxes.slice(firstWideIndex),
        ];
      }
    }
    if (boxes.length < 5 || boxes.length > 8) continue;
    const wideWidths = boxes.map((box) => box.width).filter((value) => value > 35 * scale);
    const medianWidth = wideWidths.sort((left, right) => left - right)[Math.floor(wideWidths.length / 2)] || 1;
    const digits = [];
    const confidences = [];
    const details = [];
    for (const box of boxes) {
      const classified = classifyDigit(
        mask,
        width,
        box,
        box.width < medianWidth * 0.72,
        polarity === 'light-on-dark',
      );
      if (classified.digit === null) {
        digits.length = 0;
        break;
      }
      digits.push(classified.digit);
      confidences.push(classified.confidence);
      details.push({
        digit: classified.digit,
        x: box.x0,
        width: box.width,
        height: box.height,
        segmentScores: classified.segmentScores,
      });
    }
    if (digits.length >= 5) {
      const decimalVotes = new Map();
      for (const candidateMask of polarityMasks) {
        if (candidateMask.polarity !== polarity) continue;
        for (const candidate of detectDecimalCandidates(
          candidateMask.mask,
          width,
          boxes,
        )) {
          const aggregate = decimalVotes.get(candidate.index) || {
            index: candidate.index,
            votes: 0,
            dark: 0,
            peakDark: 0,
          };
          aggregate.votes += 1;
          aggregate.dark += candidate.dark;
          aggregate.peakDark += candidate.peakDark;
          decimalVotes.set(candidate.index, aggregate);
        }
      }
      const decimalIndex = [...decimalVotes.values()]
        .sort((left, right) => (
          right.votes - left.votes
          || right.dark - left.dark
          || right.peakDark - left.peakDark
        ))[0]?.index ?? null;
      const digitsText = digits.join('');
      const text = decimalIndex
        ? `${digitsText.slice(0, decimalIndex)}.${digitsText.slice(decimalIndex)}`
        : digitsText;
      const candidate = {
        text,
        method: 'seven-segment-template',
        confidence: confidences.reduce((sum, value) => sum + value, 0) / confidences.length,
        segmentSharpness: segmentSharpness(
          details,
          polarity === 'light-on-dark'
            ? OUTLINED_SEGMENT_THRESHOLDS
            : SEGMENT_THRESHOLDS,
        ),
        digits: details,
        decimalIndex,
        decimalCandidates: [...decimalVotes.values()],
        polarity,
        threshold,
        edgeClipped: boxes.some((box) => (
          box.y0 <= 2 || box.y1 >= height - 2
        )),
      };
      if (polarity === 'dark-on-light') return candidate;
      recognizedCandidates.push(candidate);
    }
  }
  const ranked = [...recognizedCandidates].sort((left, right) => (
    right.confidence - left.confidence
    || right.segmentSharpness - left.segmentSharpness
    || right.threshold - left.threshold
  ))[0];
  if (!ranked) return null;
  return {
    ...ranked,
    alternatives: recognizedCandidates.map((candidate) => ({
      text: candidate.text,
      confidence: candidate.confidence,
      segmentSharpness: candidate.segmentSharpness,
      threshold: candidate.threshold,
      digits: candidate.digits,
      decimalIndex: candidate.decimalIndex,
    })),
  };
}

function recognizeUnloadedDisplay(image, { polarity = 'auto' } = {}) {
  const { width, height, gray } = image;
  const scale = width / 1230;
  const polarityMasks = [];
  if (polarity !== 'light-on-dark') {
    for (const threshold of [92, 104, 116]) {
      polarityMasks.push(
        Uint8Array.from(gray, (value) => Number(value < threshold)),
      );
    }
  }
  if (polarity !== 'dark-on-light') {
    for (const threshold of [150, 170, 190]) {
      polarityMasks.push(
        Uint8Array.from(gray, (value) => Number(value > threshold)),
      );
    }
  }
  for (const mask of polarityMasks) {
    const band = rowBand(mask, width, height);
    if (!band) continue;
    const scanY0 = band[0];
    const scanSpan = Math.round(190 * scale * (scale < 0.9 ? 1.35 : 1));
    const scanY1 = Math.min(height, scanY0 + scanSpan);
    const projection = new Uint16Array(width);
    for (let y = scanY0; y < scanY1; y += 1) {
      for (let x = 0; x < width; x += 1) projection[x] += mask[y * width + x];
    }
    const active = [];
    const minProjection = Math.max(5, Math.round(8 * scale));
    for (let x = 0; x < width; x += 1) {
      if (projection[x] > minProjection) active.push(x);
    }
    let boxes = [];
    for (const [x0, x1] of columnRuns(active, Math.max(2, Math.round(2 * scale)))) {
      if (x0 < Math.round(40 * scale) || x1 >= Math.round(1100 * scale)) continue;
      let top = scanY1;
      let bottom = scanY0;
      for (let y = scanY0; y < scanY1; y += 1) {
        let dark = 0;
        for (let x = x0; x <= x1; x += 1) dark += mask[y * width + x];
        if (dark > 2) {
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
      }
      const boxHeight = bottom - top + 1;
      const boxWidth = x1 - x0 + 1;
      if (boxHeight < Math.round(60 * scale) || boxWidth < Math.round(7 * scale)) continue;
      boxes.push({ x0, x1, y0: top, y1: bottom, width: boxWidth, height: boxHeight });
    }
    boxes.sort((left, right) => left.x0 - right.x0);

    // The decimal-only display "0.0" intentionally fails full OCR, so detect
    // a compact zero-only cluster as unloaded evidence separately.
    const clusters = [];
    for (const box of boxes) {
      const current = clusters.at(-1);
      if (current && box.x0 - current.at(-1).x1 <= Math.round(100 * scale)) {
        current.push(box);
      } else {
        clusters.push([box]);
      }
    }
    boxes = clusters.sort((left, right) => right.length - left.length)[0] || [];
    if (boxes.length < 2 || boxes.length > 4) continue;
    const wideWidths = boxes
      .map((box) => box.width)
      .filter((value) => value >= Math.round(35 * scale))
      .sort((left, right) => left - right);
    const medianWidth = wideWidths[Math.floor(wideWidths.length / 2)] || 1;
    const zeros = boxes.every((box) => (
      classifyDigit(
        mask,
        width,
        box,
        box.width < medianWidth * 0.72,
        polarity === 'light-on-dark',
      ).digit === 0
    ));
    if (zeros) return true;
  }
  return false;
}

export function recognizeSevenSegmentFrame(jpegBuffer, options = {}) {
  return recognizeSevenSegment(decodeJpeg(jpegBuffer), options);
}

export async function locateDisplayRegion({
  ffmpegPath,
  filePath,
  media,
  devices,
  config = {},
}) {
  if (config.displayRegion) {
    return {
      region: normalizeRegion(config.displayRegion),
      source: 'configured',
      confidence: 1,
      matches: 0
    };
  }
  const workDir = mkdtempSync(join(tmpdir(), 'tianping-display-locate-'));
  try {
    const result = await autoLocateDisplayRegion({
      ffmpegPath,
      filePath,
      media,
      workDir,
      devices,
      debug: config.debugOcr === true,
      probeFractions: [0.25, 0.5, 0.75],
      preferPrior: true,
    });
    return result ? {
      region: result.region,
      source: 'automatic-candidate-search',
      confidence: result.confidence,
      matches: result.matches,
      polarity: result.polarity,
      candidates: result.candidates
    } : null;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function inferReadout(
  text,
  devices,
  ocrConfidence = 0,
  ocrMethod = 'tesseract',
  ocrDetails = null,
  preferredDeviceId = null,
  expectedPoint = null,
) {
  const cleaned = normalizeDigits(text);
  const observedNumbers = [...cleaned.matchAll(/(\d+(?:\.\d+)?)\s*(MG|G)?/g)]
    .map((match) => ({
      numberText: match[1],
      explicitUnit: match[2] === 'MG' ? 'mg' : match[2] === 'G' ? 'g' : null,
    }));
  if (!observedNumbers.length) return null;

  const candidates = [];
  for (const device of devices) {
    const points = Array.isArray(device.points) ? device.points : [];
    for (let point = 0; point < points.length; point += 1) {
      const nominal = Number(points[point]);
      if (!Number.isFinite(nominal) || nominal <= 0) continue;
      const range = Number(device.ranges) === 2
        ? (Number(device.pointRange?.[point]) === 2 ? 2 : (point === 0 ? 1 : 2))
        : 1;
      const dGram = Number(range === 2 ? device.range2?.d : device.range1?.d) / 1000;
      const decimals = Number.isFinite(dGram) && dGram > 0
        ? Math.max(0, Math.min(8, Math.ceil(-Math.log10(dGram) - 1e-9)))
        : 4;

      for (const observation of observedNumbers) {
        const numberVariants = ocrMethod === 'seven-segment-template'
          && !observation.explicitUnit
          ? sevenSegmentDecimalVariants(observation.numberText)
          : [{
            numberText: observation.numberText,
            decimalShift: 0,
          }];
        const displayUnits = observation.explicitUnit
          ? [observation.explicitUnit]
          : ['g', 'mg'];
        for (const displayUnit of displayUnits) {
          const factor = displayUnit === 'mg' ? 1000 : 1;
          const displayNominal = nominal * factor;
          const integerDigits = String(Math.trunc(displayNominal)).length;
          const displayDecimals = displayUnit === 'mg'
            ? Math.max(1, decimals - 3)
            : decimals;
          for (const variant of numberVariants) {
            let parsed = null;
            let reconstructed = variant.numberText;
            let digitFitPenalty = variant.decimalShift;
            if (variant.numberText.includes('.')) {
              parsed = Number(variant.numberText);
            } else {
              const digits = variant.numberText;
              if (digits.length <= integerDigits) continue;
              const availableDecimals = digits.length - integerDigits;
              digitFitPenalty += Math.max(0, displayDecimals - availableDecimals);
              const significantDigits = digits.slice(
                0,
                integerDigits + Math.max(1, Math.min(displayDecimals, availableDecimals)),
              );
              const fractionalDigits = significantDigits.slice(integerDigits);
              if (fractionalDigits.length === 1 && fractionalDigits === '0') continue;
              reconstructed =
                `${significantDigits.slice(0, integerDigits)}.${fractionalDigits}`;
              parsed = Number(reconstructed);
            }
            if (!Number.isFinite(parsed)) continue;
            const valueInGrams = parsed / factor;
            const relativeError = Math.abs(valueInGrams - nominal) / nominal;
            const stateAssisted = relativeError > MAX_RELATIVE_ERROR
              && Number.isInteger(expectedPoint)
              && point === expectedPoint
              && ocrMethod === 'seven-segment-template'
              && Number(ocrConfidence) >= MIN_SEGMENT_CONFIDENCE
              && relativeError <= MAX_STATE_ASSISTED_RELATIVE_ERROR;
            if (relativeError > MAX_RELATIVE_ERROR && !stateAssisted) continue;
            const rounded = Number(valueInGrams.toFixed(decimals));
            candidates.push({
              device,
              deviceId: device.id,
              point,
              range,
              value: rounded,
              displayValue: parsed,
              displayUnit,
              displayText: `${reconstructed} ${displayUnit}`,
              unitSource: observation.explicitUnit ? 'explicit' : 'inferred',
              digitFitPenalty,
              relativeError,
              confidence: Math.max(0, Math.min(1, Number(ocrConfidence) || 0)),
              ocrMethod,
              ocrDetails,
              decimals,
              associationSource: stateAssisted ? 'established-sequence-state' : 'nominal-point',
            });
          }
        }
      }
    }
  }
  if (!candidates.length) return null;
  let preferred = preferredDeviceId
    ? candidates.filter((candidate) => candidate.deviceId === preferredDeviceId)
    : candidates;
  if (!preferred.length) preferred = candidates;
  if (preferred.length) {
    const ranked = preferred.sort((left, right) => {
      const unitDifference = Number(right.unitSource === 'explicit')
        - Number(left.unitSource === 'explicit');
      if (unitDifference) return unitDifference;
      const fitDifference = left.digitFitPenalty - right.digitFitPenalty;
      if (fitDifference) return fitDifference;
      const errorDifference = left.relativeError - right.relativeError;
      if (Math.abs(errorDifference) > 1e-12) return errorDifference;
      return Number(right.confidence) - Number(left.confidence);
    });
    let best = ranked[0];
    const rawPoint = best.point;
    const initialAmbiguityLimit = Math.max(
      Number(best.relativeError) * 3,
      0.00005,
    );
    const initialAmbiguousPoints = [...new Set(
      ranked
        .filter((candidate) => (
          candidate.point !== best.point
          && candidate.unitSource === best.unitSource
          && Number(candidate.relativeError) <= initialAmbiguityLimit
        ))
        .map((candidate) => candidate.point),
    )];
    let resolvedByExpectedPoint = false;
    if (Number.isInteger(expectedPoint)
      && initialAmbiguousPoints.includes(expectedPoint)) {
      const expectedCandidate = ranked.find((candidate) => (
        candidate.point === expectedPoint
        && candidate.unitSource === best.unitSource
        && Number(candidate.relativeError)
          <= Math.max(Number(best.relativeError) * 4, 0.00005)
      ));
      if (expectedCandidate) {
        resolvedByExpectedPoint = initialAmbiguousPoints.length > 0;
        best = expectedCandidate;
      }
    }
    const ambiguityLimit = Math.max(Number(best.relativeError) * 3, 0.00005);
    const ambiguousPoints = [...new Set(
      ranked
        .filter((candidate) => (
          candidate.point !== best.point
          && candidate.unitSource === best.unitSource
          && Number(candidate.relativeError) <= ambiguityLimit
        ))
        .map((candidate) => candidate.point),
    )];
    return {
      ...best,
      rawPoint,
      ambiguous: ambiguousPoints.length > 0 && !resolvedByExpectedPoint,
      ambiguousPoints,
      ambiguityResolvedBySequence: resolvedByExpectedPoint,
    };
  }
  return candidates.sort((left, right) => {
    const errorDifference = left.relativeError - right.relativeError;
    if (Math.abs(errorDifference) > 1e-12) return errorDifference;
    return Number(right.confidence) - Number(left.confidence);
  })[0];
}

function resultText(result) {
  return result?.data?.text?.trim() || '';
}

function resultConfidence(result) {
  const words = result?.data?.words || [];
  const wordConfidence = words
    .map((word) => Number(word.confidence))
    .filter((value) => Number.isFinite(value));
  if (wordConfidence.length) {
    return wordConfidence.reduce((sum, value) => sum + value, 0) / wordConfidence.length / 100;
  }
  return Math.max(0, Number(result?.data?.confidence) || 0) / 100;
}

export function groupObservationSamples(
  samples,
  { minimumSamples = MIN_STABLE_SECONDS } = {},
) {
  const groups = [];
  let current = null;

  for (const sample of samples) {
    if (!sample) {
      if (current && sample === null) current.gap += 1;
      if (current && current.gap > 2) {
        groups.push(current);
        current = null;
      }
      continue;
    }
    const compatible = current
      && current.point === sample.point
      && current.deviceId === sample.deviceId;
    if (!compatible) {
      if (current) groups.push(current);
      current = {
        point: sample.point,
        deviceId: sample.deviceId,
        range: sample.range,
        nominal: sample.device.points[sample.point],
        decimals: sample.decimals,
        start: sample.second,
        end: sample.second,
        gap: 0,
        values: [sample.value],
        seconds: [sample.second],
        texts: [sample.displayText],
        confidences: [sample.confidence],
        methods: [sample.ocrMethod],
        details: [sample.ocrDetails],
      };
    } else {
      current.end = sample.second;
      current.gap = 0;
      current.values.push(sample.value);
      current.seconds.push(sample.second);
      current.texts.push(sample.displayText);
      current.confidences.push(sample.confidence);
      current.methods.push(sample.ocrMethod);
      current.details.push(sample.ocrDetails);
    }
  }
  if (current) groups.push(current);
  return groups.filter((group) => group.values.length >= minimumSamples);
}

export function stableObservationWindow(group) {
  const dGram = 10 ** -group.decimals;
  let best = null;
  for (let start = 0; start < group.values.length; start += 1) {
    let min = group.values[start];
    let max = group.values[start];
    for (let end = start; end < group.values.length; end += 1) {
      min = Math.min(min, group.values[end]);
      max = Math.max(max, group.values[end]);
      if (max - min > dGram + 1e-12) break;
      const duration = group.seconds[end] - group.seconds[start] + 1;
      let largestGap = 0;
      for (let index = start + 1; index <= end; index += 1) {
        largestGap = Math.max(
          largestGap,
          group.seconds[index] - group.seconds[index - 1],
        );
      }
      if (duration >= MIN_STABLE_SECONDS
        && largestGap <= 3
        && (!best || duration > group.seconds[best.end] - group.seconds[best.start] + 1)) {
        best = { start, end };
      }
    }
  }
  return best;
}

function groupToReading(group) {
  const window = stableObservationWindow(group);
  const sourceStart = window?.start ?? 0;
  const sourceEnd = window?.end ?? group.values.length - 1;
  const values = group.values.slice(sourceStart, sourceEnd + 1);
  const texts = group.texts.slice(sourceStart, sourceEnd + 1);
  const confidences = group.confidences.slice(sourceStart, sourceEnd + 1);
  const latestIndex = sourceEnd;
  const stableSpan = window
    ? group.seconds[sourceEnd] - group.seconds[sourceStart] + 1
    : 0;
  const totalSpan = group.end - group.start + 1;
  const stableCoverage = totalSpan ? stableSpan / totalSpan : 0;
  const stable = Boolean(window)
    && stableSpan >= MIN_STABLE_SECONDS
    && stableCoverage >= MIN_STABLE_COVERAGE;
  return {
    deviceId: group.deviceId,
    point: group.point,
    value: group.values[latestIndex],
    decimals: group.decimals,
    range: group.range,
    unit: 'g',
    off: group.start + latestIndex,
    segmentStart: group.start + sourceStart,
    segmentEnd: group.start + sourceEnd,
    stable,
    confidence: Math.max(
      0,
      Math.min(1, confidences.reduce((sum, value) => sum + Number(value || 0), 0)
        / Math.max(1, confidences.length)),
    ),
    recognizedText: texts.at(-1),
    ocrMethod: group.methods[latestIndex],
    ocrDetails: group.details[latestIndex],
    sampleCount: values.length,
    observedMin: Math.min(...values),
    observedMax: Math.max(...values),
    observedStart: group.start,
    observedEnd: group.end,
  };
}

function readingBoundary(reading, edge) {
  const fallback = Number(reading?.off);
  const value = Number(
    edge === 'start'
      ? (reading?.observedStart ?? reading?.segmentStart ?? fallback)
      : (reading?.observedEnd ?? reading?.segmentEnd ?? fallback),
  );
  return Number.isFinite(value) ? value : fallback;
}

function readingGap(left, right) {
  return Math.max(
    0,
    readingBoundary(right, 'start') - readingBoundary(left, 'end'),
  );
}

function readingDuration(reading) {
  return Math.max(
    0,
    readingBoundary(reading, 'end') - readingBoundary(reading, 'start'),
  );
}

function readingWindows(reading) {
  if (Array.isArray(reading?.mergedWindows) && reading.mergedWindows.length) {
    return reading.mergedWindows;
  }
  return [{
    start: reading?.segmentStart ?? reading?.off,
    end: reading?.segmentEnd ?? reading?.off,
    value: reading?.value,
    stable: reading?.stable === true,
  }];
}

function mergeRelatedReadings(left, right) {
  const chosen = right.stable === true
    ? right
    : (left.stable === true ? left : right);
  const mergedWindows = [...readingWindows(left), ...readingWindows(right)];
  const leftCount = Math.max(1, Number(left.sampleCount) || 1);
  const rightCount = Math.max(1, Number(right.sampleCount) || 1);
  return {
    ...chosen,
    stable: left.stable === true || right.stable === true,
    confidence: (
      Number(left.confidence || 0) * leftCount
      + Number(right.confidence || 0) * rightCount
    ) / (leftCount + rightCount),
    sampleCount: leftCount + rightCount,
    observedMin: Math.min(Number(left.observedMin), Number(right.observedMin)),
    observedMax: Math.max(Number(left.observedMax), Number(right.observedMax)),
    observedStart: Math.min(
      readingBoundary(left, 'start'),
      readingBoundary(right, 'start'),
    ),
    observedEnd: Math.max(
      readingBoundary(left, 'end'),
      readingBoundary(right, 'end'),
    ),
    mergedWindowCount: readingWindows(left).length + readingWindows(right).length,
    mergedWindows,
    consolidationReason: 'same-weighing-plateau-merge',
  };
}

/**
 * 一段实际称重可能包含多个短暂稳定平台。仅在时间接近且漂移不超过 20d 时
 * 合并同点平台；真正重新加载砝码通常会产生更长的取放间隔，因而仍保留为独立段。
 */
export function consolidateWeighingReadings(readings, options = {}) {
  const mergeGapSeconds = Number(options.mergeGapSeconds)
    || MAX_PLATEAU_MERGE_GAP_SECONDS;
  const maxDriftD = Number(options.maxDriftD) || MAX_SAME_WEIGHING_DRIFT_D;
  const transientMaxSeconds = Number(options.transientMaxSeconds)
    || MAX_TRANSIENT_SEGMENT_SECONDS;
  const neighborGapSeconds = Number(options.neighborGapSeconds)
    || TRANSIENT_NEIGHBOR_GAP_SECONDS;
  const unloadedSeconds = [...new Set(
    (Array.isArray(options.unloadedSeconds) ? options.unloadedSeconds : [])
      .map(Number)
      .filter(Number.isFinite),
  )].sort((left, right) => left - right);
  const lowConfidenceReadings = [];
  const trustedReadings = [];
  for (const reading of readings) {
    const confidence = Number(reading?.confidence);
    if (Number.isFinite(confidence) && confidence >= MIN_FORMAL_READING_CONFIDENCE) {
      trustedReadings.push(reading);
    } else {
      lowConfidenceReadings.push({
        ...reading,
        discardReason: 'low-confidence',
        requiredConfidence: MIN_FORMAL_READING_CONFIDENCE,
      });
    }
  }
  const ordered = trustedReadings.sort(
    (left, right) => readingBoundary(left, 'start') - readingBoundary(right, 'start'),
  );
  const kept = [];
  const discardedTransientReadings = [];
  const discardedUnstableCandidates = [];

  for (let index = 0; index < ordered.length; index += 1) {
    const current = ordered[index];
    const previous = ordered[index - 1];
    const next = ordered[index + 1];
    const currentStart = readingBoundary(current, 'start');
    const currentEnd = readingBoundary(current, 'end');
    const nearbyStableSamePoint = current.stable !== true && ordered.some(
      (neighbor, neighborIndex) => (
        neighborIndex !== index
        && neighbor.stable === true
        && neighbor.point === current.point
        && neighbor.deviceId === current.deviceId
        && readingGap(current, neighbor) <= neighborGapSeconds
        && readingGap(neighbor, current) <= neighborGapSeconds
      ),
    );
    if (nearbyStableSamePoint) {
      discardedUnstableCandidates.push({
        ...current,
        discardReason: 'unstable-neighbor-of-stable-window',
        previousGapSeconds: previous ? readingGap(previous, current) : null,
        nextGapSeconds: next ? readingGap(current, next) : null,
      });
      continue;
    }
    const localSupport = [0, 0, 0];
    for (let neighborIndex = 0; neighborIndex < ordered.length; neighborIndex += 1) {
      if (neighborIndex === index) continue;
      const neighbor = ordered[neighborIndex];
      const neighborStart = readingBoundary(neighbor, 'start');
      const neighborEnd = readingBoundary(neighbor, 'end');
      const nearby = neighborEnd >= currentStart - neighborGapSeconds
        && neighborStart <= currentEnd + neighborGapSeconds;
      if (nearby && Number.isInteger(neighbor.point)) {
        localSupport[neighbor.point] += Math.max(1, Number(neighbor.sampleCount) || 1);
      }
    }
    const competingSupport = localSupport.reduce(
      (maximum, count, point) => point === current.point ? maximum : Math.max(maximum, count),
      0,
    );
    const transientCrossPoint = readingDuration(current) <= transientMaxSeconds
      && localSupport[current.point] === 0
      && competingSupport >= Math.max(3, Number(current.sampleCount) || 1);
    if (transientCrossPoint) {
      discardedTransientReadings.push({
        ...current,
        discardReason: 'transient-cross-point-island',
        previousGapSeconds: previous ? readingGap(previous, current) : null,
        nextGapSeconds: next ? readingGap(current, next) : null,
        localSupport,
      });
      continue;
    }
    kept.push(current);
  }

  const mergedReadings = [];
  const mergedSameWeighingWindows = [];
  const unloadedSeparations = [];
  for (const reading of kept) {
    const previous = mergedReadings.at(-1);
    const driftLimit = 10 ** -Number(reading.decimals) * maxDriftD + 1e-12;
    const gapSeconds = previous ? readingGap(previous, reading) : Number.POSITIVE_INFINITY;
    const bridgedByDiscardedTransient = Boolean(previous && discardedTransientReadings.some(
      (discarded) => (
        readingBoundary(discarded, 'start') >= readingBoundary(previous, 'end')
        && readingBoundary(discarded, 'end') <= readingBoundary(reading, 'start')
      ),
    ));
    const gapLimit = bridgedByDiscardedTransient
      ? Math.max(mergeGapSeconds, neighborGapSeconds)
      : mergeGapSeconds;
    const closeSamePoint = previous
      && previous.point === reading.point
      && previous.deviceId === reading.deviceId
      && previous.range === reading.range
      && gapSeconds <= gapLimit
      && Math.abs(Number(previous.value) - Number(reading.value)) <= driftLimit;
    const separationStart = previous ? readingBoundary(previous, 'end') : 0;
    const separationEnd = readingBoundary(reading, 'start');
    const unloadedEvidence = closeSamePoint
      ? unloadedSeconds.filter((second) => (
        second > separationStart && second < separationEnd
      ))
      : [];
    const splitAtUnload = unloadedEvidence.length >= MIN_UNLOADED_SEPARATOR_SECONDS;
    const sameWeighing = closeSamePoint && !splitAtUnload;
    if (splitAtUnload) {
      unloadedSeparations.push({
        point: reading.point,
        gapSeconds: readingGap(previous, reading),
        unloadedSeconds: unloadedEvidence,
      });
    }
    if (!sameWeighing) {
      mergedReadings.push(reading);
      continue;
    }
    mergedSameWeighingWindows.push({
      point: reading.point,
      gapSeconds: readingGap(previous, reading),
      fromValue: previous.value,
      toValue: reading.value,
      fromStart: previous.observedStart,
      fromEnd: previous.observedEnd,
      toStart: reading.observedStart,
      toEnd: reading.observedEnd,
    });
    mergedReadings[mergedReadings.length - 1] = mergeRelatedReadings(previous, reading);
  }

  return {
    readings: mergedReadings,
    corrections: {
      mergedSameWeighingWindows,
      discardedTransientReadings,
      discardedUnstableCandidates,
      unloadedSeparations,
      lowConfidenceReadings,
    },
  };
}

function scoreDeviceReadings(readings) {
  if (!readings.length) return Number.NEGATIVE_INFINITY;
  const pointCounts = [0, 0, 0];
  for (const reading of readings) pointCounts[reading.point] += 1;
  const coveredPoints = pointCounts.filter((count) => count > 0).length;
  const completePoints = pointCounts.filter((count) => count >= 3).length;
  const canonicalCoverage = pointCounts.reduce((sum, count) => sum + Math.min(count, 3), 0);
  const stableCount = readings.filter((reading) => reading.stable).length;
  const extraPenalty = Math.max(0, readings.length - 12);
  const confidence = readings.reduce(
    (sum, reading) => sum + Number(reading.confidence || 0),
    0,
  ) / readings.length;
  return coveredPoints * 1_000_000
    + completePoints * 100_000
    + canonicalCoverage * 1_000
    + stableCount * 100
    + confidence * 10
    - extraPenalty;
}

function summarizeAnalysisEvidence(analysis) {
  if (!analysis) return null;
  const pointCounts = [0, 0, 0];
  const stablePointCounts = [0, 0, 0];
  for (const reading of analysis.readings) {
    pointCounts[reading.point] += 1;
    if (reading.stable === true) stablePointCounts[reading.point] += 1;
  }
  return {
    deviceId: analysis.device.id,
    source: analysis.observationSource,
    score: analysis.score,
    readingCount: analysis.readings.length,
    stableReadingCount: stablePointCounts.reduce((sum, count) => sum + count, 0),
    coveredPoints: pointCounts.filter((count) => count > 0).length,
    stableCoveredPoints: stablePointCounts.filter((count) => count > 0).length,
    completeStablePoints: stablePointCounts.filter((count) => count >= 3).length,
  };
}

/**
 * A different device may be inferred from noisy digit substitutions even when
 * the card device is already corroborated. Only escalate a conflict when the
 * alternative has stable evidence across multiple nominal points and the card
 * device is not corroborated by at least three stable readings.
 */
export function shouldReportDeviceIdentityConflict(
  cardEvidence,
  alternativeEvidence,
) {
  if (!alternativeEvidence
    || alternativeEvidence.stableCoveredPoints < 2
    || alternativeEvidence.stableReadingCount < 2) {
    return false;
  }
  if (!cardEvidence) return true;
  const cardCorroborated = cardEvidence.stableReadingCount >= 3
    && cardEvidence.stableCoveredPoints >= 1;
  return !cardCorroborated
    && alternativeEvidence.stableCoveredPoints > cardEvidence.stableCoveredPoints;
}

export function selectRecognitionAnalysis(rankedAnalyses, cardDeviceId) {
  const inferred = rankedAnalyses[0] || null;
  const card = cardDeviceId
    ? rankedAnalyses.find((analysis) => (
      analysis.device.id === cardDeviceId
      && analysis.readings.length > 0
    ))
    : null;
  return {
    inferred,
    selected: card || inferred,
  };
}

function qrBounds(result, offsetX = 0, offsetY = 0) {
  const points = result?.location
    ? [
      result.location.topLeftCorner,
      result.location.topRightCorner,
      result.location.bottomRightCorner,
      result.location.bottomLeftCorner,
    ]
    : [];
  if (!points.length) return null;
  const xs = points.map((point) => Number(point.x) + offsetX);
  const ys = points.map((point) => Number(point.y) + offsetY);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

function eraseQrArea(pixels, width, height, bounds) {
  if (!bounds) return;
  const padding = Math.max(6, Math.round(Math.min(bounds.width, bounds.height) * 0.14));
  const left = Math.max(0, Math.floor(bounds.x - padding));
  const right = Math.min(width, Math.ceil(bounds.x + bounds.width + padding));
  const top = Math.max(0, Math.floor(bounds.y - padding));
  const bottom = Math.min(height, Math.ceil(bounds.y + bounds.height + padding));
  for (let y = top; y < bottom; y += 1) {
    let offset = (y * width + left) * 4;
    for (let x = left; x < right; x += 1) {
      pixels[offset] = 255;
      pixels[offset + 1] = 255;
      pixels[offset + 2] = 255;
      pixels[offset + 3] = 255;
      offset += 4;
    }
  }
}

/**
 * jsQR 一次通常只返回一个二维码。此函数先解码最大候选，再擦除其区域继续
 * 查找，并对四个重叠分区补充扫描，以兼容人员卡与长期张贴的设备卡同屏。
 */
export function decodeQrCodesFromPixels(
  sourcePixels,
  width,
  height,
  maxCodes = 4
) {
  if (!sourcePixels || !width || !height) return [];
  const working = new Uint8ClampedArray(sourcePixels);
  const found = [];
  const seen = new Set();
  const add = (result, offsetX = 0, offsetY = 0) => {
    const data = String(result?.data || '').trim();
    if (!data || seen.has(data)) return false;
    seen.add(data);
    found.push({
      data,
      location: qrBounds(result, offsetX, offsetY),
    });
    return true;
  };

  for (let attempt = 0; attempt < maxCodes; attempt += 1) {
    const decoded = jsQR(working, width, height, { inversionAttempts: 'attemptBoth' });
    if (!decoded) break;
    const before = found.length;
    add(decoded);
    const bounds = qrBounds(decoded);
    eraseQrArea(working, width, height, bounds);
    if (found.length === before && attempt >= 1) break;
  }

  if (found.length < 2) {
    const overlapX = Math.round(width * 0.1);
    const overlapY = Math.round(height * 0.1);
    const halfWidth = Math.ceil(width / 2) + overlapX;
    const halfHeight = Math.ceil(height / 2) + overlapY;
    // Full-height vertical strips retain the square-ish framing jsQR expects
    // for side-by-side cards; horizontal strips cover vertically stacked cards.
    const regions = [
      [0, 0, Math.min(width, halfWidth), height],
      [Math.max(0, width - halfWidth), 0, Math.min(width, halfWidth), height],
      [0, 0, width, Math.min(height, halfHeight)],
      [0, Math.max(0, height - halfHeight), width, Math.min(height, halfHeight)],
    ];
    for (const [left, top, regionWidth, regionHeight] of regions) {
      if (found.length >= maxCodes) break;
      const crop = new Uint8ClampedArray(regionWidth * regionHeight * 4);
      for (let row = 0; row < regionHeight; row += 1) {
        const sourceStart = ((top + row) * width + left) * 4;
        crop.set(
          sourcePixels.subarray(sourceStart, sourceStart + regionWidth * 4),
          row * regionWidth * 4
        );
      }
      const decoded = jsQR(crop, regionWidth, regionHeight, {
        inversionAttempts: 'attemptBoth',
      });
      if (decoded) add(decoded, left, top);
    }
  }
  return found;
}

async function decodeCards(ffmpegPath, filePath, media, timeoutMs = 120_000) {
  const width = Number(media.width);
  const height = Number(media.height);
  if (!width || !height) return [];
  const result = await run(ffmpegPath, [
    '-hide_banner',
    '-loglevel', 'error',
    '-t', '40',
    '-i', filePath,
    '-vf', 'fps=1/2',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    'pipe:1',
  ], { timeoutMs, binary: true });
  if (result.code !== 0) return [];
  const data = Buffer.concat(result.stdout);
  const frameBytes = width * height * 4;
  const found = [];
  for (let offset = 0, second = 0; offset + frameBytes <= data.length; offset += frameBytes, second += 2) {
    const pixels = new Uint8ClampedArray(data.subarray(offset, offset + frameBytes));
    const decodedCards = decodeQrCodesFromPixels(pixels, width, height);
    for (const [index, decoded] of decodedCards.entries()) {
      found.push({
        data: decoded.data,
        location: decoded.location,
        frameOffsetSeconds: second,
        sameFrameIndex: index,
        sameFrameCount: decodedCards.length,
      });
    }
  }
  return found;
}

function inferDeviceFromCards(cards, devices) {
  const matches = new Set();
  for (const card of cards) {
    const raw = String(card?.data ?? card ?? '').trim();
    if (!raw || /^(?:PERSON|人员|USER|ACCOUNT)\s*[:：-]/i.test(raw)) continue;
    const candidate = raw
      .replace(/^(?:DEVICE|设备|BALANCE|SCALE)\s*[:：-]\s*/i, '')
      .trim();
    const device = devices.find((item) => (
      String(item?.id || '').toUpperCase() === candidate.toUpperCase()
      || String(item?.uniqueNo || '').toUpperCase() === candidate.toUpperCase()
    ));
    if (device) matches.add(device.id);
  }
  return matches.size === 1 ? [...matches][0] : null;
}

function mergeObservationSets(primary, supplement) {
  const length = Math.max(primary.length, supplement.length);
  return Array.from({ length }, (_, index) => {
    const left = primary[index] || null;
    const right = supplement[index] || null;
    if (!left) return right;
    if (!right) return left;
    if (left.ambiguous && !right.ambiguous) return right;
    if (left.ambiguous && right.unitSource === 'explicit') return right;
    if (left.deviceId === right.deviceId && left.point === right.point) {
      const leftExplicit = left.unitSource === 'explicit';
      const rightExplicit = right.unitSource === 'explicit';
      if (rightExplicit !== leftExplicit) return rightExplicit ? right : left;
      if (Number(right.relativeError) + 1e-12 < Number(left.relativeError)) {
        return right;
      }
      return Number(right.confidence) > Number(left.confidence) ? right : left;
    }
    if (right.unitSource === 'explicit' && left.unitSource !== 'explicit') return right;
    if (Number(right.relativeError) * 2 < Number(left.relativeError)) return right;
    return left;
  });
}

function buildSequenceResolvedObservations(
  rawObservations,
  devices,
  cardDeviceId,
  unloadedSeconds = [],
) {
  const completedPoints = [0, 0, 0];
  const unloaded = new Set(unloadedSeconds);
  let activeRun = null;
  const closeRun = () => {
    if (!activeRun) return;
    if (activeRun.samples >= 3
      && activeRun.point >= 0
      && activeRun.point < 3) {
      completedPoints[activeRun.point] += 1;
    }
    activeRun = null;
  };
  const result = [];
  for (let second = 0; second < rawObservations.length; second += 1) {
    const raw = rawObservations[second];
    if (!raw || unloaded.has(second)) {
      if (activeRun) {
        activeRun.gap += 1;
        if (!raw || activeRun.gap > 2) closeRun();
      }
      result.push(null);
      continue;
    }
    const expectedPoint = activeRun
      ? activeRun.point
      : completedPoints.findIndex((count) => count < 3);
    const sample = inferReadout(
      raw.text,
      devices,
      raw.confidence,
      raw.method,
      raw.details,
      cardDeviceId,
      expectedPoint,
    );
    if (sample) {
      if (expectedPoint >= 0 && sample.point === expectedPoint) {
        sample.ambiguous = false;
        sample.ambiguityResolvedBySequence = true;
      }
      if (!activeRun
        || activeRun.point !== sample.point
        || activeRun.deviceId !== sample.deviceId) {
        closeRun();
        activeRun = {
          point: sample.point,
          deviceId: sample.deviceId,
          samples: 1,
          gap: 0,
        };
      } else {
        activeRun.samples += 1;
        activeRun.gap = 0;
      }
    } else if (activeRun) {
      activeRun.gap += 1;
      if (activeRun.gap > 2) closeRun();
    }
    result.push(sample ? {
      ...raw,
      sample,
      expectedPoint,
      point: sample.point,
      deviceId: sample.deviceId,
      value: sample.value,
      relativeError: sample.relativeError,
      unitSource: sample.unitSource,
      ambiguous: sample.ambiguous,
      ambiguousPoints: sample.ambiguousPoints,
      ambiguityResolvedBySequence: sample.ambiguityResolvedBySequence,
    } : null);
  }
  return result;
}

export function selectFramePolarityCandidate(candidates, cardDeviceId) {
  return [...(candidates || [])]
    .sort((left, right) => {
      const leftCardMatch = left.sample
        && (!cardDeviceId || left.sample.deviceId === cardDeviceId);
      const rightCardMatch = right.sample
        && (!cardDeviceId || right.sample.deviceId === cardDeviceId);
      const evidenceDifference = Number(Boolean(rightCardMatch))
        - Number(Boolean(leftCardMatch));
      if (evidenceDifference) return evidenceDifference;
      const sampleDifference = Number(Boolean(right.sample))
        - Number(Boolean(left.sample));
      if (sampleDifference) return sampleDifference;
      const unloadedDifference = Number(right.unloaded) - Number(left.unloaded);
      if (unloadedDifference) return unloadedDifference;
      const explicitDifference = Number(right.sample?.unitSource === 'explicit')
        - Number(left.sample?.unitSource === 'explicit');
      if (explicitDifference) return explicitDifference;
      const errorDifference = Number(left.sample?.relativeError ?? 1)
        - Number(right.sample?.relativeError ?? 1);
      if (Math.abs(errorDifference) > 1e-12) return errorDifference;
      return Number(right.frame?.confidence || 0) - Number(left.frame?.confidence || 0);
    })[0] || null;
}

export function shouldTryAlternatePolarity(candidate, cardDeviceId) {
  if (!cardDeviceId) return true;
  if (!candidate?.frame) return true;
  if (!candidate.sample) return candidate.unloaded !== true;
  if (cardDeviceId && candidate.sample.deviceId !== cardDeviceId) return true;
  return Number(candidate.frame.confidence) < MIN_SEGMENT_CONFIDENCE;
}

export function hasSufficientRecognitionEvidence(readings) {
  const stable = (readings || []).filter((reading) => reading?.stable === true);
  const stablePoints = new Set(stable.map((reading) => reading.point));
  return stable.length >= 3 && stablePoints.size >= 2;
}

export async function recognizeVideo({
  ffmpegPath,
  filePath,
  media,
  devices,
  config = {},
}) {
  if (!ffmpegPath) throw new Error('FFmpeg 未安装，无法执行 OCR');
  if (!media?.width || !media?.height) throw new Error('视频尺寸未知，无法定位显示屏');

  const normalizedDevices = (devices || []).filter((device) => device?.status !== '停用');
  if (!normalizedDevices.length) throw new Error('没有可用的天平档案');
  const workDir = mkdtempSync(join(tmpdir(), 'tianping-display-ocr-'));
  const cards = await decodeCards(ffmpegPath, filePath, media, config.cardScanTimeoutMs);
  const cardDeviceId = inferDeviceFromCards(cards, normalizedDevices);
  if (config.requireExplicitDeviceCard && !cardDeviceId) {
    const error = new Error(
      '未明确识别到唯一且已登记的设备二维码；不能使用读数标称点推断设备身份',
    );
    error.code = 'E_DEVICE_CARD_REQUIRED';
    error.status = '待人工处理';
    error.cards = cards;
    throw error;
  }
  const cardDevice = cardDeviceId
    ? normalizedDevices.find((device) => device.id === cardDeviceId)
    : null;
  const regressionDeviceId = config.requireExplicitDeviceCard === false
    ? config.regressionDeviceId || null
    : null;
  const preferredDeviceId = cardDeviceId || regressionDeviceId;
  let regionResult = null;
  let displayRegionSource = 'configured';
  if (config.displayRegion) {
    regionResult = {
      region: normalizeRegion(config.displayRegion),
      confidence: 1,
      matches: 0,
    };
  } else if (config.autoDisplayRegion !== false && cardDevice) {
    const locate = (probeFractions) => autoLocateDisplayRegion({
      ffmpegPath,
      filePath,
      media,
      workDir,
      devices: cardDevice ? [cardDevice] : normalizedDevices,
      debug: config.debugOcr === true,
      probeFractions,
      preferPrior: !cardDevice,
    });
    regionResult = await locate(
      [0.12, 0.25, 0.4, 0.55, 0.7, 0.85],
    );
    displayRegionSource = regionResult ? 'automatic-candidate-search' : 'default-fallback';
  } else if (config.autoDisplayRegion !== false) {
    // Historical fixed-camera samples predate QR identities. Their verified
    // geometry remains the deterministic regression path when inference mode
    // is explicitly enabled; production analysis requires a device card.
    regionResult = {
      region: DEFAULT_DISPLAY_REGION,
      confidence: null,
      matches: 2,
      polarity: 'dark-on-light',
    };
    displayRegionSource = 'automatic-candidate-search';
  } else {
    displayRegionSource = 'default-fallback';
  }
  const region = normalizeRegion(
    regionResult?.region
    || normalizedDevices[0]?.displayRegion
    || SAFE_FALLBACK_DISPLAY_REGION,
  );
  let worker = null;
  const observations = [];
  let supplementalObservations = [];
  let sequenceResolvedObservations = [];
  const rawObservations = [];
  const unloadedObservations = [];
  const framePolarities = [];
  const debugFrameCandidates = [];
  const preferredPolarity = regionResult?.polarity || null;

  try {
    const extraction = await extractDisplayFrames(
      ffmpegPath,
      filePath,
      media,
      region,
      workDir,
    );
    if (extraction.code !== 0) {
      throw new Error(`显示屏帧提取失败：${extraction.stderr.slice(-500)}`);
    }
    const frames = readdirSync(workDir)
      .filter((name) => /^frame-\d+\.jpg$/i.test(name))
      .sort()
      .slice(0, Math.min(MAX_OCR_FRAMES, Math.ceil(media.duration)));
    if (!frames.length) throw new Error('视频中没有可读取的显示屏帧');

    for (let second = 0; second < frames.length; second += 1) {
      const framePath = join(workDir, frames[second]);
      const buffer = readFileSync(framePath);
      const image = decodeJpeg(buffer);
      const polarityOrder = preferredPolarity
        ? [
          preferredPolarity,
          preferredPolarity === 'dark-on-light' ? 'light-on-dark' : 'dark-on-light',
        ]
        : ['dark-on-light', 'light-on-dark'];
      const recognizePolarity = (polarity) => {
        const frame = config.disableSevenSegment
          ? null
          : recognizeSevenSegment(image, {
            polarity,
            expandLightBand: polarity === 'light-on-dark'
              && preferredPolarity !== 'dark-on-light',
          });
        const sample = frame
          ? inferReadout(
            frame.text,
            normalizedDevices,
            frame.confidence,
            frame.method,
            frame.digits,
            preferredDeviceId,
          )
          : null;
        return {
          frame,
          sample,
          unloaded: Boolean(frame && isUnloadedDisplayText(frame.text)),
        };
      };
      const frameCandidates = config.disableSevenSegment
        ? []
        : [recognizePolarity(polarityOrder[0])];
      if (!config.disableSevenSegment
        && polarityOrder[1]
        && shouldTryAlternatePolarity(frameCandidates[0], preferredDeviceId)) {
        frameCandidates.push(recognizePolarity(polarityOrder[1]));
      }
      const selectedCandidate = selectFramePolarityCandidate(
        frameCandidates,
        preferredDeviceId,
      );
      if (config.debugOcr) {
        debugFrameCandidates.push(...frameCandidates.map((candidate) => ({
          second,
          polarity: candidate.frame?.polarity || null,
          text: candidate.frame?.text || null,
          confidence: candidate.frame?.confidence ?? null,
          point: candidate.sample?.point ?? null,
          deviceId: candidate.sample?.deviceId ?? null,
          relativeError: candidate.sample?.relativeError ?? null,
        })));
      }
      const selectedFrame = selectedCandidate?.frame || null;
      const sample = selectedCandidate?.sample || null;
      const sevenSegment = selectedFrame;
      framePolarities[second] = sevenSegment?.polarity || preferredPolarity || null;
      rawObservations.push(sevenSegment ? {
        second,
        text: sevenSegment.text,
        confidence: sevenSegment.confidence,
        method: sevenSegment.method,
        details: sevenSegment.digits,
        polarity: sevenSegment.polarity,
      } : null);
      const unloadedByFrameText = selectedCandidate?.unloaded === true;
      let unloadedByProbe = false;
      if (!sevenSegment) {
        for (const polarity of polarityOrder) {
          unloadedByProbe ||= recognizeUnloadedDisplay(image, { polarity });
        }
      }
      unloadedObservations[second] = unloadedByFrameText || unloadedByProbe;
      observations.push(sample ? {
        second,
        sample,
        text: sevenSegment.text,
        confidence: sevenSegment.confidence,
        method: sevenSegment.method,
        details: sevenSegment.digits,
        point: sample.point,
        deviceId: sample.deviceId,
        value: sample.value,
        relativeError: sample.relativeError,
        unitSource: sample.unitSource,
        ambiguous: sample.ambiguous,
        ambiguousPoints: sample.ambiguousPoints,
      } : null);
    }

    sequenceResolvedObservations = buildSequenceResolvedObservations(
      rawObservations,
      normalizedDevices,
      cardDeviceId,
      unloadedObservations
        .map((value, second) => value ? second : null)
        .filter((value) => value !== null),
    );
    const sevenMatched = observations.filter(Boolean).length;
    const sequencePointCounts = [0, 0, 0];
    for (const observation of sequenceResolvedObservations.filter(Boolean)) {
      if (Number.isInteger(observation.point)) {
        sequencePointCounts[observation.point] += 1;
      }
    }
    const missingSequencePoint = sequencePointCounts.some((count) => count === 0);
    if (config.enableTesseractFallback !== false
      && (sevenMatched < 6 || missingSequencePoint)) {
      worker ||= await getOcrWorker();
      supplementalObservations = Array.from({ length: frames.length }, () => null);
      for (let second = 0; second < frames.length; second += 1) {
        const image = decodeJpeg(readFileSync(join(workDir, frames[second])));
        if (!hasDigitBand(image)) continue;
        const leadingDigit = recognizeSevenSegment(
          image,
          {
            allowLeadingNarrowDigit: true,
            polarity: framePolarities[second] || preferredPolarity || 'auto',
          },
        );
        let sample = leadingDigit
          ? inferReadout(
            leadingDigit.text,
            normalizedDevices,
            leadingDigit.confidence,
            leadingDigit.method,
            leadingDigit.digits,
            preferredDeviceId,
          )
          : null;
        let result = null;
        const leadingMatchesCard = !preferredDeviceId
          || sample?.deviceId === preferredDeviceId;
        if (!sample || !leadingMatchesCard || Number(sample.confidence) < 0.94) {
          const foregroundPolarity = framePolarities[second]
            || preferredPolarity
            || 'dark-on-light';
          result = await recognizeWithTesseract(
            worker,
            image,
            { preprocessed: true, polarity: foregroundPolarity },
          );
          const primarySample = inferReadout(
            resultText(result),
            normalizedDevices,
            resultConfidence(result),
            'tesseract',
            null,
            preferredDeviceId,
          );
          if (primarySample && (
            !sample
            || (preferredDeviceId && primarySample.deviceId === preferredDeviceId)
            || Number(primarySample.relativeError) < Number(sample.relativeError)
          )) {
            sample = primarySample;
          }
          if (!sample) {
            result = await recognizeWithTesseract(
              worker,
              image,
              {
                preprocessed: true,
                polarity: foregroundPolarity === 'dark-on-light'
                  ? 'light-on-dark'
                  : 'dark-on-light',
              },
            );
            sample = inferReadout(
              resultText(result),
              normalizedDevices,
              resultConfidence(result),
              'tesseract',
              null,
              preferredDeviceId,
            );
            if (!sample) {
              result = await recognizeWithTesseract(
                worker,
                image,
                { preprocessed: false },
              );
              sample = inferReadout(
                resultText(result),
                normalizedDevices,
                resultConfidence(result),
                'tesseract',
                null,
                preferredDeviceId,
              );
            }
          }
        }
        const supplementalText = leadingDigit && sample?.ocrMethod === leadingDigit.method
          ? leadingDigit.text
          : resultText(result);
        unloadedObservations[second] ||= isUnloadedDisplayText(supplementalText);
        supplementalObservations[second] = sample ? {
          second,
          sample,
          text: leadingDigit && sample.ocrMethod === leadingDigit.method
            ? leadingDigit.text
            : resultText(result),
          confidence: leadingDigit && sample.ocrMethod === leadingDigit.method
            ? leadingDigit.confidence
            : resultConfidence(result),
          method: leadingDigit && sample.ocrMethod === leadingDigit.method
            ? leadingDigit.method
            : 'tesseract',
          details: leadingDigit && sample.ocrMethod === leadingDigit.method
            ? leadingDigit.digits
            : null,
          point: sample.point,
          deviceId: sample.deviceId,
          value: sample.value,
          relativeError: sample.relativeError,
          unitSource: sample.unitSource,
          ambiguous: sample.ambiguous,
          ambiguousPoints: sample.ambiguousPoints,
        } : null;
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const observationSets = [
    {
      source: 'seven-segment-template',
      observations,
    },
    ...(supplementalObservations.some(Boolean)
      ? [
        {
          source: 'tesseract-supplement',
          observations: supplementalObservations,
        },
        {
          source: 'merged-seven-tesseract',
          observations: mergeObservationSets(
            observations,
            supplementalObservations,
          ),
        },
      ]
      : []),
    ...((cardDeviceId || config.requireExplicitDeviceCard === false)
      && sequenceResolvedObservations.some(Boolean)
      ? [{
        source: 'sequence-resolved-seven-segment',
        observations: sequenceResolvedObservations,
        deviceId: cardDeviceId || null,
      }]
      : []),
  ];
  const deviceAnalyses = observationSets.flatMap((observationSet) => (
    normalizedDevices
      .filter((device) => !observationSet.deviceId
        || observationSet.deviceId === device.id)
      .map((device) => {
        const samplesForDevice = observationSet.observations.map((observation) => {
          if (!observation) return null;
          if (observation.sample && observation.deviceId === device.id) {
            return observation.sample.ambiguous
              ? null
              : { ...observation.sample, second: observation.second };
          }
          const sample = inferReadout(
            observation.text,
            [device],
            observation.confidence,
            observation.method,
            observation.details,
            device.id,
          );
          return sample && !sample.ambiguous
            ? { ...sample, second: observation.second }
            : null;
        });
        const observationGroups = groupObservationSamples(samplesForDevice);
        const rawReadings = observationGroups.map(groupToReading)
          .sort((left, right) => left.off - right.off);
        const consolidated = consolidateWeighingReadings(rawReadings, {
          mergeGapSeconds: config.plateauMergeGapSeconds,
          maxDriftD: config.plateauMergeToleranceD,
          transientMaxSeconds: config.transientSegmentMaxSeconds,
          neighborGapSeconds: config.transientNeighborGapSeconds,
          unloadedSeconds: unloadedObservations
            .map((value, second) => value ? second : null)
            .filter((value) => value !== null),
        });
        return {
          device,
          observationSource: observationSet.source,
          samples: samplesForDevice,
          observationGroups,
          rawReadings,
          readings: consolidated.readings,
          corrections: consolidated.corrections,
          score: scoreDeviceReadings(consolidated.readings),
        };
      })
  ));
  const rankedDeviceAnalyses = [...deviceAnalyses].sort((left, right) => (
    right.score - left.score
    || Number(right.device.id === preferredDeviceId)
      - Number(left.device.id === preferredDeviceId)
  ));
  const {
    inferred: inferredAnalysis,
    selected: selectedAnalysis,
  } = selectRecognitionAnalysis(rankedDeviceAnalyses, preferredDeviceId);
  const bestAnalysisByDevice = normalizedDevices
    .map((device) => rankedDeviceAnalyses.find((analysis) => (
      analysis.device.id === device.id
    )))
    .filter(Boolean);
  const deviceEvidence = bestAnalysisByDevice.map(summarizeAnalysisEvidence);
  const cardAnalysisEvidence = cardDeviceId
    ? deviceEvidence.find((evidence) => evidence.deviceId === cardDeviceId) || null
    : null;
  const alternativeEvidence = cardDeviceId
    ? deviceEvidence
      .filter((evidence) => evidence.deviceId !== cardDeviceId)
      .sort((left, right) => right.score - left.score)[0] || null
    : null;
  const deviceIdentityConflict = cardDeviceId
    && shouldReportDeviceIdentityConflict(cardAnalysisEvidence, alternativeEvidence)
    ? {
      cardDeviceId,
      inferredDeviceId: alternativeEvidence.deviceId,
      cardEvidence: cardAnalysisEvidence,
      alternativeEvidence,
    }
    : null;
  if (cardDeviceId
    && selectedAnalysis?.device.id !== cardDeviceId
    && !deviceIdentityConflict) {
    const error = new Error(
      `设备卡识别为 ${cardDeviceId}，但未在该设备的标称点识别到稳定读数`,
    );
    error.diagnostics = {
      cardDeviceId,
      selectedDeviceId: selectedAnalysis?.device.id || null,
      deviceAnalyses,
    };
    throw error;
  }
  if (!selectedAnalysis?.readings.length) {
    const error = new Error('OCR 未识别到与天平标称点匹配的稳定示值');
    error.diagnostics = { cardDeviceId, deviceAnalyses };
    throw error;
  }
  if (!hasSufficientRecognitionEvidence(selectedAnalysis.readings)) {
    const stable = selectedAnalysis.readings.filter((reading) => reading.stable === true);
    const stablePoints = new Set(stable.map((reading) => reading.point)).size;
    const error = new Error(
      `OCR 稳定称重证据不足（设备 ${selectedAnalysis.device.id}，` +
        `${stable.length} 段、${stablePoints} 个标称点），需人工处理`,
    );
    error.diagnostics = {
      cardDeviceId,
      selectedAnalysis,
      deviceAnalyses,
    };
    throw error;
  }

  const {
    device,
    samples,
    observationGroups,
    readings,
    corrections,
  } = selectedAnalysis;
  const deviceId = device.id;
  const selected = readings;
  const finalReadouts = [];
  const segments = [];
  const pointCounts = [0, 0, 0];
  for (const [sequenceIndex, reading] of selected.entries()) {
    pointCounts[reading.point] += 1;
    const segment = {
      sequence: sequenceIndex + 1,
      point: reading.point,
      idx: pointCounts[reading.point],
      value: reading.value,
      unit: 'g',
      off: reading.off,
      conf: Number(reading.confidence.toFixed(3)),
      stable: reading.stable,
      range: reading.range,
      recognizedText: reading.recognizedText,
      mergedWindowCount: Number(reading.mergedWindowCount) || 1,
      bbox: { ...region },
      ocr: {
        engine: `tesseract.js-7.0.0/eng-4.0.0+seven-segment-template`,
        method: reading.ocrMethod,
        associationSource: reading.associationSource || 'nominal-point',
        digits: reading.ocrDetails,
        sampleCount: reading.sampleCount,
        observedMin: reading.observedMin,
        observedMax: reading.observedMax,
        segmentStart: reading.segmentStart,
        segmentEnd: reading.segmentEnd,
        observedStart: reading.observedStart,
        observedEnd: reading.observedEnd,
        mergedWindows: reading.mergedWindows || undefined,
        consolidationReason: reading.consolidationReason || null,
      },
    };
    segments.push(segment);
    if (segment.idx <= 3) finalReadouts.push(segment);
  }

  finalReadouts.sort((left, right) => Number(left.off) - Number(right.off));
  const selectedDevice = normalizedDevices.find((device) => device.id === deviceId);
  let rangeSwitch = true;
  let rangeTransition = null;
  if (Number(selectedDevice?.ranges) === 2) {
    const firstLow = segments.findIndex((readout) => Number(readout.range) === 2);
    const highBeforeSwitch = firstLow > 0
      && segments.slice(0, firstLow).every((readout) => Number(readout.range) === 1);
    const noHighAfterSwitch = firstLow >= 0
      && segments.slice(firstLow).every((readout) => Number(readout.range) === 2);
    rangeSwitch = highBeforeSwitch && noHighAfterSwitch;
    if (rangeSwitch) {
      const lastHigh = segments[firstLow - 1];
      const firstAfterSwitch = segments[firstLow];
      const gapSeconds = Math.max(
        0,
        Number(firstAfterSwitch.off) - Number(lastHigh.off),
      );
      rangeSwitch = gapSeconds <= 120;
      rangeTransition = {
        detected: rangeSwitch,
        method: 'stable-reading-sequence',
        fromRange: 1,
        toRange: 2,
        startOffsetSeconds: Number(lastHigh.off),
        endOffsetSeconds: Number(firstAfterSwitch.off),
        gapSeconds,
        sampleCountBefore: firstLow,
        sampleCountAfter: segments.length - firstLow
      };
    }
  }

  return {
    deviceId,
    inferredDeviceId: inferredAnalysis?.device.id || deviceId,
    readouts: finalReadouts,
    segments,
    pointCounts,
    corrections,
    rangeSwitch,
    rangeTransition,
    cards,
    cardDeviceId,
    deviceIdentityConflict,
    deviceEvidence,
    displayRegion: region,
    displayRegionSource,
    displayRegionConfidence: regionResult?.confidence ?? null,
    displayRegionMatches: regionResult?.matches ?? 0,
    displayRegionPolarity: regionResult?.polarity || null,
    displayRegionCandidates: regionResult?.candidates,
    ocrEngine: 'tesseract.js-7.0.0 + seven-segment-template',
    observationSource: selectedAnalysis.observationSource,
    deviceCandidateScores: config.debugOcr
      ? deviceAnalyses.map((analysis) => ({
        deviceId: analysis.device.id,
        source: analysis.observationSource,
        score: analysis.score,
        readingCount: analysis.readings.length,
        pointCounts: analysis.readings.reduce((counts, reading) => {
          counts[reading.point] += 1;
          return counts;
        }, [0, 0, 0]),
      })).sort((left, right) => right.score - left.score)
      : undefined,
    scannedFrames: samples.length,
    matchedFrames: samples.filter(Boolean).length,
    debugGroups: config.debugOcr
      ? observationGroups.map((group) => ({
        point: group.point,
        deviceId: group.deviceId,
        start: group.start,
        end: group.end,
        seconds: group.seconds,
        values: group.values,
        decimals: group.decimals,
        texts: group.texts,
      }))
      : undefined,
    debugSamples: config.debugOcr
      ? samples.filter(Boolean).map((sample) => ({
        second: sample.second,
        point: sample.point,
        value: sample.value,
        text: sample.displayText,
      }))
      : undefined,
    debugSequenceSamples: config.debugOcr
      ? sequenceResolvedObservations.filter(Boolean).map((sample) => ({
        second: sample.second,
        expectedPoint: sample.expectedPoint,
        point: sample.point,
        value: sample.value,
        text: sample.displayText || sample.text,
        ambiguous: sample.ambiguous,
      }))
      : undefined,
    debugRawSamples: config.debugOcr
      ? rawObservations.filter(Boolean)
      : undefined,
    debugFrameCandidates: config.debugOcr
      ? debugFrameCandidates
      : undefined,
  };
}

