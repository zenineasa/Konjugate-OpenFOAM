/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

// The convection loop sample under the control of Wang, Singer and Bau (1992), "Controlling chaos in a thermal convection loop", Journal
// of Fluid Mechanics 237, 479-498, section 3.3, run by Konjugate's engine with OpenFOAM itself. The suite's window builds the model of the
// sample (its heated wall's gradient in, the temperatures at its probes out), as a person would build it; this script adds what the
// person would add in the canvas: a Sensor holding the temperature difference between the 3 and 9 o'clock positions, ΔT3-9, and a Heater
// whose power follows the paper's law, Q = Q0 + K (ΔT3-9 − ΔT̄), held between 0 and a limit, with the gain K switched from 0 to its value
// at a set time, the power setting the heated wall's gradient (14.814 K/m for each watt: the heat flux over the water's conductivity).
//
//   node scripts/runConvectionLoop.mjs [--until s] [--switch-on s] [--gain W/K] [--power W] [--steady K] [--limit W] [--window steps]
//                                      [--processes n] [--either-direction] [--lag s] [--out folder]
//
// The paper's law holds the flow in the direction it was in when the controller was switched on; ΔT̄ is that direction's average. With
// --either-direction the law reads |ΔT3-9| in place of ΔT3-9, so it holds the flow in whichever direction it takes at the switch, which a
// chaotic run's start cannot be told in advance. With --lag the controller reads ΔT3-9 through a first-order lag of that many seconds, as a
// thermocouple and its electronics would, in place of the probes' instant values.
//
// It writes, to --out (by default ./convectionLoopRun): convectionLoop.kjt, the model as the canvas would save it (its OpenFOAM node naming
// the suite's plugin and the case folder), and run.csv, a line a window: time, the four probes' temperatures, ΔT3-9 (and its smoothed value with --lag), the heater's power and
// the seconds the window took. The OpenFOAM run's folder is kept, with the case's own probes, so a long run can be followed as it goes.
// KONJUGATE_ENGINE, PYTHON and OPENFOAM_COMMAND as for scripts/realCheck.mjs.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { buildSuite } from './build.mjs';
import { konjugateModule, openfoamRoot } from './konjugatePaths.mjs';

const { values: options } = parseArgs({
    options: {
        until: { type: 'string', default: '1800' }, 'switch-on': { type: 'string', default: '600' }, gain: { type: 'string', default: '-39' },
        power: { type: 'string', default: '700' }, steady: { type: 'string', default: '7' }, limit: { type: 'string', default: '1400' },
        window: { type: 'string', default: '20' }, 'either-direction': { type: 'boolean', default: false }, lag: { type: 'string', default: '0' }, processes: { type: 'string', default: '4' }, out: { type: 'string', default: 'convectionLoopRun' }
    }
});
const number = (key) => {
    const value = Number(options[key]);
    if (!Number.isFinite(value)) throw new Error(`--${key} is a number.`);
    return value;
};
const engine = process.env.KONJUGATE_ENGINE ?? konjugateModule(join('out', 'engine', 'konjugateEngine'));
const python = process.env.PYTHON ?? 'python3';
const core = async (path) => import(pathToFileURL(konjugateModule(path)));
const { installPackageArchive } = await core('src/packageArchive.mjs');
const { readFolderRole, runImporter } = await core('src/launcherHost.mjs');
const { resolveInstalledPlugins } = await core('src/pluginResolver.mjs');
const { encodeProjectFile } = await core('src/projectFile.mjs');
const { decodeResultFile } = await core('src/engineProtocol.mjs');
const { validateEquationLatex } = await core('src/equationModel.mjs');
const { version } = JSON.parse(await readFile(join(openfoamRoot, 'package.json'), 'utf8'));

// The heated wall's area (scripts/makeConvectionLoop.py prints it) and the water's conductivity: a watt is 1 / (0.6 × 0.11251) K/m.
export const gradientPerWatt = 1 / (0.6 * 0.11251);

function checked(latex, bindings) {
    const read = validateEquationLatex(latex, bindings);
    if (!read.valid) throw new Error(`${latex}: ${read.errors.join(' ')}`);
    return read.mathJson;
}

