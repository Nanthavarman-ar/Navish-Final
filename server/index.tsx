import { Hono } from 'npm:hono'
import { cors } from 'npm:hono/cors'
import { logger } from 'npm:hono/logger'
import { csrf } from 'npm:hono/csrf'
import { createClient } from 'npm:@supabase/supabase-js'
import { S3Client, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand, DeleteObjectCommand } from 'npm:@aws-sdk/client-s3'
import { getSignedUrl } from 'npm:@aws-sdk/s3-request-presigner'
import * as kv from './kv_store.tsx'
import { getIoTService } from './iot_service.tsx'

const app = new Hono()

// Middleware
app.use('*', cors())
app.use('*', logger(console.log))
const csrfMiddleware = csrf()
app.use('*', async (c, next) => {
  const method = c.req.method.toUpperCase();
  const hasBearerToken = Boolean(c.req.header('authorization'));
  const isSignupPath = c.req.path === '/make-server-cf230d31/signup';
  const isResolveLoginPath = c.req.path === '/make-server-cf230d31/resolve-login';
  // Called by the Node/Railway KTX2 worker (server/server.js), not a browser - it has no
  // Supabase session/bearer token to carry, so it needs the same CSRF exemption
  // billing/webhook already gets for the same reason (a real server-to-server call, not a
  // cross-site browser request CSRF protection is meant to guard against). Auth for this
  // path is the x-internal-secret check inside the handler itself, not CSRF/session state.
  const isKtx2ReadyCallback = /^\/make-server-cf230d31\/models\/[^/]+\/ktx2-ready$/.test(c.req.path);
  if (
    method === 'OPTIONS' ||
    hasBearerToken ||
    isSignupPath ||
    isResolveLoginPath ||
    isKtx2ReadyCallback ||
    c.req.path === '/make-server-cf230d31/billing/webhook'
  ) {
    await next()
    return
  }
  return csrfMiddleware(c, next)
})

// Initialize Supabase client
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
)

// Helper function to verify admin access
async function verifyAdmin(request: Request) {
  const accessToken = request.headers.get('Authorization')?.split(' ')[1];
  if (!accessToken) {
    return { error: 'No authorization token provided', user: null };
  }
  
  const { data: { user }, error } = await supabase.auth.getUser(accessToken);
  if (error || !user) {
    return { error: 'Invalid token', user: null };
  }
  
  // Check if user is admin from metadata or a dedicated table
  const userRole = user.user_metadata?.role || 'client';
  if (userRole !== 'admin') {
    return { error: 'Admin access required', user: null };
  }
  
  return { error: null, user };
}

// Helper function to verify any authenticated user
async function verifyUser(request: Request) {
  const accessToken = request.headers.get('Authorization')?.split(' ')[1];
  if (!accessToken) {
    return { error: 'No authorization token provided', user: null };
  }
  
  const { data: { user }, error } = await supabase.auth.getUser(accessToken);
  if (error || !user) {
    return { error: 'Invalid token', user: null };
  }
  
  return { error: null, user };
}

// Verifies a request came from the Node/Railway KTX2 worker (server/server.js), not a
// browser - a shared secret (never exposed to any client), not a Supabase user token, since
// there's no logged-in user on that side of the call. Deno's crypto.subtle doesn't have a
// direct timingSafeEqual equivalent, so this does the constant-time comparison itself
// (XOR every byte, OR the results together, compare once at the end) rather than an early-
// return loop, for the same reason server.js's own Node-side check uses
// crypto.timingSafeEqual - a byte-by-byte early exit leaks how many leading bytes matched
// via response timing.
function verifyInternalSecret(request: Request): boolean {
  const expected = Deno.env.get('INTERNAL_WORKER_SECRET');
  const provided = request.headers.get('x-internal-secret');
  if (!expected || !provided || expected.length !== provided.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  }
  return diff === 0;
}

// Helper function to sanitize input
function sanitizeInput(input: string): string {
  return input.replace(/[<>"'&]/g, (match) => {
    const entities: { [key: string]: string } = {
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#x27;',
      '&': '&amp;'
    };
    return entities[match] || match;
  });
}

// Helper function to log audit events
async function logAuditEvent(userId: string, username: string, action: string, target: string, details: string, ipAddress: string, userAgent: string) {
  try {
    const auditEvent = {
      user_id: sanitizeInput(userId),
      username: sanitizeInput(username),
      action: sanitizeInput(action),
      target: sanitizeInput(target),
      details: sanitizeInput(details),
      ip_address: sanitizeInput(ipAddress),
      user_agent: sanitizeInput(userAgent),
      timestamp: new Date().toISOString(),
      severity: action.includes('DELETE') ? 'warning' : action.includes('FAIL') ? 'error' : 'info'
    };
    
    await kv.set(`audit_log:${Date.now()}:${userId}`, auditEvent);
    console.log('Audit event logged:', auditEvent);
  } catch (error) {
    console.error('Failed to log audit event:', error);
  }
}

// Initialize storage buckets on startup
async function initializeStorage() {
  try {
    const bucketName = 'make-cf230d31-models';
    const { data: buckets } = await supabase.storage.listBuckets();
    const bucketExists = buckets?.some(bucket => bucket.name === bucketName);
    
    if (!bucketExists) {
      const { error } = await supabase.storage.createBucket(bucketName, { public: false });
      if (error) {
        console.error('Error creating storage bucket:', error);
      } else {
        console.log('Storage bucket created successfully');
      }
    }
  } catch (error) {
    console.error('Error initializing storage:', error);
  }
}

// Initialize on startup
initializeStorage();

type PlanDuration = 'hourly' | 'daily' | 'monthly' | 'unlimited'
type PlanTier = 'silver' | 'gold' | 'platinum'

interface ServerSubscription {
  planId: string
  tier: PlanTier
  duration: PlanDuration
  startDate: string
  endDate: string | null
  status: 'active' | 'expired' | 'cancelled'
  uploadsUsed: number
  uploadLimit: number
}

interface ServerPlan {
  tier: PlanTier
  duration: PlanDuration
  uploadLimit: number
  priceCents: number
  currency: 'usd'
  label: string
}

const SERVER_PLANS = new Map<string, ServerPlan>([
  ['single-upload', { tier: 'silver', duration: 'unlimited', uploadLimit: 1, priceCents: 999, currency: 'usd', label: 'Single Upload (One-Time)' }],
  ['silver-hourly', { tier: 'silver', duration: 'hourly', uploadLimit: 3, priceCents: 299, currency: 'usd', label: 'Silver Hourly' }],
  ['silver-daily', { tier: 'silver', duration: 'daily', uploadLimit: 10, priceCents: 999, currency: 'usd', label: 'Silver Daily' }],
  ['silver-monthly', { tier: 'silver', duration: 'monthly', uploadLimit: 50, priceCents: 2999, currency: 'usd', label: 'Silver Monthly' }],
  ['silver-unlimited', { tier: 'silver', duration: 'unlimited', uploadLimit: 200, priceCents: 9999, currency: 'usd', label: 'Silver Unlimited' }],
  ['gold-hourly', { tier: 'gold', duration: 'hourly', uploadLimit: 10, priceCents: 499, currency: 'usd', label: 'Gold Hourly' }],
  ['gold-daily', { tier: 'gold', duration: 'daily', uploadLimit: 50, priceCents: 1999, currency: 'usd', label: 'Gold Daily' }],
  ['gold-monthly', { tier: 'gold', duration: 'monthly', uploadLimit: 200, priceCents: 5999, currency: 'usd', label: 'Gold Monthly' }],
  ['gold-unlimited', { tier: 'gold', duration: 'unlimited', uploadLimit: -1, priceCents: 19999, currency: 'usd', label: 'Gold Unlimited' }],
  ['platinum-hourly', { tier: 'platinum', duration: 'hourly', uploadLimit: 25, priceCents: 999, currency: 'usd', label: 'Platinum Hourly' }],
  ['platinum-daily', { tier: 'platinum', duration: 'daily', uploadLimit: 100, priceCents: 3999, currency: 'usd', label: 'Platinum Daily' }],
  ['platinum-monthly', { tier: 'platinum', duration: 'monthly', uploadLimit: 500, priceCents: 11999, currency: 'usd', label: 'Platinum Monthly' }],
  ['platinum-unlimited', { tier: 'platinum', duration: 'unlimited', uploadLimit: -1, priceCents: 49999, currency: 'usd', label: 'Platinum Unlimited' }]
]);

function calculateEndDate(start: Date, duration: PlanDuration): string | null {
  if (duration === 'unlimited') return null;
  if (duration === 'hourly') return new Date(start.getTime() + 60 * 60 * 1000).toISOString();
  if (duration === 'daily') return new Date(start.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const monthlyEnd = new Date(start);
  monthlyEnd.setMonth(monthlyEnd.getMonth() + 1);
  return monthlyEnd.toISOString();
}

function normalizeSubscription(raw: any): ServerSubscription | null {
  if (!raw) return null;
  const endDate = raw.endDate || null;
  if (raw.status !== 'active') return null;
  if (endDate && new Date(endDate).getTime() < Date.now()) return null;
  return {
    planId: String(raw.planId),
    tier: raw.tier as PlanTier,
    duration: raw.duration as PlanDuration,
    startDate: String(raw.startDate),
    endDate,
    status: 'active',
    uploadsUsed: Number(raw.uploadsUsed || 0),
    uploadLimit: Number(raw.uploadLimit ?? -1)
  };
}

async function getActiveSubscription(userId: string): Promise<ServerSubscription | null> {
  const raw = await kv.get(`subscription:${userId}`);
  const subscription = normalizeSubscription(raw);
  if (!subscription && raw) {
    await kv.del(`subscription:${userId}`);
  }
  return subscription;
}

function getEnvOrThrow(name: string): string {
  const value = Deno.env.get(name)?.trim() || '';
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

// Cloudflare R2 - large model uploads moved here from Supabase Storage, whose Free plan
// hard-caps every bucket at 50MB (see supabase/migrations/0003_raise_model_bucket_size_limit.sql).
// R2 is S3-compatible, so the AWS SDK works against it unchanged aside from a custom
// endpoint and region: 'auto'.
function getR2Client(): S3Client {
  const accountId = getEnvOrThrow('R2_ACCOUNT_ID');
  return new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: getEnvOrThrow('R2_ACCESS_KEY_ID'),
      secretAccessKey: getEnvOrThrow('R2_SECRET_ACCESS_KEY'),
    },
  });
}

function getR2Bucket(): string {
  return getEnvOrThrow('R2_BUCKET_NAME');
}

// The bucket's "Public access" r2.dev URL, or a connected custom domain - either way, no
// trailing slash. Files are served directly from here rather than through time-limited
// signed URLs, since these public-development URLs (or a custom domain) don't expire.
function getR2PublicUrlBase(): string {
  return getEnvOrThrow('R2_PUBLIC_URL_BASE').replace(/\/+$/, '');
}

// ---- Model asset cleanup ---------------------------------------------------------
// A model record can point at two objects: the model file and its thumbnail. R2 uploads
// store the thumbnail key on the record; older records only kept its public URL, so the key
// is recovered from that URL (the public base is a constant, see getR2PublicUrlBase).
// Legacy Supabase uploads have signed URLs whose object path is recoverable the same way.
//
// Deletion only ever names paths the record itself carries - never a prefix - so a bug here
// can remove an object the deleted model owned, but not another model's file.
function r2KeyFromUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url) return null;
  try {
    const base = getR2PublicUrlBase();
    if (!url.startsWith(`${base}/`)) return null;
    const key = decodeURIComponent(url.slice(base.length + 1).split('?')[0]);
    return key || null;
  } catch {
    return null;
  }
}

function supabaseObjectPathFromUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url) return null;
  const match = /\/storage\/v1\/object\/(?:sign|public)\/[^/]+\/([^?]+)/.exec(url);
  return match ? decodeURIComponent(match[1]) : null;
}

function collectModelAssets(model: any): { r2Keys: string[]; supabasePaths: string[] } {
  const r2Keys: string[] = [];
  const supabasePaths: string[] = [];
  const addR2 = (key: string | null) => { if (key && !r2Keys.includes(key)) r2Keys.push(key); };
  const addSupabase = (path: string | null) => { if (path && !supabasePaths.includes(path)) supabasePaths.push(path); };

  const fileRef = typeof model?.filePath === 'string' ? model.filePath : '';
  if (model?.storageProvider === 'r2') {
    // filePath holds the R2 key for these (see finalize-model-upload); an older record may
    // instead have been written with the full public URL, so both shapes are accepted.
    addR2(r2KeyFromUrl(fileRef) ?? (fileRef.startsWith('models/') ? fileRef : null));
  } else if (fileRef) {
    addSupabase(fileRef);
  }

  if (typeof model?.r2Key === 'string') addR2(model.r2Key);
  if (typeof model?.thumbnailR2Key === 'string') addR2(model.thumbnailR2Key);
  // The KTX2 texture upgrade (queue-ktx2-optimize) writes a SECOND object for the same
  // model; without this it would outlive the model it belongs to.
  if (typeof model?.ktx2Key === 'string') addR2(model.ktx2Key);
  addR2(r2KeyFromUrl(model?.ktx2Url));
  addR2(r2KeyFromUrl(model?.thumbnail));
  addSupabase(supabaseObjectPathFromUrl(model?.thumbnail));
  if (typeof model?.thumbnailPath === 'string' && model.thumbnailPath) addSupabase(model.thumbnailPath);

  return { r2Keys, supabasePaths };
}

// Best-effort by design: a model must stay deletable if R2 or Storage is unreachable, so
// failures are reported instead of thrown. The KV record is still removed (otherwise the
// model would remain listed with no working file) and every failure is logged, audited and
// returned so the leftover object can be found later.
async function deleteModelAssets(model: any): Promise<{ r2Keys: string[]; supabasePaths: string[]; failures: string[] }> {
  const { r2Keys, supabasePaths } = collectModelAssets(model);
  const failures: string[] = [];

  if (r2Keys.length > 0) {
    const client = getR2Client();
    for (const key of r2Keys) {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: getR2Bucket(), Key: key }));
      } catch (error) {
        console.error(`R2 delete failed for ${key}:`, error);
        failures.push(`r2:${key}`);
      }
    }
  }

  if (supabasePaths.length > 0) {
    const { error } = await supabase.storage.from('make-cf230d31-models').remove(supabasePaths);
    if (error) {
      console.error('Supabase storage delete error:', error);
      failures.push(...supabasePaths.map((path) => `supabase:${path}`));
    }
  }

  return { r2Keys, supabasePaths, failures };
}

