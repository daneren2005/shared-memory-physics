# Architecture Map

Internal orientation doc. Read this before exploring the source — it exists so an agent (or a
new contributor) can jump straight to the right file instead of re-deriving the layout. Keep it
current: see the rule in [AGENTS.md](../AGENTS.md). Example-driven API friction is tracked in
[LIBRARY-ERGONOMICS.md](LIBRARY-ERGONOMICS.md).

For **public API and behaviour** (what each component means, collision semantics, interpolation
trade-offs, examples), the [README](../README.md) is the source of truth — this doc points at its
sections rather than repeating them. For the **roadmap / scratch notes**, see `NOTES.md` (do not edit).

## Mental model

A 2D physics layer built on `@daneren2005/shared-memory-ecs`. `PhysicalWorld` also owns a live
`SharedSpatialMap` that client code and workers can query without rebuilding an index. All state lives in the ECS's
`SharedArrayBuffer` component blocks, so the simulation can run on a **worker thread** while the
main thread reads positions straight off its entities with no message-passing per entity.

The two library-supplied ECS `System`s (`PhysicsSystem`, `InterpolationSystem`) run on the main
thread and orchestrate; the actual per-entity work is an **update function** (`physicsUpdate` /
the closure from `createPhysicsUpdate`) that runs identically in-process or in a worker. The same
update module is imported by both the main thread and the game's worker entry file, so the two
backends never drift. Physics moves bodies in the shared spatial map, which allocates, so the physics updates set `requiresHeap`
and the ECS's `createReadOnlyEntitySystemWorker` refuses them. Pathfinding only reads, so its worker may use it.

```
main thread                              worker thread (optional)
  PhysicsSystem ── posts blocks + commands ──► EntitySystemWorker
    (gathers query, snapshots queue)            runs physicsUpdate / createPhysicsUpdate closure
  InterpolationSystem                          preRun: builds CollisionBroadphase (flatbush R-tree)
    (per-frame lerp for render)                per entity: accelerate → sweep → move → bounce/onCollision
                                               writes transform/interpolation into shared memory
  reads transform off shared block ◄───────────────────────────────┘  (no copy travels back)
```

## File map (`src/`)

