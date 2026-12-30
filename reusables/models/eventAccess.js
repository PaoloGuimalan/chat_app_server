const { activeRealmSQL } = require("./realmAccess");

const calendarEnabledSQL = `EXISTS (SELECT 1 FROM core_variable
  WHERE key='features' AND value #> '{calendar,enable}' = 'true'::jsonb)`;

const eventManagerSQL = (viewer) => `(event.created_by_id=${viewer} OR (s.access<>'only_me' AND EXISTS (
  SELECT 1 FROM community_member member JOIN entity_role role ON role.id=member.role_id AND role.realm_id=member.realm_id
  WHERE member.realm_id=event.id AND member.entity_id=${viewer} AND role.is_default AND role.code IN ('owner','admin')
)))`;

// Aliases s, event, and host are fixed in the queries below. Keep this gate
// aligned with check_host_access in user_service/event/access.py.
const eventHostAccessSQL = (viewer) => `(
  ${calendarEnabledSQL} AND ${activeRealmSQL("event")}
  AND (EXISTS (SELECT 1 FROM user_account u WHERE u.entity_id=${viewer} AND u.is_active)
    OR EXISTS (SELECT 1 FROM community_realm actor WHERE actor.entity_id=${viewer} AND actor.type='page'
      AND ${activeRealmSQL("actor")}))
  AND (s.access<>'only_me' OR event.created_by_id=${viewer})
  AND (host.id IS NULL OR (host.type='page' AND (NOT host.is_private OR host.entity_id=${viewer}))
    OR (host.type='page' AND EXISTS (SELECT 1 FROM entity_follow follower
      WHERE follower.follower_id=${viewer} AND follower.followee_id=host.entity_id AND follower.status))
    OR EXISTS (SELECT 1 FROM community_member member JOIN entity_role role
      ON role.id=member.role_id AND role.realm_id=member.realm_id
      WHERE member.realm_id=host.id AND member.entity_id=${viewer}))
  AND NOT EXISTS (SELECT 1 FROM entity_block block WHERE
    (block.blocker_id=${viewer} AND block.blocked_id IN (s.host_entity_id,event.created_by_id))
    OR (block.blocked_id=${viewer} AND block.blocker_id IN (s.host_entity_id,event.created_by_id)))
)`;

const eventManagementQuery = `SELECT event.id, event.entity_id FROM event_series s
  JOIN community_realm event ON event.id=s.realm_id
  LEFT JOIN community_realm host ON host.id=event.parent_id
  WHERE ${eventManagerSQL("$1")} AND ${eventHostAccessSQL("$1")}`;

async function canManageEventNotifications(client, viewer, eventID) {
  if (!viewer || !eventID) return false;
  const { rows } = await client.query(`${eventManagementQuery} AND event.id=$2`, [viewer, eventID]);
  return rows.length > 0;
}