function requireAdminRole(user: any): { isAdmin: boolean; username: string } {
  const userRole = user.user_metadata?.role || 'client';
  const username = user.user_metadata?.username || user.email || 'user';
  return { isAdmin: userRole === 'admin', username };
}

function normalizePlanEnvKey(planId: string): string {
  return `STRIPE_PRICE_${planId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function parseStripeSignature(header: string): { timestamp: string | null; signatures: string[] } {
  const parts = header.split(',').map(part => part.trim());
  let timestamp: string | null = null;
  const signatures: string[] = [];
  for (const part of parts) {
    const [k, v] = part.split('=');
    if (!k || !v) continue;
    if (k === 't') timestamp = v;
    if (k === 'v1') signatures.push(v);
  }
  return { timestamp, signatures };
}

function hexEncode(buffer: Uint8Array): string {
  return Array.from(buffer).map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i += 1) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return hexEncode(new Uint8Array(signature));
}

async function verifyStripeWebhookSignature(rawBody: string, signatureHeader: string): Promise<boolean> {
  const { timestamp, signatures } = parseStripeSignature(signatureHeader);
  if (!timestamp || signatures.length === 0) return false;

  const timestampMs = Number(timestamp) * 1000;
  if (!Number.isFinite(timestampMs)) return false;
  const toleranceMs = 5 * 60 * 1000;
  if (Math.abs(Date.now() - timestampMs) > toleranceMs) return false;

  const secret = getEnvOrThrow('STRIPE_WEBHOOK_SECRET');
  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = await computeHmacSha256Hex(secret, signedPayload);
  return signatures.some(sig => timingSafeEqual(sig, expected));
}

function getAllowedAppOrigin(): string | null {
  const origin = Deno.env.get('APP_BASE_URL')?.trim() || '';
  if (!origin) return null;
  try {
    return new URL(origin).origin;
  } catch {
    return null;
  }
}

function normalizeRedirectUrl(url: string, fallbackPath: string): string {
  const allowedOrigin = getAllowedAppOrigin();
  const fallback = allowedOrigin ? `${allowedOrigin}${fallbackPath}` : fallbackPath;
  try {
    const parsed = new URL(url);
    if (!allowedOrigin) return parsed.toString();
    if (parsed.origin !== allowedOrigin) return fallback;
    return parsed.toString();
  } catch {
    return fallback;
  }
}

// Routes

// Health check
app.get('/make-server-cf230d31/health', async (c) => {
  return c.json({ status: 'healthy', timestamp: new Date().toISOString() });
});

// Scene persistence endpoints for Babylon.js workspace
//
// All routes below were registered without the '/make-server-cf230d31' prefix that
// every client caller's functionsBaseUrl actually includes (see components/
// VersionHistoryPanel.tsx:20, ApprovalPanel.tsx and others: `https://<project>.
// supabase.co/functions/v1/make-server-cf230d31`) - Supabase Edge Functions pass the
// full path including the function name through to this Hono app, so an unprefixed
// route here can never match a real incoming request and 404s unconditionally. The
// annotations routes elsewhere in this file already had this exact bug fixed; these
// scene routes were missed in that pass.

// Save scene state
app.post('/make-server-cf230d31/api/scenes/:roomId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const { sceneData, thumbnail } = await c.req.json();

    const sceneKey = `scene:${roomId}`;

    // Snapshot the previous state into version history before overwriting it, so
    // there's an actual undo/rollback trail. Without this, every save just clobbered
    // the single scene:{roomId} key with no way to go back to an earlier point.
    const previousScene = await kv.get(sceneKey);
    if (previousScene) {
      const versionKey = `scene_version:${roomId}:${previousScene.version || Date.now()}`;
      await kv.set(versionKey, previousScene);
    }

    const sceneInfo = {
      id: roomId,
      data: sceneData,
      thumbnail,
      lastModified: new Date().toISOString(),
      lastModifiedBy: user.id,
      lastModifiedByUsername: user.user_metadata?.username || user.email,
      version: Date.now()
    };

    await kv.set(sceneKey, sceneInfo);

    // Log audit event
    await logAuditEvent(
      user.id,
      user.user_metadata?.username || user.email,
      'SCENE_SAVED',
      roomId,
      `Saved scene state for room: ${sanitizeInput(roomId)}`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({
      message: 'Scene saved successfully',
      scene: sceneInfo
    });

  } catch (error) {
    console.error('Scene save error:', error);
    return c.json({ error: 'Failed to save scene' }, 500);
  }
});

// Load scene state
app.get('/make-server-cf230d31/api/scenes/:roomId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const sceneKey = `scene:${roomId}`;
    const scene = await kv.get(sceneKey);

    if (!scene) {
      return c.json({ error: 'Scene not found' }, 404);
    }

    // Log audit event
    await logAuditEvent(
      user.id,
      user.user_metadata?.username || user.email,
      'SCENE_LOADED',
      sanitizeInput(roomId),
      `Loaded scene state for room: ${sanitizeInput(roomId)}`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({ scene });

  } catch (error) {
    console.error('Scene load error:', error);
    return c.json({ error: 'Failed to load scene' }, 500);
  }
});

// List user's scenes
app.get('/make-server-cf230d31/api/scenes', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const allScenes = await kv.getByPrefix('scene:');
    const userScenes = allScenes.filter(scene =>
      scene.lastModifiedBy === user.id
    );

    return c.json({ scenes: userScenes });

  } catch (error) {
    console.error('Scenes list error:', error);
    return c.json({ error: 'Failed to list scenes' }, 500);
  }
});

// Delete scene
app.delete('/make-server-cf230d31/api/scenes/:roomId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const sceneKey = `scene:${roomId}`;
    const scene = await kv.get(sceneKey);

    if (!scene) {
      return c.json({ error: 'Scene not found' }, 404);
    }

    // Check if user owns the scene
    if (scene.lastModifiedBy !== user.id) {
      return c.json({ error: 'Access denied' }, 403);
    }

    await kv.del(sceneKey);

    // Log audit event
    await logAuditEvent(
      user.id,
      user.user_metadata?.username || user.email,
      'SCENE_DELETED',
      roomId,
      `Deleted scene: ${roomId}`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({ message: 'Scene deleted successfully' });

  } catch (error) {
    console.error('Scene delete error:', error);
    return c.json({ error: 'Failed to delete scene' }, 500);
  }
});

// Get scene versions/history (for future implementation)
app.get('/make-server-cf230d31/api/scenes/:roomId/versions', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const versions = await kv.getByPrefix(`scene_version:${roomId}:`);
    // Most recent first
    const sorted = (versions || []).sort((a: any, b: any) => (b.version || 0) - (a.version || 0));

    return c.json({ versions: sorted });

  } catch (error) {
    console.error('Scene versions error:', error);
    return c.json({ error: 'Failed to get scene versions' }, 500);
  }
});

// Restore a scene to a previous version. The current state is itself snapshotted
// first, so restoring is non-destructive and can be undone by restoring again.
app.post('/make-server-cf230d31/api/scenes/:roomId/versions/:version/restore', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const version = c.req.param('version');
    const versionKey = `scene_version:${roomId}:${version}`;
    const versionData = await kv.get(versionKey);

    if (!versionData) {
      return c.json({ error: 'Version not found' }, 404);
    }

    const sceneKey = `scene:${roomId}`;
    const currentScene = await kv.get(sceneKey);
    if (currentScene) {
      // Preserve the current state as a version too, so restoring doesn't lose work.
      await kv.set(`scene_version:${roomId}:${currentScene.version || Date.now()}`, currentScene);
    }

    const restoredScene = {
      ...versionData,
      lastModified: new Date().toISOString(),
      lastModifiedBy: user.id,
      lastModifiedByUsername: user.user_metadata?.username || user.email,
      version: Date.now()
    };
    await kv.set(sceneKey, restoredScene);

    await logAuditEvent(
      user.id,
      user.user_metadata?.username || user.email,
      'SCENE_RESTORED',
      roomId,
      `Restored scene to version ${sanitizeInput(version)}`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({ message: 'Scene restored successfully', scene: restoredScene });

  } catch (error) {
    console.error('Scene restore error:', error);
    return c.json({ error: 'Failed to restore scene version' }, 500);
  }
});

