const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const jwt = require("jsonwebtoken");

// Execute the registered endpoint with only its external services replaced;
// importing the whole router would also load media and messaging services.
function endpoint(overrides = {}) {
  const source = fs.readFileSync(require.resolve("./index"), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf('router.get(\n  "/initConversation/:conversationID"');
  const end = source.indexOf("\nconst sendMessageInitForGC", start);
  assert.ok(start >= 0 && end > start);
  let handler;
  const context = {
    router: { get: (_path, _auth, callback) => { handler = callback; } },
    jwtchecker: () => {},
    isRealmMember: async () => {},
    GetConversationMessages: async () => ({ messages: [], total: 0 }),
    pool: { query: async () => ({ rows: [] }) },
    hydrateReplyTargets: async () => {},
    refreshSharedEventMessages: require("../../reusables/models/eventAccess").refreshSharedEventMessages,
    legacyReplyingTo: (reply) => typeof reply === "string" ? reply
      : reply?.type === "message" ? reply.id : "",
    jwt, JWT_SECRET: "conversation-contract-test", console: { log: () => {} },
    ...overrides,
  };
  vm.runInNewContext(source.slice(start, end), context);
  return async (headers = { page: "1", range: "20" }) => {
    let body;
    let status = 200;
    const res = { status: (value) => { status = value; return res; }, send: (value) => { body = value; } };
    await handler({ params: { entity_id: "viewer", conversationID: "conv" }, headers }, res);
    return { status, body: JSON.parse(JSON.stringify(body)) };
  };
}

test("conversation response retains its signed envelope, order, totals and reply fields", async () => {
  const request = endpoint({
    GetConversationMessages: async (entity, conversation, page, range) => {
      assert.deepEqual([entity, conversation, page, range], ["viewer", "conv", "2", "20"]);
      return { total: 608, messages: [
        { messageID: "newer", isDeleted: true, content: "hidden", reactions: [],
          replyingTo: { type: "post", id: "post-1" }, replyedmessage: [] },
        { messageID: "older", isDeleted: false, content: "hello", reactions: [{ entityID: "reactor" }],
          replyingTo: { type: "message", id: "quoted" },
          replyedmessage: [{ messageID: "quoted", replyingTo: { type: "message", id: "earlier" } }],
          historySetting: { cleared_at: null } },
      ] };
    },
    pool: { query: async () => ({ rows: [{ entityID: "reactor", username: "person" }] }) },
    hydrateReplyTargets: async (messages, viewer) => {
      assert.equal(viewer, "viewer");
      messages[0].replyedtarget = { type: "message", id: "quoted", status: "active" };
    },
  });
  const response = await request({ page: "2", range: "20" });
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(response.body).sort(), ["message", "result", "status"]);
  assert.equal(response.body.status, true);
  assert.equal(response.body.message, "OK");
  const decoded = jwt.verify(response.body.result, "conversation-contract-test");
  assert.equal(decoded.total, 608);
  assert.equal(decoded.exp - decoded.iat, 60 * 60 * 24 * 7);
  assert.deepEqual(decoded.messages, [
    { messageID: "older", isDeleted: false, content: "hello", reactions: [{ entityID: "reactor" }],
      replyingTo: "quoted", replyedmessage: [{ messageID: "quoted", replyingTo: "earlier" }],
      historySetting: { cleared_at: null }, reactionsWithInfo: [{ entityID: "reactor", username: "person" }],
      replyedtarget: { type: "message", id: "quoted", status: "active" } },
    { messageID: "newer", isDeleted: true, content: "", reactions: [],
      replyingTo: "", replyedmessage: [], reactionsWithInfo: [] },
  ]);
});

test("membership denial retains the existing 401 response and never loads messages", async () => {
  const request = endpoint({
    isRealmMember: async () => { throw new Error("You do not have access to this conversation"); },
    GetConversationMessages: async () => assert.fail("unauthorized messages must not be loaded"),
  });
  assert.deepEqual(await request(), { status: 401, body: {
    status: false, message: "You do not have access to this conversation",
  } });
});

test("query failures keep the existing error response", async () => {
  const request = endpoint({ GetConversationMessages: async () => { throw new Error("database unavailable"); } });
  assert.deepEqual(await request(), { status: 200, body: {
    status: false, message: "Error generating conversation",
  } });
});

