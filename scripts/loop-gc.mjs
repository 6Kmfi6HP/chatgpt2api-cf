#!/usr/bin/env node
/**
 * Deterministic garbage collector for Paseo automation worktrees & stray wrangler processes.
 *
 * Removes stale worktrees matching `/home/debian/.paseo/worktrees/c2a-*` (older than
 * --max-age-hours, default 3h) that are not referenced by any running Paseo agent, and
 * kills orphaned wrangler/workerd processes belonging exclusively to those stale worktrees
 * (never touching port 8787 or the main checkout).
 *
 * Usage:
 *   node scripts/loop-gc.mjs [--max-age-hours 3] [--dry-run] [--json]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const opts = {
    maxAgeHours: 3,
    prefix: path.join(process.env.HOME || '/home/debian', '.paseo', 'worktrees', 'c2a-'),
    repo: process.cwd(),
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--max-age-hours' && argv[i + 1]) opts.maxAgeHours = Number(argv[++i]);
    else if (arg === '--prefix' && argv[i + 1]) opts.prefix = argv[++i];
    else if (arg === '--repo' && argv[i + 1]) opts.repo = argv[++i];
  }
  return opts;
}

function run(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return '';
  }
}

function parseWorktrees(repo) {
  const out = run('git', ['-C', repo, 'worktree', 'list', '--porcelain'], repo);
  const items = [];
  let current = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) items.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: null, head: null };
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    }
  }
  if (current) items.push(current);
  return items;
}

function getActivePaseoCwds() {
  const paseoBin = path.join(process.env.HOME || '/home/debian', '.local', 'bin', 'paseo');
  const raw = run(paseoBin, ['ls', '--json']);
  if (!raw.trim()) return new Set();
  try {
    const parsed = JSON.parse(raw);
    const agents = Array.isArray(parsed) ? parsed : (parsed.agents || []);
    const active = new Set();
    for (const a of agents) {
      if (a && (a.status === 'running' || a.status === 'initializing') && typeof a.cwd === 'string') {
        active.add(a.cwd);
      }
    }
    return active;
  } catch {
    return new Set();
  }
}

function parseTimestampFromPath(wtPath) {
  const m = path.basename(wtPath).match(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
  if (m) {
    const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00Z`;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) return ms;
  }
  try {
    return fs.statSync(wtPath).mtimeMs;
  } catch {
    return 0;
  }
}

function findOrphanProcessesForWorktree(wtPath) {
  const out = run('ps', ['-eo', 'pid=,args=']);
  const pids = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const cmd = m[2];
    if (pid === process.pid) continue;
    // Never touch anything listening on or configured for port 8787
    if (/\b8787\b/.test(cmd)) continue;
    if (cmd.includes(wtPath) && /(wrangler|workerd)/i.test(cmd)) {
      pids.push({ pid, cmd: cmd.slice(0, 140) });
    }
  }
  return pids;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const now = Date.now();
  const maxAgeMs = Math.max(0, opts.maxAgeHours) * 3600 * 1000;
  const worktrees = parseWorktrees(opts.repo);
  const activeCwds = getActivePaseoCwds();

  const report = {
    scanned: 0,
    removedWorktrees: [],
    killedPids: [],
    skippedActive: [],
    skippedRecent: [],
    errors: [],
    dryRun: opts.dryRun,
  };

  for (const wt of worktrees) {
    if (!wt.path.startsWith(opts.prefix)) continue;
    report.scanned++;

    if (activeCwds.has(wt.path)) {
      report.skippedActive.push(wt.path);
      continue;
    }

    const createdMs = parseTimestampFromPath(wt.path);
    const ageMs = now - createdMs;
    if (createdMs > 0 && ageMs < maxAgeMs) {
      report.skippedRecent.push({ path: wt.path, ageMinutes: Math.round(ageMs / 60000) });
      continue;
    }

    const procs = findOrphanProcessesForWorktree(wt.path);
    for (const p of procs) {
      if (!opts.dryRun) {
        try {
          process.kill(p.pid, 'SIGTERM');
          report.killedPids.push(p.pid);
        } catch (err) {
          report.errors.push(`kill ${p.pid}: ${err.message}`);
        }
      } else {
        report.killedPids.push(p.pid);
      }
    }

    if (!opts.dryRun) {
      try {
        execFileSync('git', ['-C', opts.repo, 'worktree', 'remove', wt.path, '--force'], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        report.removedWorktrees.push(wt.path);
      } catch (err) {
        report.errors.push(`remove ${wt.path}: ${err.message}`);
      }
    } else {
      report.removedWorktrees.push(wt.path);
    }
  }

  if (!opts.dryRun) {
    run('git', ['-C', opts.repo, 'worktree', 'prune'], opts.repo);
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `LOOP_GC: scanned=${report.scanned} removed=${report.removedWorktrees.length} killed_pids=${report.killedPids.length} skipped_recent=${report.skippedRecent.length} skipped_active=${report.skippedActive.length} errors=${report.errors.length}${opts.dryRun ? ' (dry-run)' : ''}`
    );
    for (const e of report.errors) console.error(`  ERR: ${e}`);
  }

  process.exit(report.errors.length > 0 ? 1 : 0);
}

main();
