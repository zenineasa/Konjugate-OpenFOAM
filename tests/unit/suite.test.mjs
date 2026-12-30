/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

// The suite as Konjugate sees it, with Konjugate's own code (the sibling checkout, scripts/konjugatePaths.mjs): the build is a suite
// Konjugate installs, its plugin's settings and its launcher are declared as Konjugate accepts them, and its importer, run in Konjugate's
// importer worker on the files Konjugate reads from a case folder, offers the case's inputs and outputs and builds a model on the suite's own
// plugin, with ports and a global step that is a whole number of the case's time steps, which Konjugate's check of an importer's model
// accepts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSuite } from '../../scripts/build.mjs';
import { konjugateModule, openfoamRoot } from '../../scripts/konjugatePaths.mjs';

const core = async (path) => import(pathToFileURL(konjugateModule(path)));
const { inspectPackageArchive, installPackageArchive } = await core('src/packageArchive.mjs');
const { readFolderRole, runImporter } = await core('src/launcherHost.mjs');
const { settingDeclarationProblem } = await core('src/nodeProgramSettings.mjs');
const { importedComponentFileName } = await core('src/launcherImport.mjs');
const { validateAddonManifest } = await core('src/addonHost.mjs');
const { version } = JSON.parse(await readFile(join(openfoamRoot, 'package.json'), 'utf8'));

async function installed(t) {
    const directory = await mkdtemp(join(tmpdir(), 'konjugateOpenfoamSuite-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const archive = await readFile(await buildSuite());
    await installPackageArchive(archive, { extension: '.kjp', directory });
    const addonDirectory = join(directory, 'addons', 'konjugate.openfoam', version);
    const manifest = JSON.parse(await readFile(join(addonDirectory, 'addon.json'), 'utf8'));
    const importer = manifest.contributes.importers[0];
    const role = importer.files[0];
    const run = async (folder, options) => runImporter({ addonDirectory, importer, files: await readFolderRole(folder, role), options, suite: { packageId: 'konjugate.openfoam', version } });
    return { directory, addonDirectory, archive, manifest, role, run };
}

const suggestedChoices = (data, run = {}) => ({
    inputs: data.suggested.inputs,
    outputs: data.suggested.outputs.filter((output) => output.chosen !== false),
    run: { windowSteps: 5, runUntil: 0.5, ...run }
});

test('the build is one suite Konjugate installs, its halves at its version, with the node program, the window and the samples, the GPL one in its own folder', async (t) => {
    const { directory, archive, manifest } = await installed(t);
    const inspected = inspectPackageArchive(archive, { extension: '.kjp' });
    assert.equal(inspected.packageManifest.packageType, 'suite');
    assert.equal(inspected.packageManifest.packageId, 'konjugate.openfoam');
    assert.equal(inspected.packageManifest.version, version);
    for (const path of ['plugin/openfoamNode.py', 'plugin/foamDictionary.py', 'addon/index.html', 'addon/openfoam.mjs', 'addon/importers/case.mjs', 'addon/importers/foamCase.mjs', 'addon/help/gettingStarted.html', 'addon/samples/squareBend/system/controlDict', 'addon/samples/squareBend/constant/polyMesh/boundary', 'addon/samples/squareBend/COPYING', 'addon/samples/squareBend/README', 'addon/samples/convectionLoop/system/blockMeshDict', 'addon/samples/convectionLoop/system/controlDict', 'addon/samples/convectionLoop/0/T', 'addon/samples/convectionLoop/README', 'addon/samples/ventilatedRoom/system/blockMeshDict', 'addon/samples/ventilatedRoom/0/T', 'addon/samples/ventilatedRoom/README', 'LICENSE']) {
        assert.ok(inspected.files[path], `${path} is in the suite.`);
    }
    assert.ok(!Object.keys(inspected.files).some((path) => path.includes('__pycache__')));
    const plugin = JSON.parse(await readFile(join(directory, 'plugins', 'konjugate.openfoam', version, 'plugin.json'), 'utf8'));
    assert.equal(plugin.version, version);
    assert.equal(settingDeclarationProblem(plugin.contributes[0]), null);
    assert.deepEqual(manifest.requires, ['pythonCheck', 'programCheck', 'folderInputs', 'namedSamples']);
    assert.doesNotThrow(() => validateAddonManifest(manifest));
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'addons', 'konjugate.openfoam', version, 'package.json'), 'utf8')).suite, { packageId: 'konjugate.openfoam', version });
});

