/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

// The ventilated room heated under PI control, after Zuo, Wetter, Tian, Li, Jin and Chen (2016), "Coupling indoor airflow, HVAC, control
// and building envelope heat transfer in the Modelica Buildings library", Journal of Building Performance Simulation 9(4), 366-381,
// section 4.2, run by Konjugate's engine with OpenFOAM itself. The suite's window builds the model of the room (heat added in all its cells
// in, the room's and the occupied zone's average temperatures, the outlet's and the five sensors' out), as a person would build it; this
// script adds what the person would add in the canvas: a PI controller holding the room's average temperature at a set point by the heat
// it adds, Q = Kp (e + I / Ti) with e = Tset - Troom, held between 0 and a limit, its integral I kept from winding up while the heater is
// held (dI/dt = e + (Q - Kp (e + I / Ti)) / Kp). The paper does not give its controller's gains; these are this script's.
//
//   node scripts/runVentilatedRoom.mjs [--case folder] [--until s] [--setpoint C] [--gain W/K] [--integral-time s] [--limit W]
//                                      [--window steps] [--processes n] [--out folder]
//
// The paper ran the room at an inlet of 0.455 m/s (scripts/makeVentilatedRoom.py explains why that is a third of the experiment's flow),
// so --case is by default the suite's sample, at the experiment's flow, and a case written with makeVentilatedRoom.py --inlet-velocity
// 0.455 --dt 0.1 --end 800 runs the paper's. Its windows are 6 s by default, as the paper's synchronization was.
//
// It writes, to --out (by default ./ventilatedRoomRun): ventilatedRoom.kjt, the model as the canvas would save it, and run.csv, a line a
// window: time, the room's and the occupied zone's average temperatures, the five sensors', the outlet's, the error, the integral, the
// heating and the seconds the window took. The OpenFOAM run's folder is kept, with the case's own function objects (the walls' heat flows
// among them). KONJUGATE_ENGINE, PYTHON and OPENFOAM_COMMAND as for scripts/realCheck.mjs.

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
        case: { type: 'string', default: '' }, until: { type: 'string', default: '800' }, setpoint: { type: 'string', default: '30' },
        gain: { type: 'string', default: '1000' }, 'integral-time': { type: 'string', default: '60' }, limit: { type: 'string', default: '4000' },
        window: { type: 'string', default: '' }, processes: { type: 'string', default: '4' }, out: { type: 'string', default: 'ventilatedRoomRun' }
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

function checked(latex, bindings) {
    const read = validateEquationLatex(latex, bindings);
    if (!read.valid) throw new Error(`${latex}: ${read.errors.join(' ')}`);
    return read.mathJson;
}

