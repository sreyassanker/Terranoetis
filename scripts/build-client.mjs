#!/usr/bin/env node
/**
 * Cross-platform client build wrapper.
 * Selects a safe Node V8 heap cap from host RAM so 8 GB machines avoid swap
 * thrashing (previous hardcoded 8192 MB forced heavy paging on Apple M1 8 GB).
 */
import { execSync } from 'node:child_process';
import os from 'node:os';

const totalRamGb = os.totalmem() / (1024 ** 3);
const recommendedHeapMb =
  totalRamGb <= 8.5 ? 3072 : totalRamGb <= 16.5 ? 4096 : 6144;

const existingNodeOptions = process.env.NODE_OPTIONS || '';
const hasHeapFlag = /--max-old-space-size=\d+/.test(existingNodeOptions);
const nodeOptions = hasHeapFlag
  ? existingNodeOptions
  : `${existingNodeOptions} --max-old-space-size=${recommendedHeapMb}`.trim();

console.log(
  `[build-client] Host RAM: ${totalRamGb.toFixed(1)} GB · V8 heap cap: ${
    hasHeapFlag ? 'caller override' : `${recommendedHeapMb} MB`
  }`,
);

const env = { ...process.env, NODE_OPTIONS: nodeOptions };
execSync('node scripts/patch-cesium.js', { stdio: 'inherit', env });
execSync('npx tsc -b', { stdio: 'inherit', env });
execSync('npx vite build', { stdio: 'inherit', env });