test('the window offers the samples the suite ships by name, and each is a case folder the importer reads', async (t) => {
    const { addonDirectory, run } = await installed(t);
    const manifest = JSON.parse(await readFile(join(addonDirectory, 'addon.json'), 'utf8'));
    assert.ok(manifest.requires.includes('namedSamples'));
    const samples = manifest.contributes.importers[0].samples;
    assert.deepEqual(samples.map((sample) => [sample.sampleId, sample.label, sample.files.case]), [['squareBend', 'Heated bend', 'samples/squareBend'], ['convectionLoop', 'Convection loop', 'samples/convectionLoop'], ['ventilatedRoom', 'Ventilated room', 'samples/ventilatedRoom']]);
    assert.match(samples[0].description, /GPL/, 'It says the sample is under the GPL.');
    assert.match(samples[1].description, /Mozilla Public License/);
    assert.match(samples[2].description, /Mozilla Public License/);
    for (const sample of samples) assert.equal((await run(join(addonDirectory, sample.files.case), { stage: 'read' })).ok, true, sample.sampleId);
});

test('a case\'s own probes are offered as outputs at their points, and a wall heated by a fixed gradient as a gradient in', async (t) => {
    const { addonDirectory, run } = await installed(t);
    const folder = join(addonDirectory, 'samples', 'convectionLoop');
    const read = await run(folder, { stage: 'read' });
    assert.equal(read.ok, true, JSON.stringify(read.report));
    const { foamCase, suggested, choices } = read.data;
    assert.equal(foamCase.application, 'buoyantPimpleFoam');
    assert.equal(foamCase.hasMesh, false, 'The sample\'s mesh is made by blockMesh when a run starts.');
    assert.deepEqual(foamCase.probes.map(({ point, fields }) => [point, fields]), [[[0.38, 0, 0], ['T', 'U']], [[0, 0, -0.38], ['T', 'U']], [[-0.38, 0, 0], ['T', 'U']], [[0, 0, 0.38], ['T', 'U']]]);
    assert.deepEqual(suggested.inputs, [{ key: 'heatedWallGradient', label: 'heatedWall: temperature gradient', target: 'heatedWall', field: 'T', mode: 'gradient', start: 10369.127 }]);
    assert.deepEqual(suggested.outputs.filter((output) => output.kind === 'probe').map(({ key, label, point, field }) => [key, label, point, field]), [
        ['tProbe1', 'T at (0.38, 0, 0)', [0.38, 0, 0], 'T'], ['tProbe2', 'T at (0, 0, -0.38)', [0, 0, -0.38], 'T'],
        ['tProbe3', 'T at (-0.38, 0, 0)', [-0.38, 0, 0], 'T'], ['tProbe4', 'T at (0, 0, 0.38)', [0, 0, 0.38], 'T']
    ], 'U is a vector, which a probe output does not read.');
    assert.equal(choices.find((choice) => choice.target === 'heatedWall' && choice.field === 'T').start, 10369.127, 'A fixed gradient starts from its gradient.');
    assert.equal(choices.find((choice) => choice.target === 'cooledWall' && choice.field === 'T').start, 293.15);
    const built = await run(folder, { name: 'Convection loop', ...suggestedChoices(read.data, { windowSteps: 20, runUntil: 600, processes: 4 }) });
    assert.equal(built.ok, true, JSON.stringify(built.report));
    const openfoam = built.document.nodes.find((node) => node.implementation);
    assert.equal(openfoam.implementation.settings.inputs, 'heatedWallGradient = heatedWall T gradient');
    assert.equal(openfoam.implementation.settings.outputs, 'tProbe1 = probe 0.38 0 0 T\ntProbe2 = probe 0 0 -0.38 T\ntProbe3 = probe -0.38 0 0 T\ntProbe4 = probe 0 0 0.38 T');
    assert.deepEqual(openfoam.states.map(({ symbol, unit }) => [symbol, unit]), [['tProbe1', 'K'], ['tProbe2', 'K'], ['tProbe3', 'K'], ['tProbe4', 'K']]);
    assert.deepEqual(built.document.nodes.find((node) => node.id === 2).states[0], { id: 101, name: 'heatedWall: temperature gradient', symbol: 'heatedWallGradient', initialValue: 10369.127, unit: '', kind: 'update' });
    assert.deepEqual(built.document.component.ports.map(({ direction }) => direction), ['in', 'out', 'out', 'out', 'out']);
    assert.deepEqual(built.document.runConfigurations[0], { id: 900, name: '20 time steps a window', globalTimeStep: 1, outputInterval: 1, targetTime: 600 });
    const probe = suggested.outputs.find((output) => output.kind === 'probe');
    const refused = async (options) => (await run(folder, options)).report.errors;
    assert.deepEqual(await refused({ inputs: [], outputs: [probe] }), ['A probe is read when OpenFOAM hands over, which it does through a patch: choose at least one input or patch output too.']);
    assert.deepEqual(await refused({ inputs: suggested.inputs, outputs: [{ ...probe, point: [0.38, 0] }] }), ['tProbe1: a probe\'s point is three numbers, x, y and z in metres.']);
    assert.deepEqual(await refused({ inputs: suggested.inputs, outputs: [{ ...probe, field: 'U' }] }), ['tProbe1: the case has no scalar field U for a probe to read.']);
    const scaled = await run(folder, { inputs: suggested.inputs, outputs: [{ ...probe, scale: 1, unit: 'kelvin' }, { ...probe, key: 'celsius', scale: 2 }] });
    assert.equal(scaled.document.nodes.find((node) => node.implementation).implementation.settings.outputs, 'tProbe1 = probe 0.38 0 0 T * 1 kelvin\ncelsius = probe 0.38 0 0 T * 2');
});

