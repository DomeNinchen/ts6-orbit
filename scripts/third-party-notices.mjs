#!/usr/bin/env node
// Writes THIRD_PARTY_NOTICES.md in the repository root: the third-party
// software and data in this repository and in the builds made from it, with
// their licenses.
//
//   pnpm notices            (= node scripts/third-party-notices.mjs)
//
// Needs pnpm with installed node_modules (pnpm install) and Go on the PATH; run
// it on Linux x64 (WSL is fine), the platform the Docker images are built for,
// because pnpm lists the platform-specific optional packages it installed.
// Run it after dependency changes and before each monthly release.
//
// The npm part comes from `pnpm licenses list --prod --json` per package, the
// Go part from `go list -deps` of the sidecar (only modules compiled into it)
// with the license files from the module cache. The parts that no tool can
// list (derived source code, data sources, Docker runtime components) are
// written down below and have to be kept current by hand.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(root, 'THIRD_PARTY_NOTICES.md');

const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const readText = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').trim();
const byName = (a, b) => (a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name));
const LICENSE_FILE = /^(licen[cs]e|copying|unlicense)(\.|-|$)/i;
const NOTICE_FILE = /^notice(\.(md|txt))?$/i;

function filesIn(dir, re) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => re.test(f) && fs.statSync(path.join(dir, f)).isFile()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((f) => path.join(dir, f));
}

// Copyright lines as the package states them; a missing one is reported as such, never guessed.
function copyrightOf(text) {
  // "Copyright 2009 ...", "Copyright (c) Meta", "(c) 2014 ...", but not license-body sentences
  // such as MPL's "(c) under Patent Claims" or EPL's "copyright rights in".
  const lines = text.split('\n').map((l) => l.trim())
    .filter((l) => (/^(Copyright|COPYRIGHT)\s+(\([cC]\)|©|\d|[A-Z])/.test(l) || /^(\([cC]\)|©)\s*\d/.test(l)) && !/copyright (notice|holders?|owner|license)/i.test(l));
  return [...new Set(lines)];
}

// ---------- npm ----------

// pnpm also lists the dev dependencies of workspace packages linked with
// workspace:* (common's typescript); they are build tools and never shipped.
const NOT_SHIPPED = /^(typescript|@typescript\/.+)$/;

function npmPackages(filter) {
  const out = run('pnpm', ['--filter', filter, 'licenses', 'list', '--prod', '--json']).trim();
  if (!out.startsWith('{')) return []; // "No licenses in packages found"
  const pkgs = [];
  for (const [license, list] of Object.entries(JSON.parse(out))) {
    for (const p of list) {
      if (NOT_SHIPPED.test(p.name)) continue;
      p.versions.forEach((version, i) => pkgs.push({ name: p.name, version, license, homepage: p.homepage, dir: p.paths[i] }));
    }
  }
  return pkgs;
}

const npm = new Map();
const npmUsers = new Map();
for (const [label, filter] of [['backend', '@ts6/backend'], ['frontend', '@ts6/frontend'], ['common', '@ts6/common']]) {
  for (const p of npmPackages(filter)) {
    const key = `${p.name}@${p.version}`;
    npm.set(key, p);
    npmUsers.set(key, [...(npmUsers.get(key) ?? []), label]);
  }
}

// ---------- Go ----------

const sidecar = path.join(root, 'packages', 'sidecar');
const goMods = run('go', ['list', '-deps', '-f', '{{with .Module}}{{if not .Main}}{{.Path}}\t{{.Version}}\t{{.Dir}}{{end}}{{end}}', './...'], sidecar)
  .split('\n').filter(Boolean).map((l) => l.split('\t'));
const goModules = [...new Map(goMods.map(([name, version, dir]) => [name, { name, version, dir }])).values()];

