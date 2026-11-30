import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateRecord,
  findSequenceOrderViolation,
} from '../src/rules.js';
import {
  consolidateWeighingReadings,
  groupObservationSamples,
  hasSufficientRecognitionEvidence,
  selectFramePolarityCandidate,
  selectRecognitionAnalysis,
  shouldTryAlternatePolarity,
  shouldReportDeviceIdentityConflict,
  stableObservationWindow,
} from '../src/services/display-ocr.js';

const device = {
  points: [200, 50, 10],
  ranges: 1,
  range1: { max: 220, d: 0.1 },
  range2: null,
  pointRange: [1, 1, 1],
  tol: 0.05,
};

function orderedReadouts() {
  return [200, 200, 200, 50, 50, 50, 10, 10, 10].map((value, index) => ({
    point: Math.floor(index / 3),
    idx: (index % 3) + 1,
    value,
    off: (index + 1) * 20,
    stable: true,
    conf: 0.96,
    range: 1,
  }));
}

function segments(sequence) {
  return sequence.map((point, index) => ({
    sequence: index + 1,
    point,
    value: device.points[point],
    off: (index + 1) * 20,
    stable: true,
  }));
}

function codes(record) {
  return evaluateRecord(record, device).reasons.map((reason) => reason.code);
}

test('完整且有序的时间序列通过判定', () => {
  const result = evaluateRecord({
    readouts: orderedReadouts(),
    recognition: {
      segments: segments([0, 0, 0, 1, 1, 1, 2, 2, 2]),
    },
  }, device);
  assert.equal(result.pass, true);
  assert.deepEqual(result.recognition.counts, [3, 3, 3]);
});

test('称重组乱序时使用真实时间序列判定', () => {
  const result = evaluateRecord({
    readouts: orderedReadouts(),
    recognition: {
      segments: segments([1, 1, 1, 0, 0, 0, 2, 2, 2]),
    },
  }, device);
  assert.equal(result.pass, false);
  assert.ok(result.reasons.some((reason) => reason.code === 'ORDER'));
  assert.deepEqual(result.recognition.sequence, [1, 1, 1, 0, 0, 0, 2, 2, 2]);
});

test('第 4 次称重不会在九项规范化时丢失', () => {
  const result = evaluateRecord({
    readouts: orderedReadouts(),
    recognition: {
      segments: segments([0, 0, 0, 0, 1, 1, 1, 2, 2, 2]),
    },
  }, device);
  assert.equal(result.pass, false);
  assert.ok(result.reasons.some((reason) => reason.code === 'DUPLICATE'));
  assert.ok(result.reasons.some((reason) => reason.code === 'EXTRA_READING'));
  assert.deepEqual(result.recognition.counts, [4, 3, 3]);
});

test('离开 L1 后再次称 L1 同时报告乱序和重复', () => {
  const result = evaluateRecord({
    readouts: orderedReadouts(),
    recognition: {
      segments: segments([0, 0, 0, 1, 1, 1, 0, 2, 2, 2]),
    },
  }, device);
  assert.ok(result.reasons.some((reason) => reason.code === 'ORDER'));
  assert.ok(result.reasons.some((reason) => reason.code === 'DUPLICATE'));
});

test('旧记录没有 recognition 证据时按识别帧偏移检测乱序', () => {
  const readouts = orderedReadouts();
  const timeByPoint = {
    0: [140, 160, 180],
    1: [20, 40, 60],
    2: [200, 220, 240],
  };
  const pointIndexes = [0, 0, 0];
  for (const readout of readouts) {
    const point = readout.point;
    readout.off = timeByPoint[point][pointIndexes[point]];
    pointIndexes[point] += 1;
  }
  const result = evaluateRecord({ readouts }, device);
  assert.ok(result.reasons.some((reason) => reason.code === 'ORDER'));
  assert.equal(result.recognition.timelineSource, 'readout-offsets');
});

