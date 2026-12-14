export type WebFailure = {
  code: string;
  message: string;
  retryable: boolean;
  http_status?: number;
  retry_after_s?: number;
  action?: string;
};
export class WebError extends Error {
  detail: WebFailure;
  constructor(code: string, message: string, details: Partial<WebFailure> = {}) {
    super(message);
    this.detail = { code, message, retryable: false, ...details };
  }
}
export function forbidden(method: string, path: string) {
  return new WebError(
    "FORBIDDEN_ENDPOINT",
    `${method} ${path} is not on the read-only IBKR Web API allowlist. Order placement, modification, cancellation and reply endpoints are never called.`,
  );
}
