#!/usr/bin/env node

// Checks the sync tool's two routes (server/insights/sync.js and
// queries/sync.js): the key, the list, the player counts, marking an issue
// fixed, and an issue coming back in a newer Steam build.
//
// Usage: node scripts/check-insights-sync.js [port]   (needs `npm install` in server/, Node 22.5 or newer)
//
// Seeds a new temporary storage folder with made-up data (seed-insights.js),
// runs server.js from this folder on 127.0.0.1 against it and deletes the
// folder at the end. It cannot reach real data. Prints one numbered line per
// check, exits 1 if one failed.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const serverFile = path.join(__dirname, '..', 'server.js');
const port = Number(process.argv[2]) || 39478;
const ADMIN = 'local-test-admin-' + process.pid;             // throwaway keys for this run only
const SYNC = 'local-test-sync-key-0123456789-' + process.pid;
const SEEDED_STEAM_BUILD = 20144210;                          // the newer build in seed-insights.js

let storage = null;
let child = null;
let serverOutput = '';
let failed = 0;
let number = 0;
let calls = 0;

function check(name, ok, detail) {
    number++;
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${String(number).padStart(2, '0')}  ${name}${detail !== undefined ? '  ' + JSON.stringify(detail) : ''}`);
}

function call(method, urlPath, body, headers = {}) {
    return new Promise((resolve) => {
        const data = body === undefined || body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
        const all = { 'X-Forwarded-For': `198.51.100.${(calls++ % 250) + 1}`, ...(data ? { 'Content-Type': Buffer.isBuffer(body) ? 'application/zip' : 'application/json', 'Content-Length': data.length } : {}), ...headers };
        const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: all }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
                resolve({ status: res.statusCode, json, text });
            });
        });
        req.on('error', (err) => resolve({ status: 0, error: err.message, text: '' }));
        if (data) req.write(data);
        req.end();
    });
}
const key = { 'x-sync-key': SYNC };
const admin = { 'x-admin-key': ADMIN };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(env) {
    child = spawn(process.execPath, [serverFile], {
        cwd: path.dirname(serverFile),
        env: { HOME: process.env.HOME, PATH: process.env.PATH, PORT: String(port), NODE_ENV: 'production', RAILWAY_VOLUME_MOUNT_PATH: storage, ADMIN_RESET_KEY: ADMIN, ...env },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', (c) => { serverOutput += c; });
    child.stderr.on('data', (c) => { serverOutput += c; });
    for (let i = 0; i < 100; i++) {
        if ((await call('GET', '/api/health')).status === 200) return;
        await sleep(100);
    }
    throw new Error('server did not start:\n' + serverOutput);
}
async function stopServer() {
    if (!child) return;
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await Promise.race([gone, sleep(5000)]);
    child = null;
}
async function stored() {
    for (let i = 0; i < 200; i++) {
        const { json } = await call('GET', '/api/admin/v2/health', null, admin);
        if (json && json.tables && json.spool.backlog_bytes === 0 && json.crashes_waiting === 0 && json.tables.crashes > 0) return true;
        await sleep(200);
    }
    return false;
}
const list = async (together = '') => (await call('GET', `/api/sync/v1/crashes${together ? `?together=${together}` : ''}`, null, key)).json;

async function main() {
    storage = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-insights-sync-check-'));
    const seeded = spawnSync(process.execPath, [path.join(__dirname, 'seed-insights.js'), storage, '--days', '20', '--players', '150'], { encoding: 'utf8' });
    check('made-up data written to a temporary folder', seeded.status === 0);

    // --- The key ---------------------------------------------------------
    await startServer({});
    check('without INSIGHTS_SYNC_KEY both routes answer 404', (await call('GET', '/api/sync/v1/crashes', null, key)).status === 404
        && (await call('POST', '/api/sync/v1/crashes/status', { ids: ['SS-1'], status: 'fixed' }, key)).status === 404);
    await stopServer();
    await startServer({ INSIGHTS_SYNC_KEY: 'too-short' });
    check('a key shorter than 32 characters counts as none', (await call('GET', '/api/sync/v1/crashes', null, { 'x-sync-key': 'too-short' })).status === 404);
    await stopServer();
    await startServer({ INSIGHTS_SYNC_KEY: SYNC });
    check('the seeded data is stored', await stored());
    check('no key, a wrong key and the admin key are refused', (await call('GET', '/api/sync/v1/crashes')).status === 401
        && (await call('GET', '/api/sync/v1/crashes', null, { 'x-sync-key': 'wrong' })).status === 401
        && (await call('GET', '/api/sync/v1/crashes', null, { 'x-sync-key': ADMIN, ...admin })).status === 401);
    check('the sync key opens no dashboard route', (await call('GET', '/api/admin/v2/q/stability.issues', null, { ...key, 'x-admin-key': SYNC })).status === 401);
    const from = { 'X-Forwarded-For': '203.0.113.9' };
    const tries = [];
    for (let i = 0; i < 12; i++) tries.push((await call('GET', '/api/sync/v1/crashes', null, { 'x-sync-key': 'wrong', ...from })).status);
    check('after ten wrong keys an address is stopped', tries[9] === 401 && tries[11] === 429, tries);

    // --- The list --------------------------------------------------------
    const first = await list();
    check('the list has issues with a title, frames and players', first.issues.length > 3 && first.issues.every((i) => /^SS-\d+$/.test(i.key) && i.title && i.players > 0 && i.players <= i.reports && i.players_recent <= i.players)
        && first.issues.some((i) => i.frames.length > 0), { issues: first.issues.length, steam_build: first.steam_build });
    const dashboard = (await call('GET', '/api/admin/v2/q/stability.issues?range=90d&per=100', null, admin)).json.data.rows;
    check('players and reports match the Stability page', dashboard.length > 3 && dashboard.every((row) => {
        const issue = first.issues.find((i) => i.key === row.key);
        return issue && issue.players === row.players && issue.reports === row.reports && issue.status === row.status;
    }), dashboard.length);
    const text = JSON.stringify(first);
    const installs = new Set(fs.readdirSync(path.join(storage, 'insights', 'spool')).flatMap((name) => [...fs.readFileSync(path.join(storage, 'insights', 'spool', name), 'utf8').matchAll(/"install_id":"([^"]+)"/g)].map((m) => m[1])));
    check('no install ID is in the answer', installs.size > 50 && ![...installs].some((id) => text.includes(id)), installs.size);
    const two = first.issues.slice().sort((a, b) => b.players - a.players).slice(0, 2);
    const both = (await list(two.map((i) => i.key.slice(3)).join('.'))).together[0];
    check('players of two issues together are counted once', both.keys.length === 2 && both.players >= two[0].players && both.players <= two[0].players + two[1].players,
        { each: two.map((i) => i.players), both: both.players });

    // --- Fixed, and back again -------------------------------------------
    const archives = path.join(storage, 'insights', 'crashes');
    const upload = async (file, steamBuild) => {
        const guid = `check-${process.pid}-${calls}`;
        const answer = await call('POST', `/api/v2/crashes?crash_guid=${guid}&build=unversioned&steam_build=${steamBuild}&platform=Windows`, fs.readFileSync(path.join(archives, file)));
        await sleep(300);
        await stored();
        return answer.status === 200;
    };
    const archive = fs.readdirSync(archives).find((name) => name.endsWith('.zip'));
    const before = (await list()).issues;
    check('a crash report can be sent again as a new one', await upload(archive, SEEDED_STEAM_BUILD));
    const target = (await list()).issues.find((i) => i.reports === (before.find((b) => b.key === i.key) || {}).reports + 1);
    check('the report went to one known issue', Boolean(target), target && target.key);
    const status = async () => (await list()).issues.find((i) => i.key === target.key).status;

    const fixed = await call('POST', '/api/sync/v1/crashes/status', { ids: [target.key], status: 'fixed' }, key);
    check('the issue can be marked fixed', fixed.status === 200 && fixed.json.changed[0] === target.key && await status() === 'fixed', fixed.json);
    await upload(archive, SEEDED_STEAM_BUILD - 1000);
    check('a report from an older Steam build leaves it fixed', await status() === 'fixed');
    await upload(archive, SEEDED_STEAM_BUILD);
    check('a report from the Steam build it was fixed in leaves it fixed', await status() === 'fixed');
    await upload(archive, 0);
    check('a report without a Steam build leaves it fixed', await status() === 'fixed');
    await upload(archive, SEEDED_STEAM_BUILD + 1000);
    check('a report from a newer Steam build brings it back', await status() === 'regressed');
    const shown = (await call('GET', '/api/admin/v2/q/stability.issues?range=90d&per=100', null, admin)).json.data.rows.find((row) => row.key === target.key);
    check('the dashboard shows it as regressed too', shown && shown.status === 'regressed');
    const open = await call('POST', '/api/sync/v1/crashes/status', { ids: [target.key], status: 'open' }, key);
    check('the issue can be opened again', open.status === 200 && await status() === 'open');

    check('other states, unknown issues and an empty list are refused', (await call('POST', '/api/sync/v1/crashes/status', { ids: [target.key], status: 'ignored' }, key)).status === 400
        && (await call('POST', '/api/sync/v1/crashes/status', { ids: ['SS-999999'], status: 'fixed' }, key)).status === 404
        && (await call('POST', '/api/sync/v1/crashes/status', { ids: [], status: 'fixed' }, key)).status === 400
        && (await call('POST', '/api/sync/v1/crashes/status', { restore: [{ id: 1, status: 'ignored' }] }, key)).status === 400);
    check('the server logged no failure', !/sync failed|query section could not be loaded/.test(serverOutput));
}

main().catch((error) => { failed++; console.error(error); }).finally(async () => {
    await stopServer();
    if (storage) fs.rmSync(storage, { recursive: true, force: true });
    console.log(failed === 0 ? `\nAll ${number} checks passed.` : `\n${failed} of ${number} checks FAILED.`);
    process.exitCode = failed === 0 ? 0 : 1;
});
