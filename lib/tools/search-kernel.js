'use strict';

const logger = require('../logger');

const TIERS = {
  free:     ['ddg'],
  standard: ['ddg', 'brave'],
  premium:  ['brave', 'ddg'],
  semantic: ['exa', 'brave', 'ddg'],
  // Generic live-web research only. Seed Metric deliberately stays on premium
  // so its structured sources and legacy Brave → DDG fallbacks do not change.
  generic:  ['tinyfish', 'brave', 'ddg'],
};

const RATE_GAPS_MS = {
  brave: 1000,
};

const TINYFISH_DOMAIN_TYPES = new Set(['web', 'news', 'research_paper']);

class SearchKernel {
  constructor() {
    this._providers = {};
    this._lastCall  = {};
    this._health = {};
  }

  _load() {
    if (!this._providers.ddg)   this._providers.ddg   = require('./duckduckgo');
    if (!this._providers.brave) this._providers.brave = require('./brave-search');
    if (!this._providers.exa)   this._providers.exa   = require('./exa');
    if (!this._providers.tinyfish) this._providers.tinyfish = require('./tinyfish-search');
  }

  _keyOk(provider) {
    if (provider === 'brave') return !!process.env.PLAYGROUND_BRAVE_API;
    if (provider === 'exa')   return !!process.env.EXA_API_KEY;
    if (provider === 'tinyfish') return !!process.env.TINYFISH_API_KEY;
    return true;
  }

  _rateOk(provider) {
    const gap = RATE_GAPS_MS[provider];
    if (!gap) return true;
    const last = this._lastCall[provider] || 0;
    return (Date.now() - last) >= gap;
  }

  _touch(provider) {
    this._lastCall[provider] = Date.now();
  }

  _resolveChain(tier) {
    const chain = TIERS[tier] || TIERS.standard;
    return chain.filter(p => this._keyOk(p));
  }

  async _callProvider(providerName, query, clientIp, format, domainType, providerOptions = {}) {
    const p = this._providers[providerName];
    if (!p) return null;

    if (providerName === 'brave') {
      const opts = { ...providerOptions, ...(format && format !== 'text' ? { format } : {}) };
      return p.execute(query, clientIp, opts);
    }

    if (providerName === 'tinyfish') {
      const opts = { ...providerOptions, domainType };
      if (format && format !== 'text') opts.format = format;
      return p.execute(query, opts);
    }

    return p.execute(query, providerOptions);
  }

  /**
   * Run a single search query through the tier-appropriate provider chain.
   *
   * @param {object} opts
   * @param {string}  opts.query
   * @param {string}  [opts.tier='standard']   free | standard | premium | semantic | generic
   * @param {string}  [opts.clientIp=null]
   * @param {string}  [opts.format='text']     'text' | 'json'
   * @param {string}  [opts.domainType='web']  web | news | research_paper
   * @param {object}  [opts.providerOptions]   Provider-specific search filters
   * @returns {Promise<{ result: string|null, provider: string|null, tier: string, latencyMs: number }>}
   */
  async search({ query, tier = 'standard', clientIp = null, format = 'text', domainType = 'web', providerOptions = {}, signal } = {}) {
    signal?.throwIfAborted();
    if (!query || typeof query !== 'string' || !query.trim()) {
      return { result: null, provider: null, tier, latencyMs: 0 };
    }

    this._load();
    const resolvedDomainType = TINYFISH_DOMAIN_TYPES.has(domainType) ? domainType : 'web';
    const chain  = this._resolveChain(tier);
    const t0     = Date.now();

    for (const providerName of chain) {
      signal?.throwIfAborted();
      let health = this._health[providerName];
      if (!this._rateOk(providerName)) {
        logger.debug(`⏱️ SearchKernel: ${providerName} rate-limited (tier=${tier}), skipping`);
        continue;
      }
      if (tier === 'generic' && health && (health.until > Date.now() || health.probing)) continue;
      if (tier === 'generic') {
        // Mark even the first cold attempt so concurrent requests don't all
        // probe an unavailable provider before its cooldown is established.
        health = health || { until: 0, probing: false };
        health.probing = true;
        this._health[providerName] = health;
      } else if (health) {
        health.probing = true;
      }

      this._touch(providerName);
      const providerStarted = Date.now();
      let result;
      try {
        // TinyFish can take longer than the old 1.5s request limit. Allow one
        // 2.5s attempt, then fall back; shared reservation/settlement time is separate.
        result = await this._callProvider(providerName, query, clientIp, format, resolvedDomainType,
          { ...providerOptions, ...(tier === 'generic' ? {
            timeoutMs: providerName === 'tinyfish' ? 2500 : 3000, maxAttempts: 1
          } : {}), signal });
        if (result) delete this._health[providerName];
        else if (tier === 'generic') this._health[providerName] = { until: Date.now() + 30000, probing: false };
      } catch (error) {
        signal?.throwIfAborted();
        if (error.code === 'AI_CAPACITY') throw error;
        this._health[providerName] = { until: Date.now() + 30000, probing: false };
        result = null;
      } finally {
        if (this._health[providerName]?.probing) this._health[providerName].probing = false;
        logger.debug(`Search provider timing ${JSON.stringify({ provider: providerName, durationMs: Date.now() - providerStarted, success: !!result })}`);
      }
      signal?.throwIfAborted();

      if (result) {
        const latencyMs = Date.now() - t0;
        logger.debug(`🔍 SearchKernel: ${providerName} → ${result.length} chars (tier=${tier}, ${latencyMs}ms)`);
        return { result, provider: providerName, tier, latencyMs };
      }

      logger.debug(`🔍 SearchKernel: ${providerName} returned null (tier=${tier}), trying next`);
    }

    logger.debug(`🔍 SearchKernel: all providers exhausted (tier=${tier})`);
    return { result: null, provider: null, tier, latencyMs: Date.now() - t0 };
  }

  /**
   * Run multiple queries sequentially with a delay between each.
   *
   * @param {object} opts
   * @param {string[]} opts.queries
   * @param {string}   [opts.tier='premium']
   * @param {string}   [opts.clientIp=null]
   * @param {number}   [opts.delayMs=350]
   * @returns {Promise<{ results: string[], providers: string[] }>}
   */
  async searchMulti({ queries, tier = 'premium', clientIp = null, delayMs = 350 } = {}) {
    if (!Array.isArray(queries) || queries.length === 0) {
      return { results: [], providers: [] };
    }

    const results   = [];
    const providers = [];

    for (let i = 0; i < queries.length; i++) {
      const { result, provider } = await this.search({ query: queries[i], tier, clientIp });
      if (result) {
        results.push(`[${queries[i]}]\n${result}`);
        providers.push(provider);
      }
      if (i < queries.length - 1) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }

    return { results, providers };
  }
}

const searchKernel = new SearchKernel();

module.exports = {
  SearchKernel,
  searchKernel,

  // Tool registry interface — allows registry auto-load without warnings
  name: 'search-kernel',
  description: 'Tiered search kernel — TinyFish, DDG, Brave, and Exa behind a unified interface. Tier selects provider chain by use case and availability.',
  parameters: {
    query: { type: 'string', required: true,  description: 'Search query' },
    tier:  { type: 'string', required: false, description: "'free' | 'standard' | 'premium' | 'semantic' | 'generic'" }
  },
  async execute(query, tier = 'standard', clientIp = null) {
    const { result } = await searchKernel.search({ query, tier, clientIp });
    return result;
  },
};