// Submit an approval decision on the current design state
app.post('/make-server-cf230d31/api/scenes/:roomId/approval', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const { decision, comment } = await c.req.json();

    if (decision !== 'approved' && decision !== 'changes_requested') {
      return c.json({ error: "decision must be 'approved' or 'changes_requested'" }, 400);
    }

    const currentScene = await kv.get(`scene:${roomId}`);
    const approval = {
      id: `${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
      roomId,
      decision,
      comment: comment ? sanitizeInput(comment) : '',
      sceneVersion: currentScene?.version || null,
      byUserId: user.id,
      byUsername: user.user_metadata?.username || user.email,
      createdAt: new Date().toISOString(),
    };

    await kv.set(`approval:${roomId}:${approval.id}`, approval);

    await logAuditEvent(
      user.id,
      user.user_metadata?.username || user.email,
      decision === 'approved' ? 'DESIGN_APPROVED' : 'DESIGN_CHANGES_REQUESTED',
      roomId,
      comment ? sanitizeInput(comment) : `Design ${decision === 'approved' ? 'approved' : 'flagged for changes'}`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({ message: 'Approval recorded', approval });
  } catch (error) {
    console.error('Approval submission error:', error);
    return c.json({ error: 'Failed to submit approval' }, 500);
  }
});

// Get the approval history for a room
app.get('/make-server-cf230d31/api/scenes/:roomId/approval', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const approvals = await kv.getByPrefix(`approval:${roomId}:`);
    const sorted = (approvals || []).sort((a: any, b: any) =>
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    return c.json({ approvals: sorted });
  } catch (error) {
    console.error('Approval history fetch error:', error);
    return c.json({ error: 'Failed to fetch approval history' }, 500);
  }
});

// Delete one approval history entry - same author-or-admin ownership check as the
// matching annotations delete endpoint above.
app.delete('/make-server-cf230d31/api/scenes/:roomId/approval/:approvalId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const approvalId = c.req.param('approvalId');
    const key = `approval:${roomId}:${approvalId}`;
    const approval = await kv.get(key);

    if (!approval) {
      return c.json({ error: 'Approval not found' }, 404);
    }
    // Only the person who recorded the decision or an admin can delete it
    const userRole = user.user_metadata?.role || 'client';
    if (approval.byUserId !== user.id && userRole !== 'admin') {
      return c.json({ error: 'Access denied' }, 403);
    }

    await kv.del(key);
    return c.json({ message: 'Approval deleted' });
  } catch (error) {
    console.error('Approval delete error:', error);
    return c.json({ error: 'Failed to delete approval' }, 500);
  }
});

// Authentication routes

// Resolves a plain username to its account email so the login form can
// accept "admin" instead of requiring an email address. Public/unauthenticated
// by necessity (called before the user has a session) - only ever returns an
// email address, never a password or session, and the caller still has to
// complete a normal signInWithPassword with the correct password.
app.post('/make-server-cf230d31/resolve-login', async (c) => {
  try {
    const body = await c.req.json();
    const identifier = typeof body?.identifier === 'string' ? body.identifier.trim() : '';

    if (!identifier) {
      return c.json({ error: 'Missing identifier' }, 400);
    }

    if (identifier.includes('@')) {
      return c.json({ email: identifier.toLowerCase() });
    }

    const needle = identifier.toLowerCase();
    let page = 1;
    const perPage = 200;
    let match: { email?: string } | undefined;

    while (!match) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
      if (error) {
        console.error('resolve-login listUsers error:', error);
        break;
      }
      match = data.users.find(
        (u) => (u.user_metadata?.username || '').toLowerCase() === needle
      );
      if (match || data.users.length < perPage) break;
      page += 1;
    }

    if (!match?.email) {
      return c.json({ error: 'Account not found' }, 404);
    }

    return c.json({ email: match.email });
  } catch (error) {
    console.error('resolve-login error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

app.post('/make-server-cf230d31/signup', async (c) => {
  try {
    const body = await c.req.json();
    const { name, username, email, password } = body;
    // Public signup can only ever create client accounts. The single admin
    // account is provisioned out-of-band (see scripts/create-admin.mjs) and
    // must never be reachable through a client-supplied field here.
    const role = 'client';

    if (!name || !username || !email || !password) {
      return c.json({ error: 'Missing required fields' }, 400);
    }

    // Create user with Supabase Auth
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password,
      user_metadata: { 
        name, 
        username, 
        role 
      },
      // Automatically confirm the user's email since an email server hasn't been configured.
      email_confirm: true
    });
    
    if (error) {
      console.error('Signup error:', error);
      return c.json({ error: error.message }, 400);
    }
    
    // Store additional user data in KV store
    await kv.set(`user:${data.user.id}`, {
      id: data.user.id,
      name,
      username,
      email,
      role,
      createdAt: new Date().toISOString(),
      assignedModels: [],
      lastActive: new Date().toISOString()
    });
    
    // Log audit event
    await logAuditEvent(
      data.user.id, 
      username, 
      'USER_CREATED', 
      username, 
      `New ${role} account created`, 
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );
    
    return c.json({ 
      message: 'User created successfully', 
      user: { 
        id: data.user.id, 
        name, 
        username, 
        email, 
        role 
      } 
    });
    
  } catch (error) {
    console.error('Signup error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Get current user profile
app.get('/make-server-cf230d31/profile', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);
  
  if (error) {
    return c.json({ error }, 401);
  }
  
  try {
    const userData = await kv.get(`user:${user.id}`);
    return c.json({ user: userData || user });
  } catch (error) {
    console.error('Profile fetch error:', error);
    return c.json({ error: 'Failed to fetch profile' }, 500);
  }
});

// Billing: get current subscription
app.get('/make-server-cf230d31/billing/subscription', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const subscription = await getActiveSubscription(user.id);
    return c.json({ subscription });
  } catch (e) {
    console.error('Subscription fetch error:', e);
    return c.json({ error: 'Failed to fetch subscription' }, 500);
  }
});

// Stripe webhook: validates signature and updates user entitlements.
app.post('/make-server-cf230d31/billing/webhook', async (c) => {
  try {
    const signatureHeader = c.req.header('stripe-signature') || '';
    const rawBody = await c.req.text();
    if (!signatureHeader) {
      return c.json({ error: 'Missing stripe-signature header' }, 400);
    }

    const isValid = await verifyStripeWebhookSignature(rawBody, signatureHeader);
    if (!isValid) {
      return c.json({ error: 'Invalid webhook signature' }, 400);
    }

    const event = JSON.parse(rawBody);
    const eventType = String(event?.type || '');
    const session = event?.data?.object || {};

    if (eventType === 'checkout.session.completed') {
      const userId = String(session?.metadata?.user_id || '');
      const planId = String(session?.metadata?.plan_id || '');
      const paymentStatus = String(session?.payment_status || '');
      const sessionId = String(session?.id || '');

      if (userId && planId && paymentStatus === 'paid') {
        const plan = SERVER_PLANS.get(planId);
        if (plan) {
          const now = new Date();
          const subscription: ServerSubscription = {
            planId,
            tier: plan.tier,
            duration: plan.duration,
            startDate: now.toISOString(),
            endDate: calculateEndDate(now, plan.duration),
            status: 'active',
            uploadsUsed: 0,
            uploadLimit: plan.uploadLimit
          };

          await kv.set(`subscription:${userId}`, subscription);
          await kv.set(`payment:${sessionId}`, {
            sessionId,
            userId,
            planId,
            amountTotal: Number(session?.amount_total || 0),
            currency: String(session?.currency || '').toUpperCase(),
            status: paymentStatus,
            paidAt: new Date().toISOString()
          });

          await logAuditEvent(
            userId,
            'system',
            'SUBSCRIPTION_ACTIVATED',
            planId,
            `Activated via Stripe webhook for session ${sessionId}`,
            c.req.header('cf-connecting-ip') || 'unknown',
            'stripe-webhook'
          );
        }
      }
    }

    if (eventType === 'charge.refunded') {
      const charge = event?.data?.object || {};
      const sessionId = String(charge?.payment_intent || '');
      if (sessionId) {
        await kv.set(`refund:${sessionId}`, {
          sessionId,
          refundedAt: new Date().toISOString(),
          amountRefunded: Number(charge?.amount_refunded || 0)
        });
      }
    }

    return c.json({ received: true });
  } catch (e) {
    console.error('Stripe webhook error:', e);
    return c.json({ error: 'Webhook processing failed' }, 500);
  }
});

// Billing: create Stripe checkout session.
app.post('/make-server-cf230d31/billing/checkout', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const userRole = user.user_metadata?.role || 'client';
    if (userRole !== 'client') {
      return c.json({ error: 'Checkout is only required for client accounts' }, 400);
    }

    const body = await c.req.json();
    const planId = sanitizeInput(String(body?.planId || ''));
    const successUrl = normalizeRedirectUrl(String(body?.successUrl || ''), '/client/upload');
    const cancelUrl = normalizeRedirectUrl(String(body?.cancelUrl || ''), '/client/upload');
    const plan = SERVER_PLANS.get(planId);

    if (!plan) {
      return c.json({ error: 'Invalid plan' }, 400);
    }

    const stripeSecretKey = getEnvOrThrow('STRIPE_SECRET_KEY');
    const formBody = new URLSearchParams();
    formBody.set('mode', 'payment');
    formBody.set('success_url', successUrl);
    formBody.set('cancel_url', cancelUrl);
    formBody.set('metadata[user_id]', user.id);
    formBody.set('metadata[plan_id]', planId);
    formBody.set('metadata[user_role]', userRole);

    if (user.email) {
      formBody.set('customer_email', user.email);
    }

    const envPriceIdKey = normalizePlanEnvKey(planId);
    const configuredPriceId = Deno.env.get(envPriceIdKey)?.trim() || '';
    if (configuredPriceId) {
      formBody.set('line_items[0][price]', configuredPriceId);
      formBody.set('line_items[0][quantity]', '1');
    } else {
      // Fallback to inline price_data when a Stripe Price ID is not configured.
      formBody.set('line_items[0][price_data][currency]', plan.currency);
      formBody.set('line_items[0][price_data][unit_amount]', String(plan.priceCents));
      formBody.set('line_items[0][price_data][product_data][name]', plan.label);
      formBody.set('line_items[0][quantity]', '1');
    }

    const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeSecretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formBody.toString()
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Stripe checkout creation failed:', errorText);
      return c.json({ error: 'Failed to create Stripe checkout session' }, 502);
    }

    const checkoutSession = await response.json();
    const checkoutUrl = String(checkoutSession?.url || '');
    if (!checkoutUrl) {
      return c.json({ error: 'Stripe did not return checkout URL' }, 502);
    }

    return c.json({ checkoutUrl });
  } catch (e) {
    console.error('Checkout error:', e);
    return c.json({ error: 'Failed to start checkout' }, 500);
  }
});

// Billing: increment usage after successful upload
app.post('/make-server-cf230d31/billing/usage/increment', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const subscription = await getActiveSubscription(user.id);
    if (!subscription) {
      return c.json({ error: 'Active subscription required' }, 403);
    }

    if (subscription.uploadLimit !== -1 && subscription.uploadsUsed >= subscription.uploadLimit) {
      return c.json({ error: 'Upload limit reached' }, 403);
    }

    subscription.uploadsUsed += 1;
    await kv.set(`subscription:${user.id}`, subscription);
    return c.json({ subscription });
  } catch (e) {
    console.error('Usage increment error:', e);
    return c.json({ error: 'Failed to increment usage' }, 500);
  }
});

// Upload model (admin unlimited, client requires active subscription)
app.post('/make-server-cf230d31/upload-model', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);
  
  if (error) {
    return c.json({ error }, 401);
  }
  
  try {
    const userRole = user.user_metadata?.role || 'client';
    const isAdmin = userRole === 'admin';
    const username = user.user_metadata?.username || user.email || 'user';

    // Uploads are admin-only by design - there's no client-facing upload UI, but this
    // endpoint previously still accepted uploads from any client with an active
    // subscription if called directly (e.g. via the API, bypassing the UI entirely).
    // Enforcing it server-side closes that instead of relying on "no button for it".
    if (!isAdmin) {
      return c.json({ error: 'Only administrators can upload models' }, 403);
    }

    const formData = await c.req.formData();
    const file = formData.get('file') as File;
    const thumbnailFile = formData.get('thumbnail') as File | null;
    const title = formData.get('title') as string;
    const description = formData.get('description') as string;
    const tags = String(formData.get('tags') || '');
    const assignedClientsRaw = JSON.parse(formData.get('assignedClients') as string || '[]');

    if (!file) {
      return c.json({ error: 'No file provided' }, 400);
    }
    const assignedClients = isAdmin ? assignedClientsRaw : [username];

    // Upload file to Supabase Storage
    const fileName = `${Date.now()}-${file.name}`;
    const filePath = `models/${fileName}`;

    const { data: uploadData, error: uploadError } = await supabase.storage
      .from('make-cf230d31-models')
      .upload(filePath, file);

    if (uploadError) {
      console.error('Upload error:', uploadError);
      // This is the actual, verified cause of "model doesn't get stored" on a fresh
      // Supabase project: the storage bucket this backend uploads to was never created
      // there (see supabase/migrations/0001_init_kv_store_and_storage.sql). Without this
      // specific check, the caller only ever saw a generic "Failed to upload file" with
      // no indication that the fix is a one-time SQL script, not a retry.
      if (/bucket not found/i.test(uploadError.message || '')) {
        return c.json({
          error: 'Storage not set up: the "make-cf230d31-models" bucket does not exist in this Supabase project yet. Run supabase/migrations/0001_init_kv_store_and_storage.sql in the Supabase Dashboard > SQL Editor once, then try uploading again.'
        }, 500);
      }
      return c.json({ error: 'Failed to upload file' }, 500);
    }

    // Create signed URL for access
    const { data: signedUrlData } = await supabase.storage
      .from('make-cf230d31-models')
      .createSignedUrl(filePath, 60 * 60 * 24 * 365); // 1 year expiry

    // Thumbnail is optional and user-supplied at upload time - there is no automatic
    // model-to-image rendering on the server, so without this the model has no thumbnail
    // at all until one is manually picked here.
    let thumbnailUrl: string | undefined;
    if (thumbnailFile && thumbnailFile.size > 0) {
      const thumbFileName = `${Date.now()}-${thumbnailFile.name}`;
      const thumbPath = `thumbnails/${thumbFileName}`;
      const { error: thumbUploadError } = await supabase.storage
        .from('make-cf230d31-models')
        .upload(thumbPath, thumbnailFile);
      if (thumbUploadError) {
        console.error('Thumbnail upload error:', thumbUploadError);
      } else {
        const { data: thumbSignedUrlData } = await supabase.storage
          .from('make-cf230d31-models')
          .createSignedUrl(thumbPath, 60 * 60 * 24 * 365);
        thumbnailUrl = thumbSignedUrlData?.signedUrl;
      }
    }

    // Store model metadata
    const modelId = `model_${Date.now()}`;
    const modelData = {
      id: modelId,
      name: title,
      description,
      tags: tags.split(',').map(tag => tag.trim()).filter(Boolean),
      fileName,
      filePath,
      fileSize: file.size,
      format: file.name.split('.').pop()?.toLowerCase(),
      uploadedBy: user.id,
      uploadedByUsername: username,
      assignedClients,
      uploadDate: new Date().toISOString(),
      views: 0,
      // Permanent per-model share id, used by the QR code / public link on Models page.
      publicShareId: newShareId(),
      signedUrl: signedUrlData?.signedUrl,
      thumbnail: thumbnailUrl
    };

    await kv.set(`model:${modelId}`, modelData);
    
    // Update assigned clients
    for (const clientUsername of assignedClients) {
      const clients = await kv.getByPrefix('user:');
      const client = clients.find(c => c.username === clientUsername);
      if (client) {
        client.assignedModels = client.assignedModels || [];
        client.assignedModels.push(modelId);
        await kv.set(`user:${client.id}`, client);
      }
    }
    
    // Log audit event
    await logAuditEvent(
      user.id,
      username,
      'MODEL_UPLOADED',
      title,
      `Uploaded model: ${title} (${file.size} bytes)`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({
      message: 'Model uploaded successfully',
      model: modelData 
    });
    
  } catch (error) {
    console.error('Upload error:', error);
    const message = error instanceof Error ? error.message : String(error);
    // Same root cause as the storage-bucket check above, but on the metadata side: the
    // kv_store_cf230d31 table itself missing (also fixed by the same migration).
    if (/kv_store_cf230d31/i.test(message) || /relation .* does not exist/i.test(message)) {
      return c.json({
        error: 'Database not set up: the "kv_store_cf230d31" table does not exist in this Supabase project yet. Run supabase/migrations/0001_init_kv_store_and_storage.sql in the Supabase Dashboard > SQL Editor once, then try uploading again.'
      }, 500);
    }
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Finalizes a model record for a file the client already uploaded DIRECTLY to Supabase
// Storage (via the TUS resumable protocol - see UserUploadForm.tsx/admin/UploadPage.tsx),
// instead of proxying the whole file body through this Edge Function the way
// /upload-model above does. Edge Functions are not a reliable path for large request
// bodies - fine for a small file, but this app needs to support uploads up to 5GB, well
// beyond what should ever be sent through a function invocation. The direct-upload path
// relies on the storage.objects RLS policies in
// supabase/migrations/0002_direct_upload_storage_policies.sql for the actual admin-only
// enforcement at upload time; this endpoint's own admin check below still gates who can
// create the resulting model record, and (re-)verifies the file really exists at the
// given path rather than trusting the client's claim about what it uploaded.
app.post('/make-server-cf230d31/finalize-model-upload', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const userRole = user.user_metadata?.role || 'client';
    const isAdmin = userRole === 'admin';
    const username = user.user_metadata?.username || user.email || 'user';

    if (!isAdmin) {
      return c.json({ error: 'Only administrators can upload models' }, 403);
    }

    const body = await c.req.json();
    const { filePath, r2Key, fileName, fileSize, format, thumbnailPath, thumbnailR2Key, thumbnailSize, title, description, tags, assignedClients: assignedClientsRaw } = body;

    if ((!filePath && !r2Key) || !fileName || !title) {
      return c.json({ error: 'Missing required fields (filePath or r2Key, fileName, title)' }, 400);
    }
    const assignedClients = Array.isArray(assignedClientsRaw) ? assignedClientsRaw : [];

    let resolvedSignedUrl: string;
    if (r2Key) {
      // R2 objects are served from the bucket's public-access URL directly (see
      // getR2PublicUrlBase) rather than a time-limited signed URL - the multipart
      // upload completing successfully (checked in /r2-complete-upload before this
      // endpoint is ever called) is what confirms the object exists, so there's no
      // separate existence check to make here the way the Supabase path below needs.
      resolvedSignedUrl = `${getR2PublicUrlBase()}/${r2Key}`;
    } else {
      // Confirm the file actually landed in Storage at the claimed path rather than
      // trusting the client - createSignedUrl fails for a path with no object there.
      const { data: signedUrlData, error: signedUrlError } = await supabase.storage
        .from('make-cf230d31-models')
        .createSignedUrl(filePath, 60 * 60 * 24 * 365); // 1 year expiry

      if (signedUrlError || !signedUrlData?.signedUrl) {
        console.error('Finalize upload error - file not found in storage:', signedUrlError);
        return c.json({ error: 'Uploaded file not found in storage at the given path - the upload may not have completed' }, 400);
      }
      resolvedSignedUrl = signedUrlData.signedUrl;
    }

    let thumbnailUrl: string | undefined;
    if (thumbnailR2Key) {
      thumbnailUrl = `${getR2PublicUrlBase()}/${thumbnailR2Key}`;
    } else if (thumbnailPath) {
      const { data: thumbSignedUrlData } = await supabase.storage
        .from('make-cf230d31-models')
        .createSignedUrl(thumbnailPath, 60 * 60 * 24 * 365);
      thumbnailUrl = thumbSignedUrlData?.signedUrl;
    }

    const modelId = `model_${Date.now()}`;
    const modelData = {
      id: modelId,
      name: title,
      description,
      tags: String(tags || '').split(',').map((tag: string) => tag.trim()).filter(Boolean),
      fileName,
      filePath: filePath || r2Key,
      storageProvider: r2Key ? 'r2' : 'supabase',
      // Kept so a later delete can remove exactly these objects, and so storage reporting
      // can count thumbnails too - neither key/size was recorded before.
      r2Key: r2Key || undefined,
      thumbnailR2Key: thumbnailR2Key || undefined,
      thumbnailSize: Number(thumbnailSize) || 0,
      fileSize: Number(fileSize) || 0,
      format: String(format || fileName.split('.').pop() || '').toLowerCase(),
      uploadedBy: user.id,
      uploadedByUsername: username,
      assignedClients,
      uploadDate: new Date().toISOString(),
      views: 0,
      // Permanent per-model share id, used by the QR code / public link on Models page.
      publicShareId: newShareId(),
      signedUrl: resolvedSignedUrl,
      thumbnail: thumbnailUrl
    };

    await kv.set(`model:${modelId}`, modelData);

    for (const clientUsername of assignedClients) {
      const clients = await kv.getByPrefix('user:');
      const client = clients.find((c: any) => c.username === clientUsername);
      if (client) {
        client.assignedModels = client.assignedModels || [];
        client.assignedModels.push(modelId);
        await kv.set(`user:${client.id}`, client);
      }
    }

    await logAuditEvent(
      user.id,
      username,
      'MODEL_UPLOADED',
      title,
      `Uploaded model: ${title} (${modelData.fileSize} bytes, direct-to-storage)`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({
      message: 'Model uploaded successfully',
      model: modelData
    });

  } catch (error) {
    console.error('Finalize upload error:', error);
    const message = error instanceof Error ? error.message : String(error);
    if (/kv_store_cf230d31/i.test(message) || /relation .* does not exist/i.test(message)) {
      return c.json({
        error: 'Database not set up: the "kv_store_cf230d31" table does not exist in this Supabase project yet. Run supabase/migrations/0001_init_kv_store_and_storage.sql in the Supabase Dashboard > SQL Editor once, then try uploading again.'
      }, 500);
    }
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Cloudflare R2 multipart upload (large model files, and InteractiveFixtures' TV videos) -
// four small steps instead of one endpoint receiving the file, so the actual bytes go
// directly from the browser to R2 and never pass through this Edge Function at all:
//   1. /r2-start-upload      - opens a multipart upload, returns { uploadId, key }
//   2. /r2-part-url          - a presigned PUT URL for ONE part (client uploads to R2
//                              directly with this, retrying just that one part on failure -
//                              this per-part retry is what gives large uploads real
//                              resilience on a bad connection, the same goal Supabase's TUS
//                              protocol served for the smaller Supabase-Storage path)
//   3. /r2-complete-upload   - finalizes the object once every part has succeeded
//   4. /r2-abort-upload      - cleans up an in-progress upload that won't be finished
//                              (otherwise incomplete parts sit in the bucket accruing
//                              storage cost indefinitely)
// R2 has no equivalent to Supabase's storage.objects RLS policies, so this Edge Function
// is the only permission gate here - see requireR2UploadPermission just below for which
// path prefixes require admin vs merely being signed in.

// Replacing/adding a whole 3D model or its thumbnail stays admin-only. A TV fixture's
// video (InteractiveFixtures.tsx) is a much lighter per-model add-on any signed-in
// viewer can place onto a fixture they placed themselves - the same way Material
// Swatches' own texture uploads have never required admin - so only the fixture-videos
// prefix relaxes this down to "must be signed in" rather than "must be admin".
async function requireR2UploadPermission(c: any, isFixtureVideo: boolean): Promise<{ user: any; username: string } | Response> {
  const { error, user } = await verifyUser(c.req.raw);
  if (error) return c.json({ error }, 401);
  if (isFixtureVideo) {
    return { user, username: user.user_metadata?.username || user.email };
  }
  const { isAdmin, username } = requireAdminRole(user);
  if (!isAdmin) return c.json({ error: 'Only administrators can upload models' }, 403);
  return { user, username };
}

app.post('/make-server-cf230d31/r2-start-upload', async (c) => {
  try {
    const { fileName, contentType, pathPrefix } = await c.req.json();
    if (!fileName) {
      return c.json({ error: 'Missing fileName' }, 400);
    }
    const safePrefix = pathPrefix === 'thumbnails' ? 'thumbnails' : pathPrefix === 'fixture-videos' ? 'fixture-videos' : 'models';
    const auth = await requireR2UploadPermission(c, safePrefix === 'fixture-videos');
    if (auth instanceof Response) return auth;

    const key = `${safePrefix}/${Date.now()}-${String(fileName).replace(/[^a-zA-Z0-9._-]/g, '_')}`;

    const client = getR2Client();
    const result = await client.send(new CreateMultipartUploadCommand({
      Bucket: getR2Bucket(),
      Key: key,
      ContentType: contentType || 'application/octet-stream'
    }));

    return c.json({ uploadId: result.UploadId, key });
  } catch (error) {
    console.error('R2 start upload error:', error);
    return c.json({ error: error instanceof Error ? error.message : 'Failed to start upload' }, 500);
  }
});

app.post('/make-server-cf230d31/r2-part-url', async (c) => {
  try {
    const { key, uploadId, partNumber } = await c.req.json();
    if (!key || !uploadId || !partNumber) {
      return c.json({ error: 'Missing key, uploadId, or partNumber' }, 400);
    }
    const auth = await requireR2UploadPermission(c, key.startsWith('fixture-videos/'));
    if (auth instanceof Response) return auth;

    const client = getR2Client();
    const url = await getSignedUrl(client, new UploadPartCommand({
      Bucket: getR2Bucket(),
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber
    }), { expiresIn: 3600 }); // 1 hour - generous for one ~8MB part even on a slow link

    return c.json({ url });
  } catch (error) {
    console.error('R2 part URL error:', error);
    return c.json({ error: error instanceof Error ? error.message : 'Failed to get part upload URL' }, 500);
  }
});

app.post('/make-server-cf230d31/r2-complete-upload', async (c) => {
  try {
    const { key, uploadId, parts } = await c.req.json();
    if (!key || !uploadId || !Array.isArray(parts) || parts.length === 0) {
      return c.json({ error: 'Missing key, uploadId, or parts' }, 400);
    }
    const auth = await requireR2UploadPermission(c, key.startsWith('fixture-videos/'));
    if (auth instanceof Response) return auth;

    const client = getR2Client();
    await client.send(new CompleteMultipartUploadCommand({
      Bucket: getR2Bucket(),
      Key: key,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: parts.map((p: { partNumber: number; eTag: string }) => ({ PartNumber: p.partNumber, ETag: p.eTag }))
      }
    }));

    return c.json({ key, url: `${getR2PublicUrlBase()}/${key}` });
  } catch (error) {
    console.error('R2 complete upload error:', error);
    return c.json({ error: error instanceof Error ? error.message : 'Failed to complete upload' }, 500);
  }
});

app.post('/make-server-cf230d31/r2-abort-upload', async (c) => {
  try {
    const { key, uploadId } = await c.req.json();
    if (!key || !uploadId) {
      return c.json({ error: 'Missing key or uploadId' }, 400);
    }
    const auth = await requireR2UploadPermission(c, key.startsWith('fixture-videos/'));
    if (auth instanceof Response) return auth;

    const client = getR2Client();
    await client.send(new AbortMultipartUploadCommand({
      Bucket: getR2Bucket(),
      Key: key,
      UploadId: uploadId
    }));

    return c.json({ message: 'Upload aborted' });
  } catch (error) {
    console.error('R2 abort upload error:', error);
    return c.json({ error: error instanceof Error ? error.message : 'Failed to abort upload' }, 500);
  }
});

// Get models (different for admin vs client)
app.get('/make-server-cf230d31/models', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);
  
  if (error) {
    return c.json({ error }, 401);
  }
  
  try {
    const allModels = await kv.getByPrefix('model:');
    const userRole = user.user_metadata?.role || 'client';
    
    let models = [];
    
    if (userRole === 'admin') {
      // Admin can see all models
      models = allModels;
    } else {
      // Client can see assigned models and models they uploaded.
      const userData = await kv.get(`user:${user.id}`);
      const assignedModelIds = userData?.assignedModels || [];
      const username = user.user_metadata?.username;
      models = allModels.filter(model => 
        model.uploadedBy === user.id ||
        (username && Array.isArray(model.assignedClients) && model.assignedClients.includes(username)) ||
        assignedModelIds.includes(model.id)
      );
    }
    
    // Refresh signed URLs if needed. R2-backed models (storageProvider === 'r2', see
    // /finalize-model-upload) are served from the bucket's public URL directly and never
    // need a signed URL to begin with - routing them through Supabase's createSignedUrl
    // here would look them up by their R2 key, which doesn't exist in the Supabase
    // bucket, silently fail (createSignedUrl just returns no signedUrl, no thrown error),
    // and leave model.signedUrl permanently unset. That model would then load fine right
    // after upload (finalize already set signedUrl correctly) but come back with no
    // modelUrl at all the next time it's fetched here if that field were ever missing -
    // e.g. on any KV record written before this field existed.
    for (const model of models) {
      if (!model.signedUrl) {
        if (model.storageProvider === 'r2') {
          model.signedUrl = `${getR2PublicUrlBase()}/${model.filePath}`;
          await kv.set(`model:${model.id}`, model);
          continue;
        }
        const { data: signedUrlData } = await supabase.storage
          .from('make-cf230d31-models')
          .createSignedUrl(model.filePath, 60 * 60 * 24 * 365);

        if (signedUrlData?.signedUrl) {
          model.signedUrl = signedUrlData.signedUrl;
          await kv.set(`model:${model.id}`, model);
        }
      }
    }
    
    // Every model has its own share link + QR code, including models uploaded before
    // share ids existed - add one the first time such a model is listed.
    for (const model of models) {
      if (!model.publicShareId) {
        model.publicShareId = newShareId();
        await kv.set(`model:${model.id}`, model);
      }
    }

    // Never ship the share-password hash to the browser - clients only get a hasPassword flag.
    return c.json({ models: models.map(publicModelView) });
    
  } catch (error) {
    console.error('Models fetch error:', error);
    const message = error instanceof Error ? error.message : String(error);
    if (/kv_store_cf230d31/i.test(message) || /relation .* does not exist/i.test(message)) {
      return c.json({
        error: 'Database not set up: the "kv_store_cf230d31" table does not exist in this Supabase project yet. Run supabase/migrations/0001_init_kv_store_and_storage.sql in the Supabase Dashboard > SQL Editor once, then reload.'
      }, 500);
    }
    return c.json({ error: 'Failed to fetch models' }, 500);
  }
});

// Delete model (Admin only)
app.delete('/make-server-cf230d31/models/:id', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);
  
  if (error) {
    return c.json({ error }, 401);
  }
  
  try {
    const modelId = c.req.param('id');
    const model = await kv.get(`model:${modelId}`);
    
    if (!model) {
      return c.json({ error: 'Model not found' }, 404);
    }
    
    // Remove the model file AND its thumbnail, from whichever provider this record used.
    // The previous code only called Supabase Storage with model.filePath: models uploaded
    // through the R2 path store the R2 key in filePath, so that call matched nothing and
    // left both the model and its thumbnail in the bucket forever. Thumbnails were never
    // removed even for legacy Supabase uploads.
    const assets = await deleteModelAssets(model);
    
    // Remove from KV store
    await kv.del(`model:${modelId}`);
    
    // Remove from assigned clients
    const allUsers = await kv.getByPrefix('user:');
    for (const userData of allUsers) {
      if (userData.assignedModels && userData.assignedModels.includes(modelId)) {
        userData.assignedModels = userData.assignedModels.filter(id => id !== modelId);
        await kv.set(`user:${userData.id}`, userData);
      }
    }
    
    // Log audit event
    await logAuditEvent(
      user.id,
      user.user_metadata?.username || 'admin',
      'MODEL_DELETED',
      model.name,
      `Deleted model: ${model.name} (removed ${assets.r2Keys.length + assets.supabasePaths.length} stored file(s)${assets.failures.length > 0 ? `; ${assets.failures.length} failed: ${assets.failures.join(', ')}` : ''})`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );
    
    return c.json({ message: 'Model deleted successfully', assets });

  } catch (error) {
    console.error('Delete error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Rename a model (Admin only) - ModelsPage's "Edit" action used to only update local
// React state with no backend call, so the rename silently reverted on the next
// refetch with nothing to explain why.
app.patch('/make-server-cf230d31/models/:id', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const modelId = c.req.param('id');
    const model = await kv.get(`model:${modelId}`);
    if (!model) {
      return c.json({ error: 'Model not found' }, 404);
    }

    const body = await c.req.json();
    const newName = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!newName) {
      return c.json({ error: 'Name is required' }, 400);
    }

    const previousName = model.name;
    model.name = newName;
    await kv.set(`model:${modelId}`, model);

    await logAuditEvent(
      user.id,
      user.user_metadata?.username || 'admin',
      'MODEL_RENAMED',
      newName,
      `Renamed model "${previousName}" to "${newName}"`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({ message: 'Model renamed', model });

  } catch (error) {
    console.error('Rename model error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// ---------------------------------------------------------------------------------------
// Public demo models. An admin can mark any model as a public demo; that gives it an
// unguessable share id, and /demo/<shareId> in the app then opens the model for anyone -
// no login - read-only. Turning it off deletes the share id, so old links stop working.
// Uploading stays admin-only everywhere (finalize-model-upload / r2-* routes are unchanged).
// ---------------------------------------------------------------------------------------
const newShareId = (): string => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

// Per-model share passwords -------------------------------------------------------------
// A share link on its own lets anyone who has it in. Once the admin sets a password on the
// model, /public/demo/:shareId stops returning any model data and the viewer has to POST the
// password to /public/demo/:shareId/unlock first. Only a salted SHA-256 hash is stored; the
// password itself is never written to the database, logged, or returned to anyone.
const DEMO_UNLOCK_MAX_ATTEMPTS = 8;
const DEMO_UNLOCK_WINDOW_MS = 10 * 60 * 1000;

const hashSharePassword = async (password: string, salt: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + password));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
};

// Model record with the password hash/salt stripped - what any response may contain.
const publicModelView = (model: any) => {
  const copy = { ...model, hasPassword: !!model?.sharePasswordHash };
  delete copy.sharePasswordHash;
  delete copy.sharePasswordSalt;
  return copy;
};

// Everything /demo/<id> needs and nothing it doesn't (no uploader, no client assignments,
// no storage paths). Scene edits are included so a client sees the furniture, lighting and
// materials the admin set up - not the raw uploaded file.
const buildDemoPayload = async (model: any) => {
  let modelUrl = model.signedUrl as string | undefined;
  if (!modelUrl) {
    if (model.storageProvider === 'r2') {
      modelUrl = getR2PublicUrlBase() + '/' + model.filePath;
    } else {
      const { data } = await supabase.storage
        .from('make-cf230d31-models')
        .createSignedUrl(model.filePath, 60 * 60 * 24 * 365);
      modelUrl = data?.signedUrl;
    }
    if (modelUrl) {
      model.signedUrl = modelUrl;
      await kv.set('model:' + model.id, model);
    }
  }
  if (!modelUrl) return null;

  const sceneRecord = await kv.get('scene:' + model.id);

  return {
    model: {
      id: model.id,
      name: model.name,
      description: model.description || '',
      fileName: model.fileName,
      format: model.format,
      fileSize: model.fileSize,
      thumbnail: model.thumbnail,
      signedUrl: modelUrl,
      ktx2Url: model.ktx2Url,
      ktx2Status: model.ktx2Status,
      isDemo: true,
      hasPassword: !!model.sharePasswordHash,
      scene: sceneRecord?.data ?? null,
    },
  };
};

// Make a model a public demo, or stop sharing it (Admin only).
app.patch('/make-server-cf230d31/models/:id/demo', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);
  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const modelId = c.req.param('id');
    const model = await kv.get(`model:${modelId}`);
    if (!model) {
      return c.json({ error: 'Model not found' }, 404);
    }

    const body = await c.req.json().catch(() => ({}));
    const enabled = body?.enabled === true;
    if (enabled) {
      model.isDemo = true;
      model.publicShareId = model.publicShareId || newShareId();

      // password: a string changes it ('' removes it), undefined keeps the current one.
      if (typeof body?.password === 'string') {
        const password = body.password.slice(0, 64);
        if (password.length === 0) {
          delete model.sharePasswordHash;
          delete model.sharePasswordSalt;
        } else if (password.length < 4) {
          return c.json({ error: 'Password must be at least 4 characters' }, 400);
        } else {
          const salt = newShareId();
          model.sharePasswordSalt = salt;
          model.sharePasswordHash = await hashSharePassword(password, salt);
        }
      }
    } else {
      // The share id stays: every model keeps its permanent QR link. Turning demo off
      // only removes the password, so the link opens without one again.
      model.isDemo = false;
      delete model.sharePasswordHash;
      delete model.sharePasswordSalt;
    }
    await kv.set(`model:${modelId}`, model);

    await logAuditEvent(
      user.id,
      user.user_metadata?.username || 'admin',
      enabled ? 'MODEL_DEMO_SHARED' : 'MODEL_DEMO_UNSHARED',
      model.name,
      enabled ? `Shared "${model.name}" as a public demo` : `Stopped sharing "${model.name}" as a public demo`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({ model: publicModelView(model) });
  } catch (error) {
    console.error('Demo toggle error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Public, no login: the one model behind a demo share id. Returns only what the viewer
// needs to load it - never the uploader, client assignments or storage paths.
// Public, no login: the one model behind a demo share id. When the link is password
// protected this returns { locked: true, name } and nothing else - the viewer then posts
// the password to /unlock below and only then receives the model.
app.get('/make-server-cf230d31/public/demo/:shareId', async (c) => {
  try {
    const shareId = c.req.param('shareId');
    if (!/^[a-f0-9]{32}$/.test(shareId)) {
      return c.json({ error: 'Demo not found' }, 404);
    }
    const allModels = await kv.getByPrefix('model:');
    const model = allModels.find((m: any) => m?.publicShareId === shareId);
    if (!model) {
      return c.json({ error: 'Demo not found' }, 404);
    }

    if (model.sharePasswordHash) {
      return c.json({ locked: true, name: model.name || 'Private model' });
    }

    const payload = await buildDemoPayload(model);
    if (!payload) {
      return c.json({ error: 'Demo model file is unavailable' }, 404);
    }
    return c.json(payload);
  } catch (error) {
    console.error('Public demo fetch error:', error);
    return c.json({ error: 'Failed to load demo' }, 500);
  }
});

// Unlock a password-protected demo link. Success returns the same payload the open GET does.
// Repeated wrong guesses are throttled per link so a password can't be brute-forced.
app.post('/make-server-cf230d31/public/demo/:shareId/unlock', async (c) => {
  try {
    const shareId = c.req.param('shareId');
    if (!/^[a-f0-9]{32}$/.test(shareId)) {
      return c.json({ error: 'Demo not found' }, 404);
    }

    const attemptsKey = 'demo_attempts:' + shareId;
    const stored = await kv.get(attemptsKey);
    const now = Date.now();
    const fresh = !stored || !stored.first || now - stored.first > DEMO_UNLOCK_WINDOW_MS;
    const attempts = fresh ? { count: 0, first: now } : stored;
    if (attempts.count >= DEMO_UNLOCK_MAX_ATTEMPTS) {
      return c.json({ error: 'Too many attempts. Please wait a few minutes and try again.' }, 429);
    }

    const body = await c.req.json().catch(() => ({}));
    const password = typeof body?.password === 'string' ? body.password.slice(0, 128) : '';
    if (!password) {
      return c.json({ error: 'Password required' }, 400);
    }

    const allModels = await kv.getByPrefix('model:');
    const model = allModels.find((m: any) => m?.publicShareId === shareId);
    if (!model) {
      return c.json({ error: 'Demo not found' }, 404);
    }

    if (!model.sharePasswordHash) {
      // The password was removed while this page was open - just show it.
      const payload = await buildDemoPayload(model);
      return payload ? c.json(payload) : c.json({ error: 'Demo model file is unavailable' }, 404);
    }

    const actual = await hashSharePassword(password, model.sharePasswordSalt || '');
    if (actual !== model.sharePasswordHash) {
      await kv.set(attemptsKey, { ...attempts, count: attempts.count + 1 });
      return c.json({ error: 'Wrong password' }, 401);
    }

    await kv.del(attemptsKey);
    const payload = await buildDemoPayload(model);
    if (!payload) {
      return c.json({ error: 'Demo model file is unavailable' }, 404);
    }
    return c.json(payload);
  } catch (error) {
    console.error('Demo unlock error:', error);
    return c.json({ error: 'Failed to unlock demo' }, 500);
  }
});

// Queues the (best-effort, async) server-side KTX2 re-encode for an already-uploaded
// model - see components/utils/directModelUpload.ts's queueKtx2Optimize (the caller,
// right after finalize-model-upload succeeds) and server.js's /optimize-ktx2 (the actual
// worker) for the rest of this flow. This endpoint only ever kicks the job off and returns
// immediately - it does not wait for the encode itself, which can take real time (a native
// encoder, but still genuine CPU work) and would otherwise risk this Edge Function's own
// execution limit.
app.post('/make-server-cf230d31/queue-ktx2-optimize', async (c) => {
  const { error } = await verifyAdmin(c.req.raw);
  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const { modelId, r2Key } = await c.req.json();
    if (!modelId || !r2Key) {
      return c.json({ error: 'Missing modelId or r2Key' }, 400);
    }

    const model = await kv.get(`model:${modelId}`);
    if (!model) {
      return c.json({ error: 'Model not found' }, 404);
    }

    model.ktx2Status = 'pending';
    await kv.set(`model:${modelId}`, model);

    // Fire-and-forget from this endpoint's own perspective (the caller/browser doesn't
    // wait on this either - see queueKtx2Optimize's own comment), but DOES await the
    // worker's initial 202 ack here, since that's fast (server.js responds before doing
    // any real work) and confirms the job was actually accepted rather than silently
    // lost to a network error this Edge Function would otherwise never learn about.
    const workerUrl = getEnvOrThrow('KTX2_WORKER_URL').replace(/\/+$/, '');
    const internalSecret = getEnvOrThrow('INTERNAL_WORKER_SECRET');
    try {
      const workerResponse = await fetch(`${workerUrl}/optimize-ktx2`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({ modelId, r2Key }),
      });
      if (!workerResponse.ok) {
        throw new Error(`Worker responded ${workerResponse.status}`);
      }
    } catch (workerError) {
      console.error('Failed to reach KTX2 worker:', workerError);
      model.ktx2Status = 'failed';
      await kv.set(`model:${modelId}`, model);
      return c.json({ error: 'Could not reach optimization worker' }, 502);
    }

    return c.json({ message: 'KTX2 optimization queued' });
  } catch (error) {
    console.error('Queue KTX2 optimize error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Callback from the Node/Railway KTX2 worker once a re-encode finishes (or fails) - see
// queue-ktx2-optimize above for the trigger side. Internal-secret-gated, not a user
// session (see verifyInternalSecret's own comment) - this is a server-to-server call with
// no logged-in user behind it. Never touches the model's existing signedUrl/filePath, so
// the original WebP version keeps serving unconditionally regardless of this outcome.
app.post('/make-server-cf230d31/models/:id/ktx2-ready', async (c) => {
  if (!verifyInternalSecret(c.req.raw)) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  try {
    const modelId = c.req.param('id');
    const model = await kv.get(`model:${modelId}`);
    if (!model) {
      return c.json({ error: 'Model not found' }, 404);
    }

    const { status, ktx2Key } = await c.req.json();
    if (status === 'ready' && ktx2Key) {
      model.ktx2Status = 'ready';
      model.ktx2Url = `${getR2PublicUrlBase()}/${ktx2Key}`;
    } else {
      model.ktx2Status = 'failed';
    }
    await kv.set(`model:${modelId}`, model);

    return c.json({ message: 'KTX2 status updated' });
  } catch (error) {
    console.error('KTX2 ready callback error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Get clients (Admin only)
app.get('/make-server-cf230d31/clients', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);
  
  if (error) {
    return c.json({ error }, 401);
  }
  
  try {
    const allUsers = await kv.getByPrefix('user:');
    const clients = allUsers.filter(userData => userData.role === 'client');

    return c.json({ clients });

  } catch (error) {
    console.error('Clients fetch error:', error);
    return c.json({ error: 'Failed to fetch clients' }, 500);
  }
});

// Delete client (Admin only) - previously the frontend only removed the row from
// local React state with no server route backing it at all, so a "deleted" user
// silently reappeared on the next refetch. Refuses to delete a client that still has
// models assigned (mirrors the guard already in ClientsPage.tsx), and removes both
// the Supabase Auth account and the KV profile record.
app.delete('/make-server-cf230d31/clients/:id', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const clientId = c.req.param('id');
    const client = await kv.get(`user:${clientId}`);

    if (!client || client.role !== 'client') {
      return c.json({ error: 'Client not found' }, 404);
    }

    if (client.assignedModels && client.assignedModels.length > 0) {
      return c.json({ error: 'Cannot delete a user with assigned models' }, 400);
    }

    const { error: deleteError } = await supabase.auth.admin.deleteUser(clientId);
    if (deleteError) {
      console.error('Auth user delete error:', deleteError);
      return c.json({ error: 'Failed to delete account' }, 500);
    }

    await kv.del(`user:${clientId}`);

    await logAuditEvent(
      user.id,
      user.user_metadata?.username || 'admin',
      'USER_DELETED',
      client.username || client.name || clientId,
      `Deleted client account: ${client.username || client.email}`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({ message: 'Client deleted successfully' });

  } catch (error) {
    console.error('Delete client error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Activate/deactivate client (Admin only) - previously toggled a local-only React
// state flag with no server route, so it reverted on refetch. This actually blocks
// sign-in when deactivated (via Supabase Auth's own ban mechanism) rather than being
// a cosmetic-only flag - lifting the ban (ban_duration: 'none') on reactivation.
app.patch('/make-server-cf230d31/clients/:id/status', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const clientId = c.req.param('id');
    const body = await c.req.json();
    const nextStatus: 'active' | 'inactive' = body?.status === 'inactive' ? 'inactive' : 'active';

    const client = await kv.get(`user:${clientId}`);
    if (!client || client.role !== 'client') {
      return c.json({ error: 'Client not found' }, 404);
    }

    const { error: banError } = await supabase.auth.admin.updateUserById(clientId, {
      ban_duration: nextStatus === 'inactive' ? '876000h' : 'none'
    });
    if (banError) {
      console.error('Status update auth error:', banError);
      return c.json({ error: 'Failed to update account status' }, 500);
    }

    client.status = nextStatus;
    await kv.set(`user:${clientId}`, client);

    await logAuditEvent(
      user.id,
      user.user_metadata?.username || 'admin',
      nextStatus === 'active' ? 'USER_ACTIVATED' : 'USER_DEACTIVATED',
      client.username || client.name || clientId,
      `${nextStatus === 'active' ? 'Activated' : 'Deactivated'} client account: ${client.username || client.email}`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({ message: 'Status updated', status: nextStatus });

  } catch (error) {
    console.error('Update client status error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Reset a client's password (Admin only) - the "Password" button on the Clients page
// used to just prompt() for a value and show a success toast with no backend call at
// all, silently leaving the client's real password unchanged. Uses the same
// service-role admin client already relied on above for ban/unban.
app.patch('/make-server-cf230d31/clients/:id/password', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const clientId = c.req.param('id');
    const body = await c.req.json();
    const newPassword = typeof body?.password === 'string' ? body.password : '';
    if (newPassword.length < 6) {
      return c.json({ error: 'Password must be at least 6 characters' }, 400);
    }

    const client = await kv.get(`user:${clientId}`);
    if (!client || client.role !== 'client') {
      return c.json({ error: 'Client not found' }, 404);
    }

    const { error: updateError } = await supabase.auth.admin.updateUserById(clientId, {
      password: newPassword
    });
    if (updateError) {
      console.error('Password reset auth error:', updateError);
      return c.json({ error: 'Failed to update password' }, 500);
    }

    await logAuditEvent(
      user.id,
      user.user_metadata?.username || 'admin',
      'USER_PASSWORD_RESET',
      client.username || client.name || clientId,
      `Reset password for client account: ${client.username || client.email}`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );

    return c.json({ message: 'Password updated' });

  } catch (error) {
    console.error('Reset client password error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Assign model to client (Admin only)
app.post('/make-server-cf230d31/assign-model', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);
  
  if (error) {
    return c.json({ error }, 401);
  }
  
  try {
    const { modelId, clientUsernames } = await c.req.json();
    
    const model = await kv.get(`model:${modelId}`);
    if (!model) {
      return c.json({ error: 'Model not found' }, 404);
    }
    
    // Update model's assigned clients
    model.assignedClients = clientUsernames;
    await kv.set(`model:${modelId}`, model);
    
    // Update clients' assigned models
    const allUsers = await kv.getByPrefix('user:');
    for (const userData of allUsers) {
      if (userData.role === 'client') {
        userData.assignedModels = userData.assignedModels || [];
        
        if (clientUsernames.includes(userData.username)) {
          // Add model if not already assigned
          if (!userData.assignedModels.includes(modelId)) {
            userData.assignedModels.push(modelId);
          }
        } else {
          // Remove model if previously assigned
          userData.assignedModels = userData.assignedModels.filter(id => id !== modelId);
        }
        
        await kv.set(`user:${userData.id}`, userData);
      }
    }
    
    // Log audit event
    await logAuditEvent(
      user.id,
      user.user_metadata?.username || 'admin',
      'MODEL_ASSIGNED',
      `${sanitizeInput(model.name)} → ${clientUsernames.map(sanitizeInput).join(', ')}`,
      `Assigned model to clients: ${clientUsernames.map(sanitizeInput).join(', ')}`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );
    
    return c.json({ message: 'Model assigned successfully' });
    
  } catch (error) {
    console.error('Assignment error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Get audit logs (Admin only)
app.get('/make-server-cf230d31/audit-logs', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);
  
  if (error) {
    return c.json({ error }, 401);
  }
  
  try {
    const logs = await kv.getByPrefix('audit_log:');
    
    // Sort by timestamp (most recent first)
    logs.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    
    return c.json({ logs });
    
  } catch (error) {
    console.error('Audit logs fetch error:', error);
    return c.json({ error: 'Failed to fetch audit logs' }, 500);
  }
});

// Update model view count
app.post('/make-server-cf230d31/models/:id/view', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);
  
  if (error) {
    return c.json({ error }, 401);
  }
  
  try {
    const modelId = c.req.param('id');
    const model = await kv.get(`model:${modelId}`);
    
    if (!model) {
      return c.json({ error: 'Model not found' }, 404);
    }
    
    // Check if user has access to this model
    const userRole = user.user_metadata?.role || 'client';
    if (userRole !== 'admin' && !model.assignedClients.includes(user.user_metadata?.username)) {
      return c.json({ error: 'Access denied' }, 403);
    }
    
    // Increment view count
    model.views = (model.views || 0) + 1;
    await kv.set(`model:${modelId}`, model);
    
    // Log audit event
    await logAuditEvent(
      user.id,
      user.user_metadata?.username || 'user',
      'MODEL_VIEWED',
      model.name,
      `Viewed model in workspace`,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );
    
    return c.json({ message: 'View recorded', views: model.views });
    
  } catch (error) {
    console.error('View update error:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// System stats (Admin only)
app.get('/make-server-cf230d31/stats', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);
  
  if (error) {
    return c.json({ error }, 401);
  }
  
  try {
    const models = await kv.getByPrefix('model:');
    const users = await kv.getByPrefix('user:');
    const clients = users.filter(u => u.role === 'client');
    const logs = await kv.getByPrefix('audit_log:');
    
    // Counted from what each model record reports: its file size plus its thumbnail's size
    // (recorded from now on - thumbnails uploaded before that have no stored size, so this
    // total is a floor rather than a guess, and the client says so in the Storage tab). The
    // old figure was model files only, from records that never counted thumbnails at all.
    const modelBytes = models.reduce((sum, model) => sum + (model.fileSize || 0), 0);
    const thumbnailBytes = models.reduce((sum, model) => sum + (model.thumbnailSize || 0), 0);
    const totalSize = modelBytes + thumbnailBytes;
    const storageByModel = models
      .map((model) => ({
        id: model.id,
        name: model.name,
        bytes: (model.fileSize || 0) + (model.thumbnailSize || 0),
        provider: model.storageProvider || 'supabase',
        uploadDate: model.uploadDate,
      }))
      .sort((a, b) => b.bytes - a.bytes);
    const recentLogs = logs.filter(log => {
      const logTime = new Date(log.timestamp).getTime();
      const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);
      return logTime > oneDayAgo;
    });
    
    const stats = {
      totalModels: models.length,
      totalClients: clients.length,
      totalUsers: users.length,
      storageUsed: (totalSize / (1024 * 1024 * 1024)).toFixed(2) + ' GB',
      storageBytes: totalSize,
      modelBytes,
      thumbnailBytes,
      storageModelCount: models.length,
      // Largest ten, for the admin Storage tab's breakdown.
      storageByModel: storageByModel.slice(0, 10),
      totalViews: models.reduce((sum, model) => sum + (model.views || 0), 0),
      recentActivity: recentLogs.length,
      errorCount: logs.filter(log => log.severity === 'error').length,
      warningCount: logs.filter(log => log.severity === 'warning').length
    };
    
    return c.json({ stats });
    
  } catch (error) {
    console.error('Stats fetch error:', error);
    return c.json({ error: 'Failed to fetch stats' }, 500);
  }
});

// Error handler
app.onError((err, c) => {
  console.error('Server error:', err);
  return c.json({ error: 'Internal server error' }, 500);
});

// IoT API Endpoints

// Get all sensors
app.get('/make-server-cf230d31/api/iot/sensors', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    const sensors = iotService.getAllSensors();

    return c.json({ sensors });

  } catch (error) {
    console.error('IoT sensors fetch error:', error);
    return c.json({ error: 'Failed to fetch sensors' }, 500);
  }
});

// Get all devices
// Get audit logs (already written by logAuditEvent() throughout this file, but never
// exposed via a route until now - the admin Audit Logs page showed static mock data)
// Get annotations for a workspace
// NOTE: registered under /make-server-cf230d31/... like every other route in
// this file, since Supabase routes the whole /functions/v1/make-server-cf230d31/*
// path to this one function - a bare /api/annotations/:roomId (missing that
// prefix) never matched any real incoming request and 404'd unconditionally.
app.get('/make-server-cf230d31/api/annotations/:roomId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const annotations = await kv.getByPrefix(`annotation:${roomId}:`);
    return c.json({ annotations: annotations || [] });
  } catch (error) {
    console.error('Annotations fetch error:', error);
    return c.json({ error: 'Failed to fetch annotations' }, 500);
  }
});

// Create an annotation
app.post('/make-server-cf230d31/api/annotations/:roomId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const { text, position, restoreOf } = await c.req.json();

    // Undo of a delete asks for the note's own archived copy by id (see the DELETE route).
    // The archive is authoritative for author and createdAt so an undo keeps the note's
    // original attribution and place in the list - a client must not be able to name an
    // author, which is why this is not simply "accept createdAt/authorName from the body".
    // Falls through to a normal create if the archive has been cleared.
    if (typeof restoreOf === 'string' && restoreOf) {
      const archived = await kv.get(`annotation_archive:${roomId}:${restoreOf}`);
      if (archived) {
        const userRole = user.user_metadata?.role || 'client';
        if (archived.authorId !== user.id && userRole !== 'admin') {
          return c.json({ error: 'Access denied' }, 403);
        }
        const annotation = { ...archived };
        delete annotation.deletedAt;
        annotation.id = annotation.id || restoreOf;
        await kv.set(`annotation:${roomId}:${annotation.id}`, annotation);
        await kv.del(`annotation_archive:${roomId}:${restoreOf}`);
        return c.json({ message: 'Annotation restored', annotation });
      }
    }

    if (!text || !position) {
      return c.json({ error: 'text and position are required' }, 400);
    }

    const annotation = {
      id: `${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
      roomId,
      text: sanitizeInput(text),
      position,
      authorId: user.id,
      authorName: user.user_metadata?.username || user.email,
      createdAt: new Date().toISOString(),
    };

    await kv.set(`annotation:${roomId}:${annotation.id}`, annotation);

    return c.json({ message: 'Annotation created', annotation });
  } catch (error) {
    console.error('Annotation create error:', error);
    return c.json({ error: 'Failed to create annotation' }, 500);
  }
});

