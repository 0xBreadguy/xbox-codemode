import {
  buildPlayFabOrigin,
  checkPlayFabPolicy,
  normalizeError,
  redactSecrets,
  validatePlayFabPath,
  validateTitleId,
  type EnvSummary,
  type PlayFabProvider,
  type XboxCatalog,
  type XboxErrorEnvelope,
} from "@xbox-codemode/core";

export interface PlayFabCliDelegator {
  isAvailable(): boolean;
  callPlayFabApi(opts: {
    path: string;
    body: Record<string, unknown>;
    titleId?: string;
  }): Promise<unknown>;
}

export interface PlayFabHttpProviderOptions {
  catalog: XboxCatalog;
  titleId?: string;
  secretKey?: string;
  entityToken?: string;
  allowWrites: boolean;
  cliDelegator?: PlayFabCliDelegator;
  fetchImpl?: typeof fetch;
}

export class PlayFabHttpProvider implements PlayFabProvider {
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: PlayFabHttpProviderOptions) {
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  getStatus(): EnvSummary["playfab"] {
    const hasSecret = Boolean(this.opts.secretKey);
    const hasEntity = Boolean(this.opts.entityToken);
    const hasCli = Boolean(this.opts.cliDelegator?.isAvailable());

    if (hasCli && !hasSecret && !hasEntity) {
      return {
        available: true,
        ...(this.opts.titleId ? { titleId: this.opts.titleId } : {}),
        transport: "entra-cli",
      };
    }
    if (hasSecret) {
      return {
        available: Boolean(this.opts.titleId),
        ...(this.opts.titleId ? { titleId: this.opts.titleId } : {}),
        transport: "direct-secret",
        ...(!this.opts.titleId ? { reason: "Set PLAYFAB_TITLE_ID (or pass titleId per request)." } : {}),
      };
    }
    if (hasEntity) {
      return {
        available: Boolean(this.opts.titleId),
        ...(this.opts.titleId ? { titleId: this.opts.titleId } : {}),
        transport: "direct-entity",
        ...(!this.opts.titleId ? { reason: "Set PLAYFAB_TITLE_ID (or pass titleId per request)." } : {}),
      };
    }
    return {
      available: false,
      ...(this.opts.titleId ? { titleId: this.opts.titleId } : {}),
      transport: "none",
      reason: "Configure PLAYFAB_TITLE_ID + PLAYFAB_SECRET_KEY / PLAYFAB_ENTITY_TOKEN, or sign in with `xbox auth login`.",
    };
  }

  async request(options: {
    path: string;
    body?: Record<string, unknown>;
    titleId?: string;
    transport?: "auto" | "direct" | "cli";
  }): Promise<{
    data: unknown;
    transport: "direct-secret" | "direct-entity" | "entra-cli";
    titleId: string;
    path: string;
  }> {
    const validPath = validatePlayFabPath(options.path);
    const op = this.opts.catalog.getPlayFabOp(validPath);
    checkPlayFabPolicy(op, validPath, this.opts.allowWrites);

    const body = options.body ?? {};
    const requestedTransport = options.transport ?? "auto";
    const hasDirect = Boolean(this.opts.secretKey || this.opts.entityToken);
    const hasCli = Boolean(this.opts.cliDelegator?.isAvailable());

    // Choose transport explicitly before dispatch
    const preferCli =
      requestedTransport === "cli" ||
      (requestedTransport === "auto" && hasCli && !hasDirect && Boolean(op?.entra));

    if (preferCli) {
      if (!this.opts.cliDelegator?.isAvailable()) {
        throw makePlayFabError("CLI_NOT_AVAILABLE", "Requested PlayFab CLI transport, but `xbox` CLI is unavailable.");
      }
      if (op && !op.entra) {
        throw makePlayFabError(
          "ENTRA_UNSUPPORTED",
          `Operation ${op.id} (${op.path}) requires ${op.auth.join("/")} and is not authorized via Xbox CLI Entra ID.`,
          "Use a direct PlayFab credential (PLAYFAB_SECRET_KEY / PLAYFAB_ENTITY_TOKEN) for this endpoint.",
        );
      }
      const titleId = options.titleId ?? this.opts.titleId ?? "";
      const data = await this.opts.cliDelegator.callPlayFabApi({
        path: validPath,
        body,
        ...(titleId ? { titleId: validateTitleId(titleId) } : {}),
      });
      return {
        data: redactSecrets(data),
        transport: "entra-cli",
        titleId: titleId ? titleId.toUpperCase() : "(xbox context)",
        path: validPath,
      };
    }

    // Direct HTTPS transport
    const titleId = validateTitleId(options.titleId ?? this.opts.titleId);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "xbox-codemode/0.1.0",
    };

    let transportUsed: "direct-secret" | "direct-entity" = "direct-secret";
    const needsSecret = op?.auth.includes("secretKey") ?? false;
    const needsEntity = op?.auth.includes("entityToken") ?? false;

    if (needsEntity && this.opts.entityToken) {
      headers["X-EntityToken"] = this.opts.entityToken;
      transportUsed = "direct-entity";
    } else if (needsSecret && this.opts.secretKey) {
      headers["X-SecretKey"] = this.opts.secretKey;
      transportUsed = "direct-secret";
    } else if (this.opts.secretKey) {
      headers["X-SecretKey"] = this.opts.secretKey;
      transportUsed = "direct-secret";
    } else if (this.opts.entityToken) {
      headers["X-EntityToken"] = this.opts.entityToken;
      transportUsed = "direct-entity";
    } else if (op && !op.auth.includes("none")) {
      throw makePlayFabError(
        "AUTH_REQUIRED",
        `Operation ${op.id} requires ${op.auth.join(" or ")}, but no PlayFab credential is configured.`,
        "Set PLAYFAB_SECRET_KEY / PLAYFAB_ENTITY_TOKEN, or run `xbox auth login` locally.",
      );
    }

    const url = `${buildPlayFabOrigin(titleId)}${validPath}`;
    const result = await this.fetchWithSingle429Retry(url, headers, body);
    return {
      data: redactSecrets(result),
      transport: transportUsed,
      titleId,
      path: validPath,
    };
  }

  async paginate(options: {
    path: string;
    body?: Record<string, unknown>;
    titleId?: string;
    tokenField?: string;
    itemsField?: string;
    maxPages?: number;
    maxItems?: number;
  }): Promise<{
    items: unknown[];
    pagesFetched: number;
    more: boolean;
    continuationToken?: string;
  }> {
    const maxPages = Math.min(Math.max(options.maxPages ?? 10, 1), 25);
    const maxItems = Math.min(Math.max(options.maxItems ?? 250, 1), 2000);
    const tokenField = options.tokenField ?? "ContinuationToken";

    const items: unknown[] = [];
    let continuationToken: string | undefined =
      typeof options.body?.[tokenField] === "string" ? (options.body[tokenField] as string) : undefined;
    let pagesFetched = 0;

    while (pagesFetched < maxPages && items.length < maxItems) {
      const reqBody: Record<string, unknown> = { ...(options.body ?? {}) };
      if (continuationToken) reqBody[tokenField] = continuationToken;

      const resp = await this.request({
        path: options.path,
        body: reqBody,
        titleId: options.titleId,
      });
      pagesFetched++;

      const dataObj = (resp.data && typeof resp.data === "object" ? resp.data : {}) as Record<string, unknown>;
      const pageItems = extractItemsArray(dataObj, options.itemsField);
      for (const item of pageItems) {
        if (items.length >= maxItems) break;
        items.push(item);
      }

      const nextToken =
        typeof dataObj[tokenField] === "string" && (dataObj[tokenField] as string).length > 0
          ? (dataObj[tokenField] as string)
          : undefined;
      continuationToken = nextToken;
      if (!continuationToken) break;
    }

    return {
      items,
      pagesFetched,
      more: Boolean(continuationToken),
      ...(continuationToken ? { continuationToken } : {}),
    };
  }

  private async fetchWithSingle429Retry(
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          redirect: "error",
        });
      } catch (err) {
        throw normalizeError(err, "playfab");
      }

      const rawText = await res.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }

      if (res.status === 429) {
        const retryHeader = res.headers.get("retry-after");
        const retryAfterSeconds =
          (typeof parsed?.retryAfterSeconds === "number" ? parsed.retryAfterSeconds : undefined) ??
          (retryHeader && /^\d+$/.test(retryHeader) ? Number(retryHeader) : undefined);

        if (attempt === 0 && retryAfterSeconds !== undefined && retryAfterSeconds > 0 && retryAfterSeconds <= 5) {
          await sleep(retryAfterSeconds * 1000);
          continue;
        }
        throw makePlayFabError(
          "RATE_LIMITED",
          String(parsed?.errorMessage ?? "PlayFab API rate limit exceeded (HTTP 429)."),
          retryAfterSeconds ? `Wait ${retryAfterSeconds}s before retrying.` : "Back off and retry later.",
          429,
          retryAfterSeconds,
        );
      }

      if (!res.ok) {
        const code = String(parsed?.error ?? parsed?.errorCode ?? `HTTP_${res.status}`);
        const details = parsed?.errorDetails ? ` Details: ${JSON.stringify(parsed.errorDetails)}` : "";
        const msg = `${String(parsed?.errorMessage ?? res.statusText ?? "PlayFab request failed")}${details}`;
        throw makePlayFabError(code, msg, undefined, res.status);
      }

      if (parsed && "data" in parsed) {
        return parsed.data;
      }
      return parsed ?? rawText;
    }
    throw makePlayFabError("RETRY_EXHAUSTED", "PlayFab request failed after retry.");
  }
}

function extractItemsArray(dataObj: Record<string, unknown>, explicitField?: string): unknown[] {
  if (explicitField && Array.isArray(dataObj[explicitField])) {
    return dataObj[explicitField] as unknown[];
  }
  for (const val of Object.values(dataObj)) {
    if (Array.isArray(val)) return val;
  }
  return [];
}

function makePlayFabError(
  code: string,
  message: string,
  hint?: string,
  status?: number,
  retryAfterSeconds?: number,
): XboxErrorEnvelope {
  return {
    source: "playfab",
    code,
    message,
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(hint ? { hint } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
