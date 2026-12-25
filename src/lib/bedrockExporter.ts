import JSZip from 'jszip';
import { ABILITIES } from '../data/abilities';
import type {
  AbilityDefinition,
  AbilityParamsMap,
  BedrockBone,
  BonePose,
  ElementId,
  WeaponExportMode,
} from '../types/addon';
import {
  canvasToPngBytes,
  createEntityTextureCanvas,
  createItemIconCanvas,
  createPackIconCanvas,
  createWeaponIconCanvas,
  getRegionUvBounds,
} from './textureGenerator';

/** Generates deterministic RFC-4122 style UUIDs so BP & RP stay linked safely */
function makeUuid(seed: string): string {
  let h1 = 0xdeadbeef ^ seed.length;
  let h2 = 0x41c6ce57 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const hex = (n: number, len = 8) => (n >>> 0).toString(16).padStart(len, '0');
  const p1 = hex(h1, 8);
  const p2 = hex(h2, 8).slice(0, 4);
  const p3 = '4' + hex(h1 ^ h2, 8).slice(0, 3);
  const p4 = 'a' + hex(h2 + 12345, 8).slice(0, 3);
  const p5 = hex(Math.imul(h1, 31), 8) + hex(Math.imul(h2, 17), 4).slice(0, 4);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

const UUIDS = {
  bpHeader: makeUuid('elemental-pvp-bp-header-v1'),
  bpDataModule: makeUuid('elemental-pvp-bp-data-v1'),
  bpScriptModule: makeUuid('elemental-pvp-bp-script-v1'),
  rpHeader: makeUuid('elemental-pvp-rp-header-v1'),
  rpModule: makeUuid('elemental-pvp-rp-module-v1'),
};

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Converts studio preview coords (+Z = forward) into Minecraft Bedrock entity model space (-Z = forward).
 * Without this flip, Bedrock entities fire every attack backward behind the player's head!
 */
const toBedrockOrigin = (
  origin: [number, number, number],
  size: [number, number, number]
): [number, number, number] => [
  round2(origin[0]),
  round2(origin[1]),
  round2(-(origin[2] + size[2])),
];

const toBedrockVec3 = (v: [number, number, number]): [number, number, number] => [
  round2(v[0]),
  round2(v[1]),
  round2(-v[2]),
];

/**
 * Converts studio preview Euler rotation (+Z forward) to Bedrock animation Euler rotation (-Z forward).
 * Mojang's vanilla animations prove X-pitch keeps the SAME sign (e.g. rightArm -90° = forward -Z,
 * upright sword +90° = forward -Z), while Y-yaw flips under Z-reflection.
 */
const toBedrockRot = (r: [number, number, number]): [number, number, number] => [
  round2(r[0]),
  round2(-r[1]),
  round2(r[2]),
];

/**
 * Converts our shared BedrockBone array into valid Minecraft Bedrock 1.12.0 .geo.json
 * Front / Forward is strictly -Z (North in Blockbench) so spawned entities fire straight ahead.
 */
export function buildGeometryJson(
  geometryId: string,
  bones: BedrockBone[]
): string {
  const geoBones = bones.map((bone) => ({
    name: bone.name,
    ...(bone.parent ? { parent: bone.parent } : {}),
    pivot: toBedrockVec3(bone.pivot),
    cubes: bone.cubes.map((cube) => {
      const [u0, v0, u1, v1] = getRegionUvBounds(cube.region);
      const faceUv = { uv: [u0, v0], uv_size: [u1 - u0, v1 - v0] };
      return {
        origin: toBedrockOrigin(cube.origin, cube.size),
        size: cube.size.map(round2),
        ...(cube.pivot ? { pivot: toBedrockVec3(cube.pivot) } : {}),
        ...(cube.rotation ? { rotation: toBedrockRot(cube.rotation) } : {}),
        uv: {
          north: faceUv,
          east: faceUv,
          south: faceUv,
          west: faceUv,
          up: faceUv,
          down: faceUv,
        },
      };
    }),
  }));

  const geo = {
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: {
          identifier: geometryId,
          texture_width: 64,
          texture_height: 64,
          visible_bounds_width: 12,
          visible_bounds_height: 8,
          visible_bounds_offset: [0, 2, 0],
        },
        bones: geoBones,
      },
    ],
  };

  return JSON.stringify(geo, null, 2);
}

/**
 * Samples our exact TypeScript animation evaluator into smooth Bedrock 1.8.0 keyframe JSON
 * using catmullrom interpolation (NO particle spam — pure smooth 3D bone motion!).
 * When hideAtEnd is true, the final keyframes clamp scale strictly to [0, 0, 0] with linear
 * interpolation so the model never flashes back to frame 0 before entity removal.
 */
function samplePoseMap(
  bones: BedrockBone[],
  durationSec: number,
  sampleCount: number,
  evaluator: (boneName: string, t: number) => BonePose,
  hideAtEnd = false
) {
  const boneTracks: Record<
    string,
    {
      position: Record<string, { post: number[]; lerp_mode: string }>;
      rotation: Record<string, { post: number[]; lerp_mode: string }>;
      scale: Record<string, { post: number[]; lerp_mode: string }>;
    }
  > = {};

  for (const b of bones) {
    boneTracks[b.name] = { position: {}, rotation: {}, scale: {} };
  }

  for (let i = 0; i <= sampleCount; i++) {
    const t = i / sampleCount;
    const isFinal = hideAtEnd && i === sampleCount;
    const secKey = (t * durationSec).toFixed(3);
    for (const b of bones) {
      const pose = evaluator(b.name, t);
      const pos = pose.position ?? [0, 0, 0];
      const rot = pose.rotation ?? [0, 0, 0];
      const scl = isFinal ? [0, 0, 0] : pose.scale ?? [1, 1, 1];
      const lerpMode = isFinal ? 'linear' : 'catmullrom';
      boneTracks[b.name].position[secKey] = {
        post: toBedrockVec3(pos),
        lerp_mode: lerpMode,
      };
      boneTracks[b.name].rotation[secKey] = {
        post: toBedrockRot(rot),
        lerp_mode: lerpMode,
      };
      boneTracks[b.name].scale[secKey] = {
        post: scl.map(round2),
        lerp_mode: lerpMode,
      };
    }
  }

  // Extra zero-scale hold frame slightly past end to prevent any client extrapolation pop
  if (hideAtEnd) {
    const tailKey = (durationSec + 0.08).toFixed(3);
    for (const b of bones) {
      boneTracks[b.name].scale[tailKey] = {
        post: [0, 0, 0],
        lerp_mode: 'linear',
      };
    }
  }

  return boneTracks;
}

export function buildAnimationJson(
  ability: AbilityDefinition,
  params: AbilityParamsMap[ElementId]
): string {
  const skillDur = Math.max(0.4, params.skill.activeDurationSec);
  const chargeDur = Math.max(0.6, params.ult.castTimeSec);
  const releaseDur = Math.max(0.5, params.ult.activeDurationSec);

  const anim = {
    format_version: '1.8.0',
    animations: {
      [`animation.${ability.id}.skill_active`]: {
        // hold_on_last_frame + final [0,0,0] scale prevents flashing back to t=0 bind pose!
        loop: 'hold_on_last_frame',
        animation_length: round2(skillDur + 0.08),
        bones: samplePoseMap(
          ability.skillBones,
          skillDur,
          10,
          (name, t) => ability.evaluateSkillPose(name, t, 'skill'),
          true
        ),
      },
      [`animation.${ability.id}.ult_charge`]: {
        loop: 'hold_on_last_frame',
        animation_length: round2(chargeDur),
        bones: samplePoseMap(ability.ultBones, chargeDur, 12, (name, t) =>
          ability.evaluateUltPose(name, t, 'ult_charge')
        ),
      },
      [`animation.${ability.id}.ult_release`]: {
        // hold_on_last_frame + final [0,0,0] scale prevents ghost model after cast ends!
        loop: 'hold_on_last_frame',
        animation_length: round2(releaseDur + 0.08),
        bones: samplePoseMap(
          ability.ultBones,
          releaseDur,
          12,
          (name, t) => ability.evaluateUltPose(name, t, 'ult_release'),
          true
        ),
      },
    },
  };

  return JSON.stringify(anim, null, 2);
}

export function buildBehaviorEntityJson(
  entityId: string,
  width: number,
  height: number,
  isUlt: boolean
): string {
  // Note: collision_box matches the preview hitbox width/height cleanly!
  const entity = {
    format_version: '1.20.80',
    'minecraft:entity': {
      description: {
        identifier: entityId,
        is_spawnable: false,
        is_summonable: true,
        is_experimental: false,
        properties: {
          'elemental:phase': {
            type: 'int',
            range: [0, 2],
            default: isUlt ? 1 : 2,
            client_sync: true,
          },
        },
      },
      components: {
        'minecraft:collision_box': {
          width: round2(width),
          height: round2(height),
        },
        'minecraft:physics': {
          has_collision: false,
          has_gravity: false,
        },
        'minecraft:pushable': {
          is_pushable: false,
          is_pushable_by_piston: false,
        },
        'minecraft:damage_sensor': {
          triggers: {
            cause: 'all',
            deals_damage: false,
          },
        },
        'minecraft:type_family': {
          family: ['elemental_vfx', 'inanimate'],
        },
      },
      component_groups: {
        'elemental:despawning': {
          'minecraft:instant_despawn': {},
        },
      },
      events: {
        'elemental:start_charge': {
          set_property: { 'elemental:phase': 1 },
        },
        'elemental:start_release': {
          set_property: { 'elemental:phase': 2 },
        },
        // Instant clean despawn so the VFX entity disappears without flashing its initial pose
        'elemental:despawn': {
          add: {
            component_groups: ['elemental:despawning'],
          },
        },
      },
    },
  };
  return JSON.stringify(entity, null, 2);
}

export function buildClientEntityJson(
  ability: AbilityDefinition,
  isUlt: boolean
): string {
  const id = isUlt ? ability.entityUltId : ability.entitySkillId;
  const geoName = `geometry.elemental_${ability.id}_${isUlt ? 'ult' : 'skill'}`;
  const animShort = isUlt ? 'ult' : 'skill';

  const entity = {
    format_version: '1.10.0',
    'minecraft:client_entity': {
      description: {
        identifier: id,
        materials: {
          default: 'entity_emissive_alpha',
        },
        textures: {
          default: `textures/entity/elemental_${ability.id}`,
        },
        geometry: {
          default: geoName,
        },
        animations: isUlt
          ? {
              charge: `animation.${ability.id}.ult_charge`,
              release: `animation.${ability.id}.ult_release`,
              ctrl: `controller.animation.elemental_${ability.id}_ult`,
            }
          : {
              active: `animation.${ability.id}.skill_active`,
              ctrl: `controller.animation.elemental_${ability.id}_skill`,
            },
        scripts: {
          animate: ['ctrl'],
        },
        render_controllers: [`controller.render.elemental_${ability.id}_${animShort}`],
      },
    },
  };
  return JSON.stringify(entity, null, 2);
}

export function buildAnimationControllerJson(
  ability: AbilityDefinition,
  isUlt: boolean
): string {
  if (isUlt) {
    return JSON.stringify(
      {
        format_version: '1.10.0',
        animation_controllers: {
          [`controller.animation.elemental_${ability.id}_ult`]: {
            initial_state: 'charge',
            states: {
              charge: {
                animations: ['charge'],
                transitions: [
                  { release: "q.property('elemental:phase') == 2" },
                ],
              },
              release: {
                animations: ['release'],
              },
            },
          },
        },
      },
      null,
      2
    );
  }

  return JSON.stringify(
    {
      format_version: '1.10.0',
      animation_controllers: {
        [`controller.animation.elemental_${ability.id}_skill`]: {
          initial_state: 'active',
          states: {
            active: {
              animations: ['active'],
            },
          },
        },
      },
    },
    null,
    2
  );
}

export function buildRenderControllerJson(
  ability: AbilityDefinition,
  isUlt: boolean
): string {
  const short = isUlt ? 'ult' : 'skill';
  return JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        [`controller.render.elemental_${ability.id}_${short}`]: {
          geometry: 'Geometry.default',
          materials: [{ '*': 'Material.default' }],
          textures: ['Texture.default'],
        },
      },
    },
    null,
    2
  );
}

export function buildBehaviorItemJson(
  itemId: string,
  iconName: string,
  displayName: string
): string {
  return JSON.stringify(
    {
      format_version: '1.20.80',
      'minecraft:item': {
        description: {
          identifier: itemId,
          menu_category: {
            category: 'equipment',
          },
        },
        components: {
          'minecraft:max_stack_size': 1,
          'minecraft:icon': iconName,
          'minecraft:display_name': {
            value: displayName,
          },
          'minecraft:hand_equipped': false,
          'minecraft:cooldown': {
            category: iconName,
            duration: 0.5,
          },
        },
      },
    },
    null,
    2
  );
}

/** Generates a Bedrock custom melee sword JSON (signature Avatar 3D role weapon) */
export function buildWeaponItemJson(
  itemId: string,
  iconName: string,
  displayName: string,
  damage: number,
  _swingCooldownSec: number
): string {
  return JSON.stringify(
    {
      format_version: '1.20.80',
      'minecraft:item': {
        description: {
          identifier: itemId,
          menu_category: {
            category: 'equipment',
            group: 'itemGroup.name.sword',
          },
        },
        components: {
          'minecraft:max_stack_size': 1,
          'minecraft:icon': iconName,
          'minecraft:display_name': {
            value: displayName,
          },
          'minecraft:hand_equipped': true,
          'minecraft:damage': Math.max(1, Math.round(damage)),
          'minecraft:enchantable': {
            value: 14,
            slot: 'sword',
          },
          'minecraft:tags': {
            tags: ['minecraft:is_sword'],
          },
          // Same as vanilla swords: attack cleanly in creative without smashing blocks behind targets
          'minecraft:can_destroy_in_creative': false,
        },
      },
    },
    null,
    2
  );
}

/**
 * Generates a Bedrock 1.16.0 attachable 3D weapon geometry (.geo.json) bound to the player's
 * right hand bone (`q.item_slot_to_bone_name(c.item_slot)`). Forward is strictly -Z.
 */
export function buildWeaponGeometryJson(ability: AbilityDefinition): string {
  // Minecraft Bedrock applies an internal -24 Y-position offset to bones bound via
  // `q.item_slot_to_bone_name(c.item_slot)`. Shift every weapon's grip pivot (studio Y=14)
  // UP to Y=24 so the handle cancels the -24 offset (24 - 24 = 0) and sits squarely in the fist!
  const rootBone = ability.weaponBones.find((b) => b.name === 'weapon_root');
  const rootPivotY = rootBone ? rootBone.pivot[1] : 14;
  const boundOffsetY = 24 - rootPivotY;
  const shiftY = (v: [number, number, number]): [number, number, number] => [
    v[0],
    v[1] + boundOffsetY,
    v[2],
  ];

  const geoBones = [
    {
      name: 'rightItem',
      binding: 'q.item_slot_to_bone_name(c.item_slot)',
      pivot: [0, 0, 0],
    },
    ...ability.weaponBones.map((bone) => ({
      name: bone.name,
      parent: bone.parent ?? 'rightItem',
      pivot: toBedrockVec3(shiftY(bone.pivot)),
      cubes: bone.cubes.map((cube) => {
        const [u0, v0, u1, v1] = getRegionUvBounds(cube.region);
        const faceUv = { uv: [u0, v0], uv_size: [u1 - u0, v1 - v0] };
        return {
          origin: toBedrockOrigin(shiftY(cube.origin), cube.size),
          size: cube.size.map(round2),
          ...(cube.pivot ? { pivot: toBedrockVec3(shiftY(cube.pivot)) } : {}),
          ...(cube.rotation ? { rotation: toBedrockRot(cube.rotation) } : {}),
          uv: {
            north: faceUv,
            east: faceUv,
            south: faceUv,
            west: faceUv,
            up: faceUv,
            down: faceUv,
          },
        };
      }),
    })),
  ];

  return JSON.stringify(
    {
      format_version: '1.16.0',
      'minecraft:geometry': [
        {
          description: {
            identifier: `geometry.elemental_${ability.id}_weapon`,
            texture_width: 64,
            texture_height: 64,
            visible_bounds_width: 4,
            visible_bounds_height: 4,
            visible_bounds_offset: [0, 1.5, 0],
          },
          bones: geoBones,
        },
      ],
    },
    null,
    2
  );
}