test('同一标称点的示值波动不拆成多次称重，明确空档后形成新段', () => {
  const sample = (second, value) => ({
    point: 0,
    deviceId: 'F001',
    range: 1,
    device,
    decimals: 4,
    second,
    value,
    displayText: `${value} g`,
    confidence: 0.95,
    ocrMethod: 'test',
    ocrDetails: null,
  });
  const groups = groupObservationSamples([
    sample(0, 200.0008),
    sample(1, 200.0009),
    sample(2, 200.0008),
    sample(3, 200.0009),
    null,
    null,
    null,
    sample(7, 200.0008),
    sample(8, 200.0008),
    sample(9, 200.0009),
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].start, 0);
  assert.equal(groups[0].end, 3);
  assert.ok(stableObservationWindow(groups[0]));
});

test('连续 2 秒的逐秒读数即可形成稳定平台', () => {
  const sample = (second, value) => ({
    point: 0,
    deviceId: 'F001',
    range: 1,
    device,
    decimals: 4,
    second,
    value,
    displayText: `${value} g`,
    confidence: 0.95,
    ocrMethod: 'test',
    ocrDetails: null,
  });
  const groups = groupObservationSamples([
    sample(0, 200.0008),
    sample(1, 200.0009),
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(stableObservationWindow(groups[0]), {
    start: 0,
    end: 1,
  });
});

test('同一次称重的两个短暂稳定平台合并为一个称重段', () => {
  const reading = (start, end, value, stable = true) => ({
    deviceId: 'F002',
    point: 2,
    idx: 1,
    range: 2,
    decimals: 5,
    value,
    stable,
    confidence: 0.98,
    sampleCount: 4,
    off: end,
    segmentStart: start,
    segmentEnd: end,
    observedStart: start,
    observedEnd: end,
    observedMin: value,
    observedMax: value,
    recognizedText: `${value} g`,
    ocrMethod: 'test',
    ocrDetails: null,
  });
  const result = consolidateWeighingReadings([
    reading(0, 3, 2.00006),
    reading(7, 10, 2.00007),
  ]);
  assert.equal(result.readings.length, 1);
  assert.equal(result.readings[0].value, 2.00007);
  assert.equal(result.readings[0].stable, true);
  assert.equal(result.readings[0].mergedWindowCount, 2);
  assert.equal(result.corrections.mergedSameWeighingWindows.length, 1);
});

test('真正的重新称重不会被平台合并逻辑合并', () => {
  const reading = (start, end, value, idx) => ({
    deviceId: 'F002',
    point: 2,
    idx,
    range: 2,
    decimals: 5,
    value,
    stable: true,
    confidence: 0.98,
    sampleCount: 4,
    off: end,
    segmentStart: start,
    segmentEnd: end,
    observedStart: start,
    observedEnd: end,
    observedMin: value,
    observedMax: value,
    recognizedText: `${value} g`,
    ocrMethod: 'test',
    ocrDetails: null,
  });
  const result = consolidateWeighingReadings([
    reading(0, 3, 2.00006, 1),
    reading(20, 23, 2.00007, 2),
  ]);
  assert.equal(result.readings.length, 2);
});

test('同一加载窗口内的大漂移不被拆成多个 OCR 误称重段', () => {
  const sample = (second, value) => ({
    point: 2,
    deviceId: 'F002',
    range: 2,
    device: {
      points: [100, 20, 2],
      ranges: 2,
      pointRange: [1, 2, 2],
      range1: { max: 120, d: 0.1 },
      range2: { max: 40, d: 0.01 },
    },
    decimals: 5,
    second,
    value,
    displayText: `${value} g`,
    confidence: 0.99,
    ocrMethod: 'seven-segment-template',
    ocrDetails: null,
  });
  const groups = groupObservationSamples([
    sample(253, 1.99998),
    sample(254, 2),
    sample(255, 2.00007),
    sample(256, 2.01486),
    sample(257, 2.01481),
    sample(258, 2.01484),
    sample(259, 2.01481),
    sample(260, 2.01481),
    sample(261, 2.01488),
    sample(262, 2.01487),
    sample(263, 2.01486),
    sample(264, 2.01486),
    sample(265, 2.01486),
    sample(266, 2.01486),
    sample(267, 2.01486),
    sample(268, 2.01486),
    sample(269, 2.01486),
    sample(270, 2.01486),
    sample(271, 2.01486),
    sample(272, 2.00009),
    sample(273, 2.00003),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].start, 253);
  assert.equal(groups[0].end, 273);
});

test('稳定平台旁的短时不稳抖动不另算一次称重', () => {
  const reading = (start, end, stable, value = 100.0002) => ({
    deviceId: 'F002',
    point: 0,
    idx: 1,
    range: 1,
    decimals: 4,
    value,
    stable,
    confidence: 0.98,
    sampleCount: stable ? 5 : 4,
    off: end,
    segmentStart: start,
    segmentEnd: end,
    observedStart: start,
    observedEnd: end,
    observedMin: value,
    observedMax: value,
    recognizedText: `${value} g`,
    ocrMethod: 'test',
    ocrDetails: null,
  });
  const result = consolidateWeighingReadings([
    reading(0, 5, true),
    reading(10, 12, false, 100.0108),
    reading(16, 20, true),
  ]);
  assert.equal(result.readings.length, 2);
  assert.equal(result.corrections.discardedUnstableCandidates.length, 1);
});

test('超过四秒的同点平台按独立称重保留，避免吞掉第二次和第三次', () => {
  const reading = (start, end, idx) => ({
    deviceId: 'F002',
    point: 0,
    idx,
    range: 1,
    decimals: 4,
    value: 100.0002,
    stable: true,
    confidence: 0.98,
    sampleCount: 4,
    off: end,
    segmentStart: start,
    segmentEnd: end,
    observedStart: start,
    observedEnd: end,
    observedMin: 100.0002,
    observedMax: 100.0002,
    recognizedText: '100.0002 g',
    ocrMethod: 'test',
    ocrDetails: null,
  });
  const result = consolidateWeighingReadings([
    reading(0, 3, 1),
    reading(8, 11, 2),
  ]);
  assert.equal(result.readings.length, 2);
});

test('短间隔内出现连续零示值时仍保留两次独立称重', () => {
  const reading = (start, end, idx) => ({
    deviceId: 'F002',
    point: 0,
    idx,
    range: 1,
    decimals: 4,
    value: 100.0002,
    stable: true,
    confidence: 0.98,
    sampleCount: 4,
    off: end,
    segmentStart: start,
    segmentEnd: end,
    observedStart: start,
    observedEnd: end,
    observedMin: 100.0002,
    observedMax: 100.0002,
    recognizedText: '100.0002 g',
    ocrMethod: 'test',
    ocrDetails: null,
  });
  const result = consolidateWeighingReadings([
    reading(0, 3, 1),
    reading(7, 10, 2),
  ], {
    unloadedSeconds: [4, 5],
  });
  assert.equal(result.readings.length, 2);
  assert.deepEqual(
    result.corrections.unloadedSeparations[0].unloadedSeconds,
    [4, 5],
  );
});

test('称重过程中的短暂错误跨点孤岛不计为额外称重', () => {
  const reading = (point, start, end, value, sampleCount) => ({
    deviceId: 'F002',
    point,
    idx: 1,
    range: 2,
    decimals: 5,
    value,
    stable: true,
    confidence: 0.98,
    sampleCount,
    off: end,
    segmentStart: start,
    segmentEnd: end,
    observedStart: start,
    observedEnd: end,
    observedMin: value,
    observedMax: value,
    recognizedText: `${value} g`,
    ocrMethod: 'test',
    ocrDetails: null,
  });
  const result = consolidateWeighingReadings([
    reading(2, 0, 8, 2.00006, 9),
    reading(1, 9, 12, 20.0002, 4),
    reading(2, 13, 20, 2.00007, 8),
  ]);
  assert.equal(result.readings.length, 1);
  assert.equal(result.readings[0].point, 2);
  assert.equal(result.corrections.discardedTransientReadings.length, 1);
});

test('低置信 OCR 平台保留为复核证据但不生成正式称重段', () => {
  const lowConfidence = {
    deviceId: 'F002',
    point: 2,
    range: 2,
    decimals: 5,
    value: 2.00004,
    stable: true,
    confidence: 0.19,
    sampleCount: 4,
    off: 10,
    segmentStart: 7,
    segmentEnd: 10,
    observedStart: 7,
    observedEnd: 10,
    observedMin: 2.00004,
    observedMax: 2.00004,
    recognizedText: '2000.04 mg',
    ocrMethod: 'tesseract',
    ocrDetails: null,
  };
  const trusted = {
    ...lowConfidence,
    confidence: 0.99,
    off: 20,
    segmentStart: 17,
    segmentEnd: 20,
    observedStart: 17,
    observedEnd: 20,
  };
  const result = consolidateWeighingReadings([lowConfidence, trusted]);
  assert.equal(result.readings.length, 1);
  assert.equal(result.readings[0].confidence, 0.99);
  assert.equal(result.corrections.lowConfidenceReadings.length, 1);
  assert.equal(
    result.corrections.lowConfidenceReadings[0].discardReason,
    'low-confidence',
  );
});

test('正式读数优先采用二维码设备，其他设备只作为冲突推断', () => {
  const f001 = {
    device: { id: 'F001' },
    readings: [{ point: 0 }],
  };
  const f002 = {
    device: { id: 'F002' },
    readings: [{ point: 0 }, { point: 1 }, { point: 2 }],
  };
  const selected = selectRecognitionAnalysis([f002, f001], 'F001');
  assert.equal(selected.selected, f001);
  assert.equal(selected.inferred, f002);
});

test('二维码设备没有读数时才由全局候选触发身份冲突检查', () => {
  const f001 = {
    device: { id: 'F001' },
    readings: [],
  };
  const f002 = {
    device: { id: 'F002' },
    readings: [{ point: 0 }],
  };
  const selected = selectRecognitionAnalysis([f002, f001], 'F001');
  assert.equal(selected.selected, f002);
  assert.equal(selected.inferred, f002);
});

test('卡面设备已有稳定读数时不因其他设备偶然多覆盖一个点而报冲突', () => {
  assert.equal(shouldReportDeviceIdentityConflict(
    {
      stableReadingCount: 9,
      stableCoveredPoints: 3,
    },
    {
      stableReadingCount: 9,
      stableCoveredPoints: 3,
    },
  ), false);
});

test('卡面设备没有稳定佐证而其他设备跨点稳定匹配时报告身份冲突', () => {
  assert.equal(shouldReportDeviceIdentityConflict(
    {
      stableReadingCount: 0,
      stableCoveredPoints: 0,
    },
    {
      stableReadingCount: 6,
      stableCoveredPoints: 3,
    },
  ), true);
});

test('单点噪声不能触发设备身份冲突', () => {
  assert.equal(shouldReportDeviceIdentityConflict(
    {
      stableReadingCount: 0,
      stableCoveredPoints: 0,
    },
    {
      stableReadingCount: 5,
      stableCoveredPoints: 1,
    },
  ), false);
});

test('零散单点识别不生成正式判定，至少需要两个标称点的稳定证据', () => {
  assert.equal(hasSufficientRecognitionEvidence([
    { point: 2, stable: true, confidence: 0.95 },
  ]), false);
  assert.equal(hasSufficientRecognitionEvidence([
    { point: 0, stable: true, confidence: 0.95 },
    { point: 0, stable: true, confidence: 0.95 },
    { point: 0, stable: true, confidence: 0.95 },
    { point: 2, stable: false, confidence: 0.95 },
  ]), false);
  assert.equal(hasSufficientRecognitionEvidence([
    { point: 0, stable: true, confidence: 0.95 },
    { point: 2, stable: true, confidence: 0.95 },
    { point: 2, stable: true, confidence: 0.95 },
  ]), true);
});

test('逐帧极性优先选择二维码设备可匹配的读数', () => {
  const selected = selectFramePolarityCandidate([
    {
      frame: { polarity: 'light-on-dark', text: '30000.3', confidence: 0.98 },
      sample: null,
      unloaded: false,
    },
    {
      frame: { polarity: 'dark-on-light', text: '50000.3', confidence: 0.94 },
      sample: { deviceId: 'F001', point: 1, relativeError: 0.000006 },
      unloaded: false,
    },
  ], 'F001');
  assert.equal(selected.frame.polarity, 'dark-on-light');
});

test('没有数值时逐帧极性保留完整零示值证据', () => {
  const selected = selectFramePolarityCandidate([
    { frame: null, sample: null, unloaded: false },
    {
      frame: { polarity: 'dark-on-light', text: '00000.0', confidence: 0.92 },
      sample: null,
      unloaded: true,
    },
  ], 'F001');
  assert.equal(selected.unloaded, true);
});

test('正向极性已有高置信设备读数时不重复执行反相 OCR', () => {
  assert.equal(shouldTryAlternatePolarity({
    frame: { confidence: 0.98 },
    sample: { deviceId: 'F001', ambiguous: false },
    unloaded: false,
  }, 'F001'), false);
  assert.equal(shouldTryAlternatePolarity({
    frame: { confidence: 0.98 },
    sample: { deviceId: 'F001', ambiguous: true },
    unloaded: false,
  }, 'F001'), false);
  assert.equal(shouldTryAlternatePolarity({
    frame: null,
    sample: null,
    unloaded: false,
  }, 'F001'), true);
  assert.equal(shouldTryAlternatePolarity({
    frame: { confidence: 0.98 },
    sample: { deviceId: 'F001', ambiguous: false },
    unloaded: false,
  }, null), true);
});

test('识别层保留第 4 次及以后称重段', () => {
  const samples = [];
  let second = 0;
  for (let weighing = 0; weighing < 5; weighing += 1) {
    for (let sampleIndex = 0; sampleIndex < 3; sampleIndex += 1) {
      samples.push({
        point: 0,
        deviceId: 'F001',
        range: 1,
        device,
        decimals: 4,
        second: second + sampleIndex,
        value: 200 + weighing * 0.0001,
        displayText: `${200 + weighing * 0.0001} g`,
        confidence: 0.95,
        ocrMethod: 'test',
        ocrDetails: null,
      });
    }
    second += 3;
    samples.push(null, null, null);
    second += 3;
  }
  const groups = groupObservationSamples(samples);
  assert.equal(groups.length, 5);
  assert.equal(groups[0].point, 0);
  assert.equal(groups[4].point, 0);
});

test('识别层按视频时间保留乱序称重组', () => {
  const samples = [];
  let second = 0;
  for (const point of [1, 1, 1, 0, 0, 0, 2, 2, 2]) {
    samples.push({
      point,
      deviceId: 'F001',
      range: 1,
      device,
      decimals: 4,
      second,
      value: device.points[point],
      displayText: `${device.points[point]} g`,
      confidence: 0.95,
      ocrMethod: 'test',
      ocrDetails: null,
    });
    second += 1;
  }
  const groups = groupObservationSamples(samples);
  assert.deepEqual(groups.map((group) => group.point), [1, 0, 2]);
});

test('顺序检查允许缺少中间组但不允许回退到前一组', () => {
  assert.equal(findSequenceOrderViolation([0, 0, 0, 2, 2, 2]), null);
  assert.deepEqual(findSequenceOrderViolation([0, 1, 0]), {
    index: 2,
    expectedMinimumPoint: 1,
    actualPoint: 0,
  });
});
