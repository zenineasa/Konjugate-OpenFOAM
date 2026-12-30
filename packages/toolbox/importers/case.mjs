/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

// The OpenFOAM window's importer. Given an OpenFOAM case's folder (its dictionaries and start fields, by the folder role `case`), it
// answers in two steps:
//
//   options.stage === 'read'   what the case holds (solver, time step, patches and their groups, each scalar field's condition on each) and
//                              what the window should offer to begin with: a wall temperature in and a heat flow and wall temperature out on
//                              coupled walls (externalCoupledTemperature), a temperature in on each inlet with a fixed value, a
//                              temperature gradient in on each wall heated by a fixed one, the temperature out on each outlet, and each
//                              scalar field at each point of the case's own probes function objects.
//   otherwise                  a model of one OpenFOAM node, which runs the suite's own plugin program (konjugate.openfoam.case) at the
//                              suite's version, with the inputs, outputs and run settings the window chose: a small input-port node for each
//                              input, holding its start value, a state on the OpenFOAM node for each output, set by the program, and a run
//                              configuration whose global step is a whole number of the case's time steps. The inputs and outputs are the
//                              model's ports, so the window can save it as a component and the canvas can place it in a larger model.

import { CaseProblem, inputModes, outputColumns, patchesIn, readCase, word } from './foamCase.mjs';

export const providerId = 'konjugate.openfoam.case';
const keyPattern = /^[A-Za-z][A-Za-z0-9_]*$/;
const namePattern = /^[A-Za-z0-9_.:-]+$/;
const reductions = ['average', 'total', 'minimum', 'maximum'];
// The longest run the window builds, in windows: each costs a second at least (externalCoupled's waitInterval).
export const maximumWindows = 100000;

const report = (summary = {}, warnings = []) => ({ errors: [], warnings, summary });
const refused = (message) => ({ ok: false, report: { errors: [message], warnings: [], summary: {} } });

// A lower camel case key from words, unique among `taken`.
function keyFrom(words, taken) {
    const parts = String(words).replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
    let key = parts.map((part, index) => (index ? part[0].toUpperCase() : part[0].toLowerCase()) + part.slice(1)).join('') || 'value';
    if (!/^[A-Za-z]/.test(key)) key = `v${key}`;
    let unique = key;
    for (let count = 2; taken.has(unique); count += 1) unique = `${key}${count}`;
    taken.add(unique);
    return unique;
}

// The units the node program gives (packages/engine/openfoamNode.py, unit_of_input and unit_of_output).
const fieldUnit = (field) => ({ T: 'K', p: 'Pa', p_rgh: 'Pa' })[field] ?? '';
const energyFields = ['h', 'e', 'ha', 'ea'];
export const inputUnit = (input) => (input.kind === 'source' ? (energyFields.includes(input.field) ? 'W' : '') : input.mode === 'value' ? fieldUnit(input.field) : '');
export function outputUnit(output) {
    if (output.unit) return output.unit;
    if (output.kind === 'probe') return output.scale === 1 ? fieldUnit(output.field) : '';
    if (output.kind === 'volume') return output.scale === 1 && output.reduction !== 'total' ? fieldUnit(output.field) : '';
    if (output.column === 'qDot') return output.reduction === 'total' ? 'W' : 'W/m2';
    if (output.column === 'htc') return output.reduction === 'total' ? 'W/K' : 'W/(m2 K)';
    if (['value', 'refValue', 'Twall', 'Tfluid'].includes(output.column) && output.reduction !== 'total') return fieldUnit(output.field);
    return '';
}

// The uniform value a condition starts from (its value, else its refValue; or for a gradient, its gradient, else its refGradient), or null.
function uniformValue(condition, mode = 'value') {
    for (const key of mode === 'gradient' ? ['gradient', 'refGradient'] : ['value', 'refValue']) {
        const entry = condition?.[key];
        if (Array.isArray(entry) && entry[0] === 'uniform' && Number.isFinite(Number(entry[1]))) return Number(entry[1]);
    }
    return null;
}

