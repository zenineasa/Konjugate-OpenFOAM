/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

// The suite against OpenFOAM itself, on a computer that has it (CI has not: its tests use a stand-in). The heated bend sample, read and
// built by the suite's own importer in Konjugate's importer worker, resolved as the desktop resolves a plugin node and run by Konjugate's
// engine, with an inlet temperature that rises 2 K a window and the coupled wall held at 350 K, gives the heat flow from the wall (and
// the outlet's temperature, which the slow flow does not change in the run) after each window. The same case run alone by OpenFOAM, its
// inlet given the same history as a table and the same quantities taken by OpenFOAM's own function objects (wallHeatFlux and
// surfaceFieldValue), must give the same numbers: the run is deterministic, so they differ only by the digits externalCoupled writes.
// A third run, alone with the inlet held, shows that the inlet's history moves the heat flow far more than that, so the check would see
// a window's inputs landing on the wrong time steps.
//
//   node scripts/realCheck.mjs
//   (OPENFOAM_CHECK_RAMP: the inlet's rise a window in K, 2 by default, 0 to hold it; OPENFOAM_COMMAND: how to run an OpenFOAM line, by default the newest openfoam<version> -c on the PATH; KONJUGATE_ENGINE: the engine,
//   by default the sibling checkout's out/engine/konjugateEngine; PYTHON: the Python the node runs in, by default python3)

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSuite } from './build.mjs';
import { konjugateModule, openfoamRoot } from './konjugatePaths.mjs';

const engine = process.env.KONJUGATE_ENGINE ?? konjugateModule(join('out', 'engine', 'konjugateEngine'));
const python = process.env.PYTHON ?? 'python3';
const core = async (path) => import(pathToFileURL(konjugateModule(path)));
const { installPackageArchive } = await core('src/packageArchive.mjs');
const { readFolderRole, runImporter, findPrograms } = await core('src/launcherHost.mjs');
const { resolveInstalledPlugins } = await core('src/pluginResolver.mjs');
const { encodeProjectFile } = await core('src/projectFile.mjs');
const { decodeResultFile } = await core('src/engineProtocol.mjs');
const { version } = JSON.parse(await readFile(join(openfoamRoot, 'package.json'), 'utf8'));

function execute(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', reject);
        child.once('exit', (code) => resolve({ code, stdout, stderr }));
    });
}

// The OpenFOAM line runner: as the node finds it, unless OPENFOAM_COMMAND says otherwise.
async function openfoamCommand() {
    if (process.env.OPENFOAM_COMMAND) return process.env.OPENFOAM_COMMAND.split(' ');
    const { programs } = await findPrograms(['openfoam*']);
    const wrapper = programs['openfoam*'].paths.filter((path) => /openfoam\d+$/.test(path)).sort((a, b) => Number(b.match(/\d+$/)[0]) - Number(a.match(/\d+$/)[0]))[0];
    if (!wrapper) throw new Error('No openfoam<version> on the PATH: set OPENFOAM_COMMAND, such as "openfoam2512 -c".');
    return [wrapper, '-c'];
}

