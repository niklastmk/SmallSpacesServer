// The crash issues for the team's sync tool (../sync.js): a list with numbers,
// and marking issues fixed or open. Players are counted the way the Stability
// pages count them; no install ID leaves this file.
const { DAY } = require('./common');
const { issueTitle, shownStatus, frameLabel, loadReports, latestStack, setStatus } = require('./stability');

const RECENT_DAYS = 7;
const FRAMES = 8;
const MESSAGE_MAX = 600;
const RELEASE_LOOKBACK = 60 * DAY; // how far back to look for the Steam build that was out at a moment

// A player's name can be part of a path in an error message.
const withoutNames = (text) => String(text || '').replace(/(\/Users\/|\/home\/|[A-Za-z]:\\+Users\\+)[^\\/\s"']+/g, '$1…');

// Steam numbers every upload and the numbers only go up. The game's own version
// name cannot tell two releases apart while it is not set ("unversioned").
const PUBLIC = `steam_build > 0 AND COALESCE(steam_branch, '') IN ('', 'public')`;
function releasedAt(q, at) {
    const row = q.db.get(`SELECT MAX(steam_build) AS n FROM sessions WHERE started_at > ? AND started_at <= ? AND ${PUBLIC}`, at - RELEASE_LOOKBACK, at);
    return Number(row.n) || null;
}
function firstReleaseAfter(q, at, build) {
    const row = q.db.get(`SELECT MIN(steam_build) AS n FROM sessions WHERE started_at > ? AND steam_build > ? AND ${PUBLIC}`, at, build);
    return Number(row.n) || null;
}

// An issue marked fixed that is reported from a newer Steam build came back.
function markComebacks(q) {
    for (const group of q.db.all(`SELECT id, status_at, fixed_next FROM crash_groups WHERE status = 'fixed' AND status_at IS NOT NULL`)) {
        const since = Number(group.status_at);
        let fixedIn = releasedAt(q, since);
        if (fixedIn !== null && Number(group.fixed_next) === 1) fixedIn = firstReleaseAfter(q, since, fixedIn);
        if (fixedIn === null) continue;
        const back = q.db.get('SELECT MIN(received_at) AS at FROM crashes WHERE group_id = ? AND received_at > ? AND steam_build > ?', group.id, since, fixedIn);
        if (back.at === null) continue;
        q.db.run(`UPDATE crash_groups SET status = 'regressed', status_at = ? WHERE id = ? AND status = 'fixed'`, Number(back.at), group.id);
        q.log('sync.came_back', { id: Number(group.id) });
    }
}

const players = (reports) => new Set(reports.map((report) => report.player)).size;

function crashes(q) {
    markComebacks(q);
    const byGroup = new Map();
    for (const report of loadReports(q, null, { platform: 'all', build: 'all' })) {
        if (report.group === null) continue;
        if (!byGroup.has(report.group)) byGroup.set(report.group, []);
        byGroup.get(report.group).push(report);
    }
    const recent = q.now - RECENT_DAYS * DAY;
    const issues = [];
    for (const group of q.db.all('SELECT * FROM crash_groups ORDER BY id')) {
        const id = Number(group.id);
        const reports = byGroup.get(id);
        if (!reports) continue; // its reports are past the retention time
        const platforms = {};
        for (const name of new Set(reports.map((report) => report.plat))) platforms[name] = players(reports.filter((report) => report.plat === name));
        const newest = q.db.get('SELECT MAX(steam_build) AS n FROM crashes WHERE group_id = ?', id);
        issues.push({
            key: `SS-${id}`,
            status: shownStatus(group, q.now),
            title: withoutNames(issueTitle(group)),
            category: group.category || 'Unknown',
            message: withoutNames(group.error_message).slice(0, MESSAGE_MAX),
            frames: latestStack(q, id).frames.slice(0, FRAMES).map((frame) => withoutNames(frameLabel(frame))),
            players: players(reports),
            players_recent: players(reports.filter((report) => report.occurred_at >= recent)),
            reports: reports.length,
            platforms,
            first_seen: Number(group.first_seen),
            last_seen: Number(group.last_seen),
            newest_steam_build: Number(newest.n) || null
        });
    }
    const together = String(q.params.together || '').split(',').filter((set) => /^\d+(\.\d+)+$/.test(set)).slice(0, 200)
        .map((set) => ({ keys: set.split('.').map((id) => `SS-${id}`), players: players(set.split('.').flatMap((id) => byGroup.get(Number(id)) || [])) }));
    return { data: { recent_days: RECENT_DAYS, steam_build: releasedAt(q, q.now), issues, together }, cache: false };
}

// { ids, status: 'fixed' | 'open' }. Fixed means: in the Steam build that is out now.
function crashStatus(q, body) {
    if (body.status !== 'fixed' && body.status !== 'open') {
        const error = new Error('The status must be fixed or open.');
        error.code = 'invalid';
        throw error;
    }
    const build = body.status === 'fixed' && q.builds.length > 0 ? q.builds[0].name : undefined;
    const result = setStatus(q, { ids: body.ids, status: body.status, build });
    // A version name without a number says nothing; show the Steam build instead.
    const steam = build !== undefined && !/\d/.test(build) ? releasedAt(q, q.now) : null;
    if (steam !== null) for (const issue of result.issues) q.db.run('UPDATE crash_groups SET fixed_build = ? WHERE id = ?', `steam-${steam}`, issue.id);
    return { changed: result.issues.map((issue) => issue.key) };
}

module.exports = { cards: { 'sync.crashes': crashes }, actions: { 'sync.crash_status': crashStatus } };