| File | Responsibility | Key exports |
| --- | --- | --- |
| `index.ts` | Public barrel — the entire published surface. | (re-exports everything below) |
| `constants.ts` | Dependency-free event/query names, default physics step, and interpolation backlog settings. | `POSITION_UPDATED_EVENT`, `COLLIDABLE_QUERY`, `DEFAULT_PHYSICS_STEP_MS`, `BACKLOG_TARGET_STEPS`, `BACKLOG_CATCHUP_RATE` |
| `components/registry.ts` | `physicsRegistry` map + the component-map type slices systems are generic over. | `physicsRegistry`, `PhysicsComponents`, `PhysicsUpdateComponents`, `InterpolationComponents`, `InterpolationUpdateComponents` |
| `components/transform-component.ts` | Where/how big/facing. `x,y` = **centre**; `angle` radians CCW. | `transformDefinition`, `TransformComponent`, `TransformConfig`, `TransformSerialization` |
| `components/transform-component-constants.ts` | Dependency-free transform block offsets and size. | `TRANSFORM_*_INDEX`, `TRANSFORM_SIZE` |
| `components/velocity-component.ts` | World units per **second**. Keyed `velocityX/Y` in configs, plus optional linear `damping` that bleeds speed off each step so a mover coasts to a stop. | `velocityDefinition`, `VelocityComponent`, `VelocityConfig`, `VelocitySerialization` |
| `components/velocity-component-constants.ts` | Dependency-free velocity block offsets and size. | `VELOCITY_*_INDEX`, `VELOCITY_SIZE` |
| `components/dynamics-component.ts` | Persistent acceleration + inverse mass. Acceleration, queued forces, and queued impulses are integrated on the physics backend. | `dynamicsDefinition`, `DynamicsComponent`, `DynamicsConfig`, `DynamicsSerialization` |
| `components/dynamics-component-constants.ts` | Dependency-free dynamics block offsets and size. | `DYNAMICS_*_INDEX`, `DYNAMICS_SIZE` |
| `components/body-component.ts` | Shape + collide category/mask + sensor + continuous-collision flag, plus a runtime-only `dying` bit. A body is what makes an entity collidable. Shape/sensor/ccd/blocksPath/dying share one packed flags word (`BODY_FLAGS_INDEX`), read via `bodyShape`/`isSensor`/`isContinuous`/`blocksPath`/`isDying`. `blocksPath` is a pathfinding hint the physics never reads. | `bodyDefinition`, `canCollide`, `isSensor`, `isContinuous`, `blocksPath`, `isDying`, `markDying`, `bodyShape` |
| `components/body-component-constants.ts` | Dependency-free shape values, collision defaults, body block offsets, and packed flag masks. | `SHAPE_*`, `DEFAULT_COLLIDE_*`, `BODY_*` |
| `components/polygon-component.ts` | Fixed-capacity sidecar block for convex polygon vertices. Validates 3-16 boundary vertices and stores them normalized around their source bounds (or a given width/height box), so transform size scales the outline. Only polygon entities allocate it. | `polygonDefinition`, `preparePolygon`, `PolygonVertex`, `PreparedPolygon` |
| `components/polygon-component-constants.ts` | Dependency-free polygon vertex limit, block offsets, and capacity. | `MAX_POLYGON_VERTICES`, `POLYGON_*` |
| `components/bounciness-component.ts` | Standalone bounce float (not part of body block). | `bouncinessDefinition`, `BouncinessComponent`, `BouncinessConfig` |
| `components/bounciness-component-constants.ts` | Dependency-free bounciness block offset and size. | `BOUNCINESS_INDEX`, `BOUNCINESS_SIZE` |
| `components/interpolation-component.ts` | Render position + publication/pacing fields (`tick`, latest/cumulative/remaining duration, cached target), exposed on the block so a spawn can seed a first segment by hand. | `interpolationDefinition`, `InterpolationComponent`, `InterpolationConfig` |
| `components/interpolation-component-constants.ts` | Dependency-free interpolation block offsets and size, including publication and cached-target slots. | `INTERPOLATION_*_INDEX`, `INTERPOLATION_SIZE` |
| `systems/physics-system.ts` | Main-thread `EntityWorkerSystem`: gathers entities, snapshots one-run force/impulse/velocity commands, decides which queries/blocks travel, stamps `tick`, and gates move-reporting. Fixed step default. `startInterpolation(entity)` seeds a just-spawned mover so it is drawn moving now (feeds its step + accumulator to `startSpawnInterpolation`). | `PhysicsSystem`, `PhysicsSystemConfig`, `VelocityAssignment` |
| `systems/physics-update.ts` | The per-entity update run on either backend. `physicsUpdate` = movement only; `createPhysicsUpdate` = sweeping + native bounce + `onCollision`. Owns interpolation publication, the atomic move, and the callback command queue retained by each backend. `world.dieAtImpact` (set per run in `preRun`) is the death-interpolation entry a callback calls instead of `entityDied`. | `physicsUpdate`, `createPhysicsUpdate`, `PhysicsWorld`, `PhysicsCallbackWorld`, `DeathInterpolationEntity` |
| `systems/collision.ts` | Broadphase (flatbush R-tree bucketed by collide category) + narrowphase sweep/overlap. `contactPoint` and `contactNormal` report first-touch geometry, including for swept sensors. | `CollisionBroadphase`, `CollisionContact`, `MoveResult`, `SweepResult` |
| `systems/bounce.ts` | Native velocity response at solid contacts: reflect entities with bounciness and optionally stop non-bouncing entities along the contact normal. Applied to both sides of a contact. | `bouncePair`, `bounce` (internal) |
| `systems/spatial-index.ts` | Same R-tree without collide categories — targeting / range / nearest queries. Snapshot per run. | `SpatialIndex`, `SpatialFilter` |
| `actions/integrate-dynamics.ts` | Shared semi-implicit Euler velocity step used by both movement paths before displacement. | `integrateDynamics` |
| `actions/queue-dynamics-vector.ts` | Validates and accumulates force/impulse commands. | `queueDynamicsVector` (internal) |
| `actions/queue-velocity-assignment.ts` | Validates and queues velocity assignments, keeping the latest value per axis. | `queueVelocityAssignment` (internal) |
| `actions/combine-dynamics-commands.ts` | Merges deferred callback commands with incoming main-thread commands. | `combineDynamicsCommands` (internal) |
| `actions/find-dynamics-command.ts` | Binary search of entity-id-sorted command records. | `findDynamicsCommand` (internal) |
| `actions/find-dynamics-command-offset.ts` | Binary search of the sorted flat command buffer. | `findDynamicsCommandOffset` (internal) |
| `actions/dynamics-commands.ts` | Shared command types, flat-buffer offsets/flags, and zero-value command factory. System transport uses `Float64Array`; custom worlds and merged commands can use records. | `DynamicsCommand`, `DynamicsCommandBuffer`, `DynamicsCommandQueue`, `DynamicsWorld`, `DYNAMICS_COMMAND_*`, `emptyCommand` (internal) |
| `actions/update-spatial-map.ts` | Refreshes an entity's live spatial bounds after a raw-block edit on either backend. | `updateSpatialMap` |
| `actions/get-spatial-map.ts` | Returns the live map or reconstructs and caches its worker handle from shared memory. | `getSpatialMap` |
| `actions/add-physical-world-data.ts` | Copies the shared spatial-map memory handles into a system's run data. | `addPhysicalWorldData` |
| `actions/snap-entity.ts` | Resets render interpolation to the entity's transform after a teleport. | `snapEntity`, `SnappableEntity` |
| `actions/start-spawn-interpolation.ts` | Seeds a moving spawn's render segment and jumps its transform forward without a sweep. | `startSpawnInterpolation`, `SpawnableEntity`, `SpawnInterpolationOptions` |
| `actions/set-entity-position.ts` | Sets an absolute position in raw entity blocks and refreshes the shared spatial map on the calling thread. Does not sweep; counts a snap in a passed interpolation block. | `setEntityPosition` |
| `actions/crowd-steering.ts` | Opt-in: steers movers around each other from a game's own movement update. Nothing in the library imports it. | `CrowdSteering`, `CrowdSteeringOptions` |
| `systems/spatial-bounds.ts` | Converts transform/body shapes to the axis-aligned bounds stored in the live spatial map. | `spatialBounds` (internal) |
| `world.ts` | `BaseWorld` subclass that owns the live `SharedSpatialMap`, tracks entity/component lifecycle, exposes entity-level searches, and supplies map handles to worker worlds. Its optional entity generic preserves a consumer's registered wrapper union through lifecycle events and spatial results. | `PhysicalWorld`, `PhysicalWorldEntity`, `PhysicalWorldOptions` |
| `systems/interpolation-system.ts` | Main-thread system that runs the per-frame render-position lerp; snapshots committed physics ticks per run. | `InterpolationSystem`, `InterpolationSystemConfig` |
| `systems/interpolation-channels.ts` | Per-world main-thread registry of PhysicsSystems (channel = index) so interpolation can snapshot each run's committed tick. | `registerInterpolationChannel`, `snapshotCommittedTicks` (internal) |
| `systems/interpolation-update.ts` | The lerp itself (`render += (target-render)*frameDuration/remainingDuration`), runnable in a worker too. | `interpolationUpdate` |
| `math/shapes.ts` | Primitive-shape overlap, contact direction + distance functions. Rectangle/circle/capsule remain an oriented core grown by a radius. | `shapesOverlap`, `contactNormal`, `orientedBoxesOverlap`, `segment*DistanceSquared`, `shapeHalfWidth/Height`, `shapeRadius`, `Vector` |
| `math/polygons.ts` | Convex SAT used only when at least one side is a polygon; projects the other polygon or primitive analytically and supplies the matching contact normal. | `polygonShapesOverlap`, `polygonContactNormal` |
| `components/navigation-component.ts` | A mover's goal, active flag and the path found to it, plus raw-block helpers any thread uses to ask for and read paths. Not in `physicsRegistry`: games spread `navigationRegistry`. Goal and waypoints are Float32 bit patterns in the Int32 block (`loadFloat32`) so request/result ids can use Atomics. | `navigationDefinition`, `navigateTo`, `setNavigationGoal`, `stopNavigating`, `requestPath`, `isPathPending`, `isUnreachable`, `waypoint`, `writePath` |
| `components/navigation-component-constants.ts` | Dependency-free navigation block offsets, waypoint cap and size. | `NAVIGATION_*` |
| `pathfinding/nav-grid.ts` | Per-tile blocker counts (so overlapping blockers remove in any order), terrain speed (0 stored for open ground, which reads one grid-wide `openGroundSpeed`), 4-connected regions for an O(1) unreachable check. Also keeps what searches read flat: `stepCosts()` per tile and `fastTiles()`, the bounds of everything quicker than open ground. | `NavGrid`, `Rect`, `TileRange` |
| `pathfinding/grid-a-star.ts` | A* over tile anchors, footprint-aware for movers bigger than a tile, terrain-costed, relocates a blocked start/goal, then smooths. Scratch arrays are stamped, not cleared. The estimate allows for fast tiles only within `NavGrid.fastTiles()`, so one road does not widen every search. | `GridAStar`, `GridAStarOptions` |
| `pathfinding/path-search.ts` | Request/result types and the `PathSearch` seam for swapping algorithms. | `PathSearch`, `PathRequest`, `PathResult`, `PathStatus`, `Point` |
| `pathfinding/line-of-sight.ts` / `smooth-path.ts` / `min-heap.ts` | Box sweep over tiles (slowest terrain touched, or Infinity if blocked); terrain-aware string pulling, furthest shortcut first, sampling only legs over mixed terrain; the A* open list. | `sweepCost`, `smoothPath`, `MinHeap` |
| `pathfinding/path-blockers.ts` | The blocker/gate query definitions, body → tile rect, and rect add/remove against grids. | `pathBlockerQueries`, `blockerRect`, `applyRectChanges`, `PATH_BLOCKERS_QUERY`, `PATH_GATES_QUERY` |
| `pathfinding/navigation-state.ts` | Worker-local grids: blockers only, plus one per set of gate categories a mover's mask takes in (cloned on first use). Terrain and open ground speeds apply to all. | `NavigationState`, `createNavigationState`, `navigationGridFor`, `setNavigationTerrainSpeed`, `setNavigationOpenGroundSpeed`, `applyPathBlockerChanges`, `applyPathGateChanges` |
| `pathfinding/pathfinding-update.ts` | The per-entity update on either backend: searches active pending movers within an iteration budget, rechecks settled paths when blockers are added, ignores blockers a mover's own shape (not its box) is inside. Game hooks (`init`/`queryChanged`/`preRun`) are baked in; `pathfinding.gateCategories` metadata is stamped on for the system. | `createPathfindingUpdate`, `pathfindingUpdate`, `PathfindingWorld` |
| `pathfinding/pathfinding-system.ts` | Main-thread `EntityWorkerSystem` over `navigation` + `transform` (+ optional `body`), building blocker/gate queries from the update's metadata. Its live `iterationBudget` field is sent each run as `world.iterationBudget`, overriding the update's baked budget. | `PathfindingSystem`, `PathfindingSystemConfig` |
| `pathfinding/follow-path.ts` | Follower bookkeeping: advances waypoints, re-requests at the end of an incomplete path, writes the next target without allocating. | `followPath`, `FollowStep` |
| `pathfinding/flow-field.ts` | The shared result: a direction code per tile (a `SharedGrid`), plus goal and request/result ids any thread can use. `follow` is `followPath` for a field: it lines movers up with a step near walls and lets them keep their place in open ground (`FLOW_OPEN_FLAG`). Movers off the map are led along its edge to a way in (`FLOW_BLOCKED_FLAG` marks tiles that are not one). | `FlowField`, `FlowFieldOptions`, `FlowFieldData` |
| `pathfinding/flow-field-search.ts` | Dijkstra outward from the goal over a `NavGrid`, with `GridAStar`'s step costs and footprint anchors. Seeds the ring around a blocked goal and leads out of blockers. | `FlowFieldSearch` |
| `pathfinding/flow-field-update.ts` | `WorkerSystem` run function: keeps a `NavigationState` from the blocker/gate queries and refills each field whose request id, grid or `NavGrid.version` changed, or all of them when a look at the crowd changed any tile's cost. Widens a goal inside a blocker to the whole blocker. | `createFlowFieldUpdate`, `flowFieldUpdate`, `FLOW_CROWD_QUERY` |
| `pathfinding/flow-crowding.ts` | How packed with movers each tile is, blurred and remembered between looks, as cost multipliers for the search. | `FlowCrowding` (internal) |
| `pathfinding/flow-field-system.ts` | Main-thread `WorkerSystem` (runs with no matching entities) over a list of same-size fields, re-read on each load if given as a function. Sends its live `crowdSettings` each run from `addDataToWorld`, which a subclass must call. | `FlowFieldSystem`, `FlowFieldSystemConfig` |
| `grid/shared-grid.ts` | One number per cell in shared memory, with a version readers compare. `sharedBuffer` allocates it, falling back to a plain buffer. | `SharedGrid`, `SharedGridData`, `sharedBuffer` |