// Delete an annotation
app.delete('/make-server-cf230d31/api/annotations/:roomId/:annotationId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const roomId = c.req.param('roomId');
    const annotationId = c.req.param('annotationId');
    const key = `annotation:${roomId}:${annotationId}`;
    const annotation = await kv.get(key);

    if (!annotation) {
      return c.json({ error: 'Annotation not found' }, 404);
    }
    // Only the author or an admin can delete an annotation
    const userRole = user.user_metadata?.role || 'client';
    if (annotation.authorId !== user.id && userRole !== 'admin') {
      return c.json({ error: 'Access denied' }, 403);
    }

    // Keep a copy so an undo (POST's restoreOf) can bring the note back with its original id,
    // author and timestamp rather than as a brand-new note authored by whoever pressed
    // Ctrl+Z. Keyed by id, so a delete/undo/delete cycle overwrites instead of piling up.
    await kv.set(`annotation_archive:${roomId}:${annotationId}`, {
      ...annotation,
      deletedAt: new Date().toISOString(),
    });
    await kv.del(key);
    return c.json({ message: 'Annotation deleted' });
  } catch (error) {
    console.error('Annotation delete error:', error);
    return c.json({ error: 'Failed to delete annotation' }, 500);
  }
});

app.get('/make-server-cf230d31/api/admin/audit-logs', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const entries = await kv.getByPrefix('audit_log:');
    // Most recent first
    const logs = (entries || []).sort((a: any, b: any) =>
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
    return c.json({ logs });
  } catch (error) {
    console.error('Audit logs fetch error:', error);
    return c.json({ error: 'Failed to fetch audit logs' }, 500);
  }
});

