require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const sse = require("sse-express");
const {
  sseNotificationsWaiters,
  SendTagPostNotification,
  postActivityChannel,
  BroadcastCommentTyping,
} = require("../../reusables/hooks/sse");
const dateGetter = require("../../reusables/hooks/getDate");
const timeGetter = require("../../reusables/hooks/getTime");
const makeID = require("../../reusables/hooks/makeID");
const { savePostHashtags } = require("../../reusables/hooks/hashtags");
const {
  assertOwnUpload,
  vetEncodedVideo,
  vetPoster,
  vetSceneMedia,
} = require("../../reusables/hooks/momentMedia");
const {
  resolveAttachable,
  attachRecords,
} = require("../../reusables/media/uploads");
const { publishRelease } = require("../../reusables/media/release");
const { notifyCommunityMediaUpdate } = require("../../reusables/models/communityMediaNotifications");
const { notifyCommunityPostCreated } = require("../../reusables/models/communityPostNotifications");
const { eventForSharing, sharedEventReference } = require("../../reusables/models/eventAccess");
const { publishRequired, QUEUES } = require("../../reusables/rabbitmq/workqueue");

// What a post (feed post, profile/cover photo, moment) may be made from.
const POST_UPLOAD_PURPOSES = [
  "post_media",
  "avatar",
  "cover",
  "moment",
  "moment_poster",
];
const SCENE_UPLOAD_PURPOSES = ["scene", "scene_poster"];
const {
  jwtchecker,
  jwtssechecker,
  createJWT,
} = require("../../reusables/hooks/jwthelper");
const {
  requiresPermission,
} = require("../../reusables/hooks/permissionChecker");
const router = express.Router();

const Posts = require("../../schema/posts/posts");
const UserNotifications = require("../../schema/users/notifications");
const {
  checkPostIDExisting,
  GetAllPostsCountInProfile,
  updateRankingScore,
  createPostScore,
  queueContentTagging,
  ResolvePostPrivacyStatus,
  CanEntityViewPost,
  postVisibleToSQL,
  POST_KINDS,
  EPHEMERAL_LIFETIME_MS,
  THOUGHT_MAX_LENGTH,
  MOMENT_CAPTION_MAX_LENGTH,
  THOUGHT_MOODS,
  EPHEMERAL_AUDIENCES,
  isEphemeralKind,
  logPostShare,
} = require("../../reusables/models/posts");
const { checkNotifID } = require("../../reusables/models/notifications");
const {
  GetListOfContacts,
  GetSenderDetails,
} = require("../../reusables/models/users");
const push = require("../../reusables/hooks/pushnotification");
const {
  SEND_TAG_POST_NOTIFICATION,
} = require("../../reusables/vars/rabbitmqevents");
const producer = require("../../reusables/rabbitmq/producer");
const {
  publish,
  listen,
  stop_listen,
} = require("../../reusables/redis/pubsub");
const pool = require("../../reusables/database/postgres");
const { activeRealmSQL, lockActiveRealmScopes } = require("../../reusables/models/realmAccess");
const { resolveCommunityPostApproval } = require("../../reusables/models/communityPublication");
const {
  loadPostCommunity,
  loadCommunityMediaRealm,
  parseAnonymousFlag,
  resolveCommunityDestination,
  validateCommunityInteraction,
  validateCommunityShare,
  validateAnonymousUploads,
} = require("../../reusables/models/communityPosts");
const { generateUUID } = require("../../reusables/hooks/transformers");
const { authorizedPostStream } = require("../../reusables/hooks/postActivityStream");

const {
  interactionScoreBump,
  followerInteractionScoreBump,
  bulkFanoutToCache,
} = require("../../reusables/hooks/interactionscoring");

const JWT_SECRET = process.env.JWT_SECRET;

router.get("/preview/:postID", jwtchecker, async (req, res) => {
  const userID = req.params.userID;
  const postID = req.params.postID;
  const contactslist = await GetListOfContacts(userID);

  // console.log(contactslist);

  await Posts.aggregate([
    //find({ userID: profileUserID }).sort({ _id: -1 }).limit(range)
    {
      $match: {
        $and: [
          {
            $or: [
              { userID: { $in: contactslist } },
              { "tagging.users": { $in: contactslist } },
              { "privacy.status": "public" },
              {
                $and: [
                  { "privacy.status": "filtered" },
                  { "privacy.users": userID },
                ],
              },
            ],
          },
          {
            postID: postID,
          },
        ],
      },
    },
    {
      $lookup: {
        from: "useraccount",
        localField: "tagging.users",
        foreignField: "userID",
        as: "tagged_users",
      },
    },
    {
      $lookup: {
        from: "useraccount",
        let: { userIDPass: "$userID" },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ["$userID", "$$userIDPass"] },
            },
          },
        ],
        as: "post_owner",
      },
    },
    {
      $unwind: "$post_owner",
    },
    {
      $sort: {
        _id: -1,
      },
    },
    {
      $project: {
        "tagged_users.dateCreated": 0,
        "tagged_users.email": 0,
        "tagged_users.password": 0,
        "post_owner.dateCreated": 0,
        "post_owner.email": 0,
        "post_owner.password": 0,
      },
    },
  ])
    .then((result) => {
      var posts = result;
      // console.log(result)
      const encodedResult = createJWT({
        preview: posts[0],
      });

      res.send({ status: true, result: encodedResult });
    })
    .catch((err) => {
      res.send({ status: false, message: err.message });
      console.log(err);
    });
});

router.get("/userposts/:profileUserID", jwtchecker, async (req, res) => {
  const profileUserID = req.params.profileUserID;
  const page = req.headers["page"];
  const range = req.headers["range"];
  const totalposts = await GetAllPostsCountInProfile(profileUserID);

  await Posts.aggregate([
    //find({ userID: profileUserID }).sort({ _id: -1 }).limit(range)
    {
      $match: {
        $or: [{ userID: profileUserID }, { "tagging.users": profileUserID }],
      },
    },
    {
      $lookup: {
        from: "useraccount",
        localField: "tagging.users",
        foreignField: "userID",
        as: "tagged_users",
      },
    },
    {
      $lookup: {
        from: "useraccount",
        let: { userIDPass: "$userID" },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ["$userID", "$$userIDPass"] },
            },
          },
        ],
        as: "post_owner",
      },
    },
    {
      $unwind: "$post_owner",
    },
    {
      $sort: {
        _id: -1,
      },
    },
    {
      $skip: (parseInt(page) - 1) * parseInt(range),
    },
    {
      $limit: parseInt(range),
    },
    {
      $project: {
        "tagged_users.dateCreated": 0,
        "tagged_users.email": 0,
        "tagged_users.password": 0,
        "post_owner.dateCreated": 0,
        "post_owner.email": 0,
        "post_owner.password": 0,
      },
    },
  ])
    .then((result) => {
      var posts = result;
      // console.log(result)
      // const encodedResult = createJWT({
      //   posts: posts,
      //   total: totalposts,
      // });

      res.send({
        status: true,
        result: {
          posts: posts,
          total: totalposts,
        },
      });
    })
    .catch((err) => {
      res.send({ status: false, message: err.message });
      console.log(err);
    });
});