Tests sit in `__tests__/` next to what they cover; shared worker/world fixtures live in
`src/__tests__/fixtures/`. `examples/` is a Phaser-rendered playground (Phaser is a dev dep only). Its shared
renderer supports optional stick-figure, coin, and enemy appearances while collision geometry remains an
ordinary physics body; the platformer example demonstrates gravity, jumping, patrols, sensors, and game events.

The two pathfinding examples (`examples/pathfinding.ts`, `pathfinding-stress.ts`) run three stepped systems from
`examples/src/systems/`: a `PathfindingSystem` subclass whose update swaps `GridAStar` instances so diagonal/smoothing
toggle live and copies a shared `TerrainData` speed grid into its nav grids when its version changes; a
`PathFollowSystem` worker that turns `followPath` into velocity (scaled by terrain); then the ordinary sweep physics.
`examples/flow-field-stress.ts` runs the same scene (shared through `obstacle-field.ts`) either on those systems or on a
`FlowFieldSystem` plus `FlowFollowSystem`, for comparison. `systems/terrain-sync.ts` feeds terrain to both.
Its movers collide with each other, so both followers pass their velocity through the library's `CrowdSteering`.
The water example (`examples/water.ts`) is a side-view grid, not bodies. `systems/water-grid.ts` holds a water level per
vertical run of open cells, joins neighbouring runs like connected pipes, and steps only mid-air water cell by cell.
`WaterSystem` runs it from `preRun` on its own worker, then floats each `dynamics` entity by writing its acceleration and
damping. The worker is the sole writer of the shared grid; the main thread sends changes through `queueEdit`.

