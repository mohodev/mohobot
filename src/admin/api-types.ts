export interface ApiResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}