const notifyTaggedUser = async (
  entityID,
  username,
  postID,
  { community, isAnonymous, isScene },
) => {
  // Only committed tags on a live post are eligible for dispatch. Use the
  // actual recipient entity's audience and lifecycle, including page tags.
  const { rows: recipients } = await pool.query(
    `SELECT DISTINCT t.entity_id AS "entityID"
     FROM newsfeed_posttag t
     JOIN newsfeed_post p ON p.post_id = t.post_id
     LEFT JOIN user_account u ON u.entity_id = t.entity_id
     LEFT JOIN community_realm r ON r.entity_id = t.entity_id AND r.type = 'page'
     LEFT JOIN bot_bot b ON b.entity_id = t.entity_id
     WHERE p.post_id = $1 AND p.deleted_at IS NULL AND p.approval = 1
       AND NOT p.is_archived AND (p.expires_at IS NULL OR p.expires_at > now())
       AND t.entity_id <> p.entity_id
       AND ((u.is_active AND u.is_verified) OR ${activeRealmSQL("r")} OR b.is_active)
       AND ($2::text IS NULL OR EXISTS (
         SELECT 1 FROM community_member m WHERE m.realm_id = $2 AND m.entity_id = t.entity_id
       ))
       AND NOT EXISTS (
         SELECT 1 FROM entity_block blk
         WHERE (blk.blocker_id = p.entity_id AND blk.blocked_id = t.entity_id)
            OR (blk.blocked_id = p.entity_id AND blk.blocker_id = t.entity_id)
       )
       AND ${postVisibleToSQL("p", "t.entity_id")}`,
    [postID, community?.realm_id || null],
  );
  if (!recipients.length) return;

  // entityID is the ACTING entity - the realm's entity when posting as a page
  // - whereas `username` comes from req.params.username, which jwtchecker
  // fills from the USER token and so always names the human behind the page.
  // Using it directly made a page tag people under its owner's handle.
  //
  // GetSenderDetails resolves whichever the entity actually is, returning the
  // username for a user and the slug for a realm. `username` stays only as a
  // fallback for an entity that resolves to neither.
  const senderDetails = isAnonymous ? null : await GetSenderDetails(entityID);
  const handle = senderDetails?.handle || username;

  // Built once and reused for the stored notification, the SSE broadcast and
  // the push, so the three can't disagree about who did the tagging.
  const title = isScene ? "Tagged in a Scene" : "You were tagged";
  const subject = isAnonymous ? "An anonymous member" : `@${handle}`;
  const details = isScene || community
    ? `${subject} tagged you in a ${community ? "community " : ""}${isScene ? "Scene" : "post"}.`
    : `${subject} tagged you on a post.`;

  const deliveries = await Promise.allSettled(recipients.map(async ({ entityID: recipient }) => {
    const awaitNotifID = await checkNotifID(`NTF_${makeID(20)}`);
    const notifParams = {
      notificationID: awaitNotifID,
      referenceID: postID,
      // Client-facing destination. Same id as referenceID here, but stated
      // explicitly rather than left to be inferred - the two fields mean
      // different things (backend id vs where the row goes) and only coincide
      // for the post types this service writes.
      target: { type: "post", supportingID: postID, anchor: null },
      referenceStatus: false,
      toUserID: recipient,
      fromUserID: community?.entity_id || entityID,
      ...(community ? { is_anonymous: isAnonymous } : {}),
      content: {
        headline: title,
        details,
      },
      date: {
        date: dateGetter(),
        time: timeGetter(),
      },
      type: "tag_notification",
      isRead: false,
    };

    await new UserNotifications(notifParams).save();
    return recipient;
  }));
  const saved = [];
  for (const delivery of deliveries) {
    if (delivery.status === "fulfilled") saved.push(delivery.value);
    else console.error("[tag notifications] Could not save notification:", delivery.reason);
  }
  if (!saved.length) return;

  for (const recipient of saved) {
    if (community) {
      publish(`events_${recipient}`, "notifications", {
        status: true,
        auth: true,
        message: details,
        result: {
          post_id: postID,
          community_entity_id: community.entity_id,
          is_anonymous: isAnonymous,
        },
      });
    } else {
      SendTagPostNotification(details, recipient).catch((error) =>
        console.error("[tag notifications] Could not publish notification:", error),
      );
    }
  }

  // One push for the whole tagged set rather than one per person: the tagger
  // and the post are the same for everyone, so the content is identical, and
  // offlineTokensFor resolves every recipient's devices in a single query.
  //
  // Sent alongside the SSE fan-out above, not instead of it - push only
  // reaches devices with no live SSE connection, so the two never overlap.
  push.sendActivity({
    receivers: saved,
    type: "tag_notification",
    // Same headline/details the UserNotifications row carries, so the push
    // and the in-app notification list can't drift apart.
    title,
    body: details,
    // A tag is about who tagged you, so the thumbnail is their avatar. The
    // post's own image would arguably suit better, but only postID is in
    // scope here and fetching it would cost an extra query on this path.
    senderAvatarUrl: community ? "" : senderDetails?.profile || "",
    communityPostID: community ? postID : "",
    // No route: mobile has no post screen yet, so this falls back to the
    // notifications list - which is where the tag is actionable anyway.
  });
};

/**
 * The whole create-a-post pipeline, shared by /createpost, /moments/create and
 * /thoughts/create.
 *
 * One pipeline on purpose: a moment or thought IS a newsfeed_post row, and it
 * gets everything a post gets - references, tagging and tag notifications,
 * privacy, hashtags, the score row, fan-out, moderation. The kind routes only
 * validate and shape their payload into the one `decodeToken` shape this takes
 * (the same shape the signed /createpost payload has always had).
 *
 * `kind` is decided by the ROUTE, never by the client: on_feed used to be
 * copied from the payload's `onfeed`, which the mobile profile-photo upload
 * sends as boolean `true`.
 *
 * `details` is newsfeed_post.details - kind-specific settings (a thought's
 * mood, a moment's allow_replies, or a Scene's video metadata).
 *
 * Resolves { postID, expiresAt }. Throws an Error with `.status` - 400 for a
 * bad payload, 500 for a failed transaction - for the route to send.
 */
