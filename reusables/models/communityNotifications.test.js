const test = require("node:test");
const assert = require("node:assert/strict");

test("all notifications use saved timestamps with ObjectId fallback for missing dates", () => {
  const { notificationSortStages } = require("./communityNotifications");
  const stages = notificationSortStages();
  const converted = stages[0].$addFields._notificationSort.$convert;
  assert.equal(converted.input, "$date.date");
  assert.equal(converted.to, "date");
  assert.deepEqual(stages[1], { $sort: { _notificationSort: -1, _id: -1 } });
  assert.deepEqual(stages[2], { $project: { _notificationSort: 0 } });
  assert.equal(notificationSortStages(true).length, 2);
});
const {
  notificationAudienceMatch: rawNotificationAudienceMatch,
  notificationPostCommunities,
  authorizedNotificationStream,
  canManageCommunityNotifications,
  normalizeCommunityNotifications,
} = require("./communityNotifications");

const fieldValue = (item, key) => key.split(".").reduce((value, part) => value?.[part], item);
const matches = (filter, item) => Object.entries(filter).every(([key, value]) => {
  if (key === "$and") return value.every((part) => matches(part, item));
  if (key === "$or") return value.some((part) => matches(part, item));
  if (value && typeof value === "object") {
    if ("$in" in value) return value.$in.includes(fieldValue(item, key));
    if ("$nin" in value) return !value.$nin.includes(fieldValue(item, key));
    if ("$ne" in value) return fieldValue(item, key) !== value.$ne;
    if ("$gt" in value) return fieldValue(item, key) > value.$gt;
  }
  return fieldValue(item, key) === value;
});

const allowManagement = async () => true;
const notificationAudienceMatch = (...args) => rawNotificationAudienceMatch(...args, [], []);

test('former authors retain only ownership-verified decisions in list and unread-count matches', async () => {
  const client = { query: async () => ({ rows: [{ entity_id: 'private-community', member_allowed: false }] }) };
  const proof = { decision_id: 'decision', community_id: 'private-community' };
  const filter = await rawNotificationAudienceMatch(client, { toUserID: 'author' }, 'author', allowManagement, [], [proof]);
  const notice = { toUserID: 'author', type: 'community_post_decision', referenceID: 'decision', fromUserID: 'private-community',
    target: { type: 'realm_review', supportingID: 'decision' } };
  assert.equal(matches(filter, notice), true);
  for (const changed of [{ toUserID: 'other' }, { type: 'post_comment' }, { referenceID: 'forged' },
    { target: { type: 'realm_review', supportingID: 'forged' } }]) assert.equal(matches(filter, { ...notice, ...changed }), false);
  const denied = await rawNotificationAudienceMatch(client, { toUserID: 'author' }, 'author', allowManagement, [], []);
  assert.equal(matches(denied, notice), false);
});

test('former-author decision events recheck ownership while unrelated community events stay blocked', async () => {
  const sent = [];
  let owns = true;
  const stream = authorizedNotificationStream({ sse: (...args) => sent.push(args) }, async () => false, async () => false,
    async (decision, community) => owns && decision === 'decision' && community === 'private-community');
  const payload = { result: { type: 'community_post_decision', review_decision_id: 'decision', community_entity_id: 'private-community' } };
  await stream.sse('notifications', payload);
  owns = false;
  await stream.sse('notifications', payload);
  await stream.sse('notifications', { result: { post_id: 'post', community_entity_id: 'private-community' } });
  assert.deepEqual(sent, [['notifications', payload]]);
});

test('event previews are visible only to current managers and their receipts stay out of the bell', async () => {
  let manager = true;
  const client = { query: async () => ({ rows: manager ? [{ scope: 'event', id: 'event', entity_id: 'event-entity' }] : [] }) };
  const notice = { toUserID: 'viewer', type: 'event_admin_activity', fromUserID: 'event-entity',
    target: { type: 'event', supportingID: 'event' }, isRead: false };
  const match = () => notificationAudienceMatch(client, { toUserID: 'viewer' }, 'viewer', allowManagement);
  assert.equal(matches(await match(), notice), true);
  assert.equal(matches(await match(), { ...notice, type: 'event_admin_inbox' }), false);
  const sent = [];
  const stream = authorizedNotificationStream({ sse: (...args) => sent.push(args) }, undefined, undefined, undefined,
    async (id) => id === 'event' && manager);
  const frame = { result: { type: 'event_admin_activity', event_id: 'event' } };
  await stream.sse('event_notifications_changed', frame);
  manager = false;
  await stream.sse('event_notifications_changed', frame);
  assert.equal(matches(await match(), notice), false);
  assert.deepEqual(sent, [['event_notifications_changed', frame]]);
});

test('a custom post reviewer can receive and stream previews without join-management powers', async () => {
  const client = { query: async () => ({ rows: [{ id: 'club', entity_id: 'garden', member_allowed: true, management_allowed: true }] }) };
  const postReviewer = async (actor, permission) => permission === 'realm.post.review';
  assert.equal(await canManageCommunityNotifications(client, 'viewer', 'garden', postReviewer), true);
  const filter = await notificationAudienceMatch(client, { toUserID: 'viewer' }, 'viewer', postReviewer);
  assert.equal(matches(filter, { toUserID: 'viewer', fromUserID: 'garden', type: 'community_admin_activity',
    isRead: false, content: { headline: 'Community activity preview' } }), true);
});

test("hidden community post notices are excluded even for current members", async () => {
  const database = { query: async () => ({ rows: [{ id: 'realm', entity_id: 'community', member_allowed: true }] }) };
  for (const approval of [0, 1, 2]) {
    const filter = await rawNotificationAudienceMatch(database, { toUserID: 'viewer' }, 'viewer', allowManagement,
      [{ post_id: 'post', entity_id: 'community', approval }], []);
    assert.equal(matches(filter, { toUserID: 'viewer', fromUserID: 'actor', type: 'post_comment',
      target: { type: 'post', supportingID: 'post' } }), approval === 1);
  }
});

test("community scope comes from the recipient's target posts without a stored community field", async () => {
  const notifications = {
    distinct: async (field, match) => {
      assert.equal(field, "target.supportingID");
      assert.deepEqual(match, { toUserID: "viewer", "target.type": "post" });
      return ["private-post", "ordinary-post"];
    },
  };
  const database = {
    query: async (sql, values) => {
      if (sql.includes("FROM newsfeed_posttag")) {
        assert.deepEqual(values, [["private-post", "ordinary-post"]]);
        return { rows: [{ post_id: "private-post", entity_id: "private-community" }] };
      }
      return { rows: [{ entity_id: "private-community", member_allowed: false }] };
    },
  };
  const posts = await notificationPostCommunities(database, notifications, "viewer");
  const filter = await rawNotificationAudienceMatch(
    database, { toUserID: "viewer" }, "viewer", allowManagement, posts, [],
  );
  assert.equal(matches(filter, {
    toUserID: "viewer", fromUserID: "named-actor", type: "post_comment",
    target: { type: "post", supportingID: "private-post" },
  }), false);
  assert.equal(matches(filter, {
    toUserID: "viewer", fromUserID: "named-actor", type: "post_comment",
    target: { type: "post", supportingID: "ordinary-post" },
  }), true);
});

test("private community notices are filtered before notification pagination and counts", async () => {
  const match = { toUserID: "viewer", type: "post_comment" };
  const database = { query: async () => ({ rows: [{ entity_id: "private-community", member_allowed: false, management_allowed: false }] }) };
  const filter = await rawNotificationAudienceMatch(database, match, "viewer", allowManagement, [{post_id:"private-post",entity_id:"private-community"}], []);
  assert.equal(matches(filter, { ...match, fromUserID: "private-community" }), false);
  assert.equal(matches(filter, { ...match, fromUserID: "actor", target: { type: "post", supportingID: "private-post" } }), false);
  assert.equal(matches(filter, { ...match, fromUserID: "ordinary" }), true);
});

test("join request audience excludes demoted managers while retaining their ordinary community activity", async () => {
  const database = { query: async () => ({ rows: [
    { entity_id: "managed", member_allowed: true, management_allowed: true },
    { entity_id: "demoted", member_allowed: true, management_allowed: false },
    { entity_id: "inactive", member_allowed: false, management_allowed: false },
  ] }) };
  const filter = await notificationAudienceMatch(database, { toUserID: "viewer" }, "viewer", allowManagement);
  const notice = { toUserID: "viewer", fromUserID: "requester", type: "community_join_request" };
  for (const type of ["community_join_request", "community_admin_activity"]) {
    Object.assign(notice, { content: { headline: "Community activity preview" }, isRead: false });
    assert.equal(matches(filter, { ...notice, type, fromUserID: "managed" }), type !== "community_join_request");
    for (const community of ["demoted", "inactive", "unknown", undefined]) {
      assert.equal(matches(filter, { ...notice, type, fromUserID: community }), false);
    }
  }
  assert.equal(matches(filter, { ...notice, toUserID: "other", fromUserID: "managed" }), false);
  assert.equal(matches(filter, { ...notice, type: "post_comment", community_entity_id: "demoted" }), true);
  assert.equal(matches(filter, { ...notice, type: "follow" }), true);
});

test("saved preview sentences remain immutable when read or normalized", async () => {
  for (const [count, communityName, expected] of [
    [1, "Garden Club", "Saved one activity."],
    [3, undefined, "Saved three activities."],
  ]) {
    const item = {
      type: "community_admin_activity", fromUserID: "garden", community_entity_id: "garden",
      community_name: communityName, activity_count: count, activity_revision: 8,
      content: { headline: "Community Activity", details: expected },
      target: { type: "community_notifications", supportingID: "garden-realm" },
    };
    await normalizeCommunityNotifications({ query: async () => ({ rows: [] }) }, [item]);
    assert.equal(item.content.details, expected);
    assert.equal(item.fromUserID, "garden");
    assert.equal(item.activity_revision, 8);
    assert.equal(item.is_anonymous, undefined);
  }
});

test("join request normalization preserves requester, label and management destinations", async () => {
  const item = {
    type: "community_join_request", referenceID: "invite", referenceStatus: false,
    toUserID: "manager", fromUserID: "maya", community_entity_id: "garden",
    content: { headline: "Community Join Request", details: "Maya wants to join Garden Club" },
    target: { type: "community_notifications", supportingID: "garden-realm" },
    redirects: [
      { platform: "web", type: "community_notifications", route: "/realms/garden-realm/notifications" },
      { platform: "android", type: "community_notifications", route: "/realm/garden-realm/manage/notifications" },
      { platform: "ios", type: "community_notifications", route: "/realm/garden-realm/manage/notifications" },
    ],
  };
  const expected = structuredClone(item);
  await normalizeCommunityNotifications({ query: async () => ({ rows: [] }) }, [item]);
  assert.deepEqual(item, expected);
  const { attachNotificationUx } = require("./notificationactions");
  const projected = attachNotificationUx(item);
  assert.deepEqual(projected.redirects, expected.redirects);
  assert.deepEqual(projected.actions, []);
});

test("management stream authorization reads current active community manager roles", async () => {
  for (const allowed of [true, false]) {
    const client = { query: async (sql, params) => {
      assert.deepEqual(params, ["viewer", "garden"]);
      assert.match(sql, /r\.is_active = TRUE/);
      assert.match(sql, /member_role\.code/);
      assert.match(sql, /member_role\.realm_id = m\.realm_id/);
      assert.match(sql, /entity_role_permissions/);
      return { rows: allowed ? [{ id: "garden-realm", entity_id: "garden" }] : [] };
    } };
    assert.equal(await canManageCommunityNotifications(client, "viewer", "garden", allowManagement), allowed);
  }
});

test("management audience honors permission denials without hiding ordinary notices", async () => {
  const database = { query: async () => ({ rows: [
    { id: "garden-realm", entity_id: "garden", member_allowed: true, management_allowed: true },
    { id: "other-realm", entity_id: "other", member_allowed: true, management_allowed: true },
  ] }) };
  const checkPermission = async (actor, permission, realm) => {
    assert.equal(actor, "viewer");
    assert.ok(require('./communityNotificationPermissions').MANAGEMENT_PERMISSIONS.includes(permission));
    return realm === "other-realm";
  };
  const filter = await notificationAudienceMatch(database, { toUserID: "viewer" }, "viewer", checkPermission);
  for (const type of ["community_join_request", "community_admin_activity"]) {
    assert.equal(matches(filter, { toUserID: "viewer", type, fromUserID: "garden" }), false);
    assert.equal(matches(filter, { toUserID: "viewer", type, fromUserID: "other", content: { headline: "Community activity preview" }, isRead: false }), type !== "community_join_request");
  }
  assert.equal(matches(filter, { toUserID: "viewer", type: "post_comment", community_entity_id: "garden" }), true);
});

test("management stream rejects explicit permission denial and inactive catalog access", async () => {
  const database = { query: async () => ({ rows: [{ id: "garden-realm", entity_id: "garden" }] }) };
  for (const permission of [false, true]) {
    const allowed = await canManageCommunityNotifications(database, "viewer", "garden", async (actor, name, realm) => {
      assert.equal(actor, 'viewer');
      assert.equal(realm, 'garden-realm');
      assert.ok(require('./communityNotificationPermissions').MANAGEMENT_PERMISSIONS.includes(name));
      return permission;
    });
    assert.equal(allowed, permission);
  }
  assert.equal(await canManageCommunityNotifications(database, "viewer", "garden", async () => {
    throw new Error("Permission catalog unavailable");
  }), false);
});

test("join request streams reauthorize each event and fail closed after demotion or errors", async () => {
  const delivered = [];
  let allowed = true;
  const stream = authorizedNotificationStream(
    { sse: (event, data) => delivered.push([event, data]) },
    async () => true,
    async (communityID) => {
      assert.equal(communityID, "garden");
      if (allowed === null) throw new Error("database unavailable");
      return allowed;
    },
  );
  const expected = [];
  for (const type of ["community_join_request", "community_admin_activity"]) {
    const payload = { message: "Community notifications changed", result: { type, fromUserID: "garden", realm_id: "garden-realm" } };
    allowed = true;
    await stream.sse("notifications", payload);
    expected.push(["notifications", payload]);
    allowed = false;
    await stream.sse("notifications", payload);
    allowed = null;
    await stream.sse("notifications", payload);
    await authorizedNotificationStream({ sse: () => assert.fail("unguarded management event") }, async () => true).sse("notifications", payload);
  }
  assert.deepEqual(delivered, expected);
});

test("current named activity uses its actor while anonymized and deleted notices mask stale identities", async () => {
  const destinations = [{ post_id: "post", post_author_id: "owner", community_entity_id: "garden", community_name: "Garden Club" }];
  const activities = [
    { kind: "comment", reference_id: "named", post_id: "post", actor_id: "named-actor", is_anonymous: false, live: true, handle: "maya" },
    { kind: "post_reaction", reference_id: "anonymous", post_id: "post", actor_id: "secret-actor", is_anonymous: true, live: true, handle: "secret" },
  ];
  const client = { query: async (sql) => ({ rows: sql.includes("FROM newsfeed_post p") ? destinations : activities }) };
  const items = [
    { type: "post_comment", referenceID: "named", fromUserID: "garden", target: { type: "post", supportingID: "post", anchor: "named" } },
    { type: "post_reaction", referenceID: "anonymous", fromUserID: "secret-actor", community_entity_id: "garden", content: { details: "@secret reacted" }, target: { type: "post", supportingID: "post" } },
    { type: "comment_reaction", referenceID: "deleted", fromUserID: "deleted-actor", community_entity_id: "garden", content: { details: "@deleted reacted" }, target: { type: "post", supportingID: "post" } },
    { type: "follow", referenceID: "ordinary", fromUserID: "ordinary" },
  ];
  items[0].toUserID = "owner";
  items[1].toUserID = "owner";
  await normalizeCommunityNotifications(client, items);
  assert.equal(items[0].fromUserID, "named-actor");
  assert.equal(items[0].community_entity_id, "garden");
  assert.equal(items[0].community_name, "Garden Club");
  assert.equal(items[0].is_anonymous, false);
  assert.equal(items[0].target.anchor, "named");
  assert.equal(items[0].content.details, "@maya commented on your post in the community.");
  assert.equal(items[1].content.details, "An anonymous member reacted on your post in the community.");
  for (const item of items.slice(1, 3)) {
    assert.equal(item.fromUserID, "garden");
    assert.equal(item.is_anonymous, true);
    assert.equal(JSON.stringify(item).includes("secret"), false);
    assert.equal(JSON.stringify(item).includes("deleted-actor"), false);
  }
  assert.deepEqual(items[3], { type: "follow", referenceID: "ordinary", fromUserID: "ordinary" });
});

test("notification streams omit revoked community notices and preserve ordinary events", async () => {
  const delivered = [];
  const stream = authorizedNotificationStream(
    { sse: (event, data) => delivered.push([event, data]) },
    async () => false,
  );
  await stream.sse("notifications", { result: { post_id: "private", community_entity_id: "community" } });
  await stream.sse("session", { result: "ordinary" });
  assert.deepEqual(delivered, [["session", { result: "ordinary" }]]);
});

test("community Scene tags and replies retain Scene wording and current anonymity", async () => {
  const target = { type: "post", supportingID: "scene" };
  const items = [
    { type: "tag_notification", referenceID: "scene", fromUserID: "author",
      target, content: { details: "@author tagged you" } },
    { type: "post_comment", referenceID: "reply", toUserID: "reader",
      target, content: { headline: "Scene Comment Reply" } },
  ];
  const client = { query: async (sql) => ({ rows: sql.includes("FROM newsfeed_post p")
    ? [{ post_id: "scene", post_author_id: "author", community_entity_id: "community",
      content_type: "scene", post_is_anonymous: true, post_live: true }]
    : [{ kind: "comment", reference_id: "reply", post_id: "scene",
      actor_id: "friend", handle: "friend", live: true }] }) };
  await normalizeCommunityNotifications(client, items);
  assert.equal(items[0].content.details, "An anonymous member tagged you in a community Scene.");
  assert.equal(items[0].fromUserID, "community");
  assert.equal(items[0].is_anonymous, true);
  assert.equal(items[1].content.details, "@friend replied to your comment on a Scene in the community.");
});

test("trusted community media notices keep their community avatar and specific media description", async () => {
  const item = { type: "community_activity", fromUserID: "garden", community_entity_id: "garden", is_anonymous: false, referenceID: "media", target: { type: "post", supportingID: "media" }, content: { details: "Garden Club updated their cover photo." } };
  const comment = { type: "post_comment", referenceID: "comment", target: { type: "post", supportingID: "media" } };
  const client = { query: async (sql) => ({ rows: sql.includes("FROM newsfeed_post p") ? [{ post_id: "media", community_entity_id: "garden", community_name: "Garden Club", post_author_id: "garden", from_system: true, details: { community_media_update: true } }] : [{ kind: "comment", reference_id: "comment", post_id: "media", actor_id: "maya", is_anonymous: false, live: true, handle: "maya" }] }) };
  await normalizeCommunityNotifications(client, [item, comment]);
  assert.equal(item.fromUserID, "garden");
  assert.equal(item.is_anonymous, false);
  assert.equal(item.content.details, "Garden Club updated their cover photo.");
  assert.equal(comment.fromUserID, "maya");
});

test("community event announcements use the event title and retain their scope and wording", async () => {
  const target = { type: "post", supportingID: "event-post" };
  const content = { headline: "New event", details: "Your community announced an event." };
  const item = { type: "event_post_created", fromUserID: "garden", referenceID: "event-post", target, content };
  const current = { ...item, content: { ...content, headline: "Title at announcement" } };
  const client = { query: async (sql) => ({ rows: sql.includes("FROM newsfeed_post p") ? [
    { post_id: "event-post", community_entity_id: "garden", community_name: "Garden Club",
      content_type: "event", event_title: "Garden Walk", post_live: true },
  ] : [] }) };
  await normalizeCommunityNotifications(client, [item, current]);
  assert.equal(item.fromUserID, "garden");
  assert.equal(item.is_anonymous, false);
  assert.deepEqual(item.target, target);
  assert.deepEqual(item.content, { ...content, headline: "Garden Walk" });
  assert.equal(current.content.headline, "Title at announcement");
});

test("personal lists retain read previews while excluding management inbox rows and legacy summaries", async () => {
  const database = { query: async () => ({ rows: [{ id: "club", entity_id: "garden", member_allowed: true, management_allowed: true }] }) };
  const filter = await notificationAudienceMatch(database, { toUserID: "viewer" }, "viewer", allowManagement);
  const saved = { toUserID: "viewer", type: "community_admin_activity", fromUserID: "garden", isRead: false,
    content: { headline: "Community activity preview", details: "3 new activities in your community. Check them out." } };
  assert.equal(matches(filter, saved), true);
  assert.equal(matches(filter, { ...saved, isRead: true }), true);
  for (const changed of [{ content: { headline: "Community activity" } }, { type: "community_join_request" }, { type: "community_admin_inbox" }]) {
    assert.equal(matches(filter, { ...saved, ...changed }), false);
  }
});



test("reading an admin preview retains its saved content and history while clearing the unread count", async () => {
  const database = { query: async () => ({ rows: [
    { id: "club", entity_id: "garden", member_allowed: true, management_allowed: true },
    { id: "demoted-club", entity_id: "demoted", member_allowed: true, management_allowed: false },
  ] }) };
  const saved = { notificationID: "preview-id", toUserID: "viewer", fromUserID: "garden",
    type: "community_admin_activity", isRead: false,
    content: { headline: "Community activity preview", details: "3 new activities in your community. Check them out." } };
  const originalContent = JSON.stringify(saved.content);
  const { notificationReadMatch } = require("./communityNotifications");
  const read = notificationReadMatch("viewer", [{ notificationID: saved.notificationID }]);
  assert.equal(matches(read, saved), true);
  saved.isRead = true;

  const personal = await notificationAudienceMatch(database, { toUserID: "viewer" }, "viewer", allowManagement);
  const unread = await notificationAudienceMatch(database, { toUserID: "viewer", isRead: false }, "viewer", allowManagement);
  assert.equal(matches(personal, saved), true);
  assert.equal(matches(unread, saved), false);
  assert.equal(saved.notificationID, "preview-id");
  assert.equal(JSON.stringify(saved.content), originalContent);
  assert.equal(matches(personal, { ...saved, toUserID: "other-admin" }), false);
  assert.equal(matches(personal, { ...saved, fromUserID: "demoted" }), false);
});
