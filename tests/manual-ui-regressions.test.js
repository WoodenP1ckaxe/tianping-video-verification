import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const appSource = readFileSync(join(root, 'public', 'assets', 'app.js'), 'utf8');
const styleSource = readFileSync(join(root, 'public', 'assets', 'style.css'), 'utf8');

test('弹窗提交不依赖会被 name=id 控件覆盖的命名属性', () => {
  assert.match(
    appSource,
    /form\.getAttribute\('id'\) === 'modal-form'/
  );
  assert.doesNotMatch(
    appSource,
    /if \(form\.id === 'modal-form'\)/
  );
});

test('长弹窗表单限制为可滚动内容区和固定底部操作区', () => {
  const compactStyle = styleSource.replace(/\s+/g, ' ');
  assert.match(
    compactStyle,
    /\.modal > form \{[^}]*min-height: 0;[^}]*display: flex;[^}]*flex: 1 1 auto;[^}]*flex-direction: column;[^}]*overflow: hidden;/
  );
  assert.match(
    compactStyle,
    /\.modal-body \{[^}]*min-height: 0;[^}]*flex: 1 1 auto;[^}]*overflow: auto;/
  );
  assert.match(
    compactStyle,
    /\.modal-foot \{[^}]*flex: 0 0 auto;/
  );
});
