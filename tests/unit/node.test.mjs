/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

// The OpenFOAM node program (packages/engine/openfoamNode.py), driven as Konjugate's Python worker drives it (tests/drive.py), against the
// stand-in for OpenFOAM (tests/standIn/fakeOpenfoam.py), since CI has no OpenFOAM: its ports follow its settings, each global step is one
// window of the case's time steps with the inputs then, it refuses what it cannot run by name, a solver that stops on an error is reported
// in its own words with its run folder kept, it decomposes and runs in parallel, makes a mesh that is missing, and ends the solver with
// writeNow. scripts/realCheck.mjs runs it against OpenFOAM itself.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { konjugateModule, openfoamRoot } from '../../scripts/konjugatePaths.mjs';

const python = process.env.PYTHON ?? 'python3';
const program = join(openfoamRoot, 'packages', 'engine', 'openfoamNode.py');
const sample = join(openfoamRoot, 'packages', 'toolbox', 'samples', 'squareBend');
const fake = `${python} ${join(openfoamRoot, 'tests', 'standIn', 'fakeOpenfoam.py')}`;

// The stand-in's physics (fakeOpenfoam.py): theta relaxes towards the mean of the values set, exactly over each 0.002 s time step.
const relaxed = (theta, target, steps) => target + (theta - target) * Math.exp(-steps * 0.002 / 0.05);
const close = (actual, expected, what) => assert.ok(Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), `${what}: ${actual}, not ${expected}`);

async function caseCopy(t, change) {
    const directory = await mkdtemp(join(tmpdir(), 'konjugateOpenfoamCase-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const folder = join(directory, 'squareBend');
    await cp(sample, folder, { recursive: true });
    if (change) await change(folder);
    return folder;
}

async function drive(t, script, { folder, environment = {} } = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'konjugateOpenfoam-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const scriptPath = join(directory, 'script.json');
    await writeFile(scriptPath, JSON.stringify({ ...script, settings: { case: folder ?? sample, openfoam: fake, ...script.settings } }));
    const recordPath = join(directory, 'record.jsonl');
    const run = spawnSync(python, [join(openfoamRoot, 'tests', 'drive.py'), program, scriptPath], {
        encoding: 'utf8', cwd: directory, timeout: 120000,
        env: { ...process.env, PYTHONPATH: konjugateModule(join('engine', 'sdk', 'python')), FAKE_OPENFOAM_RECORD: recordPath, ...environment }
    });
    assert.equal(run.status, 0, run.stderr);
    const answer = JSON.parse(run.stdout);
    if (answer.runFolderKept) t.after(() => rm(answer.runFolder, { recursive: true, force: true }));
    answer.record = await readFile(recordPath, 'utf8').then((text) => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)), () => []);
    return answer;
}

const coupled = { inputs: 'inletTemperature = inlet T; wallTemperature = coupleGroup T', outputs: 'outletTemperature = outlet T value average\nheatFlow = coupleGroup T qDot total\nhottest = coupleGroup T Twall maximum' };
const step = (time, inputs, size = 0.01) => ({ time, step: size, inputs });

test('its ports follow its settings, each with its unit, and the window\'s seconds when asked; it declines checkpoints', async (t) => {
    const answer = await drive(t, { describeOnly: true, settings: { ...coupled, outputs: `${coupled.outputs}\nflux = coupleGroup T qDot average\ninletGradient = inlet T snGrad average * 2 K/mm\ntook = window seconds` } });
    assert.equal(answer.error, undefined);
    assert.deepEqual(answer.inputs, [['inletTemperature', 'K'], ['wallTemperature', 'K']]);
    assert.deepEqual(answer.outputs, [['outletTemperature', 'K'], ['heatFlow', 'W'], ['hottest', 'K'], ['flux', 'W/m2'], ['inletGradient', 'K/mm'], ['took', 's']]);
    assert.deepEqual((await drive(t, { describeOnly: true, settings: coupled })).outputs.map(([key]) => key), ['outletTemperature', 'heatFlow', 'hottest'], 'Not asked, no seconds.');
    assert.equal(answer.checkpoints, false);
    for (const [settings, message] of [
        [{ inputs: 'a = inlet', outputs: coupled.outputs }, /write an input as "name = <patch or group> <field>"/],
        [{ inputs: '', outputs: 'a = outlet T value mean' }, /average, total, minimum or maximum/],
        [{ inputs: '', outputs: '' }, /name at least one output/],
        [{ inputs: 'a = inlet T; b = inlet T', outputs: coupled.outputs }, /T on inlet is set by two inputs/],
        [{ inputs: '', outputs: 'took = window seconds' }, /name at least one output/],
        [{ inputs: '', outputs: 'took = outlet T value average; took = window seconds' }, /"took" is named twice/]
    ]) assert.match((await drive(t, { describeOnly: true, settings })).error, message);
});