// The targets an input or output may name: each patch, and each group with the patches in it.
export function targets(foamCase) {
    const groups = [...new Set(foamCase.patches.flatMap((patch) => patch.groups))].filter((group) => !foamCase.patches.some((patch) => patch.name === group));
    return [
        ...foamCase.patches.map((patch) => ({ name: patch.name, kind: 'patch', type: patch.type, patches: [patch.name], faces: patch.faces })),
        ...groups.map((group) => {
            const members = patchesIn(foamCase.patches, group);
            return { name: group, kind: 'group', type: 'group', patches: members.map((patch) => patch.name), faces: members.reduce((sum, patch) => sum + patch.faces, 0) };
        })
    ];
}

// For each target and scalar field: the condition type on its patches (one, or null when they differ), the modes an input can set and the
// columns OpenFOAM writes, so the window offers only what the program would accept.
export function choicesFor(foamCase) {
    const index = new Map(foamCase.patches.map((patch, position) => [patch.name, position]));
    const answer = [];
    for (const target of targets(foamCase)) {
        for (const field of foamCase.fields) {
            const conditions = target.patches.map((name) => field.conditions[index.get(name)]);
            const types = [...new Set(conditions.map((condition) => word(condition, 'type', null)))];
            const type = types.length === 1 ? types[0] : null;
            const columns = conditions.map(outputColumns).map((list) => list.join(' '));
            answer.push({
                target: target.name, field: field.name, type,
                modes: type && conditions.every(Boolean) ? (inputModes[type] ?? []) : [],
                columns: new Set(columns).size === 1 ? columns[0].split(' ') : [],
                start: type ? uniformValue(conditions[0], inputModes[type]?.length === 1 ? inputModes[type][0] : 'value') : null
            });
        }
    }
    return answer;
}

// What the window offers to begin with.
// The seconds the last window took, offered unchosen: wall-clock time, which a fitted version of the node cannot stand in for.
const windowOutput = (taken) => ({ key: keyFrom('window seconds', taken), label: 'Seconds the last window took', kind: 'window', chosen: false });

export function suggestions(foamCase) {
    const taken = new Set();
    const inputs = [];
    const outputs = [];
    const temperature = foamCase.fields.find((field) => field.name === 'T');
    if (!temperature) return { inputs, outputs };
    const condition = (patch) => temperature.conditions[foamCase.patches.indexOf(patch)];
    const typeOf = (patch) => word(condition(patch), 'type', '');
    // Coupled walls, by the group they share if they all share one.
    const coupled = foamCase.patches.filter((patch) => typeOf(patch) === 'externalCoupledTemperature');
    if (coupled.length) {
        const shared = coupled[0].groups.find((group) => group !== 'wall' && coupled.every((patch) => patch.groups.includes(group)) && patchesIn(foamCase.patches, group).length === coupled.length);
        const sets = shared ? [{ target: shared, patches: coupled }] : coupled.map((patch) => ({ target: patch.name, patches: [patch] }));
        for (const { target, patches } of sets) {
            const label = sets.length > 1 ? `${target} ` : 'wall ';
            const columns = outputColumns(condition(patches[0]));
            inputs.push({ key: keyFrom(`${label}temperature`, taken), label: `${target}: temperature`, target, field: 'T', mode: 'value', start: uniformValue(condition(patches[0])) ?? 300 });
            outputs.push({ key: keyFrom(`${label}heat flow`, taken), label: `${target}: heat flow into the fluid`, target, field: 'T', column: 'qDot', reduction: 'total', scale: 1, unit: '' });
            outputs.push({ key: keyFrom(`${label}heat flux`, taken), label: `${target}: average heat flux`, target, field: 'T', column: 'qDot', reduction: 'average', scale: 1, unit: '', chosen: false });
            outputs.push({ key: keyFrom(`${label}${columns[1] === 'Tfluid' ? 'fluid temperature' : 'surface temperature'}`, taken), label: `${target}: ${columns[1] === 'Tfluid' ? 'fluid' : 'surface'} temperature`, target, field: 'T', column: columns[1], reduction: 'average', scale: 1, unit: '', chosen: false });
        }
    }
    outputs.push(windowOutput(taken));
    for (const patch of foamCase.patches) {
        if (patch.type !== 'patch') continue;
        const type = typeOf(patch);
        if (type === 'fixedValue') {
            inputs.push({ key: keyFrom(`${patch.name} temperature`, taken), label: `${patch.name}: temperature`, target: patch.name, field: 'T', mode: 'value', start: uniformValue(condition(patch)) ?? 300 });
        } else if (type) {
            outputs.push({ key: keyFrom(`${patch.name} temperature`, taken), label: `${patch.name}: temperature`, target: patch.name, field: 'T', column: 'value', reduction: 'average', scale: 1, unit: '' });
        }
    }
    // A wall heated by a fixed gradient: its gradient in, which sets the heat it gives (the gradient times the fluid's conductivity).
    for (const patch of foamCase.patches) {
        if (patch.type !== 'wall' || typeOf(patch) !== 'fixedGradient') continue;
        const gradient = uniformValue(condition(patch), 'gradient');
        if (gradient) inputs.push({ key: keyFrom(`${patch.name} gradient`, taken), label: `${patch.name}: temperature gradient`, target: patch.name, field: 'T', mode: 'gradient', start: gradient });
    }
    // The case's own probes: each scalar field each samples, at each of its points.
    const scalar = new Set(foamCase.fields.map((field) => field.name));
    foamCase.probes.forEach((probe, index) => {
        for (const field of probe.fields.filter((name) => scalar.has(name))) {
            outputs.push({ key: keyFrom(`${field} probe ${index + 1}`, taken), label: `${field} at (${probe.point.join(', ')})`, kind: 'probe', point: probe.point, field, scale: 1, unit: '' });
        }
    });
    return { inputs, outputs };
}

// The node's settings text from the chosen inputs and outputs, in the program's own words.
export const inputsText = (inputs) => inputs.map((input) => (input.kind === 'source' ? `${input.key} = source ${input.zone} ${input.field}`
    : `${input.key} = ${input.target} ${input.field}${input.mode === 'gradient' ? ' gradient' : ''}`)).join('\n');
const scaled = (output) => (output.scale !== 1 || output.unit ? ` * ${output.scale}${output.unit ? ` ${output.unit}` : ''}` : '');
export const outputsText = (outputs) => outputs.map((output) => (output.kind === 'window' ? `${output.key} = window seconds`
    : output.kind === 'probe' ? `${output.key} = probe ${output.point.join(' ')} ${output.field}${scaled(output)}`
    : output.kind === 'volume' ? `${output.key} = volume ${output.zone} ${output.field} ${output.reduction}${scaled(output)}`
    : `${output.key} = ${output.target} ${output.field} ${output.column} ${output.reduction}${scaled(output)}`)).join('\n');

// Each choice checked against the case, so a model is never built that the program would refuse when it starts.
function checkedChoices(foamCase, choices) {
    const problems = [];
    const keys = new Set();
    const claim = (key, what) => {
        if (typeof key !== 'string' || !keyPattern.test(key)) problems.push(`${what}: a name starts with a letter and has letters, digits and _ only ("${key}").`);
        else if (keys.has(key)) problems.push(`${key} is named twice.`);
        keys.add(key);
    };
    const options = choicesFor(foamCase);
    const choiceOf = (target, field) => options.find((choice) => choice.target === target && choice.field === field);
    const set = new Set();
    // A cell zone a source or volume names: all, or one of blockMesh's; any name for a meshed case, whose zones the node checks when it runs.
    const zoneProblem = (key, zone) => (typeof zone !== 'string' || !namePattern.test(zone) ? `${key}: name a cell zone, or all.`
        : zone === 'all' || foamCase.cellZones === null || foamCase.cellZones.includes(zone) ? null
        : `${key}: the mesh blockMesh makes has no cell zone ${zone}; it has ${foamCase.cellZones.length ? foamCase.cellZones.join(', ') : 'none'} (or all).`);
    const scalarField = (name) => foamCase.fields.some((field) => field.name === name);
    const inputs = (choices.inputs ?? []).map((input) => {
        claim(input.key, 'An input');
        if (input.kind === 'source') {
            const zoneIssue = zoneProblem(input.key, input.zone);
            if (zoneIssue) problems.push(zoneIssue);
            if (input.field !== foamCase.energyField && !scalarField(input.field)) problems.push(`${input.key}: a source adds to the energy field${foamCase.energyField ? ` (${foamCase.energyField})` : ''} or a scalar field of the case, not ${input.field}.`);
            if (set.has(`source ${input.zone} ${input.field}`)) problems.push(`${input.field} in ${input.zone} is given a source by two inputs.`);
            set.add(`source ${input.zone} ${input.field}`);
            const start = Number(input.start);
            if (!Number.isFinite(start)) problems.push(`${input.key}: its start value is not a number.`);
            return { key: input.key, label: String(input.label || input.key), kind: 'source', zone: input.zone, field: input.field, start };
        }
        const mode = input.mode ?? 'value';
        const choice = choiceOf(input.target, input.field);
        if (!choice) problems.push(`${input.key}: the case has no patch or group ${input.target} with a field ${input.field}.`);
        else if (!choice.modes.includes(mode)) problems.push(`${input.key}: ${input.field} on ${input.target} is ${choice.type ?? 'set differently on its patches'}, which ${choice.modes.length ? `takes a ${choice.modes.join(' or a ')}, not a ${mode}` : 'an input cannot set: it sets a fixedValue, fixedGradient, mixed, externalCoupled or externalCoupledTemperature condition'}.`);
        if (set.has(`${input.target} ${input.field}`)) problems.push(`${input.field} on ${input.target} is set by two inputs.`);
        set.add(`${input.target} ${input.field}`);
        const start = Number(input.start);
        if (!Number.isFinite(start)) problems.push(`${input.key}: its start value is not a number.`);
        return { key: input.key, label: String(input.label || input.key), target: input.target, field: input.field, mode, start };
    });
    const outputs = (choices.outputs ?? []).map((output) => {
        claim(output.key, 'An output');
        if (output.kind === 'window') return { key: output.key, label: String(output.label || output.key), kind: 'window' };
        const scale = Number(output.scale ?? 1);
        if (!Number.isFinite(scale)) problems.push(`${output.key}: its scale is not a number.`);
        if (/[;\n*]/.test(String(output.unit ?? ''))) problems.push(`${output.key}: a unit has no ";", "*" or line break.`);
        if (output.kind === 'probe') {
            const point = Array.isArray(output.point) ? output.point.map(Number) : [];
            if (point.length !== 3 || !point.every(Number.isFinite)) problems.push(`${output.key}: a probe's point is three numbers, x, y and z in metres.`);
            if (!foamCase.fields.some((field) => field.name === output.field)) problems.push(`${output.key}: the case has no scalar field ${output.field} for a probe to read.`);
            return { key: output.key, label: String(output.label || output.key), kind: 'probe', point, field: output.field, scale, unit: String(output.unit ?? '').trim() };
        }
        if (output.kind === 'volume') {
            const zoneIssue = zoneProblem(output.key, output.zone);
            if (zoneIssue) problems.push(zoneIssue);
            if (!scalarField(output.field)) problems.push(`${output.key}: the case has no scalar field ${output.field} to read over a volume.`);
            if (!reductions.includes(output.reduction)) problems.push(`${output.key}: a volume output is the average, total, minimum or maximum over the cells.`);
            return { key: output.key, label: String(output.label || output.key), kind: 'volume', zone: output.zone, field: output.field, reduction: output.reduction, scale, unit: String(output.unit ?? '').trim() };
        }
        const choice = choiceOf(output.target, output.field);
        if (!choice) problems.push(`${output.key}: the case has no patch or group ${output.target} with a field ${output.field}.`);
        else if (!choice.columns.includes(output.column)) problems.push(`${output.key}: OpenFOAM writes ${choice.columns.length ? choice.columns.join(', ') : 'different columns on its patches'} for ${output.field} on ${output.target}, not ${output.column}.`);
        if (!reductions.includes(output.reduction)) problems.push(`${output.key}: an output is the average, total, minimum or maximum over the patches.`);
        return { key: output.key, label: String(output.label || output.key), target: output.target, field: output.field, column: output.column, reduction: output.reduction, scale, unit: String(output.unit ?? '').trim() };
    });
    if (!outputs.some((output) => output.kind !== 'window')) problems.push('Choose at least one output, such as an outlet\'s temperature.');
    if (outputs.some((output) => output.kind === 'probe') && !inputs.some((input) => !input.kind) && !outputs.some((output) => !output.kind)) problems.push('A probe is read when OpenFOAM hands over, which it does through a patch: choose at least one input or patch output too.');
    else if ((outputs.some((output) => output.kind === 'volume') || inputs.some((input) => input.kind === 'source')) && !inputs.some((input) => !input.kind) && !outputs.some((output) => !output.kind)) problems.push('A source or volume is read and written when OpenFOAM hands over, which it does through a patch: choose at least one patch input or output too.');
    const run = { windowSteps: 5, runUntil: foamCase.endTime ?? 1, solver: '', processes: 1, openfoam: '', keepRuns: 'no', ...(choices.run ?? {}) };
    if (!Number.isInteger(run.windowSteps) || run.windowSteps < 1) problems.push('Time steps per window must be a whole number, at least 1.');
    if (!Number.isInteger(run.processes) || run.processes < 1) problems.push('Processes must be a whole number, at least 1.');
    if (run.processes > 1 && foamCase.subdomains === null) problems.push('To run on several processes the case needs system/decomposeParDict.');
    if (!(typeof run.runUntil === 'number' && run.runUntil > 0)) problems.push('Run until must be a time above 0.');
    if (!['no', 'yes'].includes(run.keepRuns)) problems.push('Keep run folders is no or yes.');
    for (const key of ['solver', 'openfoam']) run[key] = String(run[key] ?? '').trim();
    if (run.solver && !namePattern.test(run.solver)) problems.push(`The solver is a program's name, such as ${foamCase.application || 'buoyantFoam'}.`);
    if (!run.solver && !foamCase.application) problems.push('Name the solver: the case\'s controlDict names no application.');
    const globalTimeStep = foamCase.deltaT * run.windowSteps;
    const windows = Math.round(run.runUntil / globalTimeStep);
    if (Number.isFinite(windows) && windows > maximumWindows) problems.push(`Running until ${run.runUntil} s takes ${windows} windows, more than ${maximumWindows}: take more time steps per window or a shorter run.`);
    return { inputs, outputs, run: { ...run, globalTimeStep, windows }, problems };
}

// The model: an input-port node per input, the OpenFOAM node with a state per output, the ports and the run configuration.
export function buildDocument({ name, folder, suiteVersion, inputs, outputs, run }) {
    const nodes = [];
    const ports = [];
    let portKey = 1;
    inputs.forEach((input, index) => {
        const stateId = 101 + index;
        nodes.push({
            id: 2 + index, name: input.label, type: 'generic', position: [-8, (inputs.length - 1) * 1.5 - index * 3, 0],
            states: [{ id: stateId, name: input.label, symbol: input.key, initialValue: input.start, unit: inputUnit(input), kind: 'update' }],
            sourceTerms: []
        });
        ports.push({ key: portKey++, stateId, direction: 'in' });
    });
    const states = [];
    const programOutputs = [];
    let stateId = 1001;
    for (const output of outputs) {
        const timing = output.kind === 'window';
        states.push({ id: stateId, name: output.label, symbol: output.key, initialValue: 0, unit: timing ? 's' : outputUnit(output), kind: 'update' });
        programOutputs.push({ key: output.key, stateId, setsValue: true });
        if (!timing) ports.push({ key: portKey++, stateId, direction: 'out' });
        stateId += 1;
    }
    nodes.push({
        id: 1, name, type: 'generic', position: [0, 0, 0], states, sourceTerms: [],
        implementation: {
            kind: 'plugin', pluginId: 'konjugate.openfoam', pluginVersion: suiteVersion, providerId, providerKind: 'computationalNode', providerApiVersion: 1,
            settings: {
                case: { path: folder }, inputs: inputsText(inputs), outputs: outputsText(outputs),
                solver: run.solver, processes: run.processes, openfoam: run.openfoam, keepRuns: run.keepRuns
            },
            bindings: inputs.map((input, index) => ({ key: input.key, kind: 'state', stateId: 101 + index })),
            outputs: programOutputs
        }
    });
    // Ids are unique across the document: nodes 1 and 2 up, states 101 up and 1001 up.
    const configuration = { id: 900, name: `${run.windowSteps} time step${run.windowSteps === 1 ? '' : 's'} a window`, globalTimeStep: run.globalTimeStep, outputInterval: run.globalTimeStep, targetTime: run.runUntil };
    return { format: 'konjugate', version: 1, name, nodes, edges: [], runConfigurations: [configuration], activeRunConfigurationId: configuration.id, component: { name, ports } };
}

export default async function importCase({ files, helpers, options = {} }) {
    const caseFiles = files.filter((file) => file.role === 'case');
    if (!caseFiles.length) return refused('Choose the OpenFOAM case\'s folder first.');
    const folder = caseFiles[0].folder;
    const texts = Object.fromEntries(caseFiles.map((file) => [file.name, file.text]));
    let foamCase;
    try {
        foamCase = readCase(texts);
    } catch (error) {
        if (error instanceof CaseProblem) return refused(error.message);
        throw error;
    }
    const errors = [];
    const warnings = [];
    if (foamCase.adjustTimeStep) errors.push('The case adjusts its time step (adjustTimeStep in system/controlDict). Konjugate couples it a fixed number of time steps a window, so set adjustTimeStep no and choose its deltaT.');
    if (!(foamCase.deltaT > 0)) errors.push('The case\'s system/controlDict has no deltaT.');
    if (!foamCase.hasMesh) warnings.push('The case has no mesh yet: its patches are read from system/blockMeshDict, and the node runs blockMesh when a run starts. A case whose mesh is made by more than blockMesh (snappyHexMesh, an Allrun script) needs its mesh made first.');
    if (!foamCase.fields.length) errors.push(`The case has no scalar fields in its start folder, ${foamCase.startFolder}.`);
    if (foamCase.fields.length && !foamCase.fields.some((field) => field.name === 'T')) warnings.push('The case has no temperature field T: nothing is suggested, so choose the inputs and outputs yourself.');
    if (foamCase.startFrom !== 'startTime' || foamCase.startTime !== 0) warnings.push('Each run starts from the case\'s start time folder, as the case does, not from its latest results.');
    const folderName = String(folder ?? '').split(/[\\/]/).filter(Boolean).at(-1) ?? 'OpenFOAM case';
    if (errors.length) return { ok: false, report: { errors, warnings, summary: {} } };
    if (options.stage === 'read') {
        return {
            ok: true,
            data: { folderName, foamCase: { ...foamCase, fields: foamCase.fields.map((field) => field.name) }, targets: targets(foamCase), choices: choicesFor(foamCase), suggested: suggestions(foamCase) },
            report: report({ solver: foamCase.application, deltaT: foamCase.deltaT, patches: foamCase.patches.length, fields: foamCase.fields.length }, warnings)
        };
    }
    const choices = checkedChoices(foamCase, options);
    if (choices.problems.length) return { ok: false, report: { errors: choices.problems, warnings, summary: {} } };
    const packageJson = await helpers.readPackageJson('package.json').catch(() => null);
    const suiteVersion = packageJson?.suite?.version ?? packageJson?.version;
    if (!suiteVersion) return refused('This window was not installed with its OpenFOAM plugin: install the OpenFOAM suite again.');
    const name = String(options.name || folderName).slice(0, 80);
    const document = buildDocument({ name, folder, suiteVersion, ...choices });
    const summary = { name, inputs: choices.inputs.length, outputs: choices.outputs.length, globalTimeStep: choices.run.globalTimeStep, windows: choices.run.windows };
    return { ok: true, document, parameterIndex: [], data: summary, report: report(summary, warnings) };
}
