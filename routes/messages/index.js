require("dotenv").config();
const express = require("express");
const router = express.Router();
const { roleTierSQL } = require("../../reusables/models/roles");
const { configurationCapabilities } = require('../../reusables/models/realmRolePolicy');
const {
  LEGACY_REPLYING_TO_EXPR,
} = require("../../reusables/hooks/replyTargets");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const Axios = require("axios");

const UserAccount = require("../../schema/auth/useraccount");
const UserVerification = require("../../schema/auth/userverification");
const UserContacts = require("../../schema/users/contacts");
const UserMessage = require("../../schema/messages/message");
const ChatHistory = require("../../schema/messages/chathistory");
const Conversations = require("../../schema/messages/conversation");
const { jwtchecker, createJWT } = require("../../reusables/hooks/jwthelper");
const { publishRelease, urlOf } = require("../../reusables/media/release");
const {
  requiresPermission,
} = require("../../reusables/hooks/permissionChecker");
const {
  GetMessageReceivers,
  AddNewMemberToAllMessages,
  AddNewMemberToContacts,
  NotificationMessageForConversations,
  GetAllReceivers,
  SyncConversationLastMessage,
} = require("../../reusables/models/messages");
const {
  MessagesTrigger,
  BroadcastIsTypingStatus,
} = require("../../reusables/hooks/sse");
const {
  MESSAGES_TRIGGER_LOOPER,
  BROADCAST_IS_TYPING_STATUS_LOOPER,
} = require("../../reusables/vars/rabbitmqevents");
const producer = require("../../reusables/rabbitmq/producer");
const { publish, getAllParticipants } = require("../../reusables/redis/pubsub");
const pool = require("../../reusables/database/postgres");
const { blockedConversationIDs } = require('../../reusables/models/conversationAvailability');
const {
  formatConnectionData,
  formatToDesiredStructure,
} = require("../../reusables/hooks/transformers");
const { isRealmMember } = require("../../reusables/models/realms");
const { eventConferenceContext } = require("../../reusables/models/eventConference");
const { assertMessagingTarget } = require("../../reusables/models/realmCapabilities");
const { listCommands } = require("../../reusables/hooks/commandResolver");
const {
  GetUsersWithConnectionIDs,
  GetSenderDetails,
  GetEntityHandles,
  ConnectionCheck,
} = require("../../reusables/models/users");
const conversation = require("../../schema/messages/conversation");
const {
  findOrCreateDirectConversation,
} = require("../../reusables/models/directConversation");

const MAILINGSERVICE_DOMAIN = process.env.MAILINGSERVICE;
const JWT_SECRET = process.env.JWT_SECRET;

const ssexpresssample = (req, res, next) => {
  console.log("SSE SAMPLE MIDDLEWARE");
  next();
};

router.get("/getMessages", [jwtchecker, ssexpresssample], (req, res) => {
  res.send({ status: true, message: "getMessages Testing endpoint" });
});

router.post("/deletemessage", jwtchecker, async (req, res) => {
  const token = req.body.token;
  const userID = req.params.userID;
  const id = req.params.id;
  const entity_id = req.params.entity_id;

  try {
    const decodedToken = jwt.verify(token, JWT_SECRET);

    await isRealmMember(decodedToken.conversationID, entity_id);

    const targetMessage = await UserMessage.findOne({
      conversationID: decodedToken.conversationID,
      messageID: decodedToken.messageID,
    });

    if (!targetMessage || String(targetMessage.sender) !== String(entity_id)) {
      return res
        .status(403)
        .send({ status: false, message: "You do not own this message." });
    }

    UserMessage.updateOne(
      {
        conversationID: decodedToken.conversationID,
        messageID: decodedToken.messageID,
      },
      { isDeleted: true },
    )
      .then(async (result) => {
        await SyncConversationLastMessage(decodedToken.conversationID);

        // An unsent file message takes its file with it (release.js decides;
        // a reported message keeps it). Text and system rows have no file.
        if (!/^(text|notif|post)$/.test(String(targetMessage.messageType))) {
          publishRelease([
            {
              target: { type: "message", id: String(decodedToken.messageID) },
              urls: [targetMessage.attachment?.url, urlOf(targetMessage.content)],
              context: { conversationID: String(decodedToken.conversationID) },
            },
          ]);
        }

        const messageReceivers = await GetAllReceivers(
          decodedToken.conversationID,
        );
        const parsedMessageReceivers = messageReceivers.users.map(
          (mp) => mp.entityID,
        );

        parsedMessageReceivers.map((entity) => {
          MessagesTrigger(
            entity,
            {
              conversationID: decodedToken.conversationID,
              entityID: entity_id,
              deletedMessageID: decodedToken.messageID,
            },
            false,
          );
        });

        res.send({ status: true, message: "OK" });
      })
      .catch((err) => {
        res.send({ status: false, message: err.message });
      });
  } catch (ex) {
    console.log(ex);
    res
      .status(400)
      .send({ status: false, message: ex.message || ex.toString() });
  }
});

router.post(
  "/addreaction",
  jwtchecker,
  requiresPermission("messages.react"),
  async (req, res) => {
    const token = req.body.token;
    const userID = req.params.userID;
    const id = req.params.id;
    const entity_id = req.params.entity_id;

    try {
      const decodedToken = jwt.verify(token, JWT_SECRET);

      await isRealmMember(decodedToken.conversationID, entity_id);

      UserMessage.updateOne(
        {
          conversationID: decodedToken.conversationID,
          messageID: decodedToken.messageID,
        },
        { $push: { reactions: decodedToken.newreaction } },
      )
        .then(async (result) => {
          const messageReceivers = await GetAllReceivers(
            decodedToken.conversationID,
          );

          messageReceivers.users.map((user) => {
            MessagesTrigger(
              user.entityID,
              {
                conversationID: decodedToken.conversationID,
                entityID: entity_id,
              },
              false,
            );
          });

          res.send({ status: true, message: "OK" });
        })
        .catch((err) => {
          res.send({ status: false, message: err.message });
        });
    } catch (ex) {
      console.log(ex);
      res
        .status(400)
        .send({ status: false, message: ex.message || ex.toString() });
    }
  },
);

// Set the acting entity's reaction on a message - one route covering add,
// change and remove. NEW route; /m/addreaction above is pinned by the live
// mobile app and only ever pushes, which is why changing a reaction there
// would leave two.
//
// `emoji: null` removes. Any emoji replaces whatever was there, because the
// $pull always runs first - so a caller can never end up with two reactions
// on one message, and no separate "change" round-trip is needed.
//
// The entity id comes from the JWT, never the request body, so this can only
// ever touch YOUR OWN reaction. Reacting is entity-scoped (a page reacts as
// itself), so doing this while switched changes the page's reaction, not the
// owner's.
router.post(
  "/v2/setreaction",
  jwtchecker,
  requiresPermission("messages.react"),
  async (req, res) => {
    const token = req.body.token;
    const entity_id = req.params.entity_id;

    try {
      const decodedToken = jwt.verify(token, JWT_SECRET);
      const emoji = decodedToken.emoji || null;

      await isRealmMember(decodedToken.conversationID, entity_id);

      const filter = {
        conversationID: decodedToken.conversationID,
        messageID: decodedToken.messageID,
      };

      // Always clear the existing one first: this is what makes "change"
      // a replace rather than an append.
      await UserMessage.updateOne(filter, {
        $pull: { reactions: { entityID: entity_id } },
      });

      if (emoji) {
        await UserMessage.updateOne(filter, {
          $push: {
            reactions: {
              entityID: entity_id,
              userID: decodedToken.userID,
              emoji,
            },
          },
        });
      }

      // Same fan-out as /m/addreaction, so every other participant's thread
      // redraws with the new, changed or removed reaction.
      const messageReceivers = await GetAllReceivers(
        decodedToken.conversationID,
      );
      messageReceivers.users.map((user) => {
        MessagesTrigger(
          user.entityID,
          {
            conversationID: decodedToken.conversationID,
            entityID: entity_id,
          },
          false,
        );
      });

      res.send({ status: true, message: "OK" });
    } catch (ex) {
      console.log(ex);
      res
        .status(400)
        .send({ status: false, message: ex.message || ex.toString() });
    }
  },
);

