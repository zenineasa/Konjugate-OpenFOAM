# Copyright © 2026 Zenin Easa Panthakkalakath
# SPDX-License-Identifier: MPL-2.0
"""Drives the OpenFOAM node program as Konjugate's Python worker does (load the module, describe, initialize, evaluate once a global step,
shut down), from a JSON script on the command line, and prints what it did as JSON. The tests run it with the stand-in OpenFOAM in CI
(tests/standIn/fakeOpenfoam.py) and scripts/realCheck.mjs with OpenFOAM itself.

    python drive.py <program.py> <script.json>
    script: { settings, steps: [{ time, step, inputs }], describeOnly?, instances?, shutdownEarly? }
"""

import importlib.util
import json
import os
import sys
import traceback


def load(path, settings):
    os.environ["KONJUGATE_PROGRAM_SETTINGS"] = json.dumps(settings)
    sys.path.insert(0, os.path.dirname(path))
    import konjugate
    konjugate._SETTINGS = None
    spec = importlib.util.spec_from_file_location("program", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    provider = next(value for value in vars(module).values() if isinstance(value, type) and issubclass(value, konjugate.NodeProvider) and value is not konjugate.NodeProvider)
    return provider()


def main():
    program, script_path = os.path.abspath(sys.argv[1]), sys.argv[2]
    script = json.load(open(script_path))
    from konjugate import EvaluationContext, InitializationContext, InputView, NodeOutputCollector
    answer = {}
    node = None
    try:
        node = load(program, script["settings"])
        description = node.describe()
        answer["inputs"] = [[port.key, port.unit] for port in description.inputs]
        answer["outputs"] = [[port.key, port.unit] for port in description.outputs]
        answer["checkpoints"] = description.checkpoints
        if script.get("describeOnly"):
            print(json.dumps(answer)); return
        for instance in script.get("instances", [1]):
            node.initialize(InitializationContext(instance, script["settings"]))
        answer["runFolder"] = node.run_folder
        answer["steps"] = []
        for step in script["steps"]:
            collector = NodeOutputCollector()
            node.evaluate(EvaluationContext(step["time"], step["step"]), InputView(step.get("inputs", {})), collector)
            answer["steps"].append(dict(collector.gradients))
    except Exception as error:
        answer["error"] = str(error)
        answer["errorType"] = type(error).__name__
        if os.environ.get("DRIVE_TRACE"):
            traceback.print_exc()
    finally:
        if node is not None:
            try:
                node.shutdown()
            except Exception as error:
                answer["shutdownError"] = str(error)
            folder = answer.get("runFolder") or getattr(node, "run_folder", None)
            answer["runFolder"] = folder
            answer["runFolderKept"] = bool(folder) and os.path.isdir(folder)
            answer["solverEnded"] = getattr(node, "solver", None) is None or node.solver.poll() is not None
            answer["solverExit"] = getattr(node, "solver", None) and node.solver.returncode
    print(json.dumps(answer))


main()
