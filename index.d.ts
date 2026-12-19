// apicode 类型声明（主入口：使用统计 / 拦截器 / 配置管理）
export interface ApiConfig {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  type?: string;
  group?: string;
  createdAt?: string;
  model?: string;
  [key: string]: unknown;
}
export interface ApiRecord {
  ts: number;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  [key: string]: unknown;
}
export function wrapOpenAI<T>(client: T): T;
export function wrapAnthropic<T>(client: T): T;
export function createTrackedFetch(fetchImpl?: typeof fetch): typeof fetch;
export function setupAxiosInterceptor(axios: unknown): void;
export function track(record: Partial<ApiRecord>): void;
export function addRecord(record: Partial<ApiRecord>): ApiRecord;
export function getStats(): Record<string, unknown>;
export function listRecords(limit?: number): ApiRecord[];
export function loadRecords(): ApiRecord[];
export function exportData(): unknown;
export function resetData(): void;
export function listApis(): ApiConfig[];
export function addApi(input: { name: string; baseUrl: string; apiKey: string; type?: string; group?: string }): ApiConfig;
export function getApi(name: string): ApiConfig;
export function removeApi(name: string): void;
export function updateApi(name: string, updates: Partial<ApiConfig>): ApiConfig;