async function getRealmWithUsers(realmId, entityID) {
  const query = `
    SELECT jsonb_build_object(
      'id', cr.id,
      'realm_id', cr.realm_id,
      'name', cr.name,
      'profile', cr.profile,
      'privacy', cr.is_private,
      -- A realm's display badge. Reaches the clients as "is_verified" here
      -- too, matching the conversation-list hydration - an account's
      -- equivalent is is_badged.
      'is_verified', COALESCE(cr.is_verified, FALSE),
      'type', cr.type,
      'parent_id', cr.parent_id,
      'starts_at', cr.starts_at,
      'expires_at', cr.expires_at,
      'is_temporary', cr.is_temporary,
      'created_at', cr.created_at,
      'is_admin', (
        cr.entity_id = $2
        OR EXISTS (
          SELECT 1
          FROM community_member cm_admin
          JOIN entity_role member_role ON member_role.id = cm_admin.role_id
          WHERE cm_admin.entity_id = $2
            AND cm_admin.realm_id = cr.realm_id
            AND ${roleTierSQL("member_role")} IN ('admin', 'owner')
        )
      ),
      'is_member', (
        cr.entity_id = $2
        OR EXISTS (
          SELECT 1
          FROM community_member cm_member
          WHERE cm_member.entity_id = $2
            AND cm_member.realm_id = cr.realm_id
        )
      ),
      -- Members are ENTITIES: a page OR A BOT can be a member of a
      -- group/channel.
      --
      -- The FILTER used to be (WHERE ua.id IS NOT NULL), which dropped every
      -- realm member because the user_account join is NULL for them - so
      -- pages never showed in the conversation's member list. Now filtered on
      -- the entity row instead, with a realm's name/slug mapped onto the same
      -- user-shaped keys the clients read ('N/A' is the middle-name sentinel
      -- they skip).
      --
      -- THE BOT BRANCH IS NOT COSMETIC. Without the bot_bot join a bot member
      -- fell through to the ELSE below, where ua is NULL - so firstName,
      -- middleName and lastName all came back null. The clients render the
      -- middle name through a template literal, which stringifies null, and
      -- the member list showed a row reading literally "null". Same failure
      -- the paragraph above describes for pages, third entity kind.
      'usersWithInfo', COALESCE(jsonb_agg(
        jsonb_build_object(
          '_id', COALESCE(ua.id, mr.id, mb.id),
          'member_id', cm.member_id,
          'role_id', cm.role_id,
          'role', ${roleTierSQL("roster_role")},
          'role_name', roster_role.name,
          'role_code', roster_role.code,
          'entityID', p.id,
          'userID', COALESCE(ua.username, mr.slug, mb.handle, mr.realm_id),
          'fullname', CASE
            WHEN p.type = 'realm' THEN jsonb_build_object(
              'firstName', mr.name,
              'middleName', 'N/A',
              'lastName', ''
            )
            WHEN p.type = 'bot' THEN jsonb_build_object(
              'firstName', mb.name,
              'middleName', 'N/A',
              'lastName', ''
            )
            ELSE jsonb_build_object(
              'firstName', ua.first_name,
              'middleName', ua.middle_name,
              'lastName', ua.last_name
            )
          END,
          'profile', COALESCE(ua.profile, mr.profile, mb.profile, 'none'),
          'isActivated', COALESCE(ua.is_active, mr.is_active, mb.is_active, TRUE),
          -- An ACCOUNT's badge is is_badged; a REALM's and a BOT's are both
          -- is_verified.
          'isVerified', COALESCE(ua.is_badged, mr.is_verified, mb.is_verified, FALSE),
          -- Lets a client route a member tap correctly - a bot has its own
          -- profile screen, not the /:handle one.
          'entityType', p.type,
          'realmType', mr.type,
          '__v', 0
        )
      ) FILTER (WHERE p.id IS NOT NULL), '[]'::jsonb)
    ) AS realm_with_users
    FROM community_realm cr
    LEFT JOIN community_member cm ON cr.realm_id = cm.realm_id
    LEFT JOIN entity_role roster_role ON roster_role.id = cm.role_id
    LEFT JOIN entity_entity p ON p.id = cm.entity_id
    LEFT JOIN user_account ua ON ua.entity_id = p.id AND p.type = 'user'
    LEFT JOIN community_realm mr ON mr.entity_id = p.id AND p.type = 'realm'
    LEFT JOIN bot_bot mb ON mb.entity_id = p.id AND p.type = 'bot'
    WHERE cr.realm_id = $1
    GROUP BY cr.id;
  `;

  const { rows } = await pool.query(query, [realmId, entityID]);
  return rows.length ? rows[0].realm_with_users : null;
}

