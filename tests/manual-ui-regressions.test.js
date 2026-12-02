import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const appSource = readFileSync(join(root, 'public', 'assets', 'app.js'), 'utf8');
const styleSource = readFileSync(join(root, 'public', 'assets', 'style.css'), 'utf8');
const exporterSource = readFileSync(
  join(root, 'src', 'services', 'exporter.js'),
  'utf8'
);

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

test('复核操作使用“复核并确认”文案', () => {
  assert.match(
    appSource,
    /data-action="confirm-record"[^>]*>\$\{icon\('check'\)\}复核并确认<\/button>/
  );
  assert.match(appSource, /title: `复核并确认 \$\{id\}`/);
  assert.match(appSource, /primary: '复核并确认'/);
  assert.doesNotMatch(appSource, /电子签名确认|确认并签名|签名后全部字段锁定/);
});

test('历史页完整展示当前分页并明确统计范围', () => {
  assert.match(appSource, /recordsTable\(records, \{ compact: true \}\)/);
  assert.match(appSource, /本页有效/);
  assert.match(appSource, /本页不合格/);
  assert.match(appSource, /当前分页已排除作废记录/);
});

test('网页与 SOP 使用当前账号锁定策略', () => {
  assert.match(
    appSource,
    /已知账号连续 5 次口令错误会锁定 10 分钟；未知账号按来源地址限流。当前不使用图片验证码。/
  );
  assert.match(
    exporterSource,
    /已知账号连续 5 次口令错误会锁定 10 分钟；未知账号按来源地址限流。当前登录流程不使用图片验证码。/
  );
  assert.match(exporterSource, /版本 1\.2/);
  assert.doesNotMatch(appSource, /不会锁定，可以无限次重试/);
  assert.doesNotMatch(exporterSource, /账号口令允许无限次重试/);
});
