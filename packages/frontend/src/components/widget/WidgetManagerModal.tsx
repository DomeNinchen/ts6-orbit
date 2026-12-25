import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Slider } from '@/components/ui/slider';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Separator } from '@/components/ui/separator';
import { useWidgets, useCreateWidget, useUpdateWidget, useDeleteWidget, useRegenerateWidgetToken } from '@/hooks/use-widgets';
import { useAllServers } from '@/hooks/use-servers';
import { useQuery } from '@tanstack/react-query';
import { serversApi } from '@/api/servers.api';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { OnlineCountFilterEditor } from '@/components/dashboard/OnlineCountFilterEditor';
import { WidgetChannelPicker } from '@/components/widget/WidgetChannelPicker';
import { WidgetPageSectionsEditor, faqDraft, type FaqDraft } from '@/components/widget/WidgetPageSectionsEditor';
import { useAuthStore } from '@/stores/auth.store';
import { useServerStore } from '@/stores/server.store';
import { isOnServer } from '@/lib/server-scope';
import { copy } from '@/lib/copy';
import { errorReason } from '@/lib/ts-errors';
import type { WidgetConfig, WidgetTheme, ServerConfig, WidgetDisplayMode, WidgetChannelVisibility } from '@ts6/common';
import { WIDGET_PUBLIC_PATH_PATTERN, WIDGET_THEME_LABELS } from '@ts6/common';
import { Copy, ExternalLink, Plus, Trash2, Pencil, RefreshCw, ArrowLeft, Code2, Image, Server } from 'lucide-react';

/** Where a widget is opened: the readable path of a public page, else its token URL. */
const pageUrl = (w: WidgetConfig) => (w.displayMode === 'page' && w.publicPath ? `/s/${w.publicPath}` : `/widget/${w.token}`);

