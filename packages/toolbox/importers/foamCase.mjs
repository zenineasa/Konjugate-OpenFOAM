/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

// What the OpenFOAM window needs to know of a case, read from its dictionaries as the node program reads them
// (packages/engine/foamDictionary.py): its solver and time step, its mesh's patches and their groups, and each scalar field's boundary
// condition on each patch, which says whether an input can set it and which columns OpenFOAM writes for it.

export class CaseProblem extends Error {}

const tokenPattern = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|#\{[\s\S]*?#\}|"(?:[^"\\]|\\.)*"|[{}();[\]]|[^\s{}();"[\]]+/g;

function tokens(text) {
    const found = [];
    for (const match of text.matchAll(tokenPattern)) {
        const value = match[0];
        if (/^\s/.test(value) || value.startsWith('//') || value.startsWith('/*')) continue;
        found.push(value);
    }
    return found;
}

// { key: value } with a value a dictionary or a list of items (a word, a string without its quotes, a list, or [name, dictionary]).
export function parseDictionary(text, name = 'dictionary') {
    const list = tokens(text);
    let index = 0;
    const fail = (why) => { throw new CaseProblem(`${name} cannot be read: ${why}.`); };
    const take = () => { if (index >= list.length) fail('it ends before it should'); return list[index++]; };
    const item = (token) => {
        if (token === '(') return listOf();
        if (token === '{') return dictionary(true);
        return token.startsWith('"') ? token.slice(1, -1) : token;
    };
    function listOf() {
        const items = [];
        for (;;) {
            const token = take();
            if (token === ')') return items;
            if (list[index] === '{' && token !== '(' && token !== '{') { index += 1; items.push([token.replace(/^"|"$/g, ''), dictionary(true)]); } else items.push(item(token));
        }
    }
    function dictionary(closing) {
        const entries = {};
        for (;;) {
            if (index >= list.length) { if (closing) fail('a { is not closed'); return entries; }
            const token = take();
            if (token === '}') { if (!closing) fail('a } closes nothing'); return entries; }
            if (token === ';') continue;
            if (token.startsWith('#')) { if (!token.startsWith('#{') && list[index] && !/^[{}();]$/.test(list[index])) index += 1; continue; }
            const key = token.startsWith('"') ? token.slice(1, -1) : token;
            if (list[index] === '{') { index += 1; entries[key] = dictionary(true); continue; }
            const values = [];
            for (;;) {
                const next = take();
                if (next === ';') break;
                if (next === '}' || next === ')') fail(`the entry ${key} is not ended with ;`);
                values.push(item(next));
            }
            entries[key] = values;
        }
    }
    return dictionary(false);
}

export const word = (dictionary, key, fallback = null) => (Array.isArray(dictionary?.[key]) && typeof dictionary[key][0] === 'string' ? dictionary[key][0] : fallback);
export const number = (dictionary, key, fallback = null) => { const value = Number(word(dictionary, key)); return word(dictionary, key) !== null && Number.isFinite(value) ? value : fallback; };
export const switchOn = (dictionary, key) => ['yes', 'on', 'true', 'y', 't'].includes(String(word(dictionary, key, '')).toLowerCase());
export function words(dictionary, key) {
    let values = dictionary?.[key] ?? [];
    while (values.length > 1 && typeof values[0] === 'string' && (values[0].startsWith('List<') || /^\d+$/.test(values[0]))) values = values.slice(1);
    if (values.length === 1 && Array.isArray(values[0])) return values[0].filter((value) => typeof value === 'string');
    return values.filter((value) => typeof value === 'string');
}

// A mesh's patches from constant/polyMesh/boundary, in its order.
export function readBoundary(text) {
    const list = tokens(text);
    let depth = 0;
    let start = -1;
    for (let index = 0; index < list.length; index += 1) {
        if (list[index] === '{') depth += 1;
        else if (list[index] === '}') depth -= 1;
        else if (list[index] === '(' && depth === 0) { start = index; break; }
    }
    if (start < 0) throw new CaseProblem('constant/polyMesh/boundary lists no patches.');
    const body = parseDictionary(`patches ${list.slice(start).join(' ')} ;`, 'constant/polyMesh/boundary').patches?.[0] ?? [];
    const patches = body.filter(Array.isArray).filter((entry) => entry.length === 2 && typeof entry[0] === 'string').map(([name, entry]) => ({
        name, type: word(entry, 'type', ''), groups: words(entry, 'inGroups'), faces: number(entry, 'nFaces', 0)
    }));
    if (!patches.length) throw new CaseProblem('constant/polyMesh/boundary lists no patches.');
    return patches;
}

// The patches blockMesh will make, from system/blockMeshDict's boundary list and its defaultPatch, for a case with no mesh yet (their face
// counts unknown until it runs).
export function readBlockMeshPatches(text) {
    const dictionary = parseDictionary(text, 'system/blockMeshDict');
    const entries = (dictionary.boundary?.[0] ?? []).filter(Array.isArray).filter((entry) => entry.length === 2 && typeof entry[0] === 'string');
    const patches = entries.map(([name, entry]) => ({ name, type: word(entry, 'type', 'patch'), groups: words(entry, 'inGroups'), faces: 0 }));
    const fallback = dictionary.defaultPatch;
    if (fallback && !Array.isArray(fallback)) patches.push({ name: word(fallback, 'name', 'defaultFaces'), type: word(fallback, 'type', 'empty'), groups: words(fallback, 'inGroups'), faces: 0 });
    if (!patches.length) throw new CaseProblem('system/blockMeshDict names no patches in its boundary list.');
    return patches;
}

// The cell zones blockMesh will make: the names its blocks give between their vertices and their cell counts.
export function readBlockMeshZones(text) {
    const blocks = parseDictionary(text, 'system/blockMeshDict').blocks?.[0] ?? [];
    const zones = [];
    for (let index = 0; index + 2 < blocks.length; index += 1) {
        if (blocks[index] !== 'hex' || !Array.isArray(blocks[index + 1])) continue;
        const name = blocks[index + 2];
        if (typeof name === 'string' && !/Grading$/.test(name) && !zones.includes(name)) zones.push(name);
    }
    return zones;
}

// The energy field a thermophysical model solves for, from constant/thermophysicalProperties: h or e (sensible), ha or ea (absolute).
export function energyField(text) {
    if (text === undefined) return null;
    const energy = word(parseDictionary(text, 'constant/thermophysicalProperties').thermoType, 'energy', '');
    return { sensibleEnthalpy: 'h', absoluteEnthalpy: 'ha', sensibleInternalEnergy: 'e', absoluteInternalEnergy: 'ea' }[energy] ?? null;
}

// The condition a field gives a patch, as OpenFOAM chooses it: its own name, else a group it is in, else a regular expression (last first).
export function conditionOf(boundaryField, patch) {
    const own = boundaryField[patch.name];
    if (own && !Array.isArray(own)) return own;
    for (const group of patch.groups) if (boundaryField[group] && !Array.isArray(boundaryField[group])) return boundaryField[group];
    for (const key of Object.keys(boundaryField).reverse()) {
        const value = boundaryField[key];
        if (Array.isArray(value) || !/[()|.*?[+^$]/.test(key)) continue;
        let pattern = key;
        let flags = '';
        if (pattern.startsWith('(?i)')) { pattern = pattern.slice(4); flags = 'i'; }
        try { if (new RegExp(`^(?:${pattern})$`, flags).test(patch.name)) return value; } catch { /* not a pattern OpenFOAM and JavaScript read alike */ }
    }
    return null;
}

export const patchesIn = (patches, group) => patches.filter((patch) => patch.name === group || patch.groups.includes(group));

// What an input can set on each condition, and the columns OpenFOAM writes for it (the node program's IN_COLUMNS and OUT_COLUMNS).
export const inputModes = { externalCoupled: ['value', 'gradient'], externalCoupledTemperature: ['value', 'gradient'], mixed: ['value', 'gradient'], fixedValue: ['value'], fixedGradient: ['gradient'] };
const mixedTypes = new Set(['mixed', 'inletOutlet', 'outletInlet', 'externalCoupled', 'totalTemperature']);
export function outputColumns(condition) {
    const type = word(condition, 'type', '');
    if (type === 'externalCoupledTemperature') return ['area', word(condition, 'outputTemperature', 'wall') === 'fluid' ? 'Tfluid' : 'Twall', 'qDot', 'htc'];
    if (mixedTypes.has(type)) return ['value', 'snGrad', 'refValue', 'refGrad', 'valueFraction'];
    return ['value', 'snGrad'];
}

// The boundaryField of a field file, its internal field (perhaps a long list) left unread.
function boundaryFieldOf(text, name) {
    const start = /^\s*boundaryField\s*\{/m.exec(text);
    if (!start) throw new CaseProblem(`${name} has no boundaryField.`);
    return parseDictionary(text.slice(start.index), name).boundaryField;
}

// The case, from its files { 'system/controlDict': text, ... } as the folder role gives them.
export function readCase(texts) {
    if (texts['system/controlDict'] === undefined) throw new CaseProblem('The folder has no system/controlDict: choose an OpenFOAM case\'s folder, the one holding system, constant and 0.');
    if (texts['constant/regionProperties'] !== undefined) throw new CaseProblem('The case has several regions (constant/regionProperties): this version couples cases of one region.');
    const control = parseDictionary(texts['system/controlDict'], 'system/controlDict');
    const hasMesh = texts['constant/polyMesh/boundary'] !== undefined;
    if (!hasMesh && texts['system/blockMeshDict'] === undefined) throw new CaseProblem('The case has no mesh (constant/polyMesh) and no system/blockMeshDict to make one: make its mesh first.');
    const patches = hasMesh ? readBoundary(texts['constant/polyMesh/boundary']) : readBlockMeshPatches(texts['system/blockMeshDict']);
    const startFolder = texts['0/U'] !== undefined || Object.keys(texts).some((path) => path.startsWith('0/')) ? '0' : '0.orig';
    const fields = [];
    for (const [path, text] of Object.entries(texts)) {
        const [folder, name, ...rest] = path.split('/');
        if (folder !== startFolder || !name || rest.length) continue;
        const kind = /\bclass\s+(\w+)\s*;/.exec(text.slice(0, 4096))?.[1] ?? '';
        if (kind !== 'volScalarField') continue;
        const boundaryField = boundaryFieldOf(text, path);
        fields.push({ name, conditions: patches.map((patch) => conditionOf(boundaryField, patch)) });
    }
    const decompose = texts['system/decomposeParDict'] === undefined ? null : parseDictionary(texts['system/decomposeParDict'], 'system/decomposeParDict');
    // The points of the case's own probes function objects, which the window offers as outputs: each point with the fields it samples.
    const probes = [];
    for (const [name, entry] of Object.entries(control.functions ?? {})) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || word(entry, 'type', '') !== 'probes') continue;
        const sampled = (entry.fields?.[0] ?? []).filter((item) => typeof item === 'string');
        for (const location of entry.probeLocations?.[0] ?? []) {
            const point = Array.isArray(location) ? location.map(Number) : [];
            if (point.length === 3 && point.every(Number.isFinite)) probes.push({ functionName: name, point, fields: sampled });
        }
    }
    return {
        application: word(control, 'application', ''),
        deltaT: number(control, 'deltaT', null),
        adjustTimeStep: switchOn(control, 'adjustTimeStep'),
        startTime: number(control, 'startTime', 0),
        endTime: number(control, 'endTime', null),
        startFrom: word(control, 'startFrom', 'startTime'),
        hasMesh, startFolder, patches, fields, probes,
        // The cell zones a source or volume may name: blockMesh's, for a case it will mesh; a meshed case's are known only when it runs.
        cellZones: hasMesh ? null : readBlockMeshZones(texts['system/blockMeshDict']),
        energyField: energyField(texts['constant/thermophysicalProperties']),
        subdomains: decompose ? number(decompose, 'numberOfSubdomains', null) : null
    };
}