// The model the window builds, with the controller's nodes, its parameters and its relationships added.
export function controlledRoom(document, { setpoint, gain, integralTime, limit, start }) {
    const openfoam = document.nodes.find((node) => node.implementation);
    const stateOf = (key) => openfoam.implementation.outputs.find((output) => output.key === key).stateId;
    // Until OpenFOAM gives its first window, the temperatures it gives are the room's at the start.
    for (const state of openfoam.states) if (state.unit === 'K') state.initialValue = start;
    const heatingNode = document.nodes.find((node) => node.states[0]?.symbol === 'heating');
    const shared = {
        setpoint: { id: 50, name: 'Set point', symbol: 'setpoint', displaySymbol: 'T_{set}', value: setpoint, unit: 'K', mode: 'live', control: { minimum: 293.15, maximum: 308.15, step: 0.5 } },
        gain: { id: 51, name: 'Controller gain', symbol: 'gain', displaySymbol: 'K_p', value: gain, unit: 'W/K', mode: 'live', control: { minimum: 0, maximum: 5000, step: 50 } },
        integralTime: { id: 52, name: 'Integral time', symbol: 'integralTime', displaySymbol: 'T_i', value: integralTime, unit: 's', mode: 'live', control: { minimum: 5, maximum: 600, step: 5 } },
        limit: { id: 53, name: 'Heater limit', symbol: 'heaterLimit', displaySymbol: 'Q_{\\max}', value: limit, unit: 'W', mode: 'constant' }
    };
    let nextId = 60;
    const linked = ({ control, ...entry }) => ({ ...entry, id: nextId++, sharedParameterId: entry.id });
    const edge = (id, name, source, target, latex, parameters) => {
        const linkedParameters = parameters.map(linked);
        const bindings = [{ kind: 'state', role: 'source', nodeId: source.nodeId, stateId: source.stateId, symbol: source.symbol },
            ...linkedParameters.map((entry) => ({ kind: 'parameter', parameterId: entry.id, symbol: entry.symbol }))];
        return {
            id, name, source: { nodeId: source.nodeId, stateId: source.stateId }, target: { nodeId: target.nodeId, stateId: target.stateId }, directionality: 'directed', enabled: true, equation: latex,
            equationModel: { latex, output: { role: 'target', stateId: target.stateId }, bindings, mathJson: checked(latex, bindings) },
            parameters: linkedParameters
        };
    };
    const node = (id, name, position, state, updates) => ({ id, name, type: 'generic', position, ...(updates ? { updates } : {}), sourceTerms: [], states: [state] });
    // The error, the demand and the heater settle within the step, so a window's room temperature sets the next window's heat.
    const error = node(10, 'Error', [8, 2, 0], { id: 11, name: 'Temperature error', symbol: 'error', initialValue: setpoint - start, unit: 'K', kind: 'update' }, 'settle');
    const integral = node(12, 'Integral', [12, 2, 0], { id: 13, name: 'Error integral', symbol: 'integral', initialValue: 0, unit: 'K*s', kind: 'rate' });
    const demand = node(14, 'Demand', [12, -2, 0], { id: 15, name: 'Heat demanded', symbol: 'demand', initialValue: 0, unit: 'W', kind: 'update' }, 'settle');
    const heater = node(20, 'Heater', [8, -4, 0], { id: 21, name: 'Heating', symbol: 'heater', initialValue: limit, unit: 'W', kind: 'update' }, 'settle');
    heatingNode.updates = 'settle';
    heatingNode.states[0].initialValue = limit;
    const room = { nodeId: openfoam.id, stateId: stateOf('roomTemperature'), symbol: 'sourceT' };
    const errorState = { nodeId: 10, stateId: 11, symbol: 'sourceE' };
    const demandState = { nodeId: 14, stateId: 15, symbol: 'sourceU' };
    const clamp = (inner) => `\\min\\left(\\max\\left(${inner},0\\right),\\mathrm{heaterLimit}\\right)`;
    const edges = [
        edge(30, 'Error', room, { nodeId: 10, stateId: 11 }, '\\mathrm{setpoint}-\\mathrm{sourceT}', [shared.setpoint]),
        edge(31, 'Integrating', errorState, { nodeId: 12, stateId: 13 }, '\\mathrm{sourceE}', []),
        edge(32, 'Anti-windup', demandState, { nodeId: 12, stateId: 13 }, `\\frac{${clamp('\\mathrm{sourceU}')}-\\mathrm{sourceU}}{\\mathrm{gain}}`, [shared.limit, shared.gain]),
        edge(33, 'Proportional', errorState, { nodeId: 14, stateId: 15 }, '\\mathrm{gain}\\,\\mathrm{sourceE}', [shared.gain]),
        edge(34, 'Integral action', { nodeId: 12, stateId: 13, symbol: 'sourceI' }, { nodeId: 14, stateId: 15 }, '\\frac{\\mathrm{gain}\\,\\mathrm{sourceI}}{\\mathrm{integralTime}}', [shared.gain, shared.integralTime]),
        edge(35, 'Limit', demandState, { nodeId: 20, stateId: 21 }, clamp('\\mathrm{sourceU}'), [shared.limit]),
        edge(36, 'Heating', { nodeId: 20, stateId: 21, symbol: 'sourceQ' }, { nodeId: heatingNode.id, stateId: heatingNode.states[0].id }, '\\mathrm{sourceQ}', [])
    ];
    return {
        ...document, metadata: { units: 'SI' }, sharedParameters: Object.values(shared),
        nodes: [...document.nodes, error, integral, demand, heater], edges: [...(document.edges ?? []), ...edges]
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
    const out = resolve(options.out);
    await mkdir(out, { recursive: true });
    const directory = await mkdtemp(join(tmpdir(), 'konjugateVentilatedRoom-'));
    await installPackageArchive(await readFile(await buildSuite()), { extension: '.kjp', directory });
    const addonDirectory = join(directory, 'addons', 'konjugate.openfoam', version);
    const manifest = JSON.parse(await readFile(join(addonDirectory, 'addon.json'), 'utf8'));
    const importer = manifest.contributes.importers[0];
    const files = await readFolderRole(options.case ? resolve(options.case) : join(addonDirectory, 'samples', 'ventilatedRoom'), importer.files[0]);
    const suite = { packageId: 'konjugate.openfoam', version };
    const read = await runImporter({ addonDirectory, importer, files, options: { stage: 'read' }, suite });
    if (!read.ok) throw new Error(JSON.stringify(read.report));
    const { suggested, foamCase } = read.data;
    const start = suggested.inputs.find((input) => input.key === 'inletTemperature').start;
    const windowSteps = options.window ? number('window') : Math.round(6 / foamCase.deltaT);
    const volume = (key, label, zone) => ({ key, label, kind: 'volume', zone, field: 'T', reduction: 'average', scale: 1, unit: '' });
    const inputs = [{ key: 'heating', label: 'Heating', kind: 'source', zone: 'all', field: foamCase.energyField, start: number('limit') }];
    const outputs = [volume('roomTemperature', 'Room temperature', 'all'), volume('occupiedTemperature', 'Occupied zone temperature', 'occupied'),
        ...suggested.outputs.filter((output) => output.kind === 'probe' || output.key === 'outletTemperature'), { ...suggested.outputs.find((output) => output.kind === 'window'), chosen: true }];
    const run = { windowSteps, runUntil: until, processes: number('processes'), keepRuns: 'yes', openfoam: process.env.OPENFOAM_COMMAND ?? '' };
    const built = await runImporter({ addonDirectory, importer, files, options: { name: 'Ventilated room', inputs, outputs, run }, suite });
    if (!built.ok) throw new Error(JSON.stringify(built.report));
    const document = controlledRoom(built.document, { setpoint: number('setpoint') + 273.15, gain: number('gain'), integralTime: number('integral-time'), limit: number('limit'), start });
    await writeFile(join(out, 'ventilatedRoom.kjt'), await encodeProjectFile(`${JSON.stringify(document, null, 4)}\n`));
    const { component: _ports, ...model } = JSON.parse(await resolveInstalledPlugins(document, { pluginDirectory: directory, projectDirectory: directory }));
    const projectPath = join(directory, 'ventilatedRoom.kjt');
    await writeFile(projectPath, await encodeProjectFile(JSON.stringify(model)));
    const configuration = join(directory, 'run.json');
    const window = document.runConfigurations[0].globalTimeStep;
    await writeFile(configuration, JSON.stringify({ name: 'ventilatedRoom', targetTime: until, globalTimeStep: window, outputInterval: window,
        providers: { python: { sdkPath: konjugateModule(join('engine', 'sdk', 'python')), interpreter: python } } }));
    console.log(`Running ${until} s in windows of ${window} s; the run's folder is under ${tmpdir()} (konjugate-openfoam-*).`);
    const started = Date.now();
    const answer = await execute(engine, ['run', projectPath, '--configuration', configuration, '--output', join(out, 'run.bin')]);
    if (answer.code !== 0) {
        await execute(engine, ['validate', projectPath, '--report', join(out, 'validation.json')]);
        throw new Error(`The engine stopped (${answer.code}).\n${answer.stdout}\n${answer.stderr}`);
    }
    const result = decodeResultFile(await readFile(join(out, 'run.bin')));
    const openfoam = model.nodes.find((node) => node.implementation);
    const stateOf = (key) => openfoam.implementation.outputs.find((output) => output.key === key).stateId;
    const columns = [...['roomTemperature', 'occupiedTemperature', 'tProbe1', 'tProbe2', 'tProbe3', 'tProbe4', 'tProbe5', 'outletTemperature'].map((key) => [key, stateOf(key)]),
        ['error', 11], ['integral', 13], ['heating', 21], ['windowSeconds', stateOf('windowSeconds')]];
    const lines = ['time,' + columns.map(([name]) => name).join(',')];
    for (const sample of result.samples) {
        const value = (stateId) => sample.states.find((item) => item.stateId === stateId)?.value;
        lines.push([sample.time, ...columns.map(([, stateId]) => value(stateId))].join(','));
    }
    await writeFile(join(out, 'run.csv'), `${lines.join('\n')}\n`);
    console.log(`Done in ${((Date.now() - started) / 3600000).toFixed(2)} h: ${join(out, 'run.csv')}.`);
}