/**
 * Generates smooth 3D weapon grip + swing animation (.animation.json) matching the preview
 * wind-up delay (`swingDelaySec`) and unique strike motion for each of the 5 role weapons.
 */
export function buildWeaponAnimationJson(
  ability: AbilityDefinition,
  params: AbilityParamsMap[ElementId]
): string {
  const swingDur = round2(Math.max(0.45, params.weaponSwingDelaySec + 0.45));

  // Sample this character's UNIQUE first-person weapon swing (whip / crescent / slam / spin / thrust!)
  const fpPos: Record<string, { post: number[]; lerp_mode: string }> = {};
  const fpRot: Record<string, { post: number[]; lerp_mode: string }> = {};
  const sampleCount = 12;
  for (let i = 0; i <= sampleCount; i++) {
    const t = i / sampleCount;
    const key = (t * swingDur).toFixed(3);
    const pose = ability.evaluateWeaponFirstPersonPose(t);
    fpPos[key] = { post: toBedrockVec3(pose.position), lerp_mode: 'catmullrom' };
    fpRot[key] = { post: toBedrockRot(pose.rotation), lerp_mode: 'catmullrom' };
  }

  return JSON.stringify(
    {
      format_version: '1.8.0',
      animations: {
        // Third-person grip (opponents & F5 view):
        // `weapon_root` pivot is placed at Y=24 to cancel Bedrock's -24 bound-bone Y offset,
        // so position [0, 0, 0] anchors the handle directly at the player's palm socket.
        [`animation.${ability.id}_weapon.third_person`]: {
          loop: true,
          bones: {
            weapon_root: {
              position: [0, 0, 0],
              rotation: [72, 0, 0],
              scale: [0.62, 0.62, 0.62],
            },
          },
        },
        // First-person grip (your own screen!):
        // Anchored directly at the bound hand pivot with no extra translation pushing it away.
        [`animation.${ability.id}_weapon.first_person`]: {
          loop: true,
          bones: {
            weapon_root: {
              position: [0, 0, 0],
              rotation: [52, -16, -10],
              scale: [0.48, 0.48, 0.48],
            },
          },
        },
        // Third-person articulated swing (unique per element, handle stays locked to palm!)
        [`animation.${ability.id}_weapon.swing_tp`]: {
          loop: false,
          animation_length: swingDur,
          bones: samplePoseMap(
            ability.weaponBones,
            swingDur,
            12,
            (name, t) => {
              const pose = ability.evaluateWeaponPose(name, t);
              if (name === 'weapon_root') {
                return { ...pose, position: [0, 0, 0] };
              }
              return pose;
            }
          ),
        },
        // First-person unique slash choreography across your own camera view!
        [`animation.${ability.id}_weapon.swing_fp`]: {
          loop: false,
          animation_length: swingDur,
          bones: {
            weapon_root: {
              position: fpPos,
              rotation: fpRot,
            },
          },
        },
      },
    },
    null,
    2
  );
}

export function buildWeaponAnimationControllerJson(ability: AbilityDefinition): string {
  return JSON.stringify(
    {
      format_version: '1.10.0',
      animation_controllers: {
        [`controller.animation.elemental_${ability.id}_weapon`]: {
          initial_state: 'default',
          states: {
            default: {
              // Keep grip transforms active while vanilla Bedrock handles 1P/3P left-click sword swings cleanly
              animations: [
                { third_person: '!c.is_first_person' },
                { first_person: 'c.is_first_person' },
              ],
            },
          },
        },
      },
    },
    null,
    2
  );
}

/**
 * Generates vanilla-compatible player body animations (`animations/elemental_player.animation.json`)
 * played via `player.playAnimation(...)` on every weapon swing, skill, ult charge, and ult release!
 */
export function buildPlayerAnimationsJson(paramsMap: AbilityParamsMap): string {
  const animations: Record<string, unknown> = {};

  const sampleCasterTrack = (
    ability: AbilityDefinition,
    phase: 'skill' | 'ult_charge' | 'ult_release',
    durationSec: number,
    sampleCount = 8
  ) => {
    const bodyRot: Record<string, { post: number[]; lerp_mode: string }> = {};
    const leftArmRot: Record<string, { post: number[]; lerp_mode: string }> = {};
    const rightArmRot: Record<string, { post: number[]; lerp_mode: string }> = {};

    for (let i = 0; i <= sampleCount; i++) {
      const t = i / sampleCount;
      const key = (t * durationSec).toFixed(3);
      const pose = ability.evaluateCasterPose(phase, t);
      bodyRot[key] = {
        post: toBedrockRot([pose.torsoLean, 0, 0]),
        lerp_mode: 'catmullrom',
      };
      leftArmRot[key] = {
        post: toBedrockRot(pose.leftArm),
        lerp_mode: 'catmullrom',
      };
      rightArmRot[key] = {
        post: toBedrockRot(pose.rightArm),
        lerp_mode: 'catmullrom',
      };
    }

    return {
      loop: false,
      animation_length: round2(durationSec),
      bones: {
        body: { rotation: bodyRot },
        leftArm: { rotation: leftArmRot },
        rightArm: { rotation: rightArmRot },
      },
    };
  };

  for (const ab of ABILITIES) {
    const p = paramsMap[ab.id];
    const skillDur = Math.max(0.45, p.skill.activeDurationSec);
    const chargeDur = Math.max(0.6, p.ult.castTimeSec);
    const releaseDur = Math.max(0.55, p.ult.activeDurationSec);
    const swingDur = Math.max(0.45, p.weaponSwingDelaySec + 0.45);

    animations[`animation.elemental_player.${ab.id}_skill`] = sampleCasterTrack(
      ab,
      'skill',
      skillDur
    );
    animations[`animation.elemental_player.${ab.id}_ult_charge`] = sampleCasterTrack(
      ab,
      'ult_charge',
      chargeDur
    );
    animations[`animation.elemental_player.${ab.id}_ult_release`] = sampleCasterTrack(
      ab,
      'ult_release',
      releaseDur
    );

    // Unique player body & arm choreography matching this element's martial weapon style!
    const bodySwing: Record<string, { post: number[]; lerp_mode: string }> = {};
    const rightArmSwing: Record<string, { post: number[]; lerp_mode: string }> = {};
    const leftArmSwing: Record<string, { post: number[]; lerp_mode: string }> = {};

    const swingSamples = 12;
    for (let i = 0; i <= swingSamples; i++) {
      const t = i / swingSamples;
      const key = (t * swingDur).toFixed(3);
      const pose = ab.evaluateWeaponCasterPose(t);
      bodySwing[key] = { post: toBedrockRot(pose.body), lerp_mode: 'catmullrom' };
      rightArmSwing[key] = { post: toBedrockRot(pose.rightArm), lerp_mode: 'catmullrom' };
      leftArmSwing[key] = { post: toBedrockRot(pose.leftArm), lerp_mode: 'catmullrom' };
    }

    animations[`animation.elemental_player.${ab.id}_weapon_swing`] = {
      loop: false,
      animation_length: round2(swingDur),
      bones: {
        body: { rotation: bodySwing },
        leftArm: { rotation: leftArmSwing },
        rightArm: { rotation: rightArmSwing },
      },
    };
  }

  return JSON.stringify(
    {
      format_version: '1.8.0',
      animations,
    },
    null,
    2
  );
}

export function buildWeaponRenderControllerJson(ability: AbilityDefinition): string {
  return JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        [`controller.render.elemental_${ability.id}_weapon`]: {
          geometry: 'Geometry.default',
          materials: [{ '*': 'Material.default' }],
          textures: ['Texture.default'],
        },
      },
    },
    null,
    2
  );
}

/** Links the custom Bedrock weapon item to its 3D attachable model & vanilla-compatible grip pose */
export function buildWeaponAttachableJson(ability: AbilityDefinition): string {
  return JSON.stringify(
    {
      format_version: '1.10.0',
      'minecraft:attachable': {
        description: {
          identifier: ability.weapon.itemId,
          materials: {
            default: 'entity_emissive_alpha',
          },
          textures: {
            default: `textures/entity/elemental_${ability.id}`,
          },
          geometry: {
            default: `geometry.elemental_${ability.id}_weapon`,
          },
          animations: {
            third_person: `animation.${ability.id}_weapon.third_person`,
            first_person: `animation.${ability.id}_weapon.first_person`,
          },
          scripts: {
            // Directly apply grip pose without blocking or overriding Bedrock's native left-click swing
            animate: [
              { third_person: '!c.is_first_person' },
              { first_person: 'c.is_first_person' },
            ],
          },
          render_controllers: [`controller.render.elemental_${ability.id}_weapon`],
        },
      },
    },
    null,
    2
  );
}

/**
 * Generates the heavily Japanese-commented Script API file (`scripts/main.js`)
 * where EVERY hitbox, cooldown, cast time, damage, and knockback directly reflects
 * the user's live configuration AND matches the 3D models 1-to-1!
 */
const EFFECT_LABEL_JA: Record<string, string> = {
  speed: '移動速度上昇',
  slowness: '鈍化',
  resistance: '耐性',
  jump_boost: '跳躍力上昇',
  weakness: '弱体化',
  poison: '毒',
  wither: '衰弱',
  blindness: '盲目',
  nausea: '吐き気',
  regeneration: '再生',
  mining_fatigue: '採掘速度低下',
  levitation: '浮遊',
  absorption: '衝撃吸収',
  fire_resistance: '火炎耐性',
};

function wrapLoreJa(text: string, maxChars = 22): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const lines: string[] = [];
  let remaining = clean;
  while (remaining.length > maxChars) {
    // Prefer breaking on Japanese punctuation when available
    let cut = maxChars;
    for (let i = maxChars; i >= Math.floor(maxChars * 0.6); i--) {
      const ch = remaining[i];
      if (ch === '、' || ch === '。' || ch === '！' || ch === '・' || ch === ' ') {
        cut = i + 1;
        break;
      }
    }
    lines.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) lines.push(remaining);
  return lines;
}

function buildItemLoreMap(paramsMap: AbilityParamsMap): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const ab of ABILITIES) {
    const p = paramsMap[ab.id];
    const effectName = ab.weapon.onHitEffectId
      ? EFFECT_LABEL_JA[ab.weapon.onHitEffectId] ?? ab.weapon.onHitEffectId
      : '';
    const effectTargetNote =
      ab.weapon.onHitEffectId === 'speed' ||
      ab.weapon.onHitEffectId === 'resistance' ||
      ab.weapon.onHitEffectId === 'jump_boost'
        ? '自分に'
        : '相手に';
    const effectLine =
      effectName && (ab.weapon.onHitDurationSec ?? 0) > 0
        ? `§e追加効果: §f${effectTargetNote}${effectName} (${ab.weapon.onHitDurationSec}秒)`
        : '';

    const weaponLines = [
      `§6【${ab.styleJa}・専用武器】 §f${ab.weapon.nameJa}`,
      `§f左クリック: §7通常攻撃 ＋ 追加効果`,
      `§f右クリック: §7固有モーションの振り攻撃`,
      `§c攻撃力: §f${p.weaponDamage}  §7|  §a間隔: §f${p.weaponSwingCooldownSec}秒`,
      ...(effectLine ? [effectLine] : []),
      ...wrapLoreJa(ab.weapon.summaryJa).map((l) => `§7${l}`),
      '§8※ドロップ不可（インベントリ固定）',
    ];
    map[ab.weapon.itemId] = weaponLines.slice(0, 18);

    const skillLines = [
      `§b【${ab.styleJa}・スキル】 §f${ab.skill.nameJa}`,
      `§e効果: §f${ab.skill.mechanicLabelJa}`,
      `§c威力: §f${p.skill.damage}  §7|  §aCT: §f${p.skill.cooldownSec}秒`,
      ...wrapLoreJa(ab.skill.mechanicDetailJa).map((l) => `§7${l}`),
      '§8※右クリックで発動 / ドロップ不可',
    ];
    map[ab.itemSkillId] = skillLines.slice(0, 18);

    const effectiveUltCastSec = (
      Math.max(12, Math.min(Math.round(p.ult.castTimeSec * 20 * 0.72), 26)) / 20
    )
      .toFixed(1)
      .replace(/\.0$/, '');
    const ultLines = [
      `§d【${ab.styleJa}・奥義】 §f${ab.ult.nameJa}`,
      `§e効果: §f${ab.ult.mechanicLabelJa}`,
      `§c威力: §f${p.ult.damage}  §7|  §aCT: §f${p.ult.cooldownSec}秒  §7|  §6待機: §f${effectiveUltCastSec}秒`,
      ...wrapLoreJa(ab.ult.mechanicDetailJa).map((l) => `§7${l}`),
      '§8※右クリックで発動 / ドロップ不可',
    ];
    map[ab.itemUltId] = ultLines.slice(0, 18);
  }
  return map;
}

