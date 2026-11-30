import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alignOversizedDigitBoxes,
  classifyDigitScores,
  detectDecimalCandidates,
  inferReadout,
  includeAdjacentNarrowBoxes,
  isUnloadedDisplayText,
  removeInteriorNarrowArtifacts,
  trimLeadingDecorationBoxes,
} from '../src/services/display-ocr.js';

const singleRange = {
  id: 'F001',
  ranges: 1,
  points: [200, 50, 10],
  pointRange: [1, 1, 1],
  range1: { max: 220, d: 0.1 },
  range2: null,
};

const dualRange = {
  id: 'F002',
  ranges: 2,
  points: [100, 20, 2],
  pointRange: [1, 2, 2],
  range1: { max: 120, d: 0.1 },
  range2: { max: 40, d: 0.01 },
};

test('低量程显式使用 g 时按克读取', () => {
  const sample = inferReadout('20.0001 g', [dualRange], 0.95);
  assert.equal(sample.deviceId, 'F002');
  assert.equal(sample.point, 1);
  assert.equal(sample.value, 20.0001);
  assert.equal(sample.displayUnit, 'g');
  assert.equal(sample.unitSource, 'explicit');
});

test('低量程显式使用 mg 时按毫克换算', () => {
  const sample = inferReadout('20000.1 mg', [dualRange], 0.95);
  assert.equal(sample.point, 1);
  assert.equal(sample.value, 20.0001);
  assert.equal(sample.displayUnit, 'mg');
  assert.match(sample.displayText, /mg/i);
});

test('OCR 将 mg 分成两个字符时仍按毫克换算', () => {
  const sample = inferReadout('20000.1 m g', [dualRange], 0.95);
  assert.equal(sample.point, 1);
  assert.equal(sample.value, 20.0001);
  assert.equal(sample.displayUnit, 'mg');
});

test('最小标称点同样兼容 g 和 mg', () => {
  const grams = inferReadout('2.0001 g', [dualRange], 0.95);
  const milligrams = inferReadout('2000.1 mg', [dualRange], 0.95);
  assert.equal(grams.point, 2);
  assert.equal(grams.value, 2.0001);
  assert.equal(milligrams.point, 2);
  assert.equal(milligrams.value, 2.0001);
});

test('单位漏识别时同时尝试 g 与 mg', () => {
  const grams = inferReadout('20.0001', [dualRange], 0.95);
  const milligrams = inferReadout('20000.1', [dualRange], 0.95);
  assert.equal(grams.value, 20.0001);
  assert.equal(grams.displayUnit, 'g');
  assert.equal(milligrams.value, 20.0001);
  assert.equal(milligrams.displayUnit, 'mg');
});

test('显式 mg 可以匹配单量程天平的克标称点', () => {
  const sample = inferReadout('200000.2 mg', [singleRange], 0.95);
  assert.equal(sample.deviceId, 'F001');
  assert.equal(sample.point, 0);
  assert.equal(sample.value, 200.0002);
  assert.equal(sample.displayUnit, 'mg');
});

test('七段码漏掉小数点和单位时由连续称重状态消歧', () => {
  const ambiguous = inferReadout('200001', [dualRange], 0.95);
  assert.equal(ambiguous.ambiguous, true);
  const highPoint = inferReadout(
    '200001',
    [dualRange],
    0.95,
    'seven-segment-template',
    null,
    null,
    1,
  );
  const lowPoint = inferReadout(
    '200001',
    [dualRange],
    0.95,
    'seven-segment-template',
    null,
    null,
    2,
  );
  assert.equal(highPoint.point, 1);
  assert.equal(highPoint.value, 20.0001);
  assert.equal(highPoint.rawPoint, 2);
  assert.equal(lowPoint.point, 2);
  assert.equal(lowPoint.value, 2.00001);
  assert.equal(lowPoint.rawPoint, 2);
});

test('连续称重状态不能改写已有明确单位的读数标称点', () => {
  const sample = inferReadout(
    '20000.15 mg',
    [dualRange],
    0.98,
    'seven-segment-template',
    null,
    dualRange.id,
    2,
  );
  assert.equal(sample.point, 1);
  assert.equal(sample.value, 20.00015);
  assert.equal(sample.ambiguityResolvedBySequence, false);
});

test('连续状态保留真实超限示值并交给规则判定', () => {
  const sample = inferReadout(
    '2014.75 mg',
    [dualRange],
    0.99,
    'seven-segment-template',
    null,
    dualRange.id,
    2,
  );
  assert.equal(sample.deviceId, 'F002');
  assert.equal(sample.point, 2);
  assert.equal(sample.value, 2.01475);
  assert.equal(sample.displayUnit, 'mg');
  assert.equal(sample.associationSource, 'established-sequence-state');
});

test('没有序列状态时不把远离标称点的文本强行归入 L3', () => {
  const sample = inferReadout(
    '2014.75 mg',
    [dualRange],
    0.99,
    'seven-segment-template',
  );
  assert.equal(sample, null);
});

test('序列状态也不会把明显杂字归入标称点', () => {
  const sample = inferReadout(
    '121.63 mg',
    [dualRange],
    0.99,
    'seven-segment-template',
    null,
    dualRange.id,
    2,
  );
  assert.equal(sample, null);
});

test('七段码小数点漂移时由连续称重状态选择 L2 或 L3', () => {
  const ambiguous = inferReadout(
    '2.00001',
    [dualRange],
    0.99,
    'seven-segment-template',
  );
  assert.equal(ambiguous.ambiguous, true);
  assert.deepEqual(ambiguous.ambiguousPoints, [1]);
  const l2 = inferReadout(
    '2.00001',
    [dualRange],
    0.99,
    'seven-segment-template',
    null,
    dualRange.id,
    1,
  );
  const l3 = inferReadout(
    '2.00001',
    [dualRange],
    0.99,
    'seven-segment-template',
    null,
    dualRange.id,
    2,
  );
  assert.equal(l2.point, 1);
  assert.equal(l2.value, 20.0001);
  assert.equal(l3.point, 2);
  assert.equal(l3.value, 2.00001);
});

test('七段码零的边缘中段噪声不会误判为 8', () => {
  const zero = classifyDigitScores([
    0.803, 0.844, 0.884, 0.812, 0.901, 0.927, 0.255,
  ]);
  assert.equal(zero.digit, 0);
  assert.deepEqual(zero.pattern, [1, 1, 1, 1, 1, 1, 0]);

  const eight = classifyDigitScores([
    0.803, 0.844, 0.884, 0.812, 0.901, 0.927, 0.83,
  ]);
  assert.equal(eight.digit, 8);
  assert.deepEqual(eight.pattern, [1, 1, 1, 1, 1, 1, 1]);
});

test('真实数字 2 的中段仍保持点亮', () => {
  const two = classifyDigitScores([
    0.764, 0.804, 0.005, 0.798, 0.274, 0.228, 0.371,
  ]);
  assert.equal(two.digit, 2);
  assert.equal(two.pattern[6], 1);
});

test('粗笔画彩屏的 5 不会因左右边段渗透被压成 0', () => {
  const five = classifyDigitScores([
    0.633, 0.849, 0.876, 0.917, 0.659, 0.620, 0.084,
  ]);
  assert.equal(five.digit, 5);
  assert.deepEqual(five.pattern, [1, 0, 1, 1, 0, 1, 1]);
});

test('轻微左右差异的 0 不会被粗笔画 5 规则误改成 5', () => {
  const zero = classifyDigitScores([
    0.529, 0.559, 0.652, 0.490, 0.325, 0.668, 0,
  ]);
  assert.equal(zero.digit, 0);
});

test('粗笔画彩屏的 5 不会因右上边段偏暗被压成 3', () => {
  const five = classifyDigitScores([
    0.741, 0.149, 0.861, 0.796, 0.418, 0.443, 0.636,
  ]);
  assert.equal(five.digit, 5);
  assert.deepEqual(five.pattern, [1, 0, 1, 1, 0, 1, 1]);
});

test('正常 3 不会被粗笔画 5 规则改写', () => {
  const three = classifyDigitScores([
    0.82, 0.86, 0.91, 0.84, 0.08, 0.06, 0.77,
  ]);
  assert.equal(three.digit, 3);
});

test('斜体彩色屏的 7 不会被识别成 2', () => {
  const seven = classifyDigitScores([
    0.717, 0.347, 0, 0.411, 0, 0, 0.388,
  ]);
  assert.equal(seven.digit, 7);
  assert.deepEqual(seven.pattern, [1, 1, 0, 0, 0, 0, 0]);
});

test('黑底白字轮廓屏的 4 不会被压成 1', () => {
  const four = classifyDigitScores(
    [0.123, 0.433, 0.435, 0.286, 0.318, 0.432, 0.206],
    [0.18, 0.38, 0.38, 0.4, 0.38, 0.38, 0.18],
  );
  assert.equal(four.digit, 4);
  assert.deepEqual(four.pattern, [0, 1, 1, 0, 0, 1, 1]);
});

test('黑底白字轮廓屏偏暗的底边仍能识别为 9', () => {
  const nine = classifyDigitScores(
    [0.555, 0.751, 0.837, 0.344, 0.126, 0.798, 0.511],
    [0.18, 0.38, 0.38, 0.28, 0.38, 0.38, 0.18],
  );
  assert.equal(nine.digit, 9);
});

test('夹在两个正常数字之间的窄竖线不会冒充数字 1', () => {
  const boxes = [
    { x0: 0, x1: 75, y0: 0, y1: 100, width: 76, height: 101 },
    { x0: 82, x1: 157, y0: 0, y1: 100, width: 76, height: 101 },
    { x0: 160, x1: 166, y0: 0, y1: 90, width: 7, height: 91 },
    { x0: 169, x1: 244, y0: 0, y1: 100, width: 76, height: 101 },
  ];
  const filtered = removeInteriorNarrowArtifacts(boxes);
  assert.equal(filtered.length, 3);
  assert.equal(filtered.some((box) => box.width === 7), false);
});

test('宽字距的末位 1 可与主数字簇合并', () => {
  const core = [
    { x0: 205, x1: 229, y0: 0, y1: 100, width: 25, height: 101 },
    { x0: 249, x1: 327, y0: 0, y1: 100, width: 79, height: 101 },
    { x0: 346, x1: 429, y0: 0, y1: 100, width: 84, height: 101 },
    { x0: 444, x1: 521, y0: 0, y1: 100, width: 78, height: 101 },
    { x0: 542, x1: 618, y0: 0, y1: 100, width: 77, height: 101 },
    { x0: 639, x1: 713, y0: 0, y1: 100, width: 75, height: 101 },
  ];
  const trailing = [
    { x0: 800, x1: 818, y0: 0, y1: 100, width: 19, height: 101 },
  ];
  const plusIcon = {
    x0: 75, x1: 131, y0: 0, y1: 100, width: 57, height: 101,
  };
  const result = includeAdjacentNarrowBoxes(core, [plusIcon, ...core, ...trailing]);
  assert.deepEqual(result.map((box) => box.x0), [205, 249, 346, 444, 542, 639, 800]);
});

test('数字左侧分离的装饰符号不会并入正式读数', () => {
  const boxes = [
    { x0: 75, x1: 131, width: 57, height: 145 },
    { x0: 205, x1: 229, width: 25, height: 135 },
    { x0: 249, x1: 327, width: 79, height: 147 },
    { x0: 346, x1: 429, width: 84, height: 145 },
    { x0: 444, x1: 521, width: 78, height: 145 },
    { x0: 542, x1: 618, width: 77, height: 145 },
    { x0: 639, x1: 713, width: 75, height: 144 },
    { x0: 747, x1: 815, width: 69, height: 142 },
  ];
  const trimmed = trimLeadingDecorationBoxes(boxes);
  assert.equal(trimmed.length, 7);
  assert.equal(trimmed[0].x0, 205);
});

test('零示值仅作为卸载边界，不会被当成标称读数', () => {
  assert.equal(isUnloadedDisplayText('0.0 mg'), true);
  assert.equal(isUnloadedDisplayText('0000.0 g'), true);
  assert.equal(isUnloadedDisplayText('00000.2'), false);
  assert.equal(isUnloadedDisplayText('200000.0 mg'), false);
});

test('下方杂字拉高单个数字框时按同排数字高度校正', () => {
  const boxes = [
    { x0: 10, x1: 90, y0: 20, y1: 153, width: 81, height: 134 },
    { x0: 110, x1: 190, y0: 20, y1: 153, width: 81, height: 134 },
    { x0: 210, x1: 290, y0: 20, y1: 199, width: 81, height: 180 },
    { x0: 310, x1: 390, y0: 20, y1: 153, width: 81, height: 134 },
    { x0: 410, x1: 490, y0: 20, y1: 153, width: 81, height: 134 },
  ];
  const aligned = alignOversizedDigitBoxes(boxes, 1);
  assert.deepEqual(aligned[2], {
    ...boxes[2],
    y0: 20,
    y1: 153,
    height: 134,
  });
});

test('小数点识别优先选择完整点状笔画而不是窄缝噪点', () => {
  const width = 200;
  const height = 90;
  const mask = new Uint8Array(width * height);
  const boxes = [
    { x0: 0, x1: 20, y0: 10, y1: 70, width: 21, height: 61 },
    { x0: 24, x1: 44, y0: 10, y1: 70, width: 21, height: 61 },
    { x0: 48, x1: 68, y0: 10, y1: 70, width: 21, height: 61 },
    { x0: 80, x1: 100, y0: 10, y1: 70, width: 21, height: 61 },
    { x0: 140, x1: 160, y0: 10, y1: 70, width: 21, height: 61 },
  ];
  for (let y = 62; y <= 68; y += 1) {
    for (let x = 70; x <= 71; x += 1) mask[y * width + x] = 1;
  }
  for (let y = 10; y <= 70; y += 1) {
    for (let x = 104; x <= 106; x += 1) mask[y * width + x] = 1;
  }
  for (let y = 63; y <= 70; y += 1) {
    for (let x = 118; x <= 123; x += 1) mask[y * width + x] = 1;
  }
  const candidates = detectDecimalCandidates(mask, width, boxes);
  assert.equal(candidates[0].index, 4);
  assert.ok(candidates[0].dark > candidates[1].dark);
});
