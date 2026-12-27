import { Euler, Matrix4, PerspectiveCamera, PointLight, Scene, Timer, Vector3, WebGPURenderer } from 'three/webgpu'
import { bakeEnvironment, configureRenderer, createPostPipeline } from '../rendering/look'
import { createDesertWorld } from '../worlds/desert'
import type { CitadelAsset } from '../worlds/desert/citadel'
import type { DesertWorld } from '../worlds/desert/world'
import { AudioMix } from '../audio/mix'
import { loadRosterAsset, type RosterEntry } from '../content/roster'
import type { PlayableTransformerAsset } from '../content/transformer/asset/loader'
import type { Character } from '../content/transformer/character'
import { FollowCamera } from './follow-camera'
import { GameInput } from './input'
import { advanceTransformation, isTransforming, requestTransformation, resolveCircleCollisions, updateRobot } from './movement'
import { placeCar, updateCar } from './car-dynamics'
import { bodyAttitude, standOnGround } from './ground-follow'
import { createMotionState, type Form } from './types'
import { RobotJump } from './jump'
import { RobotCombat } from './combat/robot-combat'
import { flashClearance } from './combat/flash-travel'
import { CameraFx } from './combat/camera-fx'
import { Director, type DirectorSubject } from './combat/director'
import { Energy } from './combat/energy'
import { Lens } from '../rendering/lens'
import { disableCulling, revealHidden } from '../rendering/warm'
import { LightSlots } from '../rendering/light-slots'
import type { SoldierAsset } from '../content/soldier/asset'
import { Horde, type EnemyTarget } from './enemies/horde'
import { CarBarrier } from './enemies/barrier'
import type { FortHold } from '../ui/fort-hint'
import type { GamePostPipeline } from '../rendering/antialias'

/** What can hold the game still (`GameSession.hold`): the pause menu, or the vehicle menu while it is open and not switching. */
export type GameHold = 'pause' | 'menu'

/** How far from the camera the ground's shaking (the commander's slam) still shakes it (m). */
const QUAKE_REACH = 45
/** Frames rendered behind the switch cover before the new car is revealed (the first draws its every effect). */
const SWITCH_SETTLE_FRAMES = 3

export class GameSession {
  readonly scene = new Scene()
  readonly camera: PerspectiveCamera
  readonly environment: ReturnType<typeof createDesertWorld>
  readonly world: DesertWorld
  readonly state = createMotionState()
  readonly audio: AudioMix
  readonly cameraRig: FollowCamera
  readonly input: GameInput
  readonly pipeline: GamePostPipeline
  /** the car being played; swapped by `switchCharacter` */
  character: Character
  private readonly renderer: WebGPURenderer
  /** characters built so far (their GPU resources stay warm for switching back) */
  private readonly built = new Map<string, Character>()
  /** the scene's point lights, which the playing character's lights drive (a switch never changes the scene's lights) */
  private readonly lightSlots = new LightSlots()
  /** each built character's point lights, taken out of its effects */
  private readonly carLights = new Map<string, readonly PointLight[]>()
  /** a car first switched in: its frames under the switch cover draw every effect it can show */
  private warming: Character | null = null
  private switching: string | null = null
  /** a switch is waiting for a transformation, jump or special to end (the world runs on) */
  private waiting = false
  private standing = false
  /** the robot stands: it can walk, jump and fight */
  get standingRobot(): boolean {
    return this.standing
  }
  /** called when the robot comes to stand or leaves it (car form, transforming) */
  onStandingChange: ((standing: boolean) => void) | null = null
  /** the special's energy, charged by combo blows (it stays with the player across cars) */
  readonly energy = new Energy()
  /** called when a special's cutscene starts or ends (UI hides and shows the HUD) */
  onCinematicChange: ((on: boolean) => void) | null = null
  /** called when a blow of the robot's catches enemies (how many) */
  onHits: ((count: number) => void) | null = null
  /** called once per played frame, after the update (real seconds; not while paused) */
  onFrame: ((dt: number) => void) | null = null
  private readonly timer = new Timer()
  private readonly jump = new RobotJump()
  /** the lens reactions the post pipeline reads (blast waves, flashes, the drained zone) */
  private readonly lens = new Lens()
  /** camera reactions and the fight's clock rate (hit-stop) */
  private readonly cameraFx = new CameraFx(this.lens)
  /** films the special; the follow camera takes back over at its end */
  private readonly director = new Director()
  private readonly subjects = new Map<string, DirectorSubject>()
  private cinematic = false
  private handback = false
  /** each built character's fight (kept with the character) */
  private readonly fights = new Map<string, RobotCombat>()
  private fight: RobotCombat
  private readonly suspensionRotation = new Matrix4()
  private readonly suspensionInverse = new Matrix4()
  private readonly suspensionEuler = new Euler()
  private readonly onFrameError: (error: Error) => void
  /** the citadel's soldiers, and the ring that keeps the car out of it */
  readonly horde: Horde
  private readonly barrier = new CarBarrier()
  private readonly target: EnemyTarget = { x: 0, z: 0, radius: 1, vx: 0, vz: 0, height: 4, heading: 0, guard: 0, present: true }
  private holding: FortHold = null
  private readonly holds = new Set<GameHold>()
  private paused = false
  /** the drawing buffer the frozen frame was drawn at (a resize while paused redraws it) */
  private frozenWidth = 0
  private frozenHeight = 0
  private wallTime = 0
  /** how long the refusal of the car form inside the citadel stays up (s) */
  private lockedTime = 0
  /** called when the player is held at the citadel (the car at its ring, the robot against its walls, the car form refused inside), or no longer (UI hint) */
  onFortHold: ((hold: FortHold) => void) | null = null