// The model the window builds, with the Sensor, the Heater, the controller's parameters and the four relationships added.
export function controlledLoop(document, { switchOn, gain, power, steady, limit, eitherDirection = false, lag = 0 }) {
    const openfoam = document.nodes.find((node) => node.implementation);
    const stateOf = (key) => openfoam.implementation.outputs.find((output) => output.key === key).stateId;
    const gradientNode = document.nodes.find((node) => node.states[0]?.symbol === 'heatedWallGradient');
    const shared = {
        power: { id: 50, name: 'Nominal heating', symbol: 'power', displaySymbol: 'Q_0', value: power, unit: 'W', mode: 'live', control: { minimum: 0, maximum: limit, step: 10 } },
        gain: { id: 51, name: 'Controller gain', symbol: 'gain', displaySymbol: 'K', value: 0, unit: 'W/K', mode: 'live', control: { minimum: -100, maximum: 100, step: 1 },
            schedule: { interpolation: 'hold', samples: [[0, 0], [switchOn, gain]] } },
        steady: { id: 52, name: 'Steady temperature difference', symbol: 'steady', displaySymbol: '\\overline{\\Delta T}', value: steady, unit: 'K', mode: 'live', control: { minimum: -20, maximum: 20, step: 0.5 } },
        limit: { id: 53, name: 'Heater limit', symbol: 'heaterLimit', displaySymbol: 'Q_{\\max}', value: limit, unit: 'W', mode: 'constant' },
        perWatt: { id: 54, name: 'Gradient per watt', symbol: 'perWatt', displaySymbol: 'g', value: gradientPerWatt, unit: 'K/(m*W)', mode: 'constant' },
        ...(lag > 0 ? { lag: { id: 55, name: 'Sensor lag', symbol: 'lag', displaySymbol: '\\tau', value: lag, unit: 's', mode: 'constant' } } : {})
    };
    let nextId = 60;
    const linked = ({ control, schedule, ...entry }) => ({ ...entry, id: nextId++, sharedParameterId: entry.id });
    const edge = (id, name, source, target, latex, parameters) => {
        const linkedParameters = parameters.map(linked);
        const bindings = [{ kind: 'state', role: 'source', nodeId: source.nodeId, stateId: source.stateId, symbol: source.symbol },
            ...(target.symbol ? [{ kind: 'state', role: 'target', nodeId: target.nodeId, stateId: target.stateId, symbol: target.symbol }] : []),
            ...linkedParameters.map((entry) => ({ kind: 'parameter', parameterId: entry.id, symbol: entry.symbol }))];
        return {
            id, name, source: { nodeId: source.nodeId, stateId: source.stateId }, target: { nodeId: target.nodeId, stateId: target.stateId }, directionality: 'directed', enabled: true, equation: latex,
            equationModel: { latex, output: { role: 'target', stateId: target.stateId }, bindings, mathJson: checked(latex, bindings) },
            parameters: linkedParameters
        };
    };
    // The Sensor and the Heater settle within the step, so a window's probes reach the heated wall in the same step.
    const sensor = {
        id: 10, name: 'Sensor', type: 'generic', position: [8, 0, 0], updates: 'settle', sourceTerms: [],
        states: [{ id: 11, name: 'Temperature difference 3 to 9 o\'clock', symbol: 'difference', initialValue: 0, unit: 'K', kind: 'update' }]
    };
    const heater = {
        id: 20, name: 'Heater', type: 'generic', position: [8, -4, 0], updates: 'settle', sourceTerms: [],
        states: [{ id: 21, name: 'Heating', symbol: 'heating', initialValue: power, unit: 'W', kind: 'update' }]
    };
    // The lag, when asked for: the smoothed difference follows the Sensor's with time constant lag, and the controller reads it.
    const smoother = {
        id: 15, name: 'Smoothed sensor', type: 'generic', position: [12, 0, 0], sourceTerms: [],
        states: [{ id: 16, name: 'Smoothed temperature difference', symbol: 'smoothed', initialValue: 0, unit: 'K', kind: 'rate' }]
    };
    const measured = lag > 0 ? { nodeId: 15, stateId: 16, symbol: 'sourceD' } : { nodeId: 10, stateId: 11, symbol: 'sourceD' };
    gradientNode.updates = 'settle';
    gradientNode.states[0].initialValue = power * gradientPerWatt;
    const at3 = { nodeId: openfoam.id, stateId: stateOf('tProbe1'), symbol: 'sourceT' };
    const at9 = { nodeId: openfoam.id, stateId: stateOf('tProbe3'), symbol: 'sourceT' };
    const edges = [
        edge(30, '3 o\'clock', at3, { nodeId: 10, stateId: 11 }, '\\mathrm{sourceT}', []),
        edge(31, '9 o\'clock', at9, { nodeId: 10, stateId: 11 }, '-\\mathrm{sourceT}', []),
        ...(lag > 0 ? [edge(34, 'Smoothing', { nodeId: 10, stateId: 11, symbol: 'sourceD' }, { nodeId: 15, stateId: 16, symbol: 'targetSmoothed' },
            '\\frac{\\mathrm{sourceD}-\\mathrm{targetSmoothed}}{\\mathrm{lag}}', [shared.lag])] : []),
        edge(32, 'Controller', measured, { nodeId: 20, stateId: 21 },
            `\\min\\left(\\max\\left(\\mathrm{power}+\\mathrm{gain}\\,\\left(${eitherDirection ? '\\left|\\mathrm{sourceD}\\right|' : '\\mathrm{sourceD}'}-\\mathrm{steady}\\right),0\\right),\\mathrm{heaterLimit}\\right)`,
            [shared.power, shared.gain, shared.steady, shared.limit]),
        edge(33, 'Heating', { nodeId: 20, stateId: 21, symbol: 'sourceQ' }, { nodeId: gradientNode.id, stateId: gradientNode.states[0].id },
            '\\mathrm{perWatt}\\,\\mathrm{sourceQ}', [shared.perWatt])
    ];
    return {
        ...document, metadata: { units: 'SI' }, sharedParameters: Object.values(shared),
        nodes: [...document.nodes, sensor, ...(lag > 0 ? [smoother] : []), heater], edges: [...(document.edges ?? []), ...edges]
    };
}