Examples can add `drawUnder`/`drawOver` canvas layers, `pointerDrag`, `stats` rows, and `select` controls.

The platformer demonstrates dynamics from both threads: persistent acceleration supplies gravity, a main-thread
velocity command supplies jumping, and its worker-safe collision callback queues knockback. Its update opts into
`stopVelocityOnContact`, so floors, ceilings, walls, and slopes settle velocity without callback code.

## Invariants & gotchas (the non-obvious rules)

- **Pathfinding blockers never move.** Each `blocksPath` body is rasterised once when it joins the blocker query and
  removed by the same rect when it leaves; a moved blocker must leave and rejoin (e.g. `checkAddEntity` after a flag
  change). Only *added* blockers trigger a recheck of settled paths; removals just let later searches find shorter ways.
- **The pathfinding update needs ECS >= 1.10**, whose `init` receives the loaded query members. Entities present at
  load never reach `queryChanged`, so `init` replays them through the same add handlers.
- **The ECS only runs an update's `init` from `world.load`.** A world filled with `loadEntity` and then `init()`ed never
  loads, which left `world.navigation` undefined. `PathfindingSystem.init` therefore calls `finishLoading` itself if
  nothing has loaded it yet, as does `FlowFieldSystem.init`; the load consumes pending query deltas, so blockers are not rasterised twice. The init
  result is re-assigned onto a fresh run world each run, so per-load state a hook mutates must live in an object.