router.get(
  "/conversationinfo/:conversationID/:type",
  jwtchecker,
  async (req, res) => {
    try {
      const userID = req.params.userID;
      const entity_id = req.params.entity_id;
      const conversationID = req.params.conversationID;
      const type = req.params.type;

      if (type === "single") {
        // Was previously missing - any authenticated account could load any
        // single/DM conversation's full details just by knowing its id, not
        // just their own. isRealmMember also covers single conversations
        // (checks entity_connection and, for connection-less conversations,
        // the Mongo Conversations doc's participant_ids).
        await isRealmMember(conversationID, entity_id);

        let chatHistory = null;
        chatHistory = await ChatHistory.findOne({
          conversationID: conversationID,
          entityID: entity_id,
        });

        // Entity-generic: a connection's involved side can be a page, so this
        // can no longer JOIN user_account. It used to, which meant a
        // user<->realm or realm<->realm conversation returned ZERO rows here
        // and fell through to the participant_ids fallback below - which then
        // crashed on a null Mongo doc, since a connection-backed conversation
        // has no Conversations document until a message is sent.
        // Field shape mirrors that fallback exactly (realm name as
        // first_name, empty middle/last) so both paths hydrate identically.
        const { rows } = await pool.query(
          `SELECT uc.*,
             p.id AS "entity_id",
             p.id AS "entityID",
             COALESCE(u.id, r.id, b.id) AS id,
             COALESCE(u.username, r.slug, b.handle, r.realm_id) AS "userID",
             COALESCE(u.username, r.slug, b.handle, r.realm_id) AS "username",
             COALESCE(u.first_name, r.name, b.name) AS "first_name",
             COALESCE(u.middle_name, '') AS "middle_name",
             COALESCE(u.last_name, '') AS "last_name",
             COALESCE(u.profile, r.profile, b.profile, 'none') AS "profile",
             COALESCE(u.is_active, r.is_active, b.is_active, TRUE) AS "isActivated",
             COALESCE(u.is_verified, FALSE) AS "isVerified",
             -- NOT the same thing as "isVerified" above, which is EMAIL
             -- verification on the account. This is the display BADGE:
             -- is_badged for an account, is_verified for a realm or a bot.
             COALESCE(u.is_badged, r.is_verified, b.is_verified, FALSE) AS "is_verified",
             p.type AS "entity_type",
             r.type AS "realm_type"
           FROM entity_connection uc
           JOIN entity_entity p ON p.id = uc.involved_entity_id
           LEFT JOIN user_account u ON u.entity_id = p.id AND p.type = 'user'
           LEFT JOIN community_realm r ON r.entity_id = p.id AND p.type = 'realm'
           LEFT JOIN bot_bot b ON b.entity_id = p.id AND p.type = 'bot'
           WHERE uc.connection_id = $1;`,
          [conversationID],
        );

        const receivers = await GetAllReceivers(conversationID);

        if (!chatHistory) {
          // findOneAndUpdate+upsert instead of an unconditional .save() -
          // ChatHistory has no unique index on (conversationID, entityID),
          // so concurrent requests (e.g. two tabs opening the same
          // conversation) could each see chatHistory as null and both
          // insert, leaving a duplicate row that later fans this
          // conversation out into multiple rows in the conversations list.
          // Also fixed the missing await - .map() with an async callback
          // returns an array of promises that plain `await` doesn't wait on.
          await Promise.all(
            receivers.users.map(async (mp) => {
              const upsertedChatHistory = await ChatHistory.findOneAndUpdate(
                { conversationID: conversationID, entityID: mp.entityID },
                {
                  $setOnInsert: {
                    conversationID: conversationID,
                    entityID: mp.entityID,
                    cleared_at: null,
                    isArchived: false,
                    isRestricted: false,
                  },
                },
                { upsert: true, new: true },
              );

              if (entity_id === mp.entityID) {
                chatHistory = upsertedChatHistory;
              }
            }),
          );
        }

        let finalrows = rows;

        if (finalrows.length === 0) {
          const conversation = await Conversations.findOne({
            conversationID: conversationID,
          });

          // A connection-backed conversation has no Conversations document
          // until its first message, so this is legitimately null - it used
          // to be dereferenced unguarded ("Cannot read properties of null
          // (reading 'participant_ids')"). With no connection row AND no
          // conversation doc there is nothing to resolve, so 404 rather than
          // hydrating an empty shell the client can't render.
          const participantIds = conversation?.participant_ids ?? [];

          if (participantIds.length === 0) {
            return res.status(404).send({
              status: false,
              message: "Conversation not found",
            });
          }

          const { rows: receiversFromChatHistory } = await pool.query(
            `SELECT 
              p.id AS "entity_id",
              -- entityID maps to the entity table ID column directly
              p.id AS "entityID",
              -- userID acts as the user_account username or community_realm slug
              COALESCE(u.username, r.slug, b.handle) AS "userID",
              COALESCE(u.username, r.slug, b.handle) AS "username",
              -- first_name pulls the real first name, or falls back to the community_realm name
              COALESCE(u.first_name, r.name, b.name) AS "first_name",
              -- middle_name and last_name are empty strings for realms
              COALESCE(u.middle_name, '') AS "middle_name",
              COALESCE(u.last_name, '') AS "last_name",
              COALESCE(u.profile, r.profile, b.profile, 'none') AS "profile",
              -- Maps activation and verification states across tables
              COALESCE(u.is_active, r.is_active, b.is_active, TRUE) AS "isActivated",
              COALESCE(u.is_verified, FALSE) AS "isVerified",
              -- NOT "isVerified" above, which is EMAIL verification on the
              -- account. This is the display BADGE: is_badged for an account,
              -- is_verified for a realm or a bot.
              COALESCE(u.is_badged, r.is_verified, b.is_verified, FALSE) AS "is_verified",
              -- The kind columns the connection-backed query above already
              -- selects. This path is the one a conversation with a BOT takes
              -- - a bot can't be a contact, so there is no entity_connection
              -- row for it - and without these the counterpart arrived with no
              -- entityType at all, so nothing downstream could tell it was a
              -- bot. formatConnectionData reads both by name.
              p.type AS "entity_type",
              r.type AS "realm_type"
            FROM entity_entity p
            LEFT JOIN user_account u ON u.entity_id = p.id AND p.type = 'user'
            LEFT JOIN community_realm r ON r.entity_id = p.id AND p.type = 'realm'
            LEFT JOIN bot_bot b ON b.entity_id = p.id AND p.type = 'bot'
            WHERE p.id = ANY($1)`,
            [participantIds],
          );

          finalrows = receiversFromChatHistory.map((mp) => ({
            ...mp,
            connection_id: conversationID,
            nickname: null,
            status: false,
            action_date: Date.now(),
            type: type,
            interaction_score: 0,
            last_interaction_at: Date.now(),
            action_by_id: mp.entity_id,
            involved_entity_id: mp.entity_id,
          }));
        }

        const formattedResult = formatConnectionData(finalrows);
        formattedResult.chatHistory = chatHistory;

        // No shared files here any more - they were an unpaginated, unindexed
        // read of every upload on every conversation open. The info modal
        // pages them from /conversationfiles when it is actually opened.
        const encodedResult = createJWT({
          data: formattedResult,
        });
        res.send({ status: true, result: encodedResult });
      } else {
        const { rows: realmRows } = await pool.query(
          `
            SELECT realm_id, type, parent_id
            FROM community_realm
            WHERE realm_id = $1 OR slug = $1
            LIMIT 1
          `,
          [conversationID],
        );

        if (realmRows.length === 0) {
          return res
            .status(404)
            .send({ status: false, message: "Invalid Group/Channel" });
        }

        const resolvedConversationID = realmRows[0].realm_id;
        // realm.type is read from the DB, never trusted from the client's
        // :type route param, since that param is only used above to branch
        // single-vs-group and isn't validated against the actual realm.
        const isConferenceRealm = realmRows[0].type === "conference";
        const eventConference = await eventConferenceContext(pool, realmRows[0], entity_id);
        const withEventConference = (formatted) => {
          if (eventConference) {
            formatted.is_member = true;
            formatted.conversationInfo.event_id = eventConference.id;
            formatted.conversationInfo.event_name = eventConference.title;
            formatted.conversationInfo.event_host_name = eventConference.host_name;
            formatted.conversationInfo.starts_at = eventConference.starts_at;
            formatted.conversationInfo.expires_at = eventConference.ends_at;
            formatted.conversationInfo.event_can_join = eventConference.can_join;
          }
          return formatted;
        };

        // Was previously missing - any authenticated account could load any
        // group/channel's full member list and details just by knowing its
        // realm_id/slug, not just realms they belong to.
        let isMember = true;
        try {
          await isRealmMember(resolvedConversationID, entity_id);
        } catch (err) {
          if (!isConferenceRealm || err.code === 'REALM_UNAVAILABLE') {
            throw err;
          }
          // Conferences show a lobby before the caller has joined/accepted an
          // invite, so a non-member still needs enough info to render it -
          // just not the member roster or chat history (handled below).
          isMember = false;
        }

        if (!isMember) {
          const result = await getRealmWithUsers(
            resolvedConversationID,
            entity_id,
          );

          if (!result) {
            return res
              .status(404)
              .send({ status: false, message: "Invalid Group/Channel" });
          }

          const lobbyResult = { ...result, usersWithInfo: [] };
          const formattedResult = withEventConference(formatToDesiredStructure(lobbyResult));
          formattedResult.chatHistory = null;

          const encodedResult = createJWT({ data: formattedResult });
          return res.send({ status: true, result: encodedResult });
        }

        let chatHistory = null;

        chatHistory = await ChatHistory.findOne({
          conversationID: resolvedConversationID,
          entityID: entity_id,
        });

        const result = await getRealmWithUsers(
          resolvedConversationID,
          entity_id,
        );
        const formattedResult = withEventConference(formatToDesiredStructure(result));

        const receivers = await GetAllReceivers(resolvedConversationID);

        if (!chatHistory) {
          // Same fix as the single-conversation branch above: atomic
          // upsert instead of an unawaited, unconditional .save() - avoids
          // duplicate chat_history rows under concurrent requests, which
          // fan a conversation out into multiple rows in the list later.
          await Promise.all(
            receivers.users.map(async (mp) => {
              const upsertedChatHistory = await ChatHistory.findOneAndUpdate(
                {
                  conversationID: resolvedConversationID,
                  entityID: mp.entityID,
                },
                {
                  $setOnInsert: {
                    conversationID: resolvedConversationID,
                    entityID: mp.entityID,
                    cleared_at: null,
                    isArchived: false,
                    isRestricted: false,
                  },
                },
                { upsert: true, new: true },
              );

              if (entity_id === mp.entityID) {
                chatHistory = upsertedChatHistory;
              }
            }),
          );
        }

        formattedResult.chatHistory = chatHistory;

        formattedResult.capabilities = await configurationCapabilities(entity_id, resolvedConversationID, undefined,
          { client: pool, personalID: req.authenticatedPersonalEntityID || null })
          .catch(error => { console.error('Realm configuration hints unavailable:', error); return {}; });

        // Shared files are paged from /conversationfiles - see the single
        // branch above.
        const encodedResult = createJWT({
          data: formattedResult,
        });
        res.send({ status: true, result: encodedResult });
      }
    } catch (err) {
      console.log(err);
      res.status(err.message ? 403 : 500).send({
        status: false,
        message: err.message || "Invalid Group/Channel",
      });
    }
  },
);

/**
 * What a conversation's shared-files tabs can ask for.
 *
 * Classified from `messageType` with the SAME rules both clients' message
 * renderers use (webapp ContentHandler, app message_content_widget), so a
 * thing that renders as a video in the chat is a video here too:
 *
 *   image - messageType is exactly "image"
 *   video - contains "video"
 *   audio - contains "audio" (and not "video", which the renderers test first)
 *   file  - everything else that is not a text, post or system ("notif") row
 */
const CONVERSATION_FILE_KINDS = ["image", "video", "audio", "file"];

const conversationFileKindFilter = (kind) => {
  switch (kind) {
    case "image":
      return { messageType: "image" };
    case "video":
      return { messageType: { $regex: "video" } };
    case "audio":
      return { messageType: { $regex: "audio", $not: /video/ } };
    default:
      return {
        messageType: {
          $type: "string",
          $nin: ["text", "post", "image"],
          $not: /video|audio|notif/,
        },
      };
  }
};

const conversationFileKind = (messageType) => {
  const value = String(messageType || "");
  if (value === "image") return "image";
  if (value.includes("video")) return "video";
  if (value.includes("audio")) return "audio";
  return "file";
};

// The cursor is the last row's sort key - "<messageDate ms>_<_id>" in
// base64url. Opaque to clients; they only ever hand back what they were given.
const encodeConversationFilesCursor = (row) =>
  Buffer.from(
    `${new Date(row.messageDate).getTime()}_${String(row._id)}`,
  ).toString("base64url");

const decodeConversationFilesCursor = (cursor) => {
  const [ms, id] = Buffer.from(String(cursor), "base64url")
    .toString("utf8")
    .split("_");
  const date = new Date(Number(ms));
  if (!ms || isNaN(date.getTime()) || !mongoose.Types.ObjectId.isValid(id)) {
    return null;
  }
  return { date, id: new mongoose.Types.ObjectId(id) };
};

