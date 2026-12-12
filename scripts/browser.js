// Launches headless Chromium, discovering private shared libraries that the
// container lacks (Debian bookworm, no root). Set PW_LIBS to override.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';

function candidateLibDirs() {
  const dirs = [];
  if (process.env.PW_LIBS) dirs.push(...process.env.PW_LIBS.split(':'));
  // A local extraction of package debs: <dir>/usr/lib/<arch> and <dir>/lib/<arch>.
  const roots = [
    path.join(os.tmpdir(), 'debs', 'root'),
    path.join(process.cwd(), '.browser-libs'),
  ];
  for (const root of roots) {
    for (const lib of ['usr/lib/aarch64-linux-gnu', 'lib/aarch64-linux-gnu', 'usr/lib/x86_64-linux-gnu', 'lib/x86_64-linux-gnu', 'usr/lib/aarch64-linux-gnu/nss']) {
      const p = path.join(root, lib);
      if (fs.existsSync(p)) dirs.push(p);
    }
  }
  return dirs;
}

export async function launchChromium(extra = {}) {
  const libs = candidateLibDirs();
  const env = { ...process.env };
  if (libs.length) env.LD_LIBRARY_PATH = libs.join(':');
  return chromium.launch({ args: ['--no-sandbox'], env, ...extra });
}
