import React, { useRef, useState } from 'react';
import { QRCodeCanvas } from 'qrcode.react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Badge } from '../ui/badge';
import { ImageWithFallback } from '../figma/ImageWithFallback';
import { useApp } from '../../contexts/AppContext';
import { useApi, apiCall } from '../../hooks/useApi';
import { showToast } from '../utils/toast';
import {
  Search,
  Filter,
  Grid,
  List,
  Eye,
  Edit,
  Trash2,
  Users,
  Download,
  Calendar,
  FileType,
  HardDrive,
  Share2,
  Copy,
  ExternalLink,
  Lock,
  LockOpen
} from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { Label } from '../ui/label';

const tagsOf = (model: any): string[] => (Array.isArray(model?.tags) ? model.tags.map(String) : []);
const clientsOf = (model: any): string[] => (Array.isArray(model?.assignedClients) ? model.assignedClients : []);
const fileUrlOf = (model: any): string | null =>
  model?.modelUrl || model?.signedUrl || model?.url || model?.fileUrl || null;
const formatDate = (value: unknown) => {
  const d = value ? new Date(value as string) : null;
  return d && !isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
};

export function ModelsPage() {
  const navigate = useNavigate();
  const { setSelectedModel } = useApp();

  const navigateToUpload = () => navigate('/admin/upload');
  const [searchTerm, setSearchTerm] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [selectedFilter, setSelectedFilter] = useState('all');
  const [selectedModels, setSelectedModels] = useState<string[]>([]);

  // Fetch models from backend
  const { data: modelsResponse, loading, error, refetch } = useApi<{ models: any[] }>('/models');
  const [models, setModels] = useState<any[]>([]);

  // Real data only - this used to fall back to hardcoded sample models ("Modern
  // Conference Table" etc) on any fetch error, including a transient blip (cold Edge
  // Function start, a momentary 401 during token refresh). That made a real upload
  // look like it had vanished: the admin would navigate away and back, hit one flaky
  // fetch, and see 6 fake models with no sign their actual upload ever existed, with
  // only a toast that auto-dismisses in a few seconds as the only clue. Now `models`
  // only ever reflects what the server actually returned, and a failed fetch shows an
  // explicit retry state below instead of silently substituting fake data.
  React.useEffect(() => {
    if (modelsResponse?.models) {
      setModels(modelsResponse.models);
    }
  }, [modelsResponse]);

  // Records from the server don't always carry every field (e.g. a client upload with
  // no description or tags) - reading .toLowerCase()/.some()/.length straight off them
  // threw during render and blanked the whole Models page.
  const term = searchTerm.toLowerCase();
  const filteredModels = models.filter(model => {
    const matchesSearch = String(model.name || '').toLowerCase().includes(term) ||
                         String(model.description || '').toLowerCase().includes(term) ||
                         tagsOf(model).some((tag) => tag.toLowerCase().includes(term));

    if (selectedFilter === 'all') return matchesSearch;
    if (selectedFilter === 'assigned') return matchesSearch && clientsOf(model).length > 0;
    if (selectedFilter === 'unassigned') return matchesSearch && clientsOf(model).length === 0;

    return matchesSearch;
  });

  const handleViewModel = async (model: any) => {
    try {
      await apiCall(`/models/${model.id}/view`, { method: 'POST' });
    } catch { /* ignore */ }
    // BabylonWorkspace reads selectedModel.modelUrl, but the /models API returns the
    // file location as signedUrl - without this mapping modelUrl is undefined, so the
    // workspace opens with nothing to load and silently falls back to its empty
    // placeholder ground+box instead of the actual uploaded model. Same fix already
    // applied in AppLayout.tsx/ClientDashboard.tsx for their own model-open paths.
    setSelectedModel({
      ...model,
      // Prefers ktx2Url once the server-side re-encode is ready - see the matching
      // comment on AppLayout.tsx's withModelUrl.
      modelUrl: (model?.ktx2Status === 'ready' && model?.ktx2Url)
        || model?.modelUrl || model?.signedUrl || model?.url || model?.fileUrl || null,
    });
    navigate('/workspace');
  };

  const handleSelectModel = (modelId: string | number) => {
    const idStr = modelId.toString();
    setSelectedModels(prev => 
      prev.includes(idStr) 
        ? prev.filter(id => id !== idStr)
        : [...prev, idStr]
    );
  };

  const handleDeleteModel = async (modelId: string | number) => {
    const model = models.find(m => m.id.toString() === modelId.toString());
    if (!confirm(`Delete "${model?.name}"? This action cannot be undone.`)) {
      return;
    }
    try {
      await apiCall(`/models/${modelId}`, { method: 'DELETE' });
      refetch();
      showToast.success(`"${model?.name}" deleted`);
    } catch (error) {
      // Previously fell back to removing the row from local state only, which showed
      // the delete as "successful" in the UI while the model still existed on the
      // server - it would silently reappear on the next refetch with no indication
      // anything had gone wrong. Report the real failure instead.
      console.error('Failed to delete model:', error);
      showToast.error(`Failed to delete "${model?.name}"`, 'The model still exists on the server - please try again');
    }
  };

  const handleEditModel = async (modelId: string | number) => {
    const model = models.find(m => m.id.toString() === modelId.toString());
    const newName = prompt('Enter new model name:', model?.name);
    if (!newName || !newName.trim()) return;
    const trimmed = newName.trim();
    try {
      // This used to only update local React state with no backend call - the rename
      // "took" visually but silently reverted on the next refetch (e.g. right after
      // deleting a different model on the same page), with nothing to explain why.
      await apiCall(`/models/${modelId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: trimmed }),
      });
      setModels(prev => prev.map(m =>
        m.id.toString() === modelId.toString()
          ? { ...m, name: trimmed }
          : m
      ));
      showToast.success('Model renamed');
    } catch (error) {
      console.error('Failed to rename model:', error);
      showToast.error('Failed to rename model', 'The name on the server is unchanged - please try again');
    }
  };

  // Public demo links: anyone with the link can open the model in the viewer without
  // logging in (read-only). Only admins can create or revoke a link.
  const [demoDialogModelId, setDemoDialogModelId] = useState<string | null>(null);
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoPassword, setDemoPassword] = useState('');
  const demoModel = demoDialogModelId ? models.find((m) => m.id.toString() === demoDialogModelId) : null;
  const demoLink = demoModel?.publicShareId
    ? `${window.location.origin}/demo/${demoModel.publicShareId}`
    : '';

  // `password`: undefined keeps the current one, '' removes it, anything else sets it.
  const setDemoSharing = async (modelId: string | number, enabled: boolean, password?: string) => {
    setDemoBusy(true);
    try {
      const result = await apiCall(`/models/${modelId}/demo`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled, ...(password !== undefined ? { password } : {}) }),
      });
      const updated = result?.model;
      setModels(prev => prev.map(m =>
        m.id.toString() === modelId.toString()
          ? { ...m, isDemo: !!updated?.isDemo, publicShareId: updated?.publicShareId || m.publicShareId, hasPassword: !!updated?.hasPassword }
          : m
      ));
      showToast.success(
        updated?.hasPassword ? 'Password saved' : 'Password removed',
        updated?.hasPassword ? 'Viewers must enter the password before the model opens.' : 'Anyone with the link can view this model - no login needed.',
      );
      setDemoPassword('');
    } catch (error) {
      console.error('Failed to update demo sharing:', error);
      showToast.error('Could not update the demo link', 'Please try again');
    } finally {
      setDemoBusy(false);
    }
  };

  // Saves (or clears) the share password on the currently open model's link.
  const saveDemoPassword = async () => {
    if (!demoModel) return;
    const next = demoPassword.trim();
    if (next.length > 0 && next.length < 4) {
      showToast.error('Password too short', 'Use at least 4 characters.');
      return;
    }
    await setDemoSharing(demoModel.id, true, next);
    showToast.success(next ? 'Password saved' : 'Password removed', next ? 'Viewers will be asked for it before the model opens.' : 'Anyone with the link can open this model again.');
  };

  const copyDemoLink = async () => {
    if (!demoLink) return;
    try {
      await navigator.clipboard.writeText(demoLink);
      showToast.success('Link copied');
    } catch {
      showToast.info('Copy this link', demoLink);
    }
  };

  // The on-screen QR is a canvas, so the same code can be saved as a PNG with the model
  // name under it. The admin can then send that image to the client or print it.
  const qrCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const downloadQrCode = () => {
    const source = qrCanvasRef.current;
    if (!source || !demoLink) return;
    const qrSize = 720;
    const pad = 48;
    const label = demoModel?.name || 'Naviz model';
    const out = document.createElement('canvas');
    const ctx = out.getContext('2d');
    if (!ctx) return;
    const nameFont = '600 36px system-ui, -apple-system, Segoe UI, sans-serif';
    out.width = qrSize + pad * 2;
    out.height = qrSize + pad * 2 + 72;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source, pad, pad, qrSize, qrSize);
    ctx.fillStyle = '#0f172a';
    ctx.font = nameFont;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, out.width / 2, pad + qrSize + 36, qrSize);
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
    out.toBlob((blob) => {
      if (!blob) {
        showToast.error('Could not save the QR code', 'Please try again');
        return;
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `qr-${slug}.png`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast.success('QR code saved', `qr-${slug}.png`);
    }, 'image/png');
  };

  const [assignDialog, setAssignDialog] = useState<{ open: boolean; modelIds: (string | number)[]; searchTerm: string; selectedClients: string[] }>({ open: false, modelIds: [], searchTerm: '', selectedClients: [] });

  const [availableClients, setAvailableClients] = useState<Array<{ id: string; name: string; email: string; company: string }>>([]);
  const [isLoadingClients, setIsLoadingClients] = useState(false);

  // Accepts one or more model ids so the bulk "Assign to Users" action can open a
  // single dialog covering every selected model, instead of firing handleAssignModel
  // once per model - which used to open (and silently replace, via React batching)
  // one dialog per call, so only the LAST selected model actually ended up assigned.
  const handleAssignModel = (modelIds: string | number | (string | number)[]) => {
    setAssignDialog({ open: true, modelIds: Array.isArray(modelIds) ? modelIds : [modelIds], searchTerm: '', selectedClients: [] });
    setIsLoadingClients(true);
    apiCall('/clients')
      .then((data) => {
        setAvailableClients((data.clients || []).map((c: any) => ({
          id: c.username, // /assign-model identifies clients by username, not their UUID
          name: c.name || c.username,
          email: c.email || '',
          company: c.company || ''
        })));
      })
      .catch((error) => {
        console.error('Failed to load clients for assignment:', error);
        showToast.error('Could not load client list');
      })
      .finally(() => setIsLoadingClients(false));
  };

  const confirmAssignment = async () => {
    const { modelIds, selectedClients } = assignDialog;
    if (modelIds.length === 0) return;
    // Assignment is a full replace of the client list for each model (matching what
    // the backend does), so merge with whoever was already assigned per-model rather
    // than only ever adding - otherwise there'd be no way to remove access via this
    // dialog. Each model keeps its own existing list; only the newly selected clients
    // are added to all of them.
    const results = await Promise.allSettled(modelIds.map(async (modelId) => {
      const model = models.find(m => m.id.toString() === modelId.toString());
      const newClients = [...new Set([...(model?.assignedClients || []), ...selectedClients])];
      await apiCall('/assign-model', {
        method: 'POST',
        body: JSON.stringify({ modelId, clientUsernames: newClients }),
      });
      return { modelId, newClients };
    }));

    const succeeded = results.filter((r): r is PromiseFulfilledResult<{ modelId: string | number; newClients: string[] }> => r.status === 'fulfilled');
    if (succeeded.length > 0) {
      const byModelId = new Map(succeeded.map(r => [r.value.modelId.toString(), r.value.newClients]));
      setModels(prev => prev.map(m =>
        byModelId.has(m.id.toString()) ? { ...m, assignedClients: byModelId.get(m.id.toString()) } : m
      ));
    }

    const failed = results.length - succeeded.length;
    if (failed === 0) {
      showToast.success(`${modelIds.length} model${modelIds.length !== 1 ? 's' : ''} assigned to ${selectedClients.length} user${selectedClients.length !== 1 ? 's' : ''}`);
    } else {
      console.error('Failed to save model assignment for some models:', results.filter(r => r.status === 'rejected'));
      showToast.error(`Assigned ${succeeded.length} of ${modelIds.length} models`, `${failed} failed to update on the server`);
    }
    setAssignDialog({ open: false, modelIds: [], searchTerm: '', selectedClients: [] });
  };

  const filteredClients = availableClients.filter(client =>
    client.name.toLowerCase().includes(assignDialog.searchTerm.toLowerCase()) ||
    client.email.toLowerCase().includes(assignDialog.searchTerm.toLowerCase()) ||
    client.company.toLowerCase().includes(assignDialog.searchTerm.toLowerCase())
  );

  const handleDownloadModel = (modelId: string | number) => {
    const model = models.find(m => m.id.toString() === modelId.toString());
    // The /models API returns the file location as signedUrl, not modelUrl - checking
    // only modelUrl made every download report "unavailable".
    const fileUrl = fileUrlOf(model);
    if (fileUrl) {
      const ext = String(model?.format || 'glb').toLowerCase().replace(/^\./, '');
      const link = document.createElement('a');
      link.href = fileUrl;
      link.download = `${model?.name || 'model'}.${ext}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } else {
      // Previously built an <a> with href="#" and never clicked it - a no-op that
      // looked like a working download button. Say so instead of doing nothing.
      showToast.error('Download unavailable', `"${model?.name || 'This model'}" has no file URL on record`);
    }
  };

  const handleBulkAssign = () => {
    handleAssignModel(selectedModels);
    setSelectedModels([]);
  };

  const handleBulkDelete = async () => {
    if (!confirm(`Delete ${selectedModels.length} selected models? This cannot be undone.`)) return;

    const idsToDelete = [...selectedModels];
    setSelectedModels([]);

    const results = await Promise.allSettled(
      idsToDelete.map((modelId) => apiCall(`/models/${modelId}`, { method: 'DELETE' }))
    );
    const failed = results.filter((r) => r.status === 'rejected').length;

    setModels(prev => prev.filter(m => !idsToDelete.includes(m.id.toString())));

    if (failed > 0) {
      showToast.warning(`Deleted ${idsToDelete.length - failed} of ${idsToDelete.length} models`, `${failed} failed to delete on the server`);
    } else {
      showToast.success(`${idsToDelete.length} model${idsToDelete.length !== 1 ? 's' : ''} deleted`);
    }
    refetch();
  };

  const handleBulkExport = () => {
    // Bulk export has no real implementation yet (previously just a console.log) -
    // say so rather than clearing the selection as if it had done something.
    showToast.error('Bulk export not available yet', 'Download models individually for now');
  };

  const bulkActions = [
    { label: 'Assign to Users', action: handleBulkAssign },
    { label: 'Delete Selected', action: handleBulkDelete, dangerous: true },
    { label: 'Export Selected', action: handleBulkExport }
  ];

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="flex items-center justify-center py-12">
          <div className="text-center">
            <div className="animate-spin w-12 h-12 border-2 border-cyan-500 border-t-transparent rounded-full mx-auto mb-4"></div>
            <p className="text-white text-lg">Loading models...</p>
          </div>
        </div>
      </div>
    );
  }

  if (error && models.length === 0) {
    return (
      <div className="space-y-6">
        <div className="flex items-center justify-center py-12">
          <div className="text-center max-w-md">
            <p className="text-white text-lg mb-2">Couldn't load your models</p>
            <p className="text-gray-400 text-sm mb-4">{error || 'The server request failed.'}</p>
            <Button onClick={() => refetch()} className="bg-linear-to-r from-cyan-500 to-blue-500 hover:from-cyan-400 hover:to-blue-400">
              Retry
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      {/* The dashboard header already names this page, so only the action lives here.
          A "Back to Login" button used to sit alongside it - it went to /login without
          signing out, which is confusing; the sidebar's Logout does that properly. */}
      <div className="flex items-center justify-end">
        <Button
          onClick={navigateToUpload}
          className="bg-linear-to-r from-cyan-500 to-blue-500 hover:from-cyan-400 hover:to-blue-400"
        >
          Upload New Model
        </Button>
      </div>

      {/* Search and Filters */}
      <div className="flex flex-col sm:flex-row gap-4 items-center">
        <div className="flex-1 max-w-md">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 w-4 h-4" />
            <Input
              placeholder="Search models..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-10 bg-slate-800/50 border-slate-600 text-white placeholder-gray-400"
            />
          </div>
        </div>
        
        <div className="flex items-center gap-2">
          <select
            value={selectedFilter}
            onChange={(e) => setSelectedFilter(e.target.value)}
            className="bg-slate-800 border border-slate-600 text-white rounded-lg px-3 py-2"
            aria-label="Filter models"
          >
            <option value="all">All Models</option>
            <option value="assigned">Assigned</option>
            <option value="unassigned">Unassigned</option>
          </select>
          
          <div className="flex border border-slate-600 rounded-lg overflow-hidden">
            <Button
              variant={viewMode === 'grid' ? 'default' : 'ghost'}
              size="sm"
              onClick={() => setViewMode('grid')}
                  aria-label="Grid view"
                  aria-pressed={viewMode === 'grid'}
              className="rounded-none"
            >
              <Grid className="w-4 h-4" />
            </Button>
            <Button
              variant={viewMode === 'list' ? 'default' : 'ghost'}
              size="sm"
              onClick={() => setViewMode('list')}
                  aria-label="List view"
                  aria-pressed={viewMode === 'list'}
              className="rounded-none"
            >
              <List className="w-4 h-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* Bulk Actions */}
      {selectedModels.length > 0 && (
        <div className="bg-slate-800/50 border border-slate-700/80 rounded-lg p-4">
          <div className="flex items-center justify-between">
            <p className="text-white">
              {selectedModels.length} model{selectedModels.length > 1 ? 's' : ''} selected
            </p>
            <div className="flex gap-2">
              {bulkActions.map((action, index) => (
                <Button
                  key={index}
                  variant="outline"
                  size="sm"
                  onClick={action.action}
                  className={action.dangerous ? 'border-red-400 text-red-400 hover:bg-red-400 hover:text-white' : ''}
                >
                  {action.label}
                </Button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Models Grid/List */}
      {viewMode === 'grid' ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
          {filteredModels.map((model) => (
            <Card key={model.id} className="bg-slate-800/50 border-slate-700 hover:border-cyan-500/50 transition-all duration-300 group">
              <div className="aspect-video relative overflow-hidden rounded-t-lg">
                <input
                  type="checkbox"
                  checked={selectedModels.includes(model.id.toString())}
                  onChange={() => handleSelectModel(model.id)}
                  className="absolute top-2 left-2 z-10 w-4 h-4"
                  aria-label="Select model"
                />
                <ImageWithFallback
                  src={model.thumbnail || model.preview || ''}
                  alt={model.name}
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                />
                <div className="hover-reveal absolute inset-0 bg-linear-to-t from-black/60 to-transparent pointer-events-none" />
                <div className="hover-reveal absolute bottom-2 right-2 flex gap-1">
                  <Button
                    onClick={() => handleViewModel(model)}
                    size="sm"
                    title="Open in workspace"
                    aria-label="Open in workspace"
                    className="bg-cyan-500 hover:bg-cyan-400"
                  >
                    <Eye className="w-3 h-3" />
                  </Button>
                  <Button
                    onClick={() => setDemoDialogModelId(model.id.toString())}
                    size="sm"
                    variant="outline"
                    className="border-white text-white hover:bg-white hover:text-black"
                    title="Share link and QR code"
                    aria-label="Share link and QR code"
                  >
                    <Share2 className="w-3 h-3" />
                  </Button>
                  <Button
                    onClick={() => handleEditModel(model.id)}
                    size="sm"
                    title="Rename model"
                    aria-label="Rename model"
                    variant="outline"
                    className="border-white text-white hover:bg-white hover:text-black"
                  >
                    <Edit className="w-3 h-3" />
                  </Button>
                  <Button
                    onClick={() => handleDeleteModel(model.id)}
                    size="sm"
                    title="Delete model"
                    aria-label="Delete model"
                    variant="outline"
                    className="border-red-400 text-red-400 hover:bg-red-400 hover:text-white"
                  >
                    <Trash2 className="w-3 h-3" />
                  </Button>
                </div>
              </div>
              <CardHeader className="pb-2">
                <CardTitle className="text-white text-lg flex items-center gap-2">
                  {model.name}
                  {model.hasPassword && <Badge className="bg-red-500/20 text-red-300 border border-red-400/40"><Lock className="w-3 h-3 mr-1" />Password</Badge>}
                </CardTitle>
                <CardDescription className="text-gray-400 text-sm line-clamp-2">
                  {model.description}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-1">
                    {tagsOf(model).map((tag: string) => (
                      <Badge key={tag} variant="outline" className="text-xs border-slate-600 text-gray-400">
                        {tag}
                      </Badge>
                    ))}
                  </div>
                  <div className="flex items-center justify-between text-xs text-gray-500">
                    <span className="flex items-center gap-1">
                      <Calendar className="w-3 h-3" />
                      {formatDate(model.uploadDate)}
                    </span>
                    <span className="flex items-center gap-1">
                      <HardDrive className="w-3 h-3" />
                      {model.size || '—'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-xs">
                    <button
                      onClick={() => handleAssignModel(model.id)}
                      className="flex items-center gap-1 text-purple-400 hover:text-purple-300 underline-offset-2 hover:underline transition-colors"
                      title="Manage which clients can access this model"
                    >
                      <Users className="w-3 h-3" />
                      {clientsOf(model).length} user{clientsOf(model).length !== 1 ? 's' : ''}
                    </button>
                    <span className="text-gray-500">{model.views ?? 0} views</span>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <div className="space-y-4">
          {filteredModels.map((model) => (
            <Card key={model.id} className="bg-slate-800/50 border-slate-700 hover:border-cyan-500/50 transition-all duration-300">
              <CardContent className="p-4">
                <div className="flex items-center gap-4">
                  <input
                    type="checkbox"
                    checked={selectedModels.includes(model.id.toString())}
                    onChange={() => handleSelectModel(model.id)}
                    className="w-4 h-4"
                    aria-label="Select model"
                  />
                  <div className="w-16 h-16 rounded-lg overflow-hidden shrink-0">
                    <ImageWithFallback
                      src={model.thumbnail || model.preview || ''}
                      alt={model.name}
                      className="w-full h-full object-cover"
                    />
                  </div>
                  <div className="flex-1 min-w-0">
                    <h3 className="text-white font-medium mb-1">{model.name}</h3>
                    <p className="text-gray-400 text-sm mb-2 line-clamp-1">{model.description}</p>
                    <div className="flex items-center gap-4 text-xs text-gray-500">
                      <span className="flex items-center gap-1">
                        <Calendar className="w-3 h-3" />
                        {formatDate(model.uploadDate)}
                      </span>
                      <span className="flex items-center gap-1">
                        <HardDrive className="w-3 h-3" />
                        {model.size || '—'}
                      </span>
                      <span className="flex items-center gap-1">
                        <FileType className="w-3 h-3" />
                        {model.format}
                      </span>
                      <button
                        onClick={() => handleAssignModel(model.id)}
                        className="flex items-center gap-1 text-purple-400 hover:text-purple-300 underline-offset-2 hover:underline transition-colors"
                        title="Manage which clients can access this model"
                      >
                        <Users className="w-3 h-3" />
                        {clientsOf(model).length} user{clientsOf(model).length !== 1 ? 's' : ''}
                      </button>
                      <span>{model.views ?? 0} views</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      onClick={() => handleViewModel(model)}
                      size="sm"
                      className="bg-cyan-500 hover:bg-cyan-400"
                    >
                      <Eye className="w-4 h-4 mr-1" />
                      View
                    </Button>
                    <Button
                      onClick={() => handleEditModel(model.id)}
                      size="sm"
                      variant="outline"
                      className="border-slate-600"
                    >
                      <Edit className="w-4 h-4 mr-1" />
                      Edit
                    </Button>
                    <Button
                      onClick={() => handleAssignModel(model.id)}
                      size="sm"
                      variant="outline"
                      className="border-green-400 text-green-400 hover:bg-green-400 hover:text-white"
                    >
                      <Users className="w-4 h-4 mr-1" />
                      Assign
                    </Button>
                    <Button
                      onClick={() => setDemoDialogModelId(model.id.toString())}
                      size="sm"
                      variant="outline"
                      className={model.hasPassword ? 'border-red-400 text-red-300 hover:bg-red-400 hover:text-white' : 'border-slate-600'}
                    >
                      <Share2 className="w-4 h-4 mr-1" />
                      QR / Link
                    </Button>
                    <Button
                      onClick={() => handleDownloadModel(model.id)}
                      size="sm"
                      variant="outline"
                      className="border-blue-400 text-blue-400 hover:bg-blue-400 hover:text-white"
                    >
                      <Download className="w-4 h-4 mr-1" />
                      Download
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="border-red-400 text-red-400 hover:bg-red-400 hover:text-white"
                      onClick={() => handleDeleteModel(model.id)}
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {filteredModels.length === 0 && (
        <div className="text-center py-12">
          <div className="text-gray-400 text-lg mb-2">No models found</div>
          <p className="text-gray-500">Try adjusting your search terms or filters</p>
        </div>
      )}

      {/* Assign to Users Dialog */}
      <Dialog open={assignDialog.open} onOpenChange={(open) => setAssignDialog(prev => ({ ...prev, open }))}>
        <DialogContent className="bg-slate-800 border-slate-700/80 text-white max-w-md">
          <DialogHeader>
            <DialogTitle>Assign {assignDialog.modelIds.length > 1 ? `${assignDialog.modelIds.length} Models` : 'Model'} to Users</DialogTitle>
            <DialogDescription>
              Search and select users to assign {assignDialog.modelIds.length > 1 ? 'these models' : 'this model'} to.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {/* User Search */}
            <div>
              <Label htmlFor="clientSearch">Search Users</Label>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 w-4 h-4" />
                <Input
                  id="clientSearch"
                  placeholder="Search by name, email, or company..."
                  value={assignDialog.searchTerm}
                  onChange={(e) => setAssignDialog(prev => ({ ...prev, searchTerm: e.target.value }))}
                  className="pl-10 bg-slate-700 border-slate-600"
                />
              </div>
            </div>
            
            {/* User List */}
            <div className="max-h-60 overflow-y-auto space-y-2">
              {isLoadingClients && (
                <div className="flex items-center justify-center py-6 text-gray-400 gap-2">
                  <div className="animate-spin w-4 h-4 border-2 border-cyan-500 border-t-transparent rounded-full" />
                  Loading clients...
                </div>
              )}
              {!isLoadingClients && filteredClients.map((client) => {
                // "Already assigned" only has a single unambiguous meaning when assigning
                // exactly one model - for a bulk multi-model assign it's ambiguous (a
                // client could already have access to some of the selected models but not
                // others), so the checkbox is only pre-locked in the single-model case.
                const currentModel = assignDialog.modelIds.length === 1
                  ? models.find(m => m.id.toString() === assignDialog.modelIds[0]?.toString())
                  : undefined;
                const isAlreadyAssigned = (currentModel ? clientsOf(currentModel).includes(client.id) : false) ?? false;
                const isSelected = assignDialog.selectedClients.includes(client.id);
                
                return (
                  <div key={client.id} className="flex items-center space-x-3 p-2 bg-slate-700/30 rounded">
                    <input
                      type="checkbox"
                      id={`client-${client.id}`}
                      checked={isSelected}
                      disabled={isAlreadyAssigned}
                      onChange={(e) => {
                        const selected = assignDialog.selectedClients;
                        setAssignDialog(prev => ({
                          ...prev,
                          selectedClients: e.target.checked 
                            ? [...selected, client.id]
                            : selected.filter(id => id !== client.id)
                        }));
                      }}
                      className="rounded border-slate-600"
                    />
                    <label htmlFor={`client-${client.id}`} className="flex-1 cursor-pointer">
                      <div className="text-white font-medium">{client.name}</div>
                      <div className="text-sm text-gray-400">{client.email}</div>
                      <div className="text-xs text-gray-500">{client.company}</div>
                    </label>
                    {isAlreadyAssigned && (
                      <span className="text-xs text-green-400 bg-green-400/20 px-2 py-1 rounded">
                        Assigned
                      </span>
                    )}
                  </div>
                );
              })}
              
              {!isLoadingClients && filteredClients.length === 0 && (
                <div className="text-center py-4 text-gray-400">
                  No users found matching your search
                </div>
              )}
            </div>
            
            <div className="flex gap-3 pt-4">
              <Button 
                onClick={confirmAssignment}
                className="flex-1 bg-blue-600 hover:bg-blue-700"
                disabled={assignDialog.selectedClients.length === 0}
              >
                Assign to {assignDialog.selectedClients.length} User{assignDialog.selectedClients.length !== 1 ? 's' : ''}
              </Button>
              <Button
                variant="outline"
                onClick={() => setAssignDialog({ open: false, modelIds: [], searchTerm: '', selectedClients: [] })}
                className="border-slate-600"
              >
                Cancel
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={!!demoModel} onOpenChange={(open) => { if (!open) setDemoDialogModelId(null); }}>
        <DialogContent className="bg-slate-800 border-slate-700 text-white">
          <DialogHeader>
            <DialogTitle>Share link and QR code</DialogTitle>
            <DialogDescription className="text-gray-400">
              {demoModel?.name} - scan the QR code or send the link. It opens this one model in the 3D viewer without logging in. Viewers can look around but can't upload or change anything. Add a password to make the link private to whoever you give it to.
            </DialogDescription>
          </DialogHeader>
          {demoLink ? (
            <div className="space-y-3">
              {/* Scan code for the same no-login link - the client points a phone camera at
                  it and the model opens; nothing to type. */}
              <div className="flex justify-center">
                <div className="bg-white p-3 rounded-lg">
                  <QRCodeCanvas ref={qrCanvasRef} value={demoLink} size={168} marginSize={0} />
                </div>
              </div>
              <Button variant="outline" className="w-full border-slate-600" onClick={downloadQrCode}>
                <Download className="w-4 h-4 mr-1" /> Download QR code
              </Button>
              <div className="flex gap-2">
                <Input readOnly value={demoLink} className="bg-slate-700 border-slate-600 text-white" onFocus={(e) => e.currentTarget.select()} />
                <Button onClick={copyDemoLink} className="bg-cyan-600 hover:bg-cyan-700 shrink-0">
                  <Copy className="w-4 h-4 mr-1" /> Copy
                </Button>
              </div>
              <div className="rounded-lg border border-slate-600/70 bg-slate-900/50 p-3 space-y-2">
                <div className="flex items-center gap-2 text-xs text-gray-300">
                  {demoModel?.hasPassword
                    ? <Lock className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    : <LockOpen className="w-3.5 h-3.5 text-gray-500 shrink-0" />}
                  <span>
                    {demoModel?.hasPassword
                      ? 'Password protected - viewers must enter it before the model opens.'
                      : 'No password - anyone with the link can open it.'}
                  </span>
                </div>
                <div className="flex gap-2">
                  <Input
                    type="text"
                    value={demoPassword}
                    onChange={(e) => setDemoPassword(e.target.value)}
                    placeholder={demoModel?.hasPassword ? 'New password (leave empty to remove)' : 'Set a password (min 4 characters)'}
                    className="bg-slate-700 border-slate-600 text-white"
                    autoComplete="off"
                    onKeyDown={(e) => { if (e.key === 'Enter') void saveDemoPassword(); }}
                  />
                  <Button
                    onClick={() => void saveDemoPassword()}
                    disabled={demoBusy}
                    className="bg-cyan-600 hover:bg-cyan-700 shrink-0"
                  >
                    {demoBusy ? 'Saving...' : demoModel?.hasPassword ? 'Update' : 'Set'}
                  </Button>
                </div>
              </div>

              <div className="flex justify-between gap-2">
                <Button variant="outline" className="border-slate-600" onClick={() => window.open(demoLink, '_blank', 'noopener')}>
                  <ExternalLink className="w-4 h-4 mr-1" /> Open
                </Button>
                {demoModel?.isDemo && (
                  <Button
                    variant="outline"
                    className="border-red-400 text-red-400 hover:bg-red-400 hover:text-white"
                    disabled={demoBusy}
                    onClick={() => demoModel && setDemoSharing(demoModel.id, false)}
                  >
                    Remove password
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex justify-end">
              <Button
                className="bg-cyan-600 hover:bg-cyan-700"
                disabled={demoBusy}
                onClick={() => demoModel && setDemoSharing(demoModel.id, true)}
              >
                <Share2 className="w-4 h-4 mr-1" /> {demoBusy ? 'Creating...' : 'Create share link'}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}