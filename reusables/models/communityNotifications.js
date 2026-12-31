// Ownership uses toUserID. Community scope for personal activity is resolved
// from its existing target post before pagination, never from an extra field.
const { MANAGEMENT_PERMISSIONS, memberHasAnyPermissionSQL } = require('./communityNotificationPermissions');
const { eventManagementQuery } = require('./eventAccess');
const EVENT_ADMIN_ACTIVITY = "event_admin_activity";
const EVENT_ADMIN_INBOX = "event_admin_inbox";
const MANAGEMENT_NOTIFICATION_TYPES = [
  "community_join_request",
  "community_admin_activity",
  "community_admin_inbox",
];
const isCommunityManagementNotification = (item) =>
  MANAGEMENT_NOTIFICATION_TYPES.includes(item?.type);

const managementPermission = (...args) =>
  require("../hooks/permissionChecker").hasActivePermission(...args);

const hasManagementPermission = async (viewerID, realmID, checkPermission) => {
  for (const code of MANAGEMENT_PERMISSIONS) {
    try {
      if (await checkPermission(viewerID, code, realmID)) return true;
    } catch {
      // Disabled/unavailable capabilities do not authorize a management event.
    }
  }
  return false;
};

const notificationReadMatch = (viewerID, summaries = []) => {
  if (!Array.isArray(summaries) || summaries.length > 500) {
    throw new TypeError("Invalid community notification read snapshots");
  }
  const snapshots = summaries.flatMap((item) => {
    if (
      !item ||
      typeof item.notificationID !== "string" ||
      !item.notificationID ||
      item.notificationID.length > 200 ||
      (item.activity_revision !== undefined &&
        (!Number.isSafeInteger(item.activity_revision) ||
          item.activity_revision < 0))
    ) {
      throw new TypeError("Invalid community notification read snapshot");
    }
    return ["community_admin_activity", EVENT_ADMIN_ACTIVITY].map(type => ({
      type, notificationID: item.notificationID,
    }));
  });
  return {
    toUserID: viewerID,
    type: { $ne: "community_admin_inbox" },
    isRead: false,
    $and: [{ type: { $ne: EVENT_ADMIN_INBOX } }],
    $or: [{ $and: [{ type: { $ne: "community_admin_activity" } }, { type: { $ne: EVENT_ADMIN_ACTIVITY } }] }, ...snapshots],
  };
};

// Use the saved timestamp consistently across services. A refreshed community
// preview keeps its Mongo slot but must move above older personal activity.
const notificationSortStages = (keepTime = false) => {
  const created = {
    $convert: { input: "$_id", to: "date", onError: null, onNull: null },
  };
  return [
    {
      $addFields: {
        _notificationSort: {
          $convert: {
            input: "$date.date",
            to: "date",
            onError: created,
            onNull: created,
          },
        },
      },
    },
    { $sort: { _notificationSort: -1, _id: -1 } },
    ...(keepTime ? [] : [{ $project: { _notificationSort: 0 } }]),
  ];
};

const notificationPostCommunities = async (client, notifications, viewerID) => {
  const postIDs = await notifications.distinct("target.supportingID", {
    toUserID: viewerID,
    "target.type": "post",
  });
  if (!postIDs.length) return [];
  const { rows } = await client.query(
    `SELECT t.post_id, r.entity_id, r.name, p.approval
     FROM newsfeed_posttag t
     JOIN newsfeed_post p ON p.post_id = t.post_id
     JOIN community_realm r ON r.entity_id = t.entity_id AND r.type = 'community'
     WHERE t.post_id = ANY($1::text[])`,
    [postIDs.map(String)],
  );
  return rows;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function reviewDecisionProofs(client, viewerID, ids) {
  const safe = [...new Set(ids.filter(id => typeof id === 'string' && uuidPattern.test(id)))];
  if (!safe.length) return [];
  const { rows } = await client.query(`SELECT d.id::text AS decision_id, r.entity_id AS community_id
    FROM community_approvals d JOIN newsfeed_post p ON p.post_id = d.target_id
    JOIN community_realm r ON r.id = d.realm_id AND r.type = 'community'
    WHERE d.target_kind = 'post' AND d.action IN ('approve','reject','takedown')
      AND p.entity_id = $1 AND d.id = ANY($2::uuid[])`, [viewerID, safe]);
  return rows;
}

async function canReceiveCommunityDecision(client, viewerID, decisionID, communityID) {
  if (!viewerID || !communityID) return false;
  const proofs = await reviewDecisionProofs(client, viewerID, [decisionID]);
  return proofs.some(row => String(row.community_id) === String(communityID));
}

async function notificationDecisionProofs(client, notifications, viewerID) {
  const ids = await notifications.distinct('referenceID', {
    toUserID: viewerID, type: 'community_post_decision', 'target.type': 'realm_review',
  });
  return reviewDecisionProofs(client, viewerID, ids);
}

const notificationAudienceMatch = async (
  client,
  match,
  viewerID,
  checkPermission = managementPermission,
  communityPosts = null,
  reviewDecisions = null,
) => {
  const posts =
    communityPosts ??
    (await notificationPostCommunities(
      client,
      require("../../schema/users/notifications"),
      viewerID,
    ));
  const { rows } = await client.query(
    `SELECT r.id, r.entity_id, 'community' AS scope,
            (r.is_active = TRUE AND m.entity_id IS NOT NULL) AS member_allowed,
            (r.is_active = TRUE AND COALESCE(${memberHasAnyPermissionSQL('m', 'member_role')}, FALSE)) AS management_allowed
     FROM community_realm r
     LEFT JOIN community_member m ON m.realm_id = r.id AND m.entity_id = $1
     LEFT JOIN entity_role member_role ON member_role.id = m.role_id
     WHERE r.type = 'community'
     UNION ALL
     SELECT managed_event.id, managed_event.entity_id, 'event' AS scope, TRUE, TRUE
     FROM (${eventManagementQuery}) managed_event`,
    [viewerID],
  );
  const managedEvents = rows.filter(row => row.scope === "event").map(row => String(row.id));
  const communities = rows.filter(row => row.scope !== "event");
  const blocked = communities
    .filter((row) => !row.member_allowed)
    .map((row) => String(row.entity_id));
  const managed = [];
  for (const row of communities) {
    if (
      row.management_allowed &&
      (await hasManagementPermission(viewerID, row.id, checkPermission))
    ) {
      managed.push(String(row.entity_id));
    }
  }
  const blockedPosts = posts
    .filter((post) => blocked.includes(String(post.entity_id)) || (post.approval != null && post.approval !== 1))
    .map((post) => String(post.post_id));
  const proofs = reviewDecisions ?? await notificationDecisionProofs(client, require('../../schema/users/notifications'), viewerID);
  const decisionMatches = proofs.map(row => ({ referenceID: String(row.decision_id),
    'target.supportingID': String(row.decision_id), fromUserID: String(row.community_id) }));
  return {
    $and: [
      match,
      { type: { $nin: ["community_join_request", "community_admin_inbox", EVENT_ADMIN_INBOX] } },
      {
        $or: [
          { type: { $ne: EVENT_ADMIN_ACTIVITY } },
          { "target.type": "event", "target.supportingID": { $in: managedEvents } },
        ],
      },
      {
        $or: [
          { type: { $ne: "community_admin_activity" } },
          // Read previews remain in history; unread-only callers filter via match.
          { "content.headline": "Community activity preview" },
        ],
      },
      {
        $or: [
          { $and: [
            { type: { $ne: 'community_post_decision' } },
            ...(blocked.length ? [{ fromUserID: { $nin: blocked } }] : []),
            ...(blockedPosts.length ? [{ 'target.supportingID': { $nin: blockedPosts } }] : []),
            { $or: [{ type: { $nin: MANAGEMENT_NOTIFICATION_TYPES } }, { fromUserID: { $in: managed } }] },
          ] },
          ...(decisionMatches.length ? [{ $and: [
            { type: 'community_post_decision', 'target.type': 'realm_review' }, { $or: decisionMatches },
          ] }] : []),
        ],
      },
    ],
  };
};

const canManageCommunityNotifications = async (
  client,
  viewerID,
  communityID,
  checkPermission = managementPermission,
) => {
  if (!viewerID || !communityID) return false;
  const { rows } = await client.query(
    `SELECT r.id, r.entity_id FROM community_realm r
     JOIN community_member m ON m.realm_id = r.id AND m.entity_id = $1
     JOIN entity_role member_role ON member_role.id = m.role_id
     WHERE r.entity_id = $2 AND r.type = 'community' AND r.is_active = TRUE
       AND ${memberHasAnyPermissionSQL('m', 'member_role')}
     LIMIT 1`,
    [viewerID, communityID],
  );
  if (!rows.length) return false;
  return hasManagementPermission(viewerID, rows[0].id, checkPermission);
};

const authorizedNotificationStream = (
  response,
  authorize,
  authorizeManagement = async () => false,
  authorizeDecision = async () => false,
  authorizeEvent = async () => false,
) => ({
  async sse(event, payload) {
    const target = payload?.result;
    if (target?.type === EVENT_ADMIN_ACTIVITY) {
      try {
        if (!(await authorizeEvent(target.event_id))) return;
      } catch { return; }
    } else if (target?.type === 'community_post_decision') {
      try {
        if (!(await authorizeDecision(target.review_decision_id, target.community_entity_id))) return;
      } catch { return; }
    } else if (isCommunityManagementNotification(target)) {
      try {
        // Current notices identify the community as sender. Retain support
        // for already queued event metadata from the previous service version.
        const sender = target.fromUserID || target.community_entity_id;
        if (!sender || !(await authorizeManagement(sender))) return;
      } catch {
        return;
      }
    } else if (target?.community_entity_id && target?.post_id) {
      try {
        if (!(await authorize(target.post_id))) return;
      } catch {
        return;
      }
    }
    response.sse(event, payload);
  },
});

const normalizeCommunityNotifications = async (client, items) => {
  const candidates = items.filter(
    (item) =>
      !isCommunityManagementNotification(item) && item.target?.type === "post",
  );
  if (!candidates.length) return;
  const postIDs = [
    ...new Set(
      candidates
        .map((item) => item.target?.supportingID)
        .filter(Boolean)
        .map(String),
    ),
  ];
  const { rows: destinations } = await client.query(
    `SELECT p.post_id, r.entity_id AS community_entity_id, r.name AS community_name,
            p.entity_id AS post_author_id, p.from_system, p.details, p.content_type,
            series.title AS event_title,
            p.is_anonymous AS post_is_anonymous,
            (p.deleted_at IS NULL AND NOT p.is_archived) AS post_live,
            COALESCE(u.username, author.slug, b.handle) AS post_author_handle
     FROM newsfeed_post p JOIN newsfeed_posttag t ON t.post_id = p.post_id
     JOIN community_realm r ON r.entity_id = t.entity_id AND r.type = 'community'
     LEFT JOIN user_account u ON u.entity_id = p.entity_id
     LEFT JOIN community_realm author ON author.entity_id = p.entity_id
     LEFT JOIN bot_bot b ON b.entity_id = p.entity_id
     LEFT JOIN event_series series ON p.content_type = 'event'
       AND series.realm_id = (p.details->>'event_id') AND series.announcement_reference = p.post_id
     WHERE p.post_id = ANY($1::text[])`,
    [postIDs],
  );
  const byPost = new Map(destinations.map((row) => [String(row.post_id), row]));
  const scoped = candidates.filter((item) =>
    byPost.has(String(item.target?.supportingID)),
  );
  if (!scoped.length) return;
  const references = [
    ...new Set(scoped.map((item) => String(item.referenceID))),
  ];
  const { rows: activities } = await client.query(
    `SELECT a.*, COALESCE(u.username, r.slug, b.handle) AS handle
     FROM (
       SELECT 'comment' AS kind, c.comment_id AS reference_id, c.post_id,
              c.entity_id AS actor_id, c.is_anonymous, c.deleted_at IS NULL AS live
       FROM newsfeed_comment c WHERE c.comment_id = ANY($1::text[])
       UNION ALL
       SELECT 'post_reaction', x.reaction_id, x.post_id, x.entity_id, x.is_anonymous, TRUE
       FROM newsfeed_reaction x WHERE x.reaction_id = ANY($1::text[])
       UNION ALL
       SELECT 'comment_reaction', x.reaction_id, c.post_id, x.entity_id, x.is_anonymous, c.deleted_at IS NULL
       FROM newsfeed_commentreaction x JOIN newsfeed_comment c ON c.comment_id = x.comment_id
       WHERE x.reaction_id = ANY($1::text[])
     ) a
     LEFT JOIN user_account u ON u.entity_id = a.actor_id
     LEFT JOIN community_realm r ON r.entity_id = a.actor_id
     LEFT JOIN bot_bot b ON b.entity_id = a.actor_id`,
    [references],
  );
  const activityMap = new Map(
    activities.map((row) => [`${row.kind}:${row.reference_id}`, row]),
  );
  for (const item of scoped) {
    const destination = byPost.get(String(item.target?.supportingID));
    const communityID = String(destination.community_entity_id);
    const kind = ["post_reaction", "comment_reaction"].includes(item.type)
      ? item.type
      : "comment";
    const activity = activityMap.get(`${kind}:${item.referenceID}`);
    const current =
      activity &&
      activity.live &&
      String(activity.post_id) === String(item.target?.supportingID);
    const anonymous = !current || activity.is_anonymous;
    item.community_entity_id = communityID;
    item.community_name =
      destination?.community_name || item.community_name || null;
    const isScene = destination.content_type === "scene";
    const noun = isScene ? "Scene" : "post";
    if (item.type === "event_post_created" && destination.content_type === "event" &&
        String(item.referenceID) === String(destination.post_id)) {
      item.fromUserID = communityID;
      item.is_anonymous = false;
      const headline = item.content?.headline?.trim();
      if ((!headline || headline === "New event") && destination.post_live && destination.event_title?.trim()) {
        item.content = { ...item.content, headline: destination.event_title.trim() };
      }
      continue;
    }
    if (item.type === "tag_notification" && String(item.referenceID) === String(destination.post_id)) {
      const named = destination.post_live && !destination.post_is_anonymous && !item.is_anonymous;
      const subject = named
        ? destination.post_author_handle ? `@${destination.post_author_handle}` : "A member"
        : "An anonymous member";
      item.fromUserID = named ? String(destination.post_author_id) : communityID;
      item.is_anonymous = !named;
      item.content = {
        ...item.content,
        ...(isScene ? { headline: "Tagged in a Scene" } : {}),
        details: destination.post_live
          ? `${subject} tagged you in a community ${noun}.`
          : "New activity in your community.",
      };
      continue;
    }
    if (
      item.type === "community_activity" &&
      String(item.referenceID) === String(item.target?.supportingID) &&
      destination?.from_system &&
      destination.details?.community_media_update === true &&
      String(destination.post_author_id) === communityID
    ) {
      item.is_anonymous = false;
      item.fromUserID = communityID;
      continue;
    }
    item.is_anonymous = Boolean(anonymous);
    item.fromUserID = anonymous ? communityID : String(activity.actor_id);
    const verbs = {
      post_reaction: "reacted",
      comment_reaction: isScene ? "reacted to your comment" : "reacted to a comment",
      comment_mention: isScene ? "mentioned you in a comment" : "mentioned you",
    };
    const isReply = ["Replied Comment", "Scene Comment Reply"].includes(item.content?.headline);
    const verb =
      verbs[item.type] ||
      (isReply ? (isScene ? "replied to your comment" : "replied") : "commented");
    const subject = anonymous
      ? "An anonymous member"
      : activity.handle
        ? `@${activity.handle}`
        : "A member";
    const postLabel =
      String(item.toUserID) === String(destination?.post_author_id)
        ? `your ${noun}`
        : `a ${noun}`;
    item.content = {
      ...item.content,
      details: current
        ? `${subject} ${verb} on ${postLabel} in the community.`
        : "New activity in your community.",
    };
  }
};

module.exports = {
  EVENT_ADMIN_ACTIVITY,
  notificationDecisionProofs,
  canReceiveCommunityDecision,
  MANAGEMENT_NOTIFICATION_TYPES,
  isCommunityManagementNotification,
  notificationSortStages,
  notificationAudienceMatch,
  notificationReadMatch,
  notificationPostCommunities,
  canManageCommunityNotifications,
  authorizedNotificationStream,
  normalizeCommunityNotifications,
};