export function buildMainScriptJs(paramsMap: AbilityParamsMap): string {
  const itemLoreJson = JSON.stringify(buildItemLoreMap(paramsMap), null, 2);
  const roleEntries = ABILITIES.map((ab) => {
    const p = paramsMap[ab.id];
    const hpBoostAmp = Math.max(0, Math.round(p.bonusHpHearts / 2) - 1);
    return `  // 【${ab.styleJa}】コマンド: /tag @s add ${ab.roleTag}
  "${ab.roleTag}": {
    element: "${ab.id}",
    label: "${ab.styleJa}",
    nameJa: "${ab.nameJa}",
    bonusHpHearts: ${p.bonusHpHearts},          // 増加する最大ハート数（${p.bonusHpHearts * 2} HP分）
    healthBoostAmplifier: ${p.bonusHpHearts > 0 ? hpBoostAmp : -1}, // health_boostの強さ（-1なら無効）
    weaponId: "${ab.weapon.itemId}",            // 自動配布される専用3D武器ID
    weaponName: "${ab.weapon.nameJa}",
    weaponDamage: ${p.weaponDamage},            // 専用武器のダメージ
    weaponSwingDelaySec: ${p.weaponSwingDelaySec},       // 振りかぶり待機時間（秒）
    weaponSwingCooldownSec: ${p.weaponSwingCooldownSec}, // 次の攻撃までの間隔（秒）
    weaponOnHitEffect: "${ab.weapon.onHitEffectId ?? ''}",
    weaponOnHitSec: ${ab.weapon.onHitDurationSec ?? 0},
    weaponOnHitAmp: ${ab.weapon.onHitAmplifier ?? 0},
    weaponOnHitKnockback: ${ab.weapon.onHitKnockback ?? 0},
    skillId: "${ab.itemSkillId}",               // 自動配布される通常スキル巻物ID
    skillName: "${ab.skill.nameJa}",
    ultId: "${ab.itemUltId}",                   // 自動配布されるウルト奥義巻物ID
    ultName: "${ab.ult.nameJa}"
  }`;
  }).join(',\n\n');

  const configEntries = ABILITIES.map((ab) => {
    const p = paramsMap[ab.id];
    return `  // ------------------------------------------------------------------------
  // 【${ab.styleJa}】${ab.nameJa}（${ab.avatarMotifJa}）
  // ------------------------------------------------------------------------
  "${ab.itemSkillId}": {
    element: "${ab.id}",
    displayName: "${ab.skill.nameJa}",       // 画面に表示される技名
    isUlt: false,                            // 通常スキル
    entityId: "${ab.entitySkillId}",         // 召喚する3DモデルエンティティID
    mechanic: "${ab.skill.mechanicId}",      // この技固有のアクション種別
    mechanicLabel: "${ab.skill.mechanicLabelJa}",
    damage: ${p.skill.damage},               // 与えるダメージ（2 = ハート1個）
    cooldownSec: ${p.skill.cooldownSec},     // 再使用までの待ち時間（秒）
    castTimeSec: ${p.skill.castTimeSec},     // 発動前の待機・構え時間（秒）
    activeDurationSec: ${p.skill.activeDurationSec}, // 攻撃モデルの再生時間（秒）
    travelDistance: ${p.skill.travelDistance},       // 前方へ進む距離（ブロック）
    knockbackH: ${p.skill.knockbackHorizontal},      // 横方向の吹っ飛び強さ
    knockbackV: ${p.skill.knockbackVertical},        // 上方向の打ち上げ強さ
    effectId: "${ab.skill.effectId ?? ''}",          // 付与する状態異常（空なら無し）
    effectDurationSec: ${ab.skill.effectDurationSec ?? 0},
    effectAmplifier: ${ab.skill.effectAmplifier ?? 0},
    particleId: "${ab.skill.particleId}",            // 補助パーティクル（最小限のみ）
    particleCount: ${ab.skill.particleCount},        // 1回の発生個数
    // ▼ 発動した自分自身への反動（画面揺れ＆鈍足）
    selfShakeIntensity: ${p.skill.selfShakeIntensity},     // 画面揺れの強さ（0で無効）
    selfShakeDurationSec: ${p.skill.selfShakeDurationSec}, // 画面揺れの長さ（秒）
    selfSlowDurationSec: ${p.skill.selfSlowDurationSec},   // 自分に掛かる鈍足の秒数（0で無効）
    selfSlowAmplifier: ${p.skill.selfSlowAmplifier},       // 鈍足レベル（0=I, 1=II, 2=III...）
    followCasterDuringCharge: false,                       // 通常スキルはその場から発射
    chargeOffsetForward: 0,
    // ▼ 3Dモデルと1:1で一致する当たり判定サイズ（単位：ブロック）
    hitbox: {
      width: ${p.skill.hitboxWidth},
      height: ${p.skill.hitboxHeight},
      depth: ${p.skill.hitboxDepth},
      offsetForward: ${ab.skill.hitbox.offsetForward},
      centerY: ${ab.skill.hitbox.centerY}
    }
  },
  "${ab.itemUltId}": {
    element: "${ab.id}",
    displayName: "${ab.ult.nameJa}",         // ウルト名
    isUlt: true,                             // ウルト（待機モーションあり）
    entityId: "${ab.entityUltId}",           // 召喚するウルト3DモデルID
    mechanic: "${ab.ult.mechanicId}",        // この奥義固有のアクション種別
    mechanicLabel: "${ab.ult.mechanicLabelJa}",
    damage: ${p.ult.damage},                 // 与えるダメージ（大技）
    cooldownSec: ${p.ult.cooldownSec},       // クールタイム（秒）
    castTimeSec: ${p.ult.castTimeSec},       // 発動前の待機モーション時間（秒）★相手が見て避けられる時間
    activeDurationSec: ${p.ult.activeDurationSec}, // 攻撃の持続・アニメ時間（秒）
    travelDistance: ${p.ult.travelDistance},       // 前進距離（ブロック）
    knockbackH: ${p.ult.knockbackHorizontal},      // 横吹っ飛び
    knockbackV: ${p.ult.knockbackVertical},        // 打ち上げ
    effectId: "${ab.ult.effectId ?? ''}",
    effectDurationSec: ${ab.ult.effectDurationSec ?? 0},
    effectAmplifier: ${ab.ult.effectAmplifier ?? 0},
    particleId: "${ab.ult.particleId}",
    particleCount: ${ab.ult.particleCount},
    // ▼ ウルト発動時の自分自身への反動（画面揺れ＆重い鈍足）
    selfShakeIntensity: ${p.ult.selfShakeIntensity},
    selfShakeDurationSec: ${p.ult.selfShakeDurationSec},
    selfSlowDurationSec: ${p.ult.selfSlowDurationSec},
    selfSlowAmplifier: ${p.ult.selfSlowAmplifier},
    // ▼ 待機モーション中に術者へ追従するか（falseなら最初から前方に離れて出現！）
    followCasterDuringCharge: ${p.ultFollowCaster},
    chargeOffsetForward: ${p.ultFollowCaster ? 0 : p.ultChargeOffsetForward},
    // ▼ ウルトの3Dモデルと完全一致する当たり判定（ブロック）
    hitbox: {
      width: ${p.ult.hitboxWidth},
      height: ${p.ult.hitboxHeight},
      depth: ${p.ult.hitboxDepth},
      offsetForward: ${ab.ult.hitbox.offsetForward},
      centerY: ${ab.ult.hitbox.centerY}
    }
  }`;
  }).join(',\n\n');

  return `// ============================================================================
// Elemental Craft PvP - メインスクリプト (Minecraft Bedrock Script API)
// ============================================================================
// 【役職(tag)の使い方】
// チャット欄で以下のようにタグを付けると、専用武器・スキル・ウルトが自動配布され、
// 最大HPが増加し、画面下（アクションバー）にクールタイムが常時表示されます！
${ABILITIES.map((ab) => `//   /tag @s add ${ab.roleTag.padEnd(10)} → ${ab.styleJa}・${ab.nameJa}`).join('\n')}
//
// 【改造のヒント】
// 下の ROLE_CONFIG と ABILITY_CONFIG の数字を書き換えるだけで、
// 威力・画面揺れ・自分への鈍足・増加HP・クールタイムを自由に変更できます！
// ============================================================================

import { world, system, ItemStack, ItemLockMode } from "@minecraft/server";

// ▼ 役職(tag)ごとの自動配布・HP増加設定
const ROLE_CONFIG = {
${roleEntries}
};

// ▼ 全${ABILITIES.length}属性・合計${ABILITIES.length * 2}技の設定テーブル（ここを書き換えて改造してください）
const ABILITY_CONFIG = {
${configEntries}
};

// 全役職アイテムID集合（役職切り替え時の古いアイテム回収用）＆専用武器→役職マップ
const ALL_ROLE_ITEM_IDS = new Set();
const WEAPON_ROLE_MAP = {};
for (const role of Object.values(ROLE_CONFIG)) {
  ALL_ROLE_ITEM_IDS.add(role.weaponId);
  ALL_ROLE_ITEM_IDS.add(role.skillId);
  ALL_ROLE_ITEM_IDS.add(role.ultId);
  WEAPON_ROLE_MAP[role.weaponId] = role;
}

// 全3D技モデル（VFXエンティティ）のtypeId集合（絶対に攻撃・浮遊・ノックバック対象にしないため！）
const ALL_VFX_ENTITY_IDS = new Set();
for (const cfg of Object.values(ABILITY_CONFIG)) {
  if (cfg.entityId) ALL_VFX_ENTITY_IDS.add(cfg.entityId);
}

// 各役職アイテム（武器・スキル・奥義）に自動付与する効果＆説明テキスト（Lore）
const ITEM_LORE_MAP = ${itemLoreJson};

// プレイヤーごとのクールタイム記録 { "playerId:itemId": 解禁時刻(ms) }
const cooldownMap = new Map();

// 専用武器の命中追加効果間隔記録 { playerId: 次に効果が入る時刻(ms) }
const weaponOnHitCooldownMap = new Map();

// 専用武器の右クリック攻撃クールタイム記録 { playerId: 次に振れる時刻(ms) }
const weaponSwingCooldownMap = new Map();

// 現在チャージ中（ウルト待機モーション中）のプレイヤーID集合
const castingPlayers = new Set();

// 現在武器を振り抜いている最中のプレイヤーID集合
const swingingPlayers = new Set();

// 前回確認した役職タグ記録 { playerId: roleTag }（役職変更時のみHP全回復＆装備入れ替え）
const activeRoleMap = new Map();

// 現在ウルト演出で3人称カメラへ切り替え中のプレイヤーID集合（必ず元へ戻すため管理）
const cameraOverridePlayers = new Set();

// スニーク長押し回復の継続ステップ数 { playerId: steps(0.25秒単位) }
const sneakHoldStepsMap = new Map();

// スニーク回復の開始待ち（0.25秒 × 10 = 2.5秒）
const SNEAK_HEAL_DELAY_STEPS = 10;

// 直近のPvP攻撃者記録（燃焼・毒・落下死などのキル判定用）{ victimId: { attackerId, at } }
const lastAttackerMap = new Map();

// キルされた時にリスポーン直後も相手の残り体力（回復前）を見せるための保留通知 { victimId: { text, at } }
const pendingKillerHpNoticeMap = new Map();

// アクションバーの重要通知を一定時間上書きしないための期限マップ { playerId: { text, until } }
const actionBarHoldMap = new Map();

// 死亡後リスポーン時にも確実に全役職タグ＆装備を解除するためのプレイヤーID集合
const pendingClearRoleOnSpawn = new Set();

// ▼ 一部ウルト発動時の演出（3人称カメラ切り替えのみ・浮遊なし）
//   thirdPerson: true ならウルト中だけ自動で3人称視点になり、終了時に自動で元へ戻ります
const ULT_CINEMATIC = {
  fire:      { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  water:     { thirdPerson: false, levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  earth:     { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  air:       { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  lightning: { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  metal:     { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
  blood:     { thirdPerson: true,  levitateSec: 0, levitateAmp: 0, safeFallSec: 0 },
};

// ▼ 属性ごとの既存マイクラ効果音テーブル（お好みでサウンドID・音程を変更できます）
const ELEMENT_SOUNDS = {
  fire: {
    charge: [["mob.blaze.breathe", 0.9, 0.75], ["fire.ignite", 0.8, 0.9]],
    skillCast: [["mob.blaze.shoot", 0.9, 1.25]],
    ultRelease: [["mob.enderdragon.growl", 0.85, 1.1], ["mob.ghast.fireball", 0.9, 0.9]],
    hit: [["fire.fire", 0.7, 1.25]],
    swing: [["mob.blaze.shoot", 0.5, 1.45]],
  },
  water: {
    charge: [["liquid.water", 0.9, 0.8], ["random.swim", 0.75, 0.75]],
    skillCast: [["random.splash", 0.95, 0.95]],
    ultRelease: [["mob.elderguardian.curse", 0.75, 1.15], ["random.splash", 1.0, 0.65]],
    hit: [["random.swim", 0.75, 1.2]],
    swing: [["random.splash", 0.55, 1.35]],
  },
  earth: {
    charge: [["dig.stone", 0.9, 0.6], ["mob.irongolem.walk", 0.85, 0.7]],
    skillCast: [["mob.irongolem.hit", 0.9, 0.75]],
    ultRelease: [["mob.ravager.roar", 0.85, 0.8], ["dig.stone", 1.0, 0.55]],
    hit: [["dig.stone", 0.85, 0.8]],
    swing: [["mob.irongolem.throw", 0.6, 0.85]],
  },
  air: {
    charge: [["mob.phantom.flap", 0.9, 1.25], ["random.bow", 0.55, 0.8]],
    skillCast: [["random.bow", 0.9, 1.5]],
    ultRelease: [["mob.enderdragon.flap", 0.95, 1.1], ["random.bow", 0.8, 0.75]],
    hit: [["mob.phantom.swoop", 0.75, 1.4]],
    swing: [["random.bow", 0.55, 1.65]],
  },
  lightning: {
    charge: [["block.beacon.power", 0.8, 1.45], ["random.orb", 0.7, 0.8]],
    skillCast: [["ambient.weather.thunder", 0.75, 1.7]],
    ultRelease: [["ambient.weather.thunder", 1.0, 0.9], ["random.explode", 0.65, 1.45]],
    hit: [["random.orb", 0.7, 1.9]],
    swing: [["random.fizz", 0.5, 1.8]],
  },
  magma: {
    charge: [["liquid.lavapop", 0.95, 0.7], ["mob.ghast.charge", 0.75, 0.75]],
    skillCast: [["mob.ghast.fireball", 0.9, 0.85]],
    ultRelease: [["random.explode", 1.0, 0.65], ["mob.blaze.shoot", 0.9, 0.6]],
    hit: [["random.fizz", 0.8, 0.75]],
    swing: [["mob.blaze.shoot", 0.55, 0.85]],
  },
  metal: {
    charge: [["random.anvil_use", 0.8, 0.75]],
    skillCast: [["random.anvil_use", 0.9, 1.3]],
    ultRelease: [["random.anvil_land", 0.95, 0.65], ["random.orb", 0.65, 0.6]],
    hit: [["random.anvil_land", 0.7, 1.55]],
    swing: [["random.anvil_use", 0.45, 1.6]],
  },
  blood: {
    charge: [["mob.wither.spawn", 0.55, 1.45]],
    skillCast: [["mob.evocation_illager.cast_spell", 0.9, 0.85]],
    ultRelease: [["mob.wither.shoot", 0.9, 0.75], ["mob.enderdragon.growl", 0.6, 0.65]],
    hit: [["random.drink", 0.75, 1.3]],
    swing: [["mob.phantom.bite", 0.55, 1.25]],
  },
  sand: {
    charge: [["dig.sand", 0.95, 0.75], ["mob.husk.ambient", 0.75, 0.9]],
    skillCast: [["dig.sand", 1.0, 1.2]],
    ultRelease: [["mob.phantom.swoop", 0.9, 0.7], ["dig.sand", 1.0, 0.65]],
    hit: [["dig.sand", 0.8, 1.0]],
    swing: [["dig.sand", 0.6, 1.4]],
  },
  plant: {
    charge: [["dig.grass", 0.95, 0.75], ["random.levelup", 0.5, 0.7]],
    skillCast: [["dig.grass", 1.0, 1.1]],
    ultRelease: [["mob.evocation_illager.prepare_summon", 0.9, 1.0], ["random.levelup", 0.65, 0.8]],
    hit: [["dig.grass", 0.8, 0.9]],
    swing: [["dig.grass", 0.6, 1.35]],
  },
};

/**
 * プレイヤーが現在持つ役職タグを返します。
 * 新しい役職タグが追加されて複数ある場合は、それ以外の古い役職タグを自動で削除します！
 */
function resolvePlayerRoleTag(player, prevTag) {
  const activeTags = [];
  for (const tag of Object.keys(ROLE_CONFIG)) {
    if (player.hasTag(tag)) activeTags.push(tag);
  }
  if (activeTags.length === 0) return null;
  if (activeTags.length === 1) return activeTags[0];

  // 直前と異なる「新しく付けられた役職タグ」を優先して残す
  const chosen = activeTags.find((t) => t !== prevTag) ?? activeTags[activeTags.length - 1];
  for (const tag of activeTags) {
    if (tag === chosen) continue;
    try {
      player.removeTag(tag);
    } catch {
      // 無視
    }
  }
  return chosen;
}

/**
 * プレイヤーのすべての役職タグを削除し、役職装備とHPブーストも解除します
 */
function clearAllRoleTags(player) {
  if (!player || !player.isValid()) return;
  for (const tag of Object.keys(ROLE_CONFIG)) {
    try {
      if (player.hasTag(tag)) {
        player.removeTag(tag);
      }
    } catch {
      // 無視
    }
  }
  activeRoleMap.delete(player.id);
  try {
    stripOtherRoleItems(player, new Set());
  } catch {
    // 無視
  }
  try {
    player.removeEffect("health_boost");
  } catch {
    // 無視
  }
}

/**
 * 役職アイテム（武器・スキル・奥義）をインベントリにロックし、効果・説明（Lore）を付与します
 */
function lockRoleItem(stack) {
  try {
    if (ItemLockMode && ItemLockMode.inventory !== undefined) {
      stack.lockMode = ItemLockMode.inventory;
    }
  } catch {
    // 非対応環境ではスキップ
  }
}

function applyRoleItemLore(stack, itemId) {
  const lore = ITEM_LORE_MAP[itemId];
  if (!lore || lore.length === 0) return false;
  try {
    const cur = typeof stack.getLore === "function" ? stack.getLore() : [];
    const same =
      Array.isArray(cur) &&
      cur.length === lore.length &&
      lore.every((line, idx) => cur[idx] === line);
    if (!same && typeof stack.setLore === "function") {
      stack.setLore(lore);
      return true;
    }
  } catch {
    // 非対応環境ではスキップ
  }
  return false;
}

/**
 * インベントリ内に指定アイテムがあるか確認し、なければ効果説明＆ロック付きで自動配布します。
 * 既にある場合も捨てられないロック＆説明文を確実に維持します！
 */
function ensurePlayerItem(player, itemId) {
  const invComp = player.getComponent("minecraft:inventory");
  if (!invComp || !invComp.container) return;
  const container = invComp.container;
  for (let i = 0; i < container.size; i++) {
    const slot = container.getItem(i);
    if (slot && slot.typeId === itemId) {
      let changed = false;
      try {
        if (ItemLockMode && ItemLockMode.inventory !== undefined && slot.lockMode !== ItemLockMode.inventory) {
          slot.lockMode = ItemLockMode.inventory;
          changed = true;
        }
      } catch {
        // 無視
      }
      if (applyRoleItemLore(slot, itemId)) {
        changed = true;
      }
      if (changed) {
        try {
          container.setItem(i, slot);
        } catch {
          // 無視
        }
      }
      return; // 既に持っている
    }
  }
  try {
    const stack = new ItemStack(itemId, 1);
    lockRoleItem(stack);
    applyRoleItemLore(stack, itemId);
    container.addItem(stack);
  } catch {
    // 満杯なら足元へドロップさせずスキップ
  }
}

/**
 * 現在の役職以外の専用武器・巻物をインベントリから整理します
 */
function stripOtherRoleItems(player, allowedIds) {
  const invComp = player.getComponent("minecraft:inventory");
  if (!invComp || !invComp.container) return;
  const container = invComp.container;
  for (let i = 0; i < container.size; i++) {
    const slot = container.getItem(i);
    if (slot && ALL_ROLE_ITEM_IDS.has(slot.typeId) && !allowedIds.has(slot.typeId)) {
      container.setItem(i, undefined);
    }
  }
}

/**
 * 攻撃を受けた・攻撃したときにスニーク回復を即中断し、開始タイマーを最初からリセットします
 */
function interruptSneakHeal(player) {
  if (!player || player.typeId !== "minecraft:player") return;
  sneakHoldStepsMap.delete(player.id);
}

/**
 * 自分自身の画面揺れと鈍足（技の反動・硬直）を適用します
 */
function applySelfCastFeedback(player, cfg, isReleasePhase) {
  // カメラ揺れ（ウルトは待機開始時と発射時の両方で軽く揺らして迫力アップ）
  if (cfg.selfShakeIntensity > 0 && cfg.selfShakeDurationSec > 0) {
    const intensity = isReleasePhase
      ? cfg.selfShakeIntensity
      : Math.max(0.12, cfg.selfShakeIntensity * 0.45);
    const dur = isReleasePhase
      ? cfg.selfShakeDurationSec
      : Math.max(0.2, Math.min(0.45, cfg.selfShakeDurationSec));
    try {
      player
        .runCommandAsync(
          "camerashake add @s " + intensity.toFixed(2) + " " + dur.toFixed(2) + " positional"
        )
        .catch(() => {});
    } catch {
      // camerashake未許可環境でも処理を止めない
    }
  }

  // 自分への鈍足効果（技の溜め・反動を体感しやすくする）
  if (!isReleasePhase && cfg.selfSlowDurationSec > 0) {
    try {
      player.addEffect("slowness", Math.max(1, Math.round(cfg.selfSlowDurationSec * 20)), {
        amplifier: Math.max(0, cfg.selfSlowAmplifier),
        showParticles: false,
      });
    } catch {
      // エフェクト失敗時は無視
    }
  }
}

/**
 * 役職タグの残りクールタイムをわかりやすい文字列に整形します
 */
function formatCooldownLabel(playerId, itemId, label) {
  const readyAt = cooldownMap.get(playerId + ":" + itemId) ?? 0;
  const remainMs = readyAt - Date.now();
  if (remainMs <= 0) {
    return "§a" + label + ":OK";
  }
  return "§c" + label + ":" + (remainMs / 1000).toFixed(1) + "s";
}

// ============================================================================
// ★ 定期処理：tag監視・装備自動配布・最大HP増加・クールタイムHUD表示
// ============================================================================
system.runInterval(() => {
  for (const player of world.getAllPlayers()) {
    if (!player.isValid()) continue;

    const prevTag = activeRoleMap.get(player.id) ?? null;
    const roleTag = resolvePlayerRoleTag(player, prevTag);

    // 0) スニーク長押し回復（戦闘中でも可：2.5秒長押しで開始、攻撃されたり攻撃したりすると中断してリセット！）
    let healActionText = null;
    try {
      const hp = player.getComponent("minecraft:health");
      if (hp && hp.currentValue > 0 && player.isSneaking) {
        const steps = (sneakHoldStepsMap.get(player.id) ?? 0) + 1;
        sneakHoldStepsMap.set(player.id, steps);
        if (hp.currentValue < hp.effectiveMax) {
          if (steps >= SNEAK_HEAL_DELAY_STEPS) {
            // 0.25秒ごとに +1 HP（= 毎秒ハート2個ペースで回復）
            const nextHp = Math.min(hp.effectiveMax, hp.currentValue + 1);
            hp.setCurrentValue(nextHp);
            const curH = (Math.round(nextHp) / 2).toFixed(1).replace(/\\.0$/, "");
            const maxH = (Math.round(hp.effectiveMax) / 2).toFixed(1).replace(/\\.0$/, "");
            healActionText = "§a❤ スニーク回復中… §f♥ " + curH + "/" + maxH;
            if (steps % 2 === 0) {
              try {
                player.dimension.spawnParticle("minecraft:heart_particle", {
                  x: player.location.x,
                  y: player.location.y + 1.4,
                  z: player.location.z,
                });
              } catch {
                // 無視
              }
            }
            if (steps % 4 === 0) {
              playSoundSafe(player.dimension, "random.orb", player.location, 0.35, 1.5);
            }
          } else {
            const remain = ((SNEAK_HEAL_DELAY_STEPS - steps) * 0.25).toFixed(1);
            healActionText = "§a回復まで §f" + remain + "s";
          }
        } else if (steps >= SNEAK_HEAL_DELAY_STEPS) {
          healActionText = "§a❤ 体力満タン";
        }
      } else {
        sneakHoldStepsMap.delete(player.id);
      }
    } catch {
      sneakHoldStepsMap.delete(player.id);
    }

    // 重要通知（キル時の相手残り体力など）が表示中なら上書きしない
    const heldNotice = actionBarHoldMap.get(player.id);
    const hasHeldNotice = heldNotice && Date.now() < heldNotice.until;
    if (heldNotice && !hasHeldNotice) {
      actionBarHoldMap.delete(player.id);
    }

    if (!roleTag) {
      // タグが外れたらHPブーストを解除して記録クリア
      if (prevTag !== null) {
        activeRoleMap.delete(player.id);
        stripOtherRoleItems(player, new Set());
        try {
          player.removeEffect("health_boost");
        } catch {
          // 無視
        }
      }
      if (hasHeldNotice) {
        player.onScreenDisplay.setActionBar(heldNotice.text);
      } else if (healActionText) {
        player.onScreenDisplay.setActionBar(healActionText);
      }
      continue;
    }

    const role = ROLE_CONFIG[roleTag];
    const allowed = new Set([role.weaponId, role.skillId, role.ultId]);

    // 1) 役職が新しく付いた / 切り替わった時の初期化
    if (prevTag !== roleTag) {
      activeRoleMap.set(player.id, roleTag);
      stripOtherRoleItems(player, allowed);
      ensurePlayerItem(player, role.weaponId);
      ensurePlayerItem(player, role.skillId);
      ensurePlayerItem(player, role.ultId);
      if (role.healthBoostAmplifier >= 0) {
        try {
          player.addEffect("health_boost", 20 * 60 * 10, {
            amplifier: role.healthBoostAmplifier,
            showParticles: false,
          });
          player.addEffect("instant_health", 1, {
            amplifier: 5,
            showParticles: false,
          });
        } catch {
          // 無視
        }
      }
      player.onScreenDisplay.setActionBar(
        "§e§l【" + role.label + "・" + role.nameJa + "】装備配布 ＆ HP+" + role.bonusHpHearts * 2
      );
      continue;
    }

    // 2) 常時：欠けている専用装備の補充＆HPブースト維持
    stripOtherRoleItems(player, allowed);
    ensurePlayerItem(player, role.weaponId);
    ensurePlayerItem(player, role.skillId);
    ensurePlayerItem(player, role.ultId);
    if (role.healthBoostAmplifier >= 0) {
      const existing = player.getEffect("health_boost");
      if (!existing || existing.duration < 200) {
        try {
          player.addEffect("health_boost", 20 * 60 * 10, {
            amplifier: role.healthBoostAmplifier,
            showParticles: false,
          });
        } catch {
          // 無視
        }
      }
    }

    // 3) 詠唱中・攻撃中でなければアクションバーに通知 / 回復状況 / クールタイムを表示！
    if (hasHeldNotice) {
      player.onScreenDisplay.setActionBar(heldNotice.text);
    } else if (!castingPlayers.has(player.id) && !swingingPlayers.has(player.id)) {
      if (healActionText) {
        const skillText = formatCooldownLabel(player.id, role.skillId, "スキル");
        const ultText = formatCooldownLabel(player.id, role.ultId, "奥義");
        player.onScreenDisplay.setActionBar(
          healActionText + "  §7|  " + skillText + "  §7|  " + ultText
        );
      } else {
        const skillText = formatCooldownLabel(player.id, role.skillId, "スキル");
        const ultText = formatCooldownLabel(player.id, role.ultId, "奥義");
        player.onScreenDisplay.setActionBar(
          "§f[" + role.label + "] §7HP+" + role.bonusHpHearts * 2 + "  |  " + skillText + "  §7|  " + ultText
        );
      }
    }
  }
}, 5); // 0.25秒ごとに更新（滑らか＆軽量）

// リスポーン時にもHP増加＆回復を掛け直し、万が一残ったジャンプ禁止や攻撃中フラグも解除する
world.afterEvents.playerSpawn.subscribe((ev) => {
  const player = ev.player;
  if (!player || !player.isValid()) return;
  swingingPlayers.delete(player.id);
  sneakHoldStepsMap.delete(player.id);
  lastAttackerMap.delete(player.id);
  lockPlayerJump(player, false, 0);
  setThirdPersonCamera(player, false);

  // キルされた直後のリスポーン時に、相手の残り体力（回復前）を見逃さないよう再表示！
  const pendingNotice = pendingKillerHpNoticeMap.get(player.id);
  if (pendingNotice) {
    pendingKillerHpNoticeMap.delete(player.id);
    if (Date.now() - pendingNotice.at < 30000) {
      actionBarHoldMap.set(player.id, {
        text: pendingNotice.text,
        until: Date.now() + 4500,
      });
      try {
        player.onScreenDisplay.setActionBar(pendingNotice.text);
      } catch {
        // 無視
      }
    }
  }

  // 死亡直後のリスポーン時は、全役職タグと装備・HPブーストを確実に消去した状態にする
  if (pendingClearRoleOnSpawn.has(player.id)) {
    pendingClearRoleOnSpawn.delete(player.id);
    clearAllRoleTags(player);
    return;
  }

  const roleTag = resolvePlayerRoleTag(player, activeRoleMap.get(player.id) ?? null);
  if (!roleTag) return;
  const role = ROLE_CONFIG[roleTag];
  activeRoleMap.delete(player.id); // 次ティックで再付与＆全回復
  ensurePlayerItem(player, role.weaponId);
  ensurePlayerItem(player, role.skillId);
  ensurePlayerItem(player, role.ultId);
});

// 万が一、専用武器やスキル・奥義アイテムが地面へドロップされたら即消去する（本人の手元には自動再配布）
world.afterEvents.entitySpawn.subscribe((ev) => {
  const entity = ev.entity;
  if (!entity || !entity.isValid() || entity.typeId !== "minecraft:item") return;
  try {
    const itemComp = entity.getComponent("minecraft:item");
    if (itemComp && itemComp.itemStack && ALL_ROLE_ITEM_IDS.has(itemComp.itemStack.typeId)) {
      entity.remove();
    }
  } catch {
    // 無視
  }
});

// ダメージを受けたり与えたりしたらスニーク回復を中断！
world.afterEvents.entityHurt.subscribe((ev) => {
  const hurt = ev.hurtEntity;
  const attacker = ev.damageSource && ev.damageSource.damagingEntity;
  if (hurt && hurt.typeId === "minecraft:player") {
    interruptSneakHeal(hurt);
  }
  if (attacker && attacker.typeId === "minecraft:player") {
    interruptSneakHeal(attacker);
  }
});

/**
 * プレイヤー自身の全身アニメーションを専用コントローラで再生します
 * （自分・相手のどちらから見ても確実に腕や体が動くように分離！）
 */
function playPlayerAnim(player, animName, blendOut = 0.12) {
  if (!player || !player.isValid()) return;
  try {
    player.playAnimation(animName, {
      blendOutTime: blendOut,
      controller: "controller.animation.elemental_action",
    });
    return;
  } catch {
    // 非対応環境ではplayanimationコマンドへフォールバック
  }
  try {
    player
      .runCommandAsync(
        'playanimation @s ' +
          animName +
          ' default ' +
          blendOut.toFixed(2) +
          ' "" controller.animation.elemental_action'
      )
      .catch(() => {});
  } catch {
    // 無視
  }
}

/**
 * スキル・ウルト発動中のジャンプだけを完全に無効化／解除します
 * ※ジャンプ力上昇(jump_boost)は一切使わず、公式の inputpermission で制御します！
 */
function lockPlayerJump(player, locked, _maxTicks = 40) {
  if (!player || !player.isValid()) return;
  try {
    if (
      player.inputPermissions &&
      typeof player.inputPermissions.setPermissionCategory === "function"
    ) {
      player.inputPermissions.setPermissionCategory("Jump", !locked);
    }
  } catch {
    // 古いバージョンではコマンドにフォールバック
  }
  try {
    player
      .runCommandAsync(
        "inputpermission set @s jump " + (locked ? "disabled" : "enabled")
      )
      .catch(() => {});
  } catch {
    // 無視
  }
  // 安全策：以前付いてしまったjump_boostがあれば念のため除去
  if (locked) {
    try {
      player.removeEffect("jump_boost");
    } catch {
      // 無視
    }
  }
}

// 専用武器での通常攻撃（左クリック）時に追加効果を発動
// ※腕を振るアニメーションや基本ダメージはマイクラ標準の通常攻撃をそのまま使うため、
//   一人称・三人称・空振り・モブ攻撃・ブロック叩きのすべてで通常武器どおり快適に振れます！
world.afterEvents.entityHitEntity.subscribe((ev) => {
  const attacker = ev.damagingEntity;
  const target = ev.hitEntity;
  if (!attacker || attacker.typeId !== "minecraft:player" || !target || !target.isValid()) return;

  interruptSneakHeal(attacker);
  interruptSneakHeal(target);
  recordAttacker(target, attacker);

  const invComp = attacker.getComponent("minecraft:inventory");
  if (!invComp || !invComp.container) return;
  const held = invComp.container.getItem(attacker.selectedSlotIndex);
  if (!held) return;

  for (const role of Object.values(ROLE_CONFIG)) {
    if (held.typeId !== role.weaponId) continue;

    // 連打防止：追加効果のみ間隔を管理（左クリックの通常攻撃＆ダメージは毎回そのまま通る）
    const now = Date.now();
    const readyAt = weaponOnHitCooldownMap.get(attacker.id) ?? 0;
    if (now < readyAt) {
      break;
    }
    weaponOnHitCooldownMap.set(attacker.id, now + role.weaponSwingCooldownSec * 1000);

    applyWeaponOnHitEffects(attacker, target, role);
    break;
  }
});

/**
 * 専用武器の命中時効果（状態異常・ノックバック・軽い手応えの画面揺れ）を適用
 */
function applyWeaponOnHitEffects(attacker, target, role, includeShake = true) {
  if (role.weaponOnHitEffect && role.weaponOnHitSec > 0) {
    const effectTarget =
      role.weaponOnHitEffect === "speed" ||
      role.weaponOnHitEffect === "resistance" ||
      role.weaponOnHitEffect === "jump_boost"
        ? attacker
        : target;
    try {
      effectTarget.addEffect(role.weaponOnHitEffect, role.weaponOnHitSec * 20, {
        amplifier: role.weaponOnHitAmp,
        showParticles: false,
      });
    } catch {
      // 無視
    }
  }

  if (role.weaponOnHitKnockback > 0) {
    const fwd = getFlatForwardVector(attacker.getViewDirection());
    try {
      target.applyKnockback(fwd.x, fwd.z, role.weaponOnHitKnockback, 0.25);
    } catch {
      // 無視
    }
  }

  if (includeShake) {
    try {
      attacker.runCommandAsync("camerashake add @s 0.12 0.18 positional").catch(() => {});
    } catch {
      // 無視
    }
  }
}

/**
 * 専用武器を右クリックしたときに固有モーションで振って前方を攻撃します
 * （スキル・ウルトはそれぞれの巻物アイテムから発動します）
 */
function performWeaponSwingAttack(player, role) {
  if (castingPlayers.has(player.id)) {
    player.onScreenDisplay.setActionBar("§e技を詠唱中です…");
    return;
  }

  const now = Date.now();
  const readyAt = weaponSwingCooldownMap.get(player.id) ?? 0;
  if (now < readyAt || swingingPlayers.has(player.id)) {
    return;
  }

  const cooldownSec = Math.max(0.2, role.weaponSwingCooldownSec);
  const delayTicks = Math.max(1, Math.round(role.weaponSwingDelaySec * 20));
  weaponSwingCooldownMap.set(player.id, now + cooldownSec * 1000);
  swingingPlayers.add(player.id);

  // 武器固有の全身スイングアニメーション＆振りかぶり音を再生
  playPlayerAnim(player, "animation.elemental_player." + role.element + "_weapon_swing", 0.12);
  playElementSound(player.dimension, role.element, "swing", player.location, 1.0);

  // 振りかぶり待機後に前方範囲の敵を斬撃判定
  system.runTimeout(() => {
    if (!player.isValid()) {
      swingingPlayers.delete(player.id);
      return;
    }

    const aim = getPlayerForwardAndYaw(player);
    const forward = aim.forward;
    const right = aim.right;
    const boxCenter = {
      x: player.location.x + forward.x * 2.2,
      y: player.location.y + 1.15,
      z: player.location.z + forward.z * 2.2,
    };
    // プレビュー画面の武器当たり判定（2.6 × 2.1 × 3.2m）と1:1同期
    const weaponHitbox = { width: 2.6, height: 2.1, depth: 3.2 };

    try {
      player.dimension.playSound("game.player.attack.strong", boxCenter, {
        volume: 0.7,
        pitch: 1.0,
      });
    } catch {
      try {
        player.runCommandAsync("playsound game.player.attack.strong @s").catch(() => {});
      } catch {
        // 無視
      }
    }

    try {
      player.runCommandAsync("camerashake add @s 0.12 0.16 positional").catch(() => {});
    } catch {
      // 無視
    }

    const candidates = player.dimension.getEntities({
      location: boxCenter,
      maxDistance: 4.5,
      excludeFamilies: ["elemental_vfx", "inanimate"],
      excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"],
    });

    for (const target of candidates) {
      if (!isValidCombatTarget(target, player.id)) continue;
      const targetCenter = {
        x: target.location.x,
        y: target.location.y + 0.9,
        z: target.location.z,
      };
      if (!isInsideOrientedHitbox(targetCenter, boxCenter, forward, right, weaponHitbox)) {
        continue;
      }
      interruptSneakHeal(player);
      interruptSneakHeal(target);
      recordAttacker(target, player);
      try {
        target.applyDamage(role.weaponDamage, {
          damagingEntity: player,
          cause: "entityAttack",
        });
      } catch {
        // 無視
      }
      applyWeaponOnHitEffects(player, target, role, false);
    }

    system.runTimeout(() => {
      swingingPlayers.delete(player.id);
    }, 4);
  }, delayTicks);
}

/**
 * 角度（度）を [-180, 180] に正規化します
 */
function normalizeYawDeg(yawDeg) {
  let y = yawDeg % 360;
  if (y > 180) y -= 360;
  if (y < -180) y += 360;
  return y;
}

/**
 * プレイヤーの視線ベクトル（クロスヘア方向）から正面ベクトル・右ベクトル・Bedrock用yawを算出します
 * ※3Dモデルと当たり判定が必ず同じ正面方向を向きます！真上・真下時のみ回転角へフォールバック。
 */
function getPlayerForwardAndYaw(player) {
  let forward = null;
  let yawDeg = 0;
  try {
    const v = player.getViewDirection();
    const len = Math.hypot(v.x, v.z);
    if (len > 0.08) {
      forward = { x: v.x / len, y: 0, z: v.z / len };
      yawDeg = normalizeYawDeg((Math.atan2(-forward.x, forward.z) * 180) / Math.PI);
    }
  } catch {
    // 非対応環境ではgetRotationへフォールバック
  }

  if (!forward) {
    try {
      const rot = player.getRotation();
      if (rot && typeof rot.y === "number" && Number.isFinite(rot.y)) {
        yawDeg = normalizeYawDeg(rot.y);
      }
    } catch {
      yawDeg = 0;
    }
    const yawRad = (yawDeg * Math.PI) / 180;
    forward = { x: -Math.sin(yawRad), y: 0, z: Math.cos(yawRad) };
  }

  const right = { x: -forward.z, y: 0, z: forward.x };
  return { yawDeg, forward, right };
}

/**
 * 水平方向（XZ平面）の単位ベクトルを計算します
 */
function getFlatForwardVector(viewDir) {
  const len = Math.hypot(viewDir.x, viewDir.z) || 1;
  return { x: viewDir.x / len, y: 0, z: viewDir.z / len };
}

/**
 * 初期向き（initialRotation）付きで3Dモデルエンティティを正面向きに召喚します
 */
function spawnVfxEntity(dim, entityId, loc, yawDeg) {
  const normYaw = normalizeYawDeg(yawDeg);
  let entity;
  try {
    entity = dim.spawnEntity(entityId, loc, { initialRotation: normYaw });
  } catch {
    entity = dim.spawnEntity(entityId, loc);
  }
  alignVfxEntity(entity, loc, normYaw);
  return entity;
}

/**
 * 3Dモデルエンティティの位置と水平向き（-Z正面）を確実に揃えます
 */
function alignVfxEntity(entity, loc, yawDeg) {
  if (!entity || !entity.isValid()) return;
  const normYaw = normalizeYawDeg(yawDeg);
  try {
    entity.teleport(loc, { rotation: { x: 0, y: normYaw } });
  } catch {
    try {
      const rad = (normYaw * Math.PI) / 180;
      entity.teleport(loc, {
        facingLocation: {
          x: loc.x - Math.sin(rad) * 10,
          y: loc.y,
          z: loc.z + Math.cos(rad) * 10,
        },
      });
    } catch {
      // 無視
    }
  }
  try {
    entity.setRotation({ x: 0, y: normYaw });
  } catch {
    // 無視
  }
}

/**
 * 3Dモデルの実際の見た目と同じ「回転付きボックス（OBB）」で
 * ターゲットが当たり判定の中に入っているか厳密に判定します
 *
 * @param {object} targetPos ターゲットの中心座標
 * @param {object} boxCenter 3Dモデルの現在の中心座標
 * @param {object} forward   技が進む正面方向の単位ベクトル
 * @param {object} right     技の右方向の単位ベクトル
 * @param {object} hitbox    { width, height, depth }（単位：ブロック）
 * @returns {boolean}        当たっていれば true
 */
function isInsideOrientedHitbox(targetPos, boxCenter, forward, right, hitbox) {
  const dx = targetPos.x - boxCenter.x;
  const dy = targetPos.y - boxCenter.y;
  const dz = targetPos.z - boxCenter.z;

  // ローカル座標（左右 / 上下 / 前後）へ射影
  const localX = dx * right.x + dz * right.z;
  const localY = dy;
  const localZ = dx * forward.x + dz * forward.z;

  // プレイヤー本体の太さ（半径約0.35ブロック）を考慮した厳密チェック
  const halfW = hitbox.width * 0.5 + 0.3;
  const halfH = hitbox.height * 0.5 + 0.6;
  const halfD = hitbox.depth * 0.5 + 0.3;

  return (
    Math.abs(localX) <= halfW &&
    Math.abs(localY) <= halfH &&
    Math.abs(localZ) <= halfD
  );
}

/**
 * イージング関数（急激すぎず、目で追える滑らかな動きにする）
 */
function easeOutCubic(t) {
  const x = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - x, 3);
}

function easeInOutCubic(t) {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/**
 * 技の3Dモデル（VFXエンティティ）かどうかを厳密に判定します
 * （これが攻撃・ノックバック・浮遊の対象になるとモデルが空中へ飛んでしまうため完全除外！）
 */
function isVfxEntity(entity) {
  if (!entity) return false;
  const tid = entity.typeId;
  if (typeof tid === "string") {
    if (ALL_VFX_ENTITY_IDS.has(tid) || tid.startsWith("elemental:")) return true;
    if (tid === "minecraft:item" || tid === "minecraft:xp_orb" || tid === "minecraft:arrow") return true;
  }
  try {
    const fam = entity.getComponent("minecraft:type_family");
    if (fam && typeof fam.hasTypeFamily === "function") {
      if (fam.hasTypeFamily("elemental_vfx") || fam.hasTypeFamily("inanimate")) {
        return true;
      }
    }
  } catch {
    // 無視
  }
  return false;
}

function isValidCombatTarget(entity, selfId) {
  if (!entity || !entity.isValid()) return false;
  if (entity.id === selfId) return false;
  return !isVfxEntity(entity);
}

/**
 * 共通アクション補助（各属性の個性を安全に実行するためのユーティリティ）
 */
function applyEffectSafe(entity, effectId, durationSec, amplifier = 0) {
  if (!entity || !entity.isValid() || isVfxEntity(entity) || !effectId || durationSec <= 0) return;
  try {
    entity.addEffect(effectId, Math.max(1, Math.round(durationSec * 20)), {
      amplifier: Math.max(0, Math.round(amplifier)),
      showParticles: false,
    });
  } catch {
    // 非対応エフェクトでも処理を止めない
  }
}

function applyBurnSafe(entity, seconds) {
  if (!entity || !entity.isValid() || isVfxEntity(entity) || seconds <= 0) return;
  try {
    entity.setOnFire(seconds, true);
  } catch {
    // 無視
  }
}

function healEntityHp(entity, amount) {
  if (!entity || !entity.isValid() || isVfxEntity(entity) || amount <= 0) return;
  try {
    const hp = entity.getComponent("minecraft:health");
    if (hp && typeof hp.currentValue === "number" && typeof hp.effectiveMax === "number") {
      hp.setCurrentValue(Math.min(hp.effectiveMax, hp.currentValue + amount));
      return;
    }
  } catch {
    // フォールバック
  }
  applyEffectSafe(entity, "instant_health", 0.1, 0);
}

function applyImpulseSafe(entity, dirX, dirZ, strengthH, strengthV) {
  if (!entity || !entity.isValid() || isVfxEntity(entity)) return;
  const len = Math.hypot(dirX, dirZ);
  const nx = len > 0.001 ? dirX / len : 0;
  const nz = len > 0.001 ? dirZ / len : 0;
  try {
    entity.applyKnockback(nx, nz, strengthH, strengthV);
  } catch {
    // ノックバック非対応エンティティは無視
  }
}

function pullTowardPoint(target, center, strengthH, liftV) {
  if (!target || !target.isValid() || isVfxEntity(target)) return;
  const dx = center.x - target.location.x;
  const dz = center.z - target.location.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.35) {
    if (liftV > 0) applyImpulseSafe(target, 0, 0, 0, liftV);
    return;
  }
  applyImpulseSafe(target, dx, dz, Math.min(strengthH, dist * 0.55), liftV);
}

function playSoundSafe(dim, soundId, loc, volume = 0.8, pitch = 1.0) {
  try {
    dim.playSound(soundId, loc, { volume, pitch });
  } catch {
    // 未対応サウンドでも処理を止めない
  }
}

/**
 * 属性ごとの既存マイクラ効果音セット（charge / skillCast / ultRelease / hit / swing）を再生します
 */
function playElementSound(dim, element, phase, loc, volScale = 1.0) {
  const pack = ELEMENT_SOUNDS[element];
  if (!pack) return;
  const entries = pack[phase];
  if (!entries) return;
  for (const [soundId, volume, pitch] of entries) {
    playSoundSafe(dim, soundId, loc, volume * volScale, pitch);
  }
}

/**
 * 一部ウルト中だけ自動で3人称視点へ切り替え、終了時は必ず元の視点へ戻します
 */
function setThirdPersonCamera(player, enabled) {
  if (!player || !player.isValid()) return;
  if (enabled) {
    cameraOverridePlayers.add(player.id);
    try {
      player.runCommandAsync("camera @s set minecraft:third_person").catch(() => {});
    } catch {
      // 未対応環境ではそのまま継続
    }
  } else if (cameraOverridePlayers.has(player.id)) {
    cameraOverridePlayers.delete(player.id);
    try {
      player.runCommandAsync("camera @s clear").catch(() => {});
    } catch {
      // 無視
    }
  }
}

function recordAttacker(target, attacker) {
  if (
    !target ||
    !attacker ||
    target.typeId !== "minecraft:player" ||
    attacker.typeId !== "minecraft:player" ||
    target.id === attacker.id
  ) {
    return;
  }
  lastAttackerMap.set(target.id, { attackerId: attacker.id, at: Date.now() });
}

function fullHealPlayer(player) {
  if (!player || !player.isValid()) return;
  try {
    const hp = player.getComponent("minecraft:health");
    if (hp) {
      if (typeof hp.resetToMaxValue === "function") {
        hp.resetToMaxValue();
        return;
      }
      if (typeof hp.effectiveMax === "number") {
        hp.setCurrentValue(hp.effectiveMax);
        return;
      }
    }
  } catch {
    // フォールバック
  }
  applyEffectSafe(player, "instant_health", 0.2, 10);
}

function formatHpSummary(curHp, maxHp) {
  const safeMax = Math.max(1, Math.round(maxHp));
  const safeCur = Math.max(0, Math.min(safeMax, curHp));
  const curHpInt = Math.round(safeCur * 10) / 10;
  const curHpText = Number.isInteger(curHpInt) ? String(curHpInt) : (Math.round(safeCur * 2) / 2).toFixed(1);
  const curHearts = (Math.round(safeCur) / 2).toFixed(1).replace(/\\.0$/, "");
  const maxHearts = (safeMax / 2).toFixed(1).replace(/\\.0$/, "");
  return {
    hearts: "♥ " + curHearts + "/" + maxHearts,
    hp: curHpText + "/" + safeMax + " HP",
  };
}

function applyDamageSafe(target, amount, attacker) {
  if (!target || !target.isValid() || isVfxEntity(target) || amount <= 0) return;
  interruptSneakHeal(target);
  interruptSneakHeal(attacker);
  recordAttacker(target, attacker);
  try {
    target.applyDamage(amount, {
      damagingEntity: attacker,
      cause: "entityAttack",
    });
  } catch {
    // 無視
  }
}

// PvPキル時：先にキルした側の残り体力（回復前）を記録して敗者へ通知し、勝者の体力を満タンにする！
world.afterEvents.entityDie.subscribe((ev) => {
  const victim = ev.deadEntity;
  if (!victim || victim.typeId !== "minecraft:player") return;

  sneakHoldStepsMap.delete(victim.id);
  // 死亡したらすべての役職タグを消去（リスポーン時にも確実に再解除）
  pendingClearRoleOnSpawn.add(victim.id);
  clearAllRoleTags(victim);
  let killer = null;
  const direct = ev.damageSource && ev.damageSource.damagingEntity;
  if (direct && direct.typeId === "minecraft:player" && direct.id !== victim.id && direct.isValid()) {
    killer = direct;
  } else {
    const rec = lastAttackerMap.get(victim.id);
    if (rec && Date.now() - rec.at <= 10000) {
      for (const p of world.getAllPlayers()) {
        if (p.id === rec.attackerId && p.id !== victim.id && p.isValid()) {
          killer = p;
          break;
        }
      }
    }
  }
  lastAttackerMap.delete(victim.id);
  if (!killer) return;

  // 1) 満タン回復の前に「相手の残り体力」を取得して保存！
  let hpInfo = { hearts: "♥ ?/?", hp: "?/? HP" };
  try {
    const killerHp = killer.getComponent("minecraft:health");
    if (killerHp && typeof killerHp.currentValue === "number" && typeof killerHp.effectiveMax === "number") {
      hpInfo = formatHpSummary(killerHp.currentValue, killerHp.effectiveMax);
    }
  } catch {
    // 無視
  }

  // 2) キルされた側へ相手の残り体力（回復前）をチャット＋リスポーン時アクションバーで通知！
  const victimNotice =
    "§c[キル情報] §f" + killer.name + " §7の残り体力（回復前）: §c§l" + hpInfo.hearts + " §7(" + hpInfo.hp + ")";
  pendingKillerHpNoticeMap.set(victim.id, { text: victimNotice, at: Date.now() });
  try {
    victim.sendMessage(victimNotice);
  } catch {
    // 無視
  }

  // 3) キルした側の体力を満タンに回復＆演出！
  fullHealPlayer(killer);
  const killerMsg =
    "§a§l[KILL] §f" + victim.name + " §aを撃破！ 体力が満タンに回復！（回復前: " + hpInfo.hearts + "）";
  actionBarHoldMap.set(killer.id, { text: killerMsg, until: Date.now() + 3000 });
  try {
    killer.sendMessage(killerMsg);
    killer.onScreenDisplay.setActionBar(killerMsg);
  } catch {
    // 無視
  }
  playSoundSafe(killer.dimension, "random.levelup", killer.location, 0.85, 1.2);
  for (let i = 0; i < 6; i++) {
    try {
      killer.dimension.spawnParticle("minecraft:heart_particle", {
        x: killer.location.x + (Math.random() - 0.5) * 1.1,
        y: killer.location.y + 1.2 + Math.random() * 0.8,
        z: killer.location.z + (Math.random() - 0.5) * 1.1,
      });
    } catch {
      // 無視
    }
  }
});

/**
 * 浮遊中・ジャンプ中でも技が空中へズレないよう、足元の地面Y座標を探します
 */
function findGroundY(dim, x, startY, z, maxDrop = 14) {
  const bx = Math.floor(x);
  const bz = Math.floor(z);
  const baseY = Math.floor(startY);
  try {
    for (let dy = 0; dy <= maxDrop; dy++) {
      const checkY = baseY - dy;
      const block = dim.getBlock({ x: bx, y: checkY, z: bz });
      if (block && !block.isAir && !block.isLiquid) {
        return checkY + 1;
      }
    }
  } catch {
    // 未読み込みチャンクや非対応時は発動時の高さを維持
  }
  return startY;
}

/**
 * 技アイテムを使用したときのメイン処理
 */
world.afterEvents.itemUse.subscribe((ev) => {
  const player = ev.source;
  const item = ev.itemStack;
  if (!player || player.typeId !== "minecraft:player" || !item) return;

  // 専用武器を右クリック → スキル・ウルトは発動せず、武器を振って前方範囲を攻撃！
  // ※左クリックでも通常どおり剣の近接攻撃＆追加効果が入ります。
  const weaponRole = WEAPON_ROLE_MAP[item.typeId];
  if (weaponRole) {
    performWeaponSwingAttack(player, weaponRole);
    return;
  }

  const cfg = ABILITY_CONFIG[item.typeId];
  if (!cfg) return; // このアドオンの技アイテム（巻物）でなければ無視

  // 1) すでにウルト待機モーション中なら二重発動を防ぐ
  if (castingPlayers.has(player.id)) {
    player.onScreenDisplay.setActionBar("§e技を詠唱中です…");
    return;
  }

  // 2) クールタイムチェック
  const now = Date.now();
  const cdKey = player.id + ":" + item.typeId;
  const readyAt = cooldownMap.get(cdKey) ?? 0;
  if (now < readyAt) {
    const remain = ((readyAt - now) / 1000).toFixed(1);
    player.onScreenDisplay.setActionBar("§7[" + cfg.displayName + "] クールタイム中: " + remain + "秒");
    return;
  }

  // クールタイム開始
  cooldownMap.set(cdKey, now + cfg.cooldownSec * 1000);

  // 発動時の基準座標・プレイヤーの正確な水平向き（yaw）を取得
  // ※浮遊するウルトやジャンプ中でも技が地上から出て敵へ確実に当たるよう、地面のY座標を記録します！
  const dim = player.dimension;
  let groundY = findGroundY(dim, player.location.x, player.location.y, player.location.z, 14);
  let origin = {
    x: player.location.x,
    y: groundY,
    z: player.location.z,
  };
  let aim = getPlayerForwardAndYaw(player);
  let yawDeg = aim.yawDeg;
  let forward = aim.forward;
  let right = aim.right;

  // 紫電の槍など「最初から離れて出るウルト」は、待機中も術者の前方に固定出現させる
  const detachedStart = cfg.isUlt && !cfg.followCasterDuringCharge && cfg.chargeOffsetForward > 0;
  if (detachedStart) {
    const detX = origin.x + forward.x * cfg.chargeOffsetForward;
    const detZ = origin.z + forward.z * cfg.chargeOffsetForward;
    origin = {
      x: detX,
      y: findGroundY(dim, detX, groundY + 2.0, detZ, 14),
      z: detZ,
    };
  }

  // 3) 3Dモデルエンティティを初期向き付きで召喚し、正確なyawで「正面(-Z)」を自分の向きへ固定！
  const vfxEntity = spawnVfxEntity(dim, cfg.entityId, origin, yawDeg);

  // ウルトはPvPで逃げ切られにくいよう発動待ち時間を少し短縮（0.6〜1.3秒に最適化）
  const chargeTicks = cfg.isUlt
    ? Math.max(12, Math.min(Math.round(cfg.castTimeSec * 20 * 0.72), 26))
    : Math.max(1, Math.round(cfg.castTimeSec * 20));
  const activeTicks = Math.max(1, Math.round(cfg.activeDurationSec * 20));

  // スキル・ウルト発動中はジャンプだけを無効化（安全タイマー付きで必ず解除！）
  lockPlayerJump(player, true, chargeTicks + activeTicks + 6);
  system.runTimeout(() => {
    if (player.isValid() && !castingPlayers.has(player.id)) {
      lockPlayerJump(player, false, 0);
      setThirdPersonCamera(player, false);
    }
  }, chargeTicks + activeTicks + 12);

  // 発動時の自分自身への反動（画面揺れ＆鈍足）を即適用！
  applySelfCastFeedback(player, cfg, false);

  // 自分自身の体術アニメーション＆属性効果音＆一部ウルト演出（浮遊／3人称カメラ）を再生！
  if (cfg.isUlt) {
    castingPlayers.add(player.id);
    playPlayerAnim(player, "animation.elemental_player." + cfg.element + "_ult_charge", 0.14);
    playElementSound(dim, cfg.element, "charge", origin, 1.0);
    const cine = ULT_CINEMATIC[cfg.element];
    if (cine) {
      if (cine.thirdPerson) {
        setThirdPersonCamera(player, true);
      }
      if (cine.levitateSec > 0) {
        applyEffectSafe(player, "levitation", cine.levitateSec, cine.levitateAmp);
        if (cine.safeFallSec > 0) {
          applyEffectSafe(player, "slow_falling", cine.safeFallSec, 0);
        }
      }
    }
    vfxEntity.triggerEvent("elemental:start_charge");
    player.onScreenDisplay.setActionBar(
      "§6§l≪ " + cfg.displayName + " ≫ §e" + cfg.mechanicLabel + " 準備中…"
    );
  } else {
    playPlayerAnim(player, "animation.elemental_player." + cfg.element + "_skill", 0.14);
    playElementSound(dim, cfg.element, "skillCast", origin, 1.0);
    player.onScreenDisplay.setActionBar("§f[" + cfg.displayName + "] §e" + cfg.mechanicLabel);
  }

  let tick = 0;
  let releaseEffectsDone = false;
  let finalBurstDone = false;
  let lastEruptStep = -1;
  let lastPulseStep = -1;

  // 各技の多段・往復・連鎖用トラッキング
  const hitEntityIds = new Set();
  const secondaryHitIds = new Set();
  const multiHitCounts = new Map();
  const lastHitTickMap = new Map();

  // 4) 毎ティック(0.05秒ごと)の進行ループ
  const runId = system.runInterval(() => {
    tick++;

    // スポーン直後の1〜2ティック目にも向きを再同期して、クライアント側で南を向くズレを防止
    if ((tick === 1 || tick === 2) && vfxEntity.isValid()) {
      alignVfxEntity(vfxEntity, origin, yawDeg);
    }

    // --- フェーズA: 待機モーション中（当たり判定はまだ発生しない） ---
    if (tick <= chargeTicks) {
      if (vfxEntity.isValid() && player.isValid() && (cfg.followCasterDuringCharge || cfg.isUlt)) {
        const pLoc = player.location;
        const pAim = getPlayerForwardAndYaw(player);
        // 浮遊して上昇しても高さ(Y)は地面に固定し、段差から降りた場合のみ低い地面へ合わせる！
        if (pLoc.y < groundY - 0.5) {
          groundY = findGroundY(dim, pLoc.x, pLoc.y, pLoc.z, 14);
        }
        yawDeg = pAim.yawDeg;
        forward = pAim.forward;
        right = pAim.right;
        if (cfg.followCasterDuringCharge) {
          origin = { x: pLoc.x, y: groundY, z: pLoc.z };
        } else {
          // 前方固定出現のウルトも、発射直前までプレイヤーの向きへ追従して狙いを合わせられる！
          const detX = pLoc.x + forward.x * cfg.chargeOffsetForward;
          const detZ = pLoc.z + forward.z * cfg.chargeOffsetForward;
          origin = {
            x: detX,
            y: findGroundY(dim, detX, Math.min(pLoc.y, groundY + 1.5) + 2.0, detZ, 14),
            z: detZ,
          };
        }
        alignVfxEntity(vfxEntity, origin, yawDeg);
      }
      if (tick === chargeTicks) {
        castingPlayers.delete(player.id);
        if (player.isValid()) {
          if (cfg.followCasterDuringCharge || cfg.isUlt) {
            const pLoc = player.location;
            groundY = findGroundY(dim, pLoc.x, Math.min(pLoc.y, groundY + 1.5), pLoc.z, 14);
            aim = getPlayerForwardAndYaw(player);
            yawDeg = aim.yawDeg;
            forward = aim.forward;
            right = aim.right;
            if (cfg.followCasterDuringCharge) {
              origin = {
                x: pLoc.x,
                y: groundY,
                z: pLoc.z,
              };
            } else {
              const detX = pLoc.x + forward.x * cfg.chargeOffsetForward;
              const detZ = pLoc.z + forward.z * cfg.chargeOffsetForward;
              origin = {
                x: detX,
                y: findGroundY(dim, detX, groundY + 2.0, detZ, 14),
                z: detZ,
              };
            }
          }
          if (cfg.isUlt) {
            playPlayerAnim(player, "animation.elemental_player." + cfg.element + "_ult_release", 0.16);
            playElementSound(dim, cfg.element, "ultRelease", origin, 1.0);
          }
          applySelfCastFeedback(player, cfg, true);
        }
        if (vfxEntity.isValid()) {
          alignVfxEntity(vfxEntity, origin, yawDeg);
          if (cfg.particleId && cfg.particleCount > 0) {
            for (let i = 0; i < cfg.particleCount; i++) {
              try {
                dim.spawnParticle(cfg.particleId, {
                  x: origin.x + forward.x * 1.4,
                  y: origin.y + 1.2,
                  z: origin.z + forward.z * 1.4,
                });
              } catch {
                // 無視
              }
            }
          }
          vfxEntity.triggerEvent("elemental:start_release");
        }
        player.onScreenDisplay.setActionBar("§f§l" + cfg.displayName + "！ §7(" + cfg.mechanicLabel + ")");
      }
      return;
    }

    // --- フェーズB: 各技固有の個性的なメカニクス実行 ---
    const activeStep = tick - chargeTicks;
    const progress = Math.min(1, activeStep / activeTicks);
    const eased = easeOutCubic(progress);
    const mech = cfg.mechanic;

    // 発動中も位置・向きを固定して3Dモデルが空中や横へズレるのを完全防止
    if (vfxEntity.isValid() && (activeStep === 1 || activeStep === 3 || activeStep % 4 === 0)) {
      alignVfxEntity(vfxEntity, origin, yawDeg);
    }

    // 発動開始時の術者自身への移動・バフ（1回のみ）
    if (!releaseEffectsDone && player.isValid()) {
      releaseEffectsDone = true;
      if (mech === "dash_cross") {
        // 火スキル：前方へ鋭く踏み込む
        applyImpulseSafe(player, forward.x, forward.z, 1.35, 0.16);
      } else if (mech === "tsunami_push") {
        // 水ウルト：波と一緒に攻める加速バフ
        applyEffectSafe(player, "speed", 3.5, 1);
      } else if (mech === "shield_ram") {
        // 土スキル：耐性II＋吸収シールドで鉄壁突進
        applyEffectSafe(player, "resistance", 2.5, 1);
        applyEffectSafe(player, "absorption", 3.0, 0);
      } else if (mech === "boomerang_return") {
        // 風スキル：軽快な跳躍＋加速
        applyEffectSafe(player, "speed", 2.5, 1);
        applyEffectSafe(player, "jump_boost", 2.5, 1);
      } else if (mech === "sand_blind_retreat") {
        // 砂スキル：撃った瞬間に後方へバックステップ離脱！
        applyImpulseSafe(player, -forward.x, -forward.z, 1.45, 0.34);
        applyEffectSafe(player, "speed", 2.2, 0);
      } else if (mech === "iron_crush") {
        // 鋼鉄ウルト：挟み潰し中は耐性IIIアーマー
        applyEffectSafe(player, "resistance", 2.5, 2);
      }
    }

    // 技ごとの基準位置計算
    const stationaryZone =
      mech === "caldera_zone" || mech === "sanctuary_cage" || mech === "iron_crush";
    let forwardDist = stationaryZone
      ? cfg.hitbox.offsetForward
      : cfg.hitbox.offsetForward + cfg.travelDistance * eased;

    if (mech === "boomerang_return") {
      // 行き(0..0.5)→帰り(0.5..1.0)で術者の元へ戻る！
      const arc = progress <= 0.5
        ? easeOutCubic(progress * 2)
        : 1 - easeInOutCubic((progress - 0.5) * 2);
      forwardDist = cfg.hitbox.offsetForward + cfg.travelDistance * arc;
    }

    const boxCenter = {
      x: origin.x + forward.x * forwardDist,
      y: origin.y + cfg.hitbox.centerY,
      z: origin.z + forward.z * forwardDist,
    };

    const getTargetsInBox = (center, hitbox, radiusPad = 1.5) => {
      // ウルトは動き回る相手にも当たりやすいよう判定をひと回り広げ、目の前の死角も補う！
      const effBox = cfg.isUlt
        ? {
            width: hitbox.width + 2.2,
            height: hitbox.height + 1.8,
            depth: hitbox.depth + 2.4,
          }
        : hitbox;
      const pad = cfg.isUlt ? radiusPad + 1.4 : radiusPad;
      const searchR = Math.max(effBox.width, effBox.depth, effBox.height) * 0.75 + pad;
      const resultMap = new Map();
      const list = dim.getEntities({
        location: center,
        maxDistance: searchR,
        excludeFamilies: ["elemental_vfx", "inanimate"],
        excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"],
      });
      for (const target of list) {
        if (!isValidCombatTarget(target, player.id)) continue;
        const tc = { x: target.location.x, y: target.location.y + 0.9, z: target.location.z };
        if (isInsideOrientedHitbox(tc, center, forward, right, effBox)) {
          resultMap.set(target.id, target);
        }
      }
      // 突進系ウルトの前半は、術者のすぐ目の前にいる相手が死角で抜けないよう近距離判定も追加！
      if (cfg.isUlt && !stationaryZone && mech !== "railgun_beam" && progress <= 0.4) {
        const closeCenter = {
          x: origin.x + forward.x * 1.4,
          y: origin.y + cfg.hitbox.centerY,
          z: origin.z + forward.z * 1.4,
        };
        const closeBox = {
          width: Math.max(4.6, effBox.width),
          height: effBox.height,
          depth: 4.2,
        };
        const closeList = dim.getEntities({
          location: closeCenter,
          maxDistance: Math.max(closeBox.width, closeBox.depth) * 0.8 + 1.2,
          excludeFamilies: ["elemental_vfx", "inanimate"],
          excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"],
        });
        for (const target of closeList) {
          if (!isValidCombatTarget(target, player.id) || resultMap.has(target.id)) continue;
          const tc = { x: target.location.x, y: target.location.y + 0.9, z: target.location.z };
          if (isInsideOrientedHitbox(tc, closeCenter, forward, right, closeBox)) {
            resultMap.set(target.id, target);
          }
        }
      }
      return Array.from(resultMap.values());
    };

    // ----- 1. 火・スキル：踏み込み突進＋2連X斬り・炎上 -----
    if (mech === "dash_cross") {
      const isCrossPhase = progress >= 0.38;
      const usedSet = isCrossPhase ? secondaryHitIds : hitEntityIds;
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (usedSet.has(target.id)) continue;
        usedSet.add(target.id);
        applyDamageSafe(target, isCrossPhase ? Math.ceil(cfg.damage * 1.2) : cfg.damage, player);
        applyBurnSafe(target, 4);
        applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * (isCrossPhase ? 1.15 : 0.6), cfg.knockbackV);
        playElementSound(dim, cfg.element, "hit", target.location, isCrossPhase ? 1.1 : 0.85);
      }
    }
    // ----- 2. 火・ウルト：螺旋3連続炎上＋終点爆発 -----
    else if (mech === "fire_helix_dragon") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        const hits = multiHitCounts.get(target.id) ?? 0;
        const lastTick = lastHitTickMap.get(target.id) ?? -99;
        if (hits >= 3 || activeStep - lastTick < 6) continue;
        multiHitCounts.set(target.id, hits + 1);
        lastHitTickMap.set(target.id, activeStep);
        applyDamageSafe(target, cfg.damage, player);
        applyBurnSafe(target, 6);
        applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 0.65, 0.32);
      }
      if (!finalBurstDone && progress >= 0.85) {
        finalBurstDone = true;
        playSoundSafe(dim, "random.explode", boxCenter, 0.9, 1.0);
        const blast = dim.getEntities({ location: boxCenter, maxDistance: 6.5, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of blast) {
          if (!isValidCombatTarget(t, player.id)) continue;
          applyDamageSafe(t, Math.max(4, Math.round(cfg.damage * 0.85)), player);
          applyBurnSafe(t, 5);
          applyImpulseSafe(t, t.location.x - boxCenter.x, t.location.z - boxCenter.z, 1.85, 0.68);
        }
      }
    }
    // ----- 3. 水・スキル：周囲から渦の中心へ引き寄せて凍結足止め -----
    else if (mech === "pull_freeze") {
      if (progress >= 0.25 && progress <= 0.72 && activeStep % 3 === 0) {
        const pullList = dim.getEntities({ location: boxCenter, maxDistance: 5.5, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of pullList) {
          if (!isValidCombatTarget(t, player.id)) continue;
          pullTowardPoint(t, boxCenter, 0.95, 0.1);
        }
      }
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        pullTowardPoint(target, boxCenter, 0.7, 0.45);
        applyEffectSafe(target, "slowness", 3.5, 3);
        applyEffectSafe(target, "mining_fatigue", 3.0, 1);
        playElementSound(dim, cfg.element, "hit", target.location, 1.0);
      }
    }
    // ----- 4. 水・ウルト：津波壁で最大3回連続押し流し -----
    else if (mech === "tsunami_push") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        const hits = multiHitCounts.get(target.id) ?? 0;
        const lastTick = lastHitTickMap.get(target.id) ?? -99;
        if (hits >= 3 || activeStep - lastTick < 7) continue;
        multiHitCounts.set(target.id, hits + 1);
        lastHitTickMap.set(target.id, activeStep);
        applyDamageSafe(target, cfg.damage, player);
        applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 0.9, 0.35);
        applyEffectSafe(target, "slowness", cfg.effectDurationSec, cfg.effectAmplifier);
      }
    }
    // ----- 5. 土・スキル：耐性シールド突進＋連続押し出し -----
    else if (mech === "shield_ram") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 1.25, 0.42);
        applyEffectSafe(target, "slowness", 2.0, 2);
        playSoundSafe(dim, "mob.irongolem.hit", target.location, 0.9, 0.7);
      }
    }
    // ----- 6. 土・ウルト：高高度打ち上げ＋全方位360°衝撃波 -----
    else if (mech === "meteor_slam") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        applyImpulseSafe(target, forward.x, forward.z, 1.2, 1.28);
        applyEffectSafe(target, "mining_fatigue", 4.0, 2);
        applyEffectSafe(target, "slowness", 3.0, 2);
      }
      if (!finalBurstDone && progress >= 0.35) {
        finalBurstDone = true;
        playSoundSafe(dim, "random.explode", boxCenter, 1.0, 0.65);
        const shock = dim.getEntities({ location: boxCenter, maxDistance: 7.5, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of shock) {
          if (!isValidCombatTarget(t, player.id)) continue;
          const dx = t.location.x - boxCenter.x;
          const dz = t.location.z - boxCenter.z;
          applyImpulseSafe(t, dx, dz, 2.1, 0.88);
          if (!hitEntityIds.has(t.id)) {
            hitEntityIds.add(t.id);
            applyDamageSafe(t, Math.round(cfg.damage * 0.55), player);
            applyEffectSafe(t, "slowness", 2.5, 1);
          }
        }
      }
    }
    // ----- 7. 風・スキル：行きと帰りの2回ヒット・往復ブーメラン -----
    else if (mech === "boomerang_return") {
      const returning = progress > 0.5;
      const usedSet = returning ? secondaryHitIds : hitEntityIds;
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (usedSet.has(target.id)) continue;
        usedSet.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        if (returning) {
          // 復路は術者側へ引き戻す！
          pullTowardPoint(target, player.location, 1.35, 0.45);
        } else {
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH, cfg.knockbackV);
        }
        playElementSound(dim, cfg.element, "hit", target.location, returning ? 1.1 : 0.9);
      }
    }
    // ----- 8. 風・ウルト：継続吸引＆空中浮遊ジャングル -----
    else if (mech === "cyclone_vortex") {
      if (activeStep % 4 === 0) {
        const swirlList = dim.getEntities({ location: boxCenter, maxDistance: 7.8, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of swirlList) {
          if (!isValidCombatTarget(t, player.id)) continue;
          pullTowardPoint(t, boxCenter, 0.9, 0.42);
        }
      }
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        const hits = multiHitCounts.get(target.id) ?? 0;
        const lastTick = lastHitTickMap.get(target.id) ?? -99;
        if (hits >= 3 || activeStep - lastTick < 9) continue;
        multiHitCounts.set(target.id, hits + 1);
        lastHitTickMap.set(target.id, activeStep);
        applyDamageSafe(target, cfg.damage, player);
        applyEffectSafe(target, "levitation", 1.8, 1);
        pullTowardPoint(target, boxCenter, 0.6, 0.55);
      }
    }
    // ----- 9. 雷・スキル：連鎖チェインライトニング（周囲2体へ跳躍） -----
    else if (mech === "chain_tesla") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        applyEffectSafe(target, "slowness", 1.6, 3);
        applyEffectSafe(target, "weakness", 2.0, 0);
        playSoundSafe(dim, "ambient.weather.thunder", target.location, 0.6, 1.5);
        // 周囲5.5m以内の敵へ最大2体チェイン連鎖！
        const chainTargets = dim.getEntities({ location: target.location, maxDistance: 5.5, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        let jumps = 0;
        for (const chained of chainTargets) {
          if (jumps >= 2) break;
          if (!isValidCombatTarget(chained, player.id) || chained.id === target.id || hitEntityIds.has(chained.id)) continue;
          jumps++;
          hitEntityIds.add(chained.id);
          applyDamageSafe(chained, Math.max(3, Math.round(cfg.damage * 0.7)), player);
          applyEffectSafe(chained, "slowness", 1.4, 3);
          applyEffectSafe(chained, "weakness", 1.6, 0);
          playSoundSafe(dim, "ambient.weather.thunder", chained.location, 0.55, 1.8);
        }
      }
    }
    // ----- 10. 雷・ウルト：直線19mを貫く幅広レールガン雷槍（0.25秒間判定して当てやすく！） -----
    else if (mech === "railgun_beam") {
      if (activeStep >= 1 && activeStep <= 5) {
        const beamCenter = {
          x: origin.x + forward.x * 8.5,
          y: origin.y + cfg.hitbox.centerY,
          z: origin.z + forward.z * 8.5,
        };
        const beamBox = {
          width: Math.max(4.4, cfg.hitbox.width + 2.2),
          height: Math.max(3.6, cfg.hitbox.height + 1.4),
          depth: 19.0,
        };
        if (activeStep === 1) {
          playSoundSafe(dim, "ambient.weather.thunder", beamCenter, 1.0, 0.9);
        }
        const railTargets = getTargetsInBox(beamCenter, beamBox, 2.2);
        for (const target of railTargets) {
          if (hitEntityIds.has(target.id)) continue;
          hitEntityIds.add(target.id);
          applyDamageSafe(target, cfg.damage, player);
          applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 1.15, 0.45);
          applyEffectSafe(target, "slowness", 2.0, 3);
          applyEffectSafe(target, "blindness", 1.0, 0);
        }
      }
    }
    // ----- 11. 溶岩・スキル：4段階の時間差連鎖噴火＋炎上 -----
    else if (mech === "erupt_line") {
      const stepIdx = Math.min(3, Math.floor(progress * 4));
      if (stepIdx > lastEruptStep) {
        lastEruptStep = stepIdx;
        const stepCenter = {
          x: origin.x + forward.x * (cfg.hitbox.offsetForward + stepIdx * (cfg.travelDistance / 3)),
          y: origin.y + cfg.hitbox.centerY,
          z: origin.z + forward.z * (cfg.hitbox.offsetForward + stepIdx * (cfg.travelDistance / 3)),
        };
        playSoundSafe(dim, "random.fizz", stepCenter, 0.85, 0.7);
        for (const target of getTargetsInBox(stepCenter, cfg.hitbox, 1.2)) {
          applyDamageSafe(target, cfg.damage, player);
          applyBurnSafe(target, 3);
          applyImpulseSafe(target, forward.x, forward.z, 0.65, 0.68);
        }
      }
    }
    // ----- 12. 溶岩・ウルト：火口持続4回脈動＋最後の大噴火 -----
    else if (mech === "caldera_zone") {
      const pulseIdx = Math.min(3, Math.floor(progress * 4));
      if (pulseIdx > lastPulseStep) {
        lastPulseStep = pulseIdx;
        playSoundSafe(dim, "random.fizz", boxCenter, 0.9, 0.6);
        for (const target of getTargetsInBox(boxCenter, cfg.hitbox, 1.5)) {
          applyDamageSafe(target, cfg.damage, player);
          applyBurnSafe(target, 4);
          applyImpulseSafe(target, 0, 0, 0, 0.35);
        }
      }
      if (!finalBurstDone && progress >= 0.88) {
        finalBurstDone = true;
        playSoundSafe(dim, "random.explode", boxCenter, 1.0, 0.75);
        for (const target of getTargetsInBox(boxCenter, { width: cfg.hitbox.width + 1.4, height: cfg.hitbox.height, depth: cfg.hitbox.depth + 1.4 }, 1.8)) {
          applyDamageSafe(target, Math.max(4, cfg.damage), player);
          applyBurnSafe(target, 5);
          applyImpulseSafe(target, target.location.x - boxCenter.x, target.location.z - boxCenter.z, 2.2, 0.92);
        }
      }
    }
    // ----- 13. 鋼鉄・スキル：ワイヤーで術者の目の前へ引き戻し -----
    else if (mech === "grapple_pull") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        const pullSpot = {
          x: player.location.x + forward.x * 1.6,
          y: player.location.y,
          z: player.location.z + forward.z * 1.6,
        };
        pullTowardPoint(target, pullSpot, 2.2, 0.32);
        applyEffectSafe(target, "slowness", 2.2, 2);
        playSoundSafe(dim, "random.anvil_use", target.location, 0.7, 1.4);
      }
    }
    // ----- 14. 鋼鉄・ウルト：左右の巨壁で中央へ挟み潰し＋重拘束 -----
    else if (mech === "iron_crush") {
      if (progress >= 0.15 && progress <= 0.6 && activeStep % 4 === 0) {
        for (const target of getTargetsInBox(boxCenter, cfg.hitbox, 1.5)) {
          // 中央ライン（forward軸）へ向かって横方向に挟み潰す
          const dx = target.location.x - boxCenter.x;
          const dz = target.location.z - boxCenter.z;
          const sideOffset = dx * right.x + dz * right.z;
          if (Math.abs(sideOffset) > 0.25) {
            const sign = sideOffset > 0 ? -1 : 1;
            applyImpulseSafe(target, right.x * sign, right.z * sign, 1.15, 0.12);
          }
        }
      }
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        applyEffectSafe(target, "slowness", 3.5, 3);
        applyEffectSafe(target, "weakness", 3.5, 1);
        playSoundSafe(dim, "random.anvil_land", boxCenter, 0.9, 0.8);
      }
    }
    // ----- 15. 血潮・スキル：吸血ドレイン（+3HP回復）＋衰弱 -----
    else if (mech === "lifesteal_tendril") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        applyEffectSafe(target, "wither", 3.0, 0);
        applyEffectSafe(target, "weakness", 3.0, 0);
        applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH * 0.65, 0.25);
        healEntityHp(player, 3);
        playSoundSafe(dim, "random.drink", player.location, 0.65, 1.4);
      }
    }
    // ----- 16. 血潮・ウルト：傀儡引き寄せ浮かせ＋大量吸血（+4HP/体） -----
    else if (mech === "blood_puppet") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        pullTowardPoint(target, boxCenter, 1.25, 0.72);
        applyEffectSafe(target, "wither", 4.0, 1);
        applyEffectSafe(target, "weakness", 4.0, 1);
        applyEffectSafe(target, "blindness", 2.5, 0);
        healEntityHp(player, 4);
        playSoundSafe(dim, "mob.wither.shoot", target.location, 0.7, 0.9);
      }
    }
    // ----- 17. 砂塵・スキル：後方離脱しながら盲目煙幕 -----
    else if (mech === "sand_blind_retreat") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        applyEffectSafe(target, "blindness", 3.5, 0);
        applyEffectSafe(target, "slowness", 2.0, 0);
        applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH, cfg.knockbackV);
        playElementSound(dim, cfg.element, "hit", target.location, 1.0);
      }
    }
    // ----- 18. 砂塵・ウルト：混乱旋回嵐（接線方向へ振り回す＋盲目・吐き気） -----
    else if (mech === "sandstorm_disorient") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        const hits = multiHitCounts.get(target.id) ?? 0;
        const lastTick = lastHitTickMap.get(target.id) ?? -99;
        if (hits >= 3 || activeStep - lastTick < 8) continue;
        multiHitCounts.set(target.id, hits + 1);
        lastHitTickMap.set(target.id, activeStep);
        applyDamageSafe(target, cfg.damage, player);
        applyEffectSafe(target, "blindness", 3.5, 0);
        applyEffectSafe(target, "nausea", 4.0, 0);
        // 中心からの接線方向へぐるぐる振り回す！
        const dx = target.location.x - boxCenter.x;
        const dz = target.location.z - boxCenter.z;
        applyImpulseSafe(target, -dz, dx, 1.35, 0.42);
      }
    }
    // ----- 19. 翠蔦・スキル：完全足止め（根縛＆ジャンプ封じ）＋毒＋自分再生 -----
    else if (mech === "root_snare") {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        applyEffectSafe(target, "poison", 3.5, 0);
        applyEffectSafe(target, "slowness", 2.2, 4);
        if (target.typeId === "minecraft:player") {
          lockPlayerJump(target, true, 30);
          system.runTimeout(() => {
            if (target.isValid() && !castingPlayers.has(target.id)) {
              lockPlayerJump(target, false, 0);
            }
          }, 30);
        }
        applyEffectSafe(player, "regeneration", 3.0, 1);
        playElementSound(dim, cfg.element, "hit", target.location, 1.0);
      }
    }
    // ----- 20. 翠蔦・ウルト：逃走阻止の巨根檻＋聖域大回復 -----
    else if (mech === "sanctuary_cage") {
      if (activeStep % 4 === 0) {
        const cageRadius = Math.max(2.2, cfg.hitbox.width * 0.5);
        const insideList = dim.getEntities({ location: boxCenter, maxDistance: cageRadius + 1.2, excludeFamilies: ["elemental_vfx", "inanimate"], excludeTypes: ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow"] });
        for (const t of insideList) {
          if (!isValidCombatTarget(t, player.id)) continue;
          const dist = Math.hypot(t.location.x - boxCenter.x, t.location.z - boxCenter.z);
          if (dist >= cageRadius * 0.65) {
            pullTowardPoint(t, boxCenter, 1.15, 0.12);
          }
        }
        if (player.isValid()) {
          const pDist = Math.hypot(player.location.x - boxCenter.x, player.location.z - boxCenter.z);
          if (pDist <= cageRadius + 3.2) {
            applyEffectSafe(player, "regeneration", 1.5, 2);
            applyEffectSafe(player, "resistance", 1.5, 0);
          }
        }
      }
      const pulseIdx = Math.min(3, Math.floor(progress * 4));
      if (pulseIdx > lastPulseStep) {
        lastPulseStep = pulseIdx;
        for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
          applyDamageSafe(target, cfg.damage, player);
          applyEffectSafe(target, "poison", 3.5, 1);
          applyEffectSafe(target, "slowness", 2.0, 2);
        }
      }
    }
    // ----- フォールバック（将来の追加技用） -----
    else {
      for (const target of getTargetsInBox(boxCenter, cfg.hitbox)) {
        if (hitEntityIds.has(target.id)) continue;
        hitEntityIds.add(target.id);
        applyDamageSafe(target, cfg.damage, player);
        applyImpulseSafe(target, forward.x, forward.z, cfg.knockbackH, cfg.knockbackV);
        applyEffectSafe(target, cfg.effectId, cfg.effectDurationSec, cfg.effectAmplifier);
      }
    }

    // 終了1ティック前からinstant_despawnで即消去し、最初のポーズが一瞬映り込むのを完全防止！
    if (activeStep >= activeTicks - 1) {
      system.clearRun(runId);
      castingPlayers.delete(player.id);
      lockPlayerJump(player, false, 0);
      setThirdPersonCamera(player, false);
      if (vfxEntity.isValid()) {
        try {
          vfxEntity.triggerEvent("elemental:despawn");
        } catch {
          // 非対応時は通常のremoveで消去
        }
        try {
          vfxEntity.remove();
        } catch {
          // 既に消去済みなら無視
        }
      }
    }
  }, 1);
});