/**
 * One page of the files shared in a conversation - the conversation info
 * modal's Photos / Videos / Audio / Files tabs.
 *
 * Replaces the `conversationfiles` array /conversationinfo used to carry,
 * which read EVERY upload record for the conversation (unpaginated, on an
 * unindexed field) every time a conversation was opened, info modal or not.
 *
 * READ FROM THE MESSAGES, NOT THE `files` COLLECTION. A message is what was
 * actually shared, and reading it gets three things right that the upload
 * records got wrong:
 *   - an unsent message (isDeleted) takes its attachment with it - the upload
 *     record outlives it, so unsent media stayed listed;
 *   - "clear history" (chat_history.cleared_at) hides it here as it does in
 *     the chat;
 *   - a group's/channel's own profile and cover photos are not in it. Those
 *     uploads carry the realm_id in foreignID, so they showed up as group
 *     media.
 *
 * Query: ?types=image,video,audio,file (any mix; default all), ?limit (1-60,
 * default 30), ?cursor (the previous page's nextCursor). Newest first by
 * messageDate with _id as the tie-break - the same order the chat pages in -
 * and keyset-paged so a file sent while someone scrolls cannot shift rows
 * into a page they already have.
 *
 * `content` is the RAW stored string (a bare URL, or the legacy
 * "url%%%name"): both clients already have the helpers that read it.
 */
router.get(
  "/conversationfiles/:conversationID/:type",
  jwtchecker,
  async (req, res) => {
    const entity_id = req.params.entity_id;
    const type = req.params.type;
    let conversationID = req.params.conversationID;

    try {
      // Same resolution as /conversationinfo: a group/channel can be
      // addressed by slug, but its messages are keyed by realm_id.
      if (type !== "single") {
        const { rows: realmRows } = await pool.query(
          `SELECT realm_id FROM community_realm
           WHERE realm_id = $1 OR slug = $1
           LIMIT 1`,
          [conversationID],
        );

        if (realmRows.length === 0) {
          return res
            .status(404)
            .send({ status: false, message: "Invalid Group/Channel" });
        }

        conversationID = realmRows[0].realm_id;
      }

      try {
        await isRealmMember(conversationID, entity_id);
      } catch (err) {
        return res.status(403).send({
          status: false,
          message: err.message || "You do not have access to this conversation",
        });
      }

      const requestedKinds = String(req.query.types || "")
        .split(",")
        .map((kind) => kind.trim())
        .filter((kind) => CONVERSATION_FILE_KINDS.includes(kind));
      const kinds = requestedKinds.length
        ? [...new Set(requestedKinds)]
        : CONVERSATION_FILE_KINDS;

      const limit = Math.min(Math.max(parseInt(req.query.limit) || 30, 1), 60);

      const conditions = [
        { $or: kinds.map(conversationFileKindFilter) },
      ];

      if (req.query.cursor) {
        const cursor = decodeConversationFilesCursor(req.query.cursor);
        if (!cursor) {
          return res
            .status(400)
            .send({ status: false, message: "Invalid cursor" });
        }
        conditions.push({
          $or: [
            { messageDate: { $lt: cursor.date } },
            { messageDate: cursor.date, _id: { $lt: cursor.id } },
          ],
        });
      }

      // cleared_at has been stored both as a Date and as a string - the chat
      // queries handle both, and new Date() reads either.
      const history = await ChatHistory.findOne({
        conversationID: conversationID,
        entityID: entity_id,
      }).lean();
      const clearedAt = history?.cleared_at
        ? new Date(history.cleared_at)
        : null;
      if (clearedAt && !isNaN(clearedAt.getTime())) {
        conditions.push({ messageDate: { $gt: clearedAt } });
      }

      // limit + 1: the extra row only says whether there is another page.
      const rows = await UserMessage.find({
        conversationID: conversationID,
        isDeleted: { $ne: true },
        content: { $type: "string", $ne: "" },
        $and: conditions,
      })
        .sort({ messageDate: -1, _id: -1 })
        .limit(limit + 1)
        .select({
          messageID: 1,
          sender: 1,
          content: 1,
          messageType: 1,
          messageDate: 1,
          attachment: 1,
        })
        .lean();

      const page = rows.slice(0, limit);

      res.json({
        status: true,
        items: page.map((row) => ({
          messageID: row.messageID,
          sender: row.sender,
          kind: conversationFileKind(row.messageType),
          mimeType: row.messageType,
          content: row.content,
          attachment: row.attachment || null,
          sentAt: row.messageDate,
        })),
        nextCursor:
          rows.length > limit
            ? encodeConversationFilesCursor(page[page.length - 1])
            : null,
      });
    } catch (err) {
      console.log(err);
      res.status(500).send({
        status: false,
        message: "Cannot load conversation files",
      });
    }
  },
);

// Who a typing ping is from, cached briefly per entity.
//
// The clients draw the typer's avatar and name ("Maya is typing...") from the
// broadcast itself: the conversation list has no member list to look them up
// in, and a group thread's member list can lag behind. A typing ping fires
// every few seconds per person while they type, so the lookup is cached
// rather than run against Postgres on every one - a renamed account or a new
// picture shows up on its next ping after the entry expires.
const TYPING_IDENTITY_TTL_MS = 2 * 60 * 1000;
const typingIdentityCache = new Map();

const getTypingIdentity = async (entityID) => {
  const cached = typingIdentityCache.get(entityID);
  if (cached && cached.expires > Date.now()) return cached.value;

  const details = await GetSenderDetails(entityID).catch(() => null);
  const value = {
    displayName: details?.display_name || null,
    profile: details?.profile || null,
    entityType: details?.entity_type || null,
  };
  typingIdentityCache.set(entityID, {
    value,
    expires: Date.now() + TYPING_IDENTITY_TTL_MS,
  });
  // Bounded the cheap way: identities are tiny and short-lived, so sweeping
  // the expired ones when the map grows large is simpler than an LRU.
  if (typingIdentityCache.size > 5000) {
    const now = Date.now();
    for (const [key, entry] of typingIdentityCache) {
      if (entry.expires <= now) typingIdentityCache.delete(key);
    }
  }
  return value;
};

router.post("/istypingbroadcast", jwtchecker, async (req, res) => {
  const token = req.body.token;
  const userID = req.params.userID;
  const id = req.params.id;
  const entity_id = req.params.entity_id;

  try {
    const decodedToken = jwt.verify(token, JWT_SECRET);
    const [receiversfetch, identity] = await Promise.all([
      GetAllReceivers(decodedToken.conversationID),
      getTypingIdentity(entity_id),
    ]);
    const receivers = receiversfetch.users.map((mp) => mp.entityID); //Array decodedToken.receivers
    // const receivers = decodedToken.receivers;

    await isRealmMember(decodedToken.conversationID, entity_id);

    receivers.map((mp) => {
      if (mp !== entity_id) {
        BroadcastIsTypingStatus(mp, {
          // `userID` is the ACCOUNT id and stays for older clients; the rest
          // is new. `entityID` is the acting entity (a page typing as itself
          // is not its owner), which is what clients key typers and match
          // members by.
          userID: userID,
          entityID: entity_id,
          conversationID: decodedToken.conversationID,
          displayName: identity.displayName,
          profile: identity.profile,
          entityType: identity.entityType,
        });
      }
    });

    res.send({ status: true, message: "OK" });
  } catch (ex) {
    console.log(ex);
    res
      .status(400)
      .send({ status: false, message: ex.message || ex.toString() });
  }
});