- **`NavGrid.version` must go up on every change that could alter a route.** It is the only thing that tells the flow
  field update a field is stale, so a new `NavGrid` mutator has to bump it.
- **`NavGrid` regions update in place.** Opening a tile joins regions by union-find; blocking one rebuilds them (lazily)
  only when its open neighbours no longer meet around it. Ids are only good for comparing, and change as blockers do.
- **The A* estimate must stay consistent**, not just admissible, as closed tiles are never reopened. That is why the fast
  tiles' bounds are grown by a tile on the way in, and why `fastTiles()` may be loose but never too small.
- **Flow field directions are published before the result id**, and built in scratch first, so `pending` turning false
  means the new directions are readable. A racing reader may still mix old and new tiles; `follow` caps its lookahead.
- **`CrowdSteering` stays opt-in.** No system or update may import it, so games that do not use it run and bundle none of
  it. It judges neighbours by how far they really moved, not by their velocity: a blocked mover's velocity still says it
  is leaving, and believing that is what locks a crowd up.
- **`FlowField.follow` keeps movers a sliver off walls** (`WALL_CLEARANCE`). One brought exactly flush can round to just
  inside the wall's corner, where physics blocks every move past it.
- **The search budget is work, not time, and can change per run.** `PathfindingSystem.addDataToWorld` writes its
  `iterationBudget` onto the run world; a subclass overriding it **must call `super.addDataToWorld(world)`** or the
  override never reaches the update. The check runs before each search, so one search can overshoot by up to the
  search's own `maxIterations`.

- **Polygon bodies are convex and capped at 16 vertices.** `vertices` loads a separate fixed-size polygon block,
  so primitive bodies pay no vertex storage. Loading recentres and normalizes the outline to its source bounds -
  or, given with `width`/`height`, keeps the vertices as centre offsets that must fit inside that box (the
  broadphase indexes the box); the transform's width/height scale it thereafter. Primitive pairs stay on `math/shapes.ts`; only a pair with
  `SHAPE_POLYGON` enters `math/polygons.ts`. Concave outlines must be split into convex bodies.
- **Fixed 50ms step by default** (`DEFAULT_PHYSICS_STEP_MS`). A move is swept where it *ends*, so a
  step longer than an obstacle is thick lets a fast entity tunnel through it. `deltaBetweenRuns: 0`
  = every frame. (README → "The step")