test('each global step is one window of the case\'s time steps with the inputs then, and the solver ends with writeNow', async (t) => {
    const steps = [step(0, { inletTemperature: 300, wallTemperature: 350 }), step(0.01, { inletTemperature: 310, wallTemperature: 350 }), step(0.02, { inletTemperature: 310, wallTemperature: 360 })];
    const answer = await drive(t, { steps, settings: { ...coupled, outputs: `${coupled.outputs}\nwindowSeconds = window seconds` } });
    assert.equal(answer.error, undefined, answer.error);
    let theta = 300;
    answer.steps.forEach((outputs, index) => {
        const { inletTemperature, wallTemperature } = steps[index].inputs;
        theta = relaxed(theta, (inletTemperature + wallTemperature) / 2, 5);
        close(outputs.outletTemperature, theta, `window ${index + 1}'s outlet`);
        close(outputs.heatFlow, 100 * 100 * 0.01 * (wallTemperature - theta), `window ${index + 1}'s heat flow (100 faces of 0.01 m2)`);
        assert.equal(outputs.hottest, wallTemperature);
        assert.ok(outputs.windowSeconds >= 0);
    });
    const windows = answer.record.filter((entry) => entry.event === 'window');
    assert.deepEqual(windows.map((entry) => Number(entry.time.toFixed(9))), [0.01, 0.02, 0.03], 'Five time steps of 0.002 s a window.');
    assert.deepEqual(windows[2].inputs, { 'inlet/T': 310, 'inletWalls/T': 360 }, 'The group sets each patch in it.');
    assert.ok(answer.record.some((entry) => entry.event === 'end'), 'writeNow ended the solver.');
    assert.equal(answer.solverEnded, true);
    assert.equal(answer.solverExit, 0);
    assert.equal(answer.runFolderKept, false, 'The run folder is removed when the run ends.');
    const kept = await drive(t, { steps: steps.slice(0, 1), settings: { ...coupled, keepRuns: 'yes' } });
    assert.equal(kept.runFolderKept, true, 'keepRuns keeps it.');
    const coupling = await readFile(join(kept.runFolder, 'system', 'konjugateCoupling'), 'utf8');
    assert.match(coupling, /calcFrequency\s+5;/, 'OpenFOAM couples every five time steps,');
    assert.match(coupling, /timeStart\s+0\.01;/, 'from the end of the first window.');
    // The first window runs before OpenFOAM first reads the inputs, so the start fields are given them.
    const field = await readFile(join(kept.runFolder, '0', 'T'), 'utf8');
    assert.match(field, /\n {4}inletWalls\n {4}\{\n {8}type {12}externalCoupledTemperature;\n {8}refValue uniform 350\.0;\n {8}refGradient uniform 0;\n {8}valueFraction uniform 1;\n {8}value uniform 350\.0;\n[^}]*\n {4}\}\n/);
    assert.match(field, /\n {4}inlet\n {4}\{\n {8}type {12}fixedValue;\n {8}value uniform 300\.0;\n {4}\}\n/);
});

test('with no patch output, only probes, the node still waits for each of OpenFOAM\'s hand-backs, the first while OpenFOAM is still starting', async (t) => {
    const steps = [step(0, { inletTemperature: 300 }), step(0.01, { inletTemperature: 320 }), step(0.02, { inletTemperature: 340 })];
    const probe = 'middle = probe 0.1 0 0.05 T';
    // A solver slow to start, as mpirun and a large mesh are: the stand-in also checks the lock was given before it started.
    const alone = await drive(t, { steps, settings: { inputs: 'inletTemperature = inlet T', outputs: probe } }, { environment: { FAKE_OPENFOAM_START_DELAY: '0.5' } });
    assert.equal(alone.error, undefined, alone.error);
    const beside = await drive(t, { steps, settings: { inputs: 'inletTemperature = inlet T', outputs: `outletTemperature = outlet T value average\n${probe}` } });
    assert.equal(beside.error, undefined, beside.error);
    assert.deepEqual(alone.steps.map((values) => values.middle), beside.steps.map((values) => values.middle), 'Each window\'s probe is the one at its end, as with a patch output to wait for.');
    assert.ok(new Set(alone.steps.map((values) => values.middle)).size === steps.length, 'The probe moves from window to window.');
});

