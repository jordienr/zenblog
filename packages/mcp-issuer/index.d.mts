import type { IncomingMessage, ServerResponse } from "node:http";
export function discovery(origin: string): Record<string, unknown>;
export function issuerFor(origin: string): {
  handler(req: IncomingMessage, res: ServerResponse): Promise<void>;
  resolve(
    token: string
  ): Promise<{ digest: string; accessKey: string } | "rate_limited" | null>;
};