- **Continuous collision detection is a per-body opt-out of that ceiling** (`continuousCollisionDetection`
  on the body block, the `BODY_CCD_FLAG` bit of the packed flags word). It swaps the single end-of-move test for a swept-path test - one extra
  covering-shape overlap per candidate, gated on `searcher.ccd` so no non-ccd body pays anything. It touches
  three places in `collision.ts`: `gatherContinuousCandidates` + `sweepContinuous`/`entryFraction` (blocking,
  first-contact rather than rest-against, so it handles a pass-through refine cannot), the swept branch of
  `forEachOverlapping` (detection - this is what catches a fast *sensor*, since a sensor is never gathered as a
  blocker), and the free `sweptOverlaps`. A continuous body never corner-slides. `forEachOverlapping` runs after
  the move, so it takes the just-applied delta as trailing args to reconstruct the path; `sweep`/`resolveMove`
  run before the move, so `searcher.x/y` is already the start.
- **The `tick` publication protocol.** Physics atomically stores a NaN dirty marker before changing a segment,
  then release-stores its `tick` after timing and transform are complete. Interpolation samples the stamp around its
  reads and accepts the new snapshot only when both samples are the same non-NaN tick. A subclass
  overriding `addDataToWorld` **must call `super.addDataToWorld(world)`** or nothing gets a tick and
  interpolation stops noticing steps.
- **A run is drawn only once it has committed.** A worker publishes entity by entity while the main thread renders,
  so without a gate one frame draws part of a run at its new step and part at the old one, and entities that ran out
  of segment lose render time for good (the Wasp CI flake: two ships drifting 15-35px apart at 25fps). Physics copies
  the current publication into the `PREVIOUS_*` slots (own NaN-dirty `PREVIOUS_TICK`) *before* dirtying the current
  tick, and stamps its `interpolationChannel`. `PhysicsSystem.committedTick` is `tick - 1` while a worker run is in
  flight. `InterpolationSystem.addDataToWorld` snapshots all channels once per run; an entity whose current tick is
  torn or newer than its channel's commit reads the previous slot instead. Channel 0 (hand-driven updates) is ungated.
- **Interpolation time is cumulative.** A late physics run may publish a long segment and then replace it with a
  normal step before rendering has played the long one. Physics therefore publishes total simulated duration;
  interpolation adds every newly observed millisecond to its remaining render timeline and moves from its current
  render position toward the latest transform over that time. Publications can be coalesced, but never skipped.
- **Moves use `addAtomicFloat32`, not `+=`.** The transform is shared memory another thread may add
  to in the same instant; a plain read-modify-write would drop a move.
- **Dynamics is integrated before movement.** Both library update paths use semi-implicit Euler, so persistent
  acceleration and queued force change this step's velocity before displacement, followed by the queued impulse.
  The collision broadphase grows moving entries by the larger of their starting and resulting velocities;
  otherwise two command-driven movers could leave the boxes indexed for their old velocities and never become
  candidates.
- **Linear damping is implicit and lives on the velocity block.** `integrateDynamics` reads `VELOCITY_DAMPING_INDEX`
  and multiplies the integrated velocity by `1/(1+damping*seconds)` — stable at any step, never reversing. It runs
  even for an entity with no dynamics/commands (the early-out also checks `damping === 0`), but an explicit velocity
  assignment stays authoritative and bypasses damping for that step.
- **Dynamics commands cross at the run boundary.** `PhysicsSystem.addDataToWorld` swaps out the pending map and
  sends an entity-id-sorted flat `Float64Array`, avoiding record-by-record structured cloning. Commands queued
  after that swap target the next run. Every snapshot is consumed once, including entries whose entity is absent
  from the mover query; an entity without `dynamics` uses inverse mass `1`. Force and impulse are integrated first;
  queued velocity axes then replace the result before movement, with the last assignment per axis winning.
- **Collision callback commands are next-run commands.** Each `PhysicsSystem` stamps a private queue id into its run
  data. The update function retains commands by that id inside the active backend, then `preRun` combines the
  previous callback's commands with commands received from `PhysicsSystem` and installs
  `queueForce`/`queueImpulse`/`queueVelocity` for the current callback to refill the queue. This cannot depend on the
  ECS update `init` hook: a fresh world initializes systems without running the separate load phase. Deferring makes
  behavior independent of update order. Forces and impulses sum; a main-thread velocity assignment is causally
  newer and replaces a callback assignment per named axis.