router.post("/addnewmember", jwtchecker, async (req, res) => {
  const token = req.body.token;
  const userID = req.params.userID;
  const id = req.params.id;
  const entityID = req.params.entity_id;
  const username = req.params.username;

  try {
    const actorDetails = await GetSenderDetails(entityID);
    const actorHandle = actorDetails?.handle || username;
    const decodedToken = jwt.verify(token, JWT_SECRET);
    const conversationID = decodedToken.conversationID;
    const memberstoadd = decodedToken.memberstoadd;
    await assertMessagingTarget(pool, conversationID, entityID, ...memberstoadd.map((member) => member.entityID));
    const receiversfetch = await GetAllReceivers(conversationID);
    const receivers = [
      ...decodedToken.receivers,
      ...receiversfetch.users.map((mp) => mp.entityID),
    ];

    await isRealmMember(conversationID, entityID);

    // Anchored on entity_entity with ALL THREE detail tables left-joined, the same
    // pattern as /s/addnewmembertoserver and createRealmReusable.
    //
    // It used to select FROM user_account, which has no row for a page - so a
    // page picked in the member picker was silently dropped and the request
    // still reported success. Membership is entity-based
    // (community_member.entity_id FKs entity_entity), so a page can be a member
    // of a group or channel exactly as a person can - and so can a BOT, which
    // is the same omission one entity kind later: bot_bot has no row in either
    // of the other two tables, so a bot picked in the member picker was
    // dropped exactly as a page once was.
    //
    // The alreadyMember EXISTS was also comparing cm.entity_id against
    // ua.id - an ACCOUNT id against an ENTITY id, which never matches. So it
    // was false for everyone, and re-adding an existing member fired a fresh
    // "X added Y" system message every time (the insert itself was saved by ON
    // CONFLICT DO NOTHING, which is why it went unnoticed).
    const { rows } = await pool.query(
      `
        SELECT
          COALESCE(u.id, r.id, b.id) AS id,
          p.id AS "entityID",
          COALESCE(u.username, r.slug, b.handle) AS "userID",
          EXISTS (
            SELECT 1
            FROM community_member cm
            WHERE cm.entity_id = p.id
              AND cm.realm_id = $2
          ) AS "alreadyMember"
        FROM entity_entity p
        LEFT JOIN user_account u ON u.entity_id = p.id AND p.type = 'user'
        LEFT JOIN community_realm r ON r.entity_id = p.id AND p.type = 'realm'
        LEFT JOIN bot_bot b ON b.entity_id = p.id AND p.type = 'bot'
        WHERE p.id = ANY($1);
      `,
      [memberstoadd.map((mp) => mp.entityID), conversationID],
    );

    const { rows: get_group } = await pool.query(
      `SELECT parent_id, type FROM community_realm WHERE realm_id = $1`, //  AND parent_id IS NOT NULL;
      [conversationID],
    );

    const conversationType = get_group.length > 0 ? get_group[0].type : "group";
    const isPageOrVoice =
      get_group.length > 0
        ? get_group[0].type === "voice" || get_group[0].type === "page"
          ? true
          : false
        : false; // get_page_voice.length > 0

    const removeAlreadyJoined = rows.filter((flt) => !flt.alreadyMember);

    // One query for every target's handle - the alternative is interpolating
    // raw entity ids into text people read. Falls back to the id only when an
    // entity resolves to neither a user nor a realm.
    const targetHandles = await GetEntityHandles(
      removeAlreadyJoined.map((mp) => mp.entityID),
    );
    const handleFor = (id) =>
      targetHandles.get(String(id))?.handle || String(id);

    removeAlreadyJoined.map((mp) => {
      AddNewMemberToContacts(conversationID, mp.entityID, entityID)
        .then(() => {
          AddNewMemberToAllMessages(conversationID, mp.entityID)
            .then(() => {
              if (!isPageOrVoice) {
                NotificationMessageForConversations(
                  conversationID,
                  entityID,
                  receivers,
                  // actorHandle, not `username`: entityID is the ACTING
                  // entity, so adding members while switched to a page must
                  // read as the page, not its owner. handleFor resolves the
                  // target rather than printing its raw entity id.
                  `${actorHandle} added ${handleFor(mp.entityID)}`,
                  conversationType,
                );
              }
            })
            .catch((err) => console.log);
        })
        .catch((err) => console.log);
    });

    res.send({
      status: true,
      message: "OK",
      result: `Added ${removeAlreadyJoined.length} people`,
    });
  } catch (ex) {
    console.log(ex);
    res
      .status(400)
      .send({ status: false, message: ex.message || ex.toString() });
  }
});

router.post("/history", jwtchecker, async (req, res) => {
  const userID = req.params.userID;
  const entityID = req.params.entity_id;
  const id = req.params.id;
  const username = req.params.username;

  try {
    const { conversationID, action } = req.body;

    if (!conversationID || !userID || !action) {
      return res.status(400).json({
        success: false,
        message:
          "Missing parameters: conversationID, userID, and action are required.",
      });
    }

    let updatePayload = {};

    switch (action) {
      case "clear":
        updatePayload.cleared_at = new Date();
        break;
      case "archive":
        updatePayload.isArchived = true;
        break;
      case "unarchive":
        updatePayload.isArchived = false;
        break;
      case "restrict":
        updatePayload.isRestricted = true;
        break;
      case "unrestrict":
        updatePayload.isRestricted = false;
        break;
      default:
        return res.status(400).json({
          success: false,
          message: `Invalid system action: '${action}'. Valid actions are clear, archive, unarchive, restrict, unrestrict.`,
        });
    }

    const updatedState = await ChatHistory.findOneAndUpdate(
      { conversationID, entityID },
      { $set: updatePayload },
      { upsert: true, new: true },
    );

    return res.status(200).json({
      success: true,
      message: `Action '${action}' processed successfully.`,
      data: updatedState,
    });
  } catch (ex) {
    console.log(ex);
    res
      .status(400)
      .send({ status: false, message: ex.message || ex.toString() });
  }
});

function removeNullServerDetails(obj) {
  // Check if serverdetails key exists and its value is null or undefined
  if (
    Object.hasOwn(obj, "serverdetails") &&
    (obj.serverdetails === null || obj.serverdetails === undefined)
  ) {
    delete obj.serverdetails;
  }
  return obj;
}

router.get("/archives", jwtchecker, async (req, res) => {
  try {
    const id = req.params.id;
    const entityID = req.params.entity_id;
    const page = req.headers["page"];
    const range = req.headers["range"];
    const archiveIDs=await ChatHistory.distinct('conversationID',{entityID,isArchived:true});
    const archiveMetadata=await Conversations.aggregate([
      {$match:{conversationID:{$in:archiveIDs}}},{$project:{conversationID:1,conversationType:1}},
    ]);
    const metadataByID=new Map(archiveMetadata.map(row=>[String(row.conversationID),row]));
    const candidates=archiveIDs.map(id=>metadataByID.get(String(id))||{conversationID:id});
    const blocked=await blockedConversationIDs(pool,candidates);

    await UserMessage.aggregate([
      {$match:{conversationID:{$nin:blocked}}},
      {
        $lookup: {
          from: "chat_history",
          let: { msg_conv_id: "$conversationID" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$conversationID", "$$msg_conv_id"] },
                    { $eq: ["$entityID", entityID] },
                    { $eq: ["$isArchived", true] }, // Only archived for this user
                  ],
                },
              },
            },
          ],
          as: "historySetting",
        },
      },
      {
        $match: {
          "historySetting.0": { $exists: true }, // Ensures historySetting is not empty (user has archived this conversation)
        },
      },
      {
        $unwind: {
          path: "$historySetting",
          preserveNullAndEmptyArrays: false, // Changed to false since we already filtered above
        },
      },
      {
        $match: {
          $expr: {
            $gt: [
              "$messageDate",
              {
                $ifNull: [
                  {
                    $cond: {
                      if: {
                        $eq: [
                          { $type: "$historySetting.cleared_at" },
                          "string",
                        ],
                      },
                      then: {
                        $dateFromString: {
                          dateString: "$historySetting.cleared_at",
                        },
                      },
                      else: "$historySetting.cleared_at",
                    },
                  },
                  new Date(0),
                ],
              },
            ],
          },
        },
      },
      {
        $group: {
          _id: "$conversationID",
          sortID: { $last: "$_id" },
          conversationID: { $last: "$conversationID" },
          messageID: { $last: "$messageID" },
          sender: { $last: "$sender" },
          receivers: { $last: "$receivers" },
          seeners: { $last: "$seeners" },
          content: { $last: "$content" },
          messageDate: { $last: "$messageDate" },
          isReply: { $last: "$isReply" },
          // Stored as {type, id}; listed as the bare id clients have always
          // read (see LEGACY_REPLYING_TO_EXPR).
          replyingTo: { $last: LEGACY_REPLYING_TO_EXPR },
          reactions: { $last: "$reactions" },
          isDeleted: { $last: "$isDeleted" },
          messageType: { $last: "$messageType" },
          conversationType: { $last: "$conversationType" },
          unread: {
            $sum: {
              $cond: {
                if: {
                  $in: [entityID, "$seeners"],
                },
                then: 0,
                else: 1,
              },
            },
          },
        },
      },
      {
        $facet: {
          metadata: [{ $count: "total" }],
          data: [
            { $sort: { sortID: -1 } },
            { $skip: (parseInt(page) - 1) * parseInt(range) },
            { $limit: parseInt(range) },
            {
              $project: {
                "users.birthdate": 0,
                "users.dateCreated": 0,
                "users.email": 0,
                "users.gender": 0,
                "users.isActivated": 0,
                "users.isVerified": 0,
                "users.password": 0,
              },
            },
          ],
        },
      },
      {
        $project: {
          data: 1,
          total: { $ifNull: [{ $arrayElemAt: ["$metadata.total", 0] }, 0] },
        },
      },
    ])
      .then(async (result_raw) => {
        const result = result_raw[0].data;
        const total = result_raw[0].total;
        const next = total - range * page > 0;
        const resultGroups = result.map((mp) => mp.conversationID);

        const flattenedGroupsArray = resultGroups.flat();

        const directConversations = result
          .filter((flt) => flt.conversationType === "single")
          .map((mp) => mp.conversationID);

        // GetUsersWithConnectionIDs now returns fully-resolved, entity-generic
        // participant info per conversation (users AND realms/pages), so a
        // user<->realm archived thread keeps its counterpart instead of it
        // getting dropped by a user_account-only lookup.
        const usersWCns = await GetUsersWithConnectionIDs(directConversations);

        const usersByConversationID = {};

        for (const item of usersWCns) {
          usersByConversationID[item.conversationID] = item.users;
        }

        const { rows: group_rows } = await pool.query(
          `SELECT 
                json_build_object(
                  '_id', cr.id,
                  'entityID', cr.entity_id,
                  'serverID', cr.parent_id,
                  'groupID', cr.realm_id,
                  'profile', COALESCE(cr.profile, 'N/A'),
                  'dateCreated', json_build_object(
                    'date', '',
                    'time', ''
                  ),
                  'createdBy', created_by.username,
                  'type', cr.type,
                  'privacy', cr.is_private,
                  'groupName', cr.name
                ) AS groupdetails,
                
                CASE
                  WHEN cr.parent_id IS NOT NULL THEN
                    json_build_object(
                      '_id', pr.id,
                      'entityID', pr.entity_id,
                      'serverID', pr.realm_id,
                      'serverName', pr.name,
                      'profile', COALESCE(pr.profile, 'N/A'),
                      'dateCreated', json_build_object(
                        'date', '',
                        'time', ''
                      ),
                      -- Entity-generic, matching serverrts. The INNER JOIN
                      -- this replaces dropped page and bot members from a
                      -- parent server's roster without any error.
                      'members', (
                        SELECT COALESCE(json_agg(json_build_object(
                          'userID', COALESCE(a.username, amr.slug, ab.handle,
                                             amr.realm_id)
                        )), '[]'::json)
                        FROM community_member m
                        LEFT JOIN user_account a ON m.entity_id = a.entity_id
                        LEFT JOIN community_realm amr ON m.entity_id = amr.entity_id
                        LEFT JOIN bot_bot ab ON m.entity_id = ab.entity_id
                        WHERE m.realm_id = pr.realm_id
                      ),
                      'createdBy', parent_created_by.username,
                      'privacy', pr.is_private
                    )
                  ELSE NULL
                END AS serverdetails
              FROM community_realm cr
              LEFT JOIN community_realm pr ON cr.parent_id = pr.realm_id
              LEFT JOIN user_account created_by ON cr.created_by_id = created_by.entity_id
              LEFT JOIN user_account parent_created_by ON pr.created_by_id = parent_created_by.entity_id
              WHERE cr.realm_id = ANY($1);
              `,
          [flattenedGroupsArray],
        );

        const finalResult = result.map((mp) => {
          const involvedUsers = usersByConversationID[mp.conversationID] || [];

          const details = group_rows.filter(
            (flt) => flt.groupdetails.groupID === mp.conversationID,
          );
          const final_details = details.length > 0 ? details[0] : null;

          let final_mp = mp;

          if (final_details) {
            final_mp = removeNullServerDetails({
              ...final_mp,
              ...final_details,
            });
          }

          return {
            ...final_mp,
            content: final_mp.isDeleted ? "" : final_mp.content?.shared_event === true ? "Shared an event" : final_mp.content,
            users: involvedUsers,
          };
        });

        const finalResultWParticipants = await Promise.all(
          finalResult.map(async (mp) => ({
            ...mp,
            voice_participants: await getAllParticipants(mp.conversationID),
          })),
        );

        res.send({
          status: true,
          message: "OK",
          result: {
            archives: finalResultWParticipants,
            total,
            next,
          },
        });
      })
      .catch((err) => {
        console.log(err);
        res.status(400).send({
          status: false,
          message: "Error generating conversations list",
        });
      });
  } catch (ex) {
    console.log(ex);
    res
      .status(400)
      .send({ status: false, message: ex.message || ex.toString() });
  }
});

