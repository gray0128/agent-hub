import { requireScope } from "../../auth";
import { decodePathSegment } from "../../shared/ids";
import { readJsonBody } from "../../shared/json";
import type { RouteContext } from "../../shared/route-context";
import {
  createDiscordApp,
  deleteDiscordApp,
  listDiscordApps,
  patchDiscordApp,
  syncDiscordAppCommands
} from "./repo";
import { parseCreateDiscordAppRequest, parsePatchDiscordAppRequest } from "./schema";

export async function handleDiscordRoutes(rc: RouteContext): Promise<Response | null> {
  const { request, pathname, env, principal } = rc;

  if (request.method === "GET" && pathname === "/api/v1/discord/apps") {
    requireScope(principal, ["admin"]);
    return Response.json({ ok: true, apps: await listDiscordApps(env) });
  }

  if (request.method === "POST" && pathname === "/api/v1/discord/apps") {
    requireScope(principal, ["admin"]);
    const body = parseCreateDiscordAppRequest(await readJsonBody(request));
    return Response.json({ ok: true, app: await createDiscordApp(env, body) }, { status: 201 });
  }

  const discordAppSyncMatch = /^\/api\/v1\/discord\/apps\/([^/]+)\/commands\/sync$/.exec(pathname);
  if (request.method === "POST" && discordAppSyncMatch) {
    requireScope(principal, ["admin"]);
    const res = await syncDiscordAppCommands(env, decodePathSegment(discordAppSyncMatch[1]!));
    return Response.json({
      ok: true,
      application_id: res.applicationId,
      command_name: res.commandName,
      synced_count: res.syncedCount
    });
  }

  const discordAppMatch = /^\/api\/v1\/discord\/apps\/([^/]+)$/.exec(pathname);
  if (request.method === "PATCH" && discordAppMatch) {
    requireScope(principal, ["admin"]);
    const appId = decodePathSegment(discordAppMatch[1]!);
    const body = parsePatchDiscordAppRequest(await readJsonBody(request));
    return Response.json({ ok: true, app: await patchDiscordApp(env, appId, body) });
  }

  if (request.method === "DELETE" && discordAppMatch) {
    requireScope(principal, ["admin"]);
    const res = await deleteDiscordApp(env.DB, decodePathSegment(discordAppMatch[1]!));
    return Response.json({
      ok: true,
      deleted_id: res.deletedId,
      invalidated_channels_count: res.invalidatedChannelsCount
    });
  }

  return null;
}