- **Flatbush remains the hot path.** `CollisionBroadphase` and `SpatialIndex` are packed snapshots for many
  queries in one run. `PhysicalWorld.spatialMap` is updated after each finalized physics move so clients and
  low-query workers always have an index without rebuilding Flatbush. A custom update that changes a transform
  after the library physics call must use `updateSpatialMap`; a main-thread edit uses `updateSpatialEntity`.
  `setEntityPosition(world, entity, position)` combines an absolute raw-block placement with its spatial update
  on either backend. Each coordinate is stored atomically; the transform and index are not a single transaction.
  It does not sweep for collisions. Given an interpolation block it sets `INTERPOLATION_SNAP_INDEX` after the
  transform. The reader exchanges the flag to 0 before reading the transform and jumps; while it would draw from the
  previous slot (which may predate the teleport) it puts the flag back and holds.
- **`POSITION_UPDATED_EVENT` carries only ids**, as one array per run (never per entity — that's the
  whole point). The worker only pays for it when someone is listening (`reportMoves`).
- **`filter` vs `scope` on `PhysicsSystem`.** Both are query filters the ECS applies at gather time
  (`EntityWorkerSystemQuery.filter`), but they sit on different queries. `filter` narrows only the mover
  query, so a shard steps a subset while still sweeping the whole world. `scope` is applied to the
  mover query *and* the `COLLIDABLE_QUERY`, so a scoped-out body never enters the broadphase — that is
  what isolates overlapping groups (solar systems). Given both, a mover must pass each; the collidable
  set is scoped but never sharded. No collision.ts change: the broadphase indexes whatever it's handed.
- **A contact is resolved once per pair per run.** Both sides find it — one sweeping into it, the
  other overlapping it on its own turn — and `CollisionBroadphase.claimContact` gives it to whichever
  looked first; the second side's turn is a no-op. So `onCollision` fires **once**, and a callback
  must act on *both* `self` and `other`: the other side gets no call of its own. Which one is `self`
  follows update order. Filtering is symmetric. The claim set lives on the broadphase because that is
  what a run is scoped to — `preRun` builds a new one, so nothing has to be cleared.
- **Callback normals are oriented from `other` to `self`.** `CollisionContact.normalX/Y` is evaluated at first
  touch and uses the same primitive/polygon geometry as bounce. Negate it for the other side. Continuous sensors
  that finish beyond a target are evaluated at their swept entry point; exact coincident centres report `(0, 0)`.
- **The native bounce turns both sides around** in that one resolution, each by its own bounciness,
  because the sweep leaves the pair *touching* rather than overlapping — the entity that was run into
  would never find the contact on its own turn, and one that died mid-run is filtered out of the tree
  before it could. A mover with no bounciness therefore still runs the overlap pass when *anything*
  in the run is bouncy (`CollisionBroadphase.hasBounciness`). The bounce is a reflection, not an
  impulse: a still entity has no velocity into the surface, so nothing is transferred to it.
- **Scheduler access is declared by the library.** `PhysicsUpdateMetadata.writes` (from `createPhysicsUpdate`,
  `PHYSICS_WRITES` for the bare update) is merged with the config's `writes` into `PhysicsSystem.writes`;
  `InterpolationSystem` writes only `interpolation` and `PathfindingSystem` writes `navigation` (plus config `writes`).
  A callback's own effects are the game's to declare.
- **`stopVelocityOnContact` is opt-in and subordinate to bounciness.** With it enabled on
  `createPhysicsUpdate`, each non-bouncy side of a solid contact loses only the velocity component pointing into
  the shape-accurate normal. The default remains sweep-only velocity behavior; sensors never receive a solid
  response, and entities carrying bounciness keep their existing restitution response.
- **Self is not re-checked for death between contacts.** The `DEAD_INDEX` guard runs once at the top
  of the update, and `forEachCandidate` filters dead *others*. An entity that wedges between two
  things in one run and dies on the first still resolves the second.
- **A moving spawn is drawn frozen until its first step, unless seeded — and seeding opens at the spawn and jumps
  the transform forward.** Interpolation only blends between two positions the simulation produced, and a fresh
  entity has just the one, so it holds at its spawn point (up to a whole step) before the first run gives it a
  second. `startSpawnInterpolation` (via `PhysicsSystem#startInterpolation`) instead **opens the render at the spawn
  point** and moves it out along the velocity at true speed, **jumping the transform forward** to where that motion
  reaches by the time the first real step lands (whatever is left of the step, `1 - accumulator/step`), so the
  seeded segment hands straight over with no seam. The jump is a real move applied **without a collision sweep**:
  the entity skips forward up to a step (so it can *tunnel* through anything within that span of the spawn) and runs
  that far ahead of its velocity for the rest of its life. That is a deliberate trade for **spawned projectiles** —
  a shot fired into a target still lands inside it and is killed by the next run's overlap test; only something thin
  enough to sit entirely within that jumped span is passed through uncaught. Do not use it where a step of collision
  must not be skipped. The transform is jumped to the segment's end, so the render is still never drawn ahead of the
  simulation. The protocol fields (`duration`/`syncedTick`/`tick` and cached target) are exposed on the interpolation
  block's wrapper for exactly this; `tick` round-trips through the release-store.
