/* Copyright © 2026 Zenin Easa Panthakkalakath */
/* SPDX-License-Identifier: MPL-2.0 */

// The OpenFOAM window: looks for OpenFOAM and Python, reads a case's folder through the importer (its first step, `stage: 'read'`), offers
// its inputs and outputs, and builds the model of one OpenFOAM node (the importer's second step) to open in the canvas or save as a
// component.

const launcher = window.konjugateLauncher;
const importerId = 'case';
const element = (id) => document.getElementById(id);
const state = { read: null, inputs: [], outputs: [] };
const reductions = ['average', 'total', 'minimum', 'maximum'];
const columnNames = { value: 'value', snGrad: 'normal gradient', refValue: 'reference value', refGrad: 'reference gradient', valueFraction: 'value fraction', area: 'face area', Twall: 'wall temperature', Tfluid: 'fluid temperature', qDot: 'heat flux into the fluid', htc: 'heat transfer coefficient' };

function make(tag, properties = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(properties)) {
        if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key in node) node[key] = value;
        else node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
}

function showMessages(list, report, extra = []) {
    list.replaceChildren(
        ...(report?.errors ?? []).map((text) => make('li', { className: 'error', textContent: text })),
        ...extra.filter(Boolean).map((text) => make('li', { className: 'error', textContent: text })),
        ...(report?.warnings ?? []).map((text) => make('li', { className: 'warning', textContent: text }))
    );
}

function setStatus(id, text, kind = '') {
    element(id).textContent = text;
    element(id).className = `status${kind ? ` ${kind}` : ''}`;
}

// OpenFOAM: an openfoam<version> command (openfoam.com's packages), else its programs on the PATH. Python: the node program runs in it.
async function check() {
    setStatus('openfoamStatus', 'Looking for OpenFOAM…');
    const answer = await launcher.checkPrograms(['openfoam*', 'blockMesh', 'mpirun']);
    if (!answer.ok) {
        setStatus('openfoamStatus', answer.message, 'warning');
        element('openfoamHint').hidden = false;
    } else {
        const wrappers = answer.programs['openfoam*'].paths.filter((path) => /openfoam\d+(\.exe)?$/i.test(path));
        const mpi = answer.programs.mpirun.found ? '' : ' No mpirun was found, so run on one process.';
        if (wrappers.length) {
            setStatus('openfoamStatus', `OpenFOAM found: ${wrappers.join(', ')}.${mpi}`, 'ok');
            element('openfoamHint').hidden = true;
        } else if (answer.programs.blockMesh.found) {
            setStatus('openfoamStatus', `OpenFOAM's programs are on the PATH (${answer.programs.blockMesh.paths[0]}).${mpi}`, 'ok');
            element('openfoamHint').hidden = true;
        } else {
            setStatus('openfoamStatus', 'No OpenFOAM was found on the PATH Konjugate was started with.', 'warning');
            element('openfoamHint').hidden = false;
        }
    }
    const python = await launcher.checkPython(['json']);
    if (python.ok && python.found) setStatus('pythonStatus', `The node runs in ${python.interpreter}${python.version ? ` (Python ${python.version})` : ''}.`, 'ok');
    else setStatus('pythonStatus', python.ok ? 'No Python was found: the node runs in Python. Choose one under Settings › Providers › Python.' : python.message, 'warning');
}

const numberField = (value, attributes = {}) => make('input', { type: 'number', step: 'any', value: String(value ?? ''), ...attributes });
const select = (values, value, labels = {}) => {
    const node = make('select', {}, values.map((option) => make('option', { value: option, textContent: labels[option] ?? option })));
    node.value = values.includes(value) ? value : values[0] ?? '';
    return node;
};
const choiceOf = (target, field) => state.read?.choices.find((choice) => choice.target === target && choice.field === field);
const targetNames = () => state.read.targets.map((target) => target.name);
const targetLabels = () => Object.fromEntries(state.read.targets.map((target) => [target.name, target.kind === 'group' ? `${target.name} (${target.patches.join(', ')})` : target.name]));
const fieldNames = () => state.read.foamCase.fields;
// A cell zone for a source or volume: a list of all and blockMesh's zones, or a name to type for a meshed case, whose zones the node checks.
function zoneField(item) {
    const zones = state.read.foamCase.cellZones;
    if (zones === null) {
        const typed = make('input', { type: 'text', value: item.zone, size: 10, title: 'A cell zone of the mesh, or all' });
        typed.addEventListener('input', () => { item.zone = typed.value.trim(); changed(); });
        return typed;
    }
    const chosen = select(['all', ...zones], item.zone, { all: 'all cells' });
    chosen.addEventListener('change', () => { item.zone = chosen.value; changed(); });
    return chosen;
}

function renderInputs() {
    const body = element('inputsTable').querySelector('tbody');
    body.replaceChildren(...state.inputs.map((input, index) => {
        const use = make('input', { type: 'checkbox', checked: input.chosen !== false });
        use.addEventListener('change', () => { input.chosen = use.checked; changed(); });
        const key = make('input', { type: 'text', value: input.key, size: 16 });
        key.addEventListener('input', () => { input.key = key.value.trim(); changed(); });
        if (input.kind === 'source') {
            // Heat added in a cell zone or all cells, a total in watts, through the case's fvOptions.
            const start = numberField(input.start);
            start.addEventListener('input', () => { input.start = Number(start.value); changed(); });
            const remove = make('button', { type: 'button', className: 'link', textContent: 'Remove' });
            remove.addEventListener('click', () => { state.inputs.splice(index, 1); renderInputs(); changed(); });
            return make('tr', {}, [make('td', {}, [use]), make('td', {}, [key]), make('td', {}, [zoneField(input)]), make('td', { textContent: input.field }), make('td', { className: 'hint', textContent: 'heat (W)' }), make('td', {}, [start]), make('td', {}, [remove])]);
        }
        const target = select(targetNames(), input.target, targetLabels());
        const field = select(fieldNames(), input.field);
        const choice = choiceOf(input.target, input.field);
        const modes = choice?.modes.length ? choice.modes : ['value'];
        const mode = select(modes, input.mode);
        mode.disabled = !choice?.modes.length;
        const reset = () => { const next = choiceOf(input.target, input.field); input.mode = next?.modes.includes(input.mode) ? input.mode : next?.modes[0] ?? 'value'; if (next?.start !== null && next?.start !== undefined) input.start = next.start; renderInputs(); changed(); };
        target.addEventListener('change', () => { input.target = target.value; reset(); });
        field.addEventListener('change', () => { input.field = field.value; reset(); });
        mode.addEventListener('change', () => { input.mode = mode.value; changed(); });
        const start = numberField(input.start);
        start.addEventListener('input', () => { input.start = Number(start.value); changed(); });
        const note = choice && !choice.modes.length ? make('span', { className: 'hint', textContent: ` ${choice.type ?? 'differs on its patches'}: not settable` }) : '';
        const remove = make('button', { type: 'button', className: 'link', textContent: 'Remove' });
        remove.addEventListener('click', () => { state.inputs.splice(index, 1); renderInputs(); changed(); });
        return make('tr', {}, [make('td', {}, [use]), make('td', {}, [key]), make('td', {}, [target]), make('td', {}, [field]), make('td', {}, [mode, note]), make('td', {}, [start]), make('td', {}, [remove])]);
    }));
}

function renderOutputs() {
    const body = element('outputsTable').querySelector('tbody');
    body.replaceChildren(...state.outputs.map((output, index) => {
        const use = make('input', { type: 'checkbox', checked: output.chosen !== false });
        use.addEventListener('change', () => { output.chosen = use.checked; changed(); });
        const key = make('input', { type: 'text', value: output.key, size: 16 });
        key.addEventListener('input', () => { output.key = key.value.trim(); changed(); });
        if (output.kind === 'window') {
            return make('tr', {}, [make('td', {}, [use]), make('td', {}, [key]), make('td', { colSpan: 5, textContent: 'Seconds the last window took' }), make('td', { textContent: 's' }), make('td')]);
        }
        const remove = make('button', { type: 'button', className: 'link', textContent: 'Remove' });
        remove.addEventListener('click', () => { state.outputs.splice(index, 1); renderOutputs(); changed(); });
        const scale = numberField(output.scale);
        scale.addEventListener('input', () => { output.scale = Number(scale.value); changed(); });
        const unit = make('input', { type: 'text', value: output.unit, size: 6, placeholder: 'own' });
        unit.addEventListener('input', () => { output.unit = unit.value.trim(); changed(); });
        if (output.kind === 'volume') {
            // A field over a cell zone or all cells at each window's end.
            const field = select(fieldNames(), output.field);
            field.addEventListener('change', () => { output.field = field.value; changed(); });
            const reduction = select(reductions, output.reduction);
            reduction.addEventListener('change', () => { output.reduction = reduction.value; changed(); });
            return make('tr', {}, [make('td', {}, [use]), make('td', {}, [key]), make('td', {}, [zoneField(output)]), make('td', {}, [field]), make('td', { className: 'hint', textContent: 'over the cells' }), make('td', {}, [reduction]), make('td', {}, [scale]), make('td', {}, [unit]), make('td', {}, [remove])]);
        }
        if (output.kind === 'probe') {
            // A point inside the flow, in metres: the field's value in the cell that holds it.
            const axes = output.point.map((value, axis) => {
                const coordinate = make('input', { type: 'number', step: 'any', value: String(value), title: `${'xyz'[axis]} (m)`, className: 'coordinate' });
                coordinate.addEventListener('input', () => { output.point[axis] = Number(coordinate.value); changed(); });
                return coordinate;
            });
            const field = select(fieldNames(), output.field);
            field.addEventListener('change', () => { output.field = field.value; changed(); });
            return make('tr', {}, [make('td', {}, [use]), make('td', {}, [key]), make('td', { className: 'point' }, [make('span', { className: 'hint', textContent: 'point (m) ' }), ...axes]), make('td', {}, [field]), make('td', { colSpan: 2, className: 'hint', textContent: 'in the cell that holds the point' }), make('td', {}, [scale]), make('td', {}, [unit]), make('td', {}, [remove])]);
        }
        const target = select(targetNames(), output.target, targetLabels());
        const field = select(fieldNames(), output.field);
        const columns = (choiceOf(output.target, output.field)?.columns ?? []).filter((column) => column !== 'area');
        const column = select(columns.length ? columns : ['value'], output.column, columnNames);
        const reset = () => { const next = (choiceOf(output.target, output.field)?.columns ?? []).filter((name) => name !== 'area'); output.column = next.includes(output.column) ? output.column : next[0] ?? 'value'; renderOutputs(); changed(); };
        target.addEventListener('change', () => { output.target = target.value; reset(); });
        field.addEventListener('change', () => { output.field = field.value; reset(); });
        column.addEventListener('change', () => { output.column = column.value; changed(); });
        const reduction = select(reductions, output.reduction);
        reduction.addEventListener('change', () => { output.reduction = reduction.value; changed(); });
        return make('tr', {}, [make('td', {}, [use]), make('td', {}, [key]), make('td', {}, [target]), make('td', {}, [field]), make('td', {}, [column]), make('td', {}, [reduction]), make('td', {}, [scale]), make('td', {}, [unit]), make('td', {}, [remove])]);
    }));
}

function updateHints() {
    const deltaT = state.read?.foamCase.deltaT;
    if (!deltaT) return;
    const steps = Number(element('windowStepsField').value);
    const window = deltaT * steps;
    element('windowHint').textContent = Number.isInteger(steps) && steps > 0 ? `of ${deltaT} s: a window of ${Number(window.toPrecision(12))} s` : '';
    const windows = Math.round(Number(element('runUntilField').value) / window);
    element('costHint').textContent = Number.isFinite(windows) && windows > 0 ? `${windows} windows, ${windows} s at least` : '';
}

// A change to what is chosen makes the built model stale until it is built again.
function changed() {
    element('buildStatus').textContent = '';
    element('buildMessages').replaceChildren();
    updateHints();
}

async function readCase() {
    setStatus('caseStatus', 'Reading the case…');
    const answer = await launcher.runImport(importerId, { stage: 'read' });
    if (!answer.ok || !answer.data) {
        setStatus('caseStatus', 'The case could not be read.', 'warning');
        showMessages(element('caseMessages'), answer.report, answer.ok ? [] : [answer.message]);
        for (const id of ['wiringStep', 'runStep', 'buildStep']) element(id).hidden = true;
        return;
    }
    const { folderName, foamCase, targets, suggested } = answer.data;
    state.read = answer.data;
    state.inputs = suggested.inputs.map((input) => ({ ...input, chosen: true }));
    state.outputs = suggested.outputs.map((output) => ({ ...output, chosen: output.chosen !== false }));
    setStatus('caseStatus', `${folderName}: ${foamCase.application || 'no solver named'}, time step ${foamCase.deltaT} s, ${foamCase.patches.length} patches, fields ${foamCase.fields.join(', ')}.`, 'ok');
    showMessages(element('caseMessages'), answer.report);
    element('caseFacts').textContent = `Patches: ${targets.filter((target) => target.kind === 'patch').map((target) => `${target.name} (${target.type}${target.faces ? `, ${target.faces} faces` : ''})`).join(', ')}.${targets.some((target) => target.kind === 'group') ? ` Groups: ${targets.filter((target) => target.kind === 'group').map((target) => `${target.name} (${target.patches.join(', ')})`).join(', ')}.` : ''}`;
    element('nameField').value = folderName;
    element('solverField').placeholder = foamCase.application || 'buoyantFoam';
    element('runUntilField').value = String(foamCase.endTime ?? 1);
    element('processesField').value = String(foamCase.subdomains ?? 1);
    renderInputs();
    renderOutputs();
    updateSourceButton();
    for (const id of ['wiringStep', 'runStep', 'buildStep']) element(id).hidden = false;
    changed();
}

function choices() {
    const number = (id) => Number(element(id).value);
    return {
        name: element('nameField').value.trim(),
        inputs: state.inputs.filter((input) => input.chosen !== false),
        outputs: state.outputs.filter((output) => output.chosen !== false),
        run: {
            windowSteps: number('windowStepsField'), runUntil: number('runUntilField'), processes: number('processesField'),
            solver: element('solverField').value.trim(), openfoam: element('openfoamField').value.trim(), keepRuns: element('keepRunsField').checked ? 'yes' : 'no'
        }
    };
}

async function build() {
    setStatus('buildStatus', 'Building the model…');
    const answer = await launcher.runImport(importerId, choices());
    showMessages(element('buildMessages'), answer.report, answer.ok ? [] : [answer.message]);
    if (!answer.ok || !answer.imported) {
        setStatus('buildStatus', 'The model was not built.', 'warning');
        return false;
    }
    element('buildStatus').className = 'status ok';
    return true;
}

element('helpButton').addEventListener('click', () => launcher.openPage('gettingStarted'));
element('checkButton').addEventListener('click', check);
element('chooseFolderButton').addEventListener('click', async () => {
    const answer = await launcher.chooseFile(importerId, 'case');
    if (!answer.ok) { setStatus('caseStatus', answer.message, 'warning'); return; }
    if (answer.chosen) await readCase();
});
// A button for each sample the suite ships (its manifest's samples), each saying what it is.
function renderSamples(importer) {
    const samples = importer?.samples ?? [];
    element('samplesRow').hidden = !samples.length;
    element('sampleButtons').replaceChildren(...samples.map((sample) => {
        const button = make('button', { type: 'button', textContent: sample.label, title: sample.description, dataset: { sample: sample.sampleId } });
        button.addEventListener('click', async () => {
            const answer = await launcher.useSample(importerId, sample.sampleId);
            if (!answer.ok) { setStatus('caseStatus', answer.message, 'warning'); return; }
            await readCase();
        });
        return button;
    }));
}
const freeKey = (list, base) => {
    const taken = new Set(list.map((item) => item.key));
    let key = base;
    for (let count = 2; taken.has(key); count += 1) key = `${base}${count}`;
    return key;
};
element('addInputButton').addEventListener('click', () => {
    const settable = state.read.choices.find((choice) => choice.modes.length) ?? state.read.choices[0];
    state.inputs.push({ key: freeKey(state.inputs, 'input'), label: '', target: settable.target, field: settable.field, mode: settable.modes[0] ?? 'value', start: settable.start ?? 0, chosen: true });
    renderInputs();
    changed();
});
element('addOutputButton').addEventListener('click', () => {
    const first = state.read.choices[0];
    state.outputs.push({ key: freeKey(state.outputs, 'output'), label: '', target: first.target, field: first.field, column: first.columns.find((column) => column !== 'area') ?? 'value', reduction: 'average', scale: 1, unit: '', chosen: true });
    renderOutputs();
    changed();
});
element('addProbeButton').addEventListener('click', () => {
    const field = fieldNames().includes('T') ? 'T' : fieldNames()[0];
    state.outputs.push({ key: freeKey(state.outputs, 'probe'), label: '', kind: 'probe', point: [0, 0, 0], field, scale: 1, unit: '', chosen: true });
    renderOutputs();
    changed();
});
element('addSourceButton').addEventListener('click', () => {
    const field = state.read.foamCase.energyField;
    state.inputs.push({ key: freeKey(state.inputs, 'heating'), label: '', kind: 'source', zone: 'all', field, start: 0, chosen: true });
    renderInputs();
    changed();
});
element('addVolumeButton').addEventListener('click', () => {
    const field = fieldNames().includes('T') ? 'T' : fieldNames()[0];
    state.outputs.push({ key: freeKey(state.outputs, 'average'), label: '', kind: 'volume', zone: 'all', field, reduction: 'average', scale: 1, unit: '', chosen: true });
    renderOutputs();
    changed();
});
// A heat source needs the energy field of a thermophysical model.
function updateSourceButton() {
    element('addSourceButton').hidden = !state.read?.foamCase.energyField;
}
for (const id of ['windowStepsField', 'runUntilField']) element(id).addEventListener('input', changed);
element('openButton').addEventListener('click', async () => {
    if (!(await build())) return;
    const opened = await launcher.openInCanvas(null, { focus: true });
    element('buildStatus').textContent = opened.ok ? 'Opened in the canvas, with its run settings chosen. Run it there; each window takes as long as OpenFOAM does, a second at least.' : opened.message;
});
element('saveButton').addEventListener('click', async () => {
    if (!(await build())) return;
    const saved = await launcher.saveComponent();
    element('buildStatus').textContent = !saved.ok ? saved.message : saved.saved ? `Saved as ${saved.fileName}. Add › Component from file… places it in any model; its global step must stay a whole number of the case's time steps.` : '';
});

check();
const manifest = await launcher.getManifest();
if (manifest.ok) renderSamples(manifest.importers?.find((importer) => importer.importerId === importerId));
if (manifest.ok && manifest.files?.case?.length) await readCase();
