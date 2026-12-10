import type {
  HostRoundRequest,
  InteractionRequest,
  InteractionResponse,
  NativeToolPolicy,
} from "../contracts/index.js";

/** The host's policy decides; a missing policy, a throw or a malformed answer denies. */
export async function decideNativeTool(
  request: Extract<InteractionRequest, { kind: "tool-use" }>,
  round: HostRoundRequest,
  policy: NativeToolPolicy | undefined,
): Promise<InteractionResponse> {
  const deny = (message: string): InteractionResponse => ({
    kind: "tool-use",
    requestId: request.requestId,
    decision: { behavior: "deny", message },
  });
  if (!policy) return deny("No host tool policy is configured");
  const {
    auth: _auth,
    signal: _signal,
    activeSteering: _steering,
    ...context
  } = round;
  try {
    const decision = await policy({
      call: {
        id: request.toolUseId,
        name: request.toolName,
        input: structuredClone(request.input),
      },
      round: context,
    });
    if (decision?.behavior === "allow")
      return {
        kind: "tool-use",
        requestId: request.requestId,
        decision: { behavior: "allow" },
      };
    if (decision?.behavior === "deny")
      return deny(
        typeof decision.message === "string" && decision.message
          ? decision.message
          : "The host denied this tool call",
      );
    return deny("The host tool policy returned no decision");
  } catch {
    return deny("The host tool policy failed");
  }
}