- **Death interpolation is the spawn seeding run backwards, and defers the kill by a step.** A callback that
  calls `world.dieAtImpact(dying, other)` instead of `callbacks.entityDied` retargets the dying entity's current
  interpolation segment to end on the point it struck (`CollisionBroadphase.contactPoint`, the entry fraction the
  CCD blocker path already refines) and sets the runtime-only `BODY_DYING_FLAG`. Nothing is removed on the spot;
  the entity is killed at the top of its **next** update, which is the one extra step the render needs to play the
  final stride onto the impact - otherwise a fast continuous mover, whose render lags a step and whose swept kill
  can fire a stride early, blinks out well short of what it hit. A dying body is filtered out of the broadphase
  (`forEachCandidate`), the same as a dead one, so it is never run into again on this run or the next. Gameplay
  events (a hit, a score) still fire immediately in the callback; only the visual removal waits. The flag is set
  in shared memory, not the update closure, so any worker stepping the entity sees it and it survives to the next
  run.
- **Render position (`interpolation`) is read-only for rendering.** Anything deterministic (AI,
  targeting, saves) must read `transform`; the render position depends on local frame timing.
- **Transform saves omit zero angles.** `TransformSerialization.angle` is optional; loading an omitted
  angle defaults to `0`.
- **Only capsules must name their `shape`**; circle vs rectangle is inferred from `radius` vs
  `width/height`. A capsule's core runs along its longer side (`capsuleCoreAngle`), so a taller-than-wide
  capsule lies a quarter turn off its facing. Touching exactly = not overlapping; zero-area = never overlaps.
- **The bounce normal comes off the same geometry detection used** (`contactNormal`), not off the
  bounding boxes: boxes part along the shallowest of their own four face directions, rounds along the
  gap between their cores. A bounding-box normal is only ever one of the world axes, so a pair meeting
  at an angle reflected the wrong component of its velocity - or, when nothing pointed along that axis,
  the `into >= 0` guard skipped the bounce and the mover carried straight on through.

Interpolation caches the last coherent target and step duration in consumer-owned fields. A torn read continues that segment for the current frame, stopping at its endpoint if necessary; it never reads an in-progress transform or loses render time merely because publication overlaps rendering. Spawn and teleport helpers also seed/reset this cache.

## Thread / dependency notes

- `@daneren2005/shared-memory-ecs` (^1.12.0) and `-objects` are **peer deps** — a game must register these
  components against the same ECS copy it builds its world with.
- `flatbush` is a real runtime dependency (the R-tree).
- Shared system constants live in dependency-free `constants.ts`; importing event/query names or timing
  defaults does not load a system or update implementation.
- Component block offsets, sizes, shapes, and flags live in sibling `components/*-component-constants.ts`
  modules with no imports. Raw-block actions, math, and updates import these directly so a constant lookup
  does not load component wrappers or polygon preparation. The root barrel preserves its existing exports.
- Entity, spatial-map, and dynamics helpers live in individual `actions/` modules. Internal callers import those files
  directly; action imports from `world.ts` and component wrappers are type-only where possible, avoiding
  main-thread world code and interpolation helpers in unrelated worker dependency graphs.
- Never use barrel imports from the ECS/objects packages internally — import from the deep path
  (e.g. `.../utils/atomic-math`) for tree-shaking. See recent commit history.

## Dev workflow

```sh
npm run type-check   # tsc --noEmit — run after every edit
npm run lint         # oxlint (NODE_ENV=production)
npm test             # vitest run
npm run benchmark    # dynamics hot-path, command-transport and pathfinding microbenchmarks
npm run build        # dist/ (js + d.ts)
npm start            # examples playground on http://127.0.0.1:8080
```

- After editing the **ECS** copy in `node_modules`, rebuild + copy its dist (see memory:
  ECS local dev workflow). The **game** consumes a published physics copy the same way — use
  `npm run build:game` to build and copy dist into the game's `node_modules`.
- Constraints (from AGENTS.md): no `any`, no `@ts-nocheck`, comments concise and rare, do not run
  git commands, do not modify `NOTES.md`.