  constructor(renderer: WebGPURenderer, camera: PerspectiveCamera, entry: RosterEntry, asset: PlayableTransformerAsset, soldiers: SoldierAsset, commander: SoldierAsset, citadel: CitadelAsset, onFrameError: (error: Error) => void, audio = new AudioMix()) {
    this.audio = audio
    this.environment = createDesertWorld(this.scene, citadel)
    this.world = this.environment.world
    this.renderer = renderer
    this.camera = camera
    this.onFrameError = onFrameError
    this.character = this.build(entry, asset)
    this.built.set(entry.id, this.character)
    this.lightSlots.use(this.lightsOf(this.character))
    placeCar(this.state, this.character.profile.drive, this.world.ground)
    configureRenderer(renderer)
    this.scene.add(this.lightSlots.object, this.character.model.root, this.character.effects.object)
    this.character.model.pose(0, null)
    this.horde = new Horde(soldiers, this.world.citadel, this.environment.contactEffects, this.audio, commander)
    this.horde.onStruck = (at, from, strength) => this.character.combat.effects.struck(at, from, strength, this.fight.guarded)
    // the commander's whirl knocks the robot back (the combat contract: not in a special, not through a raised guard)
    this.horde.onKnockback = (from) => this.fight.knockback(from)
    // the commander's lance driven into the ground shakes the camera near it
    this.horde.onQuake = (at, strength) => this.cameraFx.shake(strength * Math.max(0, 1 - at.distanceTo(this.camera.position) / QUAKE_REACH) * 0.6)
    this.scene.add(this.horde.object)

    bakeEnvironment(renderer, this.scene, this.environment.environmentScene())
    this.world.prepare(renderer)

    this.fight = this.fightFor(this.character)
    this.cameraRig = new FollowCamera(this.camera, renderer.domElement, this.state.yaw, this.character.robotOffset, this.character.profile.camera)
    this.cameraRig.ground = this.world.ground
    this.cameraRig.showSide(this.state.yaw)
    this.input = new GameInput(renderer.domElement, () => this.toggleForm(), () => this.audio.resume(),
      () => this.acceptAttack(), () => this.flashMove())
    this.pipeline = createPostPipeline(renderer, this.scene, this.camera, this.lens)
    this.cameraRig.update(1 / 60, this.state, this.character.model.root)
    this.world.update(this.camera, this.cameraRig.focusPoint(this.state, this.character.model.root))
    this.cameraRig.setObstacles(this.world.cameraObstacles)
  }

  selectForm(form: Form): void {
    if (this.jump.active || this.fight.active || this.switching) return
    // inside the citadel's ring the robot stays a robot: the car could never have driven in
    if (form === 'car' && this.state.mode === 'robot' && this.world.citadel.within(this.state.pos.x, this.state.pos.z)) {
      this.lockedTime = 2.4
      return
    }
    requestTransformation(this.state, form)
  }

  toggleForm(): void {
    this.selectForm(this.state.mode === 'car' ? 'robot' : 'car')
  }

