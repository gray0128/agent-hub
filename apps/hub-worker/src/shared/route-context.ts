import type { AuthPrincipal, Env } from "../types";

export interface RouteContext {
  request: Request;
  url: URL;
  pathname: string;
  env: Env;
  ctx: ExecutionContext;
  principal: AuthPrincipal;
}

export type DomainRouteHandler = (rc: RouteContext) => Promise<Response | null>;
