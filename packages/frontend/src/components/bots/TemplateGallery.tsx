import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBotTemplates, getTemplateCategories, type BotTemplate, type TemplateConfigField } from '@/data/bot-templates';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { ArrowLeft } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { FlowLibraryTab } from '@/components/bots/FlowLibrary';

interface TemplateGalleryProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (name: string, description: string, flowData: TemplateFlowData) => void;
  /** Opens straight into the config step of this template with these values, to rebuild an existing flow. */
  reconfigure?: TemplateRef;
  /** Shows the "My templates" tab (#556); deploying hands the stored file over to the import dialog. */
  onDeployLibrary?: (file: string, name: string) => void;
  /** Picks the server the flow is created on, where the page itself has no single one. */
  target?: ReactNode;
}

/** Which template a flow was built from and with what values, stored in its flowData. */
export interface TemplateRef { id: string; config: Record<string, string> }
export interface TemplateFlowData { nodes: any[]; edges: any[]; template?: TemplateRef }

export function TemplateGallery({ open, onOpenChange, onSelect, reconfigure, onDeployLibrary, target }: TemplateGalleryProps) {
  const { t } = useTranslation();
  const botTemplates = useMemo(() => getBotTemplates(t), [t]);
  const templateCategories = useMemo(() => getTemplateCategories(t), [t]);
  const [selected, setSelected] = useState<BotTemplate | null>(null);
  const [config, setConfig] = useState<Record<string, string>>({});

  const handleBack = () => {
    setSelected(null);
    setConfig({});
  };

  const handleClose = (v: boolean) => {
    if (!v) {
      setSelected(null);
      setConfig({});
    }
    onOpenChange(v);
  };

  const handleSelectTemplate = (template: BotTemplate, stored?: Record<string, string>) => {
    setSelected(template);
    // Initialize default values
    const defaults: Record<string, string> = {};
    for (const field of template.configFields) {
      if (field.defaultValue) defaults[field.key] = field.defaultValue;
    }
    setConfig({ ...defaults, ...(stored && template.migrateConfig ? template.migrateConfig(stored) : stored) });
  };

  useEffect(() => {
    if (!open || !reconfigure) return;
    const template = botTemplates.find((tpl) => tpl.id === reconfigure.id);
    if (template) handleSelectTemplate(template, reconfigure.config);
  }, [open, reconfigure, botTemplates]);

  const handleCreate = () => {
    if (!selected) return;
    const flowData: TemplateFlowData = selected.flowDataFactory(config);
    if (selected.configFields.length > 0) flowData.template = { id: selected.id, config };
    onSelect(selected.name, selected.description, flowData);
    handleClose(false);
  };

  const isFieldVisible = (field: TemplateConfigField): boolean => {
    if (!field.conditions || field.conditions.length === 0) return true;
    return field.conditions.every((c) => {
      const controllingField = selected?.configFields.find((f) => f.key === c.field);
      const effectiveValue = config[c.field] ?? controllingField?.defaultValue ?? '';
      return effectiveValue === c.value;
    });
  };

  const isValid = selected
    ? selected.configFields.filter(f => f.required && isFieldVisible(f)).every(f => config[f.key]?.trim())
    : false;

  const builtIn = (
    <div className="overflow-y-auto max-h-[60vh] px-6">
      <div className="space-y-6 pb-4">
        {templateCategories.map((cat) => {
          const templates = botTemplates.filter(tpl => tpl.category === cat.id);
          if (templates.length === 0) return null;
          return (
            <div key={cat.id}>
              <div className="mb-2">
                <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground/60">{cat.label}</p>
                <p className="text-[10px] text-muted-foreground">{cat.description}</p>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {templates.map((tpl) => {
                  const Icon = tpl.icon;
                  return (
                    <button
                      key={tpl.id}
                      className={cn(
                        'flex items-start gap-3 rounded-lg border border-border bg-card/50 p-3 text-left transition-colors',
                        'hover:border-primary/40 hover:bg-primary/5',
                      )}
                      onClick={() => handleSelectTemplate(tpl)}
                    >
                      <div className="mt-0.5 rounded-md bg-primary/10 p-1.5">
                        <Icon className="h-4 w-4 text-primary" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-medium break-words">{tpl.name}</p>
                        <p className="text-[10px] text-muted-foreground line-clamp-2 mt-0.5 break-words">{tpl.description}</p>
                        {tpl.configFields.length > 0 && (
                          <div className="flex gap-1 mt-1.5 flex-wrap">
                            {tpl.configFields.filter(f => f.required && !f.conditions?.length).map(f => (
                              <Badge key={f.key} variant="secondary" className="text-[8px] px-1 py-0">{f.label}</Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-w-2xl grid-rows-none! block! p-0 overflow-hidden">
        <div className="p-6 pb-0">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {selected && !reconfigure && (
                <Button variant="ghost" size="icon" className="h-6 w-6 mr-1" onClick={handleBack}>
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              )}
              {selected ? t('components.templateGallery.configureTitle', { name: selected.name }) : t('components.templateGallery.title')}
            </DialogTitle>
          </DialogHeader>
        </div>

        {!selected ? (
          onDeployLibrary ? (
            <Tabs defaultValue="builtin">
              <TabsList className="mx-6 mb-3">
                <TabsTrigger value="builtin">{t('components.flowLibrary.builtInTab')}</TabsTrigger>
                <TabsTrigger value="library">{t('components.flowLibrary.tab')}</TabsTrigger>
              </TabsList>
              <TabsContent value="builtin">{builtIn}</TabsContent>
              <TabsContent value="library">
                <div className="overflow-y-auto max-h-[60vh] px-6">
                  <FlowLibraryTab onDeploy={(file, name) => { handleClose(false); onDeployLibrary(file, name); }} />
                </div>
              </TabsContent>
            </Tabs>
          ) : builtIn
        ) : (
          <>
            <div className="overflow-y-auto max-h-[60vh] px-6">
              <div className="space-y-4 pb-2">
                <p className="text-xs text-muted-foreground">{selected.description}</p>
                {target}

                {reconfigure && (
                  <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-500">{t('components.templateGallery.rebuildWarning')}</p>
                )}

                {selected.variablesHint && selected.variablesHint.length > 0 && (
                  <div className="rounded-md border border-border bg-muted/30 p-2.5">
                    <p className="text-[9px] font-semibold uppercase tracking-widest text-muted-foreground/60 mb-1">{t('components.templateGallery.availableVariables')}</p>
                    <ul className="space-y-0.5">
                      {selected.variablesHint.map((v) => (
                        <li key={v} className="text-[10px] font-mono-data text-muted-foreground">{v}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {selected.configFields.length === 0 ? (
                  <p className="text-xs text-muted-foreground/60">{t('components.templateGallery.noConfigNeeded')}</p>
                ) : (
                  <div className="space-y-3">
                    {selected.configFields.filter(isFieldVisible).map((field) => (
                      <div key={field.key} style={field.indent ? { marginLeft: field.indent * 16 } : undefined}>
                        <Label className="text-[10px] text-muted-foreground">
                          {field.label} {field.required && <span className="text-destructive">*</span>}
                        </Label>
                        {field.type === 'select' ? (
                          <Select
                            value={config[field.key] || field.defaultValue || ''}
                            onValueChange={(v) => setConfig(prev => ({ ...prev, [field.key]: v }))}
                          >
                            <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              {field.options?.map(opt => (
                                <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : field.type === 'textarea' ? (
                          <Textarea
                            className="text-xs mt-1 font-mono-data min-h-[80px]"
                            placeholder={field.placeholder}
                            value={config[field.key] || ''}
                            onChange={(e) => setConfig(prev => ({ ...prev, [field.key]: e.target.value }))}
                          />
                        ) : (
                          <Input
                            type={field.type === 'number' ? 'number' : 'text'}
                            className="h-7 text-xs mt-1 font-mono-data"
                            placeholder={field.placeholder}
                            value={config[field.key] || ''}
                            onChange={(e) => setConfig(prev => ({ ...prev, [field.key]: e.target.value }))}
                          />
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="p-6 pt-2">
              <DialogFooter>
                {reconfigure
                  ? <Button variant="outline" size="sm" onClick={() => handleClose(false)}>{t('common.cancel')}</Button>
                  : <Button variant="outline" size="sm" onClick={handleBack}>{t('common.back')}</Button>}
                <Button size="sm" onClick={handleCreate} disabled={selected.configFields.length > 0 && !isValid}>
                  {reconfigure ? t('components.templateGallery.rebuildFlow') : t('components.templateGallery.createBot')}
                </Button>
              </DialogFooter>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
