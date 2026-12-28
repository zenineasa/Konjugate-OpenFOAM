#!/usr/bin/env python3
# Copyright © 2026 Zenin Easa Panthakkalakath
# SPDX-License-Identifier: MPL-2.0

"""Writes the convection loop sample (packages/toolbox/samples/convectionLoop): the thermal convection loop of Wang, Singer and Bau (1992),
"Controlling chaos in a thermal convection loop", Journal of Fluid Mechanics 237, 479-498, as an OpenFOAM case for buoyantPimpleFoam. A pipe
0.030 m across bent into a ring 0.760 m across, standing in the vertical x-z plane, full of water (Boussinesq), its lower half (heatedWall)
heated by a uniform flux and its upper half (cooledWall) held at the coolant's temperature. The mesh is an O-grid swept around the ring in
twelve blocks of 30 degrees, made by blockMesh when a run starts.

    python3 scripts/makeConvectionLoop.py [caseDir] [--power W] [--coolant K] [--n N] [--m M] [--along A] [--dt S] [--write S] [--heat-flux]

The case has a probes function object: T and U at the pipe's centre at 3, 6, 9 and 12 o'clock, every 10 steps, which Konjugate's OpenFOAM window
offers as outputs (the temperature at each point). --heat-flux adds a wallHeatFlux one, for checking the heat balance of a run on its own.
"""
import argparse, math, os

p = argparse.ArgumentParser()
p.add_argument('case', nargs='?', default=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'packages', 'toolbox', 'samples', 'convectionLoop'))
p.add_argument('--power', type=float, default=700.0)
p.add_argument('--coolant', type=float, default=293.15)
p.add_argument('--n', type=int, default=8)        # cells along the inner square's side
p.add_argument('--m', type=int, default=6)        # cells from the square to the wall
p.add_argument('--along', type=int, default=30)   # cells along each 30 degree segment
p.add_argument('--dt', type=float, default=0.05)
p.add_argument('--end', type=float, default=600.0)
p.add_argument('--write', type=float, default=600.0)
p.add_argument('--heat-flux', action='store_true')
a = p.parse_args()

R, r = 0.38, 0.015           # torus and pipe radii
s = 0.45 * r                 # half side of the O-grid's inner square
S = 12                       # segments around the torus, 30 degrees each, starting at 3 o'clock (phi = 0)
k, rho, cp, mu, beta = 0.6, 998.0, 4182.0, 1.0e-3, 2.1e-4

def point(phi, u, v):
    """A point of the cross-section at torus angle phi (from the +x axis, counterclockwise seen from -y): u along the torus radius, v along y."""
    c, sn = math.cos(phi), math.sin(phi)
    return ((R + u) * c, v, (R + u) * sn)

# Each station's eight vertices: the inner square's corners (0-3) and their rays on the circle (4-7), counterclockwise in (u, v).
local = [(s, s), (-s, s), (-s, -s), (s, -s)] + [(r * math.cos(t), r * math.sin(t)) for t in (math.pi / 4, 3 * math.pi / 4, 5 * math.pi / 4, 7 * math.pi / 4)]
verts, index = [], {}
for st in range(S):
    phi = 2 * math.pi * st / S
    for j, (u, v) in enumerate(local):
        index[(st, j)] = len(verts)
        verts.append(point(phi, u, v))
V = lambda st, j: index[(st % S, j)]

blocks, edges = [], []
fmt = lambda q: '(%.9g %.9g %.9g)' % q
for st in range(S):
    n0, n1 = st, st + 1
    g = '(%d %d %d)' % (a.n, a.n, a.along)
    blocks.append('hex (%d %d %d %d %d %d %d %d) %s simpleGrading (1 1 1)' % (V(n0, 0), V(n0, 1), V(n0, 2), V(n0, 3), V(n1, 0), V(n1, 1), V(n1, 2), V(n1, 3), '(%d %d %d)' % (a.n, a.n, a.along)))
    for q in range(4):
        i0, i1, o0, o1 = q, (q + 1) % 4, 4 + q, 4 + (q + 1) % 4
        blocks.append('hex (%d %d %d %d %d %d %d %d) (%d %d %d) simpleGrading (1 1 1)' % (V(n0, i0), V(n0, o0), V(n0, o1), V(n0, i1), V(n1, i0), V(n1, o0), V(n1, o1), V(n1, i1), a.m, a.n, a.along))
for st in range(S):
    phi = 2 * math.pi * st / S
    for q in range(4):  # the wall's arcs in the cross-section
        t = math.pi / 4 + math.pi / 2 * q + math.pi / 4
        edges.append('arc %d %d %s' % (V(st, 4 + q), V(st, 4 + (q + 1) % 4), fmt(point(phi, r * math.cos(t), r * math.sin(t)))))
    mid = 2 * math.pi * (st + 0.5) / S
    for j, (u, v) in enumerate(local):  # every vertex follows the torus to the next station
        edges.append('arc %d %d %s' % (V(st, j), V(st + 1, j), fmt(point(mid, u, v))))

# The wall faces of each segment's outer blocks, named by where they are: heated below the horizontal, cooled above.
def wallFaces(st):
    n0, n1 = st, st + 1
    return ['(%d %d %d %d)' % (V(n0, 4 + q), V(n1, 4 + q), V(n1, 4 + (q + 1) % 4), V(n0, 4 + (q + 1) % 4)) for q in range(4)]
cooled = [f for st in range(0, 6) for f in wallFaces(st)]    # phi 0..180: the upper half
heated = [f for st in range(6, 12) for f in wallFaces(st)]   # phi 180..360: the lower half

header = lambda cls, obj, loc='': 'FoamFile\n{\n    version 2.0;\n    format ascii;\n    class %s;\n%s    object %s;\n}\n' % (cls, ('    location "%s";\n' % loc) if loc else '', obj)
def write(path, text):
    full = os.path.join(a.case, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    open(full, 'w').write(text)

write('system/blockMeshDict', header('dictionary', 'blockMeshDict') + 'scale 1;\nvertices\n(\n%s\n);\nblocks\n(\n%s\n);\nedges\n(\n%s\n);\nboundary\n(\n    heatedWall { type wall; faces (\n%s\n    ); }\n    cooledWall { type wall; faces (\n%s\n    ); }\n);\n' % (
    '\n'.join('    ' + fmt(q) for q in verts), '\n'.join('    ' + b for b in blocks), '\n'.join('    ' + e for e in edges), '\n'.join('        ' + f for f in heated), '\n'.join('        ' + f for f in cooled)))

area = math.pi * 2 * r * math.pi * R           # the heated half's wall area
gradient = a.power / area / k
T0 = a.coolant
write('constant/g', header('uniformDimensionedVectorField', 'g') + 'dimensions [0 1 -2 0 0 0 0];\nvalue (0 0 -9.81);\n')
write('constant/momentumTransport', header('dictionary', 'momentumTransport') + 'simulationType laminar;\n')
write('constant/turbulenceProperties', header('dictionary', 'turbulenceProperties') + 'simulationType laminar;\n')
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
    specie { molWeight 18.0; }
    equationOfState { rho0 %g; T0 %g; beta %g; }
    thermodynamics { Cp %g; Hf 0; }
    transport { mu %g; Pr %g; }
}
''' % (rho, T0, beta, cp, mu, mu * cp / k))
write('constant/pRef', header('uniformDimensionedScalarField', 'pRef') + 'dimensions [1 -1 -2 0 0 0 0];\nvalue 1e5;\n')
field = lambda cls, name, dims, internal, bcs: header(cls, name, '0') + 'dimensions %s;\ninternalField uniform %s;\nboundaryField\n{\n%s}\n' % (dims, internal, bcs)
write('0/T', field('volScalarField', 'T', '[0 0 0 1 0 0 0]', '%g' % T0,
    '    heatedWall { type fixedGradient; gradient uniform %.9g; }\n    cooledWall { type fixedValue; value uniform %g; }\n' % (gradient, T0)))
write('0/U', field('volVectorField', 'U', '[0 1 -1 0 0 0 0]', '(0 0 0)', '    ".*" { type noSlip; }\n'))
write('0/p', field('volScalarField', 'p', '[1 -1 -2 0 0 0 0]', '1e5', '    ".*" { type calculated; value $internalField; }\n'))
write('0/p_rgh', field('volScalarField', 'p_rgh', '[1 -1 -2 0 0 0 0]', '1e5', '    ".*" { type fixedFluxPressure; value $internalField; }\n'))

# Probes at the pipe's centre at 3, 6, 9 and 12 o'clock (phi 0, 270, 180, 90 degrees).
probes = ''.join('        %s\n' % fmt(tuple(round(v, 12) + 0.0 for v in point(math.radians(d), 0, 0))) for d in (0, 270, 180, 90))
functions = ('''functions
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
%s}
''' % (probes, '''    wallHeat
    {
        type wallHeatFlux;
        libs (fieldFunctionObjects);
        writeControl timeStep;
        writeInterval 20;
        writeFields no;
    }
''' if a.heat_flux else ''))
write('system/controlDict', header('dictionary', 'controlDict') + '''application buoyantPimpleFoam;
startFrom startTime;
startTime 0;
stopAt endTime;
endTime %g;
deltaT %g;
writeControl runTime;
writeInterval %g;
purgeWrite 2;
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
    div(((rho*nuEff)*dev2(T(grad(U))))) Gauss linear;
}
laplacianSchemes { default Gauss linear corrected; }
interpolationSchemes { default linear; }
snGradSchemes { default corrected; }
''')
write('system/fvSolution', header('dictionary', 'fvSolution') + '''solvers
{
    "rho.*" { solver diagonal; }
    p_rgh { solver GAMG; smoother DIC; tolerance 1e-7; relTol 0.01; }
    p_rghFinal { $p_rgh; relTol 0; }
    "(U|h)" { solver smoothSolver; smoother symGaussSeidel; tolerance 1e-8; relTol 0.1; }
    "(U|h)Final" { $U; relTol 0; }
}
PIMPLE
{
    momentumPredictor yes;
    nOuterCorrectors 1;
    nCorrectors 2;
    nNonOrthogonalCorrectors 0;
    pRefPoint (0 0 %g);
    pRefValue 1e5;
}
''' % R)
write('system/decomposeParDict', header('dictionary', 'decomposeParDict') + 'numberOfSubdomains 4;\nmethod scotch;\n')
print('cells %d, heated area %.5f m2, flux %.1f W/m2, gradient %.2f K/m' % (S * a.along * (a.n * a.n + 4 * a.n * a.m), area, a.power / area, gradient))