test('the ventilated room offers the inlet\'s temperature in, the box\'s and the walls\' to choose, and the paper\'s five sensors out', async (t) => {
    const { addonDirectory, run } = await installed(t);
    const folder = join(addonDirectory, 'samples', 'ventilatedRoom');
    const read = await run(folder, { stage: 'read' });
    assert.equal(read.ok, true, JSON.stringify(read.report));
    const { foamCase, targets, suggested, choices } = read.data;
    assert.equal(foamCase.application, 'buoyantPimpleFoam');
    assert.equal(foamCase.deltaT, 0.03);
    assert.equal(foamCase.hasMesh, false, 'The sample\'s mesh is made by blockMesh when a run starts.');
    assert.deepEqual(targets.map(({ name }) => name), ['inlet', 'outlet', 'ceiling', 'floor', 'eastWall', 'walls', 'box']);
    assert.deepEqual(suggested.inputs, [{ key: 'inletTemperature', label: 'inlet: temperature', target: 'inlet', field: 'T', mode: 'value', start: 295.35 }]);
    assert.deepEqual(suggested.outputs.filter((output) => output.kind === 'probe').map(({ key, point }) => [key, point]), [
        ['tProbe1', [1.22, 1.22, 1.5]], ['tProbe2', [0.01, 1.22, 1.22]], ['tProbe3', [2.15, 1.22, 0.95]], ['tProbe4', [0.3, 1.22, 1]], ['tProbe5', [2.43, 1.22, 1.22]]
    ], 'The sensors on the west and east walls sit a centimetre inside the room.');
    for (const [target, start] of [['box', 309.85], ['eastWall', 300.55], ['walls', 300.55], ['ceiling', 298.95], ['floor', 300.05]]) {
        const choice = choices.find((entry) => entry.target === target && entry.field === 'T');
        assert.ok(choice.modes.includes('value'), `${target}'s temperature can be set.`);
        assert.equal(choice.start, start, target);
    }
    const built = await run(folder, { name: 'Ventilated room', ...suggestedChoices(read.data, { windowSteps: 100, runUntil: 400, processes: 4 }) });
    assert.equal(built.ok, true, JSON.stringify(built.report));
    const openfoam = built.document.nodes.find((node) => node.implementation);
    assert.equal(openfoam.implementation.settings.inputs, 'inletTemperature = inlet T');
    assert.equal(openfoam.implementation.settings.outputs, 'outletTemperature = outlet T value average\ntProbe1 = probe 1.22 1.22 1.5 T\ntProbe2 = probe 0.01 1.22 1.22 T\ntProbe3 = probe 2.15 1.22 0.95 T\ntProbe4 = probe 0.3 1.22 1 T\ntProbe5 = probe 2.43 1.22 1.22 T');
    assert.deepEqual(built.document.runConfigurations[0], { id: 900, name: '100 time steps a window', globalTimeStep: 3, outputInterval: 3, targetTime: 400 });
    // Heat added in the room and its temperature over all cells or the occupied zone, the zones blockMesh makes.
    assert.deepEqual(foamCase.cellZones, ['occupied', 'upper']);
    assert.equal(foamCase.energyField, 'h');
    const heating = { key: 'heating', label: 'Heating', kind: 'source', zone: 'all', field: 'h', start: 500 };
    const average = { key: 'roomTemperature', label: 'Room temperature', kind: 'volume', zone: 'all', field: 'T', reduction: 'average', scale: 1, unit: '' };
    const occupied = { ...average, key: 'occupiedTemperature', zone: 'occupied' };
    const controlled = await run(folder, { inputs: [heating], outputs: [suggested.outputs.find((output) => output.key === 'outletTemperature'), average, occupied], run: { windowSteps: 100, runUntil: 400, processes: 4 } });
    assert.equal(controlled.ok, true, JSON.stringify(controlled.report));
    const node = controlled.document.nodes.find((entry) => entry.implementation);
    assert.equal(node.implementation.settings.inputs, 'heating = source all h');
    assert.equal(node.implementation.settings.outputs, 'outletTemperature = outlet T value average\nroomTemperature = volume all T average\noccupiedTemperature = volume occupied T average');
    assert.deepEqual(controlled.document.nodes.find((entry) => entry.id === 2).states[0], { id: 101, name: 'Heating', symbol: 'heating', initialValue: 500, unit: 'W', kind: 'update' });
    assert.deepEqual(node.states.map(({ symbol, unit }) => [symbol, unit]), [['outletTemperature', 'K'], ['roomTemperature', 'K'], ['occupiedTemperature', 'K']]);
    const refused = async (options) => (await run(folder, { run: { windowSteps: 100, runUntil: 400 }, ...options })).report.errors;
    assert.deepEqual(await refused({ inputs: [{ ...heating, zone: 'kitchen' }], outputs: [average, suggested.outputs[1]] }), ['heating: the mesh blockMesh makes has no cell zone kitchen; it has occupied, upper (or all).']);
    assert.deepEqual(await refused({ inputs: [{ ...heating, field: 'q' }], outputs: [suggested.outputs[1]] }), ['heating: a source adds to the energy field (h) or a scalar field of the case, not q.']);
    assert.deepEqual(await refused({ inputs: [heating], outputs: [average] }), ['A source or volume is read and written when OpenFOAM hands over, which it does through a patch: choose at least one patch input or output too.']);
    assert.deepEqual(await refused({ inputs: [], outputs: [{ ...average, field: 'U' }, suggested.outputs[1]] }), ['roomTemperature: the case has no scalar field U to read over a volume.']);
});

