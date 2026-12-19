import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';

export const browserAvailable = existsSync(process.env.NAUCTO_CHROMIUM || chromium.executablePath());
export const toolAvailable = (name: string) => spawnSync(name, ['-version'], { stdio: 'ignore' }).status === 0;
