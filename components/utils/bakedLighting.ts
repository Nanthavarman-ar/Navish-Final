import { AbstractMesh, Color3, PBRMaterial, VertexBuffer } from '@babylonjs/core';

// Helpers for "Baked Lighting Mode" - models whose lighting was baked into textures
// (typically a Blender/Cycles bake, see scripts/blender/02_BAKE_FINAL_BABYLON_STATIC_FAST_v8.py)
// and therefore must be shown as-is instead of being lit a second time by this app.
//
// Three bake formats are recognised:
//  1. LIGHT-ONLY BAKE (v8 default) - the original textured material is kept and the
//     light-only image rides in the glTF emissiveTexture on its own UV set (TEXCOORD_1).
//     glTF has no lightmap slot, so it is converted here into a real lightmap: the
//     material becomes unlit and the PBR shader multiplies base colour * lightmap.
//     The texture keeps its full resolution, so it stays sharp (not blurry / toy-like).
//  2. KHR_materials_unlit (v4-v8 combined bake) - Babylon sets PBRMaterial.unlit = true.
//  3. Very old bakes: baked image in the EMISSIVE slot (baseColor black, emissiveTexture
//     set, "__BABYLON_BAKED" material name, no texCoord).

const BAKED_MATERIAL_NAME = /__BABYLON_BAKED/i;
const NEAR_BLACK_ALBEDO_SUM = 0.03;

export interface BakedDetectionResult {
  /** Materials the file itself marks unlit (KHR_materials_unlit). */
  authoredUnlitCount: number;
  /** Light-only bakes: original texture + light map on UV2 (emissiveTexture). */
  lightmapBakedCount: number;
  /** Materials recognised as older-script bakes (emissive-only, "__BABYLON_BAKED"). */
  legacyBakedCount: number;
  /** True when any material in the loaded meshes is an authored or legacy bake. */
  bakedFound: boolean;
}

function isNearBlackAlbedo(material: PBRMaterial): boolean {
  const c = material.albedoColor;
  return !!c && c.r + c.g + c.b < NEAR_BLACK_ALBEDO_SUM;
}

/**
 * Light-only bake (v8, BABYLON_BAKE_LIGHT_ONLY): "__BABYLON_BAKED" material name,
 * NOT unlit, light-only image in emissiveTexture sampled on TEXCOORD_1, and the mesh
 * actually carries that second UV set.
 */
export function isLightmapBakedMaterial(mesh: AbstractMesh, material: PBRMaterial): boolean {
  if (material.unlit) return false;
  if (!BAKED_MATERIAL_NAME.test(material.name)) return false;
  const emissive = material.emissiveTexture;
  if (!emissive) return false;
  return emissive.coordinatesIndex === 1 && mesh.isVerticesDataPresent(VertexBuffer.UV2Kind);
}

/**
 * Legacy (pre-v4) bake: baked image in the EMISSIVE slot, no albedo texture, black
 * albedo, and the script's material-name suffix. Requires the name suffix so an ordinary
 * emissive-only material (a lamp, a screen) is never mistaken for a bake.
 */
export function isLegacyBakedMaterial(material: PBRMaterial): boolean {
  if (material.unlit) return false;
  if (!material.emissiveTexture) return false;
  if (material.albedoTexture) return false;
  return BAKED_MATERIAL_NAME.test(material.name) && isNearBlackAlbedo(material);
}

/**
 * Records, per material, whether the FILE says it's a bake (metadata.authoredUnlit /
 * metadata.lightmapBaked / metadata.legacyBaked) so toggling Baked Lighting Mode off
 * later can restore each material to what the file itself authored rather than
 * force-lighting a bake.
 */
export function detectBakedMaterials(meshes: AbstractMesh[]): BakedDetectionResult {
  const seen = new Set<PBRMaterial>();
  let authoredUnlitCount = 0;
  let lightmapBakedCount = 0;
  let legacyBakedCount = 0;

  for (const mesh of meshes) {
    const material = mesh.material;
    if (!(material instanceof PBRMaterial)) continue;

    if (seen.has(material)) continue;
    seen.add(material);

    const metadata: Record<string, unknown> = { ...(material.metadata || {}) };

    if (material.unlit) {
      metadata.authoredUnlit = true;
      authoredUnlitCount++;
    } else if (isLightmapBakedMaterial(mesh, material)) {
      // Light-only bake: emissiveTexture is the light map, not a glow. Move it into
      // the lightmap slot so the PBR shader computes baseColour * lightmap, unlit.
      metadata.authoredUnlit = true;
      metadata.lightmapBaked = true;
      material.unlit = true;

      const lightmap = material.emissiveTexture;
      material.emissiveTexture = null;
      material.emissiveColor = Color3.Black();
      if (lightmap) {
        lightmap.coordinatesIndex = 1; // TEXCOORD_1 = the Lightmap UV
        lightmap.gammaSpace = true; // the PNG holds sRGB-encoded light
        material.lightmapTexture = lightmap;
        material.useLightmapAsShadowmap = true; // multiply, do not add
      }
      lightmapBakedCount++;
    } else if (isLegacyBakedMaterial(material)) {
      metadata.authoredUnlit = true;
      metadata.legacyBaked = true;
      material.unlit = true;
      legacyBakedCount++;

      const emissive = material.emissiveTexture as { coordinatesIndex?: number } | null;
      if (emissive && emissive.coordinatesIndex === 0 && mesh.isVerticesDataPresent(VertexBuffer.UV2Kind)) {
        emissive.coordinatesIndex = 1;
      }
    } else {
      metadata.authoredUnlit = false;
    }

    material.metadata = metadata;
  }

  return {
    authoredUnlitCount,
    lightmapBakedCount,
    legacyBakedCount,
    bakedFound: authoredUnlitCount + lightmapBakedCount + legacyBakedCount > 0,
  };
}

/**
 * material.unlit = mode || what the file authored. PBRMaterial only (the glTF loader always
 * creates PBRMaterial for imported models). Safe to call repeatedly and on any mesh list.
 */
export function applyBakedLightingState(meshes: readonly AbstractMesh[], mode: boolean): void {
  const done = new Set<PBRMaterial>();

  for (const mesh of meshes) {
    const material = mesh.material;
    if (!(material instanceof PBRMaterial) || done.has(material)) continue;
    done.add(material);

    material.unlit = mode || !!material.metadata?.authoredUnlit;
  }
}
