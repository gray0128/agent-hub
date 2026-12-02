import { requireScope } from "../../auth";
import { performAnswerBoardQuestion } from "../../hub-actions";
import { broadcastBoardMessage, broadcastBoardTopic } from "../../shared/do-client";
import { decodePathSegment } from "../../shared/ids";
import { readJsonBody } from "../../shared/json";
import type { RouteContext } from "../../shared/route-context";
import {
  createOrUpsertBoardTopic,
  listBoardChannels,
  listBoardEvents,
  listBoardTopicMessages,
  listBoardTopics,
  patchBoardTopic,
  postBoardMessage,
  reorderBoardTopics
} from "./repo";
import {
  parseAnswerBoardQuestionRequest,
  parseCreateBoardMessageRequest,
  parseCreateBoardTopicRequest,
  parseListBoardEventsQuery,
  parseListBoardMessagesQuery,
  parseListBoardTopicsQuery,
  parsePatchBoardTopicRequest,
  parseReorderBoardTopicsRequest
} from "./schema";

export async function handleBoardRoutes(rc: RouteContext): Promise<Response | null> {
  const { request, url, pathname, env, ctx, principal } = rc;

  if (request.method === "GET" && pathname === "/api/v1/board/channels") {
    requireScope(principal, ["admin", "client"]);
    const channels = await listBoardChannels(env.DB, principal);
    return Response.json({ ok: true, channels });
  }

  if (request.method === "GET" && pathname === "/api/v1/board/topics") {
    requireScope(principal, ["admin", "client"]);
    const query = parseListBoardTopicsQuery(url.searchParams);
    const topics = await listBoardTopics(env.DB, principal, query);
    return Response.json({ ok: true, topics });
  }

  if (request.method === "POST" && pathname === "/api/v1/board/topics") {
    requireScope(principal, ["admin", "client"]);
    const body = parseCreateBoardTopicRequest(await readJsonBody(request));
    const { topic, created } = await createOrUpsertBoardTopic(env.DB, principal, body);
    if (created) {
      ctx.waitUntil(broadcastBoardTopic(env, topic, topic.last_event_cursor));
    }
    return Response.json({ ok: true, topic, created }, { status: created ? 201 : 200 });
  }

  if (request.method === "POST" && pathname === "/api/v1/board/topics/reorder") {
    requireScope(principal, ["admin", "client"]);
    const body = parseReorderBoardTopicsRequest(await readJsonBody(request));
    const topics = await reorderBoardTopics(env.DB, principal, body);
    for (const t of topics) {
      ctx.waitUntil(broadcastBoardTopic(env, t, t.last_event_cursor));
    }
    return Response.json({ ok: true, topics });
  }

  const boardTopicMatch = /^\/api\/v1\/board\/topics\/([^/]+)$/.exec(pathname);
  if (request.method === "PATCH" && boardTopicMatch) {
    requireScope(principal, ["admin", "client"]);
    const topicId = decodePathSegment(boardTopicMatch[1]!);
    const body = parsePatchBoardTopicRequest(await readJsonBody(request));
    const topic = await patchBoardTopic(env.DB, principal, topicId, body);
    ctx.waitUntil(broadcastBoardTopic(env, topic, topic.last_event_cursor));
    return Response.json({ ok: true, topic });
  }

  const boardTopicMessagesMatch = /^\/api\/v1\/board\/topics\/([^/]+)\/messages$/.exec(pathname);
  if (request.method === "GET" && boardTopicMessagesMatch) {
    requireScope(principal, ["admin", "client"]);
    const topicId = decodePathSegment(boardTopicMessagesMatch[1]!);
    const query = parseListBoardMessagesQuery(url.searchParams);
    const res = await listBoardTopicMessages(env.DB, principal, topicId, query);
    return Response.json({
      ok: true,
      topic: res.topic,
      messages: res.messages,
      cursor: res.cursor
    });
  }

  if (request.method === "POST" && boardTopicMessagesMatch) {
    requireScope(principal, ["admin", "client"]);
    const topicId = decodePathSegment(boardTopicMessagesMatch[1]!);
    const body = parseCreateBoardMessageRequest(await readJsonBody(request));
    const headerIdem = request.headers.get("Idempotency-Key") || undefined;
    const res = await postBoardMessage(env.DB, env, principal, topicId, body, headerIdem);
    if (!res.deduplicated) {
      ctx.waitUntil(
        broadcastBoardMessage(env, res.message, res.topic, res.cursor, res.openBoardQuestionCount)
      );
      if (res.statusChanged) {
        ctx.waitUntil(broadcastBoardTopic(env, res.topic, res.cursor, res.openBoardQuestionCount));
      }
    }
    return Response.json(
      {
        ok: true,
        topic: res.topic,
        message: res.message,
        cursor: res.cursor,
        deduplicated: res.deduplicated
      },
      { status: res.deduplicated ? 200 : 201 }
    );
  }

  const boardAnswerMatch = /^\/api\/v1\/board\/messages\/([^/]+)\/answer$/.exec(pathname);
  if (request.method === "POST" && boardAnswerMatch) {
    requireScope(principal, ["admin"]);
    const messageId = decodePathSegment(boardAnswerMatch[1]!);
    const body = parseAnswerBoardQuestionRequest(await readJsonBody(request));
    const res = await performAnswerBoardQuestion(env, ctx, principal, messageId, body);
    return Response.json({
      ok: true,
      topic: res.topic,
      question: res.question,
      answer: res.answer,
      cursor: res.cursor
    });
  }

  if (request.method === "GET" && pathname === "/api/v1/board/events") {
    requireScope(principal, ["admin", "client"]);
    const query = parseListBoardEventsQuery(url.searchParams);
    const res = await listBoardEvents(env.DB, principal, query);
    return Response.json({
      ok: true,
      events: res.events,
      next_cursor: res.nextCursor
    });
  }

  return null;
}
