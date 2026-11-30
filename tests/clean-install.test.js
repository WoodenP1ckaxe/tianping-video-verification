import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';

function count(db, table) {
  return db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

function createDatabase(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tianping-clean-install-'));
  const { db } = openDatabase({
    dataDir,
    initialPassword: 'Tp123456',
    ...options
  });
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return db;
}

test('默认生产初始化不写入演示账号、样机、砝码盒、任务或记录', (t) => {
  const db = createDatabase(t);

  assert.deepEqual(
    db.prepare('SELECT id FROM users ORDER BY id').all().map((row) => row.id),
    ['U000', 'U001', 'U002', 'U003']
  );
  assert.equal(count(db, 'devices'), 0);
  assert.equal(count(db, 'weight_boxes'), 0);
  assert.equal(count(db, 'tasks'), 0);
  assert.equal(count(db, 'records'), 0);
  assert.equal(count(db, 'template_versions'), 1);
  assert.ok(count(db, 'dictionary_items') > 0);

  const audit = db.prepare(`
    SELECT after_value FROM audit_logs
    WHERE type = '系统初始化'
  `).get();
  assert.match(audit.after_value, /需求规定的初始账号、系统字典与默认模板/);
});

test('仅在显式启用时写入开发演示数据', (t) => {
  const db = createDatabase(t, { seedDemoData: true });

  assert.equal(count(db, 'users'), 5);
  assert.equal(count(db, 'devices'), 3);
  assert.equal(count(db, 'weight_boxes'), 4);
  assert.equal(count(db, 'tasks'), 3);
  assert.equal(count(db, 'records'), 3);
});
