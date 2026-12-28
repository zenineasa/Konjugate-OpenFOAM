/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

// Builds the OpenFOAM suite, out/konjugate.openfoam-<version>.kjp: the plugin (packages/engine, the node program) and the launcher that drives
// it (packages/toolbox, the OpenFOAM window), as one package installed, switched on, updated and removed together (Konjugate's
// docs/pluginDevelopment.md, Suites). Both halves take the suite's id and package.json's version, so they can never drift apart.

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { konjugateModule, openfoamRoot } from './konjugatePaths.mjs';

const { createPackageArchive } = await import(pathToFileURL(konjugateModule('src/packageArchive.mjs')));

const suiteId = 'konjugate.openfoam';
const outputDirectory = join(openfoamRoot, 'out');

// package.json is the single source of the version, so release tags always match the package, and of the lowest Konjugate it has been
// tested on (see Konjugate's docs/packageDevelopment.md, Compatibility). It is required: a package that forgets it would silently claim to
// run on any Konjugate.
const { version, minimumKonjugateVersion } = JSON.parse(await readFile(join(openfoamRoot, 'package.json'), 'utf8'));
if (!minimumKonjugateVersion) throw new Error('package.json must declare minimumKonjugateVersion, the lowest Konjugate this package has been tested on.');

// Every file of a folder, by its path inside it, except the manifest and what Python leaves behind.
async function collect(directory, prefix = '', found = {}) {
    for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.name === '__pycache__' || entry.name === '.DS_Store') continue;
        if (entry.isDirectory()) await collect(directory, relative, found);
        else found[relative] = await readFile(join(directory, relative));
    }
    return found;
}

export async function buildSuite() {
    const plugin = { ...JSON.parse(await readFile(join(openfoamRoot, 'packages', 'engine', 'plugin.json'), 'utf8')), pluginId: suiteId, version };
    const addon = { ...JSON.parse(await readFile(join(openfoamRoot, 'packages', 'toolbox', 'addon.json'), 'utf8')), addonId: suiteId, version };
    const files = { LICENSE: await readFile(join(openfoamRoot, 'LICENSE')) };
    for (const [path, bytes] of Object.entries(await collect(join(openfoamRoot, 'packages', 'engine')))) if (path !== 'plugin.json') files[`plugin/${path}`] = bytes;
    for (const [path, bytes] of Object.entries(await collect(join(openfoamRoot, 'packages', 'toolbox')))) if (path !== 'addon.json') files[`addon/${path}`] = bytes;
    const archive = createPackageArchive({
        packageManifest: {
            format: 'konjugate-package', formatVersion: 1, packageType: 'suite',
            packageId: suiteId, name: 'OpenFOAM', version, minimumKonjugateVersion,
            contents: { plugin: 'plugin/plugin.json', addon: 'addon/addon.json' }
        },
        contributionManifest: { plugin, addon },
        files
    });
    await mkdir(outputDirectory, { recursive: true });
    const target = join(outputDirectory, `${suiteId}-${version}.kjp`);
    await writeFile(target, archive);
    return target;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) console.log(`Built ${await buildSuite()}`);
