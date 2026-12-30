# Copyright © 2026 Zenin Easa Panthakkalakath
# SPDX-License-Identifier: MPL-2.0

"""An OpenFOAM case as a node of a Konjugate model (docs/proposals/solverPlugins.md in Konjugate, recommendation 9).

The node runs the case's solver in a run folder of its own, a copy of the case, and couples to it through OpenFOAM's externalCoupled function
object: one window of the solver's time steps per global step of Konjugate's. At each step it writes the inputs (a uniform value or gradient
on patches) for OpenFOAM to read, hands over, and when OpenFOAM hands back after the window's time steps reads the outputs (an area-weighted
average, a total, a minimum or a maximum over patches). The fields stay with OpenFOAM; only these numbers cross.

    case        the case folder: system/controlDict, constant (with its mesh, or system/blockMeshDict to make one) and its start time's fields
    inputs      one per line or separated by ";":  inletTemperature = inlet T          (a value; T on the patch named inlet)
                                                    wallTemperature = coupleGroup T value
                                                    wallGradient = heated T gradient
                                                    heating = source all h  (a source in a cell zone or all cells; W for h or e)
    outputs     one per line or separated by ";":  outletTemperature = outlet T value average
                                                    heatFlow = coupleGroup T qDot total * 1 W
                                                    hottest = coupleGroup T Twall maximum
                                                    middle = probe 0.38 0 0 T  (a field's value in the cell at a point, metres)
                                                    roomTemperature = volume all T average
                                                    occupied = volume occupied T average  (over a cell zone)
                                                    took = window seconds   (the seconds the last window took)
    solver      the solver to run (empty: the controlDict's application)
    processes   1, or the number of processes to run it on (decomposePar and mpirun)
    openfoam    the command that runs an OpenFOAM program, given the program as its last argument (empty: an openfoam<version> on the PATH,
                as "openfoam2512 -c", or the programs themselves when OpenFOAM's environment is set)
    keepRuns    "yes" keeps each run's folder; otherwise it is removed when the run ends, and kept when OpenFOAM stops on an error

A patch or group named by an input must have a fixedValue (a value), fixedGradient (a gradient), mixed, externalCoupled or
externalCoupledTemperature condition on that field; any patch or group may be an output. A probe reads a scalar field in the cell that holds
its point, through an OpenFOAM probes function object that runs before the coupling, so it gives the value at the window's end; it needs
at least one patch input or output to couple through. Each window is a whole number of the case's time
steps, its global step over its deltaT; the case's own time stepping must be fixed (adjustTimeStep no). OpenFOAM's externalCoupled waits at
least a second between windows (its waitInterval), so a run costs a second a step at least: an output "name = window seconds" says what
each window took.

A source adds to a field's equation, in all cells or a cell zone, as a total over them (for the energy field h or e, in watts), through a
scalarSemiImplicitSource the node writes into the run's system/fvOptions (with the case's own options) and rewrites when the input changes;
OpenFOAM reads it again when the file changes, which the node makes it see at once (runTimeModifiable yes, fileModificationSkew 0), at the
start of the time step after the hand-over, so a new value holds from a window's second time step. A volume output is the volume average,
integral (total), minimum or maximum of a scalar field over all cells or a cell zone at the window's end, through a volFieldValue function
object that runs before the coupling; like a probe it needs a patch input or output to couple through. The case's state is its fields on disk, so this node declines checkpoints: a run cannot be continued or forked from one.
"""

import math
import os
import re
import shlex
import shutil
import subprocess
import tempfile
import time

from konjugate import NodeProvider, NodeProviderDescription, ScalarPort, program_settings

import foamDictionary as foam

KEY = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")
NAME = re.compile(r"^[A-Za-z0-9_.:-]+$")
REDUCTIONS = ("average", "total", "minimum", "maximum")
# The externalCoupled .in columns each condition reads (externalCoupledTemplates.C and the conditions' readData), for a value and for a
# gradient; None where the condition cannot take it.
IN_COLUMNS = {
    "externalCoupled": ("{v} 0 1", "0 {v} 0"),
    "externalCoupledTemperature": ("{v} 0 1", "0 {v} 0"),
    "mixed": ("{v} 0 {v} 0 1", "0 0 0 {v} 0"),
    "fixedValue": ("{v}", None),
    "fixedGradient": (None, "0 {v}"),
}
# The entries that start a condition at an input's first value, so the window before OpenFOAM first reads Konjugate's files (its first
# coupling comes after the first window's time steps) runs with it too; for a value and for a gradient, None where it cannot take it.
SEED_ENTRIES = {
    "externalCoupled": ({"refValue": "uniform {v}", "refGradient": "uniform 0", "valueFraction": "uniform 1", "value": "uniform {v}"}, {"refValue": "uniform 0", "refGradient": "uniform {v}", "valueFraction": "uniform 0"}),
    "mixed": ({"refValue": "uniform {v}", "refGradient": "uniform 0", "valueFraction": "uniform 1", "value": "uniform {v}"}, {"refValue": "uniform 0", "refGradient": "uniform {v}", "valueFraction": "uniform 0"}),
    "fixedValue": ({"value": "uniform {v}"}, None),
    "fixedGradient": (None, {"gradient": "uniform {v}"}),
}
SEED_ENTRIES["externalCoupledTemperature"] = SEED_ENTRIES["externalCoupled"]
# The .out columns by their count on a line (externalCoupledTemplates.C writeData, and externalCoupledTemperature's own).
OUT_COLUMNS = {2: ["value", "snGrad"], 5: ["value", "snGrad", "refValue", "refGrad", "valueFraction"]}
COMMS = "konjugateComms"


class SettingsProblem(ValueError):
    pass


def _entries(text):
    return [part.strip() for part in re.split(r"[;\n]", str(text or "")) if part.strip()]