function goLicense(text) {
  if (/Permission is hereby granted, free of charge/.test(text)) return 'MIT';
  if (/Redistribution and use in source and binary forms/.test(text) && /Neither the name/.test(text)) return 'BSD-3-Clause';
  if (/Apache License\s+Version 2\.0/.test(text)) return 'Apache-2.0';
  return null;
}
for (const m of goModules) {
  m.licenseFiles = filesIn(m.dir, LICENSE_FILE);
  const text = m.licenseFiles.map(readText).join('\n\n');
  m.license = goLicense(text);
  if (!m.license) throw new Error(`Unknown license in Go module ${m.name} ${m.version} - add it to goLicense() after checking it`);
  m.homepage = `https://${m.name.replace(/^golang\.org\/x\//, 'go.googlesource.com/')}`;
}
const goRoot = run('go', ['env', 'GOROOT']).trim();
goModules.push({ name: 'Go standard library and runtime', version: run('go', ['env', 'GOVERSION']).trim(), license: 'BSD-3-Clause', homepage: 'https://go.dev', licenseFiles: filesIn(goRoot, LICENSE_FILE) });
goModules.sort(byName);

// ---------- license texts ----------

// One text per license expression, from the first package that ships one;
// the copyright lines are listed per package instead.
const texts = new Map();
const addText = (license, files) => {
  if (texts.has(license) || files.length === 0) return;
  const body = files.map(readText).join('\n\n').split('\n').filter((l) => !copyrightOf(l.trim()).length).join('\n').trim();
  texts.set(license, body);
};

function describe(p) {
  const files = p.licenseFiles ?? filesIn(p.dir, LICENSE_FILE);
  const all = files.map(readText).join('\n');
  addText(p.license, files);
  const notices = filesIn(p.dir, NOTICE_FILE).map(readText).filter(Boolean);
  return { copyright: copyrightOf(all), hasFile: files.length > 0, notices };
}

const md = [];
const line = (s = '') => md.push(s);
const entry = (p, extra = '') => {
  const d = describe(p);
  line(`- **${p.name}** ${p.version} - ${p.license}${p.homepage ? ` - ${p.homepage}` : ''}${extra}`);
  if (d.copyright.length) d.copyright.forEach((c) => line(`  - ${c}`));
  else line(d.hasFile ? '  - No copyright line in the license file.' : '  - The package ships no license file.');
  return d;
};

// ---------- document ----------

line('# Third-party notices');
line();
line('<!-- Generated by scripts/third-party-notices.mjs - do not edit by hand. Regenerate with `pnpm notices` (see the script\'s header). -->');
line();
line('TS6 Orbit is licensed under the GNU General Public License v3.0 ([LICENSE](LICENSE)); where the project comes from and the MIT terms that still apply to the code of the original project are in [NOTICE](NOTICE). This file lists the third-party software and data in this repository and in the builds made from it: source code derived from other projects, the JavaScript packages shipped in the backend and in the web interface bundle, the Go modules compiled into the sidecar, data sources, and the components the Dockerfiles install. Each license text is given once in the appendix.');
line();

line('## Bundled or derived source code');
line();
line('- **TSLib** (part of TS3AudioBot) - OSL-3.0 - https://github.com/Splamy/TS3AudioBot/tree/master/TSLib');
line('  - Copyright (C) 2017 TSLib contributors');
line('  - Derived from it, and licensed under OSL-3.0 instead of GPL-3.0 (each file says which parts):');
for (const f of ['quicklz.ts', 'license.ts', 'identity.ts', 'crypto.ts']) line(`    - packages/backend/src/voice/tslib/${f}`);
line('- **ts6-manager** by clusterzx, and the video pre-download from the forks by uniskela and uniplayer1 - MIT - see [NOTICE](NOTICE)');
line();
const osl = path.join(root, 'scripts', 'OSL-3.0.txt');
texts.set('OSL-3.0', readText(osl));

line('## JavaScript packages');
line();
line(`Production dependencies of the backend and of the web interface, including indirect ones (${npm.size} package versions). Development-only packages are not shipped and not listed. The fonts are among them (packages \`@fontsource*\`, SIL Open Font License 1.1).`);
line();
const npmNotices = [];
for (const p of [...npm.values()].sort(byName)) {
  const d = entry(p, ` (${npmUsers.get(`${p.name}@${p.version}`).join(', ')})`);
  if (d.notices.length) npmNotices.push({ p, notices: d.notices });
}
line();

line('## Go modules (sidecar)');
line();
line(`Modules compiled into the sidecar binary (${goModules.length - 1} modules plus the Go standard library), also in the prebuilt binaries under \`bin/\`.`);
line();
for (const m of goModules) entry(m);
line();