  /** Event-time acceptance: an early click or E never waits in an input queue. */
  private get combatInputReady(): boolean {
    const state = this.state
    return !this.paused && !this.switching && !isTransforming(state) && state.mode === 'robot' && state.progress === 1 && !this.jump.active && !this.fight.cinematic
  }

  private acceptAttack(): boolean {
    if (!this.combatInputReady) return false
    this.fight.setGuard(this.input.guarding)
    return this.fight.press()
  }

  private flashMove(): void {
    if (!this.combatInputReady) return
    this.fight.setGuard(this.input.guarding)
    this.fight.setSteer(this.input.movementDirection(this.camera))
    this.fight.startFlash(this.state, this.camera)
  }

  /** A special's cutscene is playing: the game takes no input. */
  get inCutscene(): boolean {
    return this.cinematic
  }

  /** The special can be played now: the meter is full (the robot must also stand). */
  get specialReady(): boolean {
    return this.energy.full
  }

  /**
   * A car can be swapped in at once whenever no transformation, jump or
   * special is playing (either form, fighting or not, inside the citadel or
   * out): a combo or a raised guard is simply dropped by the swap.
   */
  get canSwitch(): boolean {
    return !isTransforming(this.state) && !this.jump.active && !this.fight.cinematic
  }

  /** The car being loaded by `switchCharacter`, if any. */
  get pending(): string | null {
    return this.switching
  }

  /** A cached car can replace the current one without a loading frame. */
  canSwitchInstantly(entry: RosterEntry): boolean {
    return this.switching === null && this.canSwitch && this.built.has(entry.id)
  }

  /**
   * Swap in another car where the current one stands, in the same form. Its
   * asset downloads once; its shaders compile against this scene's lighting.
   * A first-use load locks controls and holds audio silent behind the UI cover.
   * Its promise resolves once the GPU finishes the new car's first frames
   * (uploads and pipelines), so picture and sound return together. Cached
   * cars swap without that delay. Asked mid-transformation, mid-jump or mid-special it waits for
   * that to finish (the world runs on meanwhile) rather than refusing:
   * refusing made the menu look broken until the right moment was hit.
   */
  async switchCharacter(entry: RosterEntry): Promise<boolean> {
    if (entry.id === this.character.id) return true
    if (this.switching) return false
    const cached = this.built.get(entry.id)
    if (cached && this.canSwitch) {
      cached.effects.audio.prepare()
      cached.combat.effects.prepareAudio()
      this.swap(cached)
      return true
    }
    this.switching = entry.id
    // (the world is frozen while a switch loads, so what it waits for must end first)
    this.waiting = true
    try {
      while (!this.canSwitch) await nextFrame()
    } finally {
      this.waiting = false
    }
    try {
      if (cached) {
        cached.effects.audio.prepare()
        cached.combat.effects.prepareAudio()
        this.swap(cached)
        return true
      }
      this.audio.hold(true)
      try {
        const asset = await loadRosterAsset(entry)
        const next = this.build(entry, asset)
        this.stage(next)
        next.effects.audio.prepare()
        next.combat.effects.prepareAudio()
        next.combat.effects.warm(true)
        const restoreModelCulling = disableCulling(next.model.root)
        const restoreEffectsCulling = disableCulling(next.effects.object)
        try {
          this.built.set(entry.id, next)
          this.swap(next)
          // The frames under the cover draw every effect directly through the
          // real HDR+MRT post pipeline and shadow passes, compiling the exact
          // pipelines and uploading every geometry/buffer without wasting work
          // on compileAsync's single-target canvas pipelines.
          this.warming = next
          await this.settleFrames(SWITCH_SETTLE_FRAMES)
          return true
        } finally {
          this.warming = null
          restoreEffectsCulling()
          restoreModelCulling()
          next.combat.effects.warm(false)
          this.pipeline.resetHistory()
        }
      } finally {
        this.audio.hold(false)
      }
    } finally {
      this.switching = null
    }
  }

  /** Move first-use sound synthesis and voice setup under entry loading. */
  prepareAudio(): void {
    this.audio.prepare()
    this.character.effects.audio.prepare()
    this.character.combat.effects.prepareAudio()
    this.horde.prepareAudio()
  }

