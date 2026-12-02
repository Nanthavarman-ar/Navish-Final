import type { SavedSwatchMarker } from './sceneEditsPersistence';

/**
 * Bridge between BabylonWorkspace's undo/redo history and the two features whose edits
 * live outside the mesh list: annotations (behind the annotations API) and material
 * swatch markers (inside the model's scene-edits `features.swatches` list).
 *
 * Those panels own the payloads and the authenticated requests, so instead of the
 * workspace duplicating that logic (and its auth handling) it keeps an entry per change
 * and replays it through the operations each panel registers while it is mounted:
 *
 *   panel mounts  -> registerXHistoryOps({ remove, restore })
 *   user edits    -> panel dispatches naviz:xHistory  -> workspace pushes an undo entry
 *   undo / redo   -> workspace calls remove() / restore() -> panel persists + updates state
 *   panel unmounts-> registration is removed (undo then says why it cannot replay it)
 *
 * Both panels are kept mounted for the whole time a model is open (see the comments on
 * their call sites in uiSegments.tsx), so this is available whenever there is history.
 */

export interface AnnotationRecord {
  id: string;
  text: string;
  position: { x: number; y: number; z: number };
  authorId?: string;
  authorName?: string;
  createdAt: string;
}

export interface AnnotationHistoryOps {
  /** Deletes a note (server + panel list). Resolves false when it could not be removed. */
  remove(id: string): Promise<boolean>;
  /**
   * Puts a deleted note back.
   *
   * The server restores the copy it archived when the note was deleted, so the note keeps its
   * original id, author and createdAt (see the annotations DELETE/POST routes in
   * server/index.tsx). Only if that archive is gone does it fall back to creating a fresh
   * note, which then comes back with a new id and the current timestamp.
   */
  restore(record: AnnotationRecord): Promise<AnnotationRecord | null>;
}

export interface SwatchHistoryOps {
  /** Removes one marker. Resolves false when the save failed. */
  remove(id: string): Promise<boolean>;
  /** Puts a removed marker back, keeping its original id and options. */
  restore(marker: SavedSwatchMarker): Promise<boolean>;
}

let annotationOps: AnnotationHistoryOps | null = null;
let swatchOps: SwatchHistoryOps | null = null;

export function registerAnnotationHistoryOps(ops: AnnotationHistoryOps): () => void {
  annotationOps = ops;
  return () => {
    if (annotationOps === ops) annotationOps = null;
  };
}

export function getAnnotationHistoryOps(): AnnotationHistoryOps | null {
  return annotationOps;
}

export function registerSwatchHistoryOps(ops: SwatchHistoryOps): () => void {
  swatchOps = ops;
  return () => {
    if (swatchOps === ops) swatchOps = null;
  };
}

export function getSwatchHistoryOps(): SwatchHistoryOps | null {
  return swatchOps;
}
