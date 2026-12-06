import { getHealthStatus } from "./config";
import { app } from "./app-routes";
import { constantTimeEqual } from "./eventsub";

const overlayContentSecurityPolicy = (publicOrigin: string): string => {
  const publicUrl = new URL(publicOrigin);
  const websocketScheme = publicUrl.protocol === "https:" ? "wss:" : "ws:";
  const websocketOrigin = `${websocketScheme}//${publicUrl.host}`;
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `script-src ${publicUrl.origin}`,
    `style-src ${publicUrl.origin} 'unsafe-inline'`,
    `img-src ${publicUrl.origin} https://static-cdn.jtvnw.net https://cdn.7tv.app https://i.scdn.co blob:`,
    "media-src 'self' blob:",
    `font-src ${publicUrl.origin}`,
    `connect-src ${publicUrl.origin} ${websocketOrigin}`,
  ].join("; ");
};

const addOverlayContentSecurityPolicy = (response: Response, publicOrigin: string): Response => {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", overlayContentSecurityPolicy(publicOrigin));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

const overlayDocument = async (
  request: Request,
  assets: Env["ASSETS"],
  publicOrigin: string,
): Promise<Response> => {
  const response = await assets.fetch(request);
  return addOverlayContentSecurityPolicy(response, publicOrigin);
};

const isTokenAuthenticatedOverlayApi = (pathname: string): boolean =>
  pathname === "/api/overlay/bootstrap" || /^\/api\/overlay\/variables\/[^/]+$/u.test(pathname) ||
  /^\/api\/overlay\/media\/[^/]+\/[^/]+$/u.test(pathname);

const addWildcardCors = (response: Response, extraHeaders?: HeadersInit): Response => {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  if (extraHeaders !== undefined) {
    new Headers(extraHeaders).forEach((value, name) => {
      headers.set(name, value);
    });
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

const overlayApiPreflight = (): Response => addWildcardCors(
  new Response(null, { status: 204 }),
  {
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization",
    "Access-Control-Max-Age": "600",
  },
);

app.get("/healthz", async (context) => {
  const health = await getHealthStatus(context.env);
  return context.json(
    {
      status: health.status,
      missingBindings: health.missingBindings,
    },
    health.statusCode,
  );
});

const encoder = new TextEncoder();

app.post("/api/__e2e/sql", async (context) => {
  const expectedToken = (context.env as Env & { E2E_SQL_TOKEN?: string }).E2E_SQL_TOKEN;
  const suppliedToken = context.req.header("X-E2E-SQL-Token");
  if (expectedToken === undefined || expectedToken.length === 0 || suppliedToken === undefined ||
      !constantTimeEqual(encoder.encode(expectedToken), encoder.encode(suppliedToken))) {
    return context.json({ error: "unknown_api_route" }, 404);
  }

  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return context.json({ error: "invalid_e2e_sql" }, 400);
  }
  const statements = typeof body === "object" && body !== null && "statements" in body ? body.statements : undefined;
  if (!Array.isArray(statements) || statements.length === 0 ||
      !statements.every((statement): statement is string => typeof statement === "string" && statement.length > 0)) {
    return context.json({ error: "invalid_e2e_sql" }, 400);
  }

  try {
    await context.env.DB.batch(statements.map((statement) => context.env.DB.prepare(statement)));
    return context.json({ success: true, count: statements.length });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return context.json({ error: `SQL execution failed: ${message}` }, 500);
  }
});

// Events reach modules via the EventSub inbound handler and `dispatch.ts`.
// Module routes are mounted channel-scoped from the registry in
// `panel/module-routes.ts` under `/api/channels/:channelId/modules/<id>`.

/**
 * An unmatched API path must not fall through to the assets. The asset handler
 * runs with `not_found_handling: single-page-application`, so it answers with
 * `index.html` and status 200 -- the caller then parses HTML as JSON and sees
 * "Unexpected token '<'" instead of a missing route. Every renamed or mistyped
 * endpoint turns into that riddle.
 */
app.all("/api/*", (context) => context.json({ error: "unknown_api_route" }, 404));

app.get("/overlay", (context) => overlayDocument(
  context.req.raw,
  context.env.ASSETS,
  context.env.PUBLIC_ORIGIN,
));
app.get("/overlay.html", (context) => overlayDocument(
  context.req.raw,
  context.env.ASSETS,
  context.env.PUBLIC_ORIGIN,
));

app.get("/discord/link", (context) => {
  // Asking for "/discord" avoids the asset handler's redirect from "/discord.html", which drops the query string.
  const assetUrl = new URL("/discord", context.req.url);
  return context.env.ASSETS.fetch(new Request(assetUrl, context.req.raw));
});

app.all("*", (context) => context.env.ASSETS.fetch(context.req.raw));

export { app };

export const workerFetch = async (
  request: Request,
  env: Env,
  executionContext: ExecutionContext,
): Promise<Response> => {
  const pathname = new URL(request.url).pathname;
  const overlayApi = isTokenAuthenticatedOverlayApi(pathname);
  if (overlayApi && request.method === "OPTIONS") return overlayApiPreflight();

  const response = await app.fetch(request, env, executionContext);
  return overlayApi ? addWildcardCors(response) : response;
};
