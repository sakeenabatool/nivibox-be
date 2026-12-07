/**
 * Display-name change cooldown: after a successful change, the next change is
 * allowed only once six full days (144 hours) have passed. The stored
 * timestamp is the newest user_name_changes.changed_at; all comparisons use
 * the database clock (now()), so the app server's clock cannot skew them.
 */
const NAME_CHANGE_COOLDOWN_HOURS = 144;

/**
 * SQL expression (users alias `u`): when the user may change their name next,
 * or NULL if they may change it now (no change yet, or the cooldown is over).
 */
const NAME_CHANGE_AVAILABLE_AT = `(
    SELECT CASE WHEN max(nc.changed_at) + interval '${NAME_CHANGE_COOLDOWN_HOURS} hours' > now()
                THEN max(nc.changed_at) + interval '${NAME_CHANGE_COOLDOWN_HOURS} hours' END
    FROM user_name_changes nc
    WHERE nc.user_id = u.id)`;

module.exports = { NAME_CHANGE_COOLDOWN_HOURS, NAME_CHANGE_AVAILABLE_AT };
