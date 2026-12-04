import {
  buildPlayFabOrigin,
  checkPlayFabPolicy,
  normalizeError,
  redactSecrets,
  validatePlayFabPath,
  validateTitleId,
  XBOX_CODEMODE_VERSION,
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

interface CachedEntityToken {
  token: string;
  expiresAtMs: number;
}

const DEFAULT_ENTITY_TOKEN_TTL_MS = 22 * 60 * 60 * 1000; // 22h safety margin under 24h expiry

export class PlayFabHttpProvider implements PlayFabProvider {
  private readonly fetchFn: typeof fetch;
  private readonly exchangedTokens = new Map<string, CachedEntityToken>();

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
    const hasSecret = Boolean(this.opts.secretKey);
    const hasEntity = Boolean(this.opts.entityToken);
    const hasCli = Boolean(this.opts.cliDelegator?.isAvailable());

    const acceptsSecret = op?.auth.includes("secretKey") ?? false;
    const acceptsEntity = op?.auth.includes("entityToken") ?? false;
    const acceptsSession = op?.auth.includes("sessionTicket") ?? false;
    const acceptsNone = op?.auth.includes("none") ?? false;

    // Pre-flight guard: player-only SessionTicket APIs cannot use title credentials or Entra CLI
    if (op && acceptsSession && !acceptsSecret && !acceptsEntity && !acceptsNone) {
      throw makePlayFabError(
        "CLIENT_SESSION_TICKET_REQUIRED",
        `Operation ${op.id} (${op.path}) requires a player SessionTicket and cannot be called with title credentials or Xbox CLI Entra ID.`,
        `Search for an equivalent Admin, Server, or Entity API instead via find(${JSON.stringify(op.op)}).`,
      );
    }

    // Can direct credentials satisfy this operation (note: SecretKey can auto-exchange for Title EntityToken)?
    const directCanSatisfy =
      acceptsNone ||
      (acceptsSecret && hasSecret) ||
      (acceptsEntity && (hasEntity || hasSecret));

    const preferCli =
      requestedTransport === "cli" ||
      (requestedTransport === "auto" && hasCli && Boolean(op?.entra) && !directCanSatisfy);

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
    const origin = buildPlayFabOrigin(titleId);
    const url = `${origin}${validPath}`;

    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": `xbox-codemode/${XBOX_CODEMODE_VERSION}`,
    };

    let transportUsed: "direct-secret" | "direct-entity" = "direct-secret";
    let usedExchangedEntityToken = false;

    if (acceptsEntity && !acceptsSecret) {
      // Entity-only API (Economy v2, Multiplayer/MPS, Lobby, Matchmaking, Data, Events, etc.)
      if (this.opts.entityToken) {
        baseHeaders["X-EntityToken"] = this.opts.entityToken;
        transportUsed = "direct-entity";
      } else if (this.opts.secretKey) {
        baseHeaders["X-EntityToken"] = await this.getOrExchangeTitleEntityToken(titleId, origin, false);
        transportUsed = "direct-entity";
        usedExchangedEntityToken = true;
      } else {
        throw makePlayFabError(
          "AUTH_REQUIRED",
          `Operation ${op?.id ?? validPath} requires X-EntityToken, but neither PLAYFAB_ENTITY_TOKEN nor PLAYFAB_SECRET_KEY is configured.`,
          "Set PLAYFAB_SECRET_KEY (auto-exchanged host-side for Title EntityToken) or PLAYFAB_ENTITY_TOKEN, or run `xbox auth login`.",
        );
      }
    } else if (acceptsSecret && this.opts.secretKey) {
      baseHeaders["X-SecretKey"] = this.opts.secretKey;
      transportUsed = "direct-secret";
    } else if (acceptsEntity && this.opts.entityToken) {
      baseHeaders["X-EntityToken"] = this.opts.entityToken;
      transportUsed = "direct-entity";
    } else if (!acceptsNone) {
      throw makePlayFabError(
        "AUTH_REQUIRED",
        `Operation ${op?.id ?? validPath} requires ${op?.auth.join(" or ") ?? "PlayFab credentials"}, which are not configured for direct HTTP.`,
        "Set PLAYFAB_SECRET_KEY / PLAYFAB_ENTITY_TOKEN, or sign in locally with `xbox auth login`.",
      );
    }

    try {
      const result = await this.fetchWithSingle429Retry(url, baseHeaders, body);
      return {
        data: redactSecrets(result),
        transport: transportUsed,
        titleId,
        path: validPath,
      };
    } catch (err) {
      // If a host-exchanged EntityToken expired early (HTTP 401), refresh once and retry.
      const envErr = err as Partial<XboxErrorEnvelope>;
      if (usedExchangedEntityToken && envErr?.status === 401) {
        baseHeaders["X-EntityToken"] = await this.getOrExchangeTitleEntityToken(titleId, origin, true);
        const result = await this.fetchWithSingle429Retry(url, baseHeaders, body);
        return {
          data: redactSecrets(result),
          transport: transportUsed,
          titleId,
          path: validPath,
        };
      }
      throw err;
    }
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
    truncatedInPage?: boolean;
    omittedFromLastPage?: number;
    continuationToken?: string;
  }> {
    const maxPages = Math.min(Math.max(options.maxPages ?? 10, 1), 25);
    const maxItems = Math.min(Math.max(options.maxItems ?? 250, 1), 2000);
    const tokenField = options.tokenField ?? "ContinuationToken";

    const items: unknown[] = [];
    let continuationToken: string | undefined =
      typeof options.body?.[tokenField] === "string" ? (options.body[tokenField] as string) : undefined;
    let pagesFetched = 0;
    let truncatedInPage = false;
    let omittedFromLastPage = 0;

    while (pagesFetched < maxPages && items.length < maxItems) {
      const prevToken = continuationToken;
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
      const remaining = maxItems - items.length;

      if (pageItems.length > remaining) {
        items.push(...pageItems.slice(0, remaining));
        truncatedInPage = true;
        omittedFromLastPage = pageItems.length - remaining;
        // Preserve the page's input cursor rather than skipping past omitted items.
        continuationToken = prevToken;
        break;
      }

      items.push(...pageItems);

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
      more: truncatedInPage || Boolean(continuationToken),
      ...(truncatedInPage ? { truncatedInPage: true, omittedFromLastPage } : {}),
      ...(continuationToken ? { continuationToken } : {}),
    };
  }

  /**
   * Host-only Title EntityToken exchange using PLAYFAB_SECRET_KEY.
   * Token stays exclusively inside host memory and is never returned to guest JS.
   */
  private async getOrExchangeTitleEntityToken(
    titleId: string,
    origin: string,
    forceRefresh: boolean,
  ): Promise<string> {
    const now = Date.now();
    const cached = this.exchangedTokens.get(titleId);
    if (!forceRefresh && cached && cached.expiresAtMs > now) {
      return cached.token;
    }

    const secretKey = this.opts.secretKey;
    if (!secretKey) {
      throw makePlayFabError("AUTH_REQUIRED", "PLAYFAB_SECRET_KEY is required for automatic Title EntityToken exchange.");
    }

    const data = (await this.fetchWithSingle429Retry(
      `${origin}/Authentication/GetEntityToken`,
      {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": `xbox-codemode/${XBOX_CODEMODE_VERSION}`,
        "X-SecretKey": secretKey,
      },
      {},
    )) as Record<string, unknown> | null;

    const entityToken = typeof data?.EntityToken === "string" ? data.EntityToken : undefined;
    if (!entityToken) {
      throw makePlayFabError(
        "ENTITY_TOKEN_EXCHANGE_FAILED",
        "Host-side /Authentication/GetEntityToken exchange did not return an EntityToken.",
      );
    }

    let expiresAtMs = now + DEFAULT_ENTITY_TOKEN_TTL_MS;
    if (typeof data?.TokenExpiration === "string") {
      const parsedExp = Date.parse(data.TokenExpiration);
      if (Number.isFinite(parsedExp) && parsedExp > now + 60_000) {
        expiresAtMs = parsedExp - 60_000;
      }
    }
    this.exchangedTokens.set(titleId, { token: entityToken, expiresAtMs });
    return entityToken;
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