line('## Data sources');
line();
line('Nothing of these is bundled; the database files are downloaded or uploaded by the administrator at runtime.');
line();
line('- **DB-IP Lite** (IP to country/city) - CC-BY-4.0 - https://db-ip.com - downloaded from download.db-ip.com when an administrator chooses it; the interface shows the required attribution.');
line('- **MaxMind GeoLite** - MaxMind GeoLite End User License Agreement - https://www.maxmind.com - only when an administrator uploads such a database file.');
line('- **TeamSpeak client version signatures** in packages/backend/src/voice/tslib/client.ts - read from a real client, or taken from ReSpeak/tsdeclarations (Apache-2.0) - https://github.com/ReSpeak/tsdeclarations');
line('- **ServerQuery command catalog** in packages/frontend/src/data/serverquery-catalog.ts - facts read from the documentation shipped with the TeamSpeak 6 server (command and parameter names, value ranges, permissions); it contains no documentation text.');
line();

line('## Runtime components installed by the Dockerfiles');
line();
line('The Docker images are built by whoever runs the project; no images are published. Their base images and packages come with their own license files inside the image.');
line();
for (const [name, license, url] of [
  ['Node.js (node:24-trixie-slim, node:24-slim)', 'MIT', 'https://nodejs.org'],
  ['Debian 13 "trixie" base system (debian:trixie-slim and the Node/Go images)', 'various free licenses, see /usr/share/doc/*/copyright in the image', 'https://www.debian.org'],
  ['FFmpeg (Debian package, backend and sidecar)', 'GPL-2.0-or-later (as built by Debian)', 'https://ffmpeg.org'],
  ['Python 3 and pip (Debian packages, backend)', 'PSF-2.0 / MIT', 'https://www.python.org'],
  ['yt-dlp (pip, backend)', 'Unlicense', 'https://github.com/yt-dlp/yt-dlp'],
  ['Deno (deno.land install script, backend)', 'MIT', 'https://deno.com'],
  ['OpenSSL (Debian package, backend)', 'Apache-2.0', 'https://www.openssl.org'],
  ['DejaVu fonts (fonts-dejavu-core, sidecar)', 'Bitstream Vera Fonts license and public domain', 'https://dejavu-fonts.github.io'],
  ['Go toolchain (golang:1.26-trixie, build stage only)', 'BSD-3-Clause', 'https://go.dev'],
  ['nginx (nginx:alpine, frontend)', 'BSD-2-Clause', 'https://nginx.org'],
  ['Alpine Linux base system (nginx:alpine)', 'various free licenses', 'https://alpinelinux.org'],
]) line(`- **${name}** - ${license} - ${url}`);
line();

if (npmNotices.length) {
  line('## NOTICE files of the packages above');
  line();
  for (const { p, notices } of npmNotices) {
    line(`### ${p.name} ${p.version}`);
    line();
    line('```');
    notices.forEach((n) => line(n));
    line('```');
    line();
  }
}

// Every license named above needs its text in the appendix.
const named = new Set([...npm.values(), ...goModules].map((p) => p.license));
// An expression like "MIT AND ISC" is covered by the texts of its parts.
const partsOf = (l) => l.replace(/[()]/g, '').split(/(?<!\s)\s+(?:AND|OR)\s+/i);
const missing = [...named].filter((l) => !texts.has(l) && !partsOf(l).every((id) => texts.has(id)));
if (missing.length) throw new Error(`No license text found for: ${missing.join(', ')} - add one under scripts/ like OSL-3.0.txt`);

line('## Appendix: license texts');
line();
line('Each text once; the copyright lines of each package are listed with the package above.');
line();
for (const [license, text] of [...texts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  line(`### ${license}`);
  line();
  line('```');
  line(text.replace(/```/g, '\'\'\''));
  line('```');
  line();
}

fs.writeFileSync(OUT, md.join('\n').trimEnd() + '\n');
console.log(`Wrote ${path.relative(root, OUT)}: ${npm.size} npm package versions, ${goModules.length - 1} Go modules, ${texts.size} license texts`);
