import { getDb } from '../db/index';
import { logger } from '../observability/logger';
import { keyManager } from '../keyManager';
import { localAiManager } from '../localAiManager';

// ── Types ───────────────────────────────────────────────────────

type ProviderType = 'openai-compatible' | 'gemini' | 'claude' | 'ollama' | 'huggingface';
type ProviderTier = 1 | 2 | 3 | 4;
type HealthStatus = 'healthy' | 'degraded' | 'down';
type CircuitState = 'closed' | 'open' | 'half-open';
export type Complexity = 'simple' | 'medium' | 'complex' | 'reasoning';

export interface ProviderConfig {
  name: string;
  type: ProviderType;
  baseUrl?: string;
  models: string[];
  rateLimit: number;
  tier: ProviderTier;
  local?: boolean;
  apiKeyEnvVar?: string;
  supportsEmbeddings?: boolean;
  supportsStreaming?: boolean;
  supportsVision?: boolean;
}

interface ProviderState {
  config: ProviderConfig;
  status: HealthStatus;
  lastChecked: number;
  failureCount: number;
  consecutiveSuccesses: number;
  circuitState: CircuitState;
  circuitFailures: number;
  circuitOpenedAt: number;
  tokens: number;
  lastTokenRefill: number;
  totalRequests: number;
  totalTokens: number;
  estimatedCost: number;
  lastLatency: number;
}

export interface RouteResult {
  provider: string;
  model: string;
  estimatedLatency: number;
}

export interface OmninetOptions {
  maxTokens?: number;
  temperature?: number;
  model?: string;
  stream?: boolean;
  signal?: AbortSignal;
  /** Client-selected tier: 'local' | 'flash' | 'pro'. Influences provider ranking. */
  clientTier?: string;
  /** Audit (cost honesty): called once with the provider+model that ACTUALLY
   *  served the stream — the router's requested tier is not the truth when
   *  fallbacks kick in. */
  onProviderUsed?: (info: { provider: string; model: string }) => void;
  /** Audit T1: native function-calling. When present AND the serving provider
   *  supports the tools API, the model may answer with structured tool calls
   *  instead of the ## TOOL_CALLS text protocol. onToolCalls receives them. */
  tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  onToolCalls?: (calls: Array<{ name: string; args: Record<string, unknown> }>) => void;
}

// ── Provider Registry ───────────────────────────────────────────