function execute(command, args) {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    });
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
    const until = number('until');
    const windowSteps = number('window');
    const out = resolve(options.out);
    await mkdir(out, { recursive: true });
    const directory = await mkdtemp(join(tmpdir(), 'konjugateConvectionLoop-'));
    await installPackageArchive(await readFile(await buildSuite()), { extension: '.kjp', directory });
    const addonDirectory = join(directory, 'addons', 'konjugate.openfoam', version);
    const manifest = JSON.parse(await readFile(join(addonDirectory, 'addon.json'), 'utf8'));
    const importer = manifest.contributes.importers[0];
    const files = await readFolderRole(join(addonDirectory, 'samples', 'convectionLoop'), importer.files[0]);
    const suite = { packageId: 'konjugate.openfoam', version };
    const read = await runImporter({ addonDirectory, importer, files, options: { stage: 'read' }, suite });
    if (!read.ok) throw new Error(JSON.stringify(read.report));
    const outputs = read.data.suggested.outputs.map((output) => (output.kind === 'window' ? { ...output, chosen: true } : output));
    const run = { windowSteps, runUntil: until, processes: number('processes'), keepRuns: 'yes', openfoam: process.env.OPENFOAM_COMMAND ?? '' };
    const built = await runImporter({ addonDirectory, importer, files, options: { name: 'Convection loop', inputs: read.data.suggested.inputs, outputs, run }, suite });
    if (!built.ok) throw new Error(JSON.stringify(built.report));
    const document = controlledLoop(built.document, { switchOn: number('switch-on'), gain: number('gain'), power: number('power'), steady: number('steady'), limit: number('limit'), eitherDirection: options['either-direction'], lag: number('lag') });
    await writeFile(join(out, 'convectionLoop.kjt'), await encodeProjectFile(`${JSON.stringify(document, null, 4)}\n`));
    const { component: _ports, ...model } = JSON.parse(await resolveInstalledPlugins(document, { pluginDirectory: directory, projectDirectory: directory }));
    const projectPath = join(directory, 'convectionLoop.kjt');
    await writeFile(projectPath, await encodeProjectFile(JSON.stringify(model)));
    const configuration = join(directory, 'run.json');
    const window = document.runConfigurations[0].globalTimeStep;
    await writeFile(configuration, JSON.stringify({ name: 'convectionLoop', targetTime: until, globalTimeStep: window, outputInterval: window,
        providers: { python: { sdkPath: konjugateModule(join('engine', 'sdk', 'python')), interpreter: python } } }));
    console.log(`Running ${until} s in windows of ${window} s; the run's folder is under ${tmpdir()} (konjugateOpenfoam-*).`);
    const started = Date.now();
    const answer = await execute(engine, ['run', projectPath, '--configuration', configuration, '--output', join(out, 'run.bin')]);
    if (answer.code !== 0) {
        const reportPath = join(out, 'validation.json');
        await execute(engine, ['validate', projectPath, '--report', reportPath]);
        throw new Error(`The engine stopped (${answer.code}).\n${answer.stdout}\n${answer.stderr}`);
    }
    const result = decodeResultFile(await readFile(join(out, 'run.bin')));
    const openfoam = model.nodes.find((node) => node.implementation);
    const stateOf = (key) => openfoam.implementation.outputs.find((output) => output.key === key).stateId;
    const columns = [['tProbe1', stateOf('tProbe1')], ['tProbe2', stateOf('tProbe2')], ['tProbe3', stateOf('tProbe3')], ['tProbe4', stateOf('tProbe4')],
        ['difference', 11], ...(number('lag') > 0 ? [['smoothed', 16]] : []), ['heating', 21], ['windowSeconds', stateOf('windowSeconds')]];
    const lines = ['time,' + columns.map(([name]) => name).join(',')];
    for (const sample of result.samples) {
        const value = (stateId) => sample.states.find((item) => item.stateId === stateId)?.value;
        lines.push([sample.time, ...columns.map(([, stateId]) => value(stateId))].join(','));
    }
    await writeFile(join(out, 'run.csv'), `${lines.join('\n')}\n`);
    console.log(`Done in ${((Date.now() - started) / 3600000).toFixed(2)} h: ${join(out, 'run.csv')}.`);
}