test('the importer reads a case folder and offers the coupled wall, the inlet\'s temperature and the outlet\'s', async (t) => {
    const { addonDirectory, run } = await installed(t);
    const read = await run(join(addonDirectory, 'samples', 'squareBend'), { stage: 'read' });
    assert.equal(read.ok, true, JSON.stringify(read.report));
    assert.equal(read.document, undefined);
    const { foamCase, targets, suggested, folderName } = read.data;
    assert.equal(folderName, 'squareBend');
    assert.equal(foamCase.application, 'rhoPimpleFoam');
    assert.equal(foamCase.deltaT, 0.002);
    assert.deepEqual(targets.map(({ name, kind, patches }) => [name, kind, patches]), [
        ['inlet', 'patch', ['inlet']], ['outlet', 'patch', ['outlet']], ['inletWalls', 'patch', ['inletWalls']], ['walls', 'patch', ['walls']],
        ['coupleGroup', 'group', ['inletWalls']], ['wall', 'group', ['inletWalls', 'walls']]
    ]);
    assert.deepEqual(suggested.inputs.map(({ key, target, field, mode, start }) => [key, target, field, mode, start]), [['wallTemperature', 'coupleGroup', 'T', 'value', 250], ['inletTemperature', 'inlet', 'T', 'value', 300]]);
    assert.deepEqual(suggested.outputs.map(({ key, target, column, reduction, chosen }) => [key, target, column, reduction, chosen !== false]), [
        ['wallHeatFlow', 'coupleGroup', 'qDot', 'total', true], ['wallHeatFlux', 'coupleGroup', 'qDot', 'average', false],
        ['wallSurfaceTemperature', 'coupleGroup', 'Twall', 'average', false], ['windowSeconds', undefined, undefined, undefined, false],
        ['outletTemperature', 'outlet', 'value', 'average', true]
    ]);
    const wall = read.data.choices.find((choice) => choice.target === 'wall' && choice.field === 'T');
    assert.deepEqual(wall.modes, [], 'A group whose patches differ in condition cannot be set.');
    assert.deepEqual(read.report.warnings, []);
});