test("conversation lookup preserves explicit realm types with a parent", async () => {
  const source = fs.readFileSync(require.resolve("./index"), "utf8");
  const start = source.indexOf("const conversationTypeOf =");
  const end = source.indexOf("/**", start);
  const { effectiveRealmKind } = require("../../reusables/models/permissionApplicability");
  let realm;
  const context = {
    assertMessagingTarget: async () => {},
    Conversations: { findOne: () => ({ lean: async () => null }) },
    effectiveRealmKind,
    pool: { query: async () => ({ rows: realm ? [realm] : [] }) },
  };
  vm.runInNewContext(source.slice(start, end) + "\nthis.lookup = conversationTypeOf;", context);

  for (const [type, parent_id, expected] of [
    ["group", null, "group"], ["group", "server", "channel"], ["channel", "server", "channel"],
    ["voice", "server", "voice"], ["conference", "event", "conference"],
  ]) {
    realm = { type, parent_id };
    assert.equal(await context.lookup("room"), expected);
  }
  realm = null;
  assert.equal(await context.lookup("missing"), null);
});

test("sending a Scene or event derives its kind from the source and keeps the existing message shapes", async () => {
  const source = fs.readFileSync(require.resolve("./index"), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf('router.post(\n  "/sendPost"');
  const end = source.indexOf("\n/**", start);
  let sendPost;
  const messages = [];
  let sourceType = "scene";
  const eventReference = { event_id: "event-1", occurrence_id: "2027-01-09" };
  const snapshot = { id: "event-1", occurrence_id: "2027-01-09", title: "Harbor sketch walk" };
  vm.runInNewContext(source.slice(start, end), {
    router: { post: (_path, ...handlers) => { sendPost = handlers.at(-1); } },
    jwtchecker: () => {}, requiresPermission: () => {},
    jwt: { verify: (token) => token }, JWT_SECRET: "conversation-contract-test",
    pool: { query: async () => ({ rows: [{ on_feed: "feed", content_type: sourceType, entity_id: "sender" }] }) },
    SEND_POST_MAX_CONVERSATIONS: 10,
    POST_KINDS: { MOMENT: "moment", THOUGHT: "thought" }, POST_MESSAGE_TYPE: "post",
    postVisibleToSQL: () => "TRUE", eventPostPreviewSQL: () => "'{}'::jsonb", conversationTypeOf: async () => "group",
    eventForSharing: async (_pool, actor, ref) => {
      assert.equal(actor, "sender");
      assert.deepEqual(ref, eventReference);
      return snapshot;
    },
    deliverMessage: async (_params, payload, metadata) => {
      messages.push(JSON.parse(JSON.stringify({ payload, metadata })));
      return { messageID: "message" };
    },
    updateRankingScore: () => {}, logPostShare: () => {},
  });
  const request = async (content) => {
    await sendPost({ params: { entity_id: "sender" }, body: { token: {
      postID: "source", content, postType: "scene",
      targets: [{ kind: "conversation", id: "conversation" }],
    } } }, { send: (body) => assert.equal(body.status, true) });
  };
  await request("");
  await request("Watch this");
  sourceType = "text";
  await request("");
  sourceType = "event";
  await request("");
  assert.equal(messages[0].metadata.postType, "scene");
  assert.equal(messages[0].payload.messageType, "post");
  assert.equal(messages[0].payload.content, "source");
  assert.equal(messages[1].metadata.postType, "scene");
  assert.deepEqual(messages[1].payload.replyingTo, { type: "post", id: "source" });
  assert.equal(messages[1].payload.content, "Watch this");
  assert.equal(messages[2].metadata?.postType, undefined);
  assert.equal(messages[3].metadata.postType, "event");
  assert.equal(messages[3].payload.messageType, "post");
  await sendPost({ params: { entity_id: "sender" }, body: { token: {
    sharedEvent: eventReference, content: "See you there",
    targets: [{ kind: "conversation", id: "conversation" }],
  } } }, { send: (body) => assert.equal(body.status, true) });
  assert.equal(messages[4].payload.messageType, "event");
  assert.equal(messages[4].payload.replyingTo, "");
  assert.equal(messages[4].payload.content, "See you there");
  assert.deepEqual(messages[4].metadata.event, snapshot);
});

test("event sharing checks event membership or management without dropping the host scope", async () => {
  const { eventForSharing } = require("../../reusables/models/eventAccess");
  const client = { query: async (sql, args) => {
    assert.deepEqual(args, ["event-id", null, "active-entity"]);
    assert.match(sql, /AND s\.access<>'only_me'/);
    assert.match(sql, /member\.realm_id=host\.id AND member\.entity_id=\$3/);
    assert.match(sql, /AND \(attendee\.present OR \(event\.created_by_id=\$3/);
    assert.match(sql, /m\.realm_id=event\.id AND m\.entity_id=\$3/);
    assert.match(sql, /entity_block/);
    return { rows: [{ event: { id: "event-id" } }] };
  } };
  assert.deepEqual(await eventForSharing(client, "active-entity", { event_id: "event-id" }), { id: "event-id" });
});

test("shared event snapshots are refreshed once and inaccessible event details are redacted", async () => {
  const { refreshSharedEventMessages, sharedEventReference } = require("../../reusables/models/eventAccess");
  const event = { id: "first", occurrence_id: "2027-01-09" };
  assert.equal(sharedEventReference({ ...event, repeat_frequency: "none" }).occurrence_id, null);
  assert.equal(sharedEventReference({ ...event, repeat_frequency: "weekly" }).occurrence_id, event.occurrence_id);
  const shared = (id) => ({
    messageType: "event",
    content: { event_id: id, shared_event: true, text: "A note", event: { title: "Stored title" } },
  });
  const first = shared("first"), duplicate = shared("first"), denied = shared("denied");
  const client = { query: async (_sql, [references, viewer]) => {
    assert.equal(viewer, "reader");
    const rows = JSON.parse(references);
    assert.equal(rows.length, 2);
    return { rows: rows.map(({key, id}) => ({
      key, event: id === "denied" ? null : { id, title: "Updated title" },
    })) };
  } };
  await refreshSharedEventMessages(client, [first, duplicate, denied], "reader");
  assert.equal(first.content.event.title, "Updated title");
  assert.deepEqual(duplicate.content, first.content);
  assert.equal(denied.content.event, null);
  assert.equal(denied.content.text, "");
});

test("chat hydration labels accessible Scenes without exposing an unavailable postcard", async () => {
  const source = fs.readFileSync(require.resolve("../../reusables/hooks/replyTargets"), "utf8");
  const scene = {
    post_id: "scene", content_type: "scene", on_feed: "feed", entity_id: "author",
    is_anonymous: true, poster_url: "https://media.example/scene.jpg",
    caption: "Scene caption", can_view: true,
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    require: (name) => {
      if (name === "../database/postgres") return { query: async () => ({ rows: [scene] }) };
      if (name === "../models/users") return { GetEntityHandles: async () => new Map() };
      if (name === "../models/posts") return { POST_KINDS: { MOMENT: "moment", THOUGHT: "thought" }, postVisibleToSQL: () => "TRUE" };
      if (name === "../models/eventAccess") return { eventPostPreviewSQL: () => "'{}'::jsonb" };
      assert.fail(`Unexpected dependency: ${name}`);
    },
  });
  const hydrate = module.exports.hydrateReplyTargets;
  const bare = { messageType: "post", content: "scene", postType: "scene" };
  const note = { isReply: true, replyingTo: { type: "post", id: "scene" } };
  const quote = { isReply: true, replyingTo: "chat-message", replyedmessage: [bare] };
  await hydrate([bare, note, quote], "reader");
  assert.equal(bare.postcard.type, "post");
  assert.equal(bare.postcard.content.postType, "scene");
  assert.equal(bare.postcard.author, null);
  assert.equal(note.replyedtarget.content.postType, "scene");
  assert.equal(quote.replyedtarget.content.text, "Sent a Scene");
  assert.equal(quote.replyedtarget.content.attached.content.postType, "scene");

  scene.can_view = false;
  await hydrate([bare, note], "reader");
  assert.equal(bare.postcard.status, "unavailable");
  assert.equal(note.replyedtarget.status, "unavailable");
  assert.equal(bare.postcard.content, undefined);

  scene.content_type = "event";
  scene.can_view = true;
  await hydrate([bare, note], "reader");
  assert.equal(bare.postcard.status, "unavailable");
  assert.equal(note.replyedtarget.status, "unavailable");

  scene.event = { id: "event", title: "Meetup", access: "private", venue: null };
  await hydrate([bare, note], "reader");
  assert.equal(bare.postcard.content.postType, "event");
  assert.equal(note.replyedtarget.content.event, scene.event);
});