// A shared post is read for each recipient. This projection carries the
// locator and schedule and omits meeting credentials and private venue data.
const eventPostPreviewSQL = (post, viewer) => `(
  SELECT jsonb_build_object(
    'id', event.id, 'occurrence_id', slot.value,
    'title', coalesce(override.title_override,s.title),
    'description', CASE WHEN s.access='public' THEN coalesce(override.description_override,s.description) END,
    'access', s.access, 'status', CASE WHEN s.canceled_at IS NOT NULL OR override.canceled_at IS NOT NULL THEN 'canceled'
      WHEN times.ends_at<=now() THEN 'ended' WHEN times.starts_at<=now() THEN 'live' ELSE 'upcoming' END,
    'starts_at', times.starts_at, 'ends_at', times.ends_at, 'time_zone', coalesce(override.time_zone_override,s.time_zone),
    'repeat_frequency', s.repeat_frequency, 'repeat_weekdays', s.repeat_weekdays,
    'meeting_format', s.meeting_format, 'is_rescheduled', override.starts_at_override IS NOT NULL,
    'venue', CASE WHEN s.access='public' AND venue.latitude IS NOT NULL THEN jsonb_build_object(
      'latitude', venue.latitude, 'longitude', venue.longitude, 'label', venue.label, 'address', venue.address) END,
    'joined', attendee.present, 'can_manage', ${eventManagerSQL(viewer)},
    'attendance', CASE WHEN attendee.present THEN 'joined' WHEN invite.kind='invite' THEN 'invited'
      WHEN invite.kind='request' THEN 'request_pending' ELSE 'none' END, 'invite_id', invite.id,
    'can_join', NOT attendee.present AND invite.kind IS DISTINCT FROM 'invite' AND s.access='public'
      AND s.canceled_at IS NULL AND override.canceled_at IS NULL AND (times.ends_at>now() OR s.repeat_frequency<>'none'),
    'can_request', NOT attendee.present AND invite.kind IS NULL AND s.access='private'
      AND s.canceled_at IS NULL AND override.canceled_at IS NULL AND (times.ends_at>now() OR s.repeat_frequency<>'none'),
    'host', jsonb_build_object('entity_id', s.host_entity_id, 'realm_id', host.id, 'type', coalesce(host.type,'user'),
      'name', coalesce(host.name, concat_ws(' ', account.first_name, account.last_name)), 'profile', coalesce(host.profile, account.profile))
  )
  FROM event_series s JOIN community_realm event ON event.id=s.realm_id
  LEFT JOIN community_realm host ON host.id=event.parent_id
  LEFT JOIN user_account account ON account.entity_id=event.created_by_id
  CROSS JOIN LATERAL (SELECT (s.starts_at AT TIME ZONE s.time_zone)::date AS first,
    coalesce(s.next_reminder_slot, (s.starts_at AT TIME ZONE s.time_zone)::date) AS value) slot
  LEFT JOIN event_occurrence_override override ON override.series_id=event.id AND override.original_local_date=slot.value
  CROSS JOIN LATERAL (SELECT coalesce(override.starts_at_override,
    CASE WHEN slot.value=slot.first THEN s.starts_at ELSE s.next_reminder_at + interval '1 hour' END) AS starts_at,
    coalesce(override.ends_at_override, CASE WHEN slot.value=slot.first THEN s.ends_at ELSE
      (((s.ends_at AT TIME ZONE s.time_zone) + (slot.value-slot.first)*interval '1 day') AT TIME ZONE s.time_zone) END) AS ends_at) times
  LEFT JOIN map_place place ON place.id=CASE WHEN override.override_venue THEN override.place_override_id ELSE s.place_id END
  LEFT JOIN map_item bookmark ON bookmark.id=CASE WHEN override.override_venue THEN override.map_item_override_id ELSE s.map_item_id END
  CROSS JOIN LATERAL (SELECT
    coalesce(place.latitude, bookmark.latitude, CASE WHEN override.override_venue THEN override.pin_latitude_override ELSE s.pin_latitude END) AS latitude,
    coalesce(place.longitude, bookmark.longitude, CASE WHEN override.override_venue THEN override.pin_longitude_override ELSE s.pin_longitude END) AS longitude,
    coalesce(nullif(CASE WHEN override.override_venue THEN override.venue_label_override ELSE s.venue_label END,''),nullif(bookmark.name,''),place.name,'') AS label,
    coalesce(nullif(CASE WHEN override.override_venue THEN override.venue_address_override ELSE s.venue_address END,''),nullif(bookmark.address,''),place.address,'') AS address
  ) venue
  CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM community_member m JOIN entity_role role
    ON role.id=m.role_id AND role.realm_id=m.realm_id WHERE m.realm_id=event.id AND m.entity_id=${viewer}) AS present) attendee
  LEFT JOIN LATERAL (SELECT i.id, i.kind FROM community_invite i WHERE i.realm_id=event.id AND i.target_entity_id=${viewer}
    AND i.status='pending' ORDER BY i.created_at DESC LIMIT 1) invite ON NOT attendee.present
  WHERE event.id=${post}.details ->> 'event_id' AND s.announcement_reference=${post}.post_id
    AND s.host_entity_id=${post}.entity_id AND s.access<>'only_me' AND ${eventHostAccessSQL(viewer)}
    AND (s.announcement_audience IS DISTINCT FROM 'connections' OR attendee.present OR invite.kind='invite'
      OR ${eventManagerSQL(viewer)} OR EXISTS (SELECT 1 FROM entity_connection connection WHERE connection.status
        AND ((connection.action_by_id=${viewer} AND connection.involved_entity_id=s.host_entity_id)
          OR (connection.involved_entity_id=${viewer} AND connection.action_by_id=s.host_entity_id))))
)`;

module.exports = { canManageEventNotifications, eventManagementQuery, eventPostPreviewSQL };