// ワールド開始時のお知らせログ
world.afterEvents.worldInitialize.subscribe(() => {
  console.warn("[Elemental Craft PvP] ${ABILITIES.length}属性・${ABILITIES.length * 2}技の読み込みが完了しました！");
});
`;
}

export function buildLangFile(): string {
  const lines = [
    '## Elemental Craft PvP - 日本語テキスト',
    '## アイテム名・武器名・エンティティ名を自由に変更できます',
    '',
  ];
  for (const ab of ABILITIES) {
    lines.push(`item.${ab.weapon.itemId}.name=[${ab.styleJa}・武器] ${ab.weapon.nameJa}`);
    lines.push(`item.${ab.itemSkillId}.name=[${ab.styleJa}] ${ab.skill.nameJa}`);
    lines.push(`item.${ab.itemUltId}.name=[${ab.styleJa}・奥義] ${ab.ult.nameJa}`);
    lines.push(`entity.${ab.entitySkillId}.name=${ab.skill.nameJa}`);
    lines.push(`entity.${ab.entityUltId}.name=${ab.ult.nameJa}`);
  }
  return lines.join('\n');
}

export function buildReadmeGuide(): string {
  return `================================================================
Elemental Craft PvP（統合版アドオン） 改造ガイド
================================================================

【導入方法】
1. ダウンロードした .mcaddon ファイルをダブルクリック（またはスマホで開く）
2. マインクラフト統合版が起動し、自動でビヘイビアー＆リソースパックがインポートされます
3. 実験的機能（ホリデークリエイター機能など）は基本オン不要です（安定版 @minecraft/server 1.14.0 で動作します）。もし古いバージョンでスクリプトが動かない場合のみ「ベータ API（Beta APIs）」をオンにしてください
4. ワールド内でチャット欄に次のタグコマンドを入力すると役職に就けます：
${ABILITIES.map((ab) => `   /tag @s add ${ab.roleTag}   → ${ab.styleJa}・${ab.nameJa}（武器: ${ab.weapon.nameJa} / HP+${ab.bonusHpHearts * 2}）`).join('\n')}
   ※タグを付けるだけで武器・スキル・ウルトが自動配布され、HPが増加し、
     画面下にスキルとウルトのクールタイムが常時表示されます！

