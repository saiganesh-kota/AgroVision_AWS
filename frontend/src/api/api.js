// Drop-in replacement for frontend/src/api/api.js — browser-inference mode.
// No backend: /predict runs ONNX Runtime Web locally; scans/history live in
// localStorage. Backend-only features return empty shapes (labelled in
// README-DEPLOY.md as dropped): dashboard aggregates, fields, geo, weather,
// chat, schemes, suppliers, pest alerts, certificate, feedback stats.
import { predictBrowser, preloadModel, isModelReady, getLocalScan, getLocalScans } from '../lib/browserPredict'

export const predict = (fd, onProgress) => predictBrowser(fd, onProgress)
export { preloadModel, isModelReady }
export const checkHealth = async () => ({ status: 'ok', mode: 'browser-onnx' })

export const getScan = async (id) => {
  const scan = getLocalScan(id)
  if (!scan) throw new Error('Scan not found on this device')
  return scan
}
export const getHistory = async (limit = 100) => getLocalScans().slice(0, limit)
export const getDashboard = async () => {
  const scans = getLocalScans()
  return { total_scans: scans.length, recent_scans: scans.slice(0, 5),
           browser_mode: true }
}
export const getHealthTrend = async () => []

const empty = (value) => async () => value
export const getGeoPoints = empty([])
export const fetchWeather = empty(null)
export const chat = async () => {
  throw new Error('RaithuMitra chat needs the backend (Gemini key) — unavailable in browser mode')
}
export const getFields = empty([])
export const createField = async (data) => ({ id: Date.now().toString(), ...data })
export const updateField = async (id, data) => ({ id, ...data })
export const deleteField = empty({ ok: true })
export const getFieldData = empty(null)
export const getSuppliers = empty([])
export const getWeatherRisk = empty(null)
export const getCarbonFootprint = empty(null)
export const getCertificate = async () => {
  throw new Error('Certificate needs the backend — unavailable in browser mode')
}
export const getFeedbackStats = empty({ total: 0 })
export const getPestAlerts = empty([])
export const getSoilParams = empty(null)
export const getHealthBreakdown = empty({})
export const submitFeedback = empty({ ok: true, browser_mode: true })
export const getSchemes = empty([])
export const getSchemesMeta = empty({ categories: [], states: [] })
export const getSchemesByCrop = empty([])
export const getContacts = empty([])
export const getSpatialRecord = empty(null)
export const getGeoHeatmap = empty([])
export const getGeoForecast = empty([])
export const getDiseaseHotspots = empty([])
export const getZoneAlerts = empty([])