const createPostFromPayload = async ({
  params,
  decodeToken,
  kind,
  details = null,
  trustedCommunityMedia = null,
}) => {
  const userID = params.userID;
  const username = params.username;
  const id = params.id;
  let entityID = params.entity_id;
  const postID = await checkPostIDExisting(makeID(30));
  const currentTimestampInSeconds = Math.floor(Date.now() / 1000);
  // Fixed from the same clock as date_posted, so expires_at - date_posted is
  // exactly the lifetime.
  const expiresAt = isEphemeralKind(kind)
    ? new Date(currentTimestampInSeconds * 1000 + EPHEMERAL_LIFETIME_MS)
    : null;

  try {
    if (decodeToken.content?.sharedEvent != null) {
      if (![POST_KINDS.FEED, POST_KINDS.MOMENT].includes(kind)) {
        throw badRequest("Share the event to the feed or a Moment");
      }
      if (decodeToken.content.isShared || decodeToken.content.references?.length || trustedCommunityMedia) {
        throw badRequest("An event share can only contain one event");
      }
      const event = await eventForSharing(pool, entityID, decodeToken.content.sharedEvent);
      if (!event) throw badRequest("That event can't be shared");
      const moment = kind === POST_KINDS.MOMENT;
      decodeToken.content.references = [];
      decodeToken.type = { fileType: "shared_event", contentType: moment ? kind : "event" };
      details = { ...details, shared_event: sharedEventReference(event) };
    } else if (decodeToken.type?.contentType === "event" || decodeToken.type?.fileType === "shared_event") {
      throw badRequest("Choose an event to share");
    }
    const isAnonymous = parseAnonymousFlag(decodeToken.is_anonymous);
    let community = trustedCommunityMedia
      ? await loadCommunityMediaRealm(pool, trustedCommunityMedia.realmID)
      : await resolveCommunityDestination(
          pool,
          entityID,
          decodeToken,
          kind,
        );
    if (trustedCommunityMedia) {
      entityID = community.entity_id;
      details = { community_media_update: true };
    }
    decodeToken.tagging = normalizeTagging(decodeToken.tagging);

    const filereferencesraw = decodeToken.content.references;
    const content_type = decodeToken.type.contentType;
    if (
      community &&
      !trustedCommunityMedia &&
      ["profile", "cover_photo"].includes(content_type)
    ) {
      throw badRequest("Profile photos cannot be posted in a community");
    }
    const otherEntityID = decodeToken.otherEntityID;
    const filereferences = filereferencesraw.map((mp) => ({
      name: mp.name || `${postID}_${makeID(20)}`,
      caption: mp.caption,
      reference: mp.reference,
      referenceMediaType: mp.referenceMediaType,
      referenceID: `${postID}_${makeID(20)}`,
    }));

    // Every file must be the author's own, finished upload (/media/uploads);
    // they are recorded as this post's once it exists. A moment's poster
    // rides in `details`. A shared post's references are post ids instead.
    const ownUploads = trustedCommunityMedia
      ? [trustedCommunityMedia.upload]
      : decodeToken.content.isShared
      ? []
      : await resolveAttachable({
        urls: [
          ...filereferences.map((mp) => mp.reference),
          details?.poster?.url,
        ],
        accountID: id,
        purposes: content_type === "scene" ? SCENE_UPLOAD_PURPOSES : POST_UPLOAD_PURPOSES,
      }).catch((err) => {
        throw Object.assign(new Error(err.message), {
          status: err.status || 400,
          publicMessage: err.message,
        });
      });

    // A share's references are the shared post's id. A deleted or archived
    // post is gone from every screen, so it is not there to pass on - the
    // same rule the share-as-moment route applies before it gets here.
    if (isAnonymous && ownUploads.length) {
      validateAnonymousUploads(ownUploads, community);
    }
    if (decodeToken.content.isShared) {
      for (const mp of filereferences) {
        const { rows } = await pool.query(
          `SELECT 1 FROM newsfeed_post
           WHERE post_id = $1 AND deleted_at IS NULL AND is_archived = FALSE`,
          [mp.reference],
        );
        if (
          rows.length === 0 ||
          !(await CanEntityViewPost(mp.reference, entityID))
        ) {
          throw badRequest("That post can't be shared");
        }
        const sourceCommunity = await loadPostCommunity(pool, mp.reference, entityID);
        validateCommunityShare(sourceCommunity, community);
      }
    }

    // Already uploaded and checked above - nothing is uploaded here.
    const finaluploadedreferences = filereferences;

    // A private profile's posts default to connections-only. Resolved here,
    // against user_account.is_private, rather than taken from the signed
    // payload as-is - see ResolvePostPrivacyStatus for why an explicit choice
    // still wins but a missing one must not default to public.
    //
    // A moment or thought takes only Public or Contacts ("Close" is designed
    // but hidden until a close-friends list exists); anything else it is sent
    // gets the same profile-derived default as a missing choice.
    const requestedPrivacy = decodeToken.privacy?.status;
    const resolvedPrivacyStatus = community
      ? "public"
      : await ResolvePostPrivacyStatus(
        entityID,
        isEphemeralKind(kind) && !EPHEMERAL_AUDIENCES.includes(requestedPrivacy)
          ? undefined
          : requestedPrivacy,
      );

    // Prepare main post insert
    const postInsertQuery = `
    INSERT INTO newsfeed_post (
      post_id, entity_id, is_sponsored, is_live, on_feed, from_system, date_posted,
      is_shared, file_type, caption, content_type, is_tagged, privacy_status, is_archived,
      expires_at, details, is_anonymous, approval
    ) VALUES (
      $1, $2, $3, $4, $5, $6, to_timestamp($7),
      $8, $9, $10, $11, $12, $13, $14,
      $15, $16, $17, $18
    );
  `;
    const postValues = [
      postID,
      entityID,
      false, // isSponsored
      false, // isLive
      kind,
      true, // fromSystem
      currentTimestampInSeconds,
      decodeToken.content.isShared,
      decodeToken.type.fileType,
      decodeToken.content.data,
      decodeToken.type.contentType,
      decodeToken.tagging.isTagged || Boolean(community),
      resolvedPrivacyStatus,
      false,
      expiresAt,
      details ? JSON.stringify(details) : null,
      isAnonymous,
      1, // Derived under the transaction's destination/membership locks below.
    ];

    // A CHECKED-OUT client, not the pool. This was `await pool.getPool()`,
    // which is the Pool itself - so BEGIN, the inserts and COMMIT each ran on
    // whichever connection the pool handed out, nothing here was actually a
    // transaction, and ROLLBACK undid nothing. The one-live-thought rule below
    // depends on it being real: its advisory lock is transaction-scoped.
    const client = await pool.getPool().connect();
    let committed = false;
    let released = false;
    let submissionDecisionID = null;

    try {
      await client.query("BEGIN");
      // The existing destination query below already locks the community.
      // Only acting-as-page posts need the additional source scope lock.
      if (!trustedCommunityMedia && entityID !== params.personal_entity_id) {
        await lockActiveRealmScopes(client, [entityID, community?.realm_id]);
      }
      community = trustedCommunityMedia
        ? await loadCommunityMediaRealm(client, trustedCommunityMedia.realmID, true)
        : await resolveCommunityDestination(client, entityID, decodeToken, kind);
      const approval = trustedCommunityMedia ? 1 : await resolveCommunityPostApproval(client, entityID, community);
      postValues[17] = approval;

      if (trustedCommunityMedia) {
        // The realm lock serializes retries for the same upload. A completed
        // request must not publish a second post or rewind a newer photo.
        // Its delivery can be incomplete, so replay the idempotent fanout and
        // stable notification IDs rather than treating persistence as delivery.
        const { rows: existing } = await client.query(
          `SELECT p.post_id FROM newsfeed_post p
           JOIN newsfeed_postreference ref ON ref.post_id = p.post_id
           JOIN newsfeed_posttag t ON t.post_id = p.post_id AND t.entity_id = $1
           WHERE p.entity_id = $1 AND p.content_type = $2 AND ref.reference = $3
             AND p.on_feed = 'feed' AND p.from_system = TRUE
             AND p.details->>'community_media_update' = 'true'
           LIMIT 1`,
          [entityID, content_type, trustedCommunityMedia.upload.fileDetails.data],
        );
        if (existing.length) {
          await client.query("COMMIT");
          committed = true;
          pool.releaseClient(client);
          released = true;
          await deliverCommunityMediaPost({
            community, postID: existing[0].post_id, mediaType: content_type,
          });
          return { postID: existing[0].post_id, expiresAt: null };
        }
      }

      const { rows: invalidTags } = await client.query(
        `SELECT 1 FROM community_realm
         WHERE (entity_id = ANY($1::text[]) OR entity_id = $2) AND type = 'community'
         LIMIT 1`,
        [decodeToken.tagging.users, trustedCommunityMedia ? null : entityID],
      );
      if (invalidTags.length) {
        throw badRequest("Select a community using the post destination");
      }

      // One live thought per entity: posting a new one ends the current one
      // (expires_at = now, row kept - it is history, not garbage).
      //
      // The advisory lock serialises two thoughts posted at once by the same
      // entity. Without it both transactions expire "the others" before
      // either has inserted, and both new thoughts end up live. Transaction-
      // scoped, so COMMIT/ROLLBACK releases it.
      if (kind === POST_KINDS.THOUGHT) {
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext('thought:' || $1));`,
          [entityID],
        );
        await client.query(
          `
          UPDATE newsfeed_post
          SET expires_at = now()
          WHERE entity_id = $1
            AND on_feed = 'thought'
            AND deleted_at IS NULL
            AND expires_at > now();
          `,
          [entityID],
        );
      }

      // Insert Post
      if (filereferences.length !== finaluploadedreferences.length) {
        throw new Error("Failed to create post!");
      }

      await client.query(postInsertQuery, postValues);
      if (approval === 0) {
        submissionDecisionID = generateUUID();
        await client.query(`INSERT INTO community_approvals
          (id, realm_id, actor_id, target_kind, target_id, action, previous_state, new_state,
           reason, content_version, created_at, delivery_state)
          VALUES ($1, $2, $3, 'post', $4, 'submit', '{}', '{"approval":0,"published":false}',
                  '', to_timestamp($5), now(), '{"pending_notice":"pending","status":"pending"}')`,
          [submissionDecisionID, community.realm_id, entityID, postID, currentTimestampInSeconds]);
      }
      if (community) {
        await client.query(
          `INSERT INTO newsfeed_posttag (post_tag_id, post_id, entity_id)
           VALUES ($1, $2, $3)`,
          [generateUUID(), postID, community.entity_id],
        );
      }

      // Batch insert post references
      if (finaluploadedreferences.length > 0) {
        if (content_type === "profile") {
          await client.query(
            `WITH target_record AS (
              SELECT type FROM entity_entity WHERE id = $1
            )
            , run_realm_update AS (
              UPDATE community_realm
              SET profile = $2
              WHERE entity_id = $1 AND (SELECT type FROM target_record) = 'realm'
            )
            UPDATE user_account
            SET profile = $2
            WHERE entity_id = $1 AND (SELECT type FROM target_record) = 'user'
            RETURNING id;
          `,
            [entityID, finaluploadedreferences[0].reference],
          );
        }

        if (content_type === "cover_photo") {
          await client.query(
            `WITH target_record AS (
              SELECT type FROM entity_entity WHERE id = $1
            )
            , run_realm_update AS (
              UPDATE community_realm
              SET cover_photo = $2
              WHERE entity_id = $1 AND (SELECT type FROM target_record) = 'realm'
            )
            UPDATE user_account
            SET coverphoto = $2
            WHERE entity_id = $1 AND (SELECT type FROM target_record) = 'user'
            RETURNING id;
          `,
            [entityID, finaluploadedreferences[0].reference],
          );
        }

        const refValues = [];
        const refRowsSql = finaluploadedreferences
          .map((ref, i) => {
            refValues.push(
              ref.referenceID,
              postID,
              ref.reference,
              ref.caption || null,
              ref.referenceMediaType,
              ref.name || null,
            );
            const baseIndex = i * 6;

            return `($${baseIndex + 1}, $${baseIndex + 2}, $${
              baseIndex + 3
            }, $${baseIndex + 4}, $${baseIndex + 5}, $${baseIndex + 6})`;
          })
          .join(", ");

        const refInsertQuery = `
        INSERT INTO newsfeed_postreference (reference_id, post_id, reference, caption, reference_media_type, reference_name)
        VALUES ${refRowsSql};
      `;

        await client.query(refInsertQuery, refValues);
      }

      if (
        decodeToken.tagging.isTagged &&
        decodeToken.tagging.users.length > 0
      ) {
        // tagging.users holds entity ids - a user OR a realm/page (newsfeed_
        // posttag.entity_id FKs the generic entity table, so both are valid).
        // Validate against entity_entity so a stale/bogus id can't FK-violate
        // and roll the whole post back, and so we insert each tag exactly once.
        const taggedEntityIds = decodeToken.tagging.users;

        const { rows: entityRows } = await client.query(
          `SELECT id FROM entity_entity WHERE id = ANY($1)`,
          [taggedEntityIds],
        );

        if (entityRows.length > 0) {
          const tagValues = [];
          const tagRowsSQL = entityRows
            .map((entity, i) => {
              const postTagId = generateUUID();
              tagValues.push(postTagId, postID, entity.id);
              const baseIndex = i * 3;
              return `($${baseIndex + 1}, $${baseIndex + 2}, $${baseIndex + 3})`;
            })
            .join(", ");

          const insertTagQuery = `
          INSERT INTO newsfeed_posttag (post_tag_id, post_id, entity_id)
          VALUES ${tagRowsSQL};
        `;

          await client.query(insertTagQuery, tagValues);
        }
      }

      // newsfeed_previewcount rows are NOT seeded here any more. This used to
      // write one count=0 row per emoji for every new post, which made that
      // table posts x emojis - almost entirely zeros - and grew the cost of
      // creating a post with every emoji ever added.
      //
      // A missing row and a count=0 row are the same thing to every reader:
      // the clients render preview.filter(count > 0), the totals sum
      // identically, and the emoji picker reads newsfeed_emoji rather than
      // this table. The Django reaction endpoints (user_service
      // newsfeed/views.py PostReactionsView) create the row on first reaction
      // via get_or_create, guarded by a unique constraint on
      // (post_id, emoji_id) so two simultaneous first-reactions can't split
      // the count. Nothing else in this service touches newsfeed_previewcount.
      //
      // newsfeed_postscore below is deliberately NOT lazy: an absent score row
      // means ranking_score 0.0, which would bury a brand-new post at the
      // bottom of every ranked feed with no way to recover - nobody sees it,
      // so nobody interacts, so nothing ever creates the row.

      // Hashtags in the caption become interests, linked to this post.
      //
      // Inside the transaction, unlike the moderation publish below: these
      // are rows about the post, so they belong to the same commit and must
      // vanish with it if it rolls back. Cheap enough to sit here - a regex
      // and one upsert per distinct tag, no network call and no model.
      //
      // Links only. All SCORING (affinity, trending) stays with the
      // moderation service's interest sink, which is its single writer and
      // reaches this post either by the queue publish below or by its own
      // scour - exactly once either way.
      await savePostHashtags(client, postID, decodeToken.content.data);

      // POST SCORE TABLE SAVE
      //
      // Published AFTER the commit below rather than inserted here: the
      // handler reads newsfeed_postreference to weight the post by its media,
      // and those rows are written in this same transaction - publishing
      // before the commit scores the post as if it had no attachments.
      //
      // Note the scoring constants are now the worker's, which are the Django
      // signal's (+1.2 image / +1.5 video, decay ^1.2, no base engagement) and
      // NOT the ones this block used. Post scores will differ from before.

      // END: POST SCORE TABLE SAVE

      await client.query("COMMIT");
      committed = true;
      pool.releaseClient(client);
      released = true;

      if (approval === 0) {
        attachRecords(ownUploads, { type: "post", id: postID });
        queueContentTagging({
          postID,
          entityID,
          caption: decodeToken.content.data,
          references: finaluploadedreferences,
          sceneMediaBytes: content_type === "scene" ? details?.media_size_bytes : undefined,
        });
        if (await notifyCommunityPostCreated({ postID, pendingDecisionID: submissionDecisionID })) {
          try {
            await pool.query(`UPDATE community_approvals SET delivery_state =
              '{"notices":"sent","status":"complete"}'::jsonb WHERE id = $1`, [submissionDecisionID]);
          } catch (error) {
            console.error("[community submission] Delivery bookkeeping remains pending:", error.message);
          }
        }
        return { postID, expiresAt, approval, submissionURL: `/api/newsfeed/submissions/${postID}` };
      }

      if (community && !trustedCommunityMedia) {
        await notifyCommunityPostCreated({ postID });
      }

      if (decodeToken.content.isShared) {
        Promise.all(finaluploadedreferences.map(async (mp) => {
          // The worker increments shares_count while recalculating the score.
          // Count every committed share, including page and community sources.
          updateRankingScore(mp.reference, "share", false);

          // Community shares must not reveal the actor through notifications
          // or social affinity updates.
          if (
            community ||
            await loadPostCommunity(pool, mp.reference, entityID)
          ) {
            return;
          }
          const { rows: query_post_user } = await pool.query(
            `SELECT np.entity_id AS "entityID", np.content_type
             FROM newsfeed_post np
             LEFT JOIN user_account ua ON np.entity_id = ua.entity_id
             WHERE np.post_id = $1 AND (ua.entity_id IS NOT NULL OR np.content_type = 'scene')`,
            [mp.reference],
          );

          if (query_post_user.length > 0) {
            const { entityID: post_user, content_type: sourceType } = query_post_user[0];

            if (post_user !== entityID) {
              interactionScoreBump(entityID, post_user, "SHARE", false);
              followerInteractionScoreBump(
                entityID,
                otherEntityID,
                "SHARE",
                false,
              );

              const isScene = sourceType === "scene";
              if (isScene && !(await CanEntityViewPost(postID, post_user))) return;
              const noun = isScene ? "Scene" : "post";
              const awaitNotifID = await checkNotifID(`NTF_${makeID(20)}`);
              // entityID is the ACTING entity; `username` is always the human
              // behind it (jwtchecker sets it from the user row), so sharing as
              // a page credited the owner instead of the page.
              const sharerDetails = await GetSenderDetails(entityID);
              // A moment can be a share too ("Share a post" in Create Moment).
              const shareDetails =
              kind === POST_KINDS.MOMENT
                ? `@${sharerDetails?.handle || username} shared your ${noun} to their Moment.`
                : `@${sharerDetails?.handle || username} shared your ${noun}.`;

              const notifParams = {
                notificationID: awaitNotifID,
                referenceID: postID,
                // See the tag notification above - stated rather than inferred.
                target: { type: "post", supportingID: postID, anchor: null },
                referenceStatus: false,
                toUserID: post_user,
                fromUserID: entityID,
                content: {
                  headline: `Shared ${noun}`,
                  details: shareDetails,
                },
                date: {
                  date: dateGetter(),
                  time: timeGetter(),
                },
                type: "shared_post_notification",
                isRead: false,
              };

              const newNotif = new UserNotifications(notifParams);
              newNotif
                .save()
                .then(() => {
                  publish(`events_${post_user}`, `notifications`, {
                    status: true,
                    auth: true,
                    message: shareDetails,
                    result: "", //encodedResult
                  });
                })
                .catch((err) => {
                  console.log(err);
                });
            }
          }
        })).catch((error) =>
          console.error("[share notifications] Delivery failed:", error),
        );
      }


      attachRecords(ownUploads, { type: "post", id: postID });
      if (trustedCommunityMedia) {
        const target = { type: "realm_media", id: String(community.realm_id) };
        attachRecords(ownUploads, target);
        const previous = community[content_type];
        if (previous && previous !== finaluploadedreferences[0].reference) {
          publishRelease([{ target, urls: [previous] }]);
        }
      }

      createPostScore(postID, new Date(currentTimestampInSeconds * 1000));

      // Fan out to the author's FOLLOWERS, not their connections. The feed is
      // keyed on the follow graph now; connecting auto-follows both ways, so
      // connections still receive this via the follow it created. Also fixes
      // pages: the connection-based query JOINed user_account on both sides,
      // so a page's post previously fanned out to nobody.
      // The follower query moved into the worker, which resolves it from
      // current_entity_id - same filter, same ORDER BY, same 500 cap - so
      // GetFollowerIDs is no longer called on this path.
      if (trustedCommunityMedia) {
        await deliverCommunityMediaPost({ community, postID, mediaType: content_type });
      } else {
        bulkFanoutToCache(
          entityID,
          { id: postID, author_id: entityID },
          "fanout",
        );
      }

      // Moderation and interest tagging. Skips silently when the moderation
      // service is offline - its scour picks the post up later - so a post
      // never waits on it and never fails because of it. Not awaited: the
      // response should not carry the latency of a queue publish.
      queueContentTagging({
        postID,
        entityID,
        caption: decodeToken.content.data,
        references: finaluploadedreferences,
        sceneMediaBytes: content_type === "scene" ? details?.media_size_bytes : undefined,
      });

      if (decodeToken.content.isShared) {
        // The share's engagement row. "feed" as opposed to "message" (a post
        // sent into chats, /users/sendPost) - both count as shares.
        //
        // target_id stays the NEW post's id, as it always has been.
        await logPostShare(
          entityID,
          postID,
          kind === POST_KINDS.MOMENT ? "moment" : "feed",
        );
      }

      if (decodeToken.tagging.isTagged) {
        await notifyTaggedUser(entityID, username, postID, {
          community, isAnonymous, isScene: content_type === "scene",
        }).catch((error) => console.error("[tag notifications] Delivery failed:", error));
      }

      return { postID, expiresAt, approval };
    } catch (err) {
      if (!committed) await client.query("ROLLBACK");
      console.error("Transaction error:", err);
      if (!err.status) err.status = 500;
      throw err;
    } finally {
      // client.release(); // very important!
      if (!released) pool.releaseClient(client);
    }
  } catch (ex) {
    if (!ex.status) {
      console.error(ex);
      ex.status = 400;
    }
    throw ex;
  }
};

// Internal entry point: public create APIs never pass trustedCommunityMedia.
// The caller has checked realm.media.update and resolved this account's upload
// for the selected realm/purpose. Build every authorship-sensitive field here.
const createCommunityMediaPost = ({ params, realmID, mediaType, upload, caption = "" }) =>
  createPostFromPayload({
    params,
    kind: POST_KINDS.FEED,
    trustedCommunityMedia: { realmID, upload },
    decodeToken: {
      content: {
        isShared: false,
        data: typeof caption === "string" ? caption : "",
        references: [{
          reference: upload.fileDetails.data,
          referenceMediaType: "image",
          name: upload.name,
        }],
      },
      type: { fileType: "media", contentType: mediaType },
      tagging: { isTagged: false, users: [] },
      is_anonymous: false,
    },
  });

const deliverCommunityMediaPost = async ({ community, postID, mediaType }) => {
  await notifyCommunityPostCreated({ postID });
  try {
    // The worker derives the original post timestamp and current membership
    // from SQL, so replayed feed-index writes keep the same durable row keys.
    await publishRequired(QUEUES.BULK_FANOUT_TO_CACHE, {
      current_entity_id: String(community.entity_id),
      post_data: { id: String(postID), author_id: String(community.entity_id) },
      type: "fanout",
    });
    await notifyCommunityMediaUpdate({ community, postID, mediaType });
  } catch (cause) {
    throw Object.assign(new Error(
      "Photo saved, but community delivery is incomplete. Retry this upload.",
    ), { status: 503, cause });
  }
};

/**
 * Sends a createPostFromPayload failure the way /createpost always has: 500
 * with the message for a failed transaction, 400 "Error processing request"
 * for anything before it.
 */
const sendCreatePostError = (res, ex) => {
  if (ex.status === 500) {
    return res
      .status(500)
      .send({ status: false, message: ex.message || ex.toString() });
  }
  return res.status(ex.status || 400).send({
    status: false,
    message: ex.publicMessage || "Error processing request",
    details: ex.message,
  });
};

const badRequest = (message) =>
  Object.assign(new Error(message), { status: 400, publicMessage: message });

// The tagging block createPostFromPayload expects, from whatever a kind
// route's client sent: entity ids only, and isTagged true only when there is
// actually someone to tag.
const normalizeTagging = (tagging) => {
  const users = Array.isArray(tagging?.users)
    ? [...new Set(tagging.users.filter(Boolean).map(String))]
    : [];
  return { isTagged: users.length > 0, users };
};

router.post(
  "/createpost",
  jwtchecker,
  requiresPermission("posts.create"),
  async (req, res) => {
    try {
      const decodeToken = jwt.verify(req.body.token, JWT_SECRET);
      if (decodeToken.type?.contentType === "scene") {
        throw badRequest("Publish Scenes through the Scene editor");
      }
      // Always a feed post. The payload's `onfeed` is ignored: the mobile
      // profile/cover upload sends it as boolean `true`, and the kind of a
      // row is not the client's to choose - moments and thoughts have their
      // own routes below.
      const created = await createPostFromPayload({
        params: req.params,
        decodeToken,
        kind: POST_KINDS.FEED,
      });
      res.send({ status: true, result: "OK", post_id: created.postID, approval: created.approval ?? 1,
        submission_url: created.submissionURL ?? null });
    } catch (ex) {
      sendCreatePostError(res, ex);
    }
  },
);

router.post(
  "/scenes/create",
  jwtchecker,
  requiresPermission("posts.create"),
  async (req, res) => {
    try {
      const payload = jwt.verify(req.body.token, JWT_SECRET);
      const url = payload.content?.reference?.reference;
      const posterUrl = payload.poster?.url;
      const caption = payload.content?.data ?? "";
      if (typeof caption !== "string") throw badRequest("Caption must be text");
      const video = await vetSceneMedia(url, posterUrl, req.params.id, req.params.entity_id);
      const created = await createPostFromPayload({
        params: req.params,
        kind: POST_KINDS.FEED,
        details: {
          duration_ms: video.durationMs,
          has_audio: video.hasAudioTrack,
          media_size_bytes: video.sizeBytes,
          poster: { url: posterUrl, w: video.width, h: video.height },
        },
        decodeToken: {
          content: {
            references: [{ reference: url, referenceMediaType: "video/mp4", name: "scene.mp4", caption: "" }],
            data: caption.trim(),
            isShared: false,
          },
          type: { fileType: "media", contentType: "scene" },
          tagging: payload.tagging,
          community_entity_id: payload.community_entity_id,
          is_anonymous: payload.is_anonymous,
          privacy: payload.privacy,
          otherEntityID: null,
        },
      });
      res.send({ status: true, result: {
        post_id: created.postID,
        approval: created.approval ?? 1,
        submission_url: created.submissionURL ?? null,
      } });
    } catch (error) {
      sendCreatePostError(res, error);
    }
  },
);

/**
 * A moment: ONE photo or video, or ONE shared post, with an optional caption,
 * tags and audience, live for 24h. An entity can post as many as it likes -
 * each is its own row.
 *
 * Media is uploaded first through POST /posts/upload, exactly like a post's,
 * and arrives here as a URL reference. "Share a post" instead names a post
 * the author can see; it goes through the same share path as a repost (the
 * original's author is credited and notified, the share is counted), just as
 * a moment.
 *
 * Signed payload:
 *   { content: { reference?: {reference, referenceMediaType, name?, caption?},
 *                sharedPostID?: <post id>,         // exactly one of the two
 *                data?: caption },                 // <= 120 characters
 *     tagging?: { isTagged, users: [entity_id] },
 *     privacy?: { status },                         // public | connections
 *     allowReplies?: bool,                          // default true
 *     // Encoded on the device (the app's editor) - see momentMedia.js:
 *     poster?: { url, w, h },                       // our upload, JPEG/PNG
 *     source?: "photo" | "video",                   // what it was made from
 *     hasAudio?: bool }                             // a photo with sound added
 *
 * The media URL must be one of the creator's own uploads. With a poster the
 * video must also be a streamable H.264/AAC MP4 of at most 2 minutes, and
 * `details` records { source, has_audio, poster, duration_ms } - the
 * duration read from the file itself.
 */
router.post(
  "/moments/create",
  jwtchecker,
  requiresPermission("posts.create"),
  async (req, res) => {
    try {
      const payload = jwt.verify(req.body.token, JWT_SECRET);
      const content = payload?.content || {};
      const reference = content.reference;
      const sharedEvent = content.sharedEvent ?? null;
      const sharedPostID = content.sharedPostID
        ? String(content.sharedPostID)
        : null;
      const caption = String(content.data || "").trim();

      if ([reference, sharedPostID, sharedEvent].filter(Boolean).length !== 1) {
        throw badRequest("A moment needs one photo, video, post, or event");
      }
      if ([...caption].length > MOMENT_CAPTION_MAX_LENGTH) {
        throw badRequest(
          `A moment's caption can be at most ${MOMENT_CAPTION_MAX_LENGTH} characters`,
        );
      }

      let references;
      // Set only for a moment encoded on the device - see below.
      let encoded = {};
      if (sharedEvent) {
        references = [];
      } else if (sharedPostID) {
        // Only a live feed post the author can see - a moment of a moment
        // would expire under whoever shared it, and a post you cannot see is
        // not yours to pass on.
        const { rows } = await pool.query(
          `SELECT 1 FROM newsfeed_post
           WHERE post_id = $1 AND on_feed = 'feed' AND deleted_at IS NULL
             AND is_archived = FALSE`,
          [sharedPostID],
        );
        if (
          rows.length === 0 ||
          !(await CanEntityViewPost(sharedPostID, req.params.entity_id))
        ) {
          throw badRequest("That post can't be shared");
        }
        references = [
          {
            reference: sharedPostID,
            referenceMediaType: "shared_post",
            name: null,
            caption: "",
          },
        ];
      } else {
        if (typeof reference.reference !== "string") {
          throw badRequest("A moment needs exactly one media item");
        }
        const topType = String(reference.referenceMediaType || "").split(
          "/",
        )[0];
        if (!["image", "video"].includes(topType)) {
          throw badRequest("A moment must be an image or a video");
        }
        // Every moment's media is one of the creator's own uploads - not an
        // arbitrary URL. Web and app already upload this way.
        await assertOwnUpload(reference.reference, req.params.id);

        // Encoded on the device (the app's editor): it comes with a poster,
        // and must be a streamable H.264/AAC MP4 within the limits. What is
        // stored about it (duration, size) is read from the FILE.
        if (payload.poster) {
          if (topType !== "video") {
            throw badRequest("An encoded moment must be a video");
          }
          const video = await vetEncodedVideo(reference.reference, req.params.id);
          await vetPoster(payload.poster.url, req.params.id);
          const source = payload.source === "photo" ? "photo" : "video";
          const edge = (value, fallback) => {
            const n = Math.round(Number(value));
            return Number.isFinite(n) && n > 0 && n <= 4096 ? n : fallback;
          };
          encoded = {
            source,
            // A photo always carries an audio TRACK (silent when none was
            // added), so only the creator knows whether it has sound; a
            // video has sound when it has a track.
            has_audio:
              source === "photo" ? payload.hasAudio === true : video.hasAudioTrack,
            poster: {
              url: String(payload.poster.url),
              w: edge(payload.poster.w, video.width),
              h: edge(payload.poster.h, video.height),
            },
            duration_ms: video.durationMs,
          };
        }
        references = [reference];
      }

      const { postID, expiresAt } = await createPostFromPayload({
        params: req.params,
        kind: POST_KINDS.MOMENT,
        details: { allow_replies: payload.allowReplies !== false, ...encoded },
        decodeToken: {
          content: {
            references,
            data: caption,
            isShared: !!sharedPostID,
            sharedEvent,
          },
          // content_type is also what createPostFromPayload keys the
          // profile/cover-photo side effects on, so it must never be
          // "profile" or "cover_photo" here.
          type: {
            fileType: sharedPostID ? "shared_post" : "media",
            contentType: POST_KINDS.MOMENT,
          },
          tagging: normalizeTagging(payload.tagging),
          community_entity_id: payload.community_entity_id,
          is_anonymous: payload.is_anonymous,
          privacy: payload.privacy,
          otherEntityID: null,
        },
      });

      res.send({
        status: true,
        result: { post_id: postID, expires_at: expiresAt.toISOString() },
      });
    } catch (ex) {
      sendCreatePostError(res, ex);
    }
  },
);