test('the model it builds runs the suite\'s own plugin, with ports and a run configuration of whole windows', async (t) => {
    const { addonDirectory, run } = await installed(t);
    const folder = join(addonDirectory, 'samples', 'squareBend');
    const { data } = await run(folder, { stage: 'read' });
    const choices = suggestedChoices(data, { windowSteps: 10, runUntil: 0.4, processes: 2, keepRuns: 'yes' });
    choices.outputs[0] = { ...choices.outputs[0], scale: 0.001, unit: 'kW' };
    // The seconds each window took, asked for: a state of the node, not a port, since a fitted version cannot stand in for it.
    choices.outputs.push({ ...data.suggested.outputs.find((output) => output.kind === 'window'), chosen: true });
    const built = await run(folder, { name: 'Heated bend', ...choices });
    assert.equal(built.ok, true, JSON.stringify(built.report));
    const { document } = built;
    const openfoam = document.nodes.find((node) => node.implementation);
    assert.deepEqual(
        { ...openfoam.implementation, settings: undefined, bindings: undefined, outputs: undefined },
        { kind: 'plugin', pluginId: 'konjugate.openfoam', pluginVersion: version, providerId: 'konjugate.openfoam.case', providerKind: 'computationalNode', providerApiVersion: 1, settings: undefined, bindings: undefined, outputs: undefined }
    );
    assert.deepEqual(openfoam.implementation.settings, {
        case: { path: folder }, inputs: 'wallTemperature = coupleGroup T\ninletTemperature = inlet T',
        outputs: 'wallHeatFlow = coupleGroup T qDot total * 0.001 kW\noutletTemperature = outlet T value average\nwindowSeconds = window seconds', solver: '', processes: 2, openfoam: '', keepRuns: 'yes'
    });
    assert.deepEqual(document.nodes.find((node) => node.id === 3).states[0], { id: 102, name: 'inlet: temperature', symbol: 'inletTemperature', initialValue: 300, unit: 'K', kind: 'update' });
    assert.deepEqual(openfoam.implementation.bindings, [{ key: 'wallTemperature', kind: 'state', stateId: 101 }, { key: 'inletTemperature', kind: 'state', stateId: 102 }]);
    assert.deepEqual(openfoam.implementation.outputs.map(({ key }) => key), ['wallHeatFlow', 'outletTemperature', 'windowSeconds']);
    assert.deepEqual(openfoam.states.map(({ symbol, unit }) => [symbol, unit]), [['wallHeatFlow', 'kW'], ['outletTemperature', 'K'], ['windowSeconds', 's']]);
    assert.deepEqual(document.component.ports.map(({ stateId, direction }) => [stateId, direction]), [[101, 'in'], [102, 'in'], [1001, 'out'], [1002, 'out']]);
    assert.deepEqual(document.runConfigurations, [{ id: 900, name: '10 time steps a window', globalTimeStep: 0.02, outputInterval: 0.02, targetTime: 0.4 }]);
    assert.equal(document.activeRunConfigurationId, 900);
    assert.equal(built.data.windows, 20);
    assert.equal(importedComponentFileName(document), 'Heated bend.kjt');
});