router.get("/conversations", jwtchecker, async (req, res) => {
  const userID = req.params.userID;
  const entity_id = req.params.entity_id;
  const page = parseInt(req.headers["page"] || 1);
  const range = parseInt(req.headers["range"] || 20);
  const type = req.headers["type"] || "all";

  try {
    const typeSetup = {
      common: ["group", "single"],
      servers: ["channel"],
      groups: ["group"],
      direct: ["single"],
      conference: ["conference"],
    };

    const match = {
      participant_ids: { $in: [entity_id] },
      last_message: { $ne: null, $exists: true },
    };

    if (type !== "all") {
      const typeArray = typeSetup[type];

      if (typeArray) {
        match.conversationType = { $in: typeArray };
      }
    }

    const candidates=await Conversations.aggregate([{$match:match},{$project:{conversationID:1,conversationType:1}}]);
    const blocked=await blockedConversationIDs(pool,candidates);
    match.conversationID={$nin:blocked};

    const result_raw = await Conversations.aggregate([
      {
        $match: match,
      },
      {
        $lookup: {
          from: "chat_history",
          let: { msg_conv_id: "$conversationID" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$conversationID", "$$msg_conv_id"] },
                    { $eq: ["$entityID", entity_id] },
                  ],
                },
              },
            },
            // chat_history has no unique index on (conversationID, entityID)
            // and a handful of duplicate rows already exist from a prior race
            // condition in its creation path - without this, $unwind below
            // would fan a single conversation out into one row per duplicate,
            // showing the same conversation multiple times in the list.
            { $limit: 1 },
          ],
          as: "historySetting",
        },
      },
      {
        $unwind: {
          path: "$historySetting",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $match: {
          $expr: {
            $gt: [
              "$last_message.messageDate",
              {
                $ifNull: [
                  {
                    $cond: {
                      if: {
                        $eq: [
                          { $type: "$historySetting.cleared_at" },
                          "string",
                        ],
                      },
                      then: {
                        $dateFromString: {
                          dateString: "$historySetting.cleared_at",
                        },
                      },
                      else: "$historySetting.cleared_at",
                    },
                  },
                  new Date(0),
                ],
              },
            ],
          },
        },
      },
      {
        $match: {
          $expr: {
            $ne: [{ $ifNull: ["$historySetting.isArchived", false] }, true],
          },
        },
      },
      {
        $project: {
          sortID: "$last_message.messageDate",
          conversationID: 1,
          messageID: "$last_message.messageID",
          sender: "$last_message.sender",
          receivers: "$participant_ids",
          seeners: { $ifNull: ["$last_message.seeners", []] },
          content: {
            $cond: [
              { $eq: ["$last_message.isDeleted", true] },
              "",
              "$last_message.text",
            ],
          },
          messageDate: "$last_message.messageDate",
          isReply: { $literal: false },
          replyingTo: { $literal: "" },
          reactions: { $literal: [] },
          isDeleted: "$last_message.isDeleted",
          messageType: "$last_message.messageType",
          conversationType: 1,
          senderType: 1,
          authorRealm: 1,
        },
      },
      {
        $facet: {
          metadata: [{ $count: "total" }],
          data: [
            { $sort: { sortID: -1 } },
            { $skip: (page - 1) * range },
            { $limit: range },
          ],
        },
      },
      {
        $project: {
          data: 1,
          total: { $ifNull: [{ $arrayElemAt: ["$metadata.total", 0] }, 0] },
        },
      },
    ]);

    const result = result_raw[0]?.data || [];
    const total = result_raw[0]?.total || 0;
    const next = total - range * page > 0;

    const paginatedConversationIDs = result.map((mp) => mp.conversationID);

    const unreadByConversation =
      paginatedConversationIDs.length > 0
        ? await UserMessage.aggregate([
          {
            $match: {
              conversationID: { $in: paginatedConversationIDs },
            },
          },
          {
            $lookup: {
              from: "chat_history",
              let: { msg_conv_id: "$conversationID" },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [
                        { $eq: ["$conversationID", "$$msg_conv_id"] },
                        { $eq: ["$entityID", entity_id] },
                      ],
                    },
                  },
                },
                // Same duplicate chat_history guard as /conversations above
                // - without it, a conversation with a duplicate row would
                // fan every one of its messages out into 2+ copies here,
                // doubling (or worse) its unread count.
                { $limit: 1 },
              ],
              as: "historySetting",
            },
          },
          {
            $unwind: {
              path: "$historySetting",
              preserveNullAndEmptyArrays: true,
            },
          },
          {
            $match: {
              $expr: {
                $and: [
                  {
                    $gt: [
                      "$messageDate",
                      {
                        $ifNull: [
                          {
                            $cond: {
                              if: {
                                $eq: [
                                  { $type: "$historySetting.cleared_at" },
                                  "string",
                                ],
                              },
                              then: {
                                $dateFromString: {
                                  dateString: "$historySetting.cleared_at",
                                },
                              },
                              else: "$historySetting.cleared_at",
                            },
                          },
                          new Date(0),
                        ],
                      },
                    ],
                  },
                  {
                    $ne: [
                      { $ifNull: ["$historySetting.isArchived", false] },
                      true,
                    ],
                  },
                  {
                    $not: [{ $in: [entity_id, "$seeners"] }],
                  },
                ],
              },
            },
          },
          {
            $group: {
              _id: "$conversationID",
              unread: { $sum: 1 },
            },
          },
        ])
        : [];

    const unreadMap = unreadByConversation.reduce((acc, current) => {
      acc[current._id] = current.unread || 0;
      return acc;
    }, {});

    const receiversEntity = [
      ...new Set(
        result
          .filter((flt) => flt.conversationType === "single")
          .flatMap((mp) => mp.receivers), // 1. Maps and flattens into a single array
      ), // 2. "Set" instantly enforces distinct unique entries
    ].filter((flt) => flt !== entity_id);

    const realmsEntity = [
      ...new Set(result.filter((flt) => flt.conversationType !== "single")),
    ].map((mp) => mp.conversationID);

    const { rows: realmRows } = await pool.query(
      `
      SELECT
        realm_id as id,
        entity_id,
        slug AS username,
        name AS display_name,
        COALESCE(profile, 'none') AS profile,
        -- A realm's badge lives on is_verified; an account's lives on
        -- is_badged. Both are normalised to "is_verified" on the wire so the
        -- clients read ONE field regardless of what kind of entity this row
        -- describes - same convention enrichNotificationSenders uses.
        COALESCE(is_verified, FALSE) AS is_verified,
        -- 'page' / 'server' / 'group' / ... Lets a client mark a page as a
        -- page without a second lookup.
        type AS realm_type
      FROM community_realm
      WHERE realm_id = ANY($1::TEXT[]);
    `,
      [realmsEntity],
    );

    const { rows: accountRows } = await pool.query(
      `
        SELECT
          p.id AS entity_id,
          p.type AS type,
          COALESCE(u.id, r.id, b.id) AS id,
          COALESCE(u.username, r.slug, b.handle) AS username,
          FALSE AS privacy,
          -- Fallback mapping: concatenated user names, the realm name, or the
          -- bot's. The bot arm was missing while bot_bot was already joined
          -- for id/username/profile, so a DM with a bot arrived with a null
          -- display_name - a nameless conversation header, and a crash in the
          -- avatar's initials().
          COALESCE(
            NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''),
            r.name,
            b.name,
            b.handle
          ) AS display_name,
          COALESCE(u.profile, r.profile, b.profile, 'none') AS profile,
          -- An ACCOUNT's badge is is_badged; a REALM's and a BOT's are both
          -- is_verified. Note that user_account.is_verified is EMAIL
          -- verification and a wholly different thing - reading it here would
          -- badge every confirmed address. Normalised to one wire field, as
          -- enrichNotificationSenders already does.
          COALESCE(u.is_badged, r.is_verified, b.is_verified, FALSE) AS is_verified,
          -- NULL for a user; 'page'/'server'/... when this counterpart is a
          -- realm, so a single conversation with a PAGE can be marked as one.
          r.type AS realm_type
        FROM entity_entity p
        LEFT JOIN user_account u ON u.entity_id = p.id AND p.type = 'user'
        LEFT JOIN community_realm r ON r.entity_id = p.id AND p.type = 'realm'
        LEFT JOIN bot_bot b ON b.entity_id = p.id AND p.type = 'bot'
        WHERE p.id = ANY($1::TEXT[]);
      `,
      [receiversEntity],
    );

    const resultWithUnread = result.map((mp) => ({
      ...mp,
      unread: unreadMap[mp.conversationID] || 0,
    }));

    const accountMap = new Map(
      accountRows
        .filter((flt) => flt.entity_id !== entity_id)
        .map((row) => [row.entity_id, row]),
    );

    // 2. Convert realm database rows into an O(1) lookup Map keyed by realm_id (aliased as 'id')
    const realmMap = new Map(realmRows.map((row) => [row.id, row]));

    // 3. Hydrate the list of conversations
    const hydratedConversations = resultWithUnread.map((conversation) => {
      // --- CONDITION A: SINGLE CONVERSATION ---
      if (conversation.conversationType === "single") {
        // Map over participant_ids and append full user account details
        const hydratedParticipants = (
          conversation.receivers.filter((flt) => flt !== entity_id) || []
        ).map((entityId) => {
          return (
            accountMap.get(entityId) || {
              id: null,
              entity_id: entityId,
              username: "unknown",
              display_name: "Unknown User",
              profile: "none",
            }
          );
        });

        return {
          ...conversation,
          details: { ...hydratedParticipants[0] }, // Appends user account arrays here
        };
      }

      // --- CONDITION B: NOT SINGLE (REALM / GROUP) CONVERSATION ---
      if (conversation.conversationType !== "single") {
        // Look up realm info by matching conversationID against the realm_id string
        const matchedRealm = realmMap.get(conversation.conversationID) || {
          id: conversation.conversationID,
          entity_id: conversation.entity_id,
          username: "unknown",
          display_name: "Unknown Realm/Community",
          profile: "none",
        };

        return {
          ...conversation,
          details: matchedRealm, // Appends the specific single realm details object
        };
      }

      return conversation;
    });

    const finalResultWParticipants = await Promise.all(
      hydratedConversations.map(async (mp) => ({
        ...mp,
        voice_participants: await getAllParticipants(mp.conversationID),
      })),
    );

    res.send({
      status: true,
      message: "OK",
      result: {
        items: finalResultWParticipants,
        total,
        next,
      },
    });
  } catch (err) {
    console.log(err);
    res.send({
      status: false,
      message: "Error generating conversations list",
    });
  }
});

