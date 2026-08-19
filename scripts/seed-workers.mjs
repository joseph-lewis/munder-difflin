#!/usr/bin/env node
// One-shot: seed 2 grunt workers per project (+2 for Ryan / projects-misc catch-all)
// into the on-disk registry.json + roster.json (restorable[]), so the app's
// auto-restore spawns them LIVE (real node-pty Claude terminals) on next launch.
//
// Safe: backs up both files first; refuses to run if a worker with the same id
// already exists (idempotent). Writes org metadata (orgRole/projects/reportsTo/model)
// into the registry and a restorable card into the roster. Model = Sonnet.
//
// Usage: node scripts/seed-workers.mjs   (with MD NOT running)

import fs from 'node:fs';
import path from 'node:path';

const HIVE_HOME = '/Users/bigsms/src/munder-difflen';
const REGISTRY = path.join(HIVE_HOME, 'hive', 'registry.json');
const ROSTER = path.join(HIVE_HOME, 'roster.json');

const MODEL = 'claude-sonnet-4-6';
const COMMAND = `claude --model ${MODEL} --permission-mode bypassPermissions`;
const PROVIDER = 'claude';
const ACCENTS = ['coral', 'mint', 'sky', 'lemon', 'lilac', 'peach'];
const FREE_CHARACTERS = ['pam', 'kevin', 'oscar', 'andy', 'kelly', 'toby', 'creed', 'meredith'];

// project id -> { repoRoot, managerId, projectName (roster 'project' basename), worker base names }
const PROJECTS = [
  { id: 'zutapp',        repoRoot: '/Users/bigsms/src/Projects/ZuTapp',    manager: 'stanley-msx2hu4w', name: 'ZuTapp' },
  { id: 'mvrassist',     repoRoot: '/Users/bigsms/src/Projects/MVRAssist', manager: 'phyllis-msx2izjp', name: 'MVRAssist' },
  { id: 'alerc8',        repoRoot: '/Users/bigsms/src/Projects/alerc8',    manager: 'angela-msx2mtjm',  name: 'alerc8' },
  { id: 'busminder',     repoRoot: '/Users/bigsms/src/Projects/BusMinder', manager: 'dwight-mswtscgy',  name: 'BusMinder' },
  { id: 'projects-misc', repoRoot: '/Users/bigsms/src/Projects',           manager: 'ryan-msx2q5n7',    name: 'Projects' }
];

// Two worker display-names per project (Office extras, distinct from the 7 in use).
const WORKER_NAMES = {
  zutapp:        ['Kevin', 'Oscar'],
  mvrassist:     ['Pam', 'Andy'],
  alerc8:        ['Kelly', 'Toby'],
  busminder:     ['Creed', 'Meredith'],
  'projects-misc': ['Nate', 'Hank'] // 2 for Ryan — extra temps for the catch-all
};

function backup(file) {
  if (!fs.existsSync(file)) throw new Error(`missing ${file}`);
  const bak = `${file}.bak-seed-${Date.now()}`;
  fs.copyFileSync(file, bak);
  return bak;
}

function slug(name, projectId) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  return `${base}-w-${projectId}`;
}

function charFor(i) { return FREE_CHARACTERS[i % FREE_CHARACTERS.length]; }
function accentFor(i) { return ACCENTS[i % ACCENTS.length]; }

const now = Date.now();
const registry = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
const roster = JSON.parse(fs.readFileSync(ROSTER, 'utf8'));
roster.restorable = Array.isArray(roster.restorable) ? roster.restorable : [];

const existingIds = new Set(Object.keys(registry.agents));
let created = 0;
let idx = 0;

for (const proj of PROJECTS) {
  const names = WORKER_NAMES[proj.id];
  for (const displayName of names) {
    const id = slug(displayName, proj.id);
    if (existingIds.has(id) || roster.restorable.some((a) => a.id === id)) {
      console.log(`skip (exists): ${id}`);
      idx++;
      continue;
    }
    const character = charFor(idx);
    const accent = accentFor(idx);
    const goal = `You are a grunt worker on the ${proj.name} project. Pick up tasks assigned/dispatched to you, do the work on a branch, and hand it to your manager for review. Report blockers up the chain.`;

    // 1) registry entry (org truth) — orgRole worker + project + reportsTo + model
    registry.agents[id] = {
      id,
      name: displayName,
      provider: PROVIDER,
      cwd: proj.repoRoot,
      role: 'grunt worker',
      capabilities: [],
      orgRole: 'worker',
      reportsTo: proj.manager,
      projects: [proj.id],
      model: MODEL,
      status: 'idle',
      cwdValid: true,
      archived: false,
      lastSeen: now
    };

    // 2) roster restorable card — so auto-restore spawns it LIVE on next launch
    roster.restorable.push({
      id,
      name: displayName,
      character,
      accent,
      description: 'grunt worker',
      project: path.basename(proj.repoRoot),
      tmuxTarget: '',
      cwd: proj.repoRoot,
      goal,
      status: 'idle',
      action: 'starting up',
      progress: 0,
      currentStation: 'desk',
      ptyId: `pty-${id}`,
      command: COMMAND,
      provider: PROVIDER,
      model: MODEL,
      note: '',
      archived: false,
      orgRole: 'worker',
      projects: [proj.id],
      reportsTo: proj.manager
    });

    created++;
    idx++;
    console.log(`+ worker ${displayName} (${id}) → project=${proj.id} reportsTo=${proj.manager} model=${MODEL}`);
  }
}

if (created === 0) {
  console.log('Nothing to create (all workers already present).');
  process.exit(0);
}

const regBak = backup(REGISTRY);
const rosBak = backup(ROSTER);
console.log(`backup: ${regBak}`);
console.log(`backup: ${rosBak}`);

roster.savedAt = new Date().toISOString();

// Atomic, paired write: serialize BOTH first (so a serialization error aborts before
// any file is touched), write each to a temp file + fsync, then rename into place.
// If the second rename fails, roll the first back to its backup so registry.json and
// roster.json can't be left inconsistent (registry updated without roster → workers
// never restore).
const regJson = JSON.stringify(registry, null, 1);
const rosJson = JSON.stringify(roster, null, 1);

function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

atomicWrite(REGISTRY, regJson);
try {
  atomicWrite(ROSTER, rosJson);
} catch (e) {
  // Roster write failed after registry committed — restore registry from its backup
  // so the two files stay consistent, then fail loudly.
  try { fs.copyFileSync(regBak, REGISTRY); } catch { /* best-effort rollback */ }
  console.error('Roster write failed; rolled registry back to backup. Error:', e && e.message);
  process.exit(1);
}

console.log(`\nDone. Seeded ${created} workers into registry + roster.restorable.`);
console.log('Relaunch MD — auto-restore will spawn them as live terminals.');
