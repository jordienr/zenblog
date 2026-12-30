import { ingress } from "@/lib/server/management/ingress";
import type { NextApiRequest, NextApiResponse } from "next";
import { issuerFor } from "@zenblog/mcp-issuer";
import { oauthOrigin } from "@/lib/server/management/oauth";
export const config = { api: { bodyParser: false, externalResolver: true } };
export default async function issuer(
  req: NextApiRequest,
  res: NextApiResponse
) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const status = await ingress(req, "issuer");
    if (status) {
      if (status === 429) res.setHeader("Retry-After", "60");
      res.status(status).end();
      return;
    }
    const origin = oauthOrigin();
    if (!origin) {
      res.status(404).end();
      return;
    }
    await issuerFor(origin).handler(req, res);
  } catch {
    if (!res.headersSent) res.status(503);
    res.end();
  }
}
