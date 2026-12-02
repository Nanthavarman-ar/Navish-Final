import { supabase } from '../../supabase/client';

export interface FinalizeModelUploadParams {
  // Exactly one of these two - filePath for a file uploaded directly to Supabase
  // Storage, r2Key for one uploaded via uploadFileToR2 (components/utils/r2ModelUpload.ts)
  // instead. In practice only the r2Key path is actually used (admin/UploadPage.tsx) -
  // the Supabase Storage direct-upload path this was originally paired with
  // (uploadFileDirectToStorage) was never wired up to any caller and has been removed.
  filePath?: string;
  r2Key?: string;
  fileName: string;
  fileSize: number;
  format: string;
  thumbnailPath?: string;
  thumbnailR2Key?: string;
  // Bytes of the thumbnail, recorded on the model so deleting it can remove the object and
  // the admin Storage tab can count it (see server/index.tsx's deleteModelAssets).
  thumbnailSize?: number;
  title: string;
  description: string;
  tags: string;
  assignedClients: string[];
}

/**
 * Registers the model record for a file already uploaded to storage, by calling the
 * Edge Function's lightweight finalize endpoint (a small JSON request - no file bytes)
 * rather than /upload-model, which still expects to receive the whole file itself.
 */
export async function finalizeModelUpload(functionsBaseUrl: string, params: FinalizeModelUploadParams): Promise<any> {
  const { data: { session } } = await supabase.auth.getSession();
  const accessToken = session?.access_token;
  if (!accessToken) {
    throw new Error('Authentication required');
  }

  const response = await fetch(`${functionsBaseUrl}/finalize-model-upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify(params)
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data?.error || 'Failed to finalize model upload');
  }
  return data;
}

/**
 * Fires the (best-effort, async) server-side KTX2 re-encode for a just-finalized model.
 * The Edge Function queues it and returns immediately - the actual encode happens later,
 * out of band, on the Node/Railway worker (see server/server.js's /optimize-ktx2 and
 * modelOptimizer.ts's own comment on why KTX2 needs a native encoder, not a browser one).
 * Deliberately never thrown to the caller: this is a quality upgrade on top of the WebP
 * version that already uploaded successfully, never a reason the upload itself should read
 * as failed. Callers should fire this without awaiting it inline with the rest of the
 * upload flow.
 */
export async function queueKtx2Optimize(functionsBaseUrl: string, modelId: string, r2Key: string): Promise<void> {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const accessToken = session?.access_token;
    if (!accessToken) return;

    await fetch(`${functionsBaseUrl}/queue-ktx2-optimize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`
      },
      body: JSON.stringify({ modelId, r2Key })
    });
  } catch (error) {
    console.warn('Failed to queue KTX2 optimization (non-fatal - model still works on WebP):', error);
  }
}
