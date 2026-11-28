#!/usr/bin/env node
// install-harness.mjs — связать навык moex-iss-reference с каталогами других обвязок.
//
// Навык лежит в репозитории (.workbuddy-ai/skills/moex-iss-reference). Другие обвязки
// сканируют свои каталоги, поэтому нужна ссылка (junction на Windows, symlink на POSIX):
// правки в репозитории сразу видны во всех обвязках, копий нет.
//
//   node .workbuddy-ai/skills/moex-iss-reference/scripts/install-harness.mjs --list
//   node .../install-harness.mjs                       связать со всеми найденными обвязками
//   node .../install-harness.mjs --only claude,codex    только указанные
//   node .../install-harness.mjs --copy                 копировать вместо ссылки
//   node .../install-harness.mjs --dry-run              показать, что будет сделано
//   node .../install-harness.mjs --remove               снять ссылки, созданные этим скриптом
//   node .../install-harness.mjs --dest <каталог>       произвольный каталог навыков
//
// Ничего не удаляет, кроме собственных ссылок по --remove: настоящий каталог
// или чужую ссылку не трогает, только сообщает.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_NAME = 'moex-iss-reference';
const here = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.resolve(here, '..');

const argv = process.argv.slice(2);
const opt = { list: false, copy: false, dry: false, only: null, dest: null, remove: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--list') opt.list = true;
  else if (a === '--copy') opt.copy = true;
  else if (a === '--remove') opt.remove = true;
  else if (a === '--dry-run' || a === '-n') opt.dry = true;
  else if (a === '--only') opt.only = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--dest') opt.dest = argv[++i];
  else if (a === '--help' || a === '-h') { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 16).join('\n')); process.exit(0); }
  else { console.error(`Неизвестный аргумент: ${a}. Справка: --help`); process.exit(2); }
}

// Корень репозитория: вверх от навыка ищем .git (навык лежит в <repo>/.workbuddy-ai/skills/<имя>/scripts)
function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}
const repoRoot = findRepoRoot(skillDir);
const home = os.homedir();

const targets = [
  { id: 'claude', title: 'Claude Code — проект', dir: repoRoot && path.join(repoRoot, '.claude', 'skills') },
  { id: 'claude-user', title: 'Claude Code — пользователь', dir: path.join(home, '.claude', 'skills') },
  { id: 'codex', title: 'Codex CLI', dir: path.join(home, '.codex', 'skills') },
  { id: 'hermes', title: 'Hermes Agent', dir: path.join(home, '.hermes', 'skills') },
  { id: 'agents', title: 'Общий каталог ~/.agents/skills', dir: path.join(home, '.agents', 'skills') },
];
if (opt.dest) targets.push({ id: 'custom', title: 'Указанный каталог', dir: path.resolve(opt.dest) });

const chosen = opt.only
  ? targets.filter((t) => opt.only.includes(t.id))
  : opt.dest
    ? targets.filter((t) => t.id === 'custom')
    : targets;
if (opt.only && !chosen.length) {
  console.error(`Нет таких целей: ${opt.only.join(', ')}. Доступны: ${targets.map((t) => t.id).join(', ')}`);
  process.exit(2);
}

/** Состояние цели: нет каталога / ссылка на нас / ссылка на другое / настоящий каталог / файл. */
function stateOf(dest) {
  let st;
  try { st = fs.lstatSync(dest); } catch { return { kind: 'absent' }; }
  if (st.isSymbolicLink()) {
    let real = null;
    try { real = fs.realpathSync(dest); } catch { return { kind: 'broken', raw: fs.readlinkSync(dest) }; }
    const same = path.resolve(real).toLowerCase() === path.resolve(skillDir).toLowerCase();
    return { kind: same ? 'linked' : 'foreign', raw: fs.readlinkSync(dest), real };
  }
  if (st.isDirectory()) return { kind: 'dir' };
  return { kind: 'file' };
}

const label = {
  absent: '— нет',
  linked: 'уже связано с репозиторием',
  foreign: 'ссылка на другой путь',
  broken: 'битая ссылка',
  dir: 'настоящий каталог (копия?)',
  file: 'файл на этом месте',
};

let actions = 0;
for (const t of chosen) {
  const dest = path.join(t.dir, SKILL_NAME);
  const s = stateOf(dest);
  const head = `${t.title.padEnd(32)} ${dest}`;

  if (opt.list) {
    console.log(`${head}\n    ${label[s.kind]}${s.raw ? ' → ' + s.raw : ''}`);
    continue;
  }

  if (s.kind === 'linked') {
    if (opt.remove) {
      if (opt.dry) console.log(`${head}\n    [dry-run] снял бы ссылку`);
      else { fs.rmSync(dest); console.log(`${head}\n    ссылка снята`); }
      actions++;
    } else console.log(`${head}\n    уже связано, ничего не делаю`);
    continue;
  }
  if (opt.remove) { console.log(`${head}\n    ${label[s.kind]}: не наша ссылка, не трогаю`); continue; }
  if (s.kind === 'foreign' || s.kind === 'broken') {
    console.log(`${head}\n    ${label[s.kind]}${s.raw ? ' → ' + s.raw : ''}: не трогаю, разберитесь вручную`);
    continue;
  }
  if (s.kind === 'dir' || s.kind === 'file') {
    console.log(`${head}\n    ${label[s.kind]}: не трогаю (удалите вручную, если нужна ссылка)`);
    continue;
  }

  if (opt.dry) { console.log(`${head}\n    [dry-run] ${opt.copy ? 'скопировал бы' : 'создал бы ссылку'}`); actions++; continue; }

  try {
    fs.mkdirSync(t.dir, { recursive: true });
    if (opt.copy) fs.cpSync(skillDir, dest, { recursive: true });
    else fs.symlinkSync(skillDir, dest, process.platform === 'win32' ? 'junction' : 'dir');
    console.log(`${head}\n    ${opt.copy ? 'скопировано' : 'ссылка создана'}`);
    actions++;
  } catch (e) {
    const hint = e.code === 'EPERM'
      ? 'нет прав: на Windows включите режим разработчика или запустите от администратора'
      : e.message;
    console.log(`${head}\n    ОШИБКА: ${hint}`);
  }
}

if (!opt.list) {
  const verb = opt.remove ? 'Ссылок снято' : opt.copy ? 'Копий создано' : 'Ссылок создано';
  console.log(`\n${verb}: ${actions}${opt.dry ? ' (dry-run)' : ''}`);
  if (actions && !opt.remove && !opt.dry) console.log('Навык подхватывается при старте новой сессии обвязки.');
  if (opt.copy) console.log('При копии путь к справочнику не выводится из расположения навыка: навигатору нужен --doc <путь>.');
}