/**
 * A thought: a short text note with an optional mood, live for 24h, ONE live
 * per entity - posting a new one ends the current one (see
 * createPostFromPayload). Editing one in place is Django's PUT
 * /api/newsfeed/thoughts/<post_id>/, which keeps its timer.
 *
 * Signed payload:
 *   { content: { text, mood? },    // text <= 60 characters; mood: THOUGHT_MOODS
 *     privacy?: { status } }       // public | connections
 */
router.post(
  "/thoughts/create",
  jwtchecker,
  requiresPermission("posts.create"),
  async (req, res) => {
    try {
      const payload = jwt.verify(req.body.token, JWT_SECRET);
      const text = String(payload?.content?.text ?? "").trim();
      const mood = payload?.content?.mood ?? null;

      // Counted in code points, not UTF-16 units, so an emoji is one
      // character - the same count the composer's counter shows.
      const length = [...text].length;
      if (length === 0) {
        throw badRequest("A thought cannot be empty");
      }
      if (length > THOUGHT_MAX_LENGTH) {
        throw badRequest(
          `A thought can be at most ${THOUGHT_MAX_LENGTH} characters`,
        );
      }
      if (mood !== null && !THOUGHT_MOODS.includes(mood)) {
        throw badRequest("Unknown mood");
      }

      const { postID, expiresAt } = await createPostFromPayload({
        params: req.params,
        kind: POST_KINDS.THOUGHT,
        details: mood ? { mood } : {},
        decodeToken: {
          content: { references: [], data: text, isShared: false },
          type: { fileType: "text", contentType: POST_KINDS.THOUGHT },
          tagging: { isTagged: false, users: [] },
          community_entity_id: payload.community_entity_id,
          is_anonymous: payload.is_anonymous,
          privacy: payload.privacy,
        },
      });

      res.send({
        status: true,
        result: { post_id: postID, expires_at: expiresAt.toISOString() },
      });
    } catch (ex) {
      sendCreatePostError(res, ex);
    }
  },
);

