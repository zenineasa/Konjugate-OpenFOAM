/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultUserData, konjugateModule, openfoamRoot } from './konjugatePaths.mjs';

const { installPackageArchive } = await import(pathToFileURL(konjugateModule('src/packageArchive.mjs')));

// Installs the built suite into <userData>/packages with the same code path the app uses.
// Usage: node scripts/installDev.mjs [userDataDirectory]
export async function installBuiltPackages(userData = defaultUserData()) {
    const outputDirectory = join(openfoamRoot, 'out');
    const installed = [];
    for (const name of await readdir(outputDirectory)) {
        if (!name.endsWith('.kjp')) continue;
        installed.push(await installPackageArchive(await readFile(join(outputDirectory, name)), { extension: '.kjp', directory: join(userData, 'packages'), overwrite: true }));
        console.log(`Installed ${name} into ${join(userData, 'packages')}`);
    }
    return installed;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await installBuiltPackages(process.argv[2]);
