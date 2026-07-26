export type PermissionAction = "read" | "write" | "command";

export type PermissionDecision = "allow" | "ask" | "deny";

export type PermissionAnswer = "once" | "session" | "deny";

export interface PermissionRequest {
  action: PermissionAction;
  name: string;
  target: string;
  detail?: string;
}

export interface PermissionSummary {
  policy: Record<PermissionAction, PermissionDecision>;
  sessionGrants: number;
}

export type RequestPermission = (
  request: PermissionRequest,
  signal?: AbortSignal,
) => Promise<PermissionAnswer>;

const defaultPolicy: Record<
  PermissionAction,
  PermissionDecision
> = {
  read: "allow",
  write: "allow",
  command: "ask",
};

export class PermissionManager {
  private requestPermission: RequestPermission;
  private policy: Record<
    PermissionAction,
    PermissionDecision
  >;
  private sessionGrants = new Set<string>();

  constructor(
    requestPermission: RequestPermission,
    policy: Partial<
      Record<PermissionAction, PermissionDecision>
    > = {},
  ) {
    this.requestPermission = requestPermission;
    this.policy = {
      ...defaultPolicy,
      ...policy,
    };
  }

  async authorize(
    request: PermissionRequest,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const decision = this.policy[request.action];

    if (decision === "allow") {
      return true;
    }

    if (decision === "deny" || signal?.aborted) {
      return false;
    }

    const key = makeGrantKey(request);

    if (this.sessionGrants.has(key)) {
      return true;
    }

    const answer = await this.requestPermission(
      request,
      signal,
    );

    if (answer === "session") {
      this.sessionGrants.add(key);
    }

    return answer === "once" || answer === "session";
  }

  resetSession(): void {
    this.sessionGrants.clear();
  }

  getSummary(): PermissionSummary {
    return {
      policy: {
        ...this.policy,
      },
      sessionGrants: this.sessionGrants.size,
    };
  }
}

function makeGrantKey(request: PermissionRequest): string {
  const target = request.target
    .trim()
    .replaceAll(/\s+/g, " ");
  const detail = (request.detail || "").trim();

  return [
    request.action,
    request.name,
    detail,
    target,
  ].join(":");
}