router.get("/feed", jwtchecker, async (req, res) => {
  const userID = req.params.userID;
  const profileUserID = req.params.profileUserID;
  const page = req.headers["page"];
  const range = req.headers["range"];
  const totalposts = await GetAllPostsCountInProfile(profileUserID);
  const contactslist = await GetListOfContacts(userID);

  // console.log(contactslist);

  await Posts.aggregate([
    //find({ userID: profileUserID }).sort({ _id: -1 }).limit(range)
    {
      $match: {
        $and: [
          {
            $or: [
              { userID: { $in: contactslist } },
              { "tagging.users": { $in: contactslist } },
              { "privacy.status": "public" },
            ],
          },
          {
            userID: { $ne: userID },
          },
        ],
      },
    },
    {
      $lookup: {
        from: "useraccount",
        localField: "tagging.users",
        foreignField: "userID",
        as: "tagged_users",
      },
    },
    {
      $lookup: {
        from: "useraccount",
        let: { userIDPass: "$userID" },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ["$userID", "$$userIDPass"] },
            },
          },
        ],
        as: "post_owner",
      },
    },
    {
      $unwind: "$post_owner",
    },
    {
      $sort: {
        _id: -1,
      },
    },
    {
      $skip: (parseInt(page) - 1) * parseInt(range),
    },
    {
      $limit: parseInt(range),
    },
    {
      $project: {
        "tagged_users.dateCreated": 0,
        "tagged_users.email": 0,
        "tagged_users.password": 0,
        "post_owner.dateCreated": 0,
        "post_owner.email": 0,
        "post_owner.password": 0,
      },
    },
  ])
    .then((result) => {
      var posts = result;
      // console.log(result)
      // const encodedResult = createJWT({
      //   posts: posts,
      //   total: totalposts,
      // });

      res.send({
        status: true,
        result: {
          posts: posts,
          total: totalposts,
        },
      });
    })
    .catch((err) => {
      res.send({ status: false, message: err.message });
      console.log(err);
    });
});