router.post(
  "/crtc",
  jwtchecker,
  requiresPermission("conversations.create"),
  async (req, res) => {
    const userID = req.params.userID;
    const entity_id = req.params.entity_id;

    try {
      const otherEntityID = req.body.otherEntityID;

      // Safety check to ensure both keys are present before querying database collections
      if (!entity_id || !otherEntityID) {
        return res.status(400).json({
          status: false,
          message: "Missing entity identifiers for conversation creation.",
        });
      }

      // Do not let a user open a private chat room with themselves
      if (entity_id === otherEntityID) {
        return res.status(400).json({
          status: false,
          message: "Cannot initialize a direct conversation with yourself.",
        });
      }

      // Shared with /u/sendPost - see reusables/models/directConversation.js.
      const { conversationID, isNew } = await findOrCreateDirectConversation(
        entity_id,
        otherEntityID,
      );

      return res.status(isNew ? 201 : 200).json({
        status: true,
        message: isNew
          ? "Conversation successfully initialized"
          : "Conversation already initialized",
        conversationID,
        isNew,
      });
    } catch (err) {
      console.log(err);
      res.send({
        status: false,
        message: "Error initializing conversation",
      });
    }
  },
);

router.get("/conversation/:conversationID", jwtchecker, async (req, res) => {
  const userID = req.params.userID;
  const entity_id = req.params.entity_id;
  const conversationID = req.params.conversationID;

  try {
    // Was previously missing entirely - any authenticated account could
    // load full details (participants, display names, profiles) of any
    // conversationID, not just their own. isRealmMember throws if entity_id
    // isn't a participant/member, same guard already used by every other
    // route in this file that touches a conversation by id.
    await isRealmMember(conversationID, entity_id);

    const baseConversation = await Conversations.findOne({
      conversationID: conversationID,
    }).lean();

    const result = baseConversation ? [baseConversation] : [];

    const receiversEntity = await GetAllReceivers(conversationID);
    const users = receiversEntity.users;
    let recipients = receiversEntity.users
      .map((mp) => mp.entityID)
      .filter((flt) => flt !== entity_id);

    if (recipients.length === 0) {
      const conversation = await Conversations.findOne({
        conversationID: conversationID,
      });

      const { rows: receiversFromChatHistory } = await pool.query(
        'SELECT entity_id AS "entityID" FROM user_account WHERE entity_id = ANY($1)',
        [conversation.participant_ids.filter((flt) => flt !== entity_id)],
      );

      recipients = receiversFromChatHistory.map((mp) => mp.entityID);
    }

    const realmsEntity = [conversationID];

    const { rows: realmRows } = await pool.query(
      `
      SELECT 
        realm_id as id,
        entity_id,
        slug AS username,
        name AS display_name,
        is_private AS privacy,
        COALESCE(profile, 'none') AS profile,
        -- Same normalisation as the other realm hydration above: a realm's
        -- badge is is_verified, an account's is is_badged, and both reach the
        -- clients as "is_verified".
        COALESCE(is_verified, FALSE) AS is_verified,
        type AS realm_type
      FROM community_realm
      WHERE realm_id = ANY($1::TEXT[]);
    `,
      [realmsEntity],
    );

    const { rows: accountRows } = await pool.query(
      `
        SELECT
          p.id AS entity_id,
          p.type AS type,
          COALESCE(u.id, r.id, b.id) AS id,
          COALESCE(u.username, r.slug, b.handle) AS username,
          FALSE AS privacy,
          -- Fallback mapping: concatenated user names, the realm name, or the
          -- bot's. The bot arm was missing while bot_bot was already joined
          -- for id/username/profile, so a DM with a bot arrived with a null
          -- display_name - a nameless conversation header, and a crash in the
          -- avatar's initials().
          COALESCE(
            NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''),
            r.name,
            b.name,
            b.handle
          ) AS display_name,
          COALESCE(u.profile, r.profile, b.profile, 'none') AS profile,
          -- An ACCOUNT's badge is is_badged; a REALM's and a BOT's are both
          -- is_verified. Note that user_account.is_verified is EMAIL
          -- verification and a wholly different thing - reading it here would
          -- badge every confirmed address. Normalised to one wire field, as
          -- enrichNotificationSenders already does.
          COALESCE(u.is_badged, r.is_verified, b.is_verified, FALSE) AS is_verified,
          -- NULL for a user; 'page'/'server'/... when this counterpart is a
          -- realm, so a single conversation with a PAGE can be marked as one.
          r.type AS realm_type
        FROM entity_entity p
        LEFT JOIN user_account u ON u.entity_id = p.id AND p.type = 'user'
        LEFT JOIN community_realm r ON r.entity_id = p.id AND p.type = 'realm'
        LEFT JOIN bot_bot b ON b.entity_id = p.id AND p.type = 'bot'
        WHERE p.id = ANY($1::TEXT[]);
      `,
      [recipients],
    );

    const accountMap = new Map(
      accountRows
        .filter((flt) => flt.entity_id !== entity_id)
        .map((row) => [row.entity_id, row]),
    );

    // 2. Convert realm database rows into an O(1) lookup Map keyed by realm_id (aliased as 'id')
    const realmMap = new Map(realmRows.map((row) => [row.id, row]));

    // considered as single new conversation
    if (users.length > 0 && realmRows.length === 0) {
      const details = (recipients || []).map((entityId) => {
        return (
          accountMap.get(entityId) || {
            id: null,
            entity_id: entityId,
            username: "unknown",
            display_name: "Unknown User",
            profile: "none",
          }
        );
      });

      const final = {
        conversationID: conversationID,
        conversationType: "single",
        participant_ids: recipients,
        last_message: null,
        createdAt: null,
        updatedAt: null,
        details: details[0],
        voice_participants: await getAllParticipants(conversationID),
      };

      res.send({
        status: true,
        message: "OK",
        result: final,
      });

      return;
    }

    // 3. Hydrate the list of conversations
    const hydratedConversations = result.map((conversation) => {
      // --- CONDITION A: SINGLE CONVERSATION ---
      if (conversation.conversationType === "single") {
        // Map over participant_ids and append full user account details
        const hydratedParticipants = (
          conversation.participant_ids.filter((flt) => flt !== entity_id) || []
        ).map((entityId) => {
          return (
            accountMap.get(entityId) || {
              id: null,
              entity_id: entityId,
              username: "unknown",
              display_name: "Unknown User",
              profile: "none",
            }
          );
        });

        return {
          ...conversation,
          details: { ...hydratedParticipants[0] }, // Appends user account arrays here
        };
      }

      // --- CONDITION B: NOT SINGLE (REALM / GROUP) CONVERSATION ---
      if (conversation.conversationType !== "single") {
        // Look up realm info by matching conversationID against the realm_id string
        const matchedRealm = realmMap.get(conversation.conversationID) || {
          id: conversation.conversationID,
          entity_id: conversation.entity_id,
          username: "unknown",
          display_name: "Unknown Realm/Community",
          profile: "none",
        };

        return {
          ...conversation,
          details: matchedRealm, // Appends the specific single realm details object
        };
      }

      return conversation;
    });

    const finalResultWParticipants = await Promise.all(
      hydratedConversations.map(async (mp) => ({
        ...mp,
        voice_participants: await getAllParticipants(mp.conversationID),
      })),
    );

    res.send({
      status: true,
      message: "OK",
      result:
        finalResultWParticipants.length > 0
          ? finalResultWParticipants[0]
          : null,
    });
  } catch (err) {
    console.log(err);
    res.status(400).send({
      status: false,
      message: err.message || "Error generating conversations list",
    });
  }
});

