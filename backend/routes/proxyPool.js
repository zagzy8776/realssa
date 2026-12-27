/**
 * Proxy Pool API Routes
 * Serves the self-healing proxy pool to the frontend.
 */
const express = require('express');
const router = express.Router();
const proxyPoolService = require('../services/proxyPoolService');

/**
 * GET /api/proxy/pool
 * Returns the current healthy proxy pool.
 * The frontend uses this to route HLS streams through working proxies.
 */
router.get('/pool', async (req, res) => {
  try {
    const pool = await proxyPoolService.getPool();
    res.json({
      success: true,
      pool: pool.map(p => ({
        ipPort: p.ipPort,
        latency: p.latency,
      })),
      count: pool.length,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/proxy/pool/status
 * Returns pool health metrics for monitoring.
 */
router.get('/pool/status', async (req, res) => {
  try {
    const status = await proxyPoolService.getPoolStatus();
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/proxy/pool/mark-dead
 * Frontend reports a proxy as dead so the pool drops it.
 */
router.post('/pool/mark-dead', async (req, res) => {
  try {
    const { ipPort } = req.body || {};
    if (!ipPort) return res.status(400).json({ success: false, error: 'Missing ipPort' });
    await proxyPoolService.markProxyDead(ipPort);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/proxy/pool/refresh
 * Force a pool refresh immediately instead of waiting for the cron.
 */
router.post('/pool/refresh', async (req, res) => {
  try {
    const pool = await proxyPoolService.refreshPool();
    res.json({
      success: true,
      pool: pool.map(p => ({ ipPort: p.ipPort, latency: p.latency })),
      count: pool.length,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/proxy/test?ipPort=...
 * Manually test a specific proxy (debugging).
 */
router.get('/test', async (req, res) => {
  const { ipPort } = req.query;
  if (!ipPort) return res.status(400).json({ success: false, error: 'Missing ipPort' });
  try {
    const result = await proxyPoolService.manualTestProxy(ipPort);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;