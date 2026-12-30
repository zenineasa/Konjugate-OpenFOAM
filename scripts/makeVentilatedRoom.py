#!/usr/bin/env python3
# Copyright © 2026 Zenin Easa Panthakkalakath
# SPDX-License-Identifier: MPL-2.0

"""Writes the ventilated room sample (packages/toolbox/samples/ventilatedRoom): the room of Zuo, Wetter, Tian, Li, Jin and Chen (2016),
"Coupling indoor airflow, HVAC, control and building envelope heat transfer in the Modelica Buildings library", Journal of Building
Performance Simulation 9(4), 366-381, section 4.1, after the experiment of Wang and Chen (2009), as an OpenFOAM case for buoyantPimpleFoam.

A room 2.44 m on each side (x east, y north, z up) with a heated box 1.22 m on each side standing on the floor at its centre. Air comes in
through a slot 0.03 m high along the whole top of the west wall (inlet) at 1.366 m/s and 22.2 C, and leaves through a slot 0.08 m high
along the whole bottom of the east wall (outlet). The ceiling is held at 25.8 C, the floor at 26.9 C, the other walls at 27.4 C and the
box at 36.7 C. Air with a Boussinesq density, the RNG k-epsilon model with wall functions, starting still at 22.2 C. The mesh is made by
blockMesh when a run starts, graded towards the walls, the box and the slots; its blocks below the box's top are the cell zone
occupied (z up to 1.22 m), the rest the zone upper.

    python3 scripts/makeVentilatedRoom.py [caseDir] [--size F] [--inlet-velocity M/S] [--dt S] [--end S] [--write S] [--average-from S]

The inlet velocity is the experiment's: Wang and Chen supplied 0.10 m3/s (210 cfm), which through the slot is 1.366 m/s. Zuo et al. state
0.455 m/s, a third of that, and the heat balance of their well-mixed room confirms they ran a third of the flow; --inlet-velocity 0.455
(with --dt 0.1) runs their case. --size scales every cell size but the slots' (by default 1.4, about 58,000 cells); --average-from starts
the time averages of T and U (by default 300 s); --end is by default 400 s, by which the room has settled.

The case reads, as function objects: T and U at the paper's five sensors (s1 to s5) every 10 steps; the volume averages of T over the room
and over the occupied zone every 10 steps; and, at each written time, the time-averaged T and U along vertical lines from floor to ceiling
at the ten measured positions (sets), for comparison with the experiment.
"""
import argparse, math, os

p = argparse.ArgumentParser()
p.add_argument('case', nargs='?', default=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'packages', 'toolbox', 'samples', 'ventilatedRoom'))
p.add_argument('--size', type=float, default=1.4)
p.add_argument('--inlet-velocity', type=float, default=round(0.10 / (0.03 * 2.44), 4))
p.add_argument('--dt', type=float, default=0.03)
p.add_argument('--end', type=float, default=400.0)
p.add_argument('--write', type=float, default=100.0)
p.add_argument('--average-from', type=float, default=300.0)
a = p.parse_args()

C = 273.15
inletU, inletT = a.inlet_velocity, 22.2 + C
ceilingT, floorT, wallT, boxT = 25.8 + C, 26.9 + C, 27.4 + C, 36.7 + C
rho, cp, mu, Pr, beta = 1.2, 1006.0, 1.8e-5, 0.71, 1.0 / inletT
slot, outletH = 0.03, 0.08

# The block grid: breakpoints along each axis, and for each segment its grading as parts (fraction of the length, first cell, last cell).
X = [0.0, 0.61, 1.83, 2.44]
Y = [0.0, 0.61, 1.83, 2.44]
Z = [0.0, outletH, 1.22, 2.44 - slot, 2.44]
f = a.size
xs = [[(0.5, 0.02 * f, 0.06 * f), (0.5, 0.06 * f, 0.03 * f)], [(0.5, 0.03 * f, 0.08 * f), (0.5, 0.08 * f, 0.03 * f)], [(0.5, 0.03 * f, 0.06 * f), (0.5, 0.06 * f, 0.02 * f)]]
ys = [[(1.0, 0.08 * f, 0.04 * f)], [(0.5, 0.04 * f, 0.10 * f), (0.5, 0.10 * f, 0.04 * f)], [(1.0, 0.04 * f, 0.08 * f)]]
zs = [[(1.0, outletH / 5, outletH / 5)], [(0.5, outletH / 5, 0.07 * f), (0.5, 0.07 * f, 0.03 * f)], [(0.5, 0.03 * f, 0.08 * f), (0.5, 0.08 * f, slot / 4)], [(1.0, slot / 4, slot / 4)]]

def grading(length, parts):
    """A segment's cell count and blockMesh grading: each part's cells from its mean size, its expansion from first to last cell."""
    counts, spec = [], []
    for fraction, first, last in parts:
        span = length * fraction
        mean = first if abs(last - first) < 1e-12 else (last - first) / math.log(last / first)
        counts.append(max(1, round(span / mean)))
    total = sum(counts)
    for (fraction, first, last), n in zip(parts, counts):
        spec.append('(%g %g %.6g)' % (fraction, n / total, last / first))
    return total, '(%s)' % ' '.join(spec)
gx = [grading(X[i + 1] - X[i], xs[i]) for i in range(3)]
gy = [grading(Y[j + 1] - Y[j], ys[j]) for j in range(3)]
gz = [grading(Z[k + 1] - Z[k], zs[k]) for k in range(4)]

v = lambda i, j, k: (k * len(Y) + j) * len(X) + i
vertices = [(X[i], Y[j], Z[k]) for k in range(len(Z)) for j in range(len(Y)) for i in range(len(X))]
isBox = lambda i, j, k: i == 1 and j == 1 and k <= 1
blocks, cells = [], 0
for k in range(4):
    for j in range(3):
        for i in range(3):
            if isBox(i, j, k):
                continue
            corners = (v(i, j, k), v(i + 1, j, k), v(i + 1, j + 1, k), v(i, j + 1, k), v(i, j, k + 1), v(i + 1, j, k + 1), v(i + 1, j + 1, k + 1), v(i, j + 1, k + 1))
            zone = 'occupied' if k <= 1 else 'upper'
            blocks.append('hex (%s) %s (%d %d %d) simpleGrading (%s %s %s)' % (' '.join(map(str, corners)), zone, gx[i][0], gy[j][0], gz[k][0], gx[i][1], gy[j][1], gz[k][1]))
            cells += gx[i][0] * gy[j][0] * gz[k][0]

# The faces of each block side: x-, x+, y-, y+, z-, z+.
def side(i, j, k, which):
    return {
        'x-': (v(i, j, k), v(i, j, k + 1), v(i, j + 1, k + 1), v(i, j + 1, k)),
        'x+': (v(i + 1, j, k), v(i + 1, j + 1, k), v(i + 1, j + 1, k + 1), v(i + 1, j, k + 1)),
        'y-': (v(i, j, k), v(i + 1, j, k), v(i + 1, j, k + 1), v(i, j, k + 1)),
        'y+': (v(i, j + 1, k), v(i, j + 1, k + 1), v(i + 1, j + 1, k + 1), v(i + 1, j + 1, k)),
        'z-': (v(i, j, k), v(i, j + 1, k), v(i + 1, j + 1, k), v(i + 1, j, k)),
        'z+': (v(i, j, k + 1), v(i + 1, j, k + 1), v(i + 1, j + 1, k + 1), v(i, j + 1, k + 1)),
    }[which]
patches = {name: [] for name in ('inlet', 'outlet', 'ceiling', 'floor', 'eastWall', 'walls', 'box')}
neighbour = {'x-': (-1, 0, 0), 'x+': (1, 0, 0), 'y-': (0, -1, 0), 'y+': (0, 1, 0), 'z-': (0, 0, -1), 'z+': (0, 0, 1)}
for k in range(4):
    for j in range(3):
        for i in range(3):
            if isBox(i, j, k):
                continue
            for which, (di, dj, dk) in neighbour.items():
                ni, nj, nk = i + di, j + dj, k + dk
                inside = 0 <= ni < 3 and 0 <= nj < 3 and 0 <= nk < 4
                if inside and not isBox(ni, nj, nk):
                    continue
                if inside:
                    name = 'box'
                elif which == 'x-' and k == 3:
                    name = 'inlet'
                elif which == 'x+' and k == 0:
                    name = 'outlet'
                elif which == 'z+':
                    name = 'ceiling'
                elif which == 'z-':
                    name = 'floor'
                elif which == 'x+':
                    name = 'eastWall'
                else:
                    name = 'walls'
                patches[name].append('(%s)' % ' '.join(map(str, side(i, j, k, which))))

def write(path, text):
    full = os.path.join(a.case, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    open(full, 'w').write(text)

header = lambda cls, obj, loc='': 'FoamFile\n{\n    version 2.0;\n    format ascii;\n    class %s;\n%s    object %s;\n}\n' % (cls, ('    location "%s";\n' % loc) if loc else '', obj)
fmt = lambda q: '(%.9g %.9g %.9g)' % q
kinds = {'inlet': 'patch', 'outlet': 'patch'}
write('system/blockMeshDict', header('dictionary', 'blockMeshDict') + 'scale 1;\nvertices\n(\n%s\n);\nblocks\n(\n%s\n);\nedges\n(\n);\nboundary\n(\n%s);\n' % (
    '\n'.join('    ' + fmt(q) for q in vertices), '\n'.join('    ' + b for b in blocks),
    ''.join('    %s { type %s; faces (\n%s\n    ); }\n' % (name, kinds.get(name, 'wall'), '\n'.join('        ' + face for face in faces)) for name, faces in patches.items())))

# Turbulence at the inlet: 10% intensity, a length of 7% of the slot.
inletK = 1.5 * (0.1 * inletU) ** 2
inletEpsilon = 0.09 ** 0.75 * inletK ** 1.5 / (0.07 * slot)
turbulence = 'simulationType RAS;\nRAS\n{\n    RASModel RNGkEpsilon;\n    model RNGkEpsilon;\n    turbulence on;\n    printCoeffs off;\n}\n'
write('constant/g', header('uniformDimensionedVectorField', 'g') + 'dimensions [0 1 -2 0 0 0 0];\nvalue (0 0 -9.81);\n')
write('constant/momentumTransport', header('dictionary', 'momentumTransport') + turbulence)
write('constant/turbulenceProperties', header('dictionary', 'turbulenceProperties') + turbulence)
write('constant/thermophysicalProperties', header('dictionary', 'thermophysicalProperties') + '''thermoType
{
    type heRhoThermo;
    mixture pureMixture;
    transport const;
    thermo hConst;
    equationOfState Boussinesq;
    specie specie;
    energy sensibleEnthalpy;
}
mixture
{
    specie { molWeight 28.96; }
    equationOfState { rho0 %g; T0 %g; beta %.9g; }
    thermodynamics { Cp %g; Hf 0; }
    transport { mu %g; Pr %g; }
}
''' % (rho, inletT, beta, cp, mu, Pr))
field = lambda cls, name, dims, internal, bcs: header(cls, name, '0') + 'dimensions %s;\ninternalField uniform %s;\nboundaryField\n{\n%s}\n' % (dims, internal, bcs)
walls = lambda text: ''.join('    %s { %s }\n' % (name, text) for name in ('ceiling', 'floor', 'eastWall', 'walls', 'box'))
write('0/T', field('volScalarField', 'T', '[0 0 0 1 0 0 0]', '%g' % inletT,
    '    inlet { type fixedValue; value uniform %g; }\n    outlet { type inletOutlet; inletValue uniform %g; value uniform %g; }\n' % (inletT, inletT, inletT)
    + ''.join('    %s { type fixedValue; value uniform %g; }\n' % (name, value) for name, value in (('ceiling', ceilingT), ('floor', floorT), ('eastWall', wallT), ('walls', wallT), ('box', boxT)))))
write('0/U', field('volVectorField', 'U', '[0 1 -1 0 0 0 0]', '(0 0 0)',
    '    inlet { type fixedValue; value uniform (%g 0 0); }\n    outlet { type pressureInletOutletVelocity; value uniform (0 0 0); }\n' % inletU + walls('type noSlip;')))
write('0/p', field('volScalarField', 'p', '[1 -1 -2 0 0 0 0]', '1e5', '    ".*" { type calculated; value $internalField; }\n'))
write('0/p_rgh', field('volScalarField', 'p_rgh', '[1 -1 -2 0 0 0 0]', '1e5',
    '    inlet { type fixedFluxPressure; value $internalField; }\n    outlet { type fixedValue; value $internalField; }\n' + walls('type fixedFluxPressure; value $internalField;')))
write('0/k', field('volScalarField', 'k', '[0 2 -2 0 0 0 0]', '1e-4',
    '    inlet { type fixedValue; value uniform %.6g; }\n    outlet { type inletOutlet; inletValue uniform %.6g; value $internalField; }\n' % (inletK, inletK) + walls('type kqRWallFunction; value $internalField;')))
write('0/epsilon', field('volScalarField', 'epsilon', '[0 2 -3 0 0 0 0]', '1e-5',
    '    inlet { type fixedValue; value uniform %.6g; }\n    outlet { type inletOutlet; inletValue uniform %.6g; value $internalField; }\n' % (inletEpsilon, inletEpsilon) + walls('type epsilonWallFunction; value $internalField;')))
write('0/nut', field('volScalarField', 'nut', '[0 2 -1 0 0 0 0]', '0',
    '    inlet { type calculated; value $internalField; }\n    outlet { type calculated; value $internalField; }\n' + walls('type nutkWallFunction; value $internalField;')))
write('0/alphat', field('volScalarField', 'alphat', '[1 -1 -1 0 0 0 0]', '0',
    '    inlet { type calculated; value $internalField; }\n    outlet { type calculated; value $internalField; }\n' + walls('type compressible::alphatWallFunction; Prt 0.85; value $internalField;')))

# The paper's sensors: s1, s2, s4 and s5 as its text gives them (s2 and s5, on the west and east walls, moved 0.01 m into the room); s3, which
# the text does not give, read off its figure 10. The ten measured lines, at the positions Wang and Chen (2009) give in their figure 7.
sensors = [(1.22, 1.22, 1.5), (0.01, 1.22, 1.22), (2.15, 1.22, 0.95), (0.3, 1.22, 1.0), (2.43, 1.22, 1.22)]
lines = {'position%d' % (n + 1): xy for n, xy in enumerate([(0.2286, 1.2192), (0.6858, 1.2192), (1.1430, 1.2192), (1.6002, 1.2192), (2.0574, 1.2192),
    (1.2192, 0.2286), (1.2192, 0.6858), (1.2192, 1.1430), (1.2192, 1.6002), (1.2192, 2.0574)])}
lineSets = ''.join('''            %s
            {
                type uniform;
                axis z;
                start (%g %g %g);
                end (%g %g %g);
                nPoints 60;
            }
''' % (name, x, y, 1.22 if (0.61 < x < 1.83 and 0.61 < y < 1.83) else 0.005, x, y, 2.435) for name, (x, y) in lines.items())
functions = '''functions
{
    probes
    {
        type probes;
        libs (sampling);
        writeControl timeStep;
        writeInterval 10;
        fields (T U);
        probeLocations
        (
%s        );
    }
    roomAverage
    {
        type volFieldValue;
        libs (fieldFunctionObjects);
        writeControl timeStep;
        writeInterval 10;
        writeFields false;
        regionType all;
        operation volAverage;
        fields (T);
    }
    occupiedAverage
    {
        $roomAverage;
        regionType cellZone;
        name occupied;
    }
    wallHeatFlux
    {
        type wallHeatFlux;
        libs (fieldFunctionObjects);
        writeControl timeStep;
        writeInterval 10;
        writeFields false;
    }
    averages
    {
        type fieldAverage;
        libs (fieldFunctionObjects);
        timeStart %g;
        writeControl writeTime;
        fields
        (
            T { mean on; prime2Mean off; base time; }
            U { mean on; prime2Mean off; base time; }
        );
    }
    lines
    {
        type sets;
        libs (sampling);
        writeControl writeTime;
        setFormat raw;
        interpolationScheme cellPoint;
        fields (TMean UMean);
        sets
        {
%s        }
    }
}
''' % (''.join('            %s\n' % fmt(s) for s in sensors), a.average_from, lineSets)
write('system/controlDict', header('dictionary', 'controlDict') + '''application buoyantPimpleFoam;
startFrom startTime;
startTime 0;
stopAt endTime;
endTime %g;
deltaT %g;
writeControl runTime;
writeInterval %g;
purgeWrite 0;
writeFormat binary;
writePrecision 8;
timeFormat general;
runTimeModifiable true;
adjustTimeStep no;
%s''' % (a.end, a.dt, a.write, functions))
write('system/fvSchemes', header('dictionary', 'fvSchemes') + '''ddtSchemes { default Euler; }
gradSchemes { default Gauss linear; }
divSchemes
{
    default none;
    div(phi,U) Gauss linearUpwind grad(U);
    div(phi,h) Gauss linearUpwind grad(h);
    div(phi,K) Gauss linear;
    div(phi,k) Gauss upwind;
    div(phi,epsilon) Gauss upwind;
    div(((rho*nuEff)*dev2(T(grad(U))))) Gauss linear;
}
laplacianSchemes { default Gauss linear corrected; }
interpolationSchemes { default linear; }
snGradSchemes { default corrected; }
wallDist { method meshWave; }
''')
write('system/fvSolution', header('dictionary', 'fvSolution') + '''solvers
{
    "rho.*" { solver diagonal; }
    p_rgh { solver GAMG; smoother DIC; tolerance 1e-7; relTol 0.01; }
    p_rghFinal { $p_rgh; relTol 0; }
    "(U|h|k|epsilon)" { solver smoothSolver; smoother symGaussSeidel; tolerance 1e-8; relTol 0.1; }
    "(U|h|k|epsilon)Final" { $U; relTol 0; }
}
PIMPLE
{
    momentumPredictor yes;
    nOuterCorrectors 2;
    nCorrectors 2;
    nNonOrthogonalCorrectors 0;
}
relaxationFactors { equations { ".*" 1; } }
''')
write('system/decomposeParDict', header('dictionary', 'decomposeParDict') + 'numberOfSubdomains 4;\nmethod scotch;\n')
flow = inletU * slot * 2.44
write('README', '''Ventilated room sample for the Konjugate OpenFOAM package
========================================================

The ventilated room of Zuo, Wetter, Tian, Li, Jin and Chen (2016), "Coupling indoor airflow, HVAC, control
and building envelope heat transfer in the Modelica Buildings library", Journal of Building Performance
Simulation 9(4), 366-381, after the experiment of Wang and Chen (2009), "Assessment of various turbulence
models for transitional flows in enclosed environment", HVAC&R Research 15(6), 1099-1119, written as an
OpenFOAM case for buoyantPimpleFoam. This folder is part of the Konjugate OpenFOAM package and under its
licence, the Mozilla Public License 2.0. It is made by scripts/makeVentilatedRoom.py, which writes it
again with other settings.

The room:
- 2.44 m on each side, x east, y north, z up, with a heated box 1.22 m on each side on the floor at its
  centre;
- air coming in through a slot 0.03 m high along the whole top of the west wall (inlet) at %(u).4g m/s and
  22.2 C, %(flow).4f m3/s, and leaving through a slot 0.08 m high along the bottom of the east wall (outlet);
- the ceiling held at 25.8 C, the floor at 26.9 C, the east wall (eastWall) and the other walls (walls) at
  27.4 C and the box at 36.7 C;
- air with a Boussinesq density, the RNG k-epsilon model with wall functions, starting still at 22.2 C;
- %(cells)d cells, graded towards the walls, the box and the slots, made by blockMesh when a run starts,
  so the folder holds no mesh; the cells below the box's top are the cell zone occupied;
- a fixed time step of %(dt)g s, %(end)g s in all;
- a probes function object reading T and U at the paper's five sensors, which Konjugate's OpenFOAM window
  offers as outputs, the average temperature of the room and of the occupied zone, and the heat that
  passes through each wall (wallHeatFlux);
- the time-averaged T and U from %(avg)g s along vertical lines at the ten positions Wang and Chen
  measured (postProcessing/lines).

Run alone, the room settles within about 300 s at about 26.2 C. Averaged from 300 s, the temperature at
position 6 (x 1.2192 m, y 0.2286 m) is within about 0.4 K of Wang and Chen's measurement from floor to
ceiling, and the speed within about 0.05 m/s, as close as their own RNG k-epsilon simulation.

Zuo et al. give the inlet as 0.455 m/s, a third of the experiment's flow; scripts/makeVentilatedRoom.py
--inlet-velocity 0.455 --dt 0.1 writes their case, which settles at about 26.9 C, as in their paper.
''' % {'u': inletU, 'flow': flow, 'cells': cells, 'dt': a.dt, 'end': a.end, 'avg': a.average_from})
print('cells %d (x %s, y %s, z %s), inflow %.4f m3/s = %.1f air changes an hour, heat carried away at %.1f K rise per 100 W' % (
    cells, [g[0] for g in gx], [g[0] for g in gy], [g[0] for g in gz], flow, flow * 3600 / 2.44 ** 3, 100 / (rho * cp * flow)))
