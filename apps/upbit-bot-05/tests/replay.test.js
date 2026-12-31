import test from 'node:test';
import assert from 'node:assert/strict';
import { replay } from '../lib/replay.js';
import { fixtures, inputOf } from './helpers.js';

for (const f of fixtures) {
  for (const [name, withTrend] of [['half', true], ['only04', false]]) {
    test(`정답 비교: ${f.name} ${name}`, () => {
      const input = inputOf(f, withTrend);
      const before = JSON.stringify(input);
      const got = replay(input);
      const want = f.expect[name];
      assert.equal(got.equity.length, f.days);
      assert.equal(want.equity.length, f.days);
      want.equity.forEach((v, d) => assert.ok(Math.abs(got.equity[d] - v) < 0.01, `${d}일 ${got.equity[d]} ≠ ${v}`));
      assert.deepEqual(got.log.map((x) => x.slice(0, 5)), want.log.map((x) => x.slice(0, 5)));
      want.log.forEach((x, i) => assert.ok(Math.abs(got.log[i][5] - x[5]) < 0.01, `${x} ≠ ${got.log[i]}`));
      assert.equal(JSON.stringify(input), before, '입력을 바꾸지 않는다');
    });
  }
}
