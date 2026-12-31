// AgroVision in-browser inference (ONNX Runtime Web).
// Drop-in replacement for the backend POST /predict call: same FormData in,
// same response shape out (see backend/pipeline.py return dict), so
// ScanPage.jsx / AnalysisPage.jsx need no changes.
//
// Parity with backend/advanced_predict.py: colour-mask bbox crop (JS port,
// no morphology step), resize 224x224, 5-view TTA (original, 85% centre
// crop, h-flip, 1.2x brighter, 0.8x darker), MobileNetV2 scaling x/127.5-1,
// softmax mean, HSV brown/yellow severity. Specialist .pkl models are
// dropped; soil/risk/future use the original rule fallbacks, labelled in
// result.slim_mode. Treatment text comes from /models/treatments.json
// (generated from disease_treatments.py by tools/extract_treatments.py).
import * as ort from 'onnxruntime-web'

// Versioned asset URLs: bump when model/runtime files change so phones
// never reuse a stale/partial immutable-cached copy.
const ASSET_V = 'v2'
const MODEL_URL = `/models/best_model.onnx?${ASSET_V}`
const CLASS_NAMES_URL = `/models/class_names.json?${ASSET_V}`
const TREATMENTS_URL = `/models/treatments.json?${ASSET_V}`
const TTA_VIEWS = 5
const SCANS_KEY = 'agro_browser_scans'

let sessionPromise = null
let classNamesPromise = null
let treatmentsPromise = null
let modelReady = false

// Fetch with one automatic retry. A single dropped mobile connection
// used to surface as raw "Failed to fetch" and, because the rejected
// promise was cached, every later tap failed the same way.
async function fetchRetry(url, opts = {}) {
  try {
    const r = await fetch(url, opts)
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return r
  } catch (e) {
    const sep = url.includes('?') ? '&' : '?'
    const r = await fetch(`${url}${sep}retry=${Date.now()}`, { ...opts, cache: 'reload' })
    if (!r.ok) throw e
    return r
  }
}

async function fetchModelBuffer(onProgress) {
  const r = await fetchRetry(MODEL_URL)
  const total = Number(r.headers.get('content-length')) || 0
  if (!r.body || !total) return r.arrayBuffer()
  const reader = r.body.getReader()
  const chunks = []
  let loaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.length
    if (onProgress) onProgress(Math.min(99, Math.round((loaded / total) * 100)))
  }
  const buf = new Uint8Array(loaded)
  let off = 0
  for (const c of chunks) { buf.set(c, off); off += c.length }
  if (onProgress) onProgress(100)
  return buf.buffer
}

function getSession(onProgress) {
  if (!sessionPromise) {
    ort.env.wasm.wasmPaths = {
      wasm: `/ort/ort-wasm-simd-threaded.wasm?${ASSET_V}`,
      mjs: `/ort/ort-wasm-simd-threaded.mjs?${ASSET_V}`,
    }
    ort.env.wasm.simd = true
    // Single-threaded, no proxy worker: the threaded ORT worker bundle
    // references `document` and crashes ("document is not defined") in
    // Firefox. 5-view MobileNetV2 at 224px is fast enough on one thread.
    // Single-thread also means no COOP/COEP cross-origin isolation needed.
    ort.env.wasm.numThreads = 1
    ort.env.wasm.proxy = false
    sessionPromise = (async () => {
      const buf = await fetchModelBuffer(onProgress)
      const session = await ort.InferenceSession.create(buf, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'basic',
      })
      modelReady = true
      return session
    })()
    // Never cache a failure: next tap/preload starts fresh.
    sessionPromise.catch(() => { sessionPromise = null })
  }
  return sessionPromise
}

// Called when the Scan page opens so the ~23MB model+runtime download
// happens while the user picks a photo, not after tapping Run.
export function preloadModel(onProgress) {
  if (modelReady) { if (onProgress) onProgress(100); return Promise.resolve(true) }
  return getSession(onProgress).then(() => true).catch(() => false)
}
export const isModelReady = () => modelReady

function getClassNames() {
  if (!classNamesPromise) {
    classNamesPromise = fetchRetry(CLASS_NAMES_URL)
      .then((r) => r.json())
      .then((raw) => {
        const map = {}
        for (const [k, v] of Object.entries(raw)) {
          if (k !== 'disease_bands') map[Number(k)] = v
        }
        return map
      })
    classNamesPromise.catch(() => { classNamesPromise = null })
  }
  return classNamesPromise
}

