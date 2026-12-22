// 最小 Node 全局声明（离线环境不依赖 @types/node，仅用于 tsc --noEmit 的渐进式类型检查）
declare var require: (id: string) => any;
declare var module: { exports: any };
declare var exports: any;
declare var __dirname: string;
declare var __filename: string;
declare var process: {
  env: Record<string, string | undefined>;
  cwd(): string;
  platform: string;
  argv: string[];
};
declare var Buffer: any;
declare var console: any;
declare var setTimeout: any;
declare var clearTimeout: any;
declare var AbortController: any;
declare var URL: any;
