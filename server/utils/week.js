// Weekly leaderboards run Monday 00:00 UTC to the next Monday 00:00 UTC.
function currentWeekStartUTC(now = new Date()) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const daysSinceMonday = (day.getUTCDay() + 6) % 7;
    day.setUTCDate(day.getUTCDate() - daysSinceMonday);
    return day.toISOString().slice(0, 10);
}

function nextWeekStartUTC(now = new Date()) {
    const start = new Date(`${currentWeekStartUTC(now)}T00:00:00.000Z`);
    start.setUTCDate(start.getUTCDate() + 7);
    return start.toISOString();
}

module.exports = { currentWeekStartUTC, nextWeekStartUTC };