// ---- Contact form enquiries ------------------------------------------------------
// The site's contact form used to only open the visitor's mail app (mailto:), which
// silently does nothing for anyone without one set up - enquiries were simply lost.
// Enquiries are now stored here and listed in the admin dashboard.
const ENQUIRY_LIMITS = { name: 120, email: 200, phone: 40, projectType: 120, plan: 120, message: 5000 };
const ENQUIRY_STATUSES = ['new', 'replied', 'archived'] as const;

app.post('/make-server-cf230d31/public/contact', async (c) => {
  try {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid request' }, 400);
    }
    // Honeypot: a hidden field real visitors never fill in. Pretend success so bots
    // don't learn to skip it.
    if (typeof body.website === 'string' && body.website.trim() !== '') {
      return c.json({ ok: true });
    }

    const field = (key: keyof typeof ENQUIRY_LIMITS) =>
      typeof body[key] === 'string' ? body[key].trim().slice(0, ENQUIRY_LIMITS[key]) : '';
    const enquiry = {
      name: field('name'),
      email: field('email'),
      phone: field('phone'),
      projectType: field('projectType'),
      plan: field('plan'),
      message: field('message'),
    };
    if (!enquiry.name || !enquiry.message || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(enquiry.email)) {
      return c.json({ error: 'Please include your name, a valid email address and a message.' }, 400);
    }

    // Basic flood protection: at most 5 enquiries per IP per hour.
    const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
    const hourKey = `enquiry_rate:${ip}:${new Date().toISOString().slice(0, 13)}`;
    const count = Number((await kv.get(hourKey)) || 0);
    if (count >= 5) {
      return c.json({ error: 'Too many enquiries from your connection. Please email us directly.' }, 429);
    }
    await kv.set(hourKey, count + 1);

    const createdAt = new Date().toISOString();
    const id = `${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    await kv.set(`enquiry:${id}`, {
      id,
      ...enquiry,
      status: 'new',
      createdAt,
      userAgent: (c.req.header('user-agent') || '').slice(0, 300),
    });
    return c.json({ ok: true });
  } catch (error) {
    console.error('Contact enquiry error:', error);
    return c.json({ error: 'Could not send your enquiry' }, 500);
  }
});

app.get('/make-server-cf230d31/api/admin/enquiries', async (c) => {
  const { error } = await verifyAdmin(c.req.raw);
  if (error) {
    return c.json({ error }, 401);
  }
  try {
    const enquiries = (await kv.getByPrefix('enquiry:'))
      .filter((e: any) => e && e.id)
      .sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return c.json({ enquiries });
  } catch (error) {
    console.error('Enquiries fetch error:', error);
    return c.json({ error: 'Failed to load enquiries' }, 500);
  }
});

app.patch('/make-server-cf230d31/api/admin/enquiries/:id', async (c) => {
  const { error } = await verifyAdmin(c.req.raw);
  if (error) {
    return c.json({ error }, 401);
  }
  try {
    const id = c.req.param('id');
    const { status } = await c.req.json();
    if (!ENQUIRY_STATUSES.includes(status)) {
      return c.json({ error: 'Invalid status' }, 400);
    }
    const existing = await kv.get(`enquiry:${id}`);
    if (!existing) {
      return c.json({ error: 'Enquiry not found' }, 404);
    }
    await kv.set(`enquiry:${id}`, { ...existing, status });
    return c.json({ ok: true });
  } catch (error) {
    console.error('Enquiry update error:', error);
    return c.json({ error: 'Failed to update enquiry' }, 500);
  }
});

// --- Units / offers inventory -------------------------------------------------
// The unit list is admin-owned and public to read: the workspace and the public
// /demo/:shareId viewer both need it without a login, exactly like the demo model
// endpoint above. Writes stay behind verifyAdmin and are sanitised here, because the
// browser is never the source of truth for what a client is allowed to see.
const MAX_UNIT_FLOORS = 40;
const MAX_UNITS = 400;
const MAX_TEXT = 120;

function cleanText(value: unknown, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_TEXT);
}

function cleanNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// A floor's manual slice height and the camera view the admin framed with "Use view".
// These two are what make the floor controls line up with the building, and they were being
// dropped right here: every publish returned a config without them, so the admin's own
// "Use view" reverted to "auto" a moment after it was set and client links never got it.
const sanitiseFiniteNumber = (value: any): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;

const sanitiseVec3 = (value: any): { x: number; y: number; z: number } | null => {
  if (!value || typeof value !== 'object') return null;
  const x = sanitiseFiniteNumber(value.x);
  const y = sanitiseFiniteNumber(value.y);
  const z = sanitiseFiniteNumber(value.z);
  if (x === null || y === null || z === null) return null;
  const clamp = (n: number) => Math.max(-100_000, Math.min(100_000, n));
  return { x: clamp(x), y: clamp(y), z: clamp(z) };
};

function sanitiseFloorView(raw: any): any | null {
  if (!raw || typeof raw !== 'object') return null;
  const position = sanitiseVec3(raw.position);
  if (!position) return null;
  const view: any = { position };
  const rotation = sanitiseVec3(raw.rotation);
  if (rotation) view.rotation = rotation;
  const target = sanitiseVec3(raw.target);
  if (target) view.target = target;
  const alpha = sanitiseFiniteNumber(raw.alpha);
  if (alpha !== null) view.alpha = alpha;
  const beta = sanitiseFiniteNumber(raw.beta);
  if (beta !== null) view.beta = beta;
  const radius = sanitiseFiniteNumber(raw.radius);
  if (radius !== null) view.radius = Math.max(0.01, radius);
  return view;
}

function sanitiseUnitsPayload(raw: any): any | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.floors) || !Array.isArray(raw.units)) return null;

  const seenLevels = new Set<number>();
  const floors = raw.floors.slice(0, MAX_UNIT_FLOORS).map((f: any) => {
    const level = Math.round(cleanNumber(f?.level, 0, -99, 999));
    const floor: any = { level, name: cleanText(f?.name) };
    const height = sanitiseFiniteNumber(f?.height);
    if (height !== null) floor.height = Math.max(-1000, Math.min(5000, height));
    const view = sanitiseFloorView(f?.view);
    if (view) floor.view = view;
    return floor;
  }).filter((f: any) => {
    if (seenLevels.has(f.level)) return false;
    seenLevels.add(f.level);
    return true;
  });

  const units = raw.units.slice(0, MAX_UNITS).map((u: any, index: number) => {
    const status = u?.status === 'reserved' || u?.status === 'sold' ? u.status : 'available';
    const focus = u?.focus ?? {};
    return {
      id: cleanText(u?.id) || `u_${index}`,
      code: cleanText(u?.code) || `Unit ${index + 1}`,
      floor: Math.round(cleanNumber(u?.floor, floors[0]?.level ?? 1, -99, 999)),
      faces: cleanText(u?.faces),
      levels: Math.round(cleanNumber(u?.levels, 1, 1, 20)),
      area: Math.round(cleanNumber(u?.area, 0, 0, 10_000_000)),
      price: Math.round(cleanNumber(u?.price, 0, 0, 1_000_000_000_000)),
      bedrooms: Math.round(cleanNumber(u?.bedrooms, 0, 0, 100)),
      status,
      focus: {
        x: cleanNumber(focus?.x, 0, -5, 5),
        y: cleanNumber(focus?.y, 0, -5, 5),
        z: cleanNumber(focus?.z, 0.26, -5, 5),
        zoom: cleanNumber(focus?.zoom, 0.9, 0.05, 20),
        ...(Number.isFinite(focus?.alpha) ? { alpha: cleanNumber(focus.alpha, 0, -Math.PI * 4, Math.PI * 4) } : {}),
        ...(Number.isFinite(focus?.beta) ? { beta: cleanNumber(focus.beta, 0, 0, Math.PI) } : {}),
      },
    };
  });

  // Only keep units whose floor still exists - the editor already enforces it, this is
  // the belt-and-braces copy for direct API callers.
  const validLevels = new Set(floors.map((f: any) => f.level));
  return {
    version: 1,
    floors,
    units: validLevels.size === 0 ? [] : units.filter((u: any) => validLevels.has(u.floor)),
  };
}

// Where one model's inventory lives. Per model: 'units:<modelId>'. The old global
// 'units_config' key is no longer used as a cross-model fallback: every client link was
// being shown whatever had last been published for any model ("ellarukum onne thaa
// kaatuthu" - floors that belonged to a different building). A model now shows only its
// own published floors and units, and the shared key is read only when a caller asks
// without naming a model at all (older integrations, not the workspace).
const unitsKeyFor = (modelId?: string | null) => (modelId ? 'units:' + modelId : 'units_config');
const isValidModelId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

// Public read: a model's published inventory (?model=<modelId>), no login.
app.get('/make-server-cf230d31/public/units', async (c) => {
  try {
    const modelId = c.req.query('model');
    if (isValidModelId(modelId)) {
      const scoped = await kv.get(unitsKeyFor(modelId));
      // Same answer whether this model has never been published or was published empty -
      // never another model's inventory.
      return scoped
        ? c.json({ config: scoped, scope: 'model' })
        : c.json({ config: null, scope: 'none' });
    }
    const shared = await kv.get('units_config');
    return c.json({ config: shared || null, scope: shared ? 'shared' : 'none' });
  } catch (error) {
    console.error('Units fetch error:', error);
    return c.json({ error: 'Failed to fetch units' }, 500);
  }
});

// Admin write: publish one model's inventory, or the shared fallback when no modelId is sent.
app.put('/make-server-cf230d31/api/admin/units', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);
  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const body = await c.req.json();
    const modelId = isValidModelId(body?.modelId) ? body.modelId : '';
    // Publishing without a model is what silently wrote one list that every client link
    // then showed. 'default-model' is the workspace's own placeholder for "nothing is
    // loaded yet", not a real model, so it is refused too.
    if (!modelId || modelId === 'default-model') {
      return c.json({ error: 'Open the model you want these floors for, then publish again' }, 400);
    }
    const config = sanitiseUnitsPayload(body?.config ?? body);
    if (!config) {
      return c.json({ error: 'Invalid units configuration' }, 400);
    }
    const key = unitsKeyFor(modelId);
    const stored = { ...config, ...(modelId ? { modelId } : {}), updatedAt: new Date().toISOString() };
    await kv.set(key, stored);
    await logAuditEvent(
      user.id,
      user.user_metadata?.username || user.email,
      'UNITS_PUBLISHED',
      key,
      'Published ' + config.units.length + ' unit(s) across ' + config.floors.length + ' floor(s)' + (modelId ? ' for model ' + modelId : ' (shared)'),
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );
    return c.json({ message: 'Units published', config: stored, scope: modelId ? 'model' : 'shared' });
  } catch (error) {
    console.error('Units publish error:', error);
    return c.json({ error: 'Failed to save units' }, 500);
  }
});

// Get admin settings
app.get('/make-server-cf230d31/api/admin/settings', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const settings = await kv.get('admin_settings');
    return c.json({ settings: settings || null });
  } catch (error) {
    console.error('Admin settings fetch error:', error);
    return c.json({ error: 'Failed to fetch settings' }, 500);
  }
});

// Save admin settings
app.put('/make-server-cf230d31/api/admin/settings', async (c) => {  const { error, user } = await verifyAdmin(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const settings = await c.req.json();
    await kv.set('admin_settings', settings);
    return c.json({ message: 'Settings saved successfully' });
  } catch (error) {
    console.error('Admin settings save error:', error);
    return c.json({ error: 'Failed to save settings' }, 500);
  }
});

// ---- Site plot map (one per model) --------------------------------------

const plotMapKeyFor = (modelId: string) => 'plotmap:' + modelId;
const MAX_PLOTMAP_IMAGE_CHARS = 4_000_000; // ~3 MB of base64 drawing

app.get('/make-server-cf230d31/public/plotmap', async (c) => {
  const modelId = c.req.query('model');
  if (!isValidModelId(modelId)) return c.json({ config: null });
  try {
    const config = await kv.get(plotMapKeyFor(modelId));
    if (config) c.header('Cache-Control', 'public, max-age=60');
    return c.json({ config: config || null });
  } catch (error) {
    console.error('Plot map fetch error:', error);
    return c.json({ error: 'Failed to fetch the plot map' }, 500);
  }
});

app.put('/make-server-cf230d31/api/admin/plotmap', async (c) => {
  const { error, user } = await verifyAdmin(c.req.raw);
  if (error) return c.json({ error }, 401);

  try {
    const body = await c.req.json();
    const modelId = isValidModelId(body?.modelId) ? body.modelId : '';
    if (!modelId) return c.json({ error: 'modelId is required' }, 400);
    const raw = body?.config;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.plots)) {
      return c.json({ error: 'Invalid plot map' }, 400);
    }
    if (typeof raw.image !== 'string' || raw.image.length > MAX_PLOTMAP_IMAGE_CHARS) {
      return c.json({ error: 'The drawing is too large to store - re-upload it as a JPEG' }, 413);
    }

    const toNum = (value: unknown, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
    const plots = raw.plots.slice(0, 500).map((plot: any) => ({
      id: typeof plot?.id === 'string' ? plot.id.slice(0, 64) : String(Math.random()).slice(2),
      number: typeof plot?.number === 'string' ? plot.number.slice(0, 40) : '',
      points: Array.isArray(plot?.points)
        ? plot.points.slice(0, 60).map((p: any) => ({ x: toNum(p?.x), y: toNum(p?.y) }))
        : [],
      areaSqm: toNum(plot?.areaSqm),
      price: toNum(plot?.price),
      status: plot?.status === 'reserved' || plot?.status === 'sold' ? plot.status : 'available',
      ...(typeof plot?.note === 'string' && plot.note ? { note: plot.note.slice(0, 200) } : {}),
    }));

    const stored = {
      version: 1,
      realWidthM: toNum(raw.realWidthM),
      imageWidthPx: toNum(raw.imageWidthPx),
      imageHeightPx: toNum(raw.imageHeightPx),
      image: raw.image,
      plots,
      transform: {
        offsetX: toNum(raw?.transform?.offsetX),
        offsetZ: toNum(raw?.transform?.offsetZ),
        rotationDeg: toNum(raw?.transform?.rotationDeg),
      },
      updatedAt: new Date().toISOString(),
      modelId,
    };

    await kv.set(plotMapKeyFor(modelId), stored);
    await logAuditEvent(
      user.id,
      user.user_metadata?.username || user.email,
      'PLOTMAP_PUBLISHED',
      plotMapKeyFor(modelId),
      'Published ' + plots.length + ' plot(s) for model ' + modelId,
      c.req.header('cf-connecting-ip') || 'unknown',
      c.req.header('user-agent') || 'unknown'
    );
    return c.json({ config: stored });
  } catch (error) {
    console.error('Plot map publish error:', error);
    return c.json({ error: 'Failed to save the plot map' }, 500);
  }
});

// ---- 360° tour viewpoints (one row per viewpoint) ------------------------

const panoramaKeyFor = (modelId: string, id: string) => 'panorama:' + modelId + ':' + id;
// Each face is its own row. A viewpoint's six faces used to travel and be stored as one
// blob, which made a single save a multi-megabyte write and made the tour list download
// every face of every view just to show names. Now the list reads only metadata, and a
// save writes six small rows ('panorama_face:' so they never match the 'panorama:' prefix).
const panoramaFaceKeyFor = (modelId: string, id: string, index: number) =>
  'panorama_face:' + modelId + ':' + id + ':' + index;
const panoramaFaceKeys = (modelId: string, id: string) =>
  [0, 1, 2, 3, 4, 5].map((index) => panoramaFaceKeyFor(modelId, id, index));
const isValidPanoramaId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const MAX_PANORAMA_FACE_CHARS = 600_000; // one compressed 720px JPEG face, base64

app.get('/make-server-cf230d31/public/panoramas', async (c) => {
  const modelId = c.req.query('model');
  if (!isValidModelId(modelId)) return c.json({ views: [] });
  try {
    const rows = await kv.getByPrefix('panorama:' + modelId + ':');
    const views = rows
      .filter((row: any) => row && typeof row.id === 'string')
      .map((row: any) => ({
        id: row.id,
        name: row.name || 'Viewpoint',
        position: row.position || { x: 0, y: 0, z: 0 },
        yawDeg: Number(row.yawDeg) || 0,
        updatedAt: row.updatedAt || null,
      }))
      .sort((a: any, b: any) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
    return c.json({ views });
  } catch (error) {
    console.error('Panorama list error:', error);
    return c.json({ error: 'Failed to fetch the tour' }, 500);
  }
});

app.get('/make-server-cf230d31/public/panorama', async (c) => {
  const modelId = c.req.query('model');
  const id = c.req.query('id');
  if (!isValidModelId(modelId) || !isValidPanoramaId(id)) return c.json({ view: null });
  try {
    const meta = await kv.get(panoramaKeyFor(modelId, id));
    if (!meta) return c.json({ view: null });
    // Faces live in their own rows. Read in key order rather than with one `in (...)`
    // query: a batched read returns rows in whatever order the database likes, and the
    // six faces are positional (px, py, pz, nx, ny, nz) - shuffling them would scramble
    // the skybox. A viewpoint stored before the split keeps them inline and still works.
    const faces = Array.isArray(meta.faces)
      ? meta.faces
      : await Promise.all(panoramaFaceKeys(modelId, id).map((key) => kv.get(key)));
    if (!Array.isArray(faces) || faces.length !== 6 || faces.some((face) => typeof face !== 'string' || !face)) {
      // Metadata without its faces means a save was interrupted - say so instead of sending
      // the viewer an empty skybox.
      return c.json({ view: null });
    }
    c.header('Cache-Control', 'public, max-age=300');
    return c.json({
      view: {
        id: meta.id,
        name: meta.name || 'Viewpoint',
        position: meta.position || { x: 0, y: 0, z: 0 },
        yawDeg: Number(meta.yawDeg) || 0,
        updatedAt: meta.updatedAt || null,
        modelId: meta.modelId,
        faces,
      },
    });
  } catch (error) {
    console.error('Panorama fetch error:', error);
    return c.json({ error: 'Failed to fetch the view' }, 500);
  }
});

app.put('/make-server-cf230d31/api/admin/panorama', async (c) => {
  const { error } = await verifyAdmin(c.req.raw);
  if (error) return c.json({ error }, 401);

  try {
    const body = await c.req.json();
    const modelId = isValidModelId(body?.modelId) ? body.modelId : '';
    const view = body?.view;
    if (!modelId || !view || !isValidPanoramaId(view.id)) {
      return c.json({ error: 'modelId and a valid view.id are required' }, 400);
    }
    if (!Array.isArray(view.faces) || view.faces.length !== 6) {
      return c.json({ error: 'A 360 view needs exactly six faces' }, 400);
    }
    const faces = view.faces.map((face: unknown) => (typeof face === 'string' ? face : ''));
    const oversized = faces.findIndex((face: string) => !face || face.length > MAX_PANORAMA_FACE_CHARS);
    if (oversized !== -1) {
      // Name the offending face and its real size - "a face is too large" was impossible to
      // act on from the client side.
      return c.json(
        {
          error: `Face ${oversized + 1} of 6 is ${Math.round((faces[oversized]?.length || 0) / 1024)} KB (limit ${Math.round(MAX_PANORAMA_FACE_CHARS / 1024)} KB)`,
        },
        413,
      );
    }

    const stored = {
      id: view.id,
      name: typeof view.name === 'string' && view.name ? view.name.slice(0, 80) : 'Viewpoint',
      position: {
        x: Number(view?.position?.x) || 0,
        y: Number(view?.position?.y) || 0,
        z: Number(view?.position?.z) || 0,
      },
      yawDeg: Number(view.yawDeg) || 0,
      updatedAt: new Date().toISOString(),
      modelId,
    };

    // Faces first, metadata last: the tour list reads metadata, so an interrupted save can
    // never leave a viewpoint listed that has no images behind it.
    const keys = panoramaFaceKeys(modelId, view.id);
    await Promise.all(keys.map((key, index) => kv.set(key, faces[index])));
    await kv.set(panoramaKeyFor(modelId, view.id), stored);
    return c.json({ view: { ...stored, faces } });
  } catch (error) {
    console.error('Panorama save error:', error);
    return c.json({ error: 'Failed to save the view' }, 500);
  }
});

app.delete('/make-server-cf230d31/api/admin/panorama', async (c) => {
  const { error } = await verifyAdmin(c.req.raw);
  if (error) return c.json({ error }, 401);

  try {
    const modelId = c.req.query('model');
    const id = c.req.query('id');
    if (!isValidModelId(modelId) || !isValidPanoramaId(id)) {
      return c.json({ error: 'model and id are required' }, 400);
    }
    // The metadata row and the six face rows go together - deleting only the metadata used
    // to leave the images behind in the table forever.
    await kv.mdel([panoramaKeyFor(modelId, id), ...panoramaFaceKeys(modelId, id)]);
    return c.json({ message: 'Viewpoint removed' });
  } catch (error) {
    console.error('Panorama delete error:', error);
    return c.json({ error: 'Failed to remove the view' }, 500);
  }
});

// Public read of the package prices and payment links saved from the admin dashboard.
// Only the `packages` slice of admin_settings is exposed - never the rest of the settings
// blob (notification prefs, profile, storage config). The site falls back to its shipped
// defaults when this is empty or unreachable.
app.get('/make-server-cf230d31/public/pricing', async (c) => {
  try {
    const settings = await kv.get('admin_settings');
    const packages = settings && typeof settings === 'object' ? (settings as any).packages ?? null : null;
    if (packages) {
      c.header('Cache-Control', 'public, max-age=60');
    }
    return c.json({ packages, updatedAt: (settings as any)?.pricingUpdatedAt ?? null });
  } catch (error) {
    console.error('Pricing fetch error:', error);
    return c.json({ error: 'Failed to fetch pricing' }, 500);
  }
});

app.get('/make-server-cf230d31/api/iot/devices', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    const devices = iotService.getAllDevices();

    return c.json({ devices });

  } catch (error) {
    console.error('IoT devices fetch error:', error);
    return c.json({ error: 'Failed to fetch devices' }, 500);
  }
});

// Get sensor value
app.get('/make-server-cf230d31/api/iot/sensors/:sensorId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const sensorId = c.req.param('sensorId');
    const iotService = getIoTService();
    const value = iotService.getSensorValue(sensorId);

    if (value === null) {
      return c.json({ error: 'Sensor not found' }, 404);
    }

    return c.json({ sensorId, value });

  } catch (error) {
    console.error('IoT sensor value fetch error:', error);
    return c.json({ error: 'Failed to fetch sensor value' }, 500);
  }
});

// Control device
app.post('/make-server-cf230d31/api/iot/devices/:deviceId/control', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const deviceId = c.req.param('deviceId');
    const { command } = await c.req.json();

    if (!['on', 'off', 'toggle'].includes(command)) {
      return c.json({ error: 'Invalid command' }, 400);
    }

    const iotService = getIoTService();
    const success = await iotService.controlDevice(deviceId, command);

    if (!success) {
      return c.json({ error: 'Failed to control device' }, 400);
    }

    return c.json({ message: 'Device controlled successfully', deviceId, command });

  } catch (error) {
    console.error('IoT device control error:', error);
    return c.json({ error: 'Failed to control device' }, 500);
  }
});

// Get energy history
app.get('/make-server-cf230d31/api/iot/energy-history', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const hours = parseInt(c.req.query('hours') || '24');
    const iotService = getIoTService();
    const history = iotService.getEnergyHistory(hours);

    return c.json({ history });

  } catch (error) {
    console.error('IoT energy history fetch error:', error);
    return c.json({ error: 'Failed to fetch energy history' }, 500);
  }
});

// Get sensor alerts
app.get('/make-server-cf230d31/api/iot/alerts', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    const alerts = iotService.getSensorAlerts();

    return c.json({ alerts });

  } catch (error) {
    console.error('IoT alerts fetch error:', error);
    return c.json({ error: 'Failed to fetch alerts' }, 500);
  }
});

// Get simulation status
app.get('/make-server-cf230d31/api/iot/simulation/status', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    const status = iotService.getSimulationStatus();

    return c.json({ status });

  } catch (error) {
    console.error('IoT simulation status fetch error:', error);
    return c.json({ error: 'Failed to fetch simulation status' }, 500);
  }
});

// Start simulation
app.post('/make-server-cf230d31/api/iot/simulation/start', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    iotService.startSimulation();

    return c.json({ message: 'IoT simulation started' });

  } catch (error) {
    console.error('IoT simulation start error:', error);
    return c.json({ error: 'Failed to start simulation' }, 500);
  }
});

// Stop simulation
app.post('/make-server-cf230d31/api/iot/simulation/stop', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    iotService.stopSimulation();

    return c.json({ message: 'IoT simulation stopped' });

  } catch (error) {
    console.error('IoT simulation stop error:', error);
    return c.json({ error: 'Failed to stop simulation' }, 500);
  }
});

// Update simulation config
app.put('/make-server-cf230d31/api/iot/simulation/config', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const config = await c.req.json();
    const iotService = getIoTService();
    iotService.updateSimulationConfig(config);

    return c.json({ message: 'Simulation config updated' });

  } catch (error) {
    console.error('IoT simulation config update error:', error);
    return c.json({ error: 'Failed to update simulation config' }, 500);
  }
});

// Export IoT data
app.get('/make-server-cf230d31/api/iot/export', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    const data = iotService.exportIoTData();

    return c.json({ data });

  } catch (error) {
    console.error('IoT data export error:', error);
    return c.json({ error: 'Failed to export IoT data' }, 500);
  }
});

// Simulate environmental conditions
app.post('/make-server-cf230d31/api/iot/environment/simulate', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    const conditions = await iotService.simulateEnvironmentalConditions();

    return c.json({ conditions });

  } catch (error) {
    console.error('IoT environmental simulation error:', error);
    return c.json({ error: 'Failed to simulate environmental conditions' }, 500);
  }
});

// Create automation rule
app.post('/make-server-cf230d31/api/iot/automation/rules', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const { trigger, action } = await c.req.json();
    const iotService = getIoTService();
    const ruleId = await iotService.createAutomationRule(trigger, action);

    return c.json({ message: 'Automation rule created', ruleId });

  } catch (error) {
    console.error('IoT automation rule creation error:', error);
    return c.json({ error: 'Failed to create automation rule' }, 500);
  }
});

// Execute automation rule
app.post('/make-server-cf230d31/api/iot/automation/rules/:ruleId/execute', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const ruleId = c.req.param('ruleId');
    const iotService = getIoTService();
    const success = await iotService.executeAutomationRule(ruleId);

    if (!success) {
      return c.json({ error: 'Rule not found or execution failed' }, 404);
    }

    return c.json({ message: 'Automation rule executed successfully' });

  } catch (error) {
    console.error('IoT automation rule execution error:', error);
    return c.json({ error: 'Failed to execute automation rule' }, 500);
  }
});

// Energy optimization
app.get('/make-server-cf230d31/api/iot/energy/optimize', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    const optimization = await iotService.optimizeEnergyUsage();

    return c.json({ optimization });

  } catch (error) {
    console.error('IoT energy optimization error:', error);
    return c.json({ error: 'Failed to optimize energy usage' }, 500);
  }
});

// Predictive maintenance
app.get('/make-server-cf230d31/api/iot/maintenance/predict', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    const predictions = await iotService.predictMaintenanceNeeds();

    return c.json({ predictions });

  } catch (error) {
    console.error('IoT predictive maintenance error:', error);
    return c.json({ error: 'Failed to predict maintenance needs' }, 500);
  }
});

// Create smart schedule
app.post('/make-server-cf230d31/api/iot/schedules', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const { deviceId, schedule } = await c.req.json();
    const iotService = getIoTService();
    const success = await iotService.createSmartSchedule(deviceId, schedule);

    if (!success) {
      return c.json({ error: 'Failed to create smart schedule' }, 400);
    }

    return c.json({ message: 'Smart schedule created successfully' });

  } catch (error) {
    console.error('IoT smart schedule creation error:', error);
    return c.json({ error: 'Failed to create smart schedule' }, 500);
  }
});

// Environmental impact analysis
app.get('/make-server-cf230d31/api/iot/environment/impact', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const iotService = getIoTService();
    const impact = await iotService.calculateEnvironmentalImpact();

    return c.json({ impact });

  } catch (error) {
    console.error('IoT environmental impact analysis error:', error);
    return c.json({ error: 'Failed to calculate environmental impact' }, 500);
  }
});

// Add custom sensor
app.post('/make-server-cf230d31/api/iot/sensors', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const sensor = await c.req.json();
    const iotService = getIoTService();
    iotService.addSensor(sensor);

    return c.json({ message: 'Sensor added successfully' });

  } catch (error) {
    console.error('IoT sensor addition error:', error);
    return c.json({ error: 'Failed to add sensor' }, 500);
  }
});

// Add custom device
app.post('/make-server-cf230d31/api/iot/devices', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const device = await c.req.json();
    const iotService = getIoTService();
    iotService.addDevice(device);

    return c.json({ message: 'Device added successfully' });

  } catch (error) {
    console.error('IoT device addition error:', error);
    return c.json({ error: 'Failed to add device' }, 500);
  }
});

// Remove sensor
app.delete('/make-server-cf230d31/api/iot/sensors/:sensorId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const sensorId = c.req.param('sensorId');
    const iotService = getIoTService();
    const success = iotService.removeSensor(sensorId);

    if (!success) {
      return c.json({ error: 'Sensor not found' }, 404);
    }

    return c.json({ message: 'Sensor removed successfully' });

  } catch (error) {
    console.error('IoT sensor removal error:', error);
    return c.json({ error: 'Failed to remove sensor' }, 500);
  }
});

// Remove device
app.delete('/make-server-cf230d31/api/iot/devices/:deviceId', async (c) => {
  const { error, user } = await verifyUser(c.req.raw);

  if (error) {
    return c.json({ error }, 401);
  }

  try {
    const deviceId = c.req.param('deviceId');
    const iotService = getIoTService();
    const success = iotService.removeDevice(deviceId);

    if (!success) {
      return c.json({ error: 'Device not found' }, 404);
    }

    return c.json({ message: 'Device removed successfully' });

  } catch (error) {
    console.error('IoT device removal error:', error);
    return c.json({ error: 'Failed to remove device' }, 500);
  }
});

// 404 handler
app.notFound((c) => {
  return c.json({ error: 'Not found' }, 404);
});

Deno.serve(app.fetch);