function getTreatments() {
  if (!treatmentsPromise) {
    treatmentsPromise = fetchRetry(TREATMENTS_URL)
      .then((r) => r.json())
      .catch(() => { treatmentsPromise = null; return null })
  }
  return treatmentsPromise
}

// ── Colour helpers (OpenCV HSV ranges: H 0-179, S/V 0-255) ──────────────────
function rgbToHsvCv(r, g, b) {
  r /= 255; g /= 255; b /= 255
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn
  let h = 0
  if (d !== 0) {
    if (mx === r) h = ((g - b) / d) % 6
    else if (mx === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h *= 30 // to OpenCV 0-179 scale
    if (h < 0) h += 180
  }
  return [h, mx === 0 ? 0 : (d / mx) * 255, mx * 255]
}

const inRange = (h, s, v, lo, hi) =>
  h >= lo[0] && h <= hi[0] && s >= lo[1] && s <= hi[1] && v >= lo[2] && v <= hi[2]

function analysePixels(imageData) {
  // Returns leaf bbox (colour-mask crop), green/plant ratios, severity %.
  const { data, width, height } = imageData
  let minX = width, minY = height, maxX = -1, maxY = -1
  let green = 0, plant = 0, brownYellow = 0, satSum = 0
  const total = width * height
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const [h, s, v] = rgbToHsvCv(data[i], data[i + 1], data[i + 2])
      satSum += s
      const isGreen = inRange(h, s, v, [25, 25, 25], [95, 255, 255])
      const isBrown = inRange(h, s, v, [8, 35, 35], [30, 255, 220])
      const isYellow = inRange(h, s, v, [20, 40, 40], [35, 255, 255])
      if (isGreen) green++
      if (isGreen || isBrown || isYellow) {
        plant++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
      if (inRange(h, s, v, [10, 50, 50], [35, 255, 255])) brownYellow++
    }
  }
  return {
    bbox: maxX >= 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
    greenRatio: green / total,
    plantRatio: plant / total,
    meanSaturation: satSum / total,
    severity: (brownYellow / total) * 100,
  }
}

function drawView(bitmap, cropBox, opts = {}) {
  const canvas = document.createElement('canvas')
  canvas.width = 224; canvas.height = 224
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  let { x, y, w, h } = cropBox
  if (opts.centre85) {
    const nw = w * 0.85, nh = h * 0.85
    x += (w - nw) / 2; y += (h - nh) / 2; w = nw; h = nh
  }
  if (opts.brightness) ctx.filter = `brightness(${opts.brightness})`
  if (opts.flip) { ctx.translate(224, 0); ctx.scale(-1, 1) }
  ctx.drawImage(bitmap, x, y, w, h, 0, 0, 224, 224)
  return ctx.getImageData(0, 0, 224, 224)
}

function viewsToTensor(views) {
  const data = new Float32Array(views.length * 224 * 224 * 3)
  views.forEach((img, vi) => {
    for (let p = 0; p < 224 * 224; p++) {
      const src = p * 4
      const dst = vi * 224 * 224 * 3 + p * 3
      data[dst] = img.data[src] / 127.5 - 1
      data[dst + 1] = img.data[src + 1] / 127.5 - 1
      data[dst + 2] = img.data[src + 2] / 127.5 - 1
    }
  })
  return new ort.Tensor('float32', data, [views.length, 224, 224, 3])
}

// ── Rule fallbacks (same heuristics as the Python fallbacks) ────────────────
const soilRule = (humidity, ph) =>
  ph < 5.5 || ph > 7.5 ? 'Poor' : humidity < 40 || humidity > 80 ? 'Moderate' : 'Good'
const riskRule = (severity, humidity) =>
  severity > 30 || (severity > 15 && humidity > 80) ? 'High'
    : severity > 10 ? 'Medium' : 'Low'
const ACTION_TEXT = {
  fungicide: 'Apply antifungal spray', bactericide: 'Apply bactericide spray',
  soil_fix: 'Improve soil using compost', ph_correction: 'Adjust soil pH',
  irrigation: 'Increase irrigation', monitor: 'Monitor crop regularly',
}