def parse_inputs(text):
    """[{key, group, field, mode}] from the inputs setting."""
    inputs, keys, targets = [], set(), set()
    for entry in _entries(text):
        key, _, rest = (part.strip() for part in entry.partition("="))
        words = rest.split()
        if KEY.match(key) and len(words) == 3 and words[0] == "source" and words[2] not in ("value", "gradient") and all(NAME.match(word) for word in words):
            # A source in a field's equation over a cell zone (or all cells), a total over its cells.
            if key in keys:
                raise SettingsProblem(f'"{key}" is named twice')
            if ("source " + words[1], words[2]) in targets:
                raise SettingsProblem(f"{words[2]} in {words[1]} is given a source by two inputs")
            keys.add(key)
            targets.add(("source " + words[1], words[2]))
            inputs.append({"key": key, "kind": "source", "zone": words[1], "field": words[2]})
            continue
        if not KEY.match(key) or len(words) not in (2, 3) or not all(NAME.match(word) for word in words[:2]):
            raise SettingsProblem(f'"{entry}": write an input as "name = <patch or group> <field>", with "value" or "gradient" after it if you like, or a source as "name = source <cell zone or all> <field>"')
        mode = words[2] if len(words) == 3 else "value"
        if mode not in ("value", "gradient"):
            raise SettingsProblem(f'"{entry}": an input sets a value or a gradient')
        if key in keys:
            raise SettingsProblem(f'"{key}" is named twice')
        if (words[0], words[1]) in targets:
            raise SettingsProblem(f"{words[1]} on {words[0]} is set by two inputs")
        keys.add(key)
        targets.add((words[0], words[1]))
        inputs.append({"key": key, "group": words[0], "field": words[1], "mode": mode})
    return inputs


def parse_outputs(text, taken=()):
    """[{key, group, field, column, reduction, scale, unit}] from the outputs setting."""
    outputs, keys = [], set(taken)
    for entry in _entries(text):
        key, _, rest = (part.strip() for part in entry.partition("="))
        main, star, scaling = rest.partition("*")
        words = main.split()
        if KEY.match(key) and words and words[0] == "probe" and len(words) != 5:
            raise SettingsProblem(f'"{entry}": write a probe as "name = probe <x> <y> <z> <field>", the point in metres')
        if KEY.match(key) and len(words) == 5 and words[0] == "probe":
            # A field's value in the cell holding a point inside the mesh, as OpenFOAM's probes function object gives it.
            try:
                point = [float(word) for word in words[1:4]]
            except ValueError:
                raise SettingsProblem(f'"{entry}": write a probe as "name = probe <x> <y> <z> <field>", the point in metres') from None
            if not all(math.isfinite(value) for value in point) or not NAME.match(words[4]):
                raise SettingsProblem(f'"{entry}": write a probe as "name = probe <x> <y> <z> <field>", the point in metres')
            if key in keys:
                raise SettingsProblem(f'"{key}" is named twice')
            keys.add(key)
            scale, unit = 1.0, None
            if star:
                parts = scaling.split()
                try:
                    scale = float(parts[0])
                except (IndexError, ValueError):
                    raise SettingsProblem(f'"{entry}": after "*" comes a number, and then a unit if it has one') from None
                unit = " ".join(parts[1:])
            outputs.append({"key": key, "kind": "probe", "point": point, "field": words[4], "scale": scale, "unit": unit})
            continue
        if KEY.match(key) and len(words) == 4 and words[0] == "volume" and words[3] not in REDUCTIONS:
            raise SettingsProblem(f'"{entry}": a volume output is the {", ".join(REDUCTIONS[:-1])} or {REDUCTIONS[-1]} of a field over a cell zone or all cells')
        if KEY.match(key) and len(words) == 4 and words[0] == "volume" and words[3] in REDUCTIONS and all(NAME.match(word) for word in words):
            # The volume average, integral, minimum or maximum of a scalar field over a cell zone (or all cells).
            if key in keys:
                raise SettingsProblem(f'"{key}" is named twice')
            keys.add(key)
            scale, unit = 1.0, None
            if star:
                parts = scaling.split()
                try:
                    scale = float(parts[0])
                except (IndexError, ValueError):
                    raise SettingsProblem(f'"{entry}": after "*" comes a number, and then a unit if it has one') from None
                unit = " ".join(parts[1:])
            outputs.append({"key": key, "kind": "volume", "zone": words[1], "field": words[2], "reduction": words[3], "scale": scale, "unit": unit})
            continue
        if KEY.match(key) and words == ["window", "seconds"] and not star:
            # The seconds the last window took, wall-clock time: a measure of the run, which a fitted version of the node cannot stand in for.
            if key in keys:
                raise SettingsProblem(f'"{key}" is named twice')
            keys.add(key)
            outputs.append({"key": key, "kind": "window"})
            continue
        if not KEY.match(key) or len(words) != 4 or not all(NAME.match(word) for word in words):
            raise SettingsProblem(f'"{entry}": write an output as "name = <patch or group> <field> <column> <average, total, minimum or maximum>", a probe as "name = probe <x> <y> <z> <field>", or a volume as "name = volume <cell zone or all> <field> <average, total, minimum or maximum>"')
        if words[3] not in REDUCTIONS:
            raise SettingsProblem(f'"{entry}": an output is the {", ".join(REDUCTIONS[:-1])} or {REDUCTIONS[-1]} of a column over the patches')
        if key in keys:
            raise SettingsProblem(f'"{key}" is named twice')
        keys.add(key)
        scale, unit = 1.0, None
        if star:
            parts = scaling.split()
            try:
                scale = float(parts[0])
            except (IndexError, ValueError):
                raise SettingsProblem(f'"{entry}": after "*" comes a number, and then a unit if it has one') from None
            unit = " ".join(parts[1:])
        outputs.append({"key": key, "group": words[0], "field": words[1], "column": words[2], "reduction": words[3], "scale": scale, "unit": unit})
    if not any(item.get("kind") in (None, "probe", "volume") for item in outputs):
        raise SettingsProblem('name at least one output, as "outletTemperature = outlet T value average"')
    return outputs


ENERGY_FIELDS = ("h", "e", "ha", "ea")


def unit_of_input(item):
    if item.get("kind") == "source":
        return "W" if item["field"] in ENERGY_FIELDS else ""
    return {"T": "K", "p": "Pa", "p_rgh": "Pa"}.get(item["field"], "") if item["mode"] == "value" else ""


def unit_of_output(item):
    """A unit given after the scale, else the one the column and reduction have when the field is a temperature or a pressure."""
    if item["unit"] is not None:
        return item["unit"]
    if item.get("kind") == "probe" or (item.get("kind") == "volume" and item["reduction"] != "total"):
        return {"T": "K", "p": "Pa", "p_rgh": "Pa"}.get(item["field"], "")
    if item.get("kind") == "volume":
        return ""
    if item["column"] == "qDot":
        return {"total": "W", "average": "W/m2", "minimum": "W/m2", "maximum": "W/m2"}[item["reduction"]]
    if item["column"] == "htc":
        return "W/(m2 K)" if item["reduction"] != "total" else "W/K"
    if item["column"] in ("value", "refValue", "Twall", "Tfluid") and item["reduction"] != "total":
        return {"T": "K", "p": "Pa", "p_rgh": "Pa"}.get(item["field"], "")
    return ""