test('a probe gives a field\'s value in the cell at its point at each window\'s end, read from OpenFOAM\'s probes, and what it cannot read is refused by name', async (t) => {
    const steps = [step(0, { inletTemperature: 300, wallTemperature: 350 }), step(0.01, { inletTemperature: 320, wallTemperature: 350 })];
    const outputs = 'outletTemperature = outlet T value average\nmiddle = probe 0.1 0 0.05 T\nscaled = probe -0.2 0.01 0 T * 2 K\nagain = probe 0.1 0 0.05 T';
    const described = await drive(t, { describeOnly: true, settings: { ...coupled, outputs } });
    assert.deepEqual(described.outputs, [['outletTemperature', 'K'], ['middle', 'K'], ['scaled', 'K'], ['again', 'K']]);
    const answer = await drive(t, { steps, settings: { ...coupled, outputs, keepRuns: 'yes' } });
    assert.equal(answer.error, undefined, answer.error);
    let theta = 300;
    answer.steps.forEach((values, index) => {
        const { inletTemperature, wallTemperature } = steps[index].inputs;
        theta = relaxed(theta, (inletTemperature + wallTemperature) / 2, 5);
        close(values.middle, theta, `window ${index + 1}'s probe, at the window's end`);
        close(values.scaled, 2 * theta, `window ${index + 1}'s scaled probe`);
        assert.equal(values.again, values.middle, 'Two outputs of one point read one probe.');
    });
    const coupling = await readFile(join(answer.runFolder, 'system', 'konjugateCoupling'), 'utf8');
    assert.ok(coupling.indexOf('konjugateProbes') < coupling.indexOf('konjugateCoupling\n{'), 'The probes run before the coupling hands over.');
    assert.match(coupling, /probeLocations\s+\(\(0\.1 0\.0 0\.05\) \(-0\.2 0\.01 0\.0\)\);/, 'Each point once.');
    for (const [settings, message] of [
        [{ ...coupled, outputs: 'a = probe 1 2 T' }, /write a probe as "name = probe <x> <y> <z> <field>"/],
        [{ ...coupled, outputs: 'a = probe 1 2 x T' }, /write a probe as "name = probe <x> <y> <z> <field>"/],
        [{ inputs: '', outputs: 'a = probe 0 0 0 T' }, /at least one patch input or output/],
        [{ ...coupled, outputs: 'a = probe 0 0 0 U' }, /U is a volVectorField; a probe reads a scalar field/],
        [{ ...coupled, outputs: 'a = probe 0 0 0 nope' }, /probe a: the case has no field nope/],
        [{ ...coupled, outputs: 'a = probe 5000 0 0 T' }, /probe a: the point \(5000\.0 0\.0 0\.0\) is outside the mesh/]
    ]) assert.match((await drive(t, { steps: steps.slice(0, 1), settings })).error, message);
});