const PROVIDER_CONFIGS: ProviderConfig[] = [
  { name: 'openai', type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o', 'gpt-4o-mini'], rateLimit: 60, tier: 3, apiKeyEnvVar: 'OPENAI_API_KEY', supportsStreaming: true, supportsVision: true },
  { name: 'groq', type: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', models: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'], rateLimit: 30, tier: 2, apiKeyEnvVar: 'GROQ_API_KEY', supportsStreaming: true },
  { name: 'gemini', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview'], rateLimit: 60, tier: 3, apiKeyEnvVar: 'GOOGLE_GEMINI_API_KEY', supportsStreaming: true, supportsVision: true },
  { name: 'bai', type: 'openai-compatible', baseUrl: 'https://api.b.ai/v1', models: ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'hy3', 'mimo-v2.5', 'qwen3.8-flash'], rateLimit: 60, tier: 1, apiKeyEnvVar: 'BAI_API_KEY', supportsStreaming: true, supportsVision: true },
  { name: 'deepseek', type: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'], rateLimit: 50, tier: 3, apiKeyEnvVar: 'DEEPSEEK_API_KEY', supportsStreaming: true },
  { name: 'claude', type: 'claude', baseUrl: 'https://api.anthropic.com/v1', models: ['claude-3-haiku'], rateLimit: 5, tier: 3, apiKeyEnvVar: 'ANTHROPIC_API_KEY', supportsStreaming: true },
  { name: 'ollama', type: 'ollama', baseUrl: 'http://localhost:11434', models: ['llama3', 'mistral'], rateLimit: 9999, tier: 4, local: true, supportsStreaming: true, supportsEmbeddings: true },
  { name: 'openrouter', type: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', models: ['meta-llama/llama-3.3-70b-instruct:free', 'deepseek/deepseek-chat-v3.1:free', 'google/gemini-2.0-flash-exp:free'], rateLimit: 30, tier: 2, apiKeyEnvVar: 'OPENROUTER_API_KEY', supportsStreaming: true },
  { name: 'huggingface', type: 'huggingface', baseUrl: 'https://api-inference.huggingface.co', models: ['meta-llama/Llama-3.1-8B'], rateLimit: 10, tier: 4, apiKeyEnvVar: 'HUGGINGFACE_API_KEY', supportsEmbeddings: true },
  // Last-resort provider: local llama-server running the GGUF model.
  // Used when all remote providers fail. The GGUF is loaded at boot by
  // server/index.ts; if it can't start, this provider is unreachable but
  // harmless (fetch fails, generator falls through).
  { name: 'local-gguf', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:11436/v1', models: ['local'], rateLimit: 30, tier: 4, local: true, supportsStreaming: true },
];

// ── Query Classification ─────────────────────────────────────────


/**
 * Cap a prompt to `limit` chars WITHOUT dropping the user query. The agent
 * system prompt (179-tool catalog) can exceed provider input budgets; the
 * [User query] block sits at the very end and MUST survive truncation.
 */
export function capPromptKeepingQuery(prompt: string, limit: number): string {
  if (prompt.length <= limit) return prompt;
  const marker = prompt.lastIndexOf('[User query]');
  if (marker === -1) return prompt.slice(0, limit);
  const head = prompt.slice(0, marker);
  const tail = prompt.slice(marker);
  if (tail.length <= limit) {
    const headBudget = Math.max(limit - tail.length, 1000);
    return head.slice(0, headBudget) + '\n\n[…truncated context…]\n\n' + tail;
  }
  // The query plus tool results alone are too long (small local models then
  // spend minutes on prompt processing). Keep the query line and the first part
  // of the tool output, and give the system prompt a small share.
  const headBudget = Math.min(head.length, Math.max(Math.floor(limit * 0.25), 800));
  const tailBudget = Math.max(limit - headBudget, 1000);
  return (
    head.slice(0, headBudget) +
    '\n\n[…truncated context…]\n\n' +
    tail.slice(0, tailBudget) +
    '\n\n[…truncated tool output…]'
  );
}

export function classifyComplexity(query: string): Complexity {
  if (!query || query.length < 20) return 'simple';

  const lower = query.toLowerCase();

  if (/^\d+\s*[+\-*/]\s*\d/.test(lower) || lower.includes('calculate') || lower.includes('compute') || lower.includes('reason') || lower.includes('logic') || lower.includes('proof') || lower.includes('equation') || lower.includes('formula') || lower.includes('solve')) {
    return 'reasoning';
  }

  if (lower.includes('compare') || lower.includes('correlation') || lower.includes('versus') || lower.includes(' vs ') || lower.includes('synthesize') || lower.includes('comprehensive') || lower.includes('detailed analysis') || lower.includes('research') || lower.includes('investigate')) {
    return 'complex';
  }

  if (lower.includes('weather') || lower.includes('earthquake') || lower.includes('hazard') || lower.includes('risk') || lower.includes('forecast') || lower.includes('scan') || lower.includes('what is') || lower.includes('show me') || lower.includes('status') || lower.includes('check')) {
    return 'medium';
  }

  return 'medium';
}

// ── Omninet ──────────────────────────────────────────────────────

export class Omninet {
  private providers: ProviderState[] = [];
  private initialized = false;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private monthlyBudgetCap = 0;

  init(): void {
    if (this.initialized) return;
    this.ensureTable();
    this.providers = PROVIDER_CONFIGS.map(config => {
      const saved = this.loadState(config.name);
      // Never carry a stale 'down' from a previous run into a fresh boot —
      // reset to 'degraded' so providers with valid keys are immediately
      // usable and the periodic health check can promote them back to healthy.
      const status: HealthStatus = config.local
        ? 'healthy'
        : 'degraded'; // boot conservative; the 2-min health check promotes real keys to healthy
      return {
        config,
        status,
        lastChecked: (saved?.last_checked as number) ?? (saved?.lastChecked as number) ?? 0,
        failureCount: (saved?.failure_count as number) ?? (saved?.failureCount as number) ?? 0,
        consecutiveSuccesses: (saved?.consecutive_successes as number) ?? (saved?.consecutiveSuccesses as number) ?? 0,
        circuitState: 'closed',
        circuitFailures: 0,
        circuitOpenedAt: 0,
        tokens: (saved?.tokens as number) ?? config.rateLimit,
        lastTokenRefill: Date.now(), // start each boot with a full token window
        totalRequests: (saved?.total_requests as number) ?? (saved?.totalRequests as number) ?? 0,
        totalTokens: (saved?.total_tokens as number) ?? (saved?.totalTokens as number) ?? 0,
        estimatedCost: (saved?.estimated_cost as number) ?? (saved?.estimatedCost as number) ?? 0,
        lastLatency: (saved?.last_latency as number) ?? (saved?.lastLatency as number) ?? 1000,
      };
    });
    this.initialized = true;
    this.startHealthChecks();
    void this.triggerImmediateHealthChecks().catch((err) => {
      logger.warn({ err }, 'Omninet initial health check error');
    });
    logger.info({ providerCount: this.providers.length }, 'Omninet initialized');
  }

  private ensureTable(): void {
    try {
      const db = getDb();
      db.exec(`CREATE TABLE IF NOT EXISTS provider_stats (
        provider_name TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'healthy',
        last_checked INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        consecutive_successes INTEGER NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 60,
        last_token_refill INTEGER NOT NULL DEFAULT 0,
        total_requests INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost REAL NOT NULL DEFAULT 0,
        last_latency INTEGER NOT NULL DEFAULT 1000,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
    } catch (e) { logger.warn({ err: e }, 'Omninet provider_stats table creation'); }
  }

  private loadState(providerName: string): Record<string, unknown> | null {
    try {
      const db = getDb();
      return db.prepare('SELECT * FROM provider_stats WHERE provider_name = ?').get(providerName) as Record<string, unknown> | undefined || null;
    } catch (e) { logger.warn({ err: e }, 'Omninet loadState failed'); return null; }
  }

  private persistState(state: ProviderState): void {
    try {
      const db = getDb();
      db.prepare(`
        INSERT INTO provider_stats (provider_name, status, last_checked, failure_count, consecutive_successes, tokens, last_token_refill, total_requests, total_tokens, estimated_cost, last_latency, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(provider_name) DO UPDATE SET
          status = excluded.status, last_checked = excluded.last_checked, failure_count = excluded.failure_count,
          consecutive_successes = excluded.consecutive_successes, tokens = excluded.tokens,
          last_token_refill = excluded.last_token_refill, total_requests = excluded.total_requests,
          total_tokens = excluded.total_tokens, estimated_cost = excluded.estimated_cost,
          last_latency = excluded.last_latency, updated_at = excluded.updated_at
      `).run(
        state.config.name, state.status, state.lastChecked, state.failureCount,
        state.consecutiveSuccesses, state.tokens, state.lastTokenRefill,
        state.totalRequests, state.totalTokens, state.estimatedCost, state.lastLatency,
      );
    } catch (e) { logger.warn({ err: e }, 'Omninet persistState failed'); }
  }

  shutdown(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    for (const state of this.providers) {
      this.persistState(state);
    }
  }

  // ── Health Monitoring ─────────────────────────────────────────

  private startHealthChecks(): void {
    this.healthTimer = setInterval(async () => {
      const pings = this.providers
        .filter(state => !state.config.local)
        .filter(state => {
          const apiKey = this.resolveApiKey(state.config);
          return !!apiKey;
        })
        .map(async (state) => {
          try {
            await this.healthPing(state);
            state.consecutiveSuccesses++;
            state.failureCount = 0;
            if (state.consecutiveSuccesses >= 3) state.status = 'healthy';
          } catch (e) {
            logger.warn({ err: e, provider: state.config.name }, 'Omninet health ping failed');
            state.failureCount++;
            state.consecutiveSuccesses = 0;
            if (state.failureCount >= 5) state.status = 'down';
            else if (state.failureCount >= 3) state.status = 'degraded';
          }
          state.lastChecked = Date.now();
          this.persistState(state);
        });
      await Promise.allSettled(pings);
    }, 120000);
  }

  /**
   * Reload provider statuses when API keys are dynamically configured or updated.
   * Promotes providers with new valid keys from 'down' or initializes them, and
   * triggers an immediate health ping cycle.
   */
  reloadProviders(): void {
    let reloadedCount = 0;
    for (const state of this.providers) {
      if (state.config.apiKeyEnvVar) {
        const key = this.resolveApiKey(state.config);
        if (key && (state.status === 'down' || state.circuitState === 'open')) {
          state.status = 'degraded';
          state.circuitState = 'closed';
          state.circuitFailures = 0;
          state.failureCount = 0;
          reloadedCount++;
        }
      }
    }
    logger.info({ reloadedCount }, 'Omninet reloaded providers after API key update');
    this.triggerImmediateHealthChecks().catch((err) => {
      logger.warn({ err }, 'Omninet immediate health check error');
    });
  }

  async triggerImmediateHealthChecks(): Promise<void> {
    const pings = this.providers.map(async (state) => {
      if (state.config.local) {
        try {
          if (state.config.name === 'ollama') {
            const res = await fetch(`${state.config.baseUrl}/api/tags`, { signal: AbortSignal.timeout(2000) });
            state.status = res.ok ? 'healthy' : 'down';
          } else if (state.config.name === 'local-gguf') {
            // The local model is lazy-loaded: start it, then ping 127.0.0.1
            // ('localhost' can resolve to IPv6 and fail against llama-server).
            await localAiManager.ensureServerRunning();
            const res = await fetch('http://127.0.0.1:11436/health', { signal: AbortSignal.timeout(2000) }).catch(() => null);
            state.status = res?.ok ? 'healthy' : 'degraded';
          } else {
            state.status = 'healthy';
          }
        } catch {
          state.status = 'down';
        }
        state.lastChecked = Date.now();
        this.persistState(state);
        return;
      }

      const apiKey = this.resolveApiKey(state.config);
      if (!apiKey) {
        state.status = 'down';
        this.persistState(state);
        return;
      }

      try {
        await this.healthPing(state);
        state.consecutiveSuccesses++;
        state.failureCount = 0;
        state.status = 'healthy';
      } catch (e) {
        logger.warn({ err: (e as Error).message, provider: state.config.name }, 'Omninet provider check failed');
        state.failureCount++;
        state.consecutiveSuccesses = 0;
        state.status = 'down';
      }
      state.lastChecked = Date.now();
      this.persistState(state);
    });
    await Promise.allSettled(pings);
  }

  private async healthPing(state: ProviderState): Promise<void> {
    const start = Date.now();
    const config = state.config;
    // Ping the LAST listed model: the head model often carries a tiny daily
    // quota (e.g. groq/compound 250 RPD) that health checks would burn in
    // minutes. Last models are typically the cheap high-quota fallbacks.
    const model = config.models[config.models.length - 1];

    try {
      await this.executeProviderCall(config, model, 'hi', { maxTokens: 24, temperature: 0.1, signal: AbortSignal.timeout(20000) });
      state.lastLatency = Date.now() - start;
    } catch (e) {
      const msg = (e as Error).message || '';
      // Only "returned no content" (pure reasoning token burn) is considered alive:
      if (/returned no content/.test(msg)) {
        state.lastLatency = Date.now() - start;
        state.lastChecked = Date.now();
        return;
      }
      // Genuine operational failures (401, 402, 403, 404, 429 quota, network errors) mark the provider unhealthy
      throw e;
    }
  }

  // ── Token Bucket Rate Limiting ────────────────────────────────

  private refillTokens(state: ProviderState): void {
    const now = Date.now();
    const elapsed = now - state.lastTokenRefill;
    const refillAmount = Math.floor(elapsed / 60000 * state.config.rateLimit);
    if (refillAmount > 0) {
      state.tokens = Math.min(state.config.rateLimit, state.tokens + refillAmount);
      state.lastTokenRefill = now;
    }
  }

  private consumeToken(state: ProviderState): boolean {
    this.refillTokens(state);
    if (state.tokens < 1) return false;
    state.tokens--;
    return true;
  }

  // ── Complexity to Tier Mapping ─────────────────────────────────

  private complexityToTier(complexity: Complexity): ProviderTier {
    switch (complexity) {
      case 'simple': return 1;
      case 'medium': return 2;
      case 'complex': return 3;
      case 'reasoning': return 3;
    }
  }

  /** Map client-selected tier string to provider tier. */
  private clientTierToProviderTier(clientTier: string): ProviderTier {
    switch (clientTier) {
      case 'local': return 4;   // local/free providers
      case 'flash': return 2;   // balanced tier
      case 'pro': return 3;     // premium tier (Gemini, DeepSeek, Claude)
      default: return 2;        // fallback to balanced
    }
  }

  // ── Routing Logic ─────────────────────────────────────────────

  /** Resolve the API key for a provider exclusively from KeyManager vault. */
  private resolveApiKey(config: ProviderConfig): string | undefined {
    if (config.apiKeyEnvVar) {
      return keyManager.get(config.apiKeyEnvVar) || undefined;
    }
    return undefined;
  }

  private rankProviders(targetTier: ProviderTier): ProviderState[] {
    const eligible = this.providers.filter(s => {
      if (s.status === 'down') return false;
      // Embedding-only local providers cannot
      // generate text — never route chat/generation traffic to them.
      if (s.config.local && !s.config.supportsStreaming) return false;
      if (s.circuitState === 'open') {
        if (Date.now() - s.circuitOpenedAt > 30000) s.circuitState = 'half-open';
        else return false;
      }
      // Exclude if no API key is configured in the server environment (.env)
      const hasKey = this.resolveApiKey(s.config);
      if (!hasKey && !s.config.local) return false;
      this.refillTokens(s);
      if (s.tokens < 1) return false;
      return true;
    });

    return eligible.sort((a, b) => {
      const statusRank = (s: ProviderState) => s.config.local ? 2 : (s.status === 'healthy' ? 0 : 1);
      const aStatus = statusRank(a);
      const bStatus = statusRank(b);
      if (aStatus !== bStatus) return aStatus - bStatus;
      const aTierDiff = Math.abs(a.config.tier - targetTier);
      const bTierDiff = Math.abs(b.config.tier - targetTier);
      if (aTierDiff !== bTierDiff) return aTierDiff - bTierDiff;
      if (a.config.tier !== b.config.tier) return a.config.tier - b.config.tier;
      return a.lastLatency - b.lastLatency;
    });
  }

  route(query: string, complexity: Complexity, preferredModel?: string, clientTier?: string): RouteResult {
    this.ensureInit();
    // If client explicitly chose a tier, use it; otherwise derive from complexity
    const targetTier = clientTier ? this.clientTierToProviderTier(clientTier) : this.complexityToTier(complexity);
    const sorted = this.rankProviders(targetTier);

    if (sorted.length > 0) {
      const selected = sorted[0];
      const model = preferredModel && selected.config.models.includes(preferredModel) ? preferredModel : selected.config.models[0];
      return { provider: selected.config.name, model, estimatedLatency: selected.lastLatency || 1000 };
    }

    const fallbackLocal = this.providers.find(s => s.config.local && (s.config.type === 'ollama' || s.config.name === 'local-gguf'));
    if (fallbackLocal) {
      return { provider: fallbackLocal.config.name, model: fallbackLocal.config.models[0], estimatedLatency: 100 };
    }
    throw new OmninetError('All AI providers unavailable. Check API keys and provider status.', []);
  }

  // ── Provider API Call ─────────────────────────────────────────

  private async executeProviderCall(config: ProviderConfig, model: string, prompt: string, options?: OmninetOptions): Promise<string> {
    const timeout = options?.signal ? undefined : 30000;
    const signal = options?.signal || (timeout ? AbortSignal.timeout(timeout) : undefined);

    switch (config.type) {
      case 'openai-compatible':
        return this.callOpenAI(config, model, prompt, options, signal);
      case 'gemini':
        return this.callGemini(config, model, prompt, options, signal);
      case 'claude':
        return this.callClaude(config, model, prompt, options, signal);
      case 'ollama':
        return this.callOllama(config, model, prompt, options, signal);
      case 'huggingface':
        return this.callHuggingFace(config, model, prompt, options, signal);
      default:
        throw new Error(`${config.name}: unsupported type ${config.type}`);
    }
  }

  private async callOpenAI(config: ProviderConfig, model: string, prompt: string, options?: OmninetOptions, signal?: AbortSignal): Promise<string> {
    const apiKey = this.resolveApiKey(config) || '';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    const isLocalGguf = config.name === 'local-gguf';
    if (isLocalGguf) localAiManager.beginRequest();
    let resp: Response;
    try {
      resp = await fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: capPromptKeepingQuery(prompt, config.local ? 9000 : config.name === 'groq' ? 12000 : 32000) }],
          // On-device models are slow per token (about 20-40 tok/s on an M1), so a
          // 900-token answer takes 25-30 s. 500 tokens keeps answers useful and fast.
          max_tokens: config.local ? Math.min(options?.maxTokens ?? 500, 500) : (options?.maxTokens ?? 1024),
          temperature: options?.temperature ?? 0.3,
          ...(model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
        }),
      });
    } finally {
      if (isLocalGguf) localAiManager.endRequest();
    }
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`${config.name} HTTP ${resp.status}: ${errBody}`);
    }
    const data = await resp.json() as Record<string, unknown>;
    const msg = (data.choices as Array<Record<string, unknown>>)?.[0]?.message as Record<string, unknown> | undefined;
    // Local GGUF models may put their output in reasoning_content (not content).
    // Fall back to reasoning_content when content is empty.
    const content = msg?.content as string | undefined;
    if (content && content.trim()) return content;
    const reasoning = msg?.reasoning_content as string | undefined;
    if (reasoning && reasoning.trim() && (data.choices as Array<Record<string, unknown>>)?.[0] && JSON.stringify((data.choices as Array<Record<string, unknown>>)[0]).includes('"finish_reason":"length"') === false) return reasoning;
    // No usable output (or all tokens consumed by cut-off reasoning) — treat as a
    // failure so the router moves to the next model/provider instead of yielding
    // an empty answer.
    throw new Error(`${config.name}/${model} returned no content`);
  }

  private async callGemini(config: ProviderConfig, model: string, prompt: string, options?: OmninetOptions, signal?: AbortSignal): Promise<string> {
    const apiKey = this.resolveApiKey(config) || '';
    if (!apiKey) throw new Error('Gemini API key not configured. Set GOOGLE_GEMINI_API_KEY in .env');

    // Try multiple models in order of preference — if the first fails with 429/404, try the next
    const modelsToTry = [model, ...config.models.filter(m => m !== model)];
    let lastError: Error | undefined;
    let bestError: Error | undefined; // Keep the first actionable error (quota > generic)

    for (const currentModel of modelsToTry) {
      const maxRetries = 1;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (attempt > 0) {
          const base = Math.min(1000 * Math.pow(2, attempt), 16000);
          const jitter = Math.random() * 1000;
          await new Promise(r => setTimeout(r, base + jitter));
          if (signal?.aborted) throw new Error('Request aborted');
        }
        try {
          const attemptSignal = signal || AbortSignal.timeout(30000);
          const resp = await fetch(`${config.baseUrl}/models/${currentModel}:generateContent?key=${apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: attemptSignal,
            body: JSON.stringify({
              contents: [{ parts: [{ text: capPromptKeepingQuery(prompt, 30000) }] }],
              generationConfig: { temperature: options?.temperature ?? 0.3, maxOutputTokens: options?.maxTokens ?? 2048 },
              toolConfig: { functionCallingConfig: { mode: 'NONE' } },
            }),
          });
          if (resp.status === 429 || resp.status === 503) {
            const body = await resp.text().catch(() => '');
            const isQuota = body.includes('quota');
            const err = new Error(`Gemini ${currentModel}: HTTP ${resp.status}${isQuota ? ' (quota exceeded — enable Generative Language API at https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com)' : ' (transient)'}`);
            lastError = err;
            // Prefer the first actionable error (quota) over later generic ones
            if (isQuota && !bestError) bestError = err;
            else if (!bestError) bestError = err;
            logger.warn({ status: resp.status, model: currentModel, attempt: attempt + 1, isQuota }, 'Gemini transient error, retrying');
            continue;
          }
          if (resp.status === 404) {
            lastError = new Error(`Gemini ${currentModel}: model not found — trying next model`);
            if (!bestError) bestError = lastError;
            logger.info({ model: currentModel }, 'Gemini model not found, trying next');
            break; // break retry loop, try next model
          }
          if (!resp.ok) {
            const body = await resp.text().catch(() => '');
            const err = new Error(`Gemini ${currentModel}: HTTP ${resp.status} — ${body.slice(0, 200)}`);
            lastError = err;
            if (!bestError) bestError = err;
            throw err;
          }
          const data = await resp.json() as Record<string, unknown>;
          const text = (((data.candidates as Array<Record<string, unknown>>)?.[0]?.content as Record<string, unknown>)?.parts as Array<Record<string, unknown>>)?.[0]?.text as string || '';
          if (!text && !data.candidates) {
            throw new Error(`Gemini ${currentModel}: empty response — ${JSON.stringify(data).slice(0, 200)}`);
          }
          return text;
        } catch (e) {
          lastError = e as Error;
          if ((e as Error).name === 'AbortError' || (e as Error).message?.includes('abort') || (e as Error).message?.includes('timed out')) {
            throw new Error(`Gemini ${currentModel}: request timed out`);
          }
          if (attempt < maxRetries) continue;
        }
      }
    }
    throw bestError || lastError || new Error('Gemini: all models and retries exhausted. Check API key and billing at https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com');
  }

  private async callClaude(config: ProviderConfig, model: string, prompt: string, options?: OmninetOptions, signal?: AbortSignal): Promise<string> {
    const apiKey = this.resolveApiKey(config) || '';
    const resp = await fetch(`${config.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey!, 'anthropic-version': '2023-06-01' },
      signal,
      body: JSON.stringify({
        model,
        max_tokens: options?.maxTokens ?? 1024,
        messages: [{ role: 'user', content: prompt.slice(0, 20000) }],
      }),
    });
    if (!resp.ok) throw new Error(`Claude HTTP ${resp.status}`);
    const data = await resp.json() as Record<string, unknown>;
    return (data.content as Array<Record<string, unknown>>)?.[0]?.text as string || '';
  }

  private async callOllama(config: ProviderConfig, model: string, prompt: string, options?: OmninetOptions, signal?: AbortSignal): Promise<string> {
    const resp = await fetch(`${config.baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: signal || AbortSignal.timeout(60000),
      body: JSON.stringify({
        model,
        prompt,
        stream: false,
        options: { temperature: options?.temperature ?? 0.3, num_predict: options?.maxTokens ?? 2048 },
      }),
    });
    if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}`);
    const data = await resp.json() as Record<string, unknown>;
    return (data.response as string) || '';
  }

  private async callHuggingFace(config: ProviderConfig, model: string, prompt: string, options?: OmninetOptions, signal?: AbortSignal): Promise<string> {
    const apiKey = this.resolveApiKey(config) || '';
    const resp = await fetch(`${config.baseUrl}/models/${model}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      signal: signal || AbortSignal.timeout(60000),
      body: JSON.stringify({
        inputs: prompt.slice(0, 4000),
        parameters: { max_new_tokens: options?.maxTokens ?? 500, temperature: options?.temperature ?? 0.3 },
      }),
    });
    if (!resp.ok) throw new Error(`HuggingFace HTTP ${resp.status}`);
    const data: unknown = await resp.json();
    return Array.isArray(data) ? ((data as Array<Record<string, unknown>>)[0]?.generated_text as string || '') : ((data as Record<string, unknown>)?.generated_text as string || '');
  }

  // ── Provider Embedding API ─────────────────────────────────────

  private getEmbeddingProviders(): ProviderState[] {
    return this.providers.filter(s => s.config.supportsEmbeddings && s.status !== 'down');
  }

  // ── Circuit Breaker ────────────────────────────────────────────

  private recordFailure(state: ProviderState): void {
    state.circuitFailures++;
    if (state.circuitFailures >= 5) {
      state.circuitState = 'open';
      state.circuitOpenedAt = Date.now();
    }
  }

  private recordSuccess(state: ProviderState): void {
    state.circuitFailures = 0;
    state.circuitState = 'closed';
  }

  // ── Generate Text ─────────────────────────────────────────────

  async generateText(prompt: string, options?: OmninetOptions): Promise<string> {
    this.ensureInit();
    const complexity = classifyComplexity(prompt);
    const routeResult = this.route(prompt, complexity, options?.model);
    let state = this.providers.find(s => s.config.name === routeResult.provider)!;

    let lastError: Error | undefined;
    const backoff = [1000, 2000, 4000];

    for (let attempt = 0; attempt <= 2; attempt++) {
      if (attempt > 0 && lastError) {
        await new Promise(r => setTimeout(r, backoff[attempt - 1]));
      }
      try {
        if (!this.consumeToken(state)) {
          throw new OmninetError(`${state.config.name} rate limit exceeded`, [routeResult]);
        }
        const result = await this.executeProviderCall(state.config, routeResult.model, prompt, options);
        state.totalTokens += prompt.length + result.length;
        this.recordSuccess(state);
        this.persistState(state);
        return result;
      } catch (e) {
        lastError = e as Error;
        this.recordFailure(state);
        state.status = 'degraded';
        // Quota/auth/billing failures never reached the model — refund the token
        // so the provider isn't locally starved while its quota window resets.
        if (/HTTP 429|HTTP 402|HTTP 403|HTTP 404/.test(lastError.message || '')) state.tokens++;
        this.persistState(state);

        if (attempt < 2) {
          const fallbackRoutes = this.getFallbackRoutes(routeResult);
          if (fallbackRoutes.length > 0) {
            const fb = fallbackRoutes[0];
            routeResult.provider = fb.provider;
            routeResult.model = fb.model;
            const fbState = this.providers.find(s => s.config.name === fb.provider);
            if (fbState) state = fbState;
            continue;
          }
        }

        let localProvider: typeof this.providers[0] | undefined;
        try {
          localProvider = this.providers.find(s => s.config.local && (s.config.type === 'ollama' || s.config.name === 'local-gguf') && s.circuitState !== 'open');
          if (localProvider) {
            // The on-device model is lazy-loaded: start llama-server (if a GGUF is
            // installed) before calling it, otherwise the fetch fails on port 11436.
            if (localProvider.config.name === 'local-gguf') {
              const started = await localAiManager.ensureServerRunning();
              if (started) {
                // Give the server a moment to finish loading the weights.
                for (let i = 0; i < 30; i++) {
                  try {
                    const ping = await fetch('http://127.0.0.1:11436/v1/models', { signal: AbortSignal.timeout(2000) });
                    if (ping.ok) break;
                  } catch { /* still loading */ }
                  await new Promise(r => setTimeout(r, 1000));
                }
              }
            }
            const localModel = localProvider.config.type === 'ollama' ? 'llama3' : 'local';
            localAiManager.beginRequest();
            try {
              return await this.executeProviderCall(localProvider.config, localModel, prompt, { ...options, maxTokens: 1024 });
            } finally {
              localAiManager.endRequest();
            }
          }
        } catch (e) {
          if (localProvider) {
            localProvider.circuitState = 'open';
            localProvider.circuitOpenedAt = Date.now();
          }
          logger.warn({ err: e }, 'Omninet local fallback also failed; opened circuit for 30s');
        }
      }
    }

    throw new OmninetError(
      'All AI providers are currently unavailable. Check API keys and try again later.',
      [{ provider: routeResult.provider, model: routeResult.model, estimatedLatency: 0 }],
    );
  }

  private getFallbackRoutes(current: RouteResult): RouteResult[] {
    return this.providers
      .filter(s => s.config.name !== current.provider && s.status !== 'down' && s.circuitState !== 'open')
      .sort((a, b) => a.config.tier - b.config.tier || a.lastLatency - b.lastLatency)
      .map(s => ({ provider: s.config.name, model: s.config.models[0], estimatedLatency: s.lastLatency }));
  }

  // ── Generate Embedding ────────────────────────────────────────

  async generateEmbedding(text: string): Promise<Float32Array> {
    this.ensureInit();
    if (!text) return new Float32Array(768);

    try {
      return await this.callLocalEmbedding(text);
    } catch (e) {
      logger.warn({ err: e }, 'Omninet local embedding failed, trying API');
      for (const state of this.getEmbeddingProviders()) {
        if (state.config.local) continue;
        try {
          return await this.callApiEmbedding(state.config, text);
        } catch (e2) { logger.warn({ err: e2 }, 'Omninet API embedding failed'); }
      }
    }

    return new Float32Array(768);
  }

  private async callLocalEmbedding(text: string): Promise<Float32Array> {
    if (!text) return new Float32Array(768);

    // 1. If local llama-server is running on port 8080 with embedding support, query it
    try {
      const resp = await fetch('http://127.0.0.1:8080/embedding', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(600),
        body: JSON.stringify({ content: text }),
      });
      if (resp.ok) {
        const data = await resp.json() as { embedding?: number[] };
        if (data.embedding && data.embedding.length > 0) {
          const res = new Float32Array(768);
          for (let i = 0; i < Math.min(768, data.embedding.length); i++) {
            res[i] = data.embedding[i];
          }
          return res;
        }
      }
    } catch {
      // llama-server offline or non-responsive — fallback to fast deterministic embedding
    }

    // 2. High-speed zero-dependency deterministic lexical embedding (dim 768)
    const vec = new Float32Array(768);
    const tokens = text.toLowerCase().match(/\w+/g) || [];
    let norm = 0;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      let h1 = 0x811c9dc5;
      let h2 = 0x5bd1e995;
      for (let j = 0; j < tok.length; j++) {
        const c = tok.charCodeAt(j);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ c, 0x5bd1e995);
      }
      const idx1 = Math.abs(h1) % 768;
      const idx2 = Math.abs(h2) % 768;
      vec[idx1] += 1.0;
      vec[idx2] += 0.5;
    }
    for (let i = 0; i < 768; i++) {
      norm += vec[i] * vec[i];
    }
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let i = 0; i < 768; i++) {
        vec[i] /= norm;
      }
    }
    return vec;
  }

  private async callApiEmbedding(config: ProviderConfig, text: string): Promise<Float32Array> {
    if (config.type === 'gemini') {
      const apiKey = this.resolveApiKey(config) || '';
      const resp = await fetch(`${config.baseUrl}/models/gemini-embedding-001:embedContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ content: { parts: [{ text }] } }),
      });
      if (!resp.ok) throw new Error(`Embedding API error: ${resp.status}`);
      const data = await resp.json() as Record<string, unknown>;
      const values = (data.embedding as Record<string, unknown>)?.values as number[];
      if (!values) throw new Error('No embedding values');
      return new Float32Array(values);
    }
    if (config.type === 'openai-compatible') {
      const apiKey = this.resolveApiKey(config);
      const resp = await fetch(`${config.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ model: 'text-embedding-ada-002', input: text }),
      });
      if (!resp.ok) throw new Error(`Embedding error: ${resp.status}`);
      const data = await resp.json() as Record<string, unknown>;
      return new Float32Array((data.data as Array<Record<string, unknown>>)?.[0]?.embedding as number[] || []);
    }
    if (config.type === 'ollama') {
      const resp = await fetch(`${config.baseUrl}/api/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ model: 'llama3', prompt: text }),
      });
      if (!resp.ok) throw new Error(`Ollama embedding error: ${resp.status}`);
      const data = await resp.json() as Record<string, unknown>;
      return new Float32Array(data.embedding as number[] || []);
    }
    throw new Error(`${config.name}: embedding not supported`);
  }

  // ── Generate Stream ──────────────────────────────────────────

  async *generateStream(prompt: string, options?: OmninetOptions): AsyncGenerator<string, void, unknown> {
    this.ensureInit();
    const complexity = classifyComplexity(prompt);
    const targetTier = options?.clientTier ? this.clientTierToProviderTier(options.clientTier) : this.complexityToTier(complexity);
    const candidates = this.rankProviders(targetTier);

    const preferred = options?.model;
    if (preferred && preferred !== 'auto') {
      const slashIdx = preferred.indexOf('/');
      const prefProvider = slashIdx > 0 ? preferred.slice(0, slashIdx) : undefined;
      const prefModel = slashIdx > 0 ? preferred.slice(slashIdx + 1) : preferred;

      candidates.sort((a, b) => {
        const aMatches = (prefProvider && a.config.name === prefProvider) || a.config.models.includes(prefModel);
        const bMatches = (prefProvider && b.config.name === prefProvider) || b.config.models.includes(prefModel);
        if (aMatches && !bMatches) return -1;
        if (!aMatches && bMatches) return 1;
        return 0;
      });
    }

    if (candidates.length === 0) {
      yield 'All AI providers unavailable. Check API keys and provider status.';
      return;
    }

    let lastError: string | undefined;
    let yieldedAny = 0;

    for (const state of candidates) {
      const config = state.config;
      // Try every model on the provider before moving on.
      // modelOverride pins a specific model when the caller explicitly requested one.
      const prefModel = preferred && preferred.includes('/') ? preferred.slice(preferred.indexOf('/') + 1) : preferred;
      const modelList = prefModel && config.models.includes(prefModel)
        ? [prefModel]
        : config.models;
      for (const model of modelList) {
        const apiKey = this.resolveApiKey(config);

        if (!this.consumeToken(state)) break;

        // Bring the on-device model up on first use (it is lazy-loaded).
        if (config.name === 'local-gguf' && !(await localAiManager.ensureServerRunning())) {
          lastError = 'local llama-server is not running';
          continue;
        }

        let started = false;
        let usedReported = false;
        const reportUsed = () => { if (!usedReported) { usedReported = true; options?.onProviderUsed?.({ provider: config.name, model }); } };
        try {
          // Local providers (ollama, local-gguf) route through the non-streaming
          // path: their SSE can carry reasoning_content only, and waiting for the
          // full JSON reliably returns message.content.
          if (config.type === 'openai-compatible' && apiKey && !config.local) {
            // Audit T1: native function-calling for OpenAI-compatible providers
            // (groq/openrouter/openai). Tool-call deltas are accumulated by
            // index and delivered via onToolCalls at stream end.
            const nativeTools = options?.tools && options.tools.length > 0 && config.name !== 'openrouter'
              ? options.tools.slice(0, 60).map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
              : undefined;
            const resp = await fetch(`${config.baseUrl}/chat/completions`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
              signal: options?.signal || AbortSignal.timeout(60000),
              body: JSON.stringify({
                model,
                messages: [{ role: 'user', content: capPromptKeepingQuery(prompt, config.local ? 9000 : config.name === 'groq' ? 16000 : 32000) }],
                max_tokens: model.includes('gpt-oss') ? Math.max(options?.maxTokens ?? 2048, 3500) : (options?.maxTokens ?? 2048),
                temperature: options?.temperature ?? 0.3,
                // Reasoning models (gpt-oss etc.) silently spend the whole token
                // budget on invisible reasoning, yielding empty answers. Cap it.
                // Qwen3 thinking models need reasoning hidden to follow the text
                // tool protocol instead of emitting <tool_call> XML.
                ...(model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
                ...(model.includes('qwen3') ? { reasoning_format: 'hidden' } : {}),
                ...(nativeTools ? { tools: nativeTools, tool_choice: 'auto' } : {}),
                stream: true,
              }),
            });
            if (!resp.ok) {
              state.tokens++; // refund — provider never served this request
              const errBody = await resp.text().catch(() => '');
              throw new Error(`${config.name} HTTP ${resp.status} (${model}) ${errBody.slice(0, 180)}`);
            }
            started = true;
            const reader = resp.body?.getReader();
            if (!reader) throw new Error('No response body');
            const decoder = new TextDecoder();
            let buffer = '';
            let yieldedChars = 0;
            const toolAcc = new Map<number, { name: string; args: string }>();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\n');
              buffer = lines.pop() || '';
              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed === 'data: [DONE]') continue;
                if (trimmed.startsWith('data: ')) {
                  try {
                    const chunk = JSON.parse(trimmed.slice(6));
                    const delta = chunk.choices?.[0]?.delta as { content?: string; tool_calls?: Array<{ index?: number; function?: { name?: string; arguments?: string } }> } | undefined;
                    const content = delta?.content || '';
                    if (content) { reportUsed(); yield content; yieldedChars += content.length; yieldedAny += content.length; }
                    for (const tc of delta?.tool_calls || []) {
                      const idx = tc.index ?? 0;
                      const cur = toolAcc.get(idx) || { name: '', args: '' };
                      if (tc.function?.name) cur.name = tc.function.name;
                      if (tc.function?.arguments) cur.args += tc.function.arguments;
                      toolAcc.set(idx, cur);
                    }
                  } catch (e) { logger.warn({ err: e }, 'Omninet SSE parse error'); }
                }
              }
            }
            if (toolAcc.size > 0 && options?.onToolCalls) {
              reportUsed();
              const calls = [...toolAcc.values()].filter(c => c.name).map(c => {
                let args: Record<string, unknown> = {};
                try { args = JSON.parse(c.args || '{}'); } catch { /* malformed args → empty, normalizer will flag */ }
                return { name: c.name, args };
              });
              if (calls.length > 0) { options.onToolCalls(calls); return; }
            }
            if (yieldedChars === 0) throw new Error(`${config.name}/${model} streamed no content (reasoning-only or empty response)`);
          } else if (config.type === 'gemini') {
          const gApiKey = this.resolveApiKey(config) || '';
          // Audit T1: native function-calling for Gemini (functionDeclarations).
          const geminiTools = options?.tools && options.tools.length > 0
            ? [{ functionDeclarations: options.tools.slice(0, 60).map(t => ({
                name: t.name,
                description: t.description,
                parameters: {
                  type: 'OBJECT',
                  properties: Object.fromEntries(Object.entries((t.parameters?.properties || {}) as Record<string, { description?: string }>).map(([k, v]) => [k, { type: 'STRING', description: v?.description || '' }])),
                },
              })) }]
            : undefined;
          const resp = await fetch(`${config.baseUrl}/models/${model}:streamGenerateContent?alt=sse&key=${gApiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: options?.signal || AbortSignal.timeout(60000),
            body: JSON.stringify({
              contents: [{ parts: [{ text: capPromptKeepingQuery(prompt, 30000) }] }],
              generationConfig: { temperature: options?.temperature ?? 0.3, maxOutputTokens: options?.maxTokens ?? 2048 },
              ...(geminiTools ? { tools: geminiTools, toolConfig: { functionCallingConfig: { mode: 'AUTO' } } } : {}),
            }),
          });
          if (!resp.ok) throw new Error(`Gemini HTTP ${resp.status}`);
          started = true;
          const reader = resp.body?.getReader();
          if (!reader) throw new Error('No response body');
          const decoder = new TextDecoder();
          let buffer = '';
          const geminiCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
              if (line.startsWith('data: ')) {
                try {
                  const chunk = JSON.parse(line.slice(6));
                  // Concatenate ALL text parts, skipping thinking-only parts.
                  const parts = chunk.candidates?.[0]?.content?.parts as Array<{ text?: string; thought?: boolean; functionCall?: { name?: string; args?: Record<string, unknown> } }> | undefined;
                  for (const part of parts || []) {
                    if (part?.functionCall?.name) {
                      geminiCalls.push({ name: part.functionCall.name, args: part.functionCall.args || {} });
                    } else if (part?.text && !part.thought) { reportUsed(); yield part.text; yieldedAny += part.text.length; }
                  }
                } catch (e) { logger.warn({ err: e }, 'Omninet Gemini SSE parse error'); }
              }
            }
          }
          if (geminiCalls.length > 0 && options?.onToolCalls) {
            reportUsed();
            options.onToolCalls(geminiCalls);
            return;
          }
        } else if (config.type === 'claude') {
          const cApiKey = this.resolveApiKey(config) || '';
          if (!cApiKey) throw new Error('Claude: missing ANTHROPIC_API_KEY');
          const resp = await fetch(`${config.baseUrl}/messages`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': cApiKey,
              'anthropic-version': '2023-06-01',
            },
            signal: options?.signal || AbortSignal.timeout(60000),
            body: JSON.stringify({
              model,
              max_tokens: options?.maxTokens ?? 2048,
              stream: true,
              messages: [{ role: 'user', content: capPromptKeepingQuery(prompt, 30000) }],
            }),
          });
          if (!resp.ok) throw new Error(`Claude HTTP ${resp.status}`);
          started = true;
          const reader = resp.body?.getReader();
          if (!reader) throw new Error('No response body');
          const decoder = new TextDecoder();
          let buffer = '';
          let yieldedChars = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
              if (line.startsWith('data: ')) {
                try {
                  const chunk = JSON.parse(line.slice(6));
                  if (chunk.type === 'content_block_delta' && chunk.delta?.text) {
                    reportUsed();
                    yield chunk.delta.text;
                    yieldedChars += chunk.delta.text.length;
                    yieldedAny += chunk.delta.text.length;
                  }
                } catch { /* ignore parse errors */ }
              }
            }
          }
          if (yieldedChars === 0) throw new Error(`Claude ${model} streamed no content`);
        } else {
          const result = await this.executeProviderCall(config, model, prompt, options);
          started = true;
          if (result) { reportUsed(); yield result; }
        }
        this.recordSuccess(state);
        state.totalTokens += prompt.length;
        this.persistState(state);
        return;
      } catch (e) {
        // Quota/auth errors are MODEL-scoped, not provider-wide: another model on
        // the same provider may work (e.g. groq/compound RPD cap vs gpt-oss-20b).
        // Only infra failures count toward the provider circuit breaker.
        // Timeouts DO count — a hanging provider stalls every ask by its timeout.
        const msg = (e as Error).message || '';
        const modelScoped = /HTTP 429|HTTP 402|HTTP 403|HTTP 404|streamed no content/.test(msg);
        if (!modelScoped) this.recordFailure(state);
        lastError = `${config.name}/${model}: ${msg}`;
        if (started && yieldedAny > 0) {
          // Mid-stream failure AFTER content reached the user — surface the break.
          yield `\n\n[Provider ${config.name} failed. ${msg}]`;
          return;
        }
        // started-but-empty (reasoning-only response) or pre-stream failure:
        // nothing reached the user — fall through to the next model/provider.
        logger.warn({ err: e, provider: config.name, model }, 'Omninet provider model failed, trying next model/provider');
        continue;
      }
      }
    }

    yield `\n\n[Provider failed. ${lastError || 'all providers unavailable'}]`;
  }

  // ── Cost Tracking ─────────────────────────────────────────────

  getCostStats(): { totalCost: number; totalRequests: number; byProvider: Record<string, { requests: number; tokens: number; cost: number }> } {
    const byProvider: Record<string, { requests: number; tokens: number; cost: number }> = {};
    let totalCost = 0;
    let totalRequests = 0;
    for (const s of this.providers) {
      byProvider[s.config.name] = {
        requests: s.totalRequests,
        tokens: s.totalTokens,
        cost: s.estimatedCost,
      };
      totalCost += s.estimatedCost;
      totalRequests += s.totalRequests;
    }
    return { totalCost, totalRequests, byProvider };
  }

  getStatus(): Array<{ name: string; status: HealthStatus; tier: ProviderTier; tokens: number; circuitState: CircuitState; lastLatency: number }> {
    return this.providers.map(s => ({
      name: s.config.name,
      status: s.status,
      tier: s.config.tier,
      tokens: s.tokens,
      circuitState: s.circuitState,
      lastLatency: s.lastLatency,
    }));
  }

  getProviderDetails(): Array<{ name: string; type: string; tier: ProviderTier; status: HealthStatus; models: string[]; rateLimit: number; local: boolean; supportsStreaming: boolean; supportsEmbeddings: boolean; tokens: number; lastLatency: number; lastChecked: number; apiKeyEnvVar?: string }> {
    return this.providers.map(s => ({
      name: s.config.name,
      type: s.config.type,
      tier: s.config.tier,
      status: s.status,
      models: s.config.models,
      rateLimit: s.config.rateLimit,
      local: !!s.config.local,
      supportsStreaming: !!s.config.supportsStreaming,
      supportsEmbeddings: !!s.config.supportsEmbeddings,
      tokens: s.tokens,
      lastLatency: s.lastLatency,
      lastChecked: s.lastChecked,
      apiKeyEnvVar: s.config.apiKeyEnvVar,
    }));
  }

  private ensureInit(): void {
    if (!this.initialized) this.init();
  }
}

export class OmninetError extends Error {
  public fallbackRoutes: RouteResult[];
  constructor(message: string, fallbackRoutes: RouteResult[]) {
    super(message);
    this.name = 'OmninetError';
    this.fallbackRoutes = fallbackRoutes;
  }
}

export const omninet = new Omninet();
