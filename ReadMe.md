# OpenFOAM for Konjugate

An extension for [Konjugate](https://github.com/zenineasa/Konjugate) that makes an [OpenFOAM](https://www.openfoam.com) case a node of a Konjugate model. The node runs the case's solver beside Konjugate and the two take turns: at each of Konjugate's global steps, a window, the node sets the boundary values Konjugate gives it (a uniform value or gradient on patches), OpenFOAM runs the window's time steps, and the node reads back what you chose over the patches you chose (an area-weighted average, a total, a minimum or a maximum) and at points inside the flow. The fields stay with OpenFOAM; only those numbers cross. A conjugate heat transfer loop, a controller or a plant model can be built in Konjugate around a flow kept in OpenFOAM.

It installs as one suite, `konjugate.openfoam`: a plugin with the node program and a window that builds a model from a case's folder. Both halves always have the same version, and are switched on, updated and removed together.

## What you need

- Konjugate 3.1.4 or later, the desktop app.
- OpenFOAM from openfoam.com (checked with v2512). Its packages give an `openfoam2512` command, which the node uses; elsewhere, give the node a command that runs a line of OpenFOAM.
- Python, which the node program runs in (the one under Settings › Providers › Python, or the one on the PATH). It needs nothing beyond Python itself.
- A case of one region, with a fixed time step (`adjustTimeStep no`), and its mesh made or a `system/blockMeshDict` that makes it. On each patch an input sets, a `fixedValue`, `fixedGradient`, `mixed`, `externalCoupled` or `externalCoupledTemperature` condition.

## Using it

Install the `.kjp` with **Install add-on or plugin** in Extensions, then press **OpenFOAM** on the toolstrip.

1. The window looks for OpenFOAM on the PATH and for the providers' Python.
2. **Choose case folder…**, or a sample: **Heated bend**, **Convection loop**, a ring of water heated from below whose flow turns one way, then the other, without settling, or **Ventilated room**, a room with a heated box cooled by air blown in under the ceiling, after a measured experiment. It reads the solver, the time step, the patches and their groups, and each scalar field's condition on each patch.
3. Choose the inputs and outputs. It offers a wall temperature in and the heat flow out on coupled walls, the temperature in on an inlet with a fixed value, the temperature gradient in on a wall heated by a fixed one, the temperature out on an outlet and each scalar field at each point of the case's own probes, and offers only what each patch's condition allows. **Add a probe** reads a field at any other point inside the flow, **Add a volume average** a field over a cell zone or all cells, and **Add a heat source**, for a case with a thermophysical model, adds heat in watts in a cell zone or all cells.
4. Say how many of the case's time steps make a window and how long to run; the model's global step is set to that window.
5. **Open in canvas** opens a model of the OpenFOAM node with a small input node for each input and its run settings chosen. **Save as component…** saves it as a component with a port for each input and output, which **Add › Component from file…** places in any model.

The node's settings stay on its card in the canvas (Program › Plugin program). Each run works on a copy of the case in a temporary folder and starts from the case's start time. A window costs at least a second, since OpenFOAM's coupling checks for its turn once a second; an output `name = window seconds` says what each took. The coupling is explicit: what Konjugate gives at a window's start holds through it. When OpenFOAM stops with an error, the node says what it said and keeps the run's folder with its log. The case's state is its fields on disk, so the node declines checkpoints: a run cannot be continued or forked from one.

## The node's settings

| Setting | What it says |
|---|---|
| Case folder | The case: `system/controlDict`, `constant` and its start time's fields. |
| Inputs | One per line: `name = <patch or group> <field>`, with `value` (the default) or `gradient` after it, such as `inletTemperature = inlet T`. `name = source <cell zone or all> <field>` adds a source to a field's equation over a cell zone or all cells, a total over them, which for the energy field (`h` or `e`) is heat in watts, such as `heating = source all h`. The node writes it into the run's `system/fvOptions` as a `scalarSemiImplicitSource`, beside the case's own options, and rewrites it when the input changes; it sets `runTimeModifiable yes` and `fileModificationSkew 0` so that OpenFOAM reads each change, which it does at the end of the window's first time step, so a new value holds from the second. |
| Outputs | One per line: `name = <patch or group> <field> <column> <average, total, minimum or maximum>`, with `* scale unit` after it if you like, such as `heatFlow = coupleGroup T qDot total`. The columns are those OpenFOAM's externalCoupled writes: `value` and `snGrad` for most conditions, with `refValue`, `refGrad` and `valueFraction` for mixed ones, and `Twall` (or `Tfluid`), `qDot` and `htc` for `externalCoupledTemperature`. `name = probe <x> <y> <z> <field>` gives a scalar field's value in the cell that holds the point (in metres) at the end of each window, such as `middle = probe 0.38 0 0 T`, read from an OpenFOAM `probes` function object the node adds before the coupling; a point outside the mesh stops the run by name, and a probe needs at least one patch input or output for the coupling to hand over through. `name = volume <cell zone or all> <field> <average, total, minimum or maximum>` gives a scalar field's volume average, integral, minimum or maximum over a cell zone or all cells at the end of each window, such as `roomTemperature = volume all T average`, read from a `volFieldValue` function object; like a probe it needs a patch input or output. `name = window seconds` gives the seconds the last window took. |
| Solver | The solver to run; empty runs the case's own application. |
| Processes | 1, or the number of processes, with `decomposePar` and `mpirun`. |
| OpenFOAM command | The command that runs an OpenFOAM line, given the line last; empty uses the newest `openfoam<version>` on the PATH with `-c`, else the programs themselves. |
| Keep run folders | `yes` keeps each run's copy of the case. |

## Development

The build and tests use the Konjugate checkout beside this one (`../konjugate`, or `KONJUGATE_DIR`), with its dependencies installed (`npm ci` there). This repository has no dependencies of its own.

```sh
npm test              # the node program against a stand-in for OpenFOAM, and the suite and its importer with Konjugate's own code
npm run build         # out/konjugate.openfoam-<version>.kjp
npm run install:dev   # build and install into the local Konjugate's data folder (KONJUGATE_USER_DATA to choose another)
npm run check:real    # the heated bend through Konjugate's engine against OpenFOAM run alone (needs OpenFOAM and a built engine)
```

`tests/drive.py` drives the node program as Konjugate's Python worker does; `tests/standIn/fakeOpenfoam.py` is the stand-in for OpenFOAM the tests use, since CI has none. It speaks externalCoupled's files and lock as OpenFOAM v2512 does.

## Releases

`.github/workflows/build.yml` is an unsigned build, run by hand. A version tag (`v` and package.json's version) runs `.github/workflows/release.yml`, which tests, builds, signs the suite under the `konjugate.openfoam` namespace prefix with the `OPENFOAM_SIGNING_ECDSA_P521_KEY` and `OPENFOAM_SIGNING_ML_DSA_87_KEY` secrets, checks the signature against Konjugate's registry and publishes a release. The keys are made with Konjugate's `scripts/generateSigningKeys.mjs`, and the public halves are listed in Konjugate's `registry/konjugate.openfoam.json` (see its `docs/registry.md`).

## License

[Mozilla Public License 2.0](LICENSE), the convection loop and ventilated room samples included, except the heated bend sample (`packages/toolbox/samples/squareBend`), which is derived from an OpenFOAM tutorial and is under the GNU General Public License version 3 or later, as its README and COPYING say. OpenFOAM itself is under the GPL and is not included; the node only starts its programs.
