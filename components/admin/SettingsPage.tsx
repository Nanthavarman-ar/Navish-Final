import React, { useState, useEffect } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { apiCall } from '../../hooks/useApi';
import { supabase, projectId } from '../../supabase/client';
import { showToast } from '../utils/toast';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Switch } from '../ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { Badge } from '../ui/badge';
import { PACKAGES, formatINR } from '../site/pricing';
import {
  Settings,
  User,
  Shield,
  Bell,
  Palette,
  Database,
  Zap,
  Download,
  Upload,
  Globe,
  Lock,
  Eye,
  Save,
  LogOut,
  CreditCard,
  Tag
} from 'lucide-react';

interface PackageForm {
  name: string;
  price: string;
  delivery: string;
  tagline: string;
  payLink: string;
}

// Sizes in this panel are read by a person deciding whether to delete something, so they
// are shown in the unit that is easiest to judge (KB under 1MB, one decimal of MB, GB above).
function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '0 KB';
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/** The shipped prices, as editable form values (all strings, so a field can be cleared). */
const defaultPackageForms = (): Record<string, PackageForm> =>
  Object.fromEntries(
    PACKAGES.map((pkg) => [
      pkg.id,
      { name: pkg.name, price: String(pkg.price), delivery: pkg.delivery, tagline: pkg.tagline, payLink: pkg.payLink ?? '' },
    ]),
  );

/** Saved values on top of the defaults - a missing or malformed field keeps its default. */
const mergePackageForms = (saved: unknown): Record<string, PackageForm> => {
  const base = defaultPackageForms();
  if (!saved || typeof saved !== 'object') return base;
  const map = saved as Record<string, Partial<PackageForm>>;
  for (const id of Object.keys(base)) {
    const value = map[id];
    if (!value || typeof value !== 'object') continue;
    base[id] = {
      name: typeof value.name === 'string' && value.name.trim() ? value.name : base[id].name,
      price: value.price !== undefined && value.price !== null && String(value.price).trim() !== '' ? String(value.price) : base[id].price,
      delivery: typeof value.delivery === 'string' ? value.delivery : base[id].delivery,
      tagline: typeof value.tagline === 'string' ? value.tagline : base[id].tagline,
      payLink: typeof value.payLink === 'string' ? value.payLink : base[id].payLink,
    };
  }
  return base;
};