/** The backend's reason for a refused save, in the user's language. */
function saveErrorText(err: any, t: TFunction): string | null {
  if (!err) return null;
  const code = err?.response?.data?.code;
  if (code === 'PUBLIC_PATH_TAKEN') return t('components.widgetManager.errors.pathTaken');
  if (code === 'INVALID_PUBLIC_PATH') return t('components.widgetManager.errors.pathInvalid');
  if (code === 'INVALID_PUBLIC_ADDRESS') return t('components.widgetManager.errors.addressInvalid');
  if (code === 'INVALID_ABOUT' || code === 'INVALID_RULES' || code === 'INVALID_FAQ') return t('components.widgetManager.errors.sectionsInvalid');
  return errorReason(err, t);
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type ViewState = 'list' | 'create' | 'edit' | 'embed';

const THEME_OPTIONS = Object.entries(WIDGET_THEME_LABELS) as [WidgetTheme, string][];

export function WidgetManagerModal({ open, onOpenChange }: Props) {
  const { t } = useTranslation();
  const { data: widgets, isLoading, error } = useWidgets();
  const { data: servers = [], error: serversError } = useQuery<ServerConfig[]>({ queryKey: ['servers'], queryFn: serversApi.list });
  const { selectedConfigId, selectedSid, setAllServers } = useServerStore();
  const all = useAllServers();
  const shown = all ? widgets : widgets?.filter((w) => isOnServer(w, selectedConfigId, selectedSid));
  const elsewhere = (widgets?.length ?? 0) - (shown?.length ?? 0);
  const createWidget = useCreateWidget();
  const updateWidget = useUpdateWidget();
  const deleteWidget = useDeleteWidget();
  const regenerateToken = useRegenerateWidgetToken();

  const [view, setView] = useState<ViewState>('list');
  const [editTarget, setEditTarget] = useState<WidgetConfig | null>(null);
  const [embedTarget, setEmbedTarget] = useState<WidgetConfig | null>(null);

  // Form state
  const [name, setName] = useState('');
  const [serverConfigId, setServerConfigId] = useState<number>(0);
  const [virtualServerId, setVirtualServerId] = useState(1);
  const [theme, setTheme] = useState<WidgetTheme>('dark');
  const [showChannelTree, setShowChannelTree] = useState(true);
  const [showClients, setShowClients] = useState(true);
  const [hideEmptyChannels, setHideEmptyChannels] = useState(false);
  const [showBanners, setShowBanners] = useState(false);
  const [bannerChannels, setBannerChannels] = useState<number[]>([]);
  const [maxChannelDepth, setMaxChannelDepth] = useState(5);
  const [displayMode, setDisplayMode] = useState<WidgetDisplayMode>('simple');
  const [publicPath, setPublicPath] = useState('');
  const [channelVisibility, setChannelVisibility] = useState<WidgetChannelVisibility>('all');
  const [visibleChannels, setVisibleChannels] = useState<number[]>([]);
  const [publicAddress, setPublicAddress] = useState('');
  const [aboutEnabled, setAboutEnabled] = useState(false);
  const [about, setAbout] = useState('');
  const [rulesEnabled, setRulesEnabled] = useState(false);
  const [rules, setRules] = useState('');
  const [faqEnabled, setFaqEnabled] = useState(false);
  const [faq, setFaq] = useState<FaqDraft[]>([]);
  // Entries left completely blank are dropped on save; one with only a question or only an answer blocks it.
  const faqToSave = faq.filter((e) => e.question.trim() || e.answer.trim());
  const faqValid = faqToSave.every((e) => e.question.trim() && e.answer.trim());
  // The online count filter is the admin's (its own route), not part of widgets.manage.
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const pathValid = publicPath.trim() === '' || WIDGET_PUBLIC_PATH_PATTERN.test(publicPath.trim().toLowerCase());

  // Channel ids belong to one virtual server: on another one they would pick other channels, also ones created later.
  const clearPickedChannels = () => { setVisibleChannels([]); setBannerChannels([]); };

  const resetForm = () => {
    setName('');
    // While all servers are shown, the last single one, as for a new bot flow.
    setServerConfigId(selectedConfigId ?? servers[0]?.id ?? 0);
    setVirtualServerId(Number(selectedSid) || 1);
    setTheme('dark');
    setShowChannelTree(true);
    setShowClients(true);
    setHideEmptyChannels(false);
    setShowBanners(false);
    setBannerChannels([]);
    setMaxChannelDepth(5);
    setDisplayMode('simple');
    setPublicPath('');
    setChannelVisibility('all');
    setVisibleChannels([]);
    setPublicAddress('');
    setAboutEnabled(false);
    setAbout('');
    setRulesEnabled(false);
    setRules('');
    setFaqEnabled(false);
    setFaq([]);
    createWidget.reset();
    updateWidget.reset();
  };

  const pageSettings = () => ({
    displayMode,
    publicPath: publicPath.trim().toLowerCase() || null,
    channelVisibility,
    visibleChannels,
    publicAddress: publicAddress.trim(),
    aboutEnabled,
    about,
    rulesEnabled,
    rules,
    faqEnabled,
    faq: faqToSave.map(({ question, answer }) => ({ question, answer })),
  });

  const openCreate = () => {
    resetForm();
    setView('create');
  };

  const openEdit = (w: WidgetConfig) => {
    setEditTarget(w);
    setName(w.name);
    setTheme(w.theme);
    setShowChannelTree(w.showChannelTree);
    setShowClients(w.showClients);
    setHideEmptyChannels(w.hideEmptyChannels ?? false);
    setShowBanners(w.showBanners);
    setBannerChannels(w.bannerChannels ?? []);
    setMaxChannelDepth(w.maxChannelDepth);
    setDisplayMode(w.displayMode ?? 'simple');
    setPublicPath(w.publicPath ?? '');
    setChannelVisibility(w.channelVisibility ?? 'all');
    setVisibleChannels(w.visibleChannels ?? []);
    setPublicAddress(w.publicAddress ?? '');
    setAboutEnabled(w.aboutEnabled ?? false);
    setAbout(w.about ?? '');
    setRulesEnabled(w.rulesEnabled ?? false);
    setRules(w.rules ?? '');
    setFaqEnabled(w.faqEnabled ?? false);
    setFaq((w.faq ?? []).map((e) => faqDraft(e.question, e.answer)));
    createWidget.reset();
    updateWidget.reset();
    setView('edit');
  };

  const openEmbed = (w: WidgetConfig) => {
    setEmbedTarget(w);
    setView('embed');
  };

  const handleCreate = async () => {
    if (!name.trim() || !serverConfigId) return;
    await createWidget.mutateAsync({
      name: name.trim(),
      serverConfigId,
      virtualServerId,
      theme,
      showChannelTree,
      showClients,
      hideEmptyChannels,
      showBanners,
      bannerChannels,
      maxChannelDepth,
      ...pageSettings(),
    }).then(() => setView('list'), () => { /* shown under the form */ });
  };

  const handleUpdate = async () => {
    if (!editTarget || !name.trim()) return;
    await updateWidget.mutateAsync({
      id: editTarget.id,
      data: { name: name.trim(), theme, showChannelTree, showClients, hideEmptyChannels, showBanners, bannerChannels, maxChannelDepth, ...pageSettings() },
    }).then(() => setView('list'), () => { /* shown under the form */ });
  };
  const saveError = saveErrorText(view === 'create' ? createWidget.error : updateWidget.error, t);

  const handleToggle = (id: number, enabled: boolean) =>
    updateWidget.mutate({ id, data: { enabled } }, { onError: (err) => toast.error(t('components.widgetManager.errors.saveFailed'), { description: saveErrorText(err, t) }) });

  const handleRegenerate = (w: WidgetConfig) => regenerateToken.mutate(w.id, {
    // The answer carries the new token; the cached list still holds the old one until it refetches.
    onSuccess: (updated) => { if (embedTarget?.id === w.id) setEmbedTarget(updated); },
  });

  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <Dialog open={open} onOpenChange={(v) => { onOpenChange(v); if (!v) setView('list'); }}>
      <DialogContent className="max-w-2xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {view !== 'list' && (
              <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => setView('list')}>
                <ArrowLeft className="h-4 w-4" />
              </Button>
            )}
            {view === 'list' && t('components.widgetManager.title.list')}
            {view === 'create' && t('components.widgetManager.title.create')}
            {view === 'edit' && t('components.widgetManager.title.edit')}
            {view === 'embed' && t('components.widgetManager.title.embed')}
          </DialogTitle>
        </DialogHeader>

        {/* A native scroller: Radix ScrollArea needs a fixed height, and in a max-height dialog its viewport grew with the content and clipped it (#573) */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain -mx-6 px-6">
          {/* LIST VIEW */}
          {view === 'list' && (
            <div className="space-y-3">
              <Button size="sm" onClick={openCreate} disabled={servers.length === 0}>
                <Plus className="h-3.5 w-3.5 mr-1.5" /> {t('components.widgetManager.newWidget')}
              </Button>

              {isLoading && <p className="text-sm text-muted-foreground">{t('common.loading')}</p>}

              {error && !widgets && <LoadError error={error} />}
              {serversError && servers.length === 0 && <LoadError error={serversError} />}
              {elsewhere > 0 && (
                <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
                  <span>{t('components.widgetManager.elsewhere', { count: elsewhere })}</span>
                  <Button size="sm" variant="outline" onClick={() => setAllServers(true)}><Server className="h-3.5 w-3.5 mr-1.5" />{t('pages.flowApprovals.showAllServers')}</Button>
                </div>
              )}
              {shown?.length === 0 && (
                <p className="text-sm text-muted-foreground py-8 text-center">
                  {t(elsewhere > 0 ? 'components.widgetManager.noneHere' : 'components.widgetManager.noWidgets')}
                </p>
              )}

              {shown?.map((w) => (
                <div key={w.id} className="border rounded-lg p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-sm">{w.name}</span>
                      <Badge variant="outline" className="text-[10px]">
                        {WIDGET_THEME_LABELS[w.theme] || w.theme}
                      </Badge>
                      {w.displayMode === 'page' && (
                        <Badge variant="secondary" className="text-[10px]">{t('components.widgetManager.displayModes.page')}</Badge>
                      )}
                      {w.channelVisibility === 'selected' && (
                        <Badge variant="outline" className="text-[10px]">{t('components.widgetManager.visibility.selected')}</Badge>
                      )}
                    </div>
                    {!w.enabled && <Badge variant="secondary" className="text-[10px] shrink-0">{t('common.disabled')}</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('components.widgetManager.serverLabel', { name: w.serverConfig?.name || `#${w.serverConfigId}`, vs: w.virtualServerId })}
                  </p>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => openEmbed(w)}>
                      <Code2 className="h-3 w-3 mr-1" /> {t('components.widgetManager.embed')}
                    </Button>
                    <Button size="sm" variant="outline" className="h-7 text-xs" disabled={!w.enabled} onClick={() => window.open(pageUrl(w), '_blank', 'noopener')}>
                      <ExternalLink className="h-3 w-3 mr-1" /> {t('components.widgetManager.preview')}
                    </Button>
                    <Button size="sm" variant="outline" className="h-7 text-xs" disabled={!w.enabled} onClick={() => window.open(`/api/widget/${w.token}/image.svg`, '_blank')}>
                      <Image className="h-3 w-3 mr-1" /> SVG
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => openEdit(w)}>
                      <Pencil className="h-3 w-3 mr-1" /> {t('common.edit')}
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7 text-xs text-destructive" onClick={() => deleteWidget.mutate(w.id)}>
                      <Trash2 className="h-3 w-3 mr-1" /> {t('common.delete')}
                    </Button>
                    <Switch
                      className="ml-auto"
                      title={t(w.enabled ? 'common.enabled' : 'common.disabled')}
                      aria-label={`${w.name}: ${t('common.enabled')}`}
                      checked={w.enabled}
                      disabled={updateWidget.isPending}
                      onCheckedChange={(enabled) => handleToggle(w.id, enabled)}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* CREATE / EDIT VIEW */}
          {(view === 'create' || view === 'edit') && (
            <div className="space-y-4">
              <div className="space-y-2">
                <Label>{t('common.name')}</Label>
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('components.widgetManager.namePlaceholder')} />
              </div>

              {view === 'create' && (
                <>
                  <div className="space-y-2">
                    <Label>{t('components.widgetManager.server')}</Label>
                    <Select value={String(serverConfigId)} onValueChange={(v) => { setServerConfigId(Number(v)); setVirtualServerId(1); clearPickedChannels(); }}>
                      <SelectTrigger><SelectValue placeholder={t('components.serverSelector.selectServer')} /></SelectTrigger>
                      <SelectContent>
                        {servers.map((s) => (
                          <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <Label>{t('components.widgetManager.virtualServerId')}</Label>
                    <Input type="number" min={1} value={virtualServerId} onChange={(e) => { setVirtualServerId(Number(e.target.value)); clearPickedChannels(); }} />
                  </div>
                </>
              )}

              <div className="space-y-2">
                <Label>{t('components.widgetManager.theme')}</Label>
                <Select value={theme} onValueChange={(v) => setTheme(v as WidgetTheme)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {THEME_OPTIONS.map(([key, label]) => (
                      <SelectItem key={key} value={key}>{label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label>{t('components.widgetManager.displayMode')}</Label>
                <Select value={displayMode} onValueChange={(v) => setDisplayMode(v as WidgetDisplayMode)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="simple">{t('components.widgetManager.displayModes.simple')}</SelectItem>
                    <SelectItem value="page">{t('components.widgetManager.displayModes.page')}</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {displayMode === 'page' ? t('components.widgetManager.displayModeHints.page') : t('components.widgetManager.displayModeHints.simple')}
                </p>
              </div>

              {displayMode === 'page' && (
                <div className="space-y-2">
                  <Label htmlFor="widget-public-path">{t('components.widgetManager.publicPath')}</Label>
                  <div className="flex items-center gap-1 min-w-0">
                    <span className="text-sm text-muted-foreground shrink-0">{origin}/s/</span>
                    <Input
                      id="widget-public-path"
                      value={publicPath}
                      onChange={(e) => setPublicPath(e.target.value)}
                      placeholder={t('components.widgetManager.publicPathPlaceholder')}
                      maxLength={40}
                      aria-invalid={!pathValid}
                    />
                  </div>
                  <p className={`text-xs ${pathValid ? 'text-muted-foreground' : 'text-destructive'}`}>{t('components.widgetManager.publicPathHint')}</p>
                </div>
              )}

              <div className="space-y-2">
                <Label htmlFor="widget-public-address">{t('components.widgetManager.publicAddress')}</Label>
                <Input
                  id="widget-public-address"
                  value={publicAddress}
                  onChange={(e) => setPublicAddress(e.target.value)}
                  placeholder={(view === 'edit' ? editTarget?.serverConfig?.host : servers.find((s) => s.id === serverConfigId)?.host) ?? ''}
                  maxLength={253}
                />
                <p className="text-xs text-muted-foreground">{t('components.widgetManager.publicAddressHint')}</p>
              </div>

              <Separator />

              <div className="space-y-2">
                <Label>{t('components.widgetManager.channelVisibility')}</Label>
                <Select value={channelVisibility} onValueChange={(v) => setChannelVisibility(v as WidgetChannelVisibility)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('components.widgetManager.visibility.all')}</SelectItem>
                    <SelectItem value="selected">{t('components.widgetManager.visibility.selected')}</SelectItem>
                  </SelectContent>
                </Select>
                {channelVisibility === 'selected' && (
                  <>
                    <p className="text-xs text-muted-foreground">{t('components.widgetManager.visibilityHint')}</p>
                    <WidgetChannelPicker
                      serverConfigId={view === 'edit' ? editTarget?.serverConfigId ?? 0 : serverConfigId}
                      virtualServerId={view === 'edit' ? editTarget?.virtualServerId ?? 0 : virtualServerId}
                      value={visibleChannels}
                      onChange={setVisibleChannels}
                    />
                  </>
                )}
              </div>

              <Separator />

              <div className="flex items-center justify-between">
                <Label>{t('components.widgetManager.showChannelTree')}</Label>
                <Switch checked={showChannelTree} onCheckedChange={setShowChannelTree} />
              </div>

              <div className="flex items-center justify-between">
                <Label>{t('components.widgetManager.showClients')}</Label>
                <Switch checked={showClients} onCheckedChange={setShowClients} />
              </div>

              <div className="flex items-center justify-between">
                <Label>{t('components.widgetManager.hideEmptyChannels')}</Label>
                <Switch checked={hideEmptyChannels} onCheckedChange={setHideEmptyChannels} />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <Label htmlFor="widget-show-banners">{t('components.widgetManager.showBanners')}</Label>
                  <Switch id="widget-show-banners" checked={showBanners} onCheckedChange={setShowBanners} />
                </div>
                <p className="text-xs text-muted-foreground">{t('components.widgetManager.showBannersHint')}</p>
              </div>

              {showBanners && (
                <div className="space-y-2">
                  <Label>{t('components.widgetManager.bannerChannels')}</Label>
                  <p className="text-xs text-muted-foreground">{t('components.widgetManager.bannerChannelsHint')}</p>
                  <WidgetChannelPicker
                    forBanners
                    serverConfigId={view === 'edit' ? editTarget?.serverConfigId ?? 0 : serverConfigId}
                    virtualServerId={view === 'edit' ? editTarget?.virtualServerId ?? 0 : virtualServerId}
                    value={bannerChannels}
                    onChange={setBannerChannels}
                  />
                </div>
              )}

              {/* The public page always shows the whole tree. */}
              {displayMode === 'simple' && (
                <div className="space-y-2">
                  <Label>{t('components.widgetManager.maxChannelDepth', { depth: maxChannelDepth })}</Label>
                  <Slider min={1} max={10} step={1} value={[maxChannelDepth]} onValueChange={([v]) => setMaxChannelDepth(v)} />
                </div>
              )}

              {displayMode === 'page' && (
                <>
                  <Separator />
                  <WidgetPageSectionsEditor
                    aboutEnabled={aboutEnabled} about={about} onAboutEnabled={setAboutEnabled} onAbout={setAbout}
                    rulesEnabled={rulesEnabled} rules={rules} faqEnabled={faqEnabled} faq={faq}
                    onRulesEnabled={setRulesEnabled} onRules={setRules} onFaqEnabled={setFaqEnabled} onFaq={setFaq}
                  />
                </>
              )}

              {!faqValid && <p role="alert" className="text-sm text-destructive">{t('components.widgetManager.errors.faqIncomplete')}</p>}
              {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}

              <div className="flex justify-end gap-2 pt-2">
                <Button variant="outline" onClick={() => setView('list')}>{t('common.cancel')}</Button>
                <Button
                  onClick={view === 'create' ? handleCreate : handleUpdate}
                  disabled={!name.trim() || !pathValid || !faqValid || createWidget.isPending || updateWidget.isPending}
                >
                  {view === 'create' ? t('common.create') : t('common.save')}
                </Button>
              </div>

              {/* Belongs to the virtual server, not to this one widget, and saves on its own button. */}
              {isAdmin && view === 'edit' && editTarget && (
                <>
                  <Separator />
                  <OnlineCountFilterEditor configId={editTarget.serverConfigId} sid={editTarget.virtualServerId} scope="widgets" />
                </>
              )}
            </div>
          )}

          {/* EMBED VIEW */}
          {view === 'embed' && embedTarget && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <p className="font-medium text-sm">{embedTarget.name}</p>
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => handleRegenerate(embedTarget)}>
                  <RefreshCw className="h-3 w-3 mr-1" /> {t('components.widgetManager.regenerateToken')}
                </Button>
              </div>

              {embedTarget.displayMode === 'page' && (
                <div className="space-y-2 rounded-md border p-3">
                  <Label className="text-xs text-muted-foreground">{t('components.widgetManager.pageLinks')}</Label>
                  {[`${origin}/widget/${embedTarget.token}`, ...(embedTarget.publicPath ? [`${origin}/s/${embedTarget.publicPath}`] : [])].map((url) => (
                    <div key={url} className="flex items-center gap-2">
                      <code className="flex-1 bg-muted rounded-md p-2 text-xs font-mono break-all">{url}</code>
                      <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" aria-label={t('common.copy')} onClick={() => copy(url)}>
                        <Copy className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                  <p className="text-xs text-muted-foreground">{t('components.widgetManager.pageLinksHint')}</p>
                </div>
              )}

              <Tabs defaultValue="iframe">
                <TabsList className="w-full">
                  <TabsTrigger value="iframe" className="flex-1">iFrame</TabsTrigger>
                  <TabsTrigger value="image" className="flex-1">{t('components.widgetManager.imageUrls')}</TabsTrigger>
                  <TabsTrigger value="bbcode" className="flex-1">BBCode</TabsTrigger>
                </TabsList>

                <TabsContent value="iframe" className="space-y-2">
                  <Label className="text-xs text-muted-foreground">{t('components.widgetManager.pasteIntoHtml')}</Label>
                  <div className="relative">
                    <code className="block bg-muted rounded-md p-3 text-xs font-mono break-all leading-relaxed">
                      {`<iframe src="${origin}${pageUrl(embedTarget)}" width="420" height="600" frameborder="0" scrolling="auto" style="border-radius:8px;border:none;"></iframe>`}
                    </code>
                    <Button
                      size="icon" variant="ghost"
                      className="absolute top-1 right-1 h-7 w-7"
                      onClick={() => copy(`<iframe src="${origin}${pageUrl(embedTarget)}" width="420" height="600" frameborder="0" scrolling="auto" style="border-radius:8px;border:none;"></iframe>`)}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TabsContent>

                <TabsContent value="image" className="space-y-3">
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t('components.widgetManager.svgLabel')}</Label>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 bg-muted rounded-md p-2 text-xs font-mono break-all">
                        {`${origin}/api/widget/${embedTarget.token}/image.svg`}
                      </code>
                      <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" onClick={() => copy(`${origin}/api/widget/${embedTarget.token}/image.svg`)}>
                        <Copy className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t('components.widgetManager.pngLabel')}</Label>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 bg-muted rounded-md p-2 text-xs font-mono break-all">
                        {`${origin}/api/widget/${embedTarget.token}/image.png`}
                      </code>
                      <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" onClick={() => copy(`${origin}/api/widget/${embedTarget.token}/image.png`)}>
                        <Copy className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t('components.widgetManager.htmlImgLabel')}</Label>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 bg-muted rounded-md p-2 text-xs font-mono break-all">
                        {`<img src="${origin}/api/widget/${embedTarget.token}/image.png" alt="TeamSpeak Server" />`}
                      </code>
                      <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" onClick={() => copy(`<img src="${origin}/api/widget/${embedTarget.token}/image.png" alt="TeamSpeak Server" />`)}>
                        <Copy className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </TabsContent>

                <TabsContent value="bbcode" className="space-y-2">
                  <Label className="text-xs text-muted-foreground">{t('components.widgetManager.bbcodeLabel')}</Label>
                  <div className="relative">
                    <code className="block bg-muted rounded-md p-3 text-xs font-mono break-all">
                      {`[img]${origin}/api/widget/${embedTarget.token}/image.png[/img]`}
                    </code>
                    <Button
                      size="icon" variant="ghost"
                      className="absolute top-1 right-1 h-7 w-7"
                      onClick={() => copy(`[img]${origin}/api/widget/${embedTarget.token}/image.png[/img]`)}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TabsContent>
              </Tabs>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
