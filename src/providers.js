/**
 * 托管通道适配：Azure OpenAI / GitHub Copilot / AWS Bedrock / Google Vertex。
 *
 * 除了内置的 openai / anthropic 直连，config 的 type 还可以是：
 *   - azure    Azure OpenAI：endpoint + deployment + apiVersion + apiKey（api-key 请求头）
 *   - copilot  GitHub Copilot：apiKey 为 GitHub token（或环境变量 GITHUB_COPILOT_TOKEN），
 *              自动用 GitHub token 换取短期 Copilot token（OpenAI 兼容接口）
 *   - bedrock  AWS Bedrock 上的 Claude：可选依赖 @anthropic-ai/bedrock-sdk（未安装时给出安装提示）
 *   - vertex   Google Vertex AI 上的 Claude：可选依赖 @anthropic-ai/vertex-sdk
 *
 * resolveProvider() 返回 { kind: 'openai'|'anthropic', client, model, headers? }。
 */

const crypto = require('crypto');

function cleanBase(b) {
  return String(b || '').trim().replace(/\/+$/, '');
}

const COPILOT_TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token';
const COPILOT_DEFAULT_API = 'https://api.githubcopilot.com';

/** 用 GitHub token 换取 Copilot 短期 token */
async function exchangeCopilotToken(githubToken, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (!githubToken) throw new Error('Copilot 通道需要 GitHub token（config.apiKey 或环境变量 GITHUB_COPILOT_TOKEN）');
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 不支持 fetch，无法换取 Copilot token');
  const res = await fetchImpl(COPILOT_TOKEN_URL, {
    headers: {
      Authorization: `token ${githubToken}`,
      Accept: 'application/json',
      'User-Agent': 'apicode-cli'
    }
  });
  if (!res.ok) throw new Error(`换取 Copilot token 失败：HTTP ${res.status}`);
  const data = await res.json();
  if (!data || !data.token) throw new Error('Copilot token 响应缺少 token');
  const endpoints = data.endpoints && (data.endpoints.api || data.endpoints.origin);
  return { token: data.token, expiresAt: data.expires_at ? Number(data.expires_at) * 1000 : 0, apiBase: endpoints ? cleanBase(endpoints) : COPILOT_DEFAULT_API };
}

/** Azure OpenAI：OpenAI SDK 客户端选项 */
function azureOptions(config, OpenAI) {
  const endpoint = cleanBase(config.baseUrl || process.env.AZURE_OPENAI_ENDPOINT);
  if (!endpoint) throw new Error('Azure 通道需要 baseUrl（形如 https://<资源名>.openai.azure.com）');
  const deployment = String(config.deployment || config.model || '').trim();
  if (!deployment) throw new Error('Azure 通道需要 deployment（或 model）');
  const apiVersion = String(config.apiVersion || process.env.AZURE_OPENAI_API_VERSION || '2024-10-21');
  const apiKey = config.apiKey || process.env.AZURE_OPENAI_API_KEY || '';
  const baseURL = `${endpoint}/openai/deployments/${encodeURIComponent(deployment)}`;
  return {
    client: new OpenAI({
      apiKey,
      baseURL,
      defaultHeaders: { 'api-key': apiKey },
      defaultQuery: { 'api-version': apiVersion }
    }),
    model: deployment
  };
}

function createBedrockClient(config) {
  let mod;
  try { mod = require('@anthropic-ai/bedrock-sdk'); } catch (e) {
    throw new Error('Bedrock 通道需要可选依赖 @anthropic-ai/bedrock-sdk：请运行 npm install -g @anthropic-ai/bedrock-sdk 后重试（或改用 type=anthropic 直连）');
  }
  const AnthropicBedrock = mod.AnthropicBedrock || mod.default || mod;
  const opts = {
    awsRegion: config.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1'
  };
  if (config.apiKey) {
    // Bedrock API Key（bearer token）
    opts.apiKey = config.apiKey;
  } else {
    opts.awsAccessKey = process.env.AWS_ACCESS_KEY_ID;
    opts.awsSecretKey = process.env.AWS_SECRET_ACCESS_KEY;
    if (process.env.AWS_SESSION_TOKEN) opts.awsSessionToken = process.env.AWS_SESSION_TOKEN;
  }
  return new AnthropicBedrock(opts);
}