  /**
   * Draw every path the scene can use through the real HDR+MRT post pipeline
   * and shadow passes, including the hidden combat weapon and its shadow,
   * vehicle effects, the soldiers' every tier and the citadel wherever they
   * stand (culling is off for this draw, so every pipeline and geometry upload
   * finishes before the entry screen reports ready).
   */
  async compile(): Promise<void> {
    // Yield once so the 'Compiling shaders' boot stage paints before the synchronous warm-up draw.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const effects = this.character.combat.effects
    effects.warm(true)
    this.environment.contactEffects.warm(true)
    this.horde.warm(true)
    const restoreEffects = revealHidden(this.character.effects.object)
    const restoreWorld = this.world.reveal()
    const restoreCulling = disableCulling(this.scene)
    try {
      // Advance nodeFrame once before rendering through the real post pipeline
      // (setAnimationLoop has not started yet, and PassNode skips frameId 0).
      // Skipping renderer.compileAsync avoids compiling hundreds of throwaway
      // single-target canvas pipelines that the HDR+MRT pipeline never uses.
      this.lightSlots.update()
      this.advanceNodeFrame()
      this.pipeline.render()
      await this.waitForGpu()
    } finally {
      restoreCulling()
      restoreWorld()
      restoreEffects()
      effects.warm(false)
      this.environment.contactEffects.warm(false)
      this.horde.warm(false)
      // Discard the warm-up image from temporal history and advance frameId so
      // startGame's first real session.frame() renders a clean opening frame.
      this.pipeline.resetHistory()
      this.advanceNodeFrame()
    }
  }

  private advanceNodeFrame(): void {
    (this.renderer as unknown as { _nodes: { nodeFrame: { update(): void } } })._nodes.nodeFrame.update()
  }

  /** Let the render loop draw `frames` frames, then wait until the GPU has finished them. */
  private async settleFrames(frames: number): Promise<void> {
    for (let i = 0; i < frames; i++) await nextFrame()
    await this.waitForGpu()
  }

  private async waitForGpu(): Promise<void> {
    const device = (this.renderer.backend as { device?: GPUDevice }).device
    if (device) await device.queue.onSubmittedWorkDone()
  }

  /** Something holds the game still: nothing is simulated, drawn or heard. */
  get isPaused(): boolean { return this.paused }

  /** The player's speed over the ground (m/s): forward and, in car form, sideways. */
  get groundSpeed(): number {
    return Math.hypot(this.state.speed, this.state.lateral)
  }

  /**
   * Hold the whole game still for a reason (the pause menu, the open vehicle
   * menu), or let go of it; it runs again once no reason is left. While held
   * a frame does no work (the last picture stays on the canvas) unless the
   * drawing buffer was resized, which clears it: the same frozen scene is then
   * drawn once again. The clock restarts on release, so no time passes for the
   * world.
   */
  hold(reason: GameHold, held: boolean): void {
    if (held) this.holds.add(reason)
    else this.holds.delete(reason)
    const paused = this.holds.size > 0
    if (paused === this.paused) return
    this.paused = paused
    this.audio.pause(paused)
    if (paused) {
      const canvas = this.renderer.domElement
      this.frozenWidth = canvas.width
      this.frozenHeight = canvas.height
    } else {
      this.timer.reset()
    }
  }