function treatmentPlan(treatments, diseaseClass, crop) {
  const entry =
    (diseaseClass && treatments?.diseases?.[diseaseClass]) ||
    (crop && treatments?.crops?.[crop]) || null
  if (!entry) {
    return {
      plan: { chemical_options: [], organic_options: [], traditional_remedies: [],
              cultural_practices: [], pathogen: '', pathogen_type: 'unknown',
              primary_action: 'monitor',
              notes: 'Browser mode: treatments.json not loaded; generic guidance only.' },
      action: 'monitor',
    }
  }
  const chemical = [], organic = [], traditional = []
  let primary = null
  for (const [action, detail] of Object.entries(entry.treatments || {})) {
    if (!primary) primary = action
    for (const o of detail.chemical_options || []) chemical.push({ ...o, category: 'Chemical', action })
    for (const o of detail.organic_options || []) organic.push({ ...o, category: 'Organic', action })
    // Crop-fallback entries carry product/dosage/organic_alt instead of option lists.
    if (!detail.chemical_options?.length && detail.product)
      chemical.push({ name: detail.product, dosage: detail.dosage || '',
                      frequency: detail.frequency || '', category: 'Chemical', action })
    if (!detail.organic_options?.length && detail.organic_alt)
      organic.push({ name: detail.organic_alt, dosage: '', frequency: '',
                     category: 'Organic', action })
    for (const o of detail.traditional_remedies || []) traditional.push({ ...o, category: 'Traditional', action })
  }
  return {
    plan: { chemical_options: chemical, organic_options: organic,
            traditional_remedies: traditional,
            cultural_practices: entry.cultural_practices || [],
            pathogen: entry.pathogen || '',
            pathogen_type: entry.pathogen_type || 'unknown',
            primary_action: primary || 'monitor', notes: entry.notes || '' },
    action: primary || 'monitor',
  }
}

export function getLocalScans() {
  try { return JSON.parse(localStorage.getItem(SCANS_KEY) || '[]') } catch { return [] }
}
export function getLocalScan(id) {
  return getLocalScans().find((s) => s.id === id) || null
}

export async function predictBrowser(fd, onProgress) {
  const t0 = performance.now()
  const file = fd.get('image')
  if (!file) throw new Error('No image provided')
  if (!['image/png','image/jpeg','image/webp'].includes(file.type))
    throw new Error('Please upload a PNG, JPG or WebP leaf image.')
  if (file.size > 10 * 1024 * 1024) throw new Error('Image is too large (max 10 MB).')
  const num = (name, dflt) => {
    const v = parseFloat(fd.get(name))
    return Number.isFinite(v) ? v : dflt
  }
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
  const temperature = clamp(num('temperature', 25), -10, 60)
  const humidity = clamp(num('humidity', 60), 0, 100)
  const ph = clamp(num('ph', 6.5), 0, 14)
  const rainfall = clamp(num('rainfall', 100), 0, 2000)
  const lat = clamp(num('lat', 20.5), -90, 90), lon = clamp(num('lon', 78.9), -180, 180)
  let userCrop = String(fd.get('crop_type') || fd.get('crop') || '').trim().slice(0, 40)
  if (['unknown', 'none'].includes(userCrop.toLowerCase())) userCrop = ''

  const bitmap = await createImageBitmap(file)
  // Compressed copy of the uploaded photo, saved with the scan so the
  // Analysis / Recommendation / History pages can show the same image.
  let imagePreview = null
  try {
    const ts = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height))
    const tc = document.createElement('canvas')
    tc.width = Math.round(bitmap.width * ts); tc.height = Math.round(bitmap.height * ts)
    tc.getContext('2d').drawImage(bitmap, 0, 0, tc.width, tc.height)
    imagePreview = tc.toDataURL('image/jpeg', 0.82)
  } catch { /* preview is optional */ }
  // Analyse on a downscaled copy (max 512px) for speed/memory.
  const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height))
  const aw = Math.round(bitmap.width * scale), ah = Math.round(bitmap.height * scale)
  const aCanvas = document.createElement('canvas')
  aCanvas.width = aw; aCanvas.height = ah
  const aCtx = aCanvas.getContext('2d', { willReadFrequently: true })
  aCtx.drawImage(bitmap, 0, 0, aw, ah)
  const stats = analysePixels(aCtx.getImageData(0, 0, aw, ah))

  // Slim leaf gate (subset of leaf_validator.py thresholds).
  if ((stats.greenRatio < 0.10 && stats.plantRatio < 0.13) || stats.meanSaturation < 25) {
    const err = new Error('Please upload a clear leaf image.')
    err.response = { status: 422, data: { status: 'not_a_leaf', error: err.message } }
    throw err
  }

  // Colour-mask crop box, scaled back to bitmap coordinates.
  let cropBox
  const frac = stats.bbox ? (stats.bbox.w * stats.bbox.h) / (aw * ah) : 0
  if (stats.bbox && frac >= 0.08 && frac <= 0.95) {
    const pad = Math.min(stats.bbox.w, stats.bbox.h) * 0.05
    cropBox = {
      x: Math.max(0, (stats.bbox.x - pad) / scale),
      y: Math.max(0, (stats.bbox.y - pad) / scale),
      w: Math.min(bitmap.width, (stats.bbox.w + 2 * pad) / scale),
      h: Math.min(bitmap.height, (stats.bbox.h + 2 * pad) / scale),
    }
  } else {
    cropBox = { x: bitmap.width * 0.075, y: bitmap.height * 0.075,
             w: bitmap.width * 0.85, h: bitmap.height * 0.85 }
  }

  const views = [
    drawView(bitmap, cropBox),
    drawView(bitmap, cropBox, { centre85: true }),
    drawView(bitmap, cropBox, { flip: true }),
    drawView(bitmap, cropBox, { brightness: 1.2 }),
    drawView(bitmap, cropBox, { brightness: 0.8 }),
  ].slice(0, TTA_VIEWS)
  // Severity from the original 224 view, like calculate_severity().
  let severity = analysePixels(views[0]).severity

  let session, classNames, treatments
  try {
    ;[session, classNames, treatments] = await Promise.all([
      getSession(onProgress), getClassNames(), getTreatments(),
    ])
  } catch {
    const err = new Error('Could not download the AI model. Check your internet connection and tap Retry.')
    err.code = 'model_download_failed'
    throw err
  }
  const inputName = session.inputNames[0]
  const out = await session.run({ [inputName]: viewsToTensor(views) })
  const logits = out[session.outputNames[0]].data // (views, 77) softmax rows
  const nClasses = logits.length / views.length
  const preds = new Float64Array(nClasses)
  for (let v = 0; v < views.length; v++)
    for (let c = 0; c < nClasses; c++) preds[c] += logits[v * nClasses + c] / views.length
  let classIdx = 0
  for (let c = 1; c < nClasses; c++) if (preds[c] > preds[classIdx]) classIdx = c
  const label = classNames[classIdx]
  if (!label) throw new Error(`No label for class index ${classIdx}`)
  const confidence = Math.round(preds[classIdx] * 10000) / 100
  const isHealthy = label.toLowerCase().includes('healthy')
  if (isHealthy) severity = 0
  severity = Math.round(severity * 100) / 100
  const severityLevel = isHealthy ? 'None' : severity < 10 ? 'Low' : severity < 30 ? 'Moderate' : 'Severe'

  const [cnnCrop, diseasePart] = label.includes('___')
    ? label.split('___').map((s) => s.replace(/_/g, ' ')) : [null, label]
  const alerts = []
  let crop = userCrop || cnnCrop
  let diseaseName = diseasePart
  let diseaseClass = label
  let diseaseDesc = isHealthy ? 'No significant disease symptoms detected.'
    : `${diseasePart} detected on ${crop}.`
  let diseaseMethod = 'multiclass_cnn_model_browser_onnx'
  if (userCrop && cnnCrop && userCrop.toLowerCase() !== cnnCrop.toLowerCase()) {
    crop = userCrop
    diseaseClass = null
    diseaseName = severity > 5 ? 'Disease detected' : 'Healthy'
    diseaseDesc = `The AI matched this leaf to ${cnnCrop} training data instead of ` +
      `${userCrop} (${confidence.toFixed(0)}% confidence), so that disease-specific ` +
      `guess was discarded. Showing general ${userCrop} guidance instead.`
    diseaseMethod = 'crop_fallback_after_cnn_mismatch'
    alerts.push(`Crop mismatch: you selected ${userCrop}, but the AI matched this leaf to ${cnnCrop} training data.`)
  } else if (confidence < 60 && !isHealthy) {
    alerts.push(`Low confidence (${confidence.toFixed(0)}%) — treat this diagnosis with caution.`)
  }

  const { plan, action } = treatmentPlan(treatments, diseaseClass, crop)
  if (plan.pathogen_type === 'bacterial')
    alerts.push('Bacterial infection — fungicide will NOT work. Bactericide required.')
  const future7 = Array.from({ length: 7 }, (_, d) =>
    Math.round(Math.min(100, severity * (1 + 0.03 * (d + 1))) * 100) / 100)
  const futureSeverity = future7[6]

  const result = {
    crop, crop_type: crop, crop_in_model: Boolean(diseaseClass),
    disease_status: diseaseClass || diseaseName,
    disease: diseaseName, disease_class: diseaseClass,
    disease_description: diseaseDesc, disease_confidence: confidence,
    disease_method: diseaseMethod,
    pathogen_type: plan.pathogen_type, pathogen: plan.pathogen,
    confidence, soil: soilRule(humidity, ph),
    severity, severity_level: severityLevel,
    severity_score: Math.round((severity / 100) * 10000) / 10000,
    disease_stage: severity < 10 ? 'Early' : severity < 30 ? 'Moderate' : 'Severe',
    health_score: Math.round(Math.max(0, 100 - severity) * 10) / 10,
    risk: riskRule(severity, humidity), decision: 'monitor', is_leaf: true,
    model_source: 'multiclass_model', model_runtime: 'onnxruntime-web',
    future: futureSeverity > 60 ? 'High disease spread expected'
      : futureSeverity > 30 ? 'Moderate progression expected' : 'Stable condition',
    future_severity: futureSeverity, future_7days: future7,
    geo_risk: 'Low', geo_probability: 0, outbreak_score: 0,
    spread_velocity: 0, future_spread: 0, spread_trend: 0,
    urgency_class: severity > 30 ? 'High' : severity > 10 ? 'Medium' : 'Low',
    recommendation: ACTION_TEXT[action] || 'Monitor crop regularly',
    recommendation_action: action,
    recommendation_details: { action, slim_mode: true },
    cultural_practices: plan.cultural_practices,
    treatment_plan: plan, recommendations: [],
    best_value: null, best_performance: null, ai_recommended: action,
    explainability: Math.round(Math.min(100, confidence) * 10) / 10,
    xai_factors: { humidity_impact: Math.round(Math.min(humidity / 100, 1) * 10000) / 10000,
                   severity_weight: Math.round(Math.min(severity / 100, 1) * 10000) / 10000 },
    xai_factor_list: [], health_components: {},
    alerts, pest_alerts: [], weather_risk: {},
    temperature, humidity, ph, rainfall, lat, lon, image_path: null,
    slim_mode: {
      backend: 'browser-onnxruntime-web',
      dropped_specialist_models: ['soil_model.pkl', 'fusion_model.pkl',
        'decision_model.pkl', 'progression_model.pkl', 'geo_model.pkl',
        'recommend_model.pkl', 'feedback_model.pkl'],
      rule_fallback_fields: ['soil', 'risk', 'decision', 'future_7days',
        'geo_risk', 'health_score', 'urgency_class'],
      treatment_kb_loaded: Boolean(treatments),
      tta_views: views.length,
      inference_seconds: Math.round((performance.now() - t0) / 10) / 100,
    },
  }
  const scan = { id: crypto.randomUUID().replace(/-/g, ''),
                 timestamp: new Date().toISOString(), result, lat, lon,
                 image_path: null, image_preview: imagePreview }
  try {
    const scans = [scan, ...getLocalScans()].slice(0, 100)
    try { localStorage.setItem(SCANS_KEY, JSON.stringify(scans)) }
    catch { // storage full: keep previews only for the newest 10 scans
      scans.forEach((s, i) => { if (i >= 10) s.image_preview = null })
      localStorage.setItem(SCANS_KEY, JSON.stringify(scans))
    }
  } catch { /* storage unavailable — scan still returns */ }
  return { ...result, image_preview: imagePreview,
           scan: { id: scan.id, timestamp: scan.timestamp } }
}