test('a source heats the case through its fvOptions, rewritten when it changes and read from the window\'s second time step, and a volume output reads a field over all cells or a zone', async (t) => {
    const settings = {
        inputs: 'inletTemperature = inlet T; heating = source bend1 e',
        outputs: 'outletTemperature = outlet T value average\nroom = volume all T average\nwarmest = volume bend1 T maximum\nintegral = volume all T total\ndoubled = volume all T average * 2 K'
    };
    const described = await drive(t, { describeOnly: true, settings });
    assert.deepEqual(described.inputs, [['inletTemperature', 'K'], ['heating', 'W']], 'A source in the energy equation is in watts.');
    assert.deepEqual(described.outputs, [['outletTemperature', 'K'], ['room', 'K'], ['warmest', 'K'], ['integral', ''], ['doubled', 'K']]);
    const folder = await caseCopy(t, async (copy) => {
        // The case's own options are kept beside the node's sources.
        await writeFile(join(copy, 'constant', 'fvOptions'), 'FoamFile { version 2.0; format ascii; class dictionary; object fvOptions; }\nlimitT\n{\n    type limitTemperature;\n    selectionMode all;\n    min 200;\n    max 500;\n}\n');
    });
    const heats = [0, 2000, 2000, 500];
    const steps = heats.map((heating, index) => step(index * 0.01, { inletTemperature: 300, heating }));
    const answer = await drive(t, { steps, settings: { ...settings, keepRuns: 'yes' } }, { folder });
    assert.equal(answer.error, undefined, answer.error);
    // The stand-in's fluid relaxes towards the inlet's 300 K and is heated by the source (fakeOpenfoam.py); OpenFOAM reads the source a window
    // gives at the end of that window's first time step, so its first time step runs on the one before.
    let theta = 300;
    const timeStep = (heat) => { const settled = 300 + heat * 0.05 / 1000; theta = settled + (theta - settled) * Math.exp(-0.002 / 0.05); };
    answer.steps.forEach((values, index) => {
        for (let k = 0; k < 5; k += 1) timeStep(k === 0 && index > 0 ? heats[index - 1] : heats[index]);
        close(values.room, theta, `window ${index + 1}'s room average`);
        close(values.warmest, theta, `window ${index + 1}'s maximum in bend1`);
        close(values.integral, 2 * theta, `window ${index + 1}'s integral (2 m3 in the stand-in)`);
        close(values.doubled, 2 * theta, `window ${index + 1}'s scaled average`);
    });
    assert.deepEqual(answer.record.filter((entry) => entry.event === 'window').map((entry) => entry.heat), heats, 'Each window\'s source was read, however soon after the one before.');
    const control = await readFile(join(answer.runFolder, 'system', 'controlDict'), 'utf8');
    assert.match(control, /runTimeModifiable yes;/);
    assert.match(control, /OptimisationSwitches\n\{\n {4}fileModificationSkew 0;\n\}/, 'OpenFOAM reads a file changed within its usual 5 s skew.');
    const options = await readFile(join(answer.runFolder, 'system', 'fvOptions'), 'utf8');
    assert.match(options, /limitT\n\{\n {4}type limitTemperature;/, 'The case\'s own options are kept.');
    assert.match(options, /konjugateSource_heating\n\{\n {4}type {12}scalarSemiImplicitSource;\n {4}selectionMode {3}cellZone;\n {4}cellZone {8}bend1;\n {4}volumeMode {6}absolute;\n {4}sources\n {4}\{\n {8}e\n {8}\{\n {12}explicit 500\.0;\n {12}implicit 0;/);
    await assert.rejects(readFile(join(answer.runFolder, 'constant', 'fvOptions'), 'utf8'), 'constant/fvOptions, which OpenFOAM would read first, is moved to system/fvOptions.');
    const coupling = await readFile(join(answer.runFolder, 'system', 'konjugateCoupling'), 'utf8');
    assert.ok(coupling.indexOf('konjugateVolume_room') < coupling.indexOf('konjugateCoupling\n{'), 'The volumes run before the coupling hands over.');
    assert.match(coupling, /konjugateVolume_warmest\n\{\n {4}type {12}volFieldValue;\n {4}libs {12}\(fieldFunctionObjects\);\n {4}regionType {6}cellZone;\n {4}name {12}bend1;\n {4}fields {10}\(T\);\n {4}operation {7}max;/);
    const coupledOnly = { inputs: 'inletTemperature = inlet T', outputs: 'outletTemperature = outlet T value average' };
    for (const [changes, message] of [
        [{ inputs: 'heating = source nowhere e; inletTemperature = inlet T' }, /source heating: the mesh has no cell zone named nowhere; it has inlet, outlet, bend1, bend2 \(or say all\)/],
        [{ inputs: 'heating = source all h; inletTemperature = inlet T' }, /source heating: the case has no field h in its start time's folder, 0; its energy field is e/],
        [{ outputs: 'a = volume all U average; b = outlet T value average' }, /volume a: U is a volVectorField; it takes a scalar field/],
        [{ inputs: '', outputs: 'a = volume all T average' }, /at least one patch input or output/],
        [{ inputs: 'heating = source all e', outputs: 'a = volume all T average' }, /at least one patch input or output/],
        [{ outputs: 'a = volume all T median' }, /a volume output is the average, total, minimum or maximum of a field over a cell zone or all cells/],
        [{ inputs: 'a = source all e; b = source all e; inletTemperature = inlet T' }, /e in all is given a source by two inputs/]
    ]) assert.match((await drive(t, { steps: steps.slice(0, 1), settings: { ...coupledOnly, ...changes } })).error, message);
});

test('a patch that takes its condition from a group or a pattern is given the first inputs in an entry of its own, the rest left as they were', async (t) => {
    const folder = await caseCopy(t, async (copy) => {
        const path = join(copy, '0', 'T');
        await writeFile(path, (await readFile(path, 'utf8')).replace(/\binletWalls(\s*\{)/, 'coupleGroup$1'));
    });
    const answer = await drive(t, { steps: [step(0, { inletTemperature: 300, wallTemperature: 340 })], settings: { ...coupled, keepRuns: 'yes' } }, { folder });
    assert.equal(answer.error, undefined, answer.error);
    const field = await readFile(join(answer.runFolder, '0', 'T'), 'utf8');
    assert.match(field, /boundaryField\n\{\n {4}inletWalls\n {4}\{\n {8}type {12}externalCoupledTemperature;\n {8}refValue uniform 340\.0;/, 'A copy of the group\'s entry, as the patch\'s own, first.');
    assert.match(field, /\n {4}coupleGroup\n {4}\{\n {8}type {12}externalCoupledTemperature;\n {8}refValue {8}uniform 250;/, 'The group\'s own entry is left as it was.');
    assert.equal(answer.record.find((entry) => entry.event === 'window').inputs['inletWalls/T'], 340, 'The first window ran with the first inputs.');
});

test('what it cannot run is refused by name: a step not a whole number of time steps, an adjustable time step, a condition no input can set', async (t) => {
    const notWhole = await drive(t, { steps: [step(0, { inletTemperature: 300, wallTemperature: 350 }, 0.003)], settings: coupled });
    assert.match(notWhole.error, /the global step, 0.003 s, is not a whole number of the case's time steps of 0.002 s/);
    const adjusting = await caseCopy(t, async (folder) => {
        const path = join(folder, 'system', 'controlDict');
        await writeFile(path, (await readFile(path, 'utf8')).replace('deltaT          2e-3;', 'deltaT          2e-3;\nadjustTimeStep  yes;'));
    });
    assert.match((await drive(t, { steps: [], settings: coupled }, { folder: adjusting })).error, /the case adjusts its time step/);
    assert.match((await drive(t, { steps: [], settings: { ...coupled, inputs: 'outletTemperature2 = outlet T' } })).error, /input outletTemperature2: T on patch outlet is inletOutlet/);
    assert.match((await drive(t, { steps: [], settings: { ...coupled, inputs: 'g = inlet T gradient' } })).error, /T on patch inlet is fixedValue, which takes a value, not a gradient/);
    assert.match((await drive(t, { steps: [], settings: { ...coupled, inputs: 'x = nowhere T' } })).error, /the mesh has no patch or group named nowhere/);
    assert.match((await drive(t, { steps: [], settings: { ...coupled, inputs: 'x = inlet U' } })).error, /U is a volVectorField/);
});

test('a solver that stops on an error is reported in OpenFOAM\'s words, and its run folder is kept with the log', async (t) => {
    const steps = [0, 0.01, 0.02].map((time) => step(time, { inletTemperature: 300, wallTemperature: 350 }));
    const answer = await drive(t, { steps, settings: coupled }, { environment: { FAKE_OPENFOAM_FATAL_AT: '0.015' } });
    assert.match(answer.error, /^OpenFOAM stopped: Maximum number of iterations exceeded: 100 \(From Foam::scalar Foam::species::thermo::T\(\), in file thermo\.C at line 76\.\) \(the run folder/);
    assert.match(answer.error, /the run folder, with its log, is kept/);
    assert.equal(answer.steps.length, 1, 'The first window came back; the second did not.');
    assert.equal(answer.runFolderKept, true);
    assert.equal(answer.solverEnded, true);
});

test('on several processes it writes the geometry, decomposes the case into as many parts as it runs processes, whatever its dictionary says, and runs the solver under mpirun', async (t) => {
    const answer = await drive(t, { steps: [step(0, { inletTemperature: 300, wallTemperature: 350 })], settings: { ...coupled, processes: 2 } });
    assert.equal(answer.error, undefined, answer.error);
    const programs = answer.record.filter((entry) => entry.arguments).map((entry) => [entry.program, entry.processes]);
    assert.deepEqual(programs, [['createExternalCoupledPatchGeometry', 1], ['createExternalCoupledPatchGeometry', 1], ['createExternalCoupledPatchGeometry', 1], ['decomposePar', 1], ['rhoPimpleFoam', 2]], 'One geometry a group: inlet, coupleGroup and outlet.');
    assert.ok(answer.record.find((entry) => entry.program === 'rhoPimpleFoam' && entry.arguments).arguments.includes('-parallel'));
    close(answer.steps[0].outletTemperature, relaxed(300, 325, 5), 'the outlet');
});

test('a case without a mesh has it made by blockMesh in the run folder, and the case itself is left as it was', async (t) => {
    const folder = await caseCopy(t, async (copy) => {
        await cp(join(copy, 'constant', 'polyMesh', 'boundary'), join(copy, 'system', 'fakeBoundary'));
        await rm(join(copy, 'constant', 'polyMesh'), { recursive: true });
    });
    const answer = await drive(t, { steps: [step(0, { inletTemperature: 300, wallTemperature: 350 })], settings: coupled }, { folder });
    assert.equal(answer.error, undefined, answer.error);
    assert.equal(answer.record[0].program, 'blockMesh');
    await assert.rejects(readFile(join(folder, 'constant', 'polyMesh', 'boundary')), 'The case is not changed.');
});