def read_settings(settings):
    processes = settings.get("processes", 1)
    if processes in ("", None):
        processes = 1
    if isinstance(processes, bool) or not isinstance(processes, (int, float)) or processes != int(processes) or processes < 1:
        raise SettingsProblem("processes must be a whole number, at least 1")
    inputs = parse_inputs(settings.get("inputs", ""))
    outputs = parse_outputs(settings.get("outputs", ""), [item["key"] for item in inputs])
    return {
        "case": str(settings.get("case") or ""),
        "inputs": [item for item in inputs if item.get("kind") is None],
        "sources": [item for item in inputs if item.get("kind") == "source"],
        "ports": inputs,
        "outputs": [item for item in outputs if item.get("kind") is None],
        "probes": [item for item in outputs if item.get("kind") == "probe"],
        "volumes": [item for item in outputs if item.get("kind") == "volume"],
        "timing": [item["key"] for item in outputs if item.get("kind") == "window"],
        "solver": str(settings.get("solver") or "").strip(),
        "processes": int(processes),
        "openfoam": str(settings.get("openfoam") or "").strip(),
        "keepRuns": str(settings.get("keepRuns") or "no").strip().lower() in ("yes", "true", "1"),
    }


def openfoam_command(prefix):
    """How to run an OpenFOAM program line: a function from the line to argv, and a description of it."""
    if prefix:
        parts = shlex.split(prefix)
        return (lambda line: parts + [line]), prefix
    wrappers = []
    for directory in os.environ.get("PATH", "").split(os.pathsep) + ["/usr/bin", "/usr/local/bin"]:
        try:
            names = os.listdir(directory)
        except OSError:
            continue
        for name in names:
            match = re.fullmatch(r"openfoam(\d+)", name)
            path = os.path.join(directory, name)
            if match and os.access(path, os.X_OK):
                wrappers.append((int(match.group(1)), path))
    if wrappers:
        wrapper = max(wrappers)[1]
        return (lambda line: [wrapper, "-c", line]), f"{wrapper} -c"
    return (lambda line: ["/bin/sh", "-c", line]), "the programs on the PATH"


def polygon_area(points):
    """The area of a planar polygon in three dimensions."""
    x = y = z = 0.0
    origin = points[0]
    for first, second in zip(points[1:], points[2:]):
        a = [first[i] - origin[i] for i in range(3)]
        b = [second[i] - origin[i] for i in range(3)]
        x += a[1] * b[2] - a[2] * b[1]
        y += a[2] * b[0] - a[0] * b[2]
        z += a[0] * b[1] - a[1] * b[0]
    return 0.5 * math.sqrt(x * x + y * y + z * z)


def geometry_areas(folder):
    """Each face's area, in order, from externalCoupled's patchPoints and patchFaces: one section a patch, its faces numbering its points."""
    def sections(path):
        text = open(path).read()
        found = []
        for match in re.finditer(r"(?m)^\s*(\d+)\s*\n\s*\(", text):
            body, depth, index = [], 1, match.end()
            start = index
            while depth:
                character = text[index]
                depth += {"(": 1, ")": -1}.get(character, 0)
                index += 1
            found.append(text[start:index - 1])
        return found
    areas = []
    for points_text, faces_text in zip(sections(os.path.join(folder, "patchPoints")), sections(os.path.join(folder, "patchFaces"))):
        points = [tuple(float(value) for value in match.split()) for match in re.findall(r"\(([^()]*)\)", points_text)]
        for count, indices in re.findall(r"(\d+)\(([^()]*)\)", faces_text):
            areas.append(polygon_area([points[int(index)] for index in indices.split()]))
    return areas


def fatal_message(log_path):
    """OpenFOAM's FOAM FATAL message from a log, its words first and where it was raised after them, without the stack trace; else the
    log's last lines."""
    try:
        lines = open(log_path, errors="replace").read().splitlines()
    except OSError:
        return "it left no log"
    for index, line in enumerate(lines):
        if "FOAM FATAL" in line:
            # "--> FOAM FATAL ERROR: (openfoam-2512)" or "--> FOAM FATAL IO ERROR: ...": the words after its colon, if any, open the message.
            head = re.sub(r"^\s*(\[\d+\]\s*)?-*>?\s*FOAM FATAL (IO )?ERROR:?\s*(\(openfoam-[^)]*\))?\s*", "", line).strip()
            words, where = ([head] if head else []), []
            for following in lines[index + 1:index + 30]:
                text = re.sub(r"^\[\d+\]\s*", "", following).strip()
                if text.startswith(("FOAM exiting", "FOAM aborting", "#0", "[stack trace]")) or "stack trace" in text.lower():
                    break
                if not text or set(text) <= set("-="):
                    continue
                (where if text.startswith(("From ", "from ", "in file ", "file: ")) or where else words).append(text)
            message = " ".join(words) or "a FOAM FATAL ERROR"
            return f"{message} ({', '.join(where)})" if where else message
    return " | ".join(line.strip() for line in lines[-8:] if line.strip())


def scalar_field_class(path):
    """The field file's class (volScalarField, volVectorField, ...), read from its header."""
    with open(path, errors="replace") as stream:
        head = stream.read(4096)
    match = re.search(r"\bclass\s+(\w+)\s*;", head)
    return match.group(1) if match else ""


def read_boundary_field(path):
    """A field file's boundaryField, read from its text (its internal field, which may be a long list, skipped)."""
    text = open(path, errors="replace").read()
    start = re.search(r"(?m)^\s*boundaryField\s*\{", text)
    if not start:
        raise SettingsProblem(f"{path} has no boundaryField")
    depth, index = 0, start.end() - 1
    for index in range(start.end() - 1, len(text)):
        depth += {"{": 1, "}": -1}.get(text[index], 0)
        if depth == 0:
            break
    return foam.parse("boundaryField " + text[start.end() - 1:index + 1], path)["boundaryField"]


