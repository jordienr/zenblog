import { protect, closed } from "@/lib/server/management/ingress";
import { api } from "@/lib/server/management/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = protect("management", (request: Request) =>
  api.fetch(request)
);
export const POST = GET;
export const PATCH = GET;
export const PUT = closed;
export const OPTIONS = closed;
export const DELETE = closed;
export const HEAD = closed;