export function SettingsPage() {
  const { user, logout } = useAuth();
  const [settings, setSettings] = useState({
    // Profile - prefilled from the signed-in account (was a placeholder
    // "admin@naviz.com" from the product's old name).
    adminName: user?.name && !user.name.includes('@') ? user.name : 'Administrator',
    adminEmail: user?.email || '',

    // Security: the old Two-Factor (shown ON by default), session-timeout and
    // password-expiry fields were saved to storage but never enforced anywhere - an
    // admin could reasonably believe 2FA was protecting the account when it wasn't.
    // They're replaced by the real actions in the Security tab below.

    // System
    autoOptimization: true,
    compressionLevel: 'high',
    maxFileSize: '100',
    allowedFormats: ['glb', 'gltf', 'fbx', 'obj'],
    
    // Notifications
    emailNotifications: true,
    uploadNotifications: true,
    errorNotifications: true,
    clientActivityNotifications: false,
    
    // Appearance
    theme: 'dark',
    language: 'en',
    dateFormat: 'MM/DD/YYYY',
    
    // Storage
    autoCleanup: true,
    cleanupDays: '30',

    // What /pricing shows: these are the defaults from components/site/pricing.ts and
    // whatever was last saved, kept as strings so a field can be cleared while typing.
    packages: defaultPackageForms()
  });

  const [isSaving, setIsSaving] = useState(false);

  // Real storage figures from /stats (the page used to show a hardcoded "2.4 GB / 10 GB").
  // The total is what the model records report - file + thumbnail per upload - so the panel
  // can also break it down and name the largest models instead of showing one opaque number.
  const [storage, setStorage] = useState<{
    storageUsed?: string;
    storageBytes?: number;
    modelBytes?: number;
    thumbnailBytes?: number;
    storageModelCount?: number;
    storageByModel?: { id: string; name: string; bytes: number; provider?: string }[];
  } | null>(null);
  useEffect(() => {
    apiCall('/stats')
      .then((data) => setStorage(data?.stats ?? null))
      .catch(() => setStorage(null));
  }, []);

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      showToast.error('Password too short', 'Use at least 8 characters');
      return;
    }
    if (newPassword !== confirmPassword) {
      showToast.error('Passwords do not match');
      return;
    }
    setPasswordBusy(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;
      setNewPassword('');
      setConfirmPassword('');
      showToast.success('Password updated');
    } catch (error) {
      console.error('Failed to change password:', error);
      showToast.error('Could not change password', error instanceof Error ? error.message : 'Please try again');
    } finally {
      setPasswordBusy(false);
    }
  };

  const handleSignOutEverywhere = async () => {
    if (!confirm('Sign out of every device, including this one?')) return;
    try {
      const { error } = await supabase.auth.signOut({ scope: 'global' });
      if (error) throw error;
      await logout();
    } catch (error) {
      console.error('Global sign-out failed:', error);
      showToast.error('Could not sign out other devices', 'Please try again');
    }
  };
  const functionsBaseUrl = `https://${projectId}.supabase.co/functions/v1/make-server-cf230d31`;

  useEffect(() => {
    const loadSettings = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) return;
        const response = await fetch(`${functionsBaseUrl}/api/admin/settings`, {
          headers: { 'Authorization': `Bearer ${session.access_token}` }
        });
        if (!response.ok) return;
        const data = await response.json();
        if (data.settings) {
          // Drop keys from older saves that no longer mean anything (see above).
          const { twoFactorEnabled, sessionTimeout, passwordExpiry, storageUsed: _u, storageLimit, ...saved } = data.settings;
          void twoFactorEnabled; void sessionTimeout; void passwordExpiry; void _u; void storageLimit;
          setSettings((prev) => ({ ...prev, ...saved, packages: mergePackageForms(saved.packages) }));
        }
      } catch (error) {
        console.error('Failed to load saved settings:', error);
      }
    };
    loadSettings();
  }, []);

  const handleSettingChange = (key: string, value: any) => {
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  const updatePackage = (id: string, field: keyof PackageForm, value: string) => {
    setSettings((prev) => ({
      ...prev,
      packages: { ...prev.packages, [id]: { ...prev.packages[id], [field]: value } },
    }));
  };

  // Stored as numbers/plain strings so the public pricing endpoint can return them as-is.
  const packagePayload = () =>
    Object.fromEntries(
      Object.entries(settings.packages).map(([id, form]) => {
        const price = Number(form.price);
        const fallback = PACKAGES.find((pkg) => pkg.id === id);
        return [
          id,
          {
            name: form.name.trim() || fallback?.name || id,
            price: Number.isFinite(price) && price >= 0 ? price : fallback?.price ?? 0,
            delivery: form.delivery.trim(),
            tagline: form.tagline.trim(),
            payLink: form.payLink.trim(),
          },
        ];
      }),
    );

  const invalidPayLink = Object.values(settings.packages).find(
    (form) => form.payLink.trim() !== '' && !/^https?:\/\//i.test(form.payLink.trim()),
  );

  const handleSave = async () => {
    if (invalidPayLink) {
      showToast.error('Check the payment link', 'A payment link must start with https:// (or leave it empty)');
      return;
    }
    setIsSaving(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        showToast.error('Not signed in', 'Please sign in again to save settings');
        return;
      }
      const response = await fetch(`${functionsBaseUrl}/api/admin/settings`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          ...settings,
          packages: packagePayload(),
          pricingUpdatedAt: new Date().toISOString(),
        })
      });
      if (!response.ok) {
        throw new Error(`Save failed: ${response.status}`);
      }
      showToast.success('Settings saved');
    } catch (error) {
      console.error('Failed to save settings:', error);
      showToast.error('Failed to save settings', 'Please try again');
    } finally {
      setIsSaving(false);
    }
  };

  const compressionOptions = [
    { value: 'low', label: 'Low (faster upload)' },
    { value: 'medium', label: 'Medium (balanced)' },
    { value: 'high', label: 'High (smaller files)' }
  ];

  const formatOptions = ['glb', 'gltf', 'fbx', 'obj', 'dae', '3ds', 'ply'];

  const toggleFormat = (format: string) => {
    const current = settings.allowedFormats;
    const updated = current.includes(format)
      ? current.filter(f => f !== format)
      : [...current, format];
    handleSettingChange('allowedFormats', updated);
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-end">
        <div className="flex items-center gap-3">
          <Button
            onClick={handleSave}
            disabled={isSaving}
            className="bg-linear-to-r from-green-500 to-emerald-500 hover:from-green-400 hover:to-emerald-400 disabled:opacity-60"
          >
            {isSaving ? (
              <div className="animate-spin w-4 h-4 mr-2 border-2 border-white border-t-transparent rounded-full" />
            ) : (
              <Save className="w-4 h-4 mr-2" />
            )}
            {isSaving ? 'Saving...' : 'Save Changes'}
          </Button>
        </div>
      </div>

      <Tabs defaultValue="profile" className="space-y-6">
        {/* Scrolls sideways on narrow screens instead of squeezing 7 tabs into a grid. */}
        <TabsList className="flex w-full justify-start overflow-x-auto bg-slate-800/50">
          <TabsTrigger value="profile" className="data-[state=active]:bg-cyan-500">
            <User className="w-4 h-4 mr-2" />
            Profile
          </TabsTrigger>
          <TabsTrigger value="security" className="data-[state=active]:bg-cyan-500">
            <Shield className="w-4 h-4 mr-2" />
            Security
          </TabsTrigger>
          <TabsTrigger value="system" className="data-[state=active]:bg-cyan-500">
            <Settings className="w-4 h-4 mr-2" />
            System
          </TabsTrigger>
          <TabsTrigger value="notifications" className="data-[state=active]:bg-cyan-500">
            <Bell className="w-4 h-4 mr-2" />
            Notifications
          </TabsTrigger>
          <TabsTrigger value="appearance" className="data-[state=active]:bg-cyan-500">
            <Palette className="w-4 h-4 mr-2" />
            Appearance
          </TabsTrigger>
          <TabsTrigger value="storage" className="data-[state=active]:bg-cyan-500">
            <Database className="w-4 h-4 mr-2" />
            Storage
          </TabsTrigger>
          <TabsTrigger value="packages" className="data-[state=active]:bg-cyan-500">
            <Tag className="w-4 h-4 mr-2" />
            Packages
          </TabsTrigger>
          <TabsTrigger value="payment" className="data-[state=active]:bg-cyan-500">
            <CreditCard className="w-4 h-4 mr-2" />
            Payment
          </TabsTrigger>
        </TabsList>

        {/* Profile Settings */}
        <TabsContent value="profile">
          <Card className="bg-slate-800/50 border-slate-700/80">
            <CardHeader>
              <CardTitle className="text-white">Profile Information</CardTitle>
              <CardDescription className="text-gray-400">
                Update your account details and preferences
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                <div>
                  <Label htmlFor="adminName" className="text-white">Admin Name</Label>
                  <Input
                    id="adminName"
                    value={settings.adminName}
                    onChange={(e) => handleSettingChange('adminName', e.target.value)}
                    className="bg-slate-700/50 border-slate-600 text-white"
                  />
                </div>
                <div>
                  <Label htmlFor="adminEmail" className="text-white">Email Address</Label>
                  <Input
                    id="adminEmail"
                    type="email"
                    value={settings.adminEmail}
                    onChange={(e) => handleSettingChange('adminEmail', e.target.value)}
                    className="bg-slate-700/50 border-slate-600 text-white"
                  />
                </div>
              </div>
              
            </CardContent>
          </Card>
        </TabsContent>

        {/* Security Settings */}
        <TabsContent value="security">
          <div className="grid gap-6">
            <Card className="bg-slate-800/50 border-slate-700/80">
              <CardHeader>
                <CardTitle className="text-white">Authentication & Access</CardTitle>
                <CardDescription className="text-gray-400">
                  Configure security settings and access controls
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-8">
                <form onSubmit={handleChangePassword} className="space-y-4 max-w-md">
                  <h4 className="text-white font-medium flex items-center gap-2">
                    <Lock className="w-4 h-4" /> Change password
                  </h4>
                  <div>
                    <Label htmlFor="newPassword" className="text-white">New password</Label>
                    <Input
                      id="newPassword"
                      type="password"
                      autoComplete="new-password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      className="bg-slate-700/50 border-slate-600 text-white"
                      placeholder="At least 8 characters"
                    />
                  </div>
                  <div>
                    <Label htmlFor="confirmPassword" className="text-white">Confirm new password</Label>
                    <Input
                      id="confirmPassword"
                      type="password"
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      className="bg-slate-700/50 border-slate-600 text-white"
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={passwordBusy || !newPassword}
                    variant="outline"
                    className="border-yellow-400 text-yellow-400 hover:bg-yellow-400 hover:text-black"
                  >
                    {passwordBusy ? 'Updating...' : 'Update password'}
                  </Button>
                </form>

                <div className="space-y-2 border-t border-slate-700 pt-6">
                  <h4 className="text-white font-medium">Sessions</h4>
                  <p className="text-sm text-gray-400">
                    Lost a device or shared a computer? Sign out of every device signed in to this account.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleSignOutEverywhere}
                    className="border-red-400 text-red-400 hover:bg-red-400 hover:text-white"
                  >
                    <LogOut className="w-4 h-4 mr-2" />
                    Sign out of all devices
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* System Settings */}
        <TabsContent value="system">
          <div className="grid gap-6">
            <Card className="bg-slate-800/50 border-slate-700/80">
              <CardHeader>
                <CardTitle className="text-white">Model Processing</CardTitle>
                <CardDescription className="text-gray-400">
                  Configure how 3D models are processed and optimized
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="flex items-center justify-between">
                  <div>
                    <Label className="text-white">Auto-Optimization</Label>
                    <p className="text-sm text-gray-400">Automatically optimize uploaded models</p>
                  </div>
                  <Switch
                    checked={settings.autoOptimization}
                    onCheckedChange={(checked) => handleSettingChange('autoOptimization', checked)}
                  />
                </div>
                
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                  <div>
                    <Label className="text-white">Compression Level</Label>
                    <Select
                      value={settings.compressionLevel}
                      onValueChange={(value) => handleSettingChange('compressionLevel', value)}
                    >
                      <SelectTrigger className="bg-slate-700/50 border-slate-600 text-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-slate-800 border-slate-700/80">
                        {compressionOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label htmlFor="maxFileSize" className="text-white">Max File Size (MB)</Label>
                    <Input
                      id="maxFileSize"
                      type="number"
                      value={settings.maxFileSize}
                      onChange={(e) => handleSettingChange('maxFileSize', e.target.value)}
                      className="bg-slate-700/50 border-slate-600 text-white"
                    />
                  </div>
                </div>
                
                <div>
                  <Label className="text-white">Allowed File Formats</Label>
                  <p className="text-sm text-gray-400 mb-3">Select which file formats users can upload</p>
                  <div className="flex flex-wrap gap-2">
                    {formatOptions.map((format) => (
                      <Badge
                        key={format}
                        variant={settings.allowedFormats.includes(format) ? 'default' : 'outline'}
                        className={`cursor-pointer transition-colors ${
                          settings.allowedFormats.includes(format)
                            ? 'bg-cyan-500 text-white'
                            : 'border-slate-600 text-gray-400 hover:border-cyan-400'
                        }`}
                        onClick={() => toggleFormat(format)}
                      >
                        .{format}
                      </Badge>
                    ))}
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* Notifications */}
        <TabsContent value="notifications">
          <Card className="bg-slate-800/50 border-slate-700/80">
            <CardHeader>
              <CardTitle className="text-white">Notification Preferences</CardTitle>
              <CardDescription className="text-gray-400">
                Choose what notifications you want to receive
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <Label className="text-white">Email Notifications</Label>
                    <p className="text-sm text-gray-400">Receive notifications via email</p>
                  </div>
                  <Switch
                    checked={settings.emailNotifications}
                    onCheckedChange={(checked) => handleSettingChange('emailNotifications', checked)}
                  />
                </div>
                
                <div className="flex items-center justify-between">
                  <div>
                    <Label className="text-white">Upload Notifications</Label>
                    <p className="text-sm text-gray-400">Notify when files are uploaded</p>
                  </div>
                  <Switch
                    checked={settings.uploadNotifications}
                    onCheckedChange={(checked) => handleSettingChange('uploadNotifications', checked)}
                  />
                </div>
                
                <div className="flex items-center justify-between">
                  <div>
                    <Label className="text-white">Error Notifications</Label>
                    <p className="text-sm text-gray-400">Notify about system errors</p>
                  </div>
                  <Switch
                    checked={settings.errorNotifications}
                    onCheckedChange={(checked) => handleSettingChange('errorNotifications', checked)}
                  />
                </div>
                
                <div className="flex items-center justify-between">
                  <div>
                    <Label className="text-white">User Activity</Label>
                    <p className="text-sm text-gray-400">Notify about user actions</p>
                  </div>
                  <Switch
                    checked={settings.clientActivityNotifications}
                    onCheckedChange={(checked) => handleSettingChange('clientActivityNotifications', checked)}
                  />
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Appearance */}
        <TabsContent value="appearance">
          <Card className="bg-slate-800/50 border-slate-700/80">
            <CardHeader>
              <CardTitle className="text-white">Interface Preferences</CardTitle>
              <CardDescription className="text-gray-400">
                Customize the look and feel of the platform
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="grid grid-cols-3 gap-6">
                <div>
                  <Label className="text-white">Theme</Label>
                  <Select
                    value={settings.theme}
                    onValueChange={(value) => handleSettingChange('theme', value)}
                  >
                    <SelectTrigger className="bg-slate-700/50 border-slate-600 text-white">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-slate-800 border-slate-700/80">
                      <SelectItem value="dark">Dark</SelectItem>
                      <SelectItem value="light">Light</SelectItem>
                      <SelectItem value="auto">Auto</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                
                <div>
                  <Label className="text-white">Language</Label>
                  <Select
                    value={settings.language}
                    onValueChange={(value) => handleSettingChange('language', value)}
                  >
                    <SelectTrigger className="bg-slate-700/50 border-slate-600 text-white">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-slate-800 border-slate-700/80">
                      <SelectItem value="en">English</SelectItem>
                      <SelectItem value="ta">Tamil</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                
                <div>
                  <Label className="text-white">Date Format</Label>
                  <Select
                    value={settings.dateFormat}
                    onValueChange={(value) => handleSettingChange('dateFormat', value)}
                  >
                    <SelectTrigger className="bg-slate-700/50 border-slate-600 text-white">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-slate-800 border-slate-700/80">
                      <SelectItem value="MM/DD/YYYY">MM/DD/YYYY</SelectItem>
                      <SelectItem value="DD/MM/YYYY">DD/MM/YYYY</SelectItem>
                      <SelectItem value="YYYY-MM-DD">YYYY-MM-DD</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Storage */}
        <TabsContent value="storage">
          <div className="grid gap-6">
            <Card className="bg-slate-800/50 border-slate-700/80">
              <CardHeader>
                <CardTitle className="text-white">Storage Management</CardTitle>
                <CardDescription className="text-gray-400">
                  Monitor and manage storage usage
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div>
                  <div className="flex items-center justify-between">
                    <Label className="text-white">Storage used</Label>
                    <span className="text-white font-medium">{storage?.storageUsed ?? '—'}</span>
                  </div>
                  <p className="text-sm text-gray-400 mt-1">
                    {formatBytes(storage?.modelBytes)} of model files
                    {storage?.thumbnailBytes ? ` plus ${formatBytes(storage.thumbnailBytes)} of thumbnails` : ', no thumbnail sizes recorded yet'}
                    {typeof storage?.storageModelCount === 'number'
                      ? ` across ${storage.storageModelCount} model${storage.storageModelCount === 1 ? '' : 's'}`
                      : ''}
                  </p>
                </div>

                {storage?.storageByModel && storage.storageByModel.length > 0 && (
                  <div>
                    <Label className="text-white">Largest models</Label>
                    <ul className="mt-2 space-y-1">
                      {storage.storageByModel.slice(0, 5).map((model) => (
                        <li key={model.id} className="flex items-center justify-between gap-3 text-sm">
                          <span className="truncate text-gray-300">{model.name}</span>
                          <span className="shrink-0 text-gray-400">{formatBytes(model.bytes)}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-3 text-xs text-gray-500">
                      Deleting a model also removes its file and thumbnail from storage.
                      Thumbnails uploaded before their size was recorded are not counted here.
                    </p>
                  </div>
                )}
                
                <div className="flex items-center justify-between">
                  <div>
                    <Label className="text-white">Auto Cleanup</Label>
                    <p className="text-sm text-gray-400">Automatically remove old temporary files</p>
                  </div>
                  <Switch
                    checked={settings.autoCleanup}
                    onCheckedChange={(checked) => handleSettingChange('autoCleanup', checked)}
                  />
                </div>
                
                <div>
                  <Label htmlFor="cleanupDays" className="text-white">Cleanup Interval (days)</Label>
                  <Input
                    id="cleanupDays"
                    type="number"
                    value={settings.cleanupDays}
                    onChange={(e) => handleSettingChange('cleanupDays', e.target.value)}
                    className="bg-slate-700/50 border-slate-600 text-white max-w-xs"
                  />
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* Payment Options */}
        <TabsContent value="payment">
          <Card className="bg-slate-800/50 border-slate-700/80">
            <CardHeader>
              <CardTitle className="text-white">Payment & Plans</CardTitle>
              <CardDescription className="text-gray-400">
                Configure user subscription plans: Silver, Gold, Platinum (hourly, daily, monthly, unlimited)
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="flex items-center justify-between p-4 bg-slate-700/50 rounded-lg">
                <div>
                  <h4 className="text-white font-medium">Secure Payment Gateway</h4>
                  <p className="text-sm text-gray-400">Integrate Stripe or PayPal for safe, encrypted payments</p>
                </div>
                <Badge className="bg-green-500/20 text-green-400 border-green-500/50">Recommended: Stripe</Badge>
              </div>
              <div className="grid grid-cols-3 gap-4">
                {(['silver', 'gold', 'platinum'] as const).map((tier) => (
                  <div key={tier} className="p-4 rounded-lg border border-slate-600 bg-slate-700/30">
                    <h5 className="text-white font-medium capitalize mb-2">{tier}</h5>
                    <p className="text-xs text-gray-400 mb-2">Hourly · Daily · Monthly · Unlimited</p>
                    <p className="text-sm text-gray-400">Configure prices and upload limits per duration in backend.</p>
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-2 text-sm text-gray-400">
                <Lock className="w-4 h-4" />
                <span>Login is secured via Supabase Auth. Add 2FA in Security tab for extra safety.</span>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
        {/* Package prices and payment links - these are the numbers /pricing shows */}
        <TabsContent value="packages">
          <Card className="bg-slate-800/50 border-slate-700/80">
            <CardHeader>
              <CardTitle className="text-white">Packages &amp; Pricing</CardTitle>
              <CardDescription className="text-gray-400">
                What the website charges for a walkthrough project. Changes go live on /pricing after you click Save
                Changes - nothing needs to be rebuilt.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {PACKAGES.map((pkg) => {
                const form = settings.packages[pkg.id];
                if (!form) return null;
                const livePrice = Number(form.price);
                const hasStaleLink = form.payLink.trim() !== '' && !/^https?:\/\//i.test(form.payLink.trim());
                return (
                  <div key={pkg.id} className="space-y-3 rounded-lg border border-slate-600 bg-slate-700/30 p-4">
                    <div className="flex items-center justify-between gap-3">
                      <h4 className="font-medium text-white">
                        {form.name || pkg.name}
                        {pkg.featured && (
                          <Badge className="ml-2 border-cyan-500/50 bg-cyan-500/20 text-cyan-300">Featured</Badge>
                        )}
                      </h4>
                      <span className="font-technical text-sm text-cyan-300">
                        {Number.isFinite(livePrice) && livePrice > 0 ? formatINR(livePrice) : 'Set a price'}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <Label htmlFor={`pkg-name-${pkg.id}`} className="text-white">
                          Package name
                        </Label>
                        <Input
                          id={`pkg-name-${pkg.id}`}
                          value={form.name}
                          onChange={(e) => updatePackage(pkg.id, 'name', e.target.value)}
                          className="bg-slate-700/50 border-slate-600 text-white"
                        />
                      </div>
                      <div>
                        <Label htmlFor={`pkg-price-${pkg.id}`} className="text-white">
                          Price (₹, exclusive of GST)
                        </Label>
                        <Input
                          id={`pkg-price-${pkg.id}`}
                          type="number"
                          min={0}
                          step={500}
                          value={form.price}
                          onChange={(e) => updatePackage(pkg.id, 'price', e.target.value)}
                          className="bg-slate-700/50 border-slate-600 text-white"
                        />
                      </div>
                    </div>

                    <div>
                      <Label htmlFor={`pkg-tagline-${pkg.id}`} className="text-white">
                        One-line description
                      </Label>
                      <Input
                        id={`pkg-tagline-${pkg.id}`}
                        value={form.tagline}
                        onChange={(e) => updatePackage(pkg.id, 'tagline', e.target.value)}
                        className="bg-slate-700/50 border-slate-600 text-white"
                      />
                    </div>

                    <div>
                      <Label htmlFor={`pkg-delivery-${pkg.id}`} className="text-white">
                        Delivery
                      </Label>
                      <Input
                        id={`pkg-delivery-${pkg.id}`}
                        value={form.delivery}
                        onChange={(e) => updatePackage(pkg.id, 'delivery', e.target.value)}
                        placeholder="5–7 working days"
                        className="bg-slate-700/50 border-slate-600 text-white"
                      />
                    </div>

                    <div>
                      <Label htmlFor={`pkg-link-${pkg.id}`} className="text-white">
                        Payment link
                      </Label>
                      <Input
                        id={`pkg-link-${pkg.id}`}
                        value={form.payLink}
                        onChange={(e) => updatePackage(pkg.id, 'payLink', e.target.value)}
                        placeholder="https://rzp.io/l/your-link"
                        className={`bg-slate-700/50 text-white ${hasStaleLink ? 'border-red-400' : 'border-slate-600'}`}
                      />
                      <p className="mt-1 text-xs text-gray-400">
                        A Razorpay / Instamojo / UPI link. Leave it empty to keep the “Book this package” enquiry button.
                      </p>
                    </div>
                  </div>
                );
              })}

              <p className="text-xs text-gray-400">
                Included features, hosting periods and FAQ text live in the website code (components/site/pricing.ts).
                <br />
                One-time setup: the public /pricing page reads these values from{' '}
                <code className="text-cyan-300">/public/pricing</code>. If that endpoint is not deployed yet, the page
                keeps showing the built-in prices until the backend function is updated.
              </p>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}