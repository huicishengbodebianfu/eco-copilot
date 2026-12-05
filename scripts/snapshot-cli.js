#!/usr/bin/env node
'use strict';

// 用法：node scripts/snapshot-cli.js <工程目录> [快照输出文件]
// 打印 snapshot() 的 JSON；给了第二个参数时同时把快照落盘。
// 例：node scripts/snapshot-cli.js fixtures/mini

const { snapshot } = require('../src/snapshot');

async function main(argv) {
  const dir = argv[0];
  if (!dir) {
    process.stderr.write('用法: node scripts/snapshot-cli.js <工程目录> [快照输出文件]\n');
    return 2;
  }
  const result = await snapshot(dir, argv[1]);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => {
    process.stderr.write((err && err.message ? err.message : String(err)) + '\n');
    process.exitCode = 1;
  },
);
