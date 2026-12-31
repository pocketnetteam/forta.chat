/**
 * One RPC call to one gateway, with nothing repeated and no answer dropped.
 *
 * {@link rpcFetchWithFailover} and the SDK's `Api.rpc` go on to other nodes by
 * themselves and report only the last answer. For a payment that hides what
 * matters: the first node may have taken it and only its answer got lost, so the
 * refusal of the next one proves nothing.
 */

import { healthyNodesFirst } from "./node-failover";
import { gatewayNodes } from "./node-rpc-client";
import { withRequestDeadline } from "./request-deadline";

export type GatewayAnswer =
  | { kind: "data"; data: unknown; node?: string }
  /** `code` and `message` as the node gave them, or the gateway's own. */
  | { kind: "error"; code: number; message: string; node?: string }
  | { kind: "none" };

export interface GatewayCall {
  method: string;
  parameters: unknown[];
  /** Node behind the gateway to ask, from an earlier answer. The gateway may
   *  still ask another one: compare `node` of the answer. */
  node?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The gateways the app uses at the moment, those that answered lately first. */
export function gatewayCandidates(): string[] {
  return healthyNodesFirst(gatewayNodes());
}

/** `{ data, node }`, or `{ error: { error: <what the node said>, code, node }, code }`. */
function readEnvelope(json: unknown): GatewayAnswer {
  if (!isRecord(json)) return { kind: "none" };
  if (json.error == null) {
    return { kind: "data", data: json.data, node: typeof json.node === "string" ? json.node : undefined };
  }
  const outer = isRecord(json.error) ? json.error : { error: json.error };
  const inner = isRecord(outer.error) ? outer.error : { message: outer.error, code: outer.code };
  const code = [inner.code, outer.code, json.code].find((c) => typeof c === "number");
  const node = isRecord(outer.node) ? outer.node.key : undefined;
  return {
    kind: "error",
    code: typeof code === "number" ? code : 0,
    message: typeof inner.message === "string" ? inner.message : "",
    node: typeof node === "string" ? node : undefined,
  };
}

export async function callGatewayOnce(
  gateway: string,
  { method, parameters, node }: GatewayCall,
  timeoutMs: number,
): Promise<GatewayAnswer> {
  try {
    return readEnvelope(await withRequestDeadline(timeoutMs, async (request) => {
      const response = await fetch(`${gateway}/rpc/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, parameters, ...(node ? { options: { node } } : {}) }),
        signal: request?.signal,
      });
      // A refusal comes with an HTTP error status and its reason in the body.
      return response.json() as Promise<unknown>;
    }));
  } catch {
    return { kind: "none" };
  }
}
