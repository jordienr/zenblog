import { tokenIssuer } from "@/lib/server/management/token-issuer";
import { ingress } from "@/lib/server/management/ingress";
import type { NextApiRequest, NextApiResponse } from "next";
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
      res.status(status).end();
      return;
    }
    const origin = oauthOrigin();
    if (!origin) {
      res.status(404).end();
      return;
    }
    await tokenIssuer(req, res, origin);
  } catch {
    res.status(503).end();
  }
}
