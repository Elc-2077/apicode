/**
 * 密钥与敏感信息处理：
 *   1. maskSecrets(text, extra) —— 把日志 / trace / 错误信息里的 API Key、令牌、Bearer 头等替换成 ***
 *   2. encryptSecret / decryptSecret —— 用本机密钥文件（~/.api-usage-tracker/.key，0600）做 AES-256-GCM 加密
 *   3. encryptConfig / decryptConfig —— 对 config.json 中的 apiKey 字段做透明加密（enc:v1:<base64>）
 *
 * 加密密钥：优先环境变量 APICODE_CONFIG_KEY（32+ 字节口令，经 scrypt 派生），否则读取/生成
 * ~/.api-usage-tracker/.key（32 字节随机数，hex 存储）。未加密的明文配置照常可读（向后兼容）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ENC_PREFIX = 'enc:v1:';

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,                       // OpenAI / Anthropic 风格
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,                  // GitHub token
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,                      // Google API key
  /\bAKIA[0-9A-Z]{16}\b/g,                            // AWS access key id
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,                // Slack token
  /\b(?:Bearer|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi,   // Authorization 头
  /("?(?:apiKey|api_key|token|password|secret|accessToken)"?\s*[:=]\s*"?)([^"\s,}]{8,})/gi
];

function maskSecrets(text, extraSecrets) {
  let s = String(text == null ? '' : text);
  const extras = (Array.isArray(extraSecrets) ? extraSecrets : extraSecrets ? [extraSecrets] : [])
    .map(x => String(x || '')).filter(x => x.length >= 6);
  for (const sec of extras) s = s.split(sec).join('***');
  for (const re of SECRET_PATTERNS) {
    s = s.replace(re, (...args) => {
      // 带捕获组前缀的规则（key=value）保留前缀
      if (args.length >= 4 && typeof args[1] === 'string' && /[:=]/.test(args[0])) return args[1] + '***';
      if (/^(Bearer|token)\s/i.test(args[0])) return args[0].split(/\s+/)[0] + ' ***';
      return '***';
    });
  }
  return s;
}

function maskFields(obj, extraSecrets) {
  if (obj == null) return obj;
  if (typeof obj === 'string') return maskSecrets(obj, extraSecrets);
  if (typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(v => maskFields(v, extraSecrets));
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/^(apiKey|api_key|token|accessToken|password|secret|authorization)$/i.test(k) && typeof v === 'string' && v) { out[k] = '***'; continue; }
    out[k] = maskFields(v, extraSecrets);
  }
  return out;
}

function keyFile() {
  return process.env.APICODE_KEY_FILE || path.join(os.homedir(), '.api-usage-tracker', '.key');
}

function deriveKey() {
  const pass = process.env.APICODE_CONFIG_KEY;
  if (pass && pass.length >= 8) return crypto.scryptSync(pass, 'apicode-config-v1', 32);
  const file = keyFile();
  try {
    const hex = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
  } catch (e) { /* 生成新密钥 */ }
  const key = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (e) { /* Windows 上忽略 */ }
  } catch (e) { /* 无法写密钥文件时仍返回内存密钥（仅本次进程可解密） */ }
  return key;
}

function encryptSecret(plain, key) {
  if (plain == null || plain === '') return plain;
  const k = key || deriveKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ENC_PREFIX + Buffer.concat([iv, tag, ct]).toString('base64');
}

function isEncrypted(v) {
  return typeof v === 'string' && v.startsWith(ENC_PREFIX);
}

function decryptSecret(value, key) {
  if (!isEncrypted(value)) return value;
  try {
    const k = key || deriveKey();
    const raw = Buffer.from(value.slice(ENC_PREFIX.length), 'base64');
    if (raw.length < 29) return value;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ct = raw.subarray(28);
    const d = crypto.createDecipheriv('aes-256-gcm', k, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch (e) {
    return value;
  }
}

/** 对配置对象中的 apiKey 字段做透明加/解密（返回新对象，不修改入参） */
function mapApiKeys(config, fn) {
  if (!config || typeof config !== 'object') return config;
  const out = Object.assign({}, config);
  if (Array.isArray(out.apis)) {
    out.apis = out.apis.map(a => (a && typeof a === 'object' && typeof a.apiKey === 'string' && a.apiKey) ? Object.assign({}, a, { apiKey: fn(a.apiKey) }) : a);
  }
  if (typeof out.apiKey === 'string' && out.apiKey) out.apiKey = fn(out.apiKey);
  return out;
}

function encryptConfig(config, key) {
  return mapApiKeys(config, (v) => isEncrypted(v) ? v : encryptSecret(v, key));
}

function decryptConfig(config, key) {
  return mapApiKeys(config, (v) => isEncrypted(v) ? decryptSecret(v, key) : v);
}

module.exports = { ENC_PREFIX, maskSecrets, maskFields, encryptSecret, decryptSecret, isEncrypted, encryptConfig, decryptConfig, keyFile, deriveKey };