test('choices the program would refuse are refused when the model is built, each by name, and so is a case it cannot couple', async (t) => {
    const { addonDirectory, directory, run } = await installed(t);
    const folder = join(addonDirectory, 'samples', 'squareBend');
    const outlet = { key: 'outletTemperature', target: 'outlet', field: 'T', column: 'value', reduction: 'average', scale: 1, unit: '' };
    const refused = async (options) => (await run(folder, { inputs: [], outputs: [outlet], ...options })).report.errors;
    assert.deepEqual(await refused({ inputs: [{ key: 'a', target: 'outlet', field: 'T', mode: 'value', start: 300 }] }), ['a: T on outlet is inletOutlet, which an input cannot set: it sets a fixedValue, fixedGradient, mixed, externalCoupled or externalCoupledTemperature condition.']);
    assert.deepEqual(await refused({ inputs: [{ key: 'a', target: 'inlet', field: 'T', mode: 'gradient', start: 0 }] }), ['a: T on inlet is fixedValue, which takes a value, not a gradient.']);
    assert.deepEqual(await refused({ inputs: [{ key: 'a', target: 'wall', field: 'T', mode: 'value', start: 300 }] }), ['a: T on wall is set differently on its patches, which an input cannot set: it sets a fixedValue, fixedGradient, mixed, externalCoupled or externalCoupledTemperature condition.']);
    assert.deepEqual(await refused({ outputs: [{ ...outlet, column: 'qDot' }] }), ['outletTemperature: OpenFOAM writes value, snGrad, refValue, refGrad, valueFraction for T on outlet, not qDot.']);
    assert.deepEqual(await refused({ outputs: [outlet, { ...outlet, column: 'snGrad' }] }), ['outletTemperature is named twice.']);
    assert.deepEqual(await refused({ outputs: [] }), ['Choose at least one output, such as an outlet\'s temperature.']);
    assert.deepEqual(await refused({ outputs: [{ key: 'took', kind: 'window' }] }), ['Choose at least one output, such as an outlet\'s temperature.'], 'The window\'s seconds alone are not an output of the case\'s.');
    assert.deepEqual(await refused({ run: { windowSteps: 1, runUntil: 1000 } }), ['Running until 1000 s takes 500000 windows, more than 100000: take more time steps per window or a shorter run.']);
    assert.deepEqual(await refused({ run: { windowSteps: 2.5 } }), ['Time steps per window must be a whole number, at least 1.']);
    // Cases it cannot couple.
    const changed = async (name, change) => {
        const copy = join(directory, name);
        await cp(folder, copy, { recursive: true });
        await change(copy);
        return (await run(copy, { stage: 'read' })).report;
    };
    const controlDict = (copy) => join(copy, 'system', 'controlDict');
    assert.deepEqual((await changed('adjusting', async (copy) => writeFile(controlDict(copy), (await readFile(controlDict(copy), 'utf8')).replace('deltaT          2e-3;', 'deltaT          2e-3;\nadjustTimeStep  yes;')))).errors, ['The case adjusts its time step (adjustTimeStep in system/controlDict). Konjugate couples it a fixed number of time steps a window, so set adjustTimeStep no and choose its deltaT.']);
    assert.deepEqual((await changed('regions', async (copy) => writeFile(join(copy, 'constant', 'regionProperties'), 'regions (fluid (a) solid (b));'))).errors, ['The case has several regions (constant/regionProperties): this version couples cases of one region.']);
    assert.deepEqual((await changed('notCase', async (copy) => rm(controlDict(copy)))).errors, ['The folder has no system/controlDict: choose an OpenFOAM case\'s folder, the one holding system, constant and 0.']);
    const unmeshed = await changed('unmeshed', async (copy) => rm(join(copy, 'constant', 'polyMesh'), { recursive: true }));
    assert.deepEqual(unmeshed.errors, []);
    assert.match(unmeshed.warnings[0], /^The case has no mesh yet: its patches are read from system\/blockMeshDict/);
    const fromBlockMesh = await run(join(directory, 'unmeshed'), { stage: 'read' });
    assert.deepEqual(fromBlockMesh.data.targets.filter((target) => target.kind === 'patch').map(({ name, type }) => [name, type]), [['inlet', 'patch'], ['outlet', 'patch'], ['inletWalls', 'wall'], ['walls', 'wall']]);
});
