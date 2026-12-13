'use strict';

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TARGET = 'wasm32-unknown-unknown';

const CRATES = [
  {
    dir: __dirname,
    artifact: 'eco_feasibility.wasm',
    dest: path.join(ROOT, 'src', 'feasibility', 'engine.wasm'),
  },
  {
    dir: path.join(__dirname, 'check'),
    artifact: 'eco_check.wasm',
    dest: path.join(ROOT, 'src', 'check', 'engine.wasm'),
  },
];

function buildCrate(cargo, crate) {
  process.stdout.write(`# building ${path.relative(ROOT, crate.dir)} → ${TARGET}\n`);

  execFileSync(cargo, ['build', '--release', '--target', TARGET], {
    cwd: crate.dir,
    stdio: 'inherit',
  });

  const artifact = path.join(crate.dir, 'target', TARGET, 'release', crate.artifact);
  if (!fs.existsSync(artifact)) {
    throw new Error(`cargo 没有产出 ${artifact}`);
  }

  const bytes = fs.readFileSync(artifact);
  fs.mkdirSync(path.dirname(crate.dest), { recursive: true });
  fs.writeFileSync(crate.dest, bytes);

  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  process.stdout.write(
    `  ${path.relative(ROOT, crate.dest)}  ${bytes.length} bytes  sha256=${sha256}\n`,
  );
}

function main() {
  const cargo = process.env.CARGO || 'cargo';
  for (const crate of CRATES) buildCrate(cargo, crate);
}

main();