// --- Post activity stream --------------------------------------------------

/**
 * Live activity on ONE post: comments as they are written, and who is typing.
 *
 * Built exactly like /u/sseNotifications - sse-express + jwtssechecker, a
 * Redis channel bridged to the response by listen()/stop_listen() - and
 * differs in the one thing that matters: it is scoped to a POST rather than to
 * the viewer's entity. The token is the same envelope with a `post_id` signed
 * into it (jwthelper.js reads it back out).
 *
 * WHY A SECOND STREAM AND NOT ANOTHER EVENT ON THE FIRST. The notification
 * stream fans out per recipient, so a comment would have to be published once
 * per person reading the post - and nothing knows who those people are. A post
 * channel has exactly one publish and however many readers happen to be there.
 *
 * WHO OPENS IT. Only the surfaces that show a post in full - the post modal
 * and /post/:id. A feed renders many post cards at once and opening one of
 * these per card would mean dozens of live connections for a single scroll,
 * which is the reason this is not simply always-on inside the comment section.
 *
 * Carries NO session side effects, unlike the notification stream: that one
 * flips the user's online status and tells their contacts, and doing that here
 * would make opening a post look like signing in - and closing one, like
 * signing out, while the notification stream is still open.
 */
router.get(
  "/ssePostActivity/:token",
  [sse, jwtssechecker],
  async (req, res) => {
    const entity_id = req.params.entity_id;
    const postID = req.params.post_id;

    if (!postID) {
      res.sse("post_activity", {
        status: false,
        auth: true,
        message: "No post to watch",
      });
      return;
    }

    // Subscribing is scoped by post id, so this is the only thing standing
    // between a known id and a restricted post's comment traffic.
    const allowed = await CanEntityViewPost(postID, entity_id);

    if (!allowed) {
      res.sse("post_activity", {
        status: false,
        auth: true,
        message: "Post not available",
      });
      return;
    }

    const redis_event = postActivityChannel(postID);

    const stream = authorizedPostStream(
      res,
      () => CanEntityViewPost(postID, entity_id),
      async () => {
        await stop_listen(redis_event, stream);
        res.end();
      },
      entity_id,
    );
    listen(redis_event, stream);

    req.on("close", () => {
      stream.close();
    });
  },
);