function createVertexClient(config) {
  let mod;
  try { mod = require('@anthropic-ai/vertex-sdk'); } catch (e) {
    throw new Error('Vertex 通道需要可选依赖 @anthropic-ai/vertex-sdk：请运行 npm install -g @anthropic-ai/vertex-sdk 后重试（或改用 type=anthropic 直连）');
  }
  const AnthropicVertex = mod.AnthropicVertex || mod.default || mod;
  const projectId = config.projectId || process.env.GOOGLE_CLOUD_PROJECT || process.env.ANTHROPIC_VERTEX_PROJECT_ID;
  const region = config.region || process.env.CLOUD_ML_REGION || 'us-east5';
  if (!projectId) throw new Error('Vertex 通道需要 projectId（config.projectId、GOOGLE_CLOUD_PROJECT 或 ANTHROPIC_VERTEX_PROJECT_ID）');
  const opts = { projectId, region };
  if (config.apiKey) opts.googleAuth = undefined;
  if (config.accessToken) opts.accessToken = config.accessToken;
  if (config.credentials) opts.googleAuth = { credentials: config.credentials };
  return new AnthropicVertex(opts);
}

/**
 * 根据 config 创建底层客户端。
 * @returns {Promise<{kind:'openai'|'anthropic', client:object, model:string}>}
 */
async function resolveProvider(config, opts = {}) {
  const type = String(config.type || 'openai').toLowerCase();
  const OpenAI = opts.OpenAI || require('openai');
  const Anthropic = opts.Anthropic || require('@anthropic-ai/sdk');

  if (type === 'azure') {
    const r = azureOptions(config, OpenAI);
    return { kind: 'openai', client: r.client, model: r.model, provider: 'azure' };
  }
  if (type === 'copilot') {
    const cached = opts.copilotToken || config._copilotToken;
    let tok = cached && cached.expiresAt > Date.now() + 60000 ? cached : null;
    if (!tok) {
      const gh = config.apiKey || process.env.GITHUB_COPILOT_TOKEN || process.env.GITHUB_TOKEN || '';
      tok = await exchangeCopilotToken(gh, { fetchImpl: opts.fetchImpl });
      try { config._copilotToken = tok; } catch (e) { /* ignore */ }
    }
    const baseURL = cleanBase(config.baseUrl || tok.apiBase || COPILOT_DEFAULT_API);
    const client = new OpenAI({
      apiKey: tok.token,
      baseURL,
      defaultHeaders: {
        'Editor-Version': 'vscode/1.95.0',
        'Editor-Plugin-Version': 'copilot-chat/0.24.0',
        'Copilot-Integration-Id': 'vscode-chat',
        'User-Agent': 'GitHubCopilotChat/0.24.0'
      }
    });
    return { kind: 'openai', client, model: config.model, provider: 'copilot' };
  }
  if (type === 'bedrock') {
    const client = createBedrockClient(config);
    return { kind: 'anthropic', client, model: config.model, provider: 'bedrock' };
  }
  if (type === 'vertex') {
    const client = createVertexClient(config);
    return { kind: 'anthropic', client, model: config.model, provider: 'vertex' };
  }
  // 直连
  let b = cleanBase(config.baseUrl);
  if (!b) b = type === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1';
  if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
  if (type === 'anthropic') {
    const baseURL = b.replace(/\/v1$/i, '') || undefined;
    return { kind: 'anthropic', client: new Anthropic({ apiKey: config.apiKey, baseURL, defaultHeaders: config.headers || undefined }), model: config.model, provider: 'anthropic' };
  }
  const baseURL = /\/v1$/i.test(b) ? b : b + '/v1';
  const clientOpts = { apiKey: config.apiKey, baseURL };
  if (config.headers) clientOpts.defaultHeaders = config.headers;
  if (config.query) clientOpts.defaultQuery = config.query;
  return { kind: 'openai', client: new OpenAI(clientOpts), model: config.model, provider: 'openai' };
}

/** 供测试/校验使用：离线签名工具（HMAC-SHA256） */
function hmacHex(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest('hex');
}

module.exports = { resolveProvider, exchangeCopilotToken, azureOptions, createBedrockClient, createVertexClient, hmacHex, COPILOT_TOKEN_URL, COPILOT_DEFAULT_API };
