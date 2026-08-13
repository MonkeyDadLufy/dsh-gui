#!/usr/bin/env node
/**
 * Patch the built dialog worker's UTF-16 string scan for CJK paths.
 *
 * The built `lib/worker.cjs` (tsdown bundle) inlines `readUtf16` from
 * `win32-dialog-bindings.ts`. The shipped source fix scans 16-bit code units
 * for the NUL terminator; a byte-wise scan truncates paths containing CJK
 * chars whose low byte is 0 (e.g. U+4E00 一 → 00 4E), so the picked directory
 * would be cut short and the workspace would fail to open. This script
 * applies the same fix to the deployed bundle so a fresh `pnpm deploy` (which
 * builds from the fixed source) and a patch of an older bundle both land on
 * the correct scan.
 *
 * Usage: node patch-worker-cjk.js <path-to-worker.cjs>
 * Idempotent: a bundle that already scans code units is left untouched.
 */

const fs = require('node:fs')

const workerPath = process.argv[2]
if (workerPath === undefined) {
  console.error('usage: node patch-worker-cjk.js <worker.cjs>')
  process.exit(2)
}

const source = fs.readFileSync(workerPath, 'utf8')

// The fixed scan: stop only when BOTH bytes of a 16-bit unit are zero.
const fixed = 'while (end + 1 < bytes.length && (bytes[end] !== 0 || bytes[end + 1] !== 0)) end += 2;'
// The buggy byte-wise scan this patch replaces.
const buggy = 'while (end + 1 < bytes.length && bytes[end] !== 0) end += 2;'

if (source.includes(fixed)) {
  console.log(`patch-worker-cjk: ${workerPath} already fixed`)
  process.exit(0)
}

if (!source.includes(buggy)) {
  console.error(`patch-worker-cjk: ${workerPath} has no byte-wise UTF-16 scan to patch`)
  process.exit(1)
}

fs.writeFileSync(workerPath, source.split(buggy).join(fixed))
console.log(`patch-worker-cjk: patched ${workerPath}`)
