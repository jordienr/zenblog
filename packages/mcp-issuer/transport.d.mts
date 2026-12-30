export function bridge(
  kind: "agent" | "issuer",
  op: string,
  data: unknown
): Promise<unknown>;
export function signOperation(
  kind: "agent" | "issuer" | "control",
  op: string,
  data: unknown
): { kind: string; message: string; proof: string };
