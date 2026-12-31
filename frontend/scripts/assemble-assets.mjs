// Reassembles binary assets stored in the repo as base64 chunks
// (model-chunks/, ort-chunks/) into public/ before the Vite build.
// The ONNX model and ORT WASM runtime are too large for the GitHub
// web/snapshot upload path as binaries, so they are committed as
// text chunks and restored here at build time (local + Vercel).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const TARGETS = [
  { chunksDir: 'model-chunks', prefix: 'best_model.onnx', out: 'public/models/best_model.onnx' },
  { chunksDir: 'ort-chunks', prefix: 'ort-wasm-simd-threaded.wasm', out: 'public/ort/ort-wasm-simd-threaded.wasm' },
  { chunksDir: 'ort-chunks', prefix: 'ort-wasm-simd-threaded.mjs', out: 'public/ort/ort-wasm-simd-threaded.mjs' },
]

for (const { chunksDir, prefix, out } of TARGETS) {
  const dir = join(root, chunksDir)
  if (!existsSync(dir)) continue
  const parts = readdirSync(dir)
    .filter((f) => f.startsWith(prefix + '.') && f.endsWith('.b64'))
    .sort()
  if (!parts.length) continue
  const b64 = parts.map((f) => readFileSync(join(dir, f), 'utf8').trim()).join('')
  const buf = Buffer.from(b64, 'base64')
  const outPath = join(root, out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, buf)
  console.log(`assembled ${out} (${buf.length} bytes from ${parts.length} chunks)`)
}
