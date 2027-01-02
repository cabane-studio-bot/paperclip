export class McpOAuthError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400, readonly reason?: string) { super(message); }
}

export class PublicMcpDisabledError extends McpOAuthError {
  constructor() { super("temporarily_unavailable", "This agent connection is disabled. Enable its provider in Settings > Experimental.", 503); }
}