const windowSteps = 5;
const deltaT = 0.002;
const window = windowSteps * deltaT;
const windows = 30;
const runUntil = windows * window;
const wallTemperature = 350;
const ramp = Number(process.env.OPENFOAM_CHECK_RAMP ?? 2); // K a window
const inletAt = (index) => 300 + ramp * index; // the inlet's temperature through window `index`, as the ramp gives it at the window's start
const directory = await mkdtemp(join(tmpdir(), 'konjugateOpenfoamReal-'));
try {
    const command = await openfoamCommand();
    await installPackageArchive(await readFile(await buildSuite()), { extension: '.kjp', directory });
    const addonDirectory = join(directory, 'addons', 'konjugate.openfoam', version);
    const manifest = JSON.parse(await readFile(join(addonDirectory, 'addon.json'), 'utf8'));
    const importer = manifest.contributes.importers[0];
    const sample = join(addonDirectory, 'samples', 'squareBend');
    const files = await readFolderRole(sample, importer.files[0]);
    const suite = { packageId: 'konjugate.openfoam', version };
    const read = await runImporter({ addonDirectory, importer, files, options: { stage: 'read' }, suite });
    assert.equal(read.ok, true, JSON.stringify(read.report));
    const inputs = read.data.suggested.inputs.map((input) => ({ ...input, start: input.key === 'wallTemperature' ? wallTemperature : inletAt(0) }));
    const outputs = read.data.suggested.outputs.filter((output) => output.chosen !== false || output.kind === 'window');
    const built = await runImporter({ addonDirectory, importer, files, options: { name: 'Heated bend', inputs, outputs, run: { windowSteps, runUntil, openfoam: command.join(' ') } }, suite });
    assert.equal(built.ok, true, JSON.stringify(built.report));

    // The inlet's input node ramps 200 K/s, so the node reads 300 + 2k K at window k's start and holds it through the window.
    const document = built.document;
    const inletNode = document.nodes.find((node) => node.states[0]?.symbol === 'inletTemperature');
    const inletState = inletNode.states[0];
    inletNode.sourceTerms = [{ id: 9001, state: 'inletTemperature', expression: String(ramp / window), expressionModel: { latex: String(ramp / window), bindings: [], output: { stateId: inletState.id }, mathJson: ramp / window } }];
    delete inletState.kind;

    // As the desktop runs it: the plugin node resolved to its program's file, the component block (the host's) taken off.
    const { component: _ports, ...model } = JSON.parse(await resolveInstalledPlugins(document, { pluginDirectory: directory, projectDirectory: directory }));
    const projectPath = join(directory, 'heatedBend.kjt');
    await writeFile(projectPath, await encodeProjectFile(JSON.stringify({ ...model, metadata: { units: 'SI' }, sharedParameters: [] })));
    const configuration = join(directory, 'run.json');
    await writeFile(configuration, JSON.stringify({ name: 'realCheck', targetTime: runUntil, globalTimeStep: window, outputInterval: window, providers: { python: { sdkPath: konjugateModule(join('engine', 'sdk', 'python')), interpreter: python } } }));
    let started = Date.now();
    const run = await execute(engine, ['run', projectPath, '--configuration', configuration, '--output', join(directory, 'heatedBend.bin')]);
    if (run.code !== 0) {
        const reportPath = join(directory, 'validation.json');
        await execute(engine, ['validate', projectPath, '--report', reportPath]);
        assert.fail(`${run.stdout}\n${run.stderr}\n${await readFile(reportPath, 'utf8').catch(() => '')}`);
    }
    const konjugateSeconds = (Date.now() - started) / 1000;
    const result = decodeResultFile(await readFile(join(directory, 'heatedBend.bin')));
    const openfoamNode = model.nodes.find((node) => node.implementation);
    const stateOf = (key) => openfoamNode.implementation.outputs.find((output) => output.key === key).stateId;
    const series = (key) => result.samples.slice(1).map((sample) => sample.states.find((item) => item.stateId === stateOf(key)).value);
    const konjugate = { times: result.samples.slice(1).map((sample) => sample.time), outlet: series('outletTemperature'), heatFlow: series('wallHeatFlow'), windowSeconds: series('windowSeconds') };
    const inletSeen = result.samples.slice(0, -1).map((sample) => sample.states.find((item) => item.stateId === inletState.id).value);
    assert.deepEqual(inletSeen.map((value) => Number(value.toFixed(9))), Array.from({ length: windows }, (_, index) => inletAt(index)), 'The inlet ramps 2 K a window.');
    assert.equal(result.plugins?.[0]?.pluginId, 'konjugate.openfoam', 'The result names the plugin program it ran.');

    // OpenFOAM alone: the inlet's history as a table, steps in it just after each window's start, and its own function objects.
    async function runAlone(name, inletOf) {
        const alone = join(directory, name);
        await cp(sample, alone, { recursive: true });
        const table = Array.from({ length: windows }, (_, index) => `(${index * window + 1e-9} ${inletOf(index)}) (${(index + 1) * window} ${inletOf(index)})`).join(' ');
        const fieldPath = join(alone, '0', 'T');
        let field = await readFile(fieldPath, 'utf8');
        field = field.replace(/(\binlet\s*\{)[^}]*\}/, `$1\n        type            uniformFixedValue;\n        uniformValue    table ((0 ${inletOf(0)}) ${table});\n        value           uniform ${inletOf(0)};\n    }`);
        field = field.replace(/(inletWalls\s*\{[^}]*?refValue\s+)uniform [\d.e+-]+/, `$1uniform ${wallTemperature}`).replace(/(inletWalls\s*\{[^}]*?\n\s*value\s+)uniform [\d.e+-]+/, `$1uniform ${wallTemperature}`);
        await writeFile(fieldPath, field);
        const controlPath = join(alone, 'system', 'controlDict');
        const control = (await readFile(controlPath, 'utf8'))
            .replace(/endTime\s+[^;]+;/, `endTime         ${runUntil};`)
            .replace(/functions\s*\{/, `functions\n{\n    outletAverage\n    {\n        type            surfaceFieldValue;\n        libs            (fieldFunctionObjects);\n        regionType      patch;\n        name            outlet;\n        operation       areaAverage;\n        fields          (T);\n        writeFields     false;\n        writeControl    timeStep;\n        writeInterval   1;\n        log             false;\n    }\n    wallHeat\n    {\n        type            wallHeatFlux;\n        libs            (fieldFunctionObjects);\n        patches         (inletWalls);\n        writeFields     false;\n        writeControl    timeStep;\n        writeInterval   1;\n        log             false;\n    }`);
        await writeFile(controlPath, control);
        const begun = Date.now();
        const reference = await execute(command[0], [...command.slice(1), 'rhoPimpleFoam > log.rhoPimpleFoam 2>&1'], { cwd: alone });
        assert.equal(reference.code, 0, `${reference.stdout}\n${reference.stderr}\n${await readFile(join(alone, 'log.rhoPimpleFoam'), 'utf8').catch(() => '')}`);
        const seconds = (Date.now() - begun) / 1000;
        const table0 = async (folderName) => {
            const folder = join(alone, 'postProcessing', folderName, '0');
            const file = (await readdir(folder)).find((entry) => entry.endsWith('.dat'));
            return (await readFile(join(folder, file), 'utf8')).split('\n').filter((line) => line.trim() && !line.startsWith('#')).map((line) => line.trim().split(/\s+/));
        };
        // Each window's end, from tables written at every time step.
        const atWindowEnds = (rows) => rows.filter(([time]) => Math.abs(time / window - Math.round(time / window)) < 1e-6);
        const outletRows = atWindowEnds((await table0('outletAverage')).map(([time, value]) => [Number(time), Number(value)]));
        const heatRows = atWindowEnds((await table0('wallHeat')).map((row) => [Number(row[0]), Number(row[4])]));
        assert.deepEqual(heatRows.map(([time]) => time), outletRows.map(([time]) => time));
        return { times: outletRows.map(([time]) => time), outlet: outletRows.map(([, value]) => value), heatFlow: heatRows.map(([, value]) => value), seconds };
    }
    const openfoam = await runAlone('alone', inletAt);
    const aloneSeconds = openfoam.seconds;
    // The same with the inlet held at its start: how much the inlet's history moves the outputs, which the check must resolve.
    const held = await runAlone('held', () => inletAt(0));

    console.log('window end (s) | outlet K: Konjugate, OpenFOAM alone | heat flow W: Konjugate, OpenFOAM alone | window s');
    konjugate.times.forEach((time, index) => console.log(`${time.toFixed(3)} | ${konjugate.outlet[index].toFixed(6)}, ${openfoam.outlet[index]?.toFixed(6)} | ${konjugate.heatFlow[index].toFixed(4)}, ${openfoam.heatFlow[index]?.toFixed(4)} | ${konjugate.windowSeconds[index].toFixed(2)}`));
    console.log(`Konjugate's run took ${konjugateSeconds.toFixed(1)} s; OpenFOAM alone ${aloneSeconds.toFixed(1)} s.`);
    assert.equal(openfoam.times.length, windows, `OpenFOAM alone wrote ${openfoam.times.length} windows.`);
    konjugate.times.forEach((time, index) => {
        assert.ok(Math.abs(time - openfoam.times[index]) < 1e-9, `window ${index + 1} ends at ${time} and ${openfoam.times[index]}`);
        const outletGap = Math.abs(konjugate.outlet[index] - openfoam.outlet[index]);
        const heatGap = Math.abs(konjugate.heatFlow[index] - openfoam.heatFlow[index]);
        assert.ok(outletGap <= 1e-3, `window ${index + 1}'s outlet: ${konjugate.outlet[index]} and ${openfoam.outlet[index]}`);
        assert.ok(heatGap <= 1e-3 * Math.abs(openfoam.heatFlow[index]) + 1e-6, `window ${index + 1}'s heat flow: ${konjugate.heatFlow[index]} and ${openfoam.heatFlow[index]}`);
    });
    const largest = (a, b) => Math.max(...a.map((value, index) => Math.abs(value - b[index])));
    const difference = largest(konjugate.heatFlow, openfoam.heatFlow);
    const historyEffect = largest(held.heatFlow, openfoam.heatFlow);
    console.log(`Largest difference: outlet ${largest(konjugate.outlet, openfoam.outlet).toExponential(2)} K, heat flow ${difference.toExponential(2)} W; the inlet's history moves the heat flow by up to ${historyEffect.toExponential(2)} W.`);
    if (ramp) assert.ok(historyEffect >= 100 * difference, 'The check resolves the inlet\'s history: it moves the heat flow far more than Konjugate and OpenFOAM alone differ.');
    console.log('The suite\'s model, run by Konjugate\'s engine, gives what OpenFOAM gives alone.');
} finally {
    await rm(directory, { recursive: true, force: true });
}