// ---------------------------------------------------------------------------
// Group chat shortcuts - the redesigned Contacts page's group rail. NEW
// route; /m/conversations is pinned by the live mobile app and the Messages
// screen, so it stays exactly as-is.
//
// These are SHORTCUTS INTO CONVERSATIONS, not a realm directory: only group
// chats the acting entity actually participates in land here. Everything
// else is excluded - single (DMs), channel (which is how a server
// conversation is persisted; see normalizeConversationType in
// reusables/models/messages.js), conference, voice and page.
router.get("/v2/group-shortcuts", jwtchecker, async (req, res) => {
  const entity_id = req.params.entity_id;
  const page = parseInt(req.headers["page"] || 1);
  const range = parseInt(req.headers["range"] || 20);

  try {
    // Newest activity first. Conversations with no messages yet are skipped
    // - a shortcut into an empty thread is noise.
    const result_raw = await Conversations.aggregate([
      {
        $match: {
          participant_ids: { $in: [entity_id] },
          conversationType: "group",
          last_message: { $ne: null, $exists: true },
        },
      },
      {
        $project: {
          _id: 0,
          conversationID: 1,
          messageDate: "$last_message.messageDate",
        },
      },
      {
        $facet: {
          metadata: [{ $count: "total" }],
          data: [
            { $sort: { messageDate: -1 } },
            { $skip: (page - 1) * range },
            { $limit: range },
          ],
        },
      },
      {
        $project: {
          data: 1,
          total: { $ifNull: [{ $arrayElemAt: ["$metadata.total", 0] }, 0] },
        },
      },
    ]);

    const conversations = result_raw[0]?.data || [];
    const total = result_raw[0]?.total || 0;
    const next = total - range * page > 0;

    // A group's conversationID IS its realm_id, so one query resolves every
    // tile's identity.
    let items = [];
    if (conversations.length > 0) {
      const { rows } = await pool.query(
        `SELECT realm_id, id, name, slug, profile, is_verified
         FROM community_realm
         WHERE realm_id = ANY($1) AND is_active = TRUE;`,
        [conversations.map((mp) => mp.conversationID)],
      );

      const realmByID = new Map(rows.map((row) => [String(row.realm_id), row]));
      const cleanProfile = (profile) =>
        profile && profile !== "none" && profile !== "N/A" ? profile : null;

      items = conversations
        .map((conversation) => {
          const realm = realmByID.get(String(conversation.conversationID));
          if (!realm) return null;
          return {
            kind: "group",
            // Opens /messages/<id>.
            target_id: realm.realm_id,
            realm_id: realm.realm_id,
            id: String(realm.id),
            display_name: realm.name || realm.slug || "",
            handle: realm.slug || "",
            profile: cleanProfile(realm.profile),
            is_verified: !!realm.is_verified,
            last_activity: conversation.messageDate,
          };
        })
        .filter(Boolean);
    }

    const encodedResult = jwt.sign({ items, total, next }, JWT_SECRET, {
      expiresIn: 60 * 60 * 24 * 7,
    });

    res.send({ status: true, result: encodedResult });
  } catch (err) {
    console.log(err);
    res.status(400).send({
      status: false,
      message: err.message || "Error generating group shortcuts",
    });
  }
});

/**
 * The command menu for one conversation.
 *
 * WHY THE SERVER BUILDS IT
 * ------------------------
 * Mention autocomplete is a client-side filter over members the client
 * already has. A command menu cannot be: a command is a row the client has
 * never seen, owned by a bot, with a description and a responder. So this is
 * the one thing the client has to ask for - and asking per conversation is
 * what keeps it correct.
 *
 * DERIVED FROM MEMBERSHIP, EVERY TIME
 * -----------------------------------
 * Built from the participants at the moment of the call, so a bot removed
 * from the conversation takes its commands out of the menu and one added
 * brings its own in. Nothing is cached and nothing needs invalidating.
 *
 * GUARDED LIKE EVERY OTHER CONVERSATION ROUTE
 * -------------------------------------------
 * `isRealmMember` first. Without it this would tell any authenticated account
 * which bots are in any conversation and what they can be asked to do.
 */
router.get("/conversation/:conversationID/commands", jwtchecker, async (req, res) => {
  const entity_id = req.params.entity_id;
  const conversationID = req.params.conversationID;

  try {
    await isRealmMember(conversationID, entity_id);

    const receivers = await GetAllReceivers(conversationID);
    let participants = (receivers?.users || [])
      .map((member) => member.entityID)
      .filter(Boolean);

    // The same fallback /conversation/:conversationID uses: a conversation
    // nobody has been written into chat_history for yet still has its
    // participants on the Mongo document.
    if (!participants.length) {
      const conversation = await Conversations.findOne({
        conversationID: conversationID,
      }).lean();
      participants = (conversation?.participant_ids || []).filter(Boolean);
    }

    const commands = await listCommands(participants);

    return res.json({
      status: true,
      auth: true,
      result: "",
      commands: commands,
    });
  } catch (err) {
    return res.status(400).json({
      status: false,
      auth: true,
      result: err.message || "Error listing commands",
      commands: [],
    });
  }
});

module.exports = router;