class OpenfoamNode(NodeProvider):
    def __init__(self):
        self.settings = dict(program_settings())
        self.run_folder = None
        self.solver = None
        self.held = {}
        self.crashed = False

    def describe(self):
        config = read_settings(self.settings)
        inputs = [ScalarPort(item["key"], item["key"], unit_of_input(item)) for item in config["ports"]]
        outputs = [ScalarPort(item["key"], item["key"], unit_of_output(item)) for item in config["outputs"] + config["probes"] + config["volumes"]]
        outputs += [ScalarPort(key, "Seconds the last window took", "s") for key in config["timing"]]
        return NodeProviderDescription("konjugate.openfoam.case", "OpenFOAM case", inputs, outputs, checkpoints=False)

    # ---- before the run ----------------------------------------------------------------------------------------------------------------

    def initialize(self, context):
        if self.run_folder is not None:
            raise RuntimeError("only one OpenFOAM node may run a case with these settings: give the other node settings of its own")
        self.config = config = read_settings(dict(context.settings))
        case = config["case"]
        if not case:
            raise SettingsProblem("choose the case folder on the node's card")
        if not os.path.isfile(os.path.join(case, "system", "controlDict")):
            raise SettingsProblem(f"{case} is not an OpenFOAM case: it has no system/controlDict")
        if os.path.exists(os.path.join(case, "constant", "regionProperties")):
            raise SettingsProblem("the case has several regions (constant/regionProperties): this version couples cases of one region")
        control = foam.parse(open(os.path.join(case, "system", "controlDict")).read(), "controlDict")
        if foam.switch(control, "adjustTimeStep"):
            raise SettingsProblem("the case adjusts its time step (adjustTimeStep in system/controlDict): Konjugate couples it a fixed number of time steps a step, so set adjustTimeStep no")
        self.delta_t = foam.number(control, "deltaT")
        if not self.delta_t or self.delta_t <= 0:
            raise SettingsProblem("the case's system/controlDict has no deltaT")
        self.solver_name = config["solver"] or foam.word(control, "application", "")
        if not self.solver_name or not NAME.match(self.solver_name):
            raise SettingsProblem("name the solver on the node's card: the case's controlDict names no application")
        start = self._start_time(case, control)
        if config["processes"] > 1 and not os.path.isfile(os.path.join(case, "system", "decomposeParDict")):
            raise SettingsProblem(f"to run on {config['processes']} processes the case needs system/decomposeParDict")
        self.command, self.command_description = openfoam_command(config["openfoam"])
        self.run_folder = tempfile.mkdtemp(prefix=f"konjugate-openfoam-{re.sub(r'[^A-Za-z0-9_-]', '', os.path.basename(os.path.normpath(case)))[:40]}-")
        self._copy_case(case, start)
        boundary_path = os.path.join(self.run_folder, "constant", "polyMesh", "boundary")
        if not os.path.isfile(boundary_path):
            if not os.path.isfile(os.path.join(self.run_folder, "system", "blockMeshDict")):
                raise SettingsProblem("the case has no mesh (constant/polyMesh) and no system/blockMeshDict to make one: make its mesh first")
            self._run_to_end("blockMesh")
        self.patches = foam.boundary(open(boundary_path).read(), boundary_path)
        self.groups = self._check_groups(start)
        self.window_steps = None
        self.windows_done = 0
        self._check_probes()
        self._check_volumes_and_sources()
        self.held = {item["key"]: 0.0 for item in config["outputs"] + config["probes"] + config["volumes"]}
        self.held.update({key: 0.0 for key in config["timing"]})

    def _start_time(self, case, control):
        """The start time's folder name, as startFrom says (0.orig serving for 0)."""
        times = sorted((name for name in os.listdir(case) if re.fullmatch(r"[-+]?\d*\.?\d+(e[-+]?\d+)?", name) and os.path.isdir(os.path.join(case, name))), key=float)
        mode = foam.word(control, "startFrom", "startTime")
        if mode == "latestTime" and times:
            return times[-1]
        if mode == "firstTime" and times:
            return times[0]
        wanted = foam.number(control, "startTime", 0.0)
        for name in times:
            if abs(float(name) - wanted) <= 1e-12 * max(1.0, abs(wanted)):
                return name
        if wanted == 0 and os.path.isdir(os.path.join(case, "0.orig")):
            return "0.orig"
        raise SettingsProblem(f"the case has no folder for its start time, {foam.word(control, 'startTime', '0')}")

    def _copy_case(self, case, start):
        """The case into the run folder: system, constant, the start time's fields and what else is at its top, but not its other times,
        its processor folders, its results or an earlier coupling's files."""
        def ignore(directory, names):
            if os.path.normpath(directory) != os.path.normpath(case):
                return []
            skipped = []
            for name in names:
                if name == start:
                    continue
                if re.fullmatch(r"[-+]?\d*\.?\d+(e[-+]?\d+)?", name) or name.startswith("processor") or name in ("postProcessing", "comms", COMMS, "0.orig", "dynamicCode") or name.startswith("log."):
                    skipped.append(name)
            return skipped
        shutil.copytree(case, self.run_folder, ignore=ignore, symlinks=False, dirs_exist_ok=True)
        if start == "0.orig":
            os.rename(os.path.join(self.run_folder, "0.orig"), os.path.join(self.run_folder, "0"))
            self.start = "0"
        else:
            self.start = start

    def _check_groups(self, start):
        """{(group, field): {"read": input or None, "write": [outputs], "patches": [...], "conditions": [type per patch]}}, every one checked."""
        groups = {}
        for item in self.config["inputs"]:
            groups.setdefault((item["group"], item["field"]), {"read": None, "write": []})["read"] = item
        for item in self.config["outputs"]:
            groups.setdefault((item["group"], item["field"]), {"read": None, "write": []})["write"].append(item)
        for (group, field), entry in groups.items():
            patches = foam.patches_in(self.patches, group)
            if not patches:
                raise SettingsProblem(f'the mesh has no patch or group named {group}; it has {", ".join(patch["name"] for patch in self.patches)}')
            path = os.path.join(self.run_folder, self.start, field)
            if not os.path.isfile(path):
                raise SettingsProblem(f"the case has no field {field} in its start time's folder, {self.start}")
            kind = scalar_field_class(path)
            if kind != "volScalarField":
                raise SettingsProblem(f"{field} is a {kind or 'field of an unknown kind'}: the node couples scalar fields, such as T or p")
            boundary_field = read_boundary_field(path)
            conditions = []
            for patch in patches:
                condition = foam.condition_of(boundary_field, patch)
                conditions.append(foam.word(condition, "type", "") if condition else "")
            entry.update(patches=patches, conditions=conditions)
            item = entry["read"]
            if item:
                for patch, condition in zip(patches, conditions):
                    columns = IN_COLUMNS.get(condition)
                    if columns is None:
                        raise SettingsProblem(f'input {item["key"]}: {field} on patch {patch["name"]} is {condition or "not set"}; an input sets a fixedValue, fixedGradient, mixed, externalCoupled or externalCoupledTemperature condition')
                    if columns[0 if item["mode"] == "value" else 1] is None:
                        raise SettingsProblem(f'input {item["key"]}: {field} on patch {patch["name"]} is {condition}, which takes a {"gradient" if item["mode"] == "value" else "value"}, not a {item["mode"]}')
        return groups

    def _check_probes(self):
        """Each probe's field a scalar field of the start time, and something for the coupling to hand over through."""
        for item in self.config["probes"]:
            path = os.path.join(self.run_folder, self.start, item["field"])
            if not os.path.isfile(path):
                raise SettingsProblem(f"probe {item['key']}: the case has no field {item['field']} in its start time's folder, {self.start}")
            kind = scalar_field_class(path)
            if kind != "volScalarField":
                raise SettingsProblem(f'probe {item["key"]}: {item["field"]} is a {kind or "field of an unknown kind"}; a probe reads a scalar field, such as T or p')
        if self.config["probes"] and not self.groups:
            raise SettingsProblem("a probe is read when OpenFOAM hands over, which it does through a patch: give the node at least one patch input or output too")
        self.probe_fields = sorted({item["field"] for item in self.config["probes"]})
        self.probe_points = []
        for item in self.config["probes"]:
            if item["point"] not in self.probe_points:
                self.probe_points.append(item["point"])

    def _cell_zones(self):
        """The names of the mesh's cell zones, from constant/polyMesh/cellZones (its cell lists not parsed)."""
        path = os.path.join(self.run_folder, "constant", "polyMesh", "cellZones")
        if not os.path.isfile(path):
            return []
        with open(path, "rb") as stream:
            text = stream.read().decode("latin-1")
        return re.findall(r"^[ \t]*([A-Za-z0-9_.:-]+)\s*\{\s*type\s+cellZone\s*;", foam._blank_comments(text), re.M)

    def _energy_field(self):
        """The energy field the case's thermophysical model solves for (h or e, sensible or absolute), or None when it has none."""
        path = os.path.join(self.run_folder, "constant", "thermophysicalProperties")
        if not os.path.isfile(path):
            return None
        energy = foam.word(foam.parse(open(path).read(), "thermophysicalProperties").get("thermoType", {}), "energy", "")
        return {"sensibleEnthalpy": "h", "absoluteEnthalpy": "ha", "sensibleInternalEnergy": "e", "absoluteInternalEnergy": "ea"}.get(energy)

    def _check_volumes_and_sources(self):
        """Each volume's field a scalar field of the start time and each source's the energy field or a scalar field, each zone one of the
        mesh's cell zones or all, and a patch for the coupling to hand over through."""
        sources, volumes = self.config["sources"], self.config["volumes"]
        if not sources and not volumes:
            return
        zones = self._cell_zones()
        energy = self._energy_field()
        for item in sources + volumes:
            what = f'{"source" if item["kind"] == "source" else "volume"} {item["key"]}'
            if item["zone"] != "all" and item["zone"] not in zones:
                raise SettingsProblem(f'{what}: the mesh has no cell zone named {item["zone"]}; it has {", ".join(zones) if zones else "none"} (or say all)')
            if item["kind"] == "source" and item["field"] == energy:
                continue
            path = os.path.join(self.run_folder, self.start, item["field"])
            if not os.path.isfile(path):
                solved = f"; its energy field is {energy}" if energy and item["kind"] == "source" else ""
                raise SettingsProblem(f"{what}: the case has no field {item['field']} in its start time's folder, {self.start}{solved}")
            kind = scalar_field_class(path)
            if kind != "volScalarField":
                raise SettingsProblem(f'{what}: {item["field"]} is a {kind or "field of an unknown kind"}; it takes a scalar field, such as T')
        if not self.groups:
            raise SettingsProblem("a source or volume is read and written when OpenFOAM hands over, which it does through a patch: give the node at least one patch input or output too")

    # ---- the run -----------------------------------------------------------------------------------------------------------------------

    def _run_to_end(self, line):
        """An OpenFOAM program run in the run folder to its end, its log kept; stops the run with its FOAM FATAL message when it fails."""
        program = line.split()[0]
        log_path = os.path.join(self.run_folder, f"log.{program}")
        with open(log_path, "w") as log:
            try:
                finished = subprocess.run(self.command(line), cwd=self.run_folder, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
            except OSError as error:
                raise RuntimeError(f"OpenFOAM could not be started with {self.command_description} ({error}): set the OpenFOAM command on the node's card, such as openfoam2512 -c") from None
        if finished.returncode != 0:
            self.crashed = True
            raise RuntimeError(f"{program} stopped: {fatal_message(log_path)} (its log is {log_path})")

    def _configure(self):
        """The run's copy set up for coupling: the case's own externalCoupled function objects switched off, one of Konjugate's added with
        the groups, a window of window_steps time steps and no time-out, and an end time the run never reaches (Konjugate ends it)."""
        system = os.path.join(self.run_folder, "system")
        for name in sorted(os.listdir(system)):
            path = os.path.join(system, name)
            if not os.path.isfile(path):
                continue
            try:
                text = open(path).read()
            except UnicodeDecodeError:
                continue
            blocks = foam.block_of(text, "externalCoupled")
            for start, end in reversed(blocks):
                text = text[:end] + "    enabled false;\n" + text[end:]
            if blocks:
                open(path, "w").write(text)
        # externalCoupled couples the first time it runs and then every calcFrequency time steps. It would run after the first time step,
        # so timeStart holds it until the end of the first window (OpenFOAM v2512 does not hold it with executeInterval, which it ignores
        # for externalCoupled), and the windows end at whole windows from the start.
        self.start_time = float(self.start)
        regions = []
        for (group, field), entry in self.groups.items():
            regions.append((group, field, entry))
        by_group = {}
        for group, field, entry in regions:
            reads, writes = by_group.setdefault(group, ([], []))
            if entry["read"]:
                reads.append(field)
            if entry["write"]:
                writes.append(field)
        probes_text = ""
        if self.config["probes"]:
            # Before the coupling, so that at a window's last time step the probes are written before OpenFOAM hands over; every time
            # step, so the line of the window's end is there whatever the windows' alignment.
            points = " ".join("(" + " ".join(repr(value) for value in point) + ")" for point in self.probe_points)
            probes_text = (
                "konjugateProbes\n{\n    type            probes;\n    libs            (sampling);\n"
                f"    fields          ({' '.join(self.probe_fields)});\n    probeLocations  ({points});\n    fixedLocations  true;\n"
                "    writeControl    timeStep;\n    writeInterval   1;\n    log             false;\n}\n")
        operations = {"average": "volAverage", "total": "volIntegrate", "minimum": "min", "maximum": "max"}
        for item in self.config["volumes"]:
            # Before the coupling too, every time step, so the line of the window's end is written before OpenFOAM hands over.
            region = "    regionType      all;\n" if item["zone"] == "all" else f"    regionType      cellZone;\n    name            {item['zone']};\n"
            probes_text += (
                f"konjugateVolume_{item['key']}\n{{\n    type            volFieldValue;\n    libs            (fieldFunctionObjects);\n{region}"
                f"    fields          ({item['field']});\n    operation       {operations[item['reduction']]};\n    writeFields     false;\n"
                "    writeControl    timeStep;\n    writeInterval   1;\n    log             false;\n}\n")
        groups_text = "".join(f"            {group}\n            {{\n                readFields ({' '.join(reads)});\n                writeFields ({' '.join(writes)});\n            }}\n" for group, (reads, writes) in by_group.items())
        open(os.path.join(system, "konjugateCoupling"), "w").write(
            "// Written by Konjugate's OpenFOAM node for this run\n" + probes_text +
            "konjugateCoupling\n{\n"
            "    type            externalCoupled;\n    libs            (fieldFunctionObjects);\n"
            f'    commsDir        "<case>/{COMMS}";\n    initByExternal  false;\n    waitInterval    1;\n    timeOut         0;\n'
            f"    calcFrequency   {self.window_steps};\n    timeStart       {self.start_time + self.window_steps * self.delta_t!r};\n    log             false;\n"
            "    regions\n    {\n        region0\n        {\n" + groups_text + "        }\n    }\n}\n")
        control_path = os.path.join(system, "controlDict")
        text = open(control_path).read()
        text = foam.set_entry(text, "stopAt", "endTime")
        text = foam.set_entry(text, "endTime", "1e+15")
        if self.config["sources"]:
            # OpenFOAM reads system/fvOptions again when it changes, and by default only when it changed more than fileModificationSkew
            # (5 s) after the time it last read it, which would miss a source changed sooner and keep missing it: no skew, so that each
            # window's change is read.
            text = foam.set_entry(text, "runTimeModifiable", "yes")
            text = foam.set_in_block(text, "OptimisationSwitches", "fileModificationSkew", "0")
        blanked = foam._blank_comments(text)
        depth = 0
        place = None
        for match in re.finditer(r"[{}]|^[ \t]*functions\s*\{", blanked, re.M):
            if match.group() == "{":
                depth += 1
            elif match.group() == "}":
                depth -= 1
            elif depth == 0:
                place = match.end()
                break
        if place is None:
            text = text.rstrip() + '\n\nfunctions\n{\n    #include "konjugateCoupling"\n}\n'
        else:
            text = text[:place] + '\n    #include "konjugateCoupling"\n' + text[place:]
        open(control_path, "w").write(text)
        self.comms = os.path.join(self.run_folder, COMMS)
        os.makedirs(self.comms, exist_ok=True)
        self.lock = os.path.join(self.comms, "OpenFOAM.lock")
        if self.config["sources"]:
            self._prepare_sources()

    def _prepare_sources(self):
        """The case's own options, from constant/fvOptions (which OpenFOAM reads first) or system/fvOptions, kept for system/fvOptions,
        where the node writes them with its sources; constant/fvOptions is removed from the run's copy so that OpenFOAM reads that one."""
        constant = os.path.join(self.run_folder, "constant", "fvOptions")
        system = os.path.join(self.run_folder, "system", "fvOptions")
        if os.path.isfile(constant):
            base = open(constant).read()
            os.remove(constant)
        elif os.path.isfile(system):
            base = open(system).read()
        else:
            base = "FoamFile\n{\n    version     2.0;\n    format      ascii;\n    class       dictionary;\n    object      fvOptions;\n}\n"
        self.fv_options_base = base
        self.fv_options_path = system
        self.source_values = None

    def _write_sources(self, inputs):
        """system/fvOptions with each source at its input's value, written only when one has changed, so OpenFOAM reads it only then."""
        values = {}
        for item in self.config["sources"]:
            value = float(inputs[item["key"]])
            if not math.isfinite(value):
                raise RuntimeError(f'input {item["key"]} is {value}')
            values[item["key"]] = value
        if values == self.source_values:
            return
        entries = ""
        for item in self.config["sources"]:
            selection = "    selectionMode   all;\n" if item["zone"] == "all" else f"    selectionMode   cellZone;\n    cellZone        {item['zone']};\n"
            entries += (
                f"konjugateSource_{item['key']}\n{{\n    type            scalarSemiImplicitSource;\n{selection}    volumeMode      absolute;\n"
                f"    sources\n    {{\n        {item['field']}\n        {{\n            explicit {values[item['key']]!r};\n            implicit 0;\n        }}\n    }}\n}}\n")
        text = foam.insert_in_block(self.fv_options_base, "options", entries) if foam.top_block(self.fv_options_base, "options") else self.fv_options_base.rstrip() + "\n\n// Written by Konjugate's OpenFOAM node for this run\n" + entries
        with open(self.fv_options_path + ".tmp", "w") as stream:
            stream.write(text)
        os.replace(self.fv_options_path + ".tmp", self.fv_options_path)
        self.source_values = values

    def _seed(self, inputs):
        """The run's start fields given the first inputs, on each patch they set, and its sources, so the first window runs with them."""
        if self.config["sources"]:
            self._write_sources(inputs)
        for (group, field), entry in self.groups.items():
            item = entry["read"]
            if not item:
                continue
            value = float(inputs[item["key"]])
            if not math.isfinite(value):
                raise RuntimeError(f'input {item["key"]} is {value}')
            path = os.path.join(self.run_folder, self.start, field)
            text = open(path).read()
            for patch, condition in zip(entry["patches"], entry["conditions"]):
                settings = SEED_ENTRIES[condition][0 if item["mode"] == "value" else 1]
                text = foam.seed_condition(text, patch, {name: setting.format(v=repr(value)) for name, setting in settings.items()})
            open(path, "w").write(text)

    def _write_inputs(self, inputs):
        if self.config["sources"]:
            self._write_sources(inputs)
        for (group, field), entry in self.groups.items():
            item = entry["read"]
            if not item:
                continue
            value = float(inputs[item["key"]])
            if not math.isfinite(value):
                raise RuntimeError(f'input {item["key"]} is {value}')
            lines = []
            for patch, condition in zip(entry["patches"], entry["conditions"]):
                line = IN_COLUMNS[condition][0 if item["mode"] == "value" else 1].format(v=repr(value)) + "\n"
                lines.append(line * patch["faces"])
            folder = os.path.join(self.comms, group)
            os.makedirs(folder, exist_ok=True)
            target = os.path.join(folder, f"{field}.in")
            with open(target + ".tmp", "w") as stream:
                stream.write("".join(lines))
            os.replace(target + ".tmp", target)

    def _give(self, status="status=openfoam"):
        with open(self.lock + ".tmp", "w") as stream:
            stream.write(status + "\n")
        os.replace(self.lock + ".tmp", self.lock)

    def _out_paths(self):
        return [os.path.join(self.comms, group, f"{field}.out") for (group, field), entry in self.groups.items() if entry["write"]]

    def _wait(self):
        """Until OpenFOAM hands back: its lock gone and this window's outputs written (the node removes each window's after reading
        them, so they say which window it is; OpenFOAM creates the lock when it starts and removes it when it hands back). Stops the run
        with OpenFOAM's message when it ends meanwhile."""
        pause = 0.0005
        while os.path.exists(self.lock) or not all(os.path.exists(path) for path in self._out_paths()):
            if self.solver.poll() is not None:
                self.crashed = True
                raise RuntimeError(f"OpenFOAM stopped: {fatal_message(self.log_path)} (the run folder, with its log, is kept: {self.run_folder})")
            time.sleep(pause)
            pause = min(pause * 2, 0.01)

    def _read_outputs(self):
        for (group, field), entry in self.groups.items():
            if not entry["write"]:
                continue
            path = os.path.join(self.comms, group, f"{field}.out")
            try:
                text = open(path).read().splitlines()
            except OSError:
                raise RuntimeError(f"OpenFOAM wrote no {field} for {group} this window") from None
            header = next((line for line in text if line.startswith("# Values:")), "")
            rows = [line.split() for line in text if line.strip() and not line.startswith("#")]
            expected = sum(patch["faces"] for patch in entry["patches"])
            if len(rows) != expected:
                raise RuntimeError(f"OpenFOAM wrote {len(rows)} faces of {field} for {group}, where its patches have {expected}")
            areas = None
            for item in entry["write"]:
                values, weights = [], []
                for row in rows:
                    if len(row) == 4:
                        names = header.split(":", 1)[1].split() if header else ["area", "Twall", "qDot", "htc"]
                        names = names + (["value"] if "value" not in names else [])
                        index = {name: position for position, name in enumerate(names[:4])}
                        index.setdefault("value", 1)
                        if item["column"] not in index:
                            raise RuntimeError(f'output {item["key"]}: {group} gives {", ".join(names[:4])} for {field}, not {item["column"]}')
                        values.append(float(row[index[item["column"]]]))
                        weights.append(float(row[0]))
                    else:
                        names = OUT_COLUMNS.get(len(row))
                        if not names or item["column"] not in names:
                            raise RuntimeError(f'output {item["key"]}: {group} gives {", ".join(names or [])} for {field}, not {item["column"]}')
                        values.append(float(row[names.index(item["column"])]))
                        weights.append(None)
                if any(weight is None for weight in weights):
                    if areas is None:
                        areas = geometry_areas(os.path.join(self.comms, group))
                        if len(areas) != len(rows):
                            raise RuntimeError(f"the patch geometry OpenFOAM wrote for {group} has {len(areas)} faces, where it gave {len(rows)} values")
                    weights = [areas[index] if weight is None else weight for index, weight in enumerate(weights)]
                total_area = sum(weights)
                if item["reduction"] == "average":
                    result = sum(value * weight for value, weight in zip(values, weights)) / total_area if total_area else 0.0
                elif item["reduction"] == "total":
                    result = sum(value * weight for value, weight in zip(values, weights))
                elif item["reduction"] == "minimum":
                    result = min(values)
                else:
                    result = max(values)
                self.held[item["key"]] = result * item["scale"]

    def _last_row(self, path, until, what, folder):
        """The last line of numbers in a function object's file once its time has reached `until`; stops when OpenFOAM does or it never
        does."""
        deadline = time.monotonic() + 30
        while True:
            row = None
            if os.path.isfile(path):
                with open(path, "rb") as stream:
                    stream.seek(0, os.SEEK_END)
                    size = stream.tell()
                    stream.seek(max(0, size - 65536))
                    lines = stream.read().decode("utf-8", "replace").splitlines()
                for line in reversed(lines):
                    parts = line.split()
                    if parts and not line.lstrip().startswith("#"):
                        try:
                            row = [float(part) for part in parts]
                        except ValueError:
                            row = None
                        break
            if row and row[0] >= until - 1e-6 * max(1.0, self.delta_t):
                return row
            if self.solver.poll() is not None:
                self.crashed = True
                raise RuntimeError(f"OpenFOAM stopped: {fatal_message(self.log_path)} (the run folder, with its log, is kept: {self.run_folder})")
            if time.monotonic() > deadline:
                raise RuntimeError(f"OpenFOAM wrote no {what} for time {until:g} (in {folder})")
            time.sleep(0.01)

    def _latest_folder(self, folder):
        times = sorted(os.listdir(folder), key=lambda name: float(name) if re.fullmatch(r"[-+]?\d*\.?\d+(e[-+]?\d+)?", name) else -1e300) if os.path.isdir(folder) else []
        return os.path.join(folder, times[-1]) if times else folder

    def _read_volumes(self, until):
        """Each volume output at the window's end, time `until`, from its volFieldValue function object's file."""
        for item in self.config["volumes"]:
            folder = os.path.join(self.run_folder, "postProcessing", f"konjugateVolume_{item['key']}")
            deadline = time.monotonic() + 30
            while not os.path.isfile(os.path.join(self._latest_folder(folder), "volFieldValue.dat")) and time.monotonic() < deadline:
                if self.solver.poll() is not None:
                    break
                time.sleep(0.01)
            row = self._last_row(os.path.join(self._latest_folder(folder), "volFieldValue.dat"), until, f"volume {item['key']}", folder)
            if len(row) < 2 or not math.isfinite(row[1]):
                raise RuntimeError(f"volume {item['key']}: OpenFOAM gave no value of {item['field']} over {item['zone']}")
            self.held[item["key"]] = row[1] * item["scale"]

    def _read_probes(self, until):
        """Each probe's value at the window's end, time `until`: the last line of its field's probes file, once it has reached that time."""
        if not self.config["probes"]:
            return
        folder = os.path.join(self.run_folder, "postProcessing", "konjugateProbes")
        deadline = time.monotonic() + 30
        rows = {}
        for field in self.probe_fields:
            while True:
                row = None
                times = sorted(os.listdir(folder), key=lambda name: float(name) if re.fullmatch(r"[-+]?\d*\.?\d+(e[-+]?\d+)?", name) else -1e300) if os.path.isdir(folder) else []
                path = os.path.join(folder, times[-1], field) if times else None
                if path and os.path.isfile(path):
                    with open(path, "rb") as stream:
                        stream.seek(0, os.SEEK_END)
                        size = stream.tell()
                        stream.seek(max(0, size - 65536))
                        lines = stream.read().decode("utf-8", "replace").splitlines()
                    for line in reversed(lines):
                        parts = line.split()
                        if parts and not line.lstrip().startswith("#"):
                            try:
                                row = [float(part) for part in parts]
                            except ValueError:
                                row = None
                            break
                if row and row[0] >= until - 1e-6 * max(1.0, self.delta_t):
                    break
                if self.solver.poll() is not None:
                    self.crashed = True
                    raise RuntimeError(f"OpenFOAM stopped: {fatal_message(self.log_path)} (the run folder, with its log, is kept: {self.run_folder})")
                if time.monotonic() > deadline:
                    raise RuntimeError(f"OpenFOAM wrote no probe of {field} for time {until:g} (its probes are in {folder})")
                time.sleep(0.01)
            if len(row) - 1 != len(self.probe_points):
                raise RuntimeError(f"OpenFOAM gave {len(row) - 1} probes of {field}, where the node asked for {len(self.probe_points)}: a probe's point may be outside the mesh (see the log, {self.log_path})")
            rows[field] = row
        for item in self.config["probes"]:
            value = rows[item["field"]][1 + self.probe_points.index(item["point"])]
            if not math.isfinite(value) or abs(value) > 1e290:
                raise RuntimeError(f'probe {item["key"]}: the point ({" ".join(repr(v) for v in item["point"])}) is outside the mesh')
            self.held[item["key"]] = value * item["scale"]

    def evaluate(self, context, inputs, outputs):
        started = time.monotonic()
        if self.solver is None:
            steps = context.step_size / self.delta_t
            if abs(steps - round(steps)) > 1e-6 * max(1.0, steps) or round(steps) < 1:
                raise SettingsProblem(f"the global step, {context.step_size:g} s, is not a whole number of the case's time steps of {self.delta_t:g} s: make it a multiple of deltaT")
            self.window_steps = int(round(steps))
            self._configure()
            self._seed(inputs)
            if self.config["processes"] > 1:
                for group in sorted({group for group, _ in self.groups}):
                    self._run_to_end(f"createExternalCoupledPatchGeometry -commsDir {COMMS} {group}")
                # Decomposed into as many parts as the node runs processes, whatever number the case's own dictionary gives.
                decompose = os.path.join(self.run_folder, "system", "decomposeParDict")
                text = foam.set_entry(open(decompose).read(), "numberOfSubdomains", str(self.config["processes"]))
                open(decompose, "w").write(text)
                self._run_to_end("decomposePar -force")
            self.log_path = os.path.join(self.run_folder, f"log.{self.solver_name}")
            line = f"exec {self.solver_name}" if self.config["processes"] == 1 else f"exec mpirun -np {self.config['processes']} {self.solver_name} -parallel"
            self.log = open(self.log_path, "w")
            # OpenFOAM takes the lock when it starts and gives it back at its first coupling. Given here first, the lock says the first
            # window is OpenFOAM's from the start, so _wait cannot mistake a solver still starting (mpirun, reading the mesh) for one
            # that has handed back, as it would when the node has no patch output to wait for.
            self._give()
            try:
                # In the worker's own process group, so that Stop, Cancel and a killed engine end it with the worker (Konjugate's
                # docs/pluginDevelopment.md); shutdown() ends it cleanly first.
                # stdin is not the worker's: that pipe carries Konjugate's requests, and mpirun reads its stdin to pass to the first process,
                # which would take a request meant for the node and leave the node and the engine each waiting for the other.
                self.solver = subprocess.Popen(self.command(line), cwd=self.run_folder, stdin=subprocess.DEVNULL, stdout=self.log, stderr=subprocess.STDOUT)
            except OSError as error:
                raise RuntimeError(f"OpenFOAM could not be started with {self.command_description} ({error}): set the OpenFOAM command on the node's card, such as openfoam2512 -c") from None
        else:
            self._write_inputs(inputs)
            self._give()
        # OpenFOAM couples at the end of each window (timeStart and calcFrequency, never at its start): it writes the outputs, hands back,
        # waits for the lock and reads the inputs, which hold through the next window's time steps. The first window runs on the start
        # fields, which _seed gave the first inputs.
        self._wait()
        self.windows_done += 1
        self._read_outputs()
        until = self.start_time + self.windows_done * self.window_steps * self.delta_t
        self._read_probes(until)
        self._read_volumes(until)
        for path in self._out_paths():
            os.remove(path)
        for key in self.config["timing"]:
            self.held[key] = time.monotonic() - started
        for key, value in self.held.items():
            outputs.add_gradient(key, value)

    def checkpoint(self):
        # Declined in describe(): an OpenFOAM case's state is its fields on disk, which Konjugate does not keep.
        return b""

    def restore(self, payload):
        raise RuntimeError("an OpenFOAM node cannot be continued from a checkpoint")

    def shutdown(self):
        try:
            if self.solver is not None and self.solver.poll() is None:
                # Given at a hand-back, writeNow ends OpenFOAM after one more time step, its fields written.
                deadline = time.monotonic() + 30
                asked = 0
                while self.solver.poll() is None and time.monotonic() < deadline:
                    if not os.path.exists(self.lock) and asked < 3:
                        self._give("action=writeNow")
                        asked += 1
                    time.sleep(0.01)
                if self.solver.poll() is None:
                    self.solver.terminate()
                    try:
                        self.solver.wait(10)
                    except subprocess.TimeoutExpired:
                        self.solver.kill()
                        self.solver.wait()
        finally:
            if getattr(self, "log", None):
                self.log.close()
            if self.run_folder and not self.crashed and not self.config.get("keepRuns"):
                shutil.rmtree(self.run_folder, ignore_errors=True)
                self.run_folder = None
