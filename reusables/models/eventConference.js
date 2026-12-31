const { unavailable } = require("./realmAccess");

// Event rules and exceptions stay in PostgreSQL. Derive the current room
// window in the shared database so admission never depends on a client clock.
async function eventConferenceContext(pool, room, actorID) {
  if (room.type !== "conference" || !room.parent_id) return null;
  const { rows: parents } = await pool.query(
    "SELECT type FROM community_realm WHERE id=$1", [room.parent_id],
  );
  if (parents[0]?.type !== "event") return null;
  const { rows } = await pool.query(`
    WITH series AS (
      SELECT s.*, coalesce(identity.name, nullif(trim(concat_ws(' ', owner.first_name, owner.last_name)), ''), owner.username) AS host_name, event.created_by_id,
        (s.starts_at AT TIME ZONE s.time_zone)::date AS first_date,
        (now() AT TIME ZONE s.time_zone)::date AS today
      FROM event_series s JOIN community_realm event ON event.id=s.realm_id
      LEFT JOIN community_realm host ON host.id=event.parent_id
      LEFT JOIN community_realm identity ON identity.entity_id=s.host_entity_id
      LEFT JOIN user_account owner ON owner.entity_id=s.host_entity_id
      JOIN community_member attendee ON attendee.realm_id=event.id AND attendee.entity_id=$2
      JOIN entity_role attendee_role ON attendee_role.id=attendee.role_id AND attendee_role.realm_id=event.id
      WHERE event.id=$1 AND s.canceled_at IS NULL AND s.access<>'only_me'
        AND (EXISTS (SELECT 1 FROM user_account u WHERE u.entity_id=$2 AND u.is_active)
          OR EXISTS (SELECT 1 FROM community_realm p WHERE p.entity_id=$2 AND p.type='page'
            AND p.is_active AND p.deletion_requested_at IS NULL))
        AND (host.id IS NULL OR (host.type='page' AND (NOT host.is_private OR host.entity_id=$2))
          OR (host.type='page' AND EXISTS (SELECT 1 FROM entity_follow follower
            WHERE follower.follower_id=$2 AND follower.followee_id=host.entity_id AND follower.status))
          OR EXISTS (SELECT 1 FROM community_member member JOIN entity_role role
            ON role.id=member.role_id AND role.realm_id=member.realm_id
            WHERE member.realm_id=host.id AND member.entity_id=$2))
        AND NOT EXISTS (SELECT 1 FROM entity_block block WHERE
          (block.blocker_id=$2 AND block.blocked_id IN (s.host_entity_id, event.created_by_id))
          OR (block.blocked_id=$2 AND block.blocker_id IN (s.host_entity_id, event.created_by_id)))
    ), dates AS (
      SELECT d.value::date AS slot FROM series s
      CROSS JOIN LATERAL generate_series(
        greatest(s.first_date, s.today - ((s.ends_at AT TIME ZONE s.time_zone)::date - s.first_date) - 1)::timestamp,
        greatest(s.first_date, s.today + 8)::timestamp,
        interval '1 day'
      ) AS d(value)
      WHERE d.value::date = s.first_date
        OR s.repeat_frequency='daily'
        OR (s.repeat_frequency='weekly' AND s.repeat_weekdays @> jsonb_build_array(extract(isodow FROM d.value)::int - 1))
      UNION
      SELECT o.original_local_date FROM event_occurrence_override o JOIN series s ON s.realm_id=o.series_id
        WHERE o.ends_at_override > now()
      UNION
      SELECT next_reminder_slot FROM series WHERE next_reminder_slot IS NOT NULL
    ), local_slots AS (
      SELECT d.slot, s.time_zone, s.first_date, coalesce(o.title_override, s.title) AS title,
        s.starts_at AS first_start, s.ends_at AS first_end,
        o.starts_at_override, o.ends_at_override,
        d.slot + (s.starts_at AT TIME ZONE s.time_zone)::time AS local_start,
        (d.slot + ((s.ends_at AT TIME ZONE s.time_zone)::date - s.first_date))
          + (s.ends_at AT TIME ZONE s.time_zone)::time AS local_end
      FROM series s CROSS JOIN dates d
      LEFT JOIN event_occurrence_override o ON o.series_id=s.realm_id AND o.original_local_date=d.slot
      WHERE o.canceled_at IS NULL
    ), instants AS (
      SELECT slot, title, first_end-first_start AS duration,
        coalesce(starts_at_override, CASE WHEN slot=first_date THEN first_start END,
          CASE WHEN early.start_at AT TIME ZONE time_zone=local_start THEN least(early.start_at,local_start AT TIME ZONE time_zone) END,
          local_start AT TIME ZONE time_zone) AS starts_at,
        coalesce(ends_at_override, CASE WHEN slot=first_date THEN first_end END,
          CASE WHEN early.end_at AT TIME ZONE time_zone=local_end THEN least(early.end_at,local_end AT TIME ZONE time_zone) END,
          local_end AT TIME ZONE time_zone) AS scheduled_end
      FROM local_slots
      CROSS JOIN LATERAL (
        SELECT ((local_start-interval '1 day') AT TIME ZONE time_zone)+interval '24 hours' AS start_at,
               ((local_end-interval '1 day') AT TIME ZONE time_zone)+interval '24 hours' AS end_at
      ) early
    ), occurrences AS (
      SELECT slot, title, starts_at,
        CASE WHEN scheduled_end > starts_at THEN scheduled_end ELSE starts_at + duration END AS ends_at
      FROM instants
    )
    SELECT s.realm_id AS id, coalesce(o.title, s.title) AS title, s.host_name,
      o.starts_at, o.ends_at, coalesce(o.starts_at <= now() AND o.ends_at > now(), false) AS can_join
    FROM series s LEFT JOIN LATERAL (
      SELECT * FROM occurrences WHERE ends_at>now() ORDER BY starts_at, slot LIMIT 1
    ) o ON TRUE
  `, [room.parent_id, actorID]);
  if (!rows.length) throw unavailable();
  return rows[0];
}

module.exports = { eventConferenceContext };
