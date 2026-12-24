/* eslint-disable @typescript-eslint/no-explicit-any */
import type express from 'express';
import { localAiManager } from '../localAiManager';

export interface LocalAiRouteDeps {
  requireRole: (role: string) => express.RequestHandler;
  omninet: {
    triggerImmediateHealthChecks: () => Promise<unknown>;
  };
  logger: {
    error: (...args: any[]) => void;
  };
}

/**
 * Registers Local AI Model Hub routes (/api/admin/local-ai/*) and legacy
 * backwards-compatible GGUF endpoints (/api/admin/models/gguf*).
 */
export function registerLocalAiRoutes(app: express.Express, deps: LocalAiRouteDeps): void {
  const { requireRole, omninet, logger } = deps;

  app.get('/api/admin/local-ai/device', requireRole('admin'), (_req: express.Request, res: express.Response) => {
    res.json(localAiManager.getDeviceSpecs());
  });

  app.get('/api/admin/local-ai/catalog', requireRole('admin'), (_req: express.Request, res: express.Response) => {
    res.json({
      device: localAiManager.getDeviceSpecs(),
      models: localAiManager.getCuratedCatalog(),
    });
  });

  app.get('/api/admin/local-ai/installed', requireRole('admin'), (_req: express.Request, res: express.Response) => {
    res.json({
      models: localAiManager.listInstalledModels(),
      activeModel: localAiManager.getActiveModelName(),
      isRunning: localAiManager.isProcessRunning(),
      idleUnloadMs: localAiManager.getIdleUnloadMs(),
      lastActivityAt: localAiManager.getLastActivityAt(),
      memory: localAiManager.getMemoryStatus(),
    });
  });

  app.get('/api/admin/local-ai/search', requireRole('admin'), async (req: express.Request, res: express.Response) => {
    try {
      const q = String(req.query.q || '');
      const results = await localAiManager.searchHuggingFaceHub(q);
      res.json({ results });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  app.get('/api/admin/local-ai/repo-files', requireRole('admin'), async (req: express.Request, res: express.Response) => {
    try {
      const repo = String(req.query.repo || '');
      if (!repo) return res.status(400).json({ error: 'repo parameter required' });
      const files = await localAiManager.getRepoFiles(repo);
      res.json({ repo, files });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  app.get('/api/admin/local-ai/download-status', requireRole('admin'), (_req: express.Request, res: express.Response) => {
    res.json(localAiManager.getDownloadStatus());
  });

  app.post('/api/admin/local-ai/download', requireRole('admin'), (req: express.Request, res: express.Response) => {
    const { repoId, fileName, downloadUrl, mmprojFile, mmprojUrl } = req.body || {};
    if (!fileName || !downloadUrl) {
      return res.status(400).json({ error: 'fileName and downloadUrl required' });
    }
    localAiManager.startDownload({
      repoId: repoId || 'huggingface',
      fileName,
      downloadUrl,
      mmprojFile: typeof mmprojFile === 'string' ? mmprojFile : undefined,
      mmprojUrl: typeof mmprojUrl === 'string' ? mmprojUrl : undefined,
    }).catch((err) => {
      logger.error({ err }, '[LocalAi] Download error');
    });
    res.json({ ok: true, message: `Download started for ${fileName}` });
  });

  app.post('/api/admin/local-ai/cancel', requireRole('admin'), (_req: express.Request, res: express.Response) => {
    const result = localAiManager.cancelDownload();
    res.json(result);
  });

  app.post('/api/admin/local-ai/activate', requireRole('admin'), (req: express.Request, res: express.Response) => {
    const { filename } = req.body || {};
    if (!filename) return res.status(400).json({ error: 'filename required' });
    const result = localAiManager.setActiveModel(filename);
    if (result.ok) {
      void omninet.triggerImmediateHealthChecks();
    }
    res.json(result);
  });

  app.delete('/api/admin/local-ai/models/:filename', requireRole('admin'), (req: express.Request, res: express.Response) => {
    const result = localAiManager.deleteModel(req.params.filename);
    if (result.ok) {
      void omninet.triggerImmediateHealthChecks();
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/admin/local-ai/clean-partials', requireRole('admin'), (_req: express.Request, res: express.Response) => {
    const result = localAiManager.cleanOrphanedPartials();
    res.json(result);
  });

  // Legacy backwards-compatible endpoints for older UI callers
  app.get('/api/admin/models/gguf-status', requireRole('admin'), (_req: express.Request, res: express.Response) => {
    const installed = localAiManager.listInstalledModels();
    const dlStatus = localAiManager.getDownloadStatus();
    res.json({
      installed: installed.length > 0,
      size: installed[0]?.sizeBytes || 0,
      models: installed,
      download: dlStatus,
    });
  });

  app.post('/api/admin/models/gguf-download', requireRole('admin'), (_req: express.Request, res: express.Response) => {
    const defaultModel = localAiManager.getCuratedCatalog()[3] || localAiManager.getCuratedCatalog()[0];
    localAiManager
      .startDownload({
        repoId: defaultModel.repo,
        fileName: defaultModel.file,
        downloadUrl: defaultModel.downloadUrl,
        mmprojFile: defaultModel.mmprojFile,
        mmprojUrl: defaultModel.mmprojUrl,
      })
      .catch((err) => logger.error({ err }, 'GGUF legacy download error'));
    res.json({ ok: true, started: true, message: `Model download started: ${defaultModel.file}` });
  });

  app.delete('/api/admin/models/gguf', requireRole('admin'), (_req: express.Request, res: express.Response) => {
    localAiManager.cancelDownload();
    const installed = localAiManager.listInstalledModels();
    let removed = false;
    for (const m of installed) {
      localAiManager.deleteModel(m.filename);
      removed = true;
    }
    res.json({ ok: true, removed });
  });
}