  frame(): void {
    try {
      if (this.paused) this.redrawFrozen()
      else this.updateAndRender()
    } catch (error) {
      this.onFrameError(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private redrawFrozen(): void {
    const canvas = this.renderer.domElement
    if (canvas.width === this.frozenWidth && canvas.height === this.frozenHeight) return
    this.frozenWidth = canvas.width
    this.frozenHeight = canvas.height
    this.pipeline.render()
  }

  private fightFor(character: Character): RobotCombat {
    let fight = this.fights.get(character.id)
    if (!fight) {
      fight = new RobotCombat(character.combat, character.model, character.robotOffset, this.state, this.cameraFx)
      fight.flashSweep = (x, z, dx, dz, distance) => flashClearance(x, z, dx, dz, distance,
        character.profile.robotRadius, this.world.colliders, this.world.segments)
      fight.onStrike = (move) => this.energy.strike(move)
      // a blow that catches soldiers bites: a moment of hit-stop on a landed strike
      fight.aimAssist = (x, z, heading, range, cone) => this.horde.assist(x, z, heading, range, cone)
      fight.probe = (from, dir, range) => this.horde.ray(from, dir, range)
      fight.airborne = (at, range, out) => this.horde.airborne(at, range, out)
      fight.onHit = (hit) => {
        this.horde.targetAt(this.state.pos.x + Math.sin(this.state.yaw) * character.robotOffset, this.state.pos.z + Math.cos(this.state.yaw) * character.robotOffset)
        const caught = this.horde.hit(hit)
        if (caught > 0) this.onHits?.(caught)
        if (caught > 0 && hit.shape === 'sector' && hit.bite) this.cameraFx.hitStop(0.05, 0.18)
      }
      fight.onPull = (pull) => {
        this.horde.targetAt(this.state.pos.x + Math.sin(this.state.yaw) * character.robotOffset, this.state.pos.z + Math.cos(this.state.yaw) * character.robotOffset)
        this.horde.pull(pull)
      }
      this.fights.set(character.id, fight)
    }
    return fight
  }

  /** What the director frames of a character: its pelvis, its head and its weapon's head end. */
  private subjectFor(character: Character): DirectorSubject {
    let subject = this.subjects.get(character.id)
    if (!subject) {
      const weapon = character.combat.effects.weapon
      const tip = new Vector3(0, 0, weapon ? weapon.asset.manifest.extent[1] * 0.8 : 0)
      subject = {
        body: character.model.node('bone:pelvis'),
        head: character.model.node('bone:head'),
        weapon: (out) => {
          if (!weapon || weapon.presence < 0.5) return false
          out.copy(tip).applyMatrix4(weapon.object.matrixWorld)
          return true
        },
      }
      this.subjects.set(character.id, subject)
    }
    return subject
  }

  private setCinematic(on: boolean): void {
    if (on === this.cinematic) return
    this.pipeline.resetHistory()
    this.cinematic = on
    this.handback = false
    this.cameraRig.cinematic = on
    if (!on) {
      this.director.stop()
      // whatever the special emptied and its last blow missed breaks apart as it ends
      this.horde.settle()
    }
    this.onCinematicChange?.(on)
  }

  /** Build a car for this scene: its point lights drive the scene's light slots rather than join the scene. */
  private build(entry: RosterEntry, asset: PlayableTransformerAsset): Character {
    const character = entry.create(asset, this.environment.contactEffects, this.audio)
    this.carLights.set(character.id, LightSlots.adopt(character.model.root, character.effects.object))
    return character
  }

  private lightsOf(character: Character): readonly PointLight[] {
    const lights = this.carLights.get(character.id)
    if (!lights) throw new Error(`${character.id}: not built for this scene`)
    return lights
  }

  /** Place a character's model where the current one stands (at the current pose). */
  private stage(next: Character): void {
    const root = next.model.root
    root.position.copy(this.state.pos)
    bodyAttitude(this.state, root.quaternion)
    next.model.pose(this.state.progress, null)
  }

  private swap(next: Character): void {
    this.pipeline.resetHistory()
    const previous = this.character
    const state = this.state
    this.scene.remove(previous.model.root, previous.effects.object)
    previous.effects.audio.dispose()
    this.fight.cancel()
    this.setCinematic(false)
    previous.combat.effects.dispose()
    this.cameraFx.reset()
    // a standing robot stays where it stands: the car origin moves by the difference in stations
    if (state.progress >= 1) {
      const shift = previous.robotOffset - next.robotOffset
      state.pos.x += Math.sin(state.yaw) * shift
      state.pos.z += Math.cos(state.yaw) * shift
    }
    state.speed = Math.min(state.speed, next.profile.drive.maxSpeed)
    // a trailer is the new car's own: it starts in line
    state.articulation = 0
    this.character = next
    this.lightSlots.use(this.lightsOf(next))
    this.fight = this.fightFor(next)
    this.stage(next)
    this.scene.add(next.model.root, next.effects.object)
    this.cameraRig.setCharacter(next.robotOffset, next.profile.camera)
    // a frame without tyre contact ends the old car's ribbons: the new tyres start their own
    this.environment.contactEffects.update(0)
  }

  private updateAndRender(): void {
    this.timer.update()
    const frameDt = Math.max(1 / 240, Math.min(this.timer.getDelta(), 1 / 30))
    // while a car switch loads the world stands still (the fight, the soldiers, their debris): nothing
    // happens behind the cover that the player could not answer
    const frozen = this.switching !== null && !this.waiting
    // the fight's hit-stop slows the world's clock for a moment; the camera keeps real time
    this.cameraFx.update(frozen ? 0 : frameDt)
    const state = this.state
    const { model, gait, effects, profile } = this.character
    const fight = this.fight
    // hit-stop and the special's slow motion slow the world's clock; the camera keeps real time
    const dt = frozen ? 0 : frameDt * this.cameraFx.timeScale * fight.tempo
    this.cameraFx.updateWorld(dt)
    const previous = advanceTransformation(state, dt, this.character.transformationDuration)
    // a car switch in progress locks the controls, as a transformation does; so does a special's cutscene
    const busy = isTransforming(state) || this.switching !== null || fight.cinematic
    const stance = !busy && state.mode === 'robot' && state.progress >= 1
    const special = this.input.consumeSpecial() && stance && !this.jump.active && this.energy.spend()
    if (special) {
      fight.startSpecial(state, this.camera)
      this.director.start(this.character.combat.special, fight.groundOrigin, fight.groundHeading)
      this.setCinematic(true)
    }
    const attack = this.input.consumeAttack() && stance && !this.jump.active && !special
    fight.setGuard(this.input.guarding && stance && !this.jump.active && !special)
    // the movement keys aim each move of the fight, and take the robot back from it once the combo allows
    const steer = stance ? this.input.movementDirection(this.camera) : null
    fight.setSteer(steer)
    if (steer && !attack && fight.releasable) fight.release()
    if (this.input.consumeJump() && stance && !attack && !fight.active) {
      // a running leap springs off the stride's next toe-off
      const momentum = Math.abs(state.speed) / profile.robot.runSpeed
      this.jump.start(momentum, this.character.gait.leapTakeoff(momentum))
    }
    const jump = this.jump.update(dt)
    const contact = this.environment.contactEffects
    // the fight's dust is far lighter than a walk's (contact-effects.ts)
    contact.fight = fight.cinematic || special ? 'special' : fight.active || fight.poseWeight > 0 || attack ? 'combo' : 'none'
    fight.update(dt, state, this.camera)
    contact.fight = fight.cinematic ? 'special' : fight.active || fight.poseWeight > 0 ? 'combo' : 'none'
    if (this.cinematic && !fight.cinematic) this.setCinematic(false)
    const standing = state.mode === 'robot' && state.progress >= 1
    if (standing !== this.standing) {
      this.standing = standing
      this.onStandingChange?.(standing)
    }
    if (state.progress < 0.5) updateCar(state, this.input, dt, busy || state.mode === 'robot', profile.drive, this.world.ground)
    else if (!fight.active) updateRobot(state, this.input, this.camera, dt, busy || state.mode === 'car', this.character.robotOffset, profile.robot, jump.airborne)
    // the citadel's ring holds the car back; the robot walks through it
    this.barrier.apply(state, this.world.citadel, profile.drive.maxSpeed, state.progress < 1)
    // the commander's bulk pushed the robot last frame (the walls still have the last word)
    const shove = this.horde.shove
    if (!frozen) { state.pos.x += shove.x; state.pos.z += shove.z }
    shove.x = shove.z = 0
    const walled = resolveCircleCollisions(state, this.world.colliders, this.character.robotOffset, profile, this.world.segments)
    // a robot pushing against the citadel's walls for a moment is told where the way in is
    this.wallTime = walled && state.mode === 'robot' && !fight.active ? this.wallTime + frameDt : 0
    this.lockedTime = Math.max(0, this.lockedTime - frameDt)
    const hold: FortHold = this.barrier.holding ? 'car'
      : this.lockedTime > 0 ? 'locked'
        : this.wallTime > 0.6 && this.outsideWalls(state.pos.x, state.pos.z) ? 'wall' : null
    if (hold !== this.holding) {
      this.holding = hold
      this.onFortHold?.(hold)
    }
    fight.afterCollisions(state)
    standOnGround(state, this.world.ground, profile.drive, this.character.robotOffset, dt)

    const pose = gait.update(dt, state.speed, state.yawRate, this.input.running, state.progress >= 1, jump)
    if (jump.tookOff) effects.takeoff()
    if (jump.landed) effects.land(gait.jumpLead)
    // the fight places its own feet: the stride's footfalls fall silent under it
    if (fight.poseWeight > 0.5) gait.events.length = 0
    while (gait.events.length) effects.addFootstep(gait.events.pop() as 'R' | 'L', gait.run)
    if (fight.poseWeight > 0) pose.air = (pose.air ?? 0) + (fight.air - (pose.air ?? 0)) * fight.poseWeight

    model.steer = state.steer
    model.spin = state.spin
    model.articulation = state.articulation
    const pivot = profile.drive.pivotHeight
    const vibration = Math.sin(performance.now() * 0.013) * 0.004 * Math.min(Math.abs(state.speed) / 20, 1)
    this.suspensionEuler.set(state.pitch, 0, state.roll)
    this.suspensionRotation.makeRotationFromEuler(this.suspensionEuler)
    model.suspension.makeTranslation(0, pivot + vibration + state.lift * (1 - Math.min(1, state.progress * 2)), 0)
      .multiply(this.suspensionRotation)
      .multiply(this.suspensionInverse.makeTranslation(0, -pivot, 0))
    model.root.position.copy(state.pos)
    bodyAttitude(state, model.root.quaternion)
    model.pose(state.progress, pose)
    this.character.combat.effects.afterPose()
    // the full meter's aura: while the robot stands to fight, never in the special's cutscene (it spent the meter)
    this.character.combat.effects.aura(this.energy.full && standing && !fight.cinematic, dt, special)
    effects.timeline(previous, state.progress)
    effects.update(dt, state)

    this.cameraRig.update(frameDt, state, model.root, this.input.driving && !busy && state.mode === 'car', this.character.altitude?.() ?? 0)
    if (this.cinematic) {
      const t = fight.specialTime
      // the follow camera swings in behind the robot underneath the last shot, which eases into it
      if (!this.handback && this.director.handingBack(t)) {
        this.handback = true
        const view = this.character.combat.special.handbackView
        this.cameraRig.orbitTo(state.yaw + view.yaw, view.pitch)
      }
      this.director.apply(this.camera, t, frameDt, this.subjectFor(this.character))
    }
    this.cameraFx.apply(this.camera)
    effects.shakeCamera(this.camera, dt)
    this.cameraRig.clearObstruction()
    this.cameraRig.keepAboveGround()
    this.updateTarget(dt)
    this.horde.special = fight.cinematic
    if (frozen) this.horde.drawFor(this.camera)
    else this.horde.update(dt, this.target, this.camera)
    this.world.update(this.camera, this.cameraRig.focusPoint(state, model.root), dt)
    this.lightSlots.update()
    const warming = this.warming
    if (warming) {
      warming.combat.effects.warm(true)
      const restore = revealHidden(warming.effects.object)
      this.pipeline.render()
      restore()
    } else this.pipeline.render()
    this.onFrame?.(frameDt)
  }

  /** Near the citadel but outside its walls (the walls' hint is about the way in, not the buildings inside). */
  private outsideWalls(x: number, z: number): boolean {
    const citadel = this.world.citadel
    return citadel.near(x, z) && !citadel.inside(x, z)
  }

  /** Where the player's body stands for the soldiers: the robot's standing point, or the car. */
  private updateTarget(dt: number): void {
    const state = this.state
    const robot = state.progress >= 1
    const offset = robot ? this.character.robotOffset : 0
    const x = state.pos.x + Math.sin(state.yaw) * offset
    const z = state.pos.z + Math.cos(state.yaw) * offset
    const t = this.target
    if (dt > 0) {
      t.vx = (x - t.x) / dt
      t.vz = (z - t.z) / dt
      // a teleport (a car switch) is not a shove
      if (Math.hypot(t.vx, t.vz) > 60) t.vx = t.vz = 0
    }
    t.x = x
    t.z = z
    t.radius = robot ? this.character.profile.robotRadius : this.character.profile.carRadius
    t.height = robot ? this.character.model.dims.hipZ * 1.8 : 1.6
    t.heading = state.yaw
    t.guard = this.fight.guarded ? this.character.combat.effects.guardReach() : 0
    t.flash = this.fight.flashContact
    // out of reach while the special carries it off or it is in the air (a jump, a flying transformation)
    t.present = !this.fight.cinematic && this.fight.air < 1 && !this.jump.active && (this.character.altitude?.() ?? 0) < 1
  }

  dispose(): void {
    this.input.dispose()
    this.cameraRig.dispose()
  }
}

function nextFrame(): Promise<void> {
  return new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()) })
}