/**
 * "I am typing a comment on this post."
 *
 * The comment-section twin of /m/istypingbroadcast, and the same shape of
 * thing: a POST that publishes and stores nothing. It differs in who it
 * reaches - the messenger names its recipients from the conversation's member
 * list and publishes to each of them, whereas here the audience is whoever
 * happens to have the post open, which only the post's own channel can
 * address.
 *
 * Gated on being able to SEE the post, so this cannot be used to announce
 * yourself into a discussion you have no access to.
 *
 * `parent_id` is optional and says which box is being typed in - absent for
 * the post's main comment box, a top-level comment's id for that comment's
 * reply box - so the indicator can appear where the reply will actually land.
 *
 * The client throttles re-broadcasts (one every 5s while typing) and receivers
 * expire the indicator on their own after a few seconds - there is deliberately
 * no "stopped typing" event to miss.
 */
router.post("/commenttypingbroadcast", jwtchecker, async (req, res) => {
  const entity_id = req.params.entity_id;
  const postID = req.body.post_id;
  const parentID = req.body.parent_id;

  try {
    if (!postID) {
      throw new Error("No post to broadcast to");
    }

    const allowed = await CanEntityViewPost(postID, entity_id);

    if (!allowed) {
      return res
        .status(404)
        .send({ status: false, message: "Post not available" });
    }

    // Names the typer rather than saying "someone" - the indicator shows a
    // handle, and a page typing as itself should read as the page.
    const community = await loadPostCommunity(pool, postID, entity_id);
    const isAnonymous = validateCommunityInteraction(community, req.body.is_anonymous);
    const typer = isAnonymous ? null : await GetSenderDetails(entity_id);

    BroadcastCommentTyping(postID, entity_id, typer, parentID, isAnonymous);

    res.send({ status: true, message: "OK" });
  } catch (ex) {
    console.log(ex);
    res
      .status(ex.status || 400)
      .send({ status: false, message: ex.message || ex.toString() });
  }
});

module.exports = router;
module.exports.createCommunityMediaPost = createCommunityMediaPost;
