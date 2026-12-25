import { Router } from 'express';
import { getStorageReport, runStorageCleanup } from '../storage/storageStatus';

export const storageRouter = Router();

storageRouter.get('/status', (_req, res) => {
  try {
    res.json(getStorageReport());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to read storage status' });
  }
});

storageRouter.post('/cleanup', (req, res) => {
  const action = String(req.body?.action ?? '').trim();
  if (!action) {
    return res.status(400).json({ error: 'action is required' });
  }
  const allowed = ['maintain', 'vacuum', 'clear-cache', 'clear-jobs', 'clear-sensory'];
  if (!allowed.includes(action)) {
    return res.status(400).json({ error: `action must be one of: ${allowed.join(', ')}` });
  }
  const result = runStorageCleanup(action);
  if (result.error) {
    return res.status(500).json(result);
  }
  res.json(result);
});
