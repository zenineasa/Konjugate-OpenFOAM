# Copyright © 2026 Zenin Easa Panthakkalakath
# SPDX-License-Identifier: MPL-2.0
"""A stand-in for OpenFOAM, for CI, which has none: given as the node's OpenFOAM command (`python fakeOpenfoam.py`), it runs the program
line it is given the way OpenFOAM v2512 would, as far as the node can tell.

A solver reads the run's controlDict and the externalCoupled function object Konjugate added, and speaks externalCoupled's files and lock
as externalCoupled.C does in OpenFOAM v2512: it takes the lock when it starts (initByExternal off); it couples never at the start, but
after a time step at or past timeStart, the first time it runs and then every calcFrequency time steps (it ignores executeInterval, as
OpenFOAM does for externalCoupled); and at each coupling it writes the outputs, hands back (removes the lock), waits for the lock, removes
its outputs and reads the inputs, which hold through the time steps that follow. Until the first read each patch holds what the start
fields give it. action=writeNow in the lock ends it after one more time step. It writes each condition's columns as the conditions do.

Its physics is a well-mixed fluid whose temperature theta relaxes towards the mean of the values the inputs set, with a time constant of 0.05 s, exactly over each time step: a patch an input sets reports
that value, any other patch theta; a wall's heat flux is 100 W/m2K times its temperature over theta's. Every face has an area of 0.01 m2.
blockMesh copies system/fakeBoundary into the mesh; decomposePar and createExternalCoupledPatchGeometry write what they would. A probes
function object Konjugate adds writes, after each time step and before the coupling, a line of theta for each of its points into
postProcessing/<name>/<start time>/<field>, as OpenFOAM v2512's probes do with fixedLocations; a point more than 1000 m from the origin
is outside its mesh, and, as OpenFOAM writes a point it cannot find, is marked "# Not Found" and given -1e+300. A volFieldValue function
object writes, likewise, a line of theta (its average, minimum or maximum; its integral over a volume of 2 m3 for all cells, 0.5 m3 for a
cell zone) into postProcessing/<name>/<start time>/volFieldValue.dat. A scalarSemiImplicitSource in system/fvOptions (volumeMode absolute)
heats the fluid, whose heat capacity is 1000 J/K, by its explicit value in watts; as OpenFOAM does, the solver reads system/fvOptions again
at the end of a time step before it couples, only when the file's time is more than fileModificationSkew (its controlDict's
OptimisationSwitches, else 5 s) past the one it last read, and never when runTimeModifiable is no; blockMesh copies system/fakeCellZones
into the mesh as its cellZones.

FAKE_OPENFOAM_RECORD names a file each program appends a JSON line to (what it was asked, what it read); FAKE_OPENFOAM_FATAL_AT a
simulated time at which the solver stops with a FOAM FATAL ERROR and a stack trace, as OpenFOAM does.
"""

import json
import math
import os
import re
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "engine"))
import foamDictionary as foam  # noqa: E402

AREA = 0.01
CAPACITY = 1000.0
TAU = 0.05
H = 100.0
MIXED = {"mixed", "inletOutlet", "outletInlet", "totalTemperature"}


def record(entry):
    path = os.environ.get("FAKE_OPENFOAM_RECORD")
    if path:
        with open(path, "a") as stream:
            stream.write(json.dumps(entry) + "\n")


def patches():
    return foam.boundary(open("constant/polyMesh/boundary").read())


def conditions(field, start="0"):
    text = open(os.path.join(start, field)).read()
    return foam.parse(text[text.index("boundaryField"):], field)["boundaryField"]


def words_value(condition, key):
    """A `uniform <number>` entry's number, else None."""
    values = condition.get(key) if isinstance(condition, dict) else None
    if isinstance(values, list) and len(values) >= 2 and values[0] == "uniform":
        try:
            return float(values[1])
        except (TypeError, ValueError):
            return None
    return None


def write_geometry(comms, group):
    folder = os.path.join(comms, group)
    os.makedirs(folder, exist_ok=True)
    points, faces = [f"// Group: {group}\n"], [f"// Group: {group}\n"]
    for patch in foam.patches_in(patches(), group):
        side = math.sqrt(AREA)
        corners = [f"({index * side} {corner[0] * side} {corner[1] * side})" for index in range(patch["faces"]) for corner in ((0, 0), (1, 0), (1, 1), (0, 1))]
        points.append(f"// Patch: region0 {patch['name']}\n{len(corners)}\n(\n" + "\n".join(corners) + "\n)\n")
        faces.append(f"// Patch: region0 {patch['name']}\n{patch['faces']}\n(\n" + "\n".join(f"4({4 * index} {4 * index + 1} {4 * index + 2} {4 * index + 3})" for index in range(patch["faces"])) + "\n)\n")
    open(os.path.join(folder, "patchPoints"), "w").write("".join(points))
    open(os.path.join(folder, "patchFaces"), "w").write("".join(faces))


def solver(name, processes):
    control = foam.parse(open("system/controlDict").read(), "controlDict")
    coupling_text = open("system/konjugateCoupling").read()
    parsed = foam.parse(coupling_text, "konjugateCoupling")
    coupling = parsed["konjugateCoupling"]
    probes = parsed.get("konjugateProbes")
    if probes:
        assert coupling_text.index("konjugateProbes") < coupling_text.index("konjugateCoupling\n{"), "the probes run before the coupling"
        assert foam.word(probes, "type") == "probes" and foam.word(probes, "writeInterval") == "1"
    assert foam.word(coupling, "type") == "externalCoupled"
    assert foam.word(coupling, "timeOut") == "0", "the node must turn the time-out off"
    assert not foam.switch(coupling, "initByExternal"), "with initByExternal OpenFOAM removes a lock the node gives before it first couples"
    assert '#include' in control.get("functions", {}) or control.get("functions", {}).get("#include"), "the node's function object is included"
    delta_t = foam.number(control, "deltaT")
    frequency = int(foam.number(coupling, "calcFrequency", 1))
    start = foam.number(coupling, "timeStart", -1e300)
    comms = foam.word(coupling, "commsDir").replace("<case>", os.getcwd())
    groups = coupling["regions"]["region0"]
    lock = os.path.join(comms, "OpenFOAM.lock")
    fatal_at = float(os.environ["FAKE_OPENFOAM_FATAL_AT"]) if os.environ.get("FAKE_OPENFOAM_FATAL_AT") else None
    mesh = patches()
    if processes > 1:
        decomposed = len([entry for entry in os.listdir(".") if entry.startswith("processor")])
        if decomposed != processes:
            # As OpenFOAM stops a parallel run whose decomposition is for another number of processes.
            print(f'--> FOAM FATAL ERROR: (openfoam-2512)\n"system/decomposeParDict" specifies {decomposed} processors but job was started with {processes} ranks.\n\nFOAM parallel run exiting', flush=True)
            return 1
    print(f"Starting time loop for {name} on {processes} processes", flush=True)
    theta, now = 300.0, foam.number(control, "startTime", 0.0)
    # Until OpenFOAM first reads Konjugate's files, each patch a group reads holds what the start fields give it.
    set_values = {}
    for group, entry in groups.items():
        for field in foam.words(entry, "readFields"):
            bc = conditions(field)
            for patch in foam.patches_in(mesh, group):
                condition = foam.condition_of(bc, patch)
                kind = foam.word(condition, "type")
                if kind == "fixedValue" or (kind in MIXED | {"externalCoupled", "externalCoupledTemperature"} and words_value(condition, "valueFraction") == 1):
                    value = words_value(condition, "value" if kind == "fixedValue" else "refValue")
                    if value is not None:
                        set_values[(patch["name"], field)] = value

    def wait():
        while not os.path.exists(lock):
            time.sleep(0.0005)
        return open(lock).read()

    def read_inputs():
        for group, entry in groups.items():
            for field in foam.words(entry, "readFields"):
                lines = open(os.path.join(comms, group, f"{field}.in")).read().splitlines()
                selected = foam.patches_in(mesh, group)
                assert len(lines) == sum(patch["faces"] for patch in selected), f"{field}.in for {group} has {len(lines)} lines"
                bc = conditions(field)
                offset = 0
                for patch in selected:
                    kind = foam.word(foam.condition_of(bc, patch), "type")
                    columns = [float(value) for value in lines[offset].split()]
                    expected = {"fixedValue": 1, "fixedGradient": 2, "mixed": 5, "externalCoupled": 3, "externalCoupledTemperature": 3}[kind]
                    assert len(columns) == expected, f"{patch['name']} ({kind}) was given {len(columns)} columns"
                    value = columns[0] if expected in (1, 3) else columns[2] if expected == 5 else None
                    if value is not None and (expected != 3 or columns[2] == 1):
                        set_values[(patch["name"], field)] = value
                    offset += patch["faces"]

    def write_outputs():
        for group, entry in groups.items():
            for field in foam.words(entry, "writeFields"):
                bc = conditions(field)
                header, rows = "", []
                for patch in foam.patches_in(mesh, group):
                    kind = foam.word(foam.condition_of(bc, patch), "type")
                    value = set_values.get((patch["name"], field), theta)
                    for _ in range(patch["faces"]):
                        if kind == "externalCoupledTemperature":
                            header = "# Values: area Twall qDot htc\n"
                            rows.append(f"{AREA} {value!r} {H * (value - theta)!r} {H}")
                        elif kind in MIXED:
                            rows.append(f"{value!r} 0 {value!r} 0 1")
                        else:
                            rows.append(f"{value!r} 0")
                open(os.path.join(comms, group, f"{field}.out"), "w").write(header + "\n".join(rows) + "\n")

    probe_files = []
    if probes:
        block = coupling_text[coupling_text.index("probeLocations"):]
        block = block[:block.index(";")]
        points = [[float(value) for value in match.split()] for match in re.findall(r"\(([^()]*)\)", block)]
        found = [max(abs(value) for value in point) <= 1000 for point in points]
        folder = os.path.join("postProcessing", "konjugateProbes", f"{foam.number(control, 'startTime', 0.0):g}")
        os.makedirs(folder, exist_ok=True)
        for field in foam.words(probes, "fields"):
            path = os.path.join(folder, field)
            with open(path, "w") as stream:
                stream.write("".join(f"# Probe {index} ({' '.join(f'{value:g}' for value in point)}){'' if found[index] else '  # Not Found'}\n" for index, point in enumerate(points)))
                stream.write("# Time" + "".join(f"{index:>16}" for index in range(len(points))) + "\n")
            probe_files.append((path, found))

    volume_files = []
    for key, entry in parsed.items():
        if not key.startswith("konjugateVolume_"):
            continue
        assert coupling_text.index(key) < coupling_text.index("konjugateCoupling\n{"), "a volume runs before the coupling"
        assert foam.word(entry, "type") == "volFieldValue" and foam.word(entry, "writeInterval") == "1" and foam.word(entry, "writeControl") == "timeStep"
        operation = foam.word(entry, "operation")
        assert operation in ("volAverage", "volIntegrate", "min", "max"), operation
        zone = foam.word(entry, "name") if foam.word(entry, "regionType") == "cellZone" else None
        folder = os.path.join("postProcessing", key, f"{foam.number(control, 'startTime', 0.0):g}")
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, "volFieldValue.dat")
        field = foam.words(entry, "fields")[0]
        with open(path, "w") as stream:
            stream.write(f"# Region type : {'cellZone ' + zone if zone else 'all'}\n# Time        \t{operation}({zone + ',' if zone else ''}{field})\n")
        volume_files.append((path, (0.5 if zone else 2.0) if operation == "volIntegrate" else 1.0))

    switches = control.get("OptimisationSwitches", {})
    skew = foam.number(switches, "fileModificationSkew", 5.0) if isinstance(switches, dict) else 5.0
    modifiable = foam.switch(control, "runTimeModifiable", True)
    heat = {"watts": 0.0, "read": None}

    def read_sources():
        path = "system/fvOptions"
        if not os.path.exists(path):
            heat["watts"] = 0.0
            return
        options = foam.parse(open(path).read(), "fvOptions")
        options = options.get("options", options) if isinstance(options.get("options"), dict) else options
        total = 0.0
        for name, entry in options.items():
            if not isinstance(entry, dict) or foam.word(entry, "type") != "scalarSemiImplicitSource":
                continue
            assert foam.word(entry, "volumeMode") == "absolute", f"{name} is not absolute"
            assert foam.word(entry, "selectionMode") in ("all", "cellZone"), name
            for field, terms in entry["sources"].items():
                total += foam.number(terms, "explicit", 0.0)
        heat["watts"] = total
        heat["read"] = os.stat(path).st_mtime_ns / 1e9

    def reread_sources():
        path = "system/fvOptions"
        if modifiable and os.path.exists(path) and heat["read"] is not None and os.stat(path).st_mtime_ns / 1e9 > heat["read"] + skew:
            read_sources()
            print("    Re-reading object fvOptions", flush=True)

    read_sources()

    def write_volumes():
        for path, factor in volume_files:
            with open(path, "a") as stream:
                stream.write(f"{now:<16g}\t{theta * factor!r}\n")

    def write_probes():
        for path, found in probe_files:
            with open(path, "a") as stream:
                stream.write(f"{now:<16g}" + "".join(f"{theta if inside else -1e300:<16.10g}" for inside in found) + "\n")

    def step():
        nonlocal theta, now
        now += delta_t
        target = sum(set_values.values()) / len(set_values) if set_values else None
        if target is None:
            theta += heat["watts"] / CAPACITY * delta_t
        else:
            # dtheta/dt = (target - theta) / TAU + Q / C, exactly over the step.
            settled = target + heat["watts"] * TAU / CAPACITY
            theta = settled + (theta - settled) * math.exp(-delta_t / TAU)
        print(f"Time = {now:g}", flush=True)
        write_probes()
        write_volumes()
        if fatal_at is not None and now >= fatal_at - 1e-12:
            print("\n--> FOAM FATAL ERROR: (openfoam-2512)\nMaximum number of iterations exceeded: 100\n\n    From Foam::scalar Foam::species::thermo::T()\n    in file thermo.C at line 76.\n\nFOAM exiting\n", flush=True)
            print("#0  Foam::error::printStack(Foam::Ostream&) at ??:?\n#1  Foam::sigFpe::sigHandler(int) at ??:?", flush=True)
            sys.exit(1)

    # As externalCoupled.C runs in OpenFOAM v2512: it is executed after each time step from timeStart on (never at the start), and couples
    # when it has not yet or calcFrequency indices have passed since it last did.
    # A real solver takes a while to start (mpirun, reading the mesh): the node must not take that for a hand-back, which it cannot tell
    # apart from one by the outputs when it has no patch output, only by the lock it gave before starting OpenFOAM.
    time.sleep(float(os.environ.get("FAKE_OPENFOAM_START_DELAY", "0")))
    assert os.path.exists(lock), "the node gives the lock before it starts OpenFOAM, so that it waits for OpenFOAM's first hand-back"
    # Without initByExternal the constructor takes the lock (useMaster).
    os.makedirs(comms, exist_ok=True)
    open(lock, "w").write("status=openfoam\n")
    initialised, last, index = False, -1, 0
    stopping = False
    while True:
        step()
        index += 1
        if stopping:
            os.makedirs(f"{now:g}", exist_ok=True)
            record({"program": name, "event": "end", "time": now})
            print("End", flush=True)
            if os.path.exists(lock):
                os.remove(lock)
            return 0
        # Time::run(): modified files are read again before the function objects execute, the coupling among them.
        reread_sources()
        if now < start - 0.5 * delta_t or not (not initialised or index >= last + frequency):
            continue
        if not initialised:
            for group in groups:
                if not os.path.exists(os.path.join(comms, group, "patchFaces")):
                    write_geometry(comms, group)
            record({"program": name, "event": "start", "time": now, "inputs": {f"{p}/{f}": v for (p, f), v in set_values.items()}})
            initialised = True
        write_outputs()
        record({"program": name, "event": "window", "time": now, "inputs": {f"{p}/{f}": v for (p, f), v in set_values.items()}, "theta": theta, "heat": heat["watts"]})
        os.remove(lock)
        status = wait()
        for group, entry in groups.items():
            for field in foam.words(entry, "writeFields"):
                path = os.path.join(comms, group, f"{field}.out")
                if os.path.exists(path):
                    os.remove(path)
        read_inputs()
        last = index
        if "action=writeNow" in status:
            stopping = True


def main():
    line = sys.argv[-1].split()
    if line and line[0] == "exec":
        line = line[1:]
    processes = 1
    if line[0] == "mpirun":
        processes = int(line[line.index("-np") + 1])
        line = line[line.index("-np") + 2:]
    program = line[0]
    record({"program": program, "arguments": line[1:], "processes": processes})
    # The node's worker takes Konjugate's requests on its stdin, and mpirun reads its stdin to pass to the first process: a program the
    # node starts must have a stdin of its own, or mpirun takes the requests and the node and the engine each wait for the other.
    assert os.path.samestat(os.fstat(0), os.stat(os.devnull)), f"{program} was started with the worker's stdin, which mpirun would read"

    if program == "blockMesh":
        os.makedirs("constant/polyMesh", exist_ok=True)
        open("constant/polyMesh/boundary", "w").write(open("system/fakeBoundary").read())
        if os.path.exists("system/fakeCellZones"):
            open("constant/polyMesh/cellZones", "w").write(open("system/fakeCellZones").read())
        return 0
    if program == "decomposePar":
        dictionary = foam.parse(open("system/decomposeParDict").read())
        if "FoamFile" not in dictionary or foam.word(dictionary, "method") is None:
            print("--> FOAM FATAL ERROR:\nproblem while reading header for object decomposeParDict\n\nFOAM exiting")
            return 1
        for index in range(int(foam.number(dictionary, "numberOfSubdomains", 1))):
            os.makedirs(f"processor{index}", exist_ok=True)
        return 0
    if program == "createExternalCoupledPatchGeometry":
        write_geometry(line[line.index("-commsDir") + 1], line[-1])
        return 0
    if program == "brokenProgram":
        print("--> FOAM FATAL ERROR:\ncannot find file \"system/broken\"\n\nFOAM exiting")
        return 1
    return solver(program, processes)


sys.exit(main())