【全アイテム一括取得コマンド】
   /function give_all

【役職切り替えコマンド】
${ABILITIES.map((ab) => `   /function role_${ab.roleTag}`).join('\n')}

【改造しやすいファイル構成】
■ ElementalPvP_BP（ビヘイビアーパック / 能力と当たり判定）
  - scripts/main.js
      → ROLE_CONFIG（役職タグ・HP増加・専用武器効果）と
        ABILITY_CONFIG（技威力・画面揺れ・自分への鈍足・当たり判定）を日本語コメント付きで集約。
  - items/*.json
      → 専用武器${ABILITIES.length}種＋技アイテム（巻物）${ABILITIES.length * 2}種の定義。
  - entities/*.json
      → 技の3Dモデルエンティティのcollision_box定義。

■ ElementalPvP_RP（リソースパック / 3Dモデルとテクスチャ）
  - models/entity/*.geo.json
      → 技＆専用3D武器モデルの立方体（Cube）とボーン座標。Blockbenchでそのまま開いて編集可能！
  - attachables/*.json
      → プレイヤーの右手に持たせる専用3D武器のアタッチャブル定義。
  - animations/*.animation.json
      → スキル・ウルト待機・ウルト発動・専用武器の振りかぶりスイングアニメーション。
  - textures/entity/*.png
      → 64x64ドットのテクスチャ画像（左上:メイン / 右上:サブ / 左下:発光芯 / 右下:暗部）。
  - texts/ja_JP.lang
      → ゲーム内の技名・アイテム名。

【このアドオンの設計ポイント】
・全10属性・20技に固有の挙動（突進連撃・引き寄せ・往復ブーメラン・連鎖雷・長距離レールガン・吸血回復・後方バックステップ・根縛・聖域檻など）を実装
・パーティクルを大量に使わず、滑らかな3Dモデルのアニメーションで派手さを演出
・専用武器は左クリック＝通常攻撃、右クリック＝固有モーションの振り攻撃（スキル・奥義は各巻物アイテムで発動）
・技終了時は scale:[0,0,0] 保持と instant_despawn で残像・初期モデルの一瞬表示を完全防止
・すべてのウルトに1.5〜2.1秒の個性的な待機モーションがあり、何の技か事前に視認可能
・3Dモデルとスクリプト側のOBB当たり判定を完全同期
`;
}

export function buildManifestBp(): string {
  return JSON.stringify(
    {
      format_version: 2,
      header: {
        name: 'Elemental Craft PvP [BP]',
        description: `アバター元素モチーフの${ABILITIES.length}属性PvP能力（日本語コメント付き・改造しやすい設計）`,
        uuid: UUIDS.bpHeader,
        version: [1, 0, 0],
        min_engine_version: [1, 20, 80],
      },
      modules: [
        {
          type: 'data',
          uuid: UUIDS.bpDataModule,
          version: [1, 0, 0],
        },
        {
          type: 'script',
          language: 'javascript',
          uuid: UUIDS.bpScriptModule,
          version: [1, 0, 0],
          entry: 'scripts/main.js',
        },
      ],
      dependencies: [
        {
          uuid: UUIDS.rpHeader,
          version: [1, 0, 0],
        },
        {
          module_name: '@minecraft/server',
          version: '1.14.0',
        },
      ],
    },
    null,
    2
  );
}

export function buildManifestRp(): string {
  return JSON.stringify(
    {
      format_version: 2,
      header: {
        name: 'Elemental Craft PvP [RP / テクスチャ]',
        description: `${ABILITIES.length}属性の3Dモデル・滑らかなアニメーション・独自ピクセルテクスチャパック`,
        uuid: UUIDS.rpHeader,
        version: [1, 0, 0],
        min_engine_version: [1, 20, 80],
      },
      modules: [
        {
          type: 'resources',
          uuid: UUIDS.rpModule,
          version: [1, 0, 0],
        },
      ],
    },
    null,
    2
  );
}

function populateBehaviorPack(folder: JSZip, paramsMap: AbilityParamsMap, iconBytes: Uint8Array) {
  folder.file('manifest.json', buildManifestBp());
  folder.file('pack_icon.png', iconBytes);
  folder.file('scripts/main.js', buildMainScriptJs(paramsMap));
  folder.file('README_改造ガイド.txt', buildReadmeGuide());

  const giveLines: string[] = [];

  for (const ab of ABILITIES) {
    const p = paramsMap[ab.id];
    const skillIcon = `elemental_${ab.id}_skill`;
    const ultIcon = `elemental_${ab.id}_ult`;

    folder.file(
      `items/${ab.id}_weapon.json`,
      buildWeaponItemJson(
        ab.weapon.itemId,
        ab.weapon.iconName,
        `[${ab.styleJa}・武器] ${ab.weapon.nameJa}`,
        p.weaponDamage,
        p.weaponSwingCooldownSec
      )
    );
    folder.file(
      `items/${ab.id}_skill.json`,
      buildBehaviorItemJson(ab.itemSkillId, skillIcon, `[${ab.styleJa}] ${ab.skill.nameJa}`)
    );
    folder.file(
      `items/${ab.id}_ult.json`,
      buildBehaviorItemJson(ab.itemUltId, ultIcon, `[${ab.styleJa}・奥義] ${ab.ult.nameJa}`)
    );

    folder.file(
      `entities/${ab.id}_skill.json`,
      buildBehaviorEntityJson(ab.entitySkillId, p.skill.hitboxWidth, p.skill.hitboxHeight, false)
    );
    folder.file(
      `entities/${ab.id}_ult.json`,
      buildBehaviorEntityJson(ab.entityUltId, p.ult.hitboxWidth, p.ult.hitboxHeight, true)
    );

    // Role switch helper function (strips other role tags & adds this role tag)
    const removeLines = ABILITIES.filter((other) => other.id !== ab.id).map(
      (other) => `tag @s remove ${other.roleTag}`
    );
    folder.file(
      `functions/role_${ab.roleTag}.mcfunction`,
      [...removeLines, `tag @s add ${ab.roleTag}`].join('\n') + '\n'
    );

    giveLines.push(`give @s ${ab.weapon.itemId}`);
    giveLines.push(`give @s ${ab.itemSkillId}`);
    giveLines.push(`give @s ${ab.itemUltId}`);
  }

  folder.file('functions/give_all.mcfunction', giveLines.join('\n') + '\n');
}

async function populateResourcePack(
  folder: JSZip,
  paramsMap: AbilityParamsMap,
  iconBytes: Uint8Array,
  weaponMode: WeaponExportMode = '3d'
) {
  folder.file('manifest.json', buildManifestRp());
  folder.file('pack_icon.png', iconBytes);
  folder.file('texts/ja_JP.lang', buildLangFile());
  folder.file('texts/languages.json', JSON.stringify(['ja_JP'], null, 2));

  const itemTextureData: Record<string, { textures: string }> = {};

  for (const ab of ABILITIES) {
    const p = paramsMap[ab.id];

    // 3D Geometry files (.geo.json)
    folder.file(
      `models/entity/elemental_${ab.id}_skill.geo.json`,
      buildGeometryJson(`geometry.elemental_${ab.id}_skill`, ab.skillBones)
    );
    folder.file(
      `models/entity/elemental_${ab.id}_ult.geo.json`,
      buildGeometryJson(`geometry.elemental_${ab.id}_ult`, ab.ultBones)
    );

    // Smooth Animations (.animation.json)
    folder.file(
      `animations/elemental_${ab.id}.animation.json`,
      buildAnimationJson(ab, p)
    );

    // Animation Controllers
    folder.file(
      `animation_controllers/elemental_${ab.id}_skill.animation_controller.json`,
      buildAnimationControllerJson(ab, false)
    );
    folder.file(
      `animation_controllers/elemental_${ab.id}_ult.animation_controller.json`,
      buildAnimationControllerJson(ab, true)
    );

    // Render Controllers
    folder.file(
      `render_controllers/elemental_${ab.id}_skill.render_controller.json`,
      buildRenderControllerJson(ab, false)
    );
    folder.file(
      `render_controllers/elemental_${ab.id}_ult.render_controller.json`,
      buildRenderControllerJson(ab, true)
    );

    // Client Entity JSONs
    folder.file(
      `entity/${ab.id}_skill.entity.json`,
      buildClientEntityJson(ab, false)
    );
    folder.file(
      `entity/${ab.id}_ult.entity.json`,
      buildClientEntityJson(ab, true)
    );

    // 3D Signature Weapon Attachable (skipped in vanilla_hand mode for pure 2D sword left-click swing)
    if (weaponMode === '3d') {
      folder.file(
        `models/entity/elemental_${ab.id}_weapon.geo.json`,
        buildWeaponGeometryJson(ab)
      );
      folder.file(
        `animations/elemental_${ab.id}_weapon.animation.json`,
        buildWeaponAnimationJson(ab, p)
      );
      folder.file(
        `animation_controllers/elemental_${ab.id}_weapon.animation_controller.json`,
        buildWeaponAnimationControllerJson(ab)
      );
      folder.file(
        `render_controllers/elemental_${ab.id}_weapon.render_controller.json`,
        buildWeaponRenderControllerJson(ab)
      );
      folder.file(
        `attachables/${ab.id}_weapon.json`,
        buildWeaponAttachableJson(ab)
      );
    }

    // Procedural Minecraft PNG entity atlas texture (64x64)
    const entityBytes = await canvasToPngBytes(createEntityTextureCanvas(ab));
    folder.file(`textures/entity/elemental_${ab.id}.png`, entityBytes);

    // Procedural 16x16 weapon & item scroll textures
    const weaponIconBytes = await canvasToPngBytes(createWeaponIconCanvas(ab));
    const skillIconBytes = await canvasToPngBytes(createItemIconCanvas(ab, false));
    const ultIconBytes = await canvasToPngBytes(createItemIconCanvas(ab, true));
    folder.file(`textures/items/${ab.weapon.iconName}.png`, weaponIconBytes);
    folder.file(`textures/items/elemental_${ab.id}_skill.png`, skillIconBytes);
    folder.file(`textures/items/elemental_${ab.id}_ult.png`, ultIconBytes);

    itemTextureData[ab.weapon.iconName] = {
      textures: `textures/items/${ab.weapon.iconName}`,
    };
    itemTextureData[`elemental_${ab.id}_skill`] = {
      textures: `textures/items/elemental_${ab.id}_skill`,
    };
    itemTextureData[`elemental_${ab.id}_ult`] = {
      textures: `textures/items/elemental_${ab.id}_ult`,
    };
  }

  folder.file(
    'animations/elemental_player.animation.json',
    buildPlayerAnimationsJson(paramsMap)
  );

  folder.file(
    'textures/item_texture.json',
    JSON.stringify(
      {
        resource_pack_name: 'Elemental Craft PvP',
        texture_name: 'atlas.items',
        texture_data: itemTextureData,
      },
      null,
      2
    )
  );
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2500);
}

export async function downloadMcAddon(
  paramsMap: AbilityParamsMap,
  weaponMode: WeaponExportMode = '3d'
): Promise<void> {
  const iconBytes = await canvasToPngBytes(createPackIconCanvas());
  const root = new JSZip();
  const bpFolder = root.folder('ElementalPvP_BP')!;
  const rpFolder = root.folder('ElementalPvP_RP')!;

  populateBehaviorPack(bpFolder, paramsMap, iconBytes);
  await populateResourcePack(rpFolder, paramsMap, iconBytes, weaponMode);

  const blob = await root.generateAsync({ type: 'blob' });
  triggerBlobDownload(blob, 'ElementalCraft_PvP.mcaddon');
}

export async function downloadBehaviorPack(paramsMap: AbilityParamsMap): Promise<void> {
  const iconBytes = await canvasToPngBytes(createPackIconCanvas());
  const bpZip = new JSZip();
  populateBehaviorPack(bpZip, paramsMap, iconBytes);
  const blob = await bpZip.generateAsync({ type: 'blob' });
  triggerBlobDownload(blob, 'ElementalCraft_BP.mcpack');
}

export async function downloadResourcePack(
  paramsMap: AbilityParamsMap,
  weaponMode: WeaponExportMode = '3d'
): Promise<void> {
  const iconBytes = await canvasToPngBytes(createPackIconCanvas());
  const rpZip = new JSZip();
  await populateResourcePack(rpZip, paramsMap, iconBytes, weaponMode);
  const blob = await rpZip.generateAsync({ type: 'blob' });
  triggerBlobDownload(blob, 'ElementalCraft_RP_Texture.mcpack');
}

export function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  triggerBlobDownload(blob, filename);
}
