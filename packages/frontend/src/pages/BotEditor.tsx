import { useCallback, useMemo, useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router';
import { useBot, useBots, useUpdateBot } from '@/hooks/use-bots';
import { useQueries } from '@tanstack/react-query';
import { botsApi } from '@/api/bots.api';
import { useServers, serverCapabilities } from '@/hooks/use-servers';
import { SupportQueuePicker } from '@/components/bots/SupportQueuePicker';
import { APPROVAL_DEFAULT_MINUTES, APPROVAL_MAX_MINUTES, APPROVAL_MIN_MINUTES, APPROVAL_OUTPUTS, EDITABLE_ROLES, DEBOUNCE_MAX_SECONDS, RECORDING_TRIGGER_FIELDS, VARIABLE_TYPES, RETRY_EDITOR_TYPES, RETRY_MAX_ATTEMPTS, SUPPORT_TRIGGER_FIELDS, SWITCH_MAX_CASES, SUBFLOW_DEFAULT_TIMEOUT_SECONDS, SUBFLOW_MAX_TIMEOUT_SECONDS } from '@ts6/common';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import {
  ArrowLeft, Save, HelpCircle, Zap, MessageSquare, Ban, UserX, ArrowRightLeft,
  Clock, GitBranch, Variable, FileText, Webhook, Terminal, Plus, Trash2,
  Bell, PenLine, FolderPlus, FolderMinus, Users, Globe, Send,
  Moon, Timer, Megaphone, Award, Gift, Shield, Maximize2, AlertTriangle,
  Music, Volume2, LogIn, LogOut, Pause, SkipForward, Navigation, Mic, Sparkles, Repeat, ListChecks,
  BookOpen, Info, SlidersHorizontal, History, FlaskConical, X, Headset, CircleDot, Gauge, Split, Hourglass, Workflow, Flag, Play, GitCompare, ShieldCheck, Settings2,
} from 'lucide-react';
import { roleLabel } from '@/lib/roles';
import { ExecutionsPanel } from '@/components/bots/ExecutionsPanel';
import { VersionsPanel } from '@/components/bots/VersionsPanel';
import { TestResponseFields } from '@/components/bots/TestResponseFields';
import { TestPanel, stepProblem } from '@/components/bots/TestPanel';
import { secretErrorMessage } from '@/components/bots/BotSecretsCard';
import type { FlowTestReport, FlowTestResponse } from '@ts6/common';
import { TemplateGallery, type TemplateRef } from '@/components/bots/TemplateGallery';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { PlaceholderReference, PlaceholderReferenceContent } from '@/components/bots/PlaceholderReference';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { useTranslation } from 'react-i18next';
import i18n from '@/lib/i18n';
import { errorReason } from '@/lib/ts-errors';
import type { TFunction } from 'i18next';

// --- Node type definitions ---
type HandleConfig = {
  inputs: string[];   // named input ports
  outputs: string[];  // named output ports
};

interface NodeTypeDef {
  type: string;
  label: string;
  icon: React.ElementType;
  color: string;
  handles: HandleConfig;
  /** Shown on an output port instead of its id (a Call Subflow node's exits). */
  portLabels?: Record<string, string>;
}

function getTriggerNodes(t: TFunction): NodeTypeDef[] {
  const l = (type: string) => t(`pages.botEditor.nodeLabels.${type}`);
  return [
    { type: 'trigger_event', label: l('trigger_event'), icon: Zap, color: 'bg-emerald-500/20 text-emerald-800 dark:text-emerald-400 border-emerald-500/30', handles: { inputs: [], outputs: ['out'] } },
    { type: 'trigger_cron', label: l('trigger_cron'), icon: Clock, color: 'bg-amber-500/20 text-amber-800 dark:text-amber-400 border-amber-500/30', handles: { inputs: [], outputs: ['out'] } },
    { type: 'trigger_webhook', label: l('trigger_webhook'), icon: Webhook, color: 'bg-violet-500/20 text-violet-800 dark:text-violet-300 border-violet-500/30', handles: { inputs: [], outputs: ['out'] } },
    { type: 'trigger_command', label: l('trigger_command'), icon: Terminal, color: 'bg-cyan-500/20 text-cyan-800 dark:text-cyan-400 border-cyan-500/30', handles: { inputs: [], outputs: ['out'] } },
    { type: 'trigger_support', label: l('trigger_support'), icon: Headset, color: 'bg-rose-500/20 text-rose-800 dark:text-rose-300 border-rose-500/30', handles: { inputs: [], outputs: ['out'] } },
    { type: 'trigger_recording', label: l('trigger_recording'), icon: CircleDot, color: 'bg-red-500/20 text-red-800 dark:text-red-300 border-red-500/30', handles: { inputs: [], outputs: ['out'] } },
  ];
}

function getActionNodes(t: TFunction): NodeTypeDef[] {
  const l = (type: string) => t(`pages.botEditor.nodeLabels.${type}`);
  return [
    { type: 'action_message', label: l('action_message'), icon: MessageSquare, color: 'bg-blue-500/20 text-blue-800 dark:text-blue-300 border-blue-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_poke', label: l('action_poke'), icon: Bell, color: 'bg-blue-500/20 text-blue-800 dark:text-blue-300 border-blue-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_kick', label: l('action_kick'), icon: UserX, color: 'bg-red-500/20 text-red-800 dark:text-red-300 border-red-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_ban', label: l('action_ban'), icon: Ban, color: 'bg-red-500/20 text-red-800 dark:text-red-300 border-red-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_move', label: l('action_move'), icon: ArrowRightLeft, color: 'bg-orange-500/20 text-orange-800 dark:text-orange-300 border-orange-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_channelCreate', label: l('action_channelCreate'), icon: FolderPlus, color: 'bg-green-500/20 text-green-800 dark:text-green-400 border-green-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_channelEdit', label: l('action_channelEdit'), icon: PenLine, color: 'bg-green-500/20 text-green-800 dark:text-green-400 border-green-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_channelDelete', label: l('action_channelDelete'), icon: FolderMinus, color: 'bg-red-500/20 text-red-800 dark:text-red-300 border-red-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_groupAdd', label: l('action_groupAdd'), icon: Users, color: 'bg-indigo-500/20 text-indigo-800 dark:text-indigo-300 border-indigo-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_groupRemove', label: l('action_groupRemove'), icon: Users, color: 'bg-indigo-500/20 text-indigo-800 dark:text-indigo-300 border-indigo-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_webquery', label: l('action_webquery'), icon: Terminal, color: 'bg-sky-500/20 text-sky-800 dark:text-sky-300 border-sky-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_webhook', label: l('action_webhook'), icon: Send, color: 'bg-sky-500/20 text-sky-800 dark:text-sky-300 border-sky-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_httpRequest', label: l('action_httpRequest'), icon: Globe, color: 'bg-sky-500/20 text-sky-800 dark:text-sky-300 border-sky-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
  ];
}

function getVoiceActionNodes(t: TFunction): NodeTypeDef[] {
  const l = (type: string) => t(`pages.botEditor.nodeLabels.${type}`);
  return [
    { type: 'action_voicePlay', label: l('action_voicePlay'), icon: Music, color: 'bg-pink-500/20 text-pink-800 dark:text-pink-300 border-pink-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_voiceStop', label: l('action_voiceStop'), icon: Music, color: 'bg-pink-500/20 text-pink-800 dark:text-pink-300 border-pink-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_voiceJoinChannel', label: l('action_voiceJoinChannel'), icon: LogIn, color: 'bg-pink-500/20 text-pink-800 dark:text-pink-300 border-pink-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_voiceLeaveChannel', label: l('action_voiceLeaveChannel'), icon: LogOut, color: 'bg-pink-500/20 text-pink-800 dark:text-pink-300 border-pink-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_voiceVolume', label: l('action_voiceVolume'), icon: Volume2, color: 'bg-pink-500/20 text-pink-800 dark:text-pink-300 border-pink-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_voicePauseResume', label: l('action_voicePauseResume'), icon: Pause, color: 'bg-pink-500/20 text-pink-800 dark:text-pink-300 border-pink-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_voiceSkip', label: l('action_voiceSkip'), icon: SkipForward, color: 'bg-pink-500/20 text-pink-800 dark:text-pink-300 border-pink-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_voiceSeek', label: l('action_voiceSeek'), icon: Navigation, color: 'bg-pink-500/20 text-pink-800 dark:text-pink-300 border-pink-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_voiceTts', label: l('action_voiceTts'), icon: Mic, color: 'bg-pink-500/20 text-pink-800 dark:text-pink-300 border-pink-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
  ];
}

function getSmartActionNodes(t: TFunction): NodeTypeDef[] {
  const l = (type: string) => t(`pages.botEditor.nodeLabels.${type}`);
  return [
    { type: 'action_afkMover', label: l('action_afkMover'), icon: Moon, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_idleKicker', label: l('action_idleKicker'), icon: Timer, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_pokeGroup', label: l('action_pokeGroup'), icon: Megaphone, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_rankCheck', label: l('action_rankCheck'), icon: Award, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_rankBonus', label: l('action_rankBonus'), icon: Gift, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_tempChannelCleanup', label: l('action_tempChannelCleanup'), icon: Trash2, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_exclusiveGroups', label: l('action_exclusiveGroups'), icon: Shield, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_serverName', label: l('action_serverName'), icon: PenLine, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_inactiveChannels', label: l('action_inactiveChannels'), icon: FolderMinus, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_inactiveClients', label: l('action_inactiveClients'), icon: UserX, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_channelPool', label: l('action_channelPool'), icon: FolderPlus, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_supportEnqueue', label: l('action_supportEnqueue'), icon: Headset, color: 'bg-rose-500/20 text-rose-800 dark:text-rose-300 border-rose-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_animatedChannel', label: l('action_animatedChannel'), icon: Sparkles, color: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30', handles: { inputs: [], outputs: [] } },
  ];
}

/**
 * An example call for a webhook trigger, with the secret left as a placeholder. Signed: a shell
 * sketch that signs "<timestamp>.<body>" with HMAC-SHA256 the way the backend checks it.
 */
/** Variable / List Membership node: a variable of this flow, or one every flow of the virtual server shares. */
function VariableScopeField({ config, onChange }: { config: Record<string, any>; onChange: (scope: 'flow' | 'global') => void }) {
  const { t } = useTranslation();
  return (
    <div>
      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.variable.scopeLabel')}</Label>
      <Select value={config.scope === 'global' ? 'global' : 'flow'} onValueChange={(v) => onChange(v === 'global' ? 'global' : 'flow')}>
        <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="flow">{t('pages.botEditor.config.variable.scopeFlow')}</SelectItem>
          <SelectItem value="global">{t('pages.botEditor.config.variable.scopeGlobal')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

function webhookExample(method: string, url: string, signed: boolean): string {
  const post = method === 'POST';
  if (!signed) {
    return `curl -X ${method} \\\n  -H "X-Webhook-Secret: <secret>" \\\n${post ? `  -H "Content-Type: application/json" -d '{}' \\\n` : ''}  ${url}`;
  }
  return [
    `TS=$(date +%s)`,
    `BODY='${post ? '{}' : ''}'`,
    `SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac '<secret>' | sed 's/^.* //')`,
    `curl -X ${method} \\`,
    `  -H "X-Webhook-Timestamp: $TS" \\`,
    `  -H "X-Webhook-Signature: sha256=$SIG" \\`,
    ...(post ? [`  -H "Content-Type: application/json" -d "$BODY" \\`] : []),
    `  ${url}`,
  ].join('\n');
}

/** The time zones the Cron trigger and Animated Channel nodes offer for {{time.*}}. */
const TIMEZONES = ['Europe/Berlin', 'Europe/London', 'Europe/Paris', 'Europe/Moscow', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Asia/Tokyo', 'UTC'];

function getLogicNodes(t: TFunction): NodeTypeDef[] {
  const l = (type: string) => t(`pages.botEditor.nodeLabels.${type}`);
  return [
    { type: 'condition', label: l('condition'), icon: GitBranch, color: 'bg-purple-500/20 text-purple-800 dark:text-purple-300 border-purple-500/30', handles: { inputs: ['in'], outputs: ['true', 'false'] } },
    { type: 'switch', label: l('switch'), icon: Split, color: 'bg-purple-500/20 text-purple-800 dark:text-purple-300 border-purple-500/30', handles: { inputs: ['in'], outputs: ['case_1', 'case_2', 'else'] } },
    { type: 'rateLimit', label: l('rateLimit'), icon: Gauge, color: 'bg-purple-500/20 text-purple-800 dark:text-purple-300 border-purple-500/30', handles: { inputs: ['in'], outputs: ['true', 'false'] } },
    { type: 'debounce', label: l('debounce'), icon: Hourglass, color: 'bg-purple-500/20 text-purple-800 dark:text-purple-300 border-purple-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'approval', label: l('approval'), icon: ShieldCheck, color: 'bg-amber-500/20 text-amber-800 dark:text-amber-400 border-amber-500/30', handles: { inputs: ['in'], outputs: [...APPROVAL_OUTPUTS] } },
    { type: 'loop', label: l('loop'), icon: Repeat, color: 'bg-fuchsia-500/20 text-fuchsia-800 dark:text-fuchsia-300 border-fuchsia-500/30', handles: { inputs: ['in'], outputs: ['body', 'after'] } },
    { type: 'delay', label: l('delay'), icon: Clock, color: 'bg-zinc-500/20 text-zinc-800 dark:text-zinc-300 border-zinc-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'variable', label: l('variable'), icon: Variable, color: 'bg-teal-500/20 text-teal-800 dark:text-teal-400 border-teal-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'log', label: l('log'), icon: FileText, color: 'bg-zinc-500/20 text-zinc-800 dark:text-zinc-300 border-zinc-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_generateCode', label: l('action_generateCode'), icon: Sparkles, color: 'bg-teal-500/20 text-teal-800 dark:text-teal-400 border-teal-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_countOnlineInGroups', label: l('action_countOnlineInGroups'), icon: Users, color: 'bg-teal-500/20 text-teal-800 dark:text-teal-400 border-teal-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
    { type: 'action_listMembership', label: l('action_listMembership'), icon: ListChecks, color: 'bg-teal-500/20 text-teal-800 dark:text-teal-400 border-teal-500/30', handles: { inputs: ['in'], outputs: ['out'] } },
  ];
}

/** Subflows (#41): a subflow's Start and Exit nodes, and the Call node any flow can use. */
function getSubflowNodes(t: TFunction): NodeTypeDef[] {
  const l = (type: string) => t(`pages.botEditor.nodeLabels.${type}`);
  const color = 'bg-sky-500/20 text-sky-800 dark:text-sky-300 border-sky-500/30';
  return [
    { type: 'subflow_start', label: l('subflow_start'), icon: Play, color, handles: { inputs: [], outputs: ['out'] } },
    { type: 'subflow_exit', label: l('subflow_exit'), icon: Flag, color, handles: { inputs: ['in'], outputs: [] } },
    { type: 'subflow_call', label: l('subflow_call'), icon: Workflow, color, handles: { inputs: ['in'], outputs: ['error'] } },
  ];
}

/**
 * The exits of the subflows the open flow's Call nodes name, by subflow id; BotEditor fills it as they load.
 * shortcut: module-level so getNodeMeta and nodeHeight stay plain functions; fine while one editor is open at a time.
 */
const subflowExits = new Map<number, { id: string; name: string }[]>();

function getAllNodeTypes(t: TFunction): NodeTypeDef[] {
  return [...getTriggerNodes(t), ...getActionNodes(t), ...getVoiceActionNodes(t), ...getSmartActionNodes(t), ...getLogicNodes(t), ...getSubflowNodes(t)];
}

/** A subflow has no triggers; it alone has Start and Exit nodes. */
function getNodeCategories(t: TFunction, isSubflow = false) {
  const subflowNodes = getSubflowNodes(t).filter((n) => isSubflow || n.type === 'subflow_call');
  return [
    ...(isSubflow ? [] : [{ label: t('pages.botEditor.categories.triggers'), nodes: getTriggerNodes(t) }]),
    { label: t('pages.botEditor.categories.actions'), nodes: getActionNodes(t) },
    { label: t('pages.botEditor.categories.voice'), nodes: getVoiceActionNodes(t) },
    { label: t('pages.botEditor.categories.smartActions'), nodes: getSmartActionNodes(t) },
    { label: t('pages.botEditor.categories.logic'), nodes: getLogicNodes(t) },
    { label: t('pages.botEditor.categories.subflows'), nodes: subflowNodes },
  ];
}

/**
 * Approval nodes (#49) that a run may reach while something else of it still waits: inside a Loop
 * body, behind a node with more than one connection on the same output, or in a subflow. The
 * backend ends such a run with an error; this only warns. Labels of the nodes found.
 */
function misplacedApprovals(nodes: { id: string; type: string; label: string }[], edges: { source: string; sourcePort: string; target: string }[], isSubflow: boolean): string[] {
  const approvals = nodes.filter((n) => n.type === 'approval');
  if (isSubflow) return approvals.map((n) => n.label);
  const type = new Map(nodes.map((n) => [n.id, n.type]));
  const parents = new Map<string, typeof edges>();
  for (const e of edges) parents.set(e.target, [...(parents.get(e.target) ?? []), e]);
  const forks = (e: (typeof edges)[number]) => edges.filter((x) => x.source === e.source && x.sourcePort === e.sourcePort).length > 1;
  return approvals.filter((a) => {
    const seen = new Set<string>();
    const stack = [a.id];
    while (stack.length) {
      for (const e of parents.get(stack.pop()!) ?? []) {
        if ((type.get(e.source) === 'loop' && e.sourcePort === 'body') || forks(e)) return true;
        if (!seen.has(e.source)) { seen.add(e.source); stack.push(e.source); }
      }
    }
    return false;
  }).map((n) => n.label);
}

/** A Switch node's cases (expressions); a new or broken one counts as two empty cases. */
function switchCases(config: Record<string, any> | undefined): string[] {
  return Array.isArray(config?.cases) && config.cases.length > 0 ? config.cases : ['', ''];
}

/** `config`: the node's own settings, for a Switch whose outputs follow its number of cases. */
function getNodeMeta(type: string, t: TFunction, config?: Record<string, any>): NodeTypeDef | undefined {
  const meta = getAllNodeTypes(t).find((n) => n.type === type);
  if (!meta) return meta;
  if (type === 'switch') {
    return { ...meta, handles: { ...meta.handles, outputs: [...switchCases(config).map((_, i) => `case_${i + 1}`), 'else'] } };
  }
  if (type === 'approval') {
    return { ...meta, portLabels: Object.fromEntries(APPROVAL_OUTPUTS.map((p) => [p, t(`pages.botEditor.config.approval.out_${p}`)])) };
  }
  if (type === 'subflow_call') {
    // One output per exit of the chosen subflow (named by the exit node's id), then 'error'.
    const exits = subflowExits.get(Number(config?.subflowId)) ?? [];
    return { ...meta, handles: { ...meta.handles, outputs: [...exits.map((x) => x.id), 'error'] }, portLabels: Object.fromEntries(exits.map((x) => [x.id, x.name])) };
  }
  // Every action node the backend dispatches through its generic 'action'
  // case can optionally have an 'error' edge wired - followed instead of
  // aborting the whole flow when the action throws. Added here centrally
  // (not on ~30 individual definitions above) so it applies uniformly;
  // excludes action_animatedChannel, whose lifecycle isn't per-execution
  // (empty outputs already).
  // A Variable node's write can fail its type check (#50): same optional error output.
  if ((type.startsWith('action_') || type === 'variable') && meta.handles.outputs.length > 0 && !meta.handles.outputs.includes('error')) {
    return { ...meta, handles: { ...meta.handles, outputs: [...meta.handles.outputs, 'error'] } };
  }
  return meta;
}

// --- Constants ---
const NODE_W = 180;
const NODE_H = 64;
const HANDLE_R = 6;

/** Taller for a Switch with many cases, so its output ports keep their distance. */
function nodeHeight(n: { type: string; config: Record<string, any> }): number {
  if (n.type === 'subflow_call') return Math.max(NODE_H, ((subflowExits.get(Number(n.config?.subflowId))?.length ?? 0) + 2) * 14);
  return n.type === 'switch' ? Math.max(NODE_H, (switchCases(n.config).length + 2) * 14) : NODE_H;
}
// Smallest canvas, so an empty or tiny flow still gets room to drag around in.
const CANVAS_MIN_W = 2000;
const CANVAS_MIN_H = 1200;
// Free space kept beyond the right-most and bottom-most node, so there is
// somewhere to drag a node to instead of hitting the end of the canvas.
const CANVAS_PAD = 320;

// Connections run only horizontally and vertically, the way Node-RED and n8n
// draw them. Curves looked tidy on a two-node flow and turned into a thicket on
// a real one: overlapping bows are impossible to tell apart, and a bow whose
// target sat to the left swept across everything in between. Right angles with
// rounded corners let the eye follow a single line across a busy canvas.
const EDGE_LEAD = 24;    // straight stub leaving a node before the first turn
const EDGE_DETOUR = 90;  // how far below both ends a backwards run passes
const EDGE_RADIUS = 10;  // corner rounding

type Point = { x: number; y: number };

const dist = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
const samePoint = (a: Point, b: Point) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5;

/** A point `r` along the way from `from` towards `to`. */
function towards(from: Point, to: Point, r: number): Point {
  const d = dist(from, to);
  if (d === 0) return { ...from };
  return { x: from.x + ((to.x - from.x) / d) * r, y: from.y + ((to.y - from.y) / d) * r };
}

/**
 * Turn a polyline into a path with rounded corners. The radius is trimmed per
 * corner to half the shorter of its two segments, so a short segment rounds off
 * neatly instead of two corners overshooting into each other.
 */
function roundedPath(pts: Point[], radius = EDGE_RADIUS): string {
  if (pts.length < 2) return '';
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const corner = pts[i];
    const next = pts[i + 1];
    const r = Math.min(radius, dist(prev, corner) / 2, dist(corner, next) / 2);
    if (r < 0.5) {
      d += ` L ${corner.x} ${corner.y}`;
      continue;
    }
    const a = towards(corner, prev, r);
    const b = towards(corner, next, r);
    d += ` L ${a.x} ${a.y} Q ${corner.x} ${corner.y}, ${b.x} ${b.y}`;
  }
  const last = pts[pts.length - 1];
  return `${d} L ${last.x} ${last.y}`;
}

/**
 * Drop points that are not corners: repeats, and anything the line passes
 * straight through. Rounding those would put a little wobble in the middle of
 * a straight run, because the rounding has no idea they are not real turns.
 */
function corners(pts: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of pts) {
    if (out.length === 0 || !samePoint(p, out[out.length - 1])) out.push(p);
  }
  const res: Point[] = [];
  for (let i = 0; i < out.length; i++) {
    if (i === 0 || i === out.length - 1) {
      res.push(out[i]);
      continue;
    }
    const a = res[res.length - 1];
    const b = out[i];
    const c = out[i + 1];
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (Math.abs(cross) < 0.5) continue;
    res.push(b);
  }
  return res;
}

/** Corner for a hop that leaves horizontally and arrives vertically. */
function hopTo(from: Point, to: Point): Point[] {
  if (Math.abs(from.y - to.y) < 0.5 || Math.abs(from.x - to.x) < 0.5) return [];
  return [{ x: to.x, y: from.y }];
}

/** Corner for a hop that leaves vertically and arrives horizontally - which is
 *  how every connection has to meet an input port. */
function hopInto(from: Point, to: Point): Point[] {
  if (Math.abs(from.y - to.y) < 0.5 || Math.abs(from.x - to.x) < 0.5) return [];
  return [{ x: from.x, y: to.y }];
}

/** A node's box, grown by the clearance a line should keep from it. */
type Rect = { x: number; y: number; w: number; h: number };

/** How far a line stays clear of a box it is routed around. */
const EDGE_CLEARANCE = 14;

function nodeRect(n: FlowNode): Rect {
  return {
    x: n.x - EDGE_CLEARANCE,
    y: n.y - EDGE_CLEARANCE,
    w: NODE_W + EDGE_CLEARANCE * 2,
    h: nodeHeight(n) + EDGE_CLEARANCE * 2,
  };
}

/** Axis-aligned segment against a box. Touching the edge does not count. */
function segmentHitsRect(a: Point, b: Point, r: Rect): boolean {
  return (
    Math.max(a.x, b.x) > r.x &&
    Math.min(a.x, b.x) < r.x + r.w &&
    Math.max(a.y, b.y) > r.y &&
    Math.min(a.y, b.y) < r.y + r.h
  );
}

function crossings(pts: Point[], obstacles: Rect[]): number {
  let n = 0;
  for (let i = 1; i < pts.length; i++) {
    for (const r of obstacles) {
      if (segmentHitsRect(pts[i - 1], pts[i], r)) n++;
    }
  }
  return n;
}

/** The plain left-to-right shape: out, across at `midX`, in. */
function stepRoute(src: Point, tgt: Point, stubOut: Point, stubIn: Point, midX: number): Point[] {
  const pts = [src, stubOut];
  if (Math.abs(src.y - tgt.y) >= 0.5) {
    pts.push({ x: midX, y: src.y }, { x: midX, y: tgt.y });
  }
  pts.push(stubIn, tgt);
  return corners(pts);
}

/** The go-around shape: out, up or down to `y`, across, back in. */
function detourRoute(src: Point, tgt: Point, outX: number, inX: number, y: number): Point[] {
  return corners([
    src,
    { x: outX, y: src.y },
    { x: outX, y },
    { x: inX, y },
    { x: inX, y: tgt.y },
    tgt,
  ]);
}

/** Up to `limit` values, nearest the default first. */
function nearest(values: number[], preferred: number, limit: number): number[] {
  return values.sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred)).slice(0, limit);
}

/**
 * Candidate positions for the vertical leg, or for the height a detour runs at:
 * the default first, then just clear of every obstacle edge. Sorted by distance
 * from the default so an equally good route stays close to the obvious one
 * instead of wandering off somewhere surprising.
 */
function candidates(preferred: number, edges: number[], lo: number, hi: number): number[] {
  const all = [preferred, ...edges].filter((v) => v >= lo && v <= hi);
  const seen = new Set<number>();
  const out: number[] = [];
  for (const v of all.sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred))) {
    const key = Math.round(v);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * Every point a connection passes through, source and target included.
 *
 * Left to right it steps across between the two nodes; one whose target sits to
 * the LEFT of its source cannot do that without doubling back over itself, so
 * it leaves to the right, passes clear of both ends and comes back in.
 *
 * Where it steps across, and how far out a detour runs, are the only real
 * choices in that shape - so rather than search for arbitrary paths, this tries
 * the positions that clear the node boxes and keeps the best one. That is cheap
 * enough to redo on every mouse move while a node is being dragged, and it is
 * predictable: an equally good route stays near the obvious one. In a layout
 * with no gap left, nothing scores zero and the plain route is used rather than
 * some contorted way around - a line crossing a box beats a line nobody can
 * follow.
 *
 * Bend points placed by hand replace the automatic middle entirely. Those are
 * an instruction, so no avoidance is applied over the top of them.
 */
function edgePoints(src: Point, tgt: Point, waypoints?: Point[], obstacles: Rect[] = []): Point[] {
  let stubOut = { x: src.x + EDGE_LEAD, y: src.y };
  let stubIn = { x: tgt.x - EDGE_LEAD, y: tgt.y };
  // Two nodes closer together than both stubs put the leaving stub to the
  // right of the arriving one, and the line jinks backwards between them. Meet
  // in the middle instead. Backwards connections are left alone: their stubs
  // are meant to be on the far side of each other, that is the detour.
  if (tgt.x > src.x && stubOut.x > stubIn.x) {
    const mid = (src.x + tgt.x) / 2;
    stubOut = { x: mid, y: src.y };
    stubIn = { x: mid, y: tgt.y };
  }

  if (waypoints && waypoints.length > 0) {
    const pts: Point[] = [src, stubOut];
    let prev = stubOut;
    for (const w of waypoints) {
      pts.push(...hopTo(prev, w), w);
      prev = w;
    }
    pts.push(...hopInto(prev, stubIn), stubIn, tgt);
    return corners(pts);
  }

  const routes: Point[][] = [];

  if (tgt.x > src.x) {
    // Never left of where the line leaves the source or right of where it has
    // to meet the target: outside that range the vertical leg lands behind its
    // own start and draws a spike.
    const lo = Math.min(stubOut.x, stubIn.x);
    const hi = Math.max(stubOut.x, stubIn.x);
    const preferred = Math.max(lo, Math.min(hi, (src.x + tgt.x) / 2));
    const xs = obstacles.flatMap((r) => [r.x, r.x + r.w]);
    for (const x of candidates(preferred, xs, lo, hi)) {
      routes.push(stepRoute(src, tgt, stubOut, stubIn, x));
    }
  }

  // Available to both directions: backwards connections have no other shape,
  // and a forward one hemmed in on every crossing point can still get out by
  // going around.
  const preferredY = Math.max(src.y, tgt.y) + EDGE_DETOUR;
  const ys = obstacles.flatMap((r) => [r.y - EDGE_CLEARANCE, r.y + r.h + EDGE_CLEARANCE]);
  // A detour running level with either end is not a detour: it doubles back
  // over its own stub instead of going around anything.
  const clearOfEnds = (y: number) =>
    Math.abs(y - src.y) > NODE_H / 2 + EDGE_CLEARANCE && Math.abs(y - tgt.y) > NODE_H / 2 + EDGE_CLEARANCE;
  const detourYs = candidates(preferredY, ys, 0, Number.MAX_SAFE_INTEGER).filter(clearOfEnds);
  for (const y of detourYs) {
    routes.push(detourRoute(src, tgt, stubOut.x, stubIn.x, y));
  }

  // Crossings dominate; among equals, the simpler shape wins.
  const score = (route: Point[]) => crossings(route, obstacles) * 100 + route.length;

  // Candidates come nearest-the-obvious-one first, so the first clear route is
  // also the least surprising one - no reason to price the rest.
  let best: Point[] | null = null;
  let bestScore = Infinity;
  const consider = (route: Point[]): boolean => {
    const value = score(route);
    if (value < bestScore) {
      bestScore = value;
      best = route;
    }
    return value < 100;
  };

  for (const route of routes) {
    if (consider(route)) return route;
  }

  // Nothing clean yet. A detour's two vertical legs have been pinned to the
  // stubs so far, so a node standing on either one blocks every height at once
  // - which is precisely the case that leaves a connection with nowhere to go.
  // Let the legs move as well, but only now: this is several times the work of
  // the first pass, and the first pass answers almost every connection.
  //
  // Deliberately not skipped while a node is being dragged. That was tried, on
  // the assumption this pass was what made dragging expensive; measured on a
  // 13-node flow it changed nothing (about 21ms a frame either way, which is
  // React re-rendering the nodes and connections, not the search). Keeping it
  // on means the picture never changes shape on release.
  const outXs = nearest(
    [stubOut.x, ...obstacles.flatMap((r) => [r.x - EDGE_CLEARANCE, r.x + r.w + EDGE_CLEARANCE])]
      .filter((x) => x >= src.x + EDGE_LEAD),
    stubOut.x,
    6,
  );
  const inXs = nearest(
    [stubIn.x, ...obstacles.flatMap((r) => [r.x - EDGE_CLEARANCE, r.x + r.w + EDGE_CLEARANCE])]
      .filter((x) => x <= tgt.x - EDGE_LEAD),
    stubIn.x,
    6,
  );
  for (const outX of outXs) {
    for (const inX of inXs) {
      for (const y of detourYs.slice(0, 8)) {
        const route = detourRoute(src, tgt, outX, inX, y);
        if (consider(route)) return route;
      }
    }
  }
  return best!;
}

function edgePath(src: Point, tgt: Point, waypoints?: Point[], obstacles: Rect[] = []): string {
  return roundedPath(edgePoints(src, tgt, waypoints, obstacles));
}

/**
 * Where the "bend it here" handle sits on a connection that has none yet - the
 * middle of its longest straight run, the roomiest place to grab - together
 * with the bend points a click there should actually store.
 *
 * Storing only that one point is what made the line jump out from under the
 * handle: a connection with no bend points is routed by one rule (step across
 * at the halfway mark, or pass below both ends when running backwards) and one
 * with bend points by another (hop to each point in turn), so a lone point in
 * the middle of a long run re-routes everything around it and strands the
 * handle beside its own line. Seeding the automatic route's own corners
 * alongside the new point reproduces the current shape exactly - and makes
 * every bend that was already there draggable, which is what someone reaching
 * for a line wanted in the first place.
 */
function edgeGhostSpot(src: Point, tgt: Point, obstacles: Rect[] = []): { point: Point; seed: Point[] } {
  const pts = edgePoints(src, tgt, undefined, obstacles);
  let end = 1;
  let bestLen = -1;
  for (let i = 1; i < pts.length; i++) {
    const len = dist(pts[i - 1], pts[i]);
    if (len > bestLen) {
      bestLen = len;
      end = i;
    }
  }
  const point = {
    x: (pts[end - 1].x + pts[end].x) / 2,
    y: (pts[end - 1].y + pts[end].y) / 2,
  };
  // Everything strictly between source and target, with the new point in place.
  return { point, seed: [...pts.slice(1, end), point, ...pts.slice(end, -1)] };
}

// Calculate handle positions (absolute coords on canvas)
function getOutputHandlePos(node: FlowNode, portIndex: number, portCount: number) {
  const spacing = nodeHeight(node) / (portCount + 1);
  return { x: node.x + NODE_W, y: node.y + spacing * (portIndex + 1) };
}

function getInputHandlePos(node: FlowNode, portIndex: number, portCount: number) {
  const spacing = nodeHeight(node) / (portCount + 1);
  return { x: node.x, y: node.y + spacing * (portIndex + 1) };
}

// --- Types ---
interface FlowNode {
  id: string;
  type: string;
  label: string;
  config: Record<string, any>;
  x: number;
  y: number;
  /** HTTP Request / Webhook: the answer in test mode (#51); beside config so an export leaves it out. */
  testResponse?: FlowTestResponse;
}

interface FlowEdge {
  id: string;
  source: string;
  sourcePort: string;
  target: string;
  targetPort: string;
  /**
   * Bend points this connection is dragged through, in canvas coordinates and
   * in the order the line visits them. Absent or empty means it is routed
   * automatically. The engine only ever reads source, target and sourcePort
   * off an edge, so carrying these along is free.
   */
  waypoints?: Point[];
}

// Textarea with an "expand" button that opens a large modal editor —
// the side panel is a fixed 256px, too narrow for comfortable long-text editing.
function ExpandableTextarea({
  label, value, onChange, placeholder, hint, className, dialogTitle,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  hint?: string;
  className?: string;
  dialogTitle: string;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [showReference, setShowReference] = useState(false);
  return (
    <div>
      <div className="flex items-center justify-between">
        <Label className="text-[10px] text-muted-foreground">{label}</Label>
        <Button
          variant="ghost"
          size="icon"
          className="h-5 w-5 -mr-1 text-muted-foreground hover:text-foreground"
          onClick={() => setExpanded(true)}
          title={t('pages.botEditor.editFullscreen')}
        >
          <Maximize2 className="h-3 w-3" />
        </Button>
      </div>
      <Textarea
        className={cn('text-xs mt-1 resize-y font-mono-data', className)}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {hint && <p className="text-[9px] text-muted-foreground mt-0.5">{hint}</p>}
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className={cn('max-h-[85vh] flex flex-col transition-[max-width]', showReference ? 'max-w-4xl' : 'max-w-2xl')}>
          <DialogHeader>
            <div className="flex items-center justify-between gap-2">
              <DialogTitle>{dialogTitle}</DialogTitle>
              <Button
                variant={showReference ? 'secondary' : 'outline'}
                size="sm"
                className="h-7 text-xs mr-6"
                onClick={() => setShowReference((v) => !v)}
              >
                <BookOpen className="h-3.5 w-3.5 mr-1" /> {showReference ? t('pages.botEditor.hidePlaceholders') : t('pages.botEditor.showPlaceholders')}
              </Button>
            </div>
          </DialogHeader>
          <div className={cn('flex-1 min-h-0 flex gap-4', showReference ? 'flex-row' : 'flex-col')}>
            <div className="flex-1 min-h-0 flex flex-col">
              <Textarea
                className="flex-1 min-h-[400px] text-sm font-mono-data resize-none"
                placeholder={placeholder}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                autoFocus
              />
              {hint && <p className="text-[10px] text-muted-foreground mt-1">{hint}</p>}
            </div>
            {showReference && (
              <div className="w-[360px] shrink-0 border-l border-border pl-4">
                <PlaceholderReferenceContent tabs={['event', 'time', 'var', 'temp', 'exec', 'templates']} />
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Remembers that the usage dialog has been dismissed, so it greets each
 *  person once rather than every time they open a flow. */
const EDITOR_HELP_SEEN_KEY = 'ts6-flow-editor-help-seen';

function hasSeenEditorHelp(): boolean {
  try {
    return localStorage.getItem(EDITOR_HELP_SEEN_KEY) === '1';
  } catch {
    // Private windows and blocked site data throw here; showing the dialog is
    // the harmless outcome.
    return false;
  }
}

function getEditorGestures(t: TFunction): { what: string; how: string }[] {
  return [
    { what: t('pages.botEditor.gestureAddStep'), how: t('pages.botEditor.gestureAddStepHow') },
    { what: t('pages.botEditor.gestureMoveStep'), how: t('pages.botEditor.gestureMoveStepHow') },
    { what: t('pages.botEditor.gestureConfigureStep'), how: t('pages.botEditor.gestureConfigureStepHow') },
    { what: t('pages.botEditor.gestureConnectSteps'), how: t('pages.botEditor.gestureConnectStepsHow') },
    { what: t('pages.botEditor.gestureDeleteConnection'), how: t('pages.botEditor.gestureDeleteConnectionHow') },
    { what: t('pages.botEditor.gestureBendConnection'), how: t('pages.botEditor.gestureBendConnectionHow') },
    { what: t('pages.botEditor.gestureAddBend'), how: t('pages.botEditor.gestureAddBendHow') },
    { what: t('pages.botEditor.gestureMoveBend'), how: t('pages.botEditor.gestureMoveBendHow') },
    { what: t('pages.botEditor.gestureRemoveBend'), how: t('pages.botEditor.gestureRemoveBendHow') },
    { what: t('pages.botEditor.gestureKeepChanges'), how: t('pages.botEditor.gestureKeepChangesHow') },
  ];
}

function EditorHelpDialog({
  open,
  onOpenChange,
  showDismiss,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  showDismiss: boolean;
}) {
  const { t } = useTranslation();
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const gestures = useMemo(() => getEditorGestures(t), [t]);

  const close = () => {
    if (dontShowAgain) {
      try { localStorage.setItem(EDITOR_HELP_SEEN_KEY, '1'); } catch { /* not worth failing over */ }
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(v) => (v ? onOpenChange(true) : close())}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('pages.botEditor.usingTheFlowEditor')}</DialogTitle>
        </DialogHeader>

        <div className="space-y-1.5">
          {gestures.map((g) => (
            <div key={g.what} className="flex items-baseline gap-3 text-sm">
              <span className="w-44 shrink-0 text-muted-foreground">{g.what}</span>
              <span>{g.how}</span>
            </div>
          ))}
        </div>

        <p className="text-xs text-muted-foreground">
          {t('pages.botEditor.routingExplanation')}
        </p>

        <div className="flex items-center justify-between gap-4 pt-1">
          {showDismiss ? (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                id="flow-help-dismiss"
                checked={dontShowAgain}
                onChange={(e) => setDontShowAgain(e.target.checked)}
              />
              {t('pages.botEditor.dontShowAgain')}
            </label>
          ) : <span />}
          <Button size="sm" onClick={close}>{t('pages.botEditor.gotIt')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function BotEditor() {
  const { t } = useTranslation();
  const { botId } = useParams();
  const navigate = useNavigate();
  const { data: bot, isLoading, error } = useBot(botId ? Number.parseInt(botId) : null);
  const updateBot = useUpdateBot();
  // What this flow's server connection can do: event and command triggers arrive over SSH, and every
  // action that talks to TeamSpeak goes through WebQuery (voice, HTTP, log, delay, variable and loop nodes do not).
  const { data: servers } = useServers();
  const { hasWebQuery, hasSsh } = serverCapabilities(Array.isArray(servers) ? servers.find((s: any) => s.id === bot?.serverConfigId) : undefined);

  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [edges, setEdges] = useState<FlowEdge[]>([]);
  // Subflows (#41): this one is a subflow; the subflows of its virtual server it may call; the exits and
  // parameters of those its Call nodes name (read from each subflow, shared with useBot's cache).
  const isSubflow = bot?.kind === 'subflow';
  const { data: allBots, error: allBotsError } = useBots();
  const subflows = useMemo(() => (Array.isArray(allBots) ? allBots : []).filter((b: any) =>
    b.kind === 'subflow' && b.id !== bot?.id && b.serverConfigId === bot?.serverConfigId && b.virtualServerId === bot?.virtualServerId), [allBots, bot]);
  const calledIds = useMemo(() => [...new Set(nodes.filter((n) => n.type === 'subflow_call').map((n) => Number(n.config?.subflowId)).filter((id) => id > 0))], [nodes]);
  const calledFlows = useQueries({ queries: calledIds.map((id) => ({ queryKey: ['bot', id], queryFn: () => botsApi.get(id), staleTime: 30_000 })) });
  const subflowParams = new Map<number, { name: string; type: string }[]>();
  subflowExits.clear();
  calledIds.forEach((id, i) => {
    const flow = calledFlows[i]?.data?.flowData;
    if (!flow) return;
    const fnodes: FlowNode[] = Array.isArray(flow.nodes) ? flow.nodes : [];
    subflowExits.set(id, fnodes.filter((n) => n.type === 'subflow_exit').map((n) => ({ id: n.id, name: n.config?.name || n.label })));
    subflowParams.set(id, fnodes.find((n) => n.type === 'subflow_start')?.config?.params ?? []);
  });
  // Changes when an exit list does, so the memos below that size nodes pick it up.
  const exitsKey = JSON.stringify([...subflowExits]);
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const [botName, setBotName] = useState('');
  const [template, setTemplate] = useState<TemplateRef | undefined>();
  const [showTemplateConfig, setShowTemplateConfig] = useState(false);
  /** The flow's own settings: saved with the flow, like its name. */
  const [strictVariables, setStrictVariables] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showExecutions, setShowExecutions] = useState(false);
  const [showVersions, setShowVersions] = useState(false);
  const [showTest, setShowTest] = useState(false);
  // Below md the node palette is an overlay opened from the toolbar; on wider screens it is always shown.
  const [showPalette, setShowPalette] = useState(false);
  const [confirmDeletesOpen, setConfirmDeletesOpen] = useState(false);
  const [testReport, setTestReport] = useState<FlowTestReport | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  // What the last test did, for the canvas: step numbers and problems per node, and the connections it went along.
  const testMarks = useMemo(() => {
    if (!testReport || testReport.status === 'notTriggered') return null;
    const steps = new Map<string, number[]>();
    const problem = new Map<string, 'error' | 'warning'>();
    const branches = new Map<string, Set<string>>();
    testReport.steps.forEach((s, i) => {
      steps.set(s.nodeId, [...(steps.get(s.nodeId) ?? []), i + 1]);
      const p = stepProblem(s);
      if (p && problem.get(s.nodeId) !== 'error') problem.set(s.nodeId, p);
      if (s.branch) branches.set(s.nodeId, (branches.get(s.nodeId) ?? new Set()).add(s.branch));
    });
    // A connection was taken when both ends ran and it leaves on the branch its source took (any but 'error' when it recorded none).
    const taken = (e: FlowEdge) => {
      if (!steps.has(e.source) || !steps.has(e.target)) return false;
      const b = branches.get(e.source);
      return b ? b.has(e.sourcePort) : e.sourcePort !== 'error';
    };
    return { steps, problem, taken };
  }, [testReport]);
  const showTestResult = useCallback((r: FlowTestReport | null) => setTestReport(r), []);
  const pickTestNode = (nodeId: string) => {
    setSelectedNode(nodeId);
    const node = nodes.find((n) => n.id === nodeId);
    const canvas = canvasRef.current;
    if (node && canvas) canvas.scrollTo({ left: node.x - canvas.clientWidth / 2 + NODE_W / 2, top: node.y - canvas.clientHeight / 2 + NODE_H / 2, behavior: 'smooth' });
  };
  // Greets each person once when they open a flow; the button in the
  // toolbar brings it back afterwards.
  const [showEditorHelp, setShowEditorHelp] = useState(() => !hasSeenEditorHelp());
  const [helpWasRequested, setHelpWasRequested] = useState(false);

  // Drag state
  const [dragging, setDragging] = useState<string | null>(null);
  const [draggingWaypoint, setDraggingWaypoint] = useState<{ edgeId: string; index: number } | null>(null);
  const [hoverEdge, setHoverEdge] = useState<string | null>(null);
  const dragOffsetRef = useRef({ x: 0, y: 0 });
  const didDragRef = useRef(false);
  // A drag ends with a click on the same handle; without this the release
  // would immediately add another bend point where one was just moved.
  const didDragWaypointRef = useRef(false);

  // Connection state
  const [connectFrom, setConnectFrom] = useState<{ nodeId: string; port: string } | null>(null);
  const [mousePos, setMousePos] = useState({ x: 0, y: 0 });

  // Load flow data
  useEffect(() => {
    if (bot) {
      setBotName(bot.name || '');
      setStrictVariables(!!bot.strictVariables);
      try {
        const flow = typeof bot.flowData === 'string' ? JSON.parse(bot.flowData) : bot.flowData;
        const loadedNodes: FlowNode[] = flow?.nodes || [];
        const loadedEdges: FlowEdge[] = (flow?.edges || []).map((e: any) => {
          // 3.37.0 stored a single bend point as `waypoint`; carry those over
          // rather than silently dropping a flow someone already shaped.
          const waypoints = Array.isArray(e.waypoints)
            ? e.waypoints
            : e.waypoint
              ? [e.waypoint]
              : undefined;
          const { waypoint: _legacy, ...rest } = e;
          return {
            ...rest,
            sourcePort: e.sourcePort || 'out',
            targetPort: e.targetPort || 'in',
            ...(waypoints ? { waypoints } : {}),
          };
        });
        setNodes(loadedNodes);
        setEdges(loadedEdges);
        setTemplate(flow?.template);
      } catch {
        setNodes([]);
        setEdges([]);
        setTemplate(undefined);
      }
    }
  }, [bot]);

  const handleSave = (confirmDeletes?: boolean) => {
    if (!botId) return;
    updateBot.mutate({
      id: Number.parseInt(botId),
      data: { name: botName, strictVariables, flowData: { nodes, edges, ...(template ? { template } : {}) }, ...(confirmDeletes && { confirmDeletes }) },
    }, {
      onSuccess: (res: any) => {
        setConfirmDeletesOpen(false);
        if (res?.approvalRevoked) toast.warning(t('pages.botEditor.approvalRevoked'));
        else toast.success(t('pages.botEditor.flowSaved'));
        const misplaced = misplacedApprovals(nodes, edges, isSubflow);
        if (misplaced.length) toast.warning(t('pages.botEditor.config.approval.misplaced', { names: misplaced.join(', ') }), { duration: 10_000 });
        // A non-admin changed a subflow: the approved imported flows using it are off until an admin approves them again.
        if (res?.callersApprovalRevoked?.length) toast.warning(t('pages.botEditor.subflow.callersApprovalRevoked', { names: res.callersApprovalRevoked.join(', ') }));
      },
      // A running flow whose dry run was switched off is saved only after one more confirmation.
      onError: (err: any) => {
        const code = err?.response?.data?.code;
        if (code === 'CONFIRM_DELETES') return setConfirmDeletesOpen(true);
        if (code === 'SUBFLOW_CYCLE') return void toast.error(t('pages.botEditor.subflow.cycle'));
        if (code === 'SUBFLOW_NOT_FOUND') return void toast.error(t('pages.botEditor.subflow.notFound'));
        toast.error(t('pages.botEditor.flowSaveFailed'), { description: secretErrorMessage(t, err) ?? errorReason(err, t) });
      },
    });
  };

  const addNode = (type: string, label: string) => {
    const id = `node_${Date.now()}`;
    const config = type === 'switch' ? { cases: ['', ''] }
      : type === 'subflow_start' ? { params: [] }
        : type === 'subflow_exit' ? { name: label, values: [] }
          : type === 'subflow_call' ? { params: {}, storeAs: 'subflow', timeoutSeconds: SUBFLOW_DEFAULT_TIMEOUT_SECONDS }
            : type === 'approval' ? { text: '', timeoutMinutes: APPROVAL_DEFAULT_MINUTES, approverRoles: '', notifyGroupIds: '', notifyMode: 'message' }
              : {};
    setNodes((prev) => [...prev, { id, type, label, config, x: 220 + Math.random() * 200, y: 80 + prev.length * 90 }]);
    setSelectedNode(id);
    setShowPalette(false);
  };

  const deleteNode = (id: string) => {
    setNodes((prev) => prev.filter((n) => n.id !== id));
    setEdges((prev) => prev.filter((e) => e.source !== id && e.target !== id));
    if (selectedNode === id) setSelectedNode(null);
  };

  const deleteEdge = (id: string) => {
    setEdges((prev) => prev.filter((e) => e.id !== id));
  };

  /**
   * Add a bend point. Clicking the ghost handle on an untouched connection
   * gives it its first one; clicking an existing point adds another just after
   * it, so a line is shaped by clicking along it rather than by learning a
   * separate tool.
   */
  const addWaypoint = (edgeId: string, afterIndex: number, at: Point) => {
    setEdges((prev) => prev.map((e) => {
      if (e.id !== edgeId) return e;
      const next = [...(e.waypoints ?? [])];
      next.splice(afterIndex + 1, 0, at);
      return { ...e, waypoints: next };
    }));
  };

  /** Hand a connection its first bend points - see edgeGhostSpot for why it is
   *  more than the one that was clicked. */
  const seedWaypoints = (edgeId: string, points: Point[]) => {
    setEdges((prev) => prev.map((e) => (e.id === edgeId ? { ...e, waypoints: points } : e)));
  };

  const removeWaypoint = (edgeId: string, index: number) => {
    setEdges((prev) => prev.map((e) => {
      if (e.id !== edgeId) return e;
      const next = (e.waypoints ?? []).filter((_, i) => i !== index);
      return { ...e, waypoints: next.length ? next : undefined };
    }));
  };

  // --- Canvas mouse handlers ---
  const handleCanvasMouseMove = useCallback((e: React.MouseEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left + e.currentTarget.scrollLeft;
    const y = e.clientY - rect.top + e.currentTarget.scrollTop;

    if (connectFrom) {
      setMousePos({ x, y });
    }

    if (dragging) {
      didDragRef.current = true;
      setNodes((prev) => prev.map((n) =>
        n.id === dragging
          ? { ...n, x: Math.max(0, x - dragOffsetRef.current.x), y: Math.max(0, y - dragOffsetRef.current.y) }
          : n
      ));
    }

    if (draggingWaypoint) {
      didDragWaypointRef.current = true;
      setEdges((prev) => prev.map((ed) =>
        ed.id === draggingWaypoint.edgeId
          ? {
              ...ed,
              waypoints: (ed.waypoints ?? []).map((w, i) =>
                i === draggingWaypoint.index ? { x: Math.max(0, x), y: Math.max(0, y) } : w
              ),
            }
          : ed
      ));
    }
  }, [dragging, draggingWaypoint, connectFrom]);

  const handleCanvasMouseUp = useCallback((e: React.MouseEvent) => {
    setDragging(null);
    setDraggingWaypoint(null);

    // If connecting: check if we released on a valid target
    if (connectFrom) {
      const target = (e.target as HTMLElement).closest('[data-input-port]') as HTMLElement | null;
      const targetNode = (e.target as HTMLElement).closest('.flow-node') as HTMLElement | null;

      if (target) {
        // Released on an input handle
        const nodeId = target.getAttribute('data-node-id')!;
        const port = target.getAttribute('data-input-port')!;
        if (connectFrom.nodeId !== nodeId) {
          const exists = edges.some((ed) => ed.source === connectFrom.nodeId && ed.sourcePort === connectFrom.port && ed.target === nodeId);
          if (!exists) {
            setEdges((prev) => [...prev, {
              id: `edge_${Date.now()}`,
              source: connectFrom.nodeId,
              sourcePort: connectFrom.port,
              target: nodeId,
              targetPort: port,
            }]);
          }
        }
        setConnectFrom(null);
      } else if (targetNode) {
        // Released on a node body — connect to first input if available
        const nodeId = targetNode.getAttribute('data-node-id');
        if (nodeId && connectFrom.nodeId !== nodeId) {
          const targetMeta = getNodeMeta(nodes.find((n) => n.id === nodeId)?.type || '', t);
          if (targetMeta && targetMeta.handles.inputs.length > 0) {
            const targetPort = targetMeta.handles.inputs[0];
            const exists = edges.some((ed) => ed.source === connectFrom.nodeId && ed.sourcePort === connectFrom.port && ed.target === nodeId);
            if (!exists) {
              setEdges((prev) => [...prev, {
                id: `edge_${Date.now()}`,
                source: connectFrom.nodeId,
                sourcePort: connectFrom.port,
                target: nodeId,
                targetPort,
              }]);
            }
          }
        }
        setConnectFrom(null);
      } else {
        // Released on empty canvas — cancel
        setConnectFrom(null);
      }
    }
  }, [connectFrom, nodes, edges, t]);

  const handleCanvasClick = useCallback((e: React.MouseEvent) => {
    // Only deselect if we clicked directly on the canvas (not on a node)
    if ((e.target as HTMLElement).closest('.flow-node')) return;
    setSelectedNode(null);
    setConnectFrom(null); // Cancel active connection on empty canvas click
  }, []);

  // --- Node mouse handlers ---
  const handleNodeMouseDown = useCallback((e: React.MouseEvent, nodeId: string) => {
    e.stopPropagation();
    if (connectFrom) return; // Don't start drag while connecting

    const canvas = (e.currentTarget as HTMLElement).closest('.flow-canvas')!;
    const rect = canvas.getBoundingClientRect();
    const node = nodes.find((n) => n.id === nodeId);
    if (!node) return;

    const mx = e.clientX - rect.left + canvas.scrollLeft;
    const my = e.clientY - rect.top + canvas.scrollTop;

    dragOffsetRef.current = { x: mx - node.x, y: my - node.y };
    didDragRef.current = false;
    setDragging(nodeId);
  }, [nodes, connectFrom]);

  const handleNodeClick = useCallback((e: React.MouseEvent, nodeId: string) => {
    e.stopPropagation();

    // If connecting, complete the connection to this node's input
    if (connectFrom) {
      const targetMeta = getNodeMeta(nodes.find((n) => n.id === nodeId)?.type || '', t);
      if (connectFrom.nodeId !== nodeId && targetMeta && targetMeta.handles.inputs.length > 0) {
        const targetPort = targetMeta.handles.inputs[0];
        // Don't allow duplicate edges
        const exists = edges.some((e) => e.source === connectFrom.nodeId && e.sourcePort === connectFrom.port && e.target === nodeId);
        if (!exists) {
          setEdges((prev) => [...prev, {
            id: `edge_${Date.now()}`,
            source: connectFrom.nodeId,
            sourcePort: connectFrom.port,
            target: nodeId,
            targetPort,
          }]);
        }
      }
      setConnectFrom(null);
      return;
    }

    // Select (only if not finishing a drag)
    if (!didDragRef.current) {
      setSelectedNode(nodeId);
    }
  }, [connectFrom, nodes, edges, t]);

  // --- Output handle click: start connection ---
  const handleOutputClick = useCallback((e: React.MouseEvent, nodeId: string, port: string) => {
    e.stopPropagation();
    e.preventDefault();
    const canvas = (e.currentTarget as HTMLElement).closest('.flow-canvas')!;
    const rect = canvas.getBoundingClientRect();
    setMousePos({
      x: e.clientX - rect.left + canvas.scrollLeft,
      y: e.clientY - rect.top + canvas.scrollTop,
    });
    setConnectFrom({ nodeId, port });
  }, []);

  // --- Input handle click: complete connection ---
  const handleInputClick = useCallback((e: React.MouseEvent, nodeId: string, port: string) => {
    e.stopPropagation();
    e.preventDefault();
    if (connectFrom && connectFrom.nodeId !== nodeId) {
      const exists = edges.some((ed) => ed.source === connectFrom.nodeId && ed.sourcePort === connectFrom.port && ed.target === nodeId);
      if (!exists) {
        setEdges((prev) => [...prev, {
          id: `edge_${Date.now()}`,
          source: connectFrom.nodeId,
          sourcePort: connectFrom.port,
          target: nodeId,
          targetPort: port,
        }]);
      }
      setConnectFrom(null);
    }
  }, [connectFrom, edges]);

  const selectedNodeData = useMemo(() => nodes.find((n) => n.id === selectedNode), [nodes, selectedNode]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- exitsKey: the subflow exits read by getNodeMeta
  const nodeTypeMeta = useMemo(() => getNodeMeta(selectedNodeData?.type || '', t, selectedNodeData?.config), [selectedNodeData, t, exitsKey]);
  const nodeCategories = useMemo(() => getNodeCategories(t, isSubflow), [t, isSubflow]);

  // The edges are drawn in one SVG layered over the canvas, and an SVG clips
  // whatever reaches past its own viewport. Sizing that layer to the visible
  // area (width: 100% of a scroll container measures the visible box, not the
  // scrolled content) therefore cut every edge off at CANVAS_MIN_W, while the
  // nodes themselves - plain divs outside the SVG - kept rendering further
  // right. A wide flow looked like it had lost its wiring: the shipped
  // "Private Channel Creator" reaches x=2620, so its last two nodes sat there
  // unconnected and the three orange error edges stopped in mid-air. So the
  // layer is sized to the content instead.
  // Boxes the connections route around. Each edge drops its own two nodes from
  // this: a line has to reach its own source and target.
  const nodeBoxes = useMemo(
    () => nodes.map((n) => ({ id: n.id, rect: nodeRect(n) })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- exitsKey: Call nodes grow with their subflow's exits
    [nodes, exitsKey],
  );

  const canvasSize = useMemo(() => {
    let w = CANVAS_MIN_W;
    let h = CANVAS_MIN_H;
    for (const n of nodes) {
      w = Math.max(w, n.x + NODE_W + CANVAS_PAD);
      h = Math.max(h, n.y + nodeHeight(n) + CANVAS_PAD);
    }
    return { w, h };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- exitsKey: Call nodes grow with their subflow's exits
  }, [nodes, exitsKey]);

  if (isLoading) return <PageLoader />;
  if (error && !bot) return <LoadError error={error} />;

  return (
    // The panels go by the width the editor has, not by the window's: the app's menu takes up to 224px of that.
    <div className="@container flex flex-col h-[calc(100vh-8rem)]">
      {/* Toolbar */}
      {/* Wraps on narrow screens, so the buttons on the right stay reachable instead of running off the edge. */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
        <div className="flex min-w-0 items-center gap-3">
          <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" onClick={() => navigate('/bots')}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <Input value={botName} onChange={(e) => setBotName(e.target.value)} className="h-8 w-48 min-w-0 text-sm font-medium sm:w-60" />
          <Badge variant="outline" className="hidden text-[10px] sm:inline-flex">{t('pages.botEditor.nodesCount', { count: nodes.length })}</Badge>
          <Badge variant="outline" className="hidden text-[10px] sm:inline-flex">{t('pages.botEditor.edgesCount', { count: edges.length })}</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant={showPalette ? 'secondary' : 'outline'}
            size="sm"
            className="h-8 @2xl:hidden"
            onClick={() => setShowPalette((v) => !v)}
            aria-pressed={showPalette}
          >
            <Plus className="h-4 w-4 mr-1" /> {t('pages.botEditor.paletteButton')}
          </Button>
          {template && (
            <Button variant="outline" size="sm" className="h-8" onClick={() => setShowTemplateConfig(true)}>
              <SlidersHorizontal className="h-4 w-4 mr-1" /> {t('pages.botEditor.templateConfig')}
            </Button>
          )}
          {!isSubflow && (<>
          <Button
            variant={showExecutions ? 'secondary' : 'outline'}
            size="sm"
            className="h-8"
            onClick={() => { setShowExecutions((v) => !v); setShowTest(false); setShowVersions(false); }}
            aria-pressed={showExecutions}
          >
            <History className="h-4 w-4 mr-1" /> {t('pages.botEditor.executions.button')}
          </Button>
          <Button variant="outline" size="sm" className="h-8" onClick={() => setShowSettings(true)}>
            <Settings2 className="h-4 w-4 mr-1" /> {t('pages.botEditor.settings.button')}
          </Button>
          </>)}
          <Button
            variant={showTest ? 'secondary' : 'outline'}
            size="sm"
            className="h-8"
            onClick={() => { setShowTest((v) => !v); setShowExecutions(false); setShowVersions(false); }}
            aria-pressed={showTest}
          >
            <FlaskConical className="h-4 w-4 mr-1" /> {t('pages.botEditor.test.button')}
          </Button>
          <Button
            variant={showVersions ? 'secondary' : 'outline'}
            size="sm"
            className="h-8"
            onClick={() => { setShowVersions((v) => !v); setShowExecutions(false); setShowTest(false); }}
            aria-pressed={showVersions}
          >
            <GitCompare className="h-4 w-4 mr-1" /> {t('pages.botEditor.versions.button')}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => { setHelpWasRequested(true); setShowEditorHelp(true); }}
            title={t('pages.botEditor.usingTheFlowEditor')}
          >
            <Info className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setShowHelp(true)} title={t('pages.botEditor.placeholderReference')}>
            <HelpCircle className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="sm" className="h-8" onClick={() => handleSave()} disabled={updateBot.isPending}>
            <Save className="h-4 w-4 mr-1" /> {t('pages.botEditor.save')}
          </Button>
        </div>
      </div>

      {isSubflow && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-800 dark:text-sky-300">
          <Workflow className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="font-medium">{t('pages.botEditor.subflow.strip', { version: bot?.version ?? 1 })}</span>
          <span className="text-muted-foreground">
            {bot?.calledBy?.length
              ? t('pages.botEditor.subflow.calledBy', { names: bot.calledBy.map((c: any) => c.name).join(', ') })
              : t('pages.botEditor.subflow.calledByNone')}
          </span>
        </div>
      )}

      {(!hasSsh || !hasWebQuery) && (
        <div className="mb-2 space-y-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-500">
          {!hasWebQuery && <p>{t('pages.botEditor.noWebQueryNotice')}</p>}
          {!hasSsh && <p>{t('pages.botEditor.noSshNotice')}</p>}
        </div>
      )}

      <div className="card-hero relative flex flex-1 gap-0 overflow-hidden border border-border">
        {/* Node Palette: a column next to the canvas, in a narrow editor an overlay over it (toggled in the toolbar). */}
        <div className={cn(
          'w-52 border-r border-border bg-card/50 shrink-0 @max-2xl:absolute @max-2xl:inset-0 @max-2xl:z-40 @max-2xl:w-full @max-2xl:border-r-0 @max-2xl:bg-card',
          !showPalette && '@max-2xl:hidden',
        )}>
          <ScrollArea className="h-full">
            <div className="p-3 space-y-4">
              {nodeCategories.map((cat) => (
                <div key={cat.label}>
                  <p className="font-display text-[10px] font-semibold uppercase tracking-widest text-muted-foreground mb-2">{cat.label}</p>
                  <div className="space-y-1">
                    {cat.nodes.map((node) => {
                      // Event and command triggers are fed by the SSH session; without a login on the connection they never fire.
                      const needsSsh = node.type === 'trigger_event' || node.type === 'trigger_command';
                      const secondStart = node.type === 'subflow_start' && nodes.some((n) => n.type === 'subflow_start');
                      const unavailable = (needsSsh && !hasSsh) || secondStart;
                      return (
                      <button
                        key={node.type}
                        className={cn('w-full flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs border transition-colors enabled:hover:border-current', node.color, unavailable && 'opacity-40 cursor-not-allowed')}
                        disabled={unavailable}
                        title={secondStart ? t('pages.botEditor.subflow.oneStart') : unavailable ? t('pages.botEditor.needsSshHint') : undefined}
                        onClick={() => addNode(node.type, node.label)}
                      >
                        <node.icon className="h-3.5 w-3.5 shrink-0" />
                        <span>{node.label}</span>
                        <Plus className="h-3 w-3 ml-auto" />
                      </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </ScrollArea>
        </div>

        {/* Canvas; isolated and clipped, so that nothing on it ends up over the panels beside it or covering it. */}
        <div className="flex-1 relative isolate min-w-0 overflow-hidden">
        <div
          ref={canvasRef}
          className="absolute inset-0 bg-zinc-950/30 overflow-auto flow-canvas"
          style={{
            cursor: connectFrom ? 'crosshair' : 'default',
            backgroundImage: 'radial-gradient(circle, hsl(var(--border)) 1px, transparent 1px)',
            backgroundSize: '24px 24px',
          }}
          onMouseMove={handleCanvasMouseMove}
          onMouseUp={handleCanvasMouseUp}
          onClick={handleCanvasClick}
        >
          <svg
            className="absolute left-0 top-0 pointer-events-none"
            style={{ width: canvasSize.w, height: canvasSize.h }}
          >
            {/* Edges */}
            {edges.map((edge) => {
              const srcNode = nodes.find((n) => n.id === edge.source);
              const tgtNode = nodes.find((n) => n.id === edge.target);
              if (!srcNode || !tgtNode) return null;

              const srcMeta = getNodeMeta(srcNode.type, t, srcNode.config);
              const tgtMeta = getNodeMeta(tgtNode.type, t);
              if (!srcMeta || !tgtMeta) return null;

              const srcPortIdx = srcMeta.handles.outputs.indexOf(edge.sourcePort);
              const tgtPortIdx = tgtMeta.handles.inputs.indexOf(edge.targetPort);
              if (srcPortIdx < 0 || tgtPortIdx < 0) return null;

              const src = getOutputHandlePos(srcNode, srcPortIdx, srcMeta.handles.outputs.length);
              const tgt = getInputHandlePos(tgtNode, tgtPortIdx, tgtMeta.handles.inputs.length);

              const waypoints = edge.waypoints ?? [];
              const obstacles = nodeBoxes
                .filter((b) => b.id !== srcNode.id && b.id !== tgtNode.id)
                .map((b) => b.rect);
              const path = edgePath(src, tgt, waypoints, obstacles);
              const ghost = waypoints.length === 0 ? edgeGhostSpot(src, tgt, obstacles) : null;
              const hovered = hoverEdge === edge.id;
              const isConditionTrue = edge.sourcePort === 'true';
              const isConditionFalse = edge.sourcePort === 'false';
              const isErrorEdge = edge.sourcePort === 'error';
              const edgeColor = isConditionTrue ? 'text-green-800 dark:text-[#22c55e]' : isConditionFalse ? 'text-red-800 dark:text-[#ef4444]' : isErrorEdge ? 'text-orange-800 dark:text-[#f97316]' : 'text-primary';
              const testTaken = testMarks?.taken(edge);

              return (
                <g
                  key={edge.id}
                  className={cn('pointer-events-auto', edgeColor)}
                  onMouseEnter={() => setHoverEdge(edge.id)}
                  onMouseLeave={() => setHoverEdge((cur) => (cur === edge.id ? null : cur))}
                >
                  <g className="cursor-pointer" onClick={(ev) => { ev.stopPropagation(); deleteEdge(edge.id); }}>
                    <path
                      d={path}
                      fill="none"
                      className={cn('not-dark:[stroke-opacity:1]', hovered && !testTaken && '[stroke-width:3]')}
                      stroke="currentColor"
                      strokeWidth={testTaken ? 3.5 : 2}
                      strokeOpacity={0.9}
                      strokeDasharray={testMarks && !testTaken ? '5 4' : undefined}
                    />
                    {/* Invisible wider path for easier click */}
                    <path
                      d={path}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={14}
                    />
                    {/* Arrow at target */}
                    <circle cx={tgt.x} cy={tgt.y} r={3}
                      fill="currentColor"
                      fillOpacity={0.8}
                    />
                  </g>

                  {/* Only offered while the pointer is on this connection - a
                      handle on every one of them at once is exactly the clutter
                      this change is meant to remove. */}
                  {hovered && ghost && (
                    <circle
                      cx={ghost.point.x}
                      cy={ghost.point.y}
                      r={5}
                      className="cursor-pointer not-dark:[stroke-opacity:1]"
                      fill="transparent"
                      stroke="currentColor"
                      strokeWidth={1.5}
                      strokeOpacity={0.8}
                      onMouseDown={(ev) => ev.stopPropagation()}
                      onClick={(ev) => { ev.stopPropagation(); seedWaypoints(edge.id, ghost.seed); }}
                    >
                      <title>{t('pages.botEditor.clickToBend')}</title>
                    </circle>
                  )}

                  {waypoints.map((w, i) => {
                    const active = draggingWaypoint?.edgeId === edge.id && draggingWaypoint.index === i;
                    const after = waypoints[i + 1] ?? tgt;
                    return (
                      <circle
                        key={`wp-${i}`}
                        cx={w.x}
                        cy={w.y}
                        r={active ? 6.5 : 5}
                        className={cn('not-dark:[fill-opacity:1]', active ? 'cursor-grabbing' : 'cursor-grab')}
                        fill="currentColor"
                        fillOpacity={0.9}
                        stroke="hsl(var(--background))"
                        strokeWidth={1.5}
                        onMouseDown={(ev) => {
                          ev.stopPropagation();
                          didDragWaypointRef.current = false;
                          setDraggingWaypoint({ edgeId: edge.id, index: i });
                        }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (didDragWaypointRef.current) return;
                          addWaypoint(edge.id, i, { x: (w.x + after.x) / 2, y: (w.y + after.y) / 2 });
                        }}
                        onContextMenu={(ev) => { ev.preventDefault(); ev.stopPropagation(); removeWaypoint(edge.id, i); }}
                      >
                        <title>{t('pages.botEditor.dragBendPoint')}</title>
                      </circle>
                    );
                  })}
                </g>
              );
            })}

            {/* Connection drag preview */}
            {connectFrom && (() => {
              const srcNode = nodes.find((n) => n.id === connectFrom.nodeId);
              const srcMeta = srcNode ? getNodeMeta(srcNode.type, t, srcNode.config) : null;
              if (!srcNode || !srcMeta) return null;
              const idx = srcMeta.handles.outputs.indexOf(connectFrom.port);
              if (idx < 0) return null;
              const src = getOutputHandlePos(srcNode, idx, srcMeta.handles.outputs.length);
              const dx = Math.abs(mousePos.x - src.x) * 0.4;
              return (
                <path
                  d={`M ${src.x} ${src.y} C ${src.x + dx} ${src.y}, ${mousePos.x - dx} ${mousePos.y}, ${mousePos.x} ${mousePos.y}`}
                  fill="none"
                  className="text-primary"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeDasharray="6 3"
                />
              );
            })()}
          </svg>

          {/* Nodes */}
          {nodes.map((node) => {
            const meta = getNodeMeta(node.type, t, node.config);
            if (!meta) return null;
            const Icon = meta.icon;
            const hasInputs = meta.handles.inputs.length > 0;
            const outputs = meta.handles.outputs;
            const unreached = testMarks && !testMarks.steps.has(node.id);

            return (
              <div
                key={node.id}
                data-node-id={node.id}
                className={cn(
                  'flow-node absolute rounded-lg border bg-card/95 backdrop-blur-xs shadow-xs select-none transition-shadow',
                  selectedNode === node.id ? 'border-primary-text ring-1 ring-primary/30 shadow-md' : unreached ? 'border-input' : 'border-border hover:border-muted-foreground/30',
                  dragging === node.id ? 'cursor-grabbing shadow-lg z-20' : 'cursor-grab z-10',
                  unreached && 'border-dashed',
                )}
                style={{ left: node.x, top: node.y, width: NODE_W, height: nodeHeight(node) }}
                onMouseDown={(e) => handleNodeMouseDown(e, node.id)}
                onClick={(e) => handleNodeClick(e, node.id)}
                title={unreached ? t('pages.botEditor.test.notVisited') : undefined}
              >
                {testMarks?.steps.has(node.id) && (() => {
                  const nums = testMarks.steps.get(node.id)!;
                  const problem = testMarks.problem.get(node.id);
                  return (
                    <span className={cn(
                      'absolute -top-2.5 -right-2 z-40 flex items-center gap-0.5 rounded-full border px-1.5 text-[9px] font-semibold shadow-sm',
                      problem === 'error' ? 'border-destructive bg-destructive text-destructive-foreground'
                        : problem === 'warning' ? 'border-amber-500 bg-amber-500 text-black' : 'border-emerald-500 bg-emerald-700 text-white',
                    )}>
                      {nums.length > 3 ? `${nums[0]}…${nums[nums.length - 1]} ×${nums.length}` : nums.join(', ')}
                    </span>
                  );
                })()}
                {/* Header */}
                <div className={cn('flex items-center gap-2 px-3 py-1.5 rounded-t-lg border-b border-border', unreached ? 'bg-muted text-muted-foreground' : meta.color)}>
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="text-xs font-medium truncate">{node.label}</span>
                </div>
                {/* Body */}
                <div className="px-3 py-1.5">
                  <p className="text-[10px] text-muted-foreground truncate">{node.type.replace(/_/g, ' ')}</p>
                </div>

                {/* Input handle(s) - left side */}
                {hasInputs && meta.handles.inputs.map((port, i) => {
                  const pos = getInputHandlePos(node, i, meta.handles.inputs.length);
                  return (
                    <div
                      key={`in-${port}`}
                      data-input-port={port}
                      data-node-id={node.id}
                      className={cn(
                        'absolute rounded-full border-2 border-card transition-colors z-30',
                        connectFrom ? 'bg-primary-text scale-125' : 'bg-foreground/70 dark:bg-muted-foreground hover:bg-primary-text dark:hover:bg-primary-text',
                      )}
                      style={{
                        left: -HANDLE_R,
                        top: (pos.y - node.y) - HANDLE_R,
                        width: HANDLE_R * 2,
                        height: HANDLE_R * 2,
                      }}
                      onClick={(e) => handleInputClick(e, node.id, port)}
                      title={t('pages.botEditor.inputPortTitle', { port })}
                    />
                  );
                })}

                {/* Output handle(s) - right side */}
                {outputs.map((port, i) => {
                  const pos = getOutputHandlePos(node, i, outputs.length);
                  const isTrue = port === 'true' || port === 'approved';
                  const isFalse = port === 'false' || port === 'rejected';
                  const isError = port === 'error';
                  return (
                    <div
                      key={`out-${port}`}
                      className="absolute z-30 flex items-center gap-1"
                      style={{
                        left: NODE_W - HANDLE_R,
                        top: (pos.y - node.y) - HANDLE_R,
                      }}
                    >
                      <div
                        className={cn(
                          'rounded-full border-2 border-card cursor-crosshair transition-colors',
                          isTrue ? 'bg-green-800 hover:bg-green-900 dark:bg-green-500 dark:hover:bg-green-400' :
                          isFalse ? 'bg-red-800 hover:bg-red-900 dark:bg-red-500 dark:hover:bg-red-400' :
                          isError ? 'bg-orange-800 hover:bg-orange-900 dark:bg-orange-500 dark:hover:bg-orange-400' :
                          'bg-primary-text hover:bg-foreground',
                        )}
                        style={{ width: HANDLE_R * 2, height: HANDLE_R * 2 }}
                        onMouseDown={(e) => handleOutputClick(e, node.id, port)}
                        title={t('pages.botEditor.outputPortTitle', { port })}
                      />
                      {/* Card colour behind the label: the connection line runs right through it. */}
                      {outputs.length > 1 && (
                        <span className={cn(
                          'text-[8px] font-mono-data ml-0.5 rounded-xs bg-card px-0.5 select-none pointer-events-none',
                          isTrue ? 'text-green-950 dark:text-green-400' : isFalse ? 'text-red-950 dark:text-red-300' : isError ? 'text-orange-950 dark:text-orange-300' : 'text-foreground dark:text-muted-foreground',
                        )}>
                          {meta.portLabels?.[port] ?? port}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}

        </div>

        {/* Connection hint */}
        {connectFrom && (
          <div className="absolute top-4 left-1/2 -translate-x-1/2 z-40 pointer-events-none bg-card border border-primary-text text-primary text-xs px-3 py-1.5 rounded-full">
            {t('pages.botEditor.connectHint')}
          </div>
        )}

        {/* Sits on the canvas rather than in it, so it stays put while the
            flow is scrolled. Click-through, so it never swallows a drag. Left out
            where the canvas is too narrow for it, next to an open panel. */}
        <div className="@container pointer-events-none absolute bottom-0 left-0 right-0 z-40 flex justify-center pb-2">
          <span className="rounded-full border border-border/60 bg-background/80 px-3 py-1 text-[10px] text-muted-foreground backdrop-blur-xs @max-3xs:hidden">
            {t('pages.botEditor.canvasHint')}
          </span>
        </div>
        </div>

        {/* Properties Panel */}
        {selectedNodeData && (
          // In a narrow editor it covers the canvas like the node palette; its close button (there only) clears the selection.
          // Next to an open side panel it needs 60rem, else that panel would be cut off.
          <div className={cn(
            'w-64 border-l border-border bg-card/50 shrink-0 @max-2xl:absolute @max-2xl:inset-0 @max-2xl:z-40 @max-2xl:w-full @max-2xl:border-l-0 @max-2xl:bg-card',
            (showExecutions || showTest || showVersions) && '@max-[60rem]:hidden',
          )}>
            <ScrollArea className="h-full">
              <div className="p-3 space-y-4">
                <div className="flex items-center justify-between">
                  <p className="font-display text-xs font-semibold tracking-wide">{t('pages.botEditor.nodeProperties')}</p>
                  <div className="flex items-center gap-1">
                    <Button variant="ghost" size="icon" className="h-6 w-6 text-destructive hover:text-destructive" onClick={() => deleteNode(selectedNodeData.id)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-6 w-6 @2xl:hidden" onClick={() => setSelectedNode(null)} title={t('common.close')} aria-label={t('common.close')}>
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                <Separator />

                <div>
                  <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.labelField')}</Label>
                  <Input
                    className="h-7 text-xs mt-1"
                    value={selectedNodeData.label}
                    onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, label: e.target.value } : n))}
                  />
                </div>

                <div>
                  <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.typeField')}</Label>
                  <div className={cn('mt-1 text-xs px-2 py-1 rounded-sm border', nodeTypeMeta?.color || 'bg-muted/30')}>
                    {selectedNodeData.type.replace(/_/g, ' ')}
                  </div>
                </div>

                {/* Ports info */}
                {nodeTypeMeta && (
                  <div className="flex gap-2 text-[10px]">
                    {nodeTypeMeta.handles.inputs.length > 0 && (
                      <Badge variant="secondary" className="text-[9px]">{t('pages.botEditor.inPorts', { ports: nodeTypeMeta.handles.inputs.join(', ') })}</Badge>
                    )}
                    <Badge variant="secondary" className="text-[9px]">{t('pages.botEditor.outPorts', { ports: nodeTypeMeta.handles.outputs.join(', ') })}</Badge>
                  </div>
                )}

                <Separator />

                <div>
                  <p className="text-[10px] font-semibold text-muted-foreground mb-2">{t('pages.botEditor.configuration')}</p>

                  {selectedNodeData.type === 'trigger_event' && (
                    <div>
                      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.triggerEvent.eventNameLabel')}</Label>
                      <Select
                        value={selectedNodeData.config.eventName || ''}
                        onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, eventName: v } } : n))}
                      >
                        <SelectTrigger className="h-7 text-xs mt-1"><SelectValue placeholder={t('pages.botEditor.config.triggerEvent.selectEventPlaceholder')} /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="notifycliententerview">{t('pages.botEditor.config.triggerEvent.clientEnter')}</SelectItem>
                          <SelectItem value="notifyclientleftview">{t('pages.botEditor.config.triggerEvent.clientLeave')}</SelectItem>
                          <SelectItem value="notifytextmessage">{t('pages.botEditor.config.triggerEvent.textMessage')}</SelectItem>
                          <SelectItem value="notifyclientmoved">{t('pages.botEditor.config.triggerEvent.clientMoved')}</SelectItem>
                          <SelectItem value="notifyserveredited">{t('pages.botEditor.config.triggerEvent.serverEdited')}</SelectItem>
                          <SelectItem value="notifychanneldescriptionchanged">{t('pages.botEditor.config.triggerEvent.channelDescChanged')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  )}

                  {selectedNodeData.type === 'trigger_cron' && (
                    <>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.triggerCron.cronExpressionLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="*/5 * * * *"
                          value={selectedNodeData.config.cron || ''}
                          onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, cron: e.target.value } } : n))}
                        />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.triggerCron.timezoneLabel')}</Label>
                        <Select
                          value={selectedNodeData.config.timezone || 'UTC'}
                          onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, timezone: v } } : n))}
                        >
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {TIMEZONES.map((tz) => <SelectItem key={tz} value={tz}>{tz}</SelectItem>)}
                          </SelectContent>
                        </Select>
                      </div>
                    </>
                  )}

                  {selectedNodeData.type === 'trigger_webhook' && (
                    <>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.triggerWebhook.webhookPathLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="my-hook"
                          value={selectedNodeData.config.path || ''}
                          onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, path: e.target.value } } : n))}
                        />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.triggerWebhook.httpMethodLabel')}</Label>
                        <Select
                          value={selectedNodeData.config.method || 'POST'}
                          onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, method: v } } : n))}
                        >
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="POST">POST</SelectItem>
                            <SelectItem value="GET">GET</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.triggerWebhook.secretLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder={t('pages.botEditor.config.triggerWebhook.secretPlaceholder')}
                          type="password"
                          value={selectedNodeData.config.secret || ''}
                          onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, secret: e.target.value } } : n))}
                        />
                        <p className="text-[9px] text-muted-foreground mt-0.5">{t('pages.botEditor.config.triggerWebhook.secretHint')}</p>
                      </div>
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <Label htmlFor="webhook-require-signature" className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.triggerWebhook.requireSignatureLabel')}</Label>
                          <Switch
                            id="webhook-require-signature"
                            checked={selectedNodeData.config.requireSignature === true}
                            onCheckedChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, requireSignature: v } } : n))}
                          />
                        </div>
                        <p className="text-[9px] text-muted-foreground mt-0.5">{t('pages.botEditor.config.triggerWebhook.requireSignatureHint')}</p>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t(selectedNodeData.config.requireSignature ? 'pages.botEditor.config.triggerWebhook.signedExampleLabel' : 'pages.botEditor.config.triggerWebhook.exampleLabel')}</Label>
                        {/* The secret itself stays out of the example, so it never ends up in a screenshot or a pasted snippet. */}
                        <pre className="mt-1 whitespace-pre-wrap break-all rounded bg-muted/40 p-1.5 text-[9px] font-mono-data">
                          {webhookExample(selectedNodeData.config.method || 'POST', `${window.location.origin}/api/bots/webhook/${selectedNodeData.config.path || 'my-hook'}`, selectedNodeData.config.requireSignature === true)}
                        </pre>
                      </div>
                      {bot?.querySecretCalls > 0 && (
                        <p role="status" className="flex gap-1 rounded border border-amber-500/30 bg-amber-500/10 p-1.5 text-[10px] text-amber-800 dark:text-amber-400">
                          <AlertTriangle className="h-3 w-3 shrink-0 mt-px" aria-hidden />
                          {t('pages.botEditor.config.triggerWebhook.querySecretWarning', { count: bot.querySecretCalls, date: new Date(bot.querySecretLastAt).toLocaleString(i18n.language) })}
                        </p>
                      )}
                    </>
                  )}

                  {selectedNodeData.type === 'trigger_support' && (
                    <div className="space-y-2">
                      <SupportQueuePicker id="cfg-support-trigger-queue" allowAny configId={bot?.serverConfigId} sid={bot?.virtualServerId}
                        value={String(selectedNodeData.config.queueId ?? '')}
                        onChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, queueId: v } } : n))} />
                      <p className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.support.triggerHint')}</p>
                      <p className="break-words font-mono-data text-[10px] text-muted-foreground">{SUPPORT_TRIGGER_FIELDS.map((f) => `{{event.${f}}}`).join(' ')}</p>
                    </div>
                  )}

                  {selectedNodeData.type === 'trigger_recording' && (
                    <div className="space-y-2">
                      <div>
                        <Label htmlFor="cfg-recording-event" className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.recording.eventLabel')}</Label>
                        <Select
                          value={selectedNodeData.config.recordingEvent === 'stopped' ? 'stopped' : 'started'}
                          onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, recordingEvent: v } } : n))}
                        >
                          <SelectTrigger id="cfg-recording-event" className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="started">{t('pages.botEditor.config.recording.started')}</SelectItem>
                            <SelectItem value="stopped">{t('pages.botEditor.config.recording.stopped')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label htmlFor="cfg-recording-groups" className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.recording.excludeGroupsLabel')}</Label>
                        <Input
                          id="cfg-recording-groups"
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="6, 9"
                          value={selectedNodeData.config.excludeServerGroups || ''}
                          onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, excludeServerGroups: e.target.value } } : n))}
                        />
                      </div>
                      <div>
                        <Label htmlFor="cfg-recording-channels" className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.recording.excludeChannelsLabel')}</Label>
                        <Input
                          id="cfg-recording-channels"
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="12, 15"
                          value={selectedNodeData.config.excludeChannels || ''}
                          onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, excludeChannels: e.target.value } } : n))}
                        />
                        <p className="text-[9px] text-muted-foreground mt-0.5">{t('pages.botEditor.config.recording.excludeHint')}</p>
                      </div>
                      <p className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.recording.triggerHint')}</p>
                      <p className="break-words font-mono-data text-[10px] text-muted-foreground">{RECORDING_TRIGGER_FIELDS.map((f) => `{{event.${f}}}`).join(' ')}</p>
                    </div>
                  )}

                  {selectedNodeData.type === 'trigger_command' && (
                  <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.commandLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="!help"
                          value={selectedNodeData.config.command || ''}
                          onChange={(e) =>
                            setNodes((prev) =>
                              prev.map((n) =>
                                n.id === selectedNode
                                  ? { ...n, config: { ...n.config, command: e.target.value } }
                                  : n
                              )
                            )
                          }
                        />
                      </div>

                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.triggerCommand.listenChannelIdLabel')}</Label>
                        <Input
                          type="number"
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="42"
                          value={selectedNodeData.config.channelId || ''}
                          onChange={(e) =>
                            setNodes((prev) =>
                              prev.map((n) =>
                                n.id === selectedNode
                                  ? { ...n, config: { ...n.config, channelId: e.target.value } }
                                  : n
                              )
                            )
                          }
                        />
                        <p className="text-[9px] text-muted-foreground mt-0.5">
                          {t('pages.botEditor.config.triggerCommand.listenChannelHint')}
                        </p>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_message' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionMessage.targetModeLabel')}</Label>
                        <Select
                          value={selectedNodeData.config.targetMode || 'client'}
                          onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, targetMode: v } } : n))}
                        >
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="client">{t('pages.botEditor.config.shared.clientOption')}</SelectItem>
                            <SelectItem value="channel">{t('pages.botEditor.config.shared.channelOption')}</SelectItem>
                            <SelectItem value="server">{t('pages.botEditor.config.shared.serverOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      {selectedNodeData.config.targetMode !== 'server' && (
                        <div>
                          <Label className="text-[10px] text-muted-foreground">
                            {selectedNodeData.config.targetMode === 'channel' ? t('pages.botEditor.config.shared.channelIdLabel') : t('pages.botEditor.config.shared.clientIdLabel')}
                          </Label>
                          <Input
                            className="h-7 text-xs mt-1 font-mono-data"
                            placeholder={selectedNodeData.config.targetMode === 'channel' ? t('pages.botEditor.config.shared.channelIdOrTemplatePlaceholder') : t('pages.botEditor.config.shared.clientIdOrTemplatePlaceholder')}
                            value={selectedNodeData.config.target || ''}
                            onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, target: e.target.value } } : n))}
                          />
                        </div>
                      )}
                      <ExpandableTextarea
                        label={t('pages.botEditor.config.shared.messageLabel')}
                        dialogTitle={t('pages.botEditor.config.actionMessage.editMessageDialogTitle')}
                        className="min-h-[120px]"
                        placeholder={t('pages.botEditor.config.actionMessage.messagePlaceholder')}
                        value={selectedNodeData.config.message || ''}
                        onChange={(value) =>
                          setNodes((prev) =>
                            prev.map((n) =>
                              n.id === selectedNode
                                ? { ...n, config: { ...n.config, message: value } }
                                : n
                            )
                          )
                        }
                        hint={t('pages.botEditor.config.actionMessage.messageHint')}
                      />
                    </div>
                  )}

                  {selectedNodeData.type === 'action_kick' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionKick.kickFromLabel')}</Label>
                        <Select
                          value={selectedNodeData.config.reasonid || '5'}
                          onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, reasonid: v } } : n))}
                        >
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="4">{t('pages.botEditor.config.shared.channelOption')}</SelectItem>
                            <SelectItem value="5">{t('pages.botEditor.config.shared.serverOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.reasonLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.actionKick.reasonPlaceholder')} value={selectedNodeData.config.reason || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, reason: e.target.value } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_ban' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionBan.durationLabel')}</Label>
                        <Input type="number" className="h-7 text-xs mt-1 font-mono-data" placeholder="3600" value={selectedNodeData.config.time || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, time: Number.parseInt(e.target.value) || 0 } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.reasonLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.actionBan.reasonPlaceholder')} value={selectedNodeData.config.reason || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, reason: e.target.value } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_move' && (
                    <div>
                      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionMove.targetChannelIdLabel')}</Label>
                      <Input
                        className="h-7 text-xs mt-1 font-mono-data"
                        placeholder="94  or  {{temp.lastCreatedChannelId}}"
                        value={selectedNodeData.config.cid ?? ''}
                        onChange={(e) =>
                          setNodes((prev) =>
                            prev.map((n) =>
                              n.id === selectedNode
                                ? { ...n, config: { ...n.config, cid: e.target.value } }
                                : n
                            )
                          )
                        }
                      />
                      <p className="text-[9px] text-muted-foreground mt-0.5">
                        {t('pages.botEditor.config.actionMove.exampleHint')}
                      </p>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_poke' && (
                    <div>
                      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.messageLabel')}</Label>
                      <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.actionPoke.messagePlaceholder')} value={selectedNodeData.config.message || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, message: e.target.value } } : n))} />
                    </div>
                  )}

                  {selectedNodeData.type === 'action_channelCreate' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.channelNameLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder="[cspacer]Info" value={selectedNodeData.config.channel_name || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, channel_name: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.parentChannelIdLabel')}</Label>
                        <Input type="number" className="h-7 text-xs mt-1 font-mono-data" placeholder="0" value={selectedNodeData.config.cpid || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, cpid: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.channelPasswordLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder={t('pages.botEditor.config.shared.channelPasswordExamplePlaceholder')}
                          value={selectedNodeData.config.channel_password || ''}
                          onChange={(e) =>
                            setNodes((prev) =>
                              prev.map((n) =>
                                n.id === selectedNode
                                  ? { ...n, config: { ...n.config, channel_password: e.target.value } }
                                  : n
                              )
                            )
                          }
                        />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionChannelCreate.temporaryLabel')}</Label>
                        <Select value={selectedNodeData.config.channel_flag_temporary || '0'} onValueChange={(v) => setNodes((prev) => prev.map((n) => { if (n.id !== selectedNode) return n; const cfg: any = { ...n.config }; if (v === '1') { cfg.channel_flag_temporary = '1'; delete cfg.channel_flag_semi_permanent; } else { cfg.channel_flag_temporary = '0'; cfg.channel_flag_semi_permanent = '1'; } return { ...n, config: cfg }; }) ) }>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="0">{t('pages.botEditor.config.actionChannelCreate.permanentOption')}</SelectItem>
                            <SelectItem value="1">{t('pages.botEditor.config.actionChannelCreate.temporaryOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_channelEdit' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.channelIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="42" value={selectedNodeData.config.channelId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, channelId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.channelNameLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder="[cspacer]{{time.time}}" value={selectedNodeData.config.channel_name || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, channel_name: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionChannelEdit.channelTopicLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.shared.optionalPlaceholder')} value={selectedNodeData.config.channel_topic || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, channel_topic: e.target.value } } : n))} />
                      </div>
                      <ExpandableTextarea
                        label={t('pages.botEditor.config.actionChannelEdit.channelDescriptionLabel')}
                        dialogTitle={t('pages.botEditor.config.actionChannelEdit.editDescriptionDialogTitle')}
                        className="min-h-[60px]"
                        placeholder="{{temp.apiResult}}"
                        value={selectedNodeData.config.channel_description || ''}
                        onChange={(value) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, channel_description: value } } : n))}
                      />
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.channelPasswordLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder={t('pages.botEditor.config.shared.channelPasswordExamplePlaceholder')}
                          value={selectedNodeData.config.channel_password || ''}
                          onChange={(e) =>
                            setNodes((prev) =>
                              prev.map((n) =>
                                n.id === selectedNode
                                  ? { ...n, config: { ...n.config, channel_password: e.target.value } }
                                  : n
                              )
                            )
                          }
                        />
                        <p className="text-[9px] text-muted-foreground mt-0.5">
                          {t('pages.botEditor.config.actionChannelEdit.passwordHint')}
                        </p>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_channelDelete' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.channelIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="42" value={selectedNodeData.config.channelId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, channelId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionChannelDelete.forceDeleteLabel')}</Label>
                        <Select value={selectedNodeData.config.force ? '1' : '0'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, force: v === '1' } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="0">{t('pages.botEditor.config.actionChannelDelete.forceNoOption')}</SelectItem>
                            <SelectItem value="1">{t('pages.botEditor.config.actionChannelDelete.forceYesOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  )}

                  {(selectedNodeData.type === 'action_groupAdd' || selectedNodeData.type === 'action_groupRemove') && (
                    <div>
                      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.serverGroupIdLabel')}</Label>
                      <Input type="number" className="h-7 text-xs mt-1 font-mono-data" placeholder="6" value={selectedNodeData.config.groupId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, groupId: e.target.value } } : n))} />
                    </div>
                  )}

                  {selectedNodeData.type === 'action_webquery' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.commandLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="serverinfo" value={selectedNodeData.config.command || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, command: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.storeAsTempLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="server" value={selectedNodeData.config.storeAs || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, storeAs: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionWebquery.accessHintPrefix')} {'{{temp.server.virtualserver_name}}'}</p>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_webhook' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.urlLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="https://example.com/hook" value={selectedNodeData.config.url || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, url: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.methodLabel')}</Label>
                        <Select value={selectedNodeData.config.method || 'POST'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, method: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="GET">GET</SelectItem>
                            <SelectItem value="POST">POST</SelectItem>
                            <SelectItem value="PUT">PUT</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.bodyJsonLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder='{"key":"value"}' value={selectedNodeData.config.body || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, body: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.storeAsTempLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="response" value={selectedNodeData.config.storeAs || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, storeAs: e.target.value } } : n))} />
                      </div>
                      <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.shared.secretHint', { example: '{{secret.name}}', interpolation: { escapeValue: false } })}</p>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_httpRequest' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.urlLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="https://api.example.com/check" value={selectedNodeData.config.url || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, url: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.methodLabel')}</Label>
                        <Select value={selectedNodeData.config.method || 'GET'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, method: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="GET">GET</SelectItem>
                            <SelectItem value="POST">POST</SelectItem>
                            <SelectItem value="PUT">PUT</SelectItem>
                            <SelectItem value="DELETE">DELETE</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionHttpRequest.headersLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder='{"Authorization":"Bearer xxx"}'
                          value={selectedNodeData.config.headersRaw ?? (selectedNodeData.config.headers ? JSON.stringify(selectedNodeData.config.headers) : '')}
                          onChange={(e) => {
                            const raw = e.target.value;
                            let parsed: Record<string, string> | undefined;
                            try { parsed = JSON.parse(raw); } catch { /* user still typing */ }
                            setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, headersRaw: raw, headers: parsed ?? n.config.headers } } : n));
                          }}
                        />
                        <p className="text-[9px] text-muted-foreground mt-0.5">{t('pages.botEditor.config.actionHttpRequest.headersHint')}</p>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.bodyJsonLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder='{"ip":"{{temp.clientInfo.0.connection_client_ip}}"}' value={selectedNodeData.config.body || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, body: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.storeAsTempLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="apiResult" value={selectedNodeData.config.storeAs || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, storeAs: e.target.value } } : n))} />
                      </div>
                      <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.shared.secretHint', { example: '{{secret.name}}', interpolation: { escapeValue: false } })}</p>
                    </div>
                  )}

                  {(selectedNodeData.type === 'action_httpRequest' || selectedNodeData.type === 'action_webhook') && (
                    <TestResponseFields
                      value={selectedNodeData.testResponse}
                      onChange={(v) => setNodes((prev) => prev.map((n) => {
                        if (n.id !== selectedNode) return n;
                        const { testResponse: _old, ...rest } = n;
                        return v ? { ...rest, testResponse: v } : rest;
                      }))}
                    />
                  )}

                  {selectedNodeData.type === 'action_afkMover' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionAfkMover.afkChannelIdLabel')}</Label>
                        <Input type="number" className="h-7 text-xs mt-1 font-mono-data" placeholder="10" value={selectedNodeData.config.afkChannelId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, afkChannelId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.idleThresholdLabel')}</Label>
                        <Input type="number" className="h-7 text-xs mt-1 font-mono-data" placeholder="300" value={selectedNodeData.config.idleThresholdSeconds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, idleThresholdSeconds: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.exemptGroupIdsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="6,7" value={selectedNodeData.config.exemptGroupIds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, exemptGroupIds: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionAfkMover.exemptChannelIdsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="12,15" value={selectedNodeData.config.exemptChannelIds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, exemptChannelIds: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionAfkMover.mutedOnlyLabel')}</Label>
                        <Select value={selectedNodeData.config.mutedOnly || 'off'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, mutedOnly: v === 'off' ? '' : v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {(['off', 'any', 'input', 'output'] as const).map((v) => (
                              <SelectItem key={v} value={v}>{t(`pages.botEditor.config.actionAfkMover.mutedOnlyOptions.${v}`)}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {selectedNodeData.config.mutedOnly && <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionAfkMover.mutedOnlyHint')}</p>}
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_idleKicker' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.idleThresholdLabel')}</Label>
                        <Input type="number" className="h-7 text-xs mt-1 font-mono-data" placeholder="1800" value={selectedNodeData.config.idleThresholdSeconds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, idleThresholdSeconds: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionIdleKicker.kickReasonLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.actionIdleKicker.kickReasonPlaceholder')} value={selectedNodeData.config.reason || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, reason: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.exemptGroupIdsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="6,7" value={selectedNodeData.config.exemptGroupIds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, exemptGroupIds: e.target.value } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_pokeGroup' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.serverGroupIdLabel')}</Label>
                        <Input type="number" className="h-7 text-xs mt-1 font-mono-data" placeholder="6" value={selectedNodeData.config.groupId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, groupId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.messageLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.actionPokeGroup.messagePlaceholder')} value={selectedNodeData.config.message || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, message: e.target.value } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_rankCheck' && (
                    <div className="space-y-3">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionRankCheck.ranksLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder='[{"hours":10,"groupId":"7"},{"hours":50,"groupId":"8"}]' value={selectedNodeData.config.ranks || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, ranks: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionRankCheck.ranksHint')}</p>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionRankCheck.hoursMeasuredAsLabel')}</Label>
                        <Select value={selectedNodeData.config.mode || 'accumulatedTime'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, mode: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="accumulatedTime">{t('pages.botEditor.config.actionRankCheck.accumulatedTimeOption')}</SelectItem>
                            <SelectItem value="firstConnectionAge">{t('pages.botEditor.config.actionRankCheck.firstConnectionAgeOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionRankCheck.excludeGroupIdsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder={t('pages.botEditor.config.actionRankCheck.excludeGroupIdsPlaceholder')} value={selectedNodeData.config.excludeGroupIds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, excludeGroupIds: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionRankCheck.excludeGroupIdsHint')}</p>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_tempChannelCleanup' && (
                    <>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.parentChannelIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="19" value={selectedNodeData.config.parentChannelId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, parentChannelId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionTempChannelCleanup.protectedChannelIdsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="20,21" value={selectedNodeData.config.protectedChannelIds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, protectedChannelIds: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionTempChannelCleanup.protectedChannelIdsHint')}</p>
                      </div>
                    </>
                  )}

                  {selectedNodeData.type === 'action_animatedChannel' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.channelIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="42" value={selectedNodeData.config.channelId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, channelId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionAnimatedChannel.displayTextLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.actionAnimatedChannel.displayTextPlaceholder')} value={selectedNodeData.config.text || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, text: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionAnimatedChannel.displayTextHint')}</p>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionAnimatedChannel.animationStyleLabel')}</Label>
                        <Select value={selectedNodeData.config.style || 'scroll'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, style: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="scroll">{t('pages.botEditor.config.actionAnimatedChannel.styleScroll')}</SelectItem>
                            <SelectItem value="typewriter">{t('pages.botEditor.config.actionAnimatedChannel.styleTypewriter')}</SelectItem>
                            <SelectItem value="bounce">{t('pages.botEditor.config.actionAnimatedChannel.styleBounce')}</SelectItem>
                            <SelectItem value="blink">{t('pages.botEditor.config.actionAnimatedChannel.styleBlink')}</SelectItem>
                            <SelectItem value="wave">{t('pages.botEditor.config.actionAnimatedChannel.styleWave')}</SelectItem>
                            <SelectItem value="alternateCase">{t('pages.botEditor.config.actionAnimatedChannel.styleAlternateCase')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionAnimatedChannel.speedLabel')}</Label>
                        <Select value={selectedNodeData.config.intervalSeconds || '3'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, intervalSeconds: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="0.25">{t('pages.botEditor.config.actionAnimatedChannel.speedInsane')}</SelectItem>
                            <SelectItem value="0.5">{t('pages.botEditor.config.actionAnimatedChannel.speedUltra')}</SelectItem>
                            <SelectItem value="1">{t('pages.botEditor.config.actionAnimatedChannel.speedVeryFast')}</SelectItem>
                            <SelectItem value="2">{t('pages.botEditor.config.actionAnimatedChannel.speedFast')}</SelectItem>
                            <SelectItem value="3">{t('pages.botEditor.config.actionAnimatedChannel.speedMedium')}</SelectItem>
                            <SelectItem value="5">{t('pages.botEditor.config.actionAnimatedChannel.speedSlow')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionAnimatedChannel.prefixLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="[cspacer]" value={selectedNodeData.config.prefix ?? '[cspacer]'} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, prefix: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionAnimatedChannel.prefixHint')}</p>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.triggerCron.timezoneLabel')}</Label>
                        <Select value={selectedNodeData.config.timezone || 'UTC'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, timezone: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {TIMEZONES.map((tz) => <SelectItem key={tz} value={tz}>{tz}</SelectItem>)}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  )}

                  {/* Voice Action Configs */}
                  {selectedNodeData.type === 'action_voicePlay' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.botIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="1 or {{var.botId}}" value={selectedNodeData.config.botId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, botId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionVoicePlay.songIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder={t('pages.botEditor.config.actionVoicePlay.songIdPlaceholder')} value={selectedNodeData.config.songId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, songId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionVoicePlay.playlistIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder={t('pages.botEditor.config.actionVoicePlay.playlistIdPlaceholder')} value={selectedNodeData.config.playlistId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, playlistId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionVoicePlay.radioStationIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder={t('pages.botEditor.config.actionVoicePlay.radioStationIdPlaceholder')} value={selectedNodeData.config.radioStationId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, radioStationId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionVoicePlay.modeLabel')}</Label>
                        <Select value={selectedNodeData.config.mode || 'append'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, mode: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="append">{t('pages.botEditor.config.actionVoicePlay.modeAppend')}</SelectItem>
                            <SelectItem value="switch">{t('pages.botEditor.config.actionVoicePlay.modeSwitch')}</SelectItem>
                          </SelectContent>
                        </Select>
                        <p className="text-[10px] text-muted-foreground mt-1">{t(selectedNodeData.config.mode === 'switch' ? 'pages.botEditor.config.actionVoicePlay.modeSwitchHint' : 'pages.botEditor.config.actionVoicePlay.modeAppendHint')}</p>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_voiceStop' && (
                    <div>
                      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.botIdLabel')}</Label>
                      <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="1 or {{var.botId}}" value={selectedNodeData.config.botId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, botId: e.target.value } } : n))} />
                    </div>
                  )}

                  {selectedNodeData.type === 'action_voiceJoinChannel' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.botIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="1" value={selectedNodeData.config.botId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, botId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.channelIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder={t('pages.botEditor.config.shared.channelIdOrTemplatePlaceholder')} value={selectedNodeData.config.channelId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, channelId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.channelPasswordLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" type="password" placeholder={t('pages.botEditor.config.shared.optionalPlaceholder')} value={selectedNodeData.config.channelPassword || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, channelPassword: e.target.value } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_voiceLeaveChannel' && (
                    <div>
                      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.botIdLabel')}</Label>
                      <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="1" value={selectedNodeData.config.botId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, botId: e.target.value } } : n))} />
                    </div>
                  )}

                  {selectedNodeData.type === 'action_voiceVolume' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.botIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="1" value={selectedNodeData.config.botId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, botId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionVoiceVolume.volumeLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="50 or {{event.volume}}" value={selectedNodeData.config.volume || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, volume: e.target.value } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_voicePauseResume' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.botIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="1" value={selectedNodeData.config.botId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, botId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionVoicePauseResume.actionLabel')}</Label>
                        <Select value={selectedNodeData.config.action || 'toggle'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, action: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="pause">{t('pages.botEditor.config.actionVoicePauseResume.pauseOption')}</SelectItem>
                            <SelectItem value="resume">{t('pages.botEditor.config.actionVoicePauseResume.resumeOption')}</SelectItem>
                            <SelectItem value="toggle">{t('pages.botEditor.config.actionVoicePauseResume.toggleOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_voiceSkip' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.botIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="1" value={selectedNodeData.config.botId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, botId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionVoiceSkip.directionLabel')}</Label>
                        <Select value={selectedNodeData.config.direction || 'next'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, direction: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="next">{t('pages.botEditor.config.actionVoiceSkip.nextOption')}</SelectItem>
                            <SelectItem value="previous">{t('pages.botEditor.config.actionVoiceSkip.previousOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_voiceSeek' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.botIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="1" value={selectedNodeData.config.botId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, botId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionVoiceSeek.positionLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="30" value={selectedNodeData.config.position || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, position: e.target.value } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_voiceTts' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.botIdLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="1" value={selectedNodeData.config.botId || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, botId: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.textLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.actionVoiceTts.textPlaceholder')} value={selectedNodeData.config.text || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, text: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionVoiceTts.languageLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="en" value={selectedNodeData.config.language || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, language: e.target.value } } : n))} />
                      </div>
                      <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.actionVoiceTts.notConfiguredHint')}</p>
                    </div>
                  )}

                  {selectedNodeData.type === 'condition' && (
                    <div>
                      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.condition.expressionLabel')}</Label>
                      <Input
                        className="h-7 text-xs mt-1 font-mono-data"
                        placeholder='event.client_type == 0'
                        value={selectedNodeData.config.expression || ''}
                        onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, expression: e.target.value } } : n))}
                      />
                      <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.condition.expressionHint')}</p>
                    </div>
                  )}

                  {RETRY_EDITOR_TYPES.includes(selectedNodeData.type) && (
                    <div>
                      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.retry.label')}</Label>
                      <Select
                        value={String(selectedNodeData.config.retryAttempts || 1)}
                        onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, retryAttempts: v === '1' ? undefined : Number(v) } } : n))}
                      >
                        <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {Array.from({ length: RETRY_MAX_ATTEMPTS }, (_, i) => i + 1).map((n) => (
                            <SelectItem key={n} value={String(n)}>{n === 1 ? t('pages.botEditor.config.retry.off') : t('pages.botEditor.config.retry.attempts', { count: n })}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.retry.hint')}</p>
                    </div>
                  )}

                  {selectedNodeData.type === 'switch' && (() => {
                    const cases = switchCases(selectedNodeData.config);
                    const setCases = (next: string[]) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, cases: next } } : n));
                    // Only the last case can go, so the other cases keep their outputs and connections.
                    const removeLast = () => {
                      const port = `case_${cases.length}`;
                      setEdges((prev) => prev.filter((e) => !(e.source === selectedNode && e.sourcePort === port)));
                      setCases(cases.slice(0, -1));
                    };
                    return (
                      <div className="space-y-2">
                        {cases.map((expr, i) => (
                          <div key={i}>
                            <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.switch.caseLabel', { n: i + 1 })}</Label>
                            <Input
                              className="h-7 text-xs mt-1 font-mono-data"
                              placeholder={i === 0 ? 'event.client_type == 0' : "temp.lastError == ''"}
                              value={expr}
                              onChange={(e) => setCases(cases.map((c, j) => (j === i ? e.target.value : c)))}
                            />
                          </div>
                        ))}
                        <div className="flex flex-wrap gap-2">
                          <Button type="button" variant="outline" size="sm" className="h-7 text-xs" disabled={cases.length >= SWITCH_MAX_CASES} onClick={() => setCases([...cases, ''])}>
                            <Plus className="h-3 w-3 mr-1" />{t('pages.botEditor.config.switch.addCase')}
                          </Button>
                          <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" disabled={cases.length <= 2} onClick={removeLast}>
                            <Trash2 className="h-3 w-3 mr-1" />{t('pages.botEditor.config.switch.removeCase', { n: cases.length })}
                          </Button>
                        </div>
                        <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.switch.hint')}</p>
                      </div>
                    );
                  })()}

                  {selectedNodeData.type === 'rateLimit' && (() => {
                    const setCfg = (key: string, value: unknown) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, [key]: value } } : n));
                    const cfg = selectedNodeData.config;
                    return (
                      <div className="space-y-2">
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.rateLimit.keyLabel')}</Label>
                          <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="{{event.invokeruid}}" value={cfg.key || ''} onChange={(e) => setCfg('key', e.target.value)} />
                          <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.rateLimit.keyHint')}</p>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.rateLimit.limitLabel')}</Label>
                            <Input type="number" min={1} max={1000} className="h-7 text-xs mt-1 font-mono-data" placeholder="1" value={cfg.limit ?? ''} onChange={(e) => setCfg('limit', e.target.value)} />
                          </div>
                          <div>
                            <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.rateLimit.windowLabel')}</Label>
                            <Input type="number" min={1} max={86400} className="h-7 text-xs mt-1 font-mono-data" placeholder="60" value={cfg.windowSeconds ?? ''} onChange={(e) => setCfg('windowSeconds', e.target.value)} />
                          </div>
                        </div>
                        <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.rateLimit.hint')}</p>
                      </div>
                    );
                  })()}

                  {selectedNodeData.type === 'subflow_start' && (() => {
                    const params: { name: string; type: string }[] = Array.isArray(selectedNodeData.config.params) ? selectedNodeData.config.params : [];
                    const setParams = (next: { name: string; type: string }[]) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, params: next } } : n));
                    return (
                      <div className="space-y-2">
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.subflow.paramsLabel')}</Label>
                        {params.map((p, i) => (
                          <div key={i} className="flex items-center gap-1">
                            <Input className="h-7 text-xs font-mono-data flex-1 min-w-0" placeholder="clid" aria-label={t('pages.botEditor.config.subflow.paramName')} value={p.name}
                              onChange={(e) => setParams(params.map((q, j) => (j === i ? { ...q, name: e.target.value.replace(/[^A-Za-z0-9_]/g, '') } : q)))} />
                            <Select value={p.type || 'text'} onValueChange={(v) => setParams(params.map((q, j) => (j === i ? { ...q, type: v } : q)))}>
                              <SelectTrigger className="h-7 text-xs w-24" aria-label={t('pages.botEditor.config.subflow.paramType')}><SelectValue /></SelectTrigger>
                              <SelectContent>{VARIABLE_TYPES.map((vt) => <SelectItem key={vt} value={vt}>{t(`components.variableTypes.${vt}`)}</SelectItem>)}</SelectContent>
                            </Select>
                            <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0" aria-label={t('pages.botEditor.config.subflow.removeParam')} onClick={() => setParams(params.filter((_, j) => j !== i))}>
                              <Trash2 className="h-3 w-3" />
                            </Button>
                          </div>
                        ))}
                        <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={() => setParams([...params, { name: '', type: 'text' }])}>
                          <Plus className="h-3 w-3 mr-1" />{t('pages.botEditor.config.subflow.addParam')}
                        </Button>
                        <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.subflow.startHint')}</p>
                      </div>
                    );
                  })()}

                  {selectedNodeData.type === 'subflow_exit' && (() => {
                    const values: { name: string; value: string }[] = Array.isArray(selectedNodeData.config.values) ? selectedNodeData.config.values : [];
                    const setCfg = (key: string, value: unknown) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, [key]: value } } : n));
                    return (
                      <div className="space-y-2">
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.subflow.exitName')}</Label>
                          <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.subflow.defaultExit')} value={selectedNodeData.config.name ?? ''} onChange={(e) => setCfg('name', e.target.value)} />
                        </div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.subflow.valuesLabel')}</Label>
                        {values.map((v, i) => (
                          <div key={i} className="flex items-center gap-1">
                            <Input className="h-7 text-xs font-mono-data w-20 shrink-0" placeholder="reason" aria-label={t('pages.botEditor.config.subflow.valueName')} value={v.name}
                              onChange={(e) => setCfg('values', values.map((q, j) => (j === i ? { ...q, name: e.target.value.replace(/[^A-Za-z0-9_]/g, '') } : q)))} />
                            <Input className="h-7 text-xs font-mono-data flex-1 min-w-0" placeholder="{{event.clid}}" aria-label={t('pages.botEditor.config.subflow.valueValue')} value={v.value}
                              onChange={(e) => setCfg('values', values.map((q, j) => (j === i ? { ...q, value: e.target.value } : q)))} />
                            <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0" aria-label={t('pages.botEditor.config.subflow.removeValue')} onClick={() => setCfg('values', values.filter((_, j) => j !== i))}>
                              <Trash2 className="h-3 w-3" />
                            </Button>
                          </div>
                        ))}
                        <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={() => setCfg('values', [...values, { name: '', value: '' }])}>
                          <Plus className="h-3 w-3 mr-1" />{t('pages.botEditor.config.subflow.addValue')}
                        </Button>
                        <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.subflow.exitHint')}</p>
                      </div>
                    );
                  })()}

                  {selectedNodeData.type === 'subflow_call' && (() => {
                    const cfg = selectedNodeData.config;
                    const setCfg = (key: string, value: unknown) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, [key]: value } } : n));
                    const chosen = Number(cfg.subflowId) || 0;
                    const params = subflowParams.get(chosen) ?? [];
                    const chosenFlow = calledFlows[calledIds.indexOf(chosen)];
                    const values: Record<string, string> = cfg.params && typeof cfg.params === 'object' ? cfg.params : {};
                    // Another subflow: the old one's exits are gone, and so are the connections leaving them.
                    const choose = (v: string) => {
                      const keep = new Set(['error']);
                      setEdges((prev) => prev.filter((e) => e.source !== selectedNode || keep.has(e.sourcePort)));
                      setCfg('subflowId', Number(v));
                    };
                    return (
                      <div className="space-y-2">
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.subflow.subflowLabel')}</Label>
                          <Select value={chosen ? String(chosen) : ''} onValueChange={choose}>
                            <SelectTrigger className="h-7 text-xs mt-1"><SelectValue placeholder={t('pages.botEditor.config.subflow.choose')} /></SelectTrigger>
                            <SelectContent>
                              {subflows.map((sf: any) => <SelectItem key={sf.id} value={String(sf.id)}>{sf.name} · v{sf.version ?? 1}</SelectItem>)}
                            </SelectContent>
                          </Select>
                          {allBotsError && !allBots ? <LoadError error={allBotsError} />
                            : subflows.length === 0 && <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.subflow.noneYet')}</p>}
                        </div>
                        {chosenFlow?.error && !chosenFlow.data && <LoadError error={chosenFlow.error} />}
                        {params.map((p) => (
                          <div key={p.name}>
                            <Label className="text-[10px] text-muted-foreground">{p.name} ({t(`components.variableTypes.${p.type || 'text'}`)})</Label>
                            <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="{{event.clid}}" value={values[p.name] ?? ''} onChange={(e) => setCfg('params', { ...values, [p.name]: e.target.value })} />
                          </div>
                        ))}
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.subflow.storeAs')}</Label>
                          <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="subflow" value={cfg.storeAs ?? ''} onChange={(e) => setCfg('storeAs', e.target.value.replace(/[^A-Za-z0-9_]/g, ''))} />
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.subflow.timeout')}</Label>
                          <Input type="number" min={1} max={SUBFLOW_MAX_TIMEOUT_SECONDS} className="h-7 text-xs mt-1 font-mono-data" placeholder={String(SUBFLOW_DEFAULT_TIMEOUT_SECONDS)} value={cfg.timeoutSeconds ?? ''} onChange={(e) => setCfg('timeoutSeconds', e.target.value)} />
                        </div>
                        <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.subflow.callHint', { storeAs: cfg.storeAs || 'subflow' })}</p>
                      </div>
                    );
                  })()}

                  {selectedNodeData.type === 'approval' && (() => {
                    const setCfg = (key: string, value: unknown) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, [key]: value } } : n));
                    const cfg = selectedNodeData.config;
                    const roles = String(cfg.approverRoles ?? '').split(',').map((r) => r.trim()).filter(Boolean);
                    const toggleRole = (role: string) => setCfg('approverRoles', (roles.includes(role) ? roles.filter((r) => r !== role) : [...roles, role]).join(','));
                    return (
                      <div className="space-y-2">
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.approval.textLabel')}</Label>
                          <Textarea className="text-xs mt-1 min-h-14" placeholder={t('pages.botEditor.config.approval.textPlaceholder')} value={cfg.text || ''} onChange={(e) => setCfg('text', e.target.value)} />
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.approval.timeoutLabel')}</Label>
                          <Input type="number" min={APPROVAL_MIN_MINUTES} max={APPROVAL_MAX_MINUTES} className="h-7 text-xs mt-1 font-mono-data" placeholder={String(APPROVAL_DEFAULT_MINUTES)} value={cfg.timeoutMinutes ?? ''} onChange={(e) => setCfg('timeoutMinutes', e.target.value)} />
                          <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.approval.timeoutHint', { min: APPROVAL_MIN_MINUTES, max: APPROVAL_MAX_MINUTES })}</p>
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.approval.rolesLabel')}</Label>
                          <div className="mt-1 flex flex-wrap gap-1">
                            {EDITABLE_ROLES.map((role) => (
                              <Button key={role} type="button" size="sm" variant={roles.includes(role) ? 'default' : 'outline'} className="h-6 px-2 text-[10px]" aria-pressed={roles.includes(role)} onClick={() => toggleRole(role)}>
                                {roleLabel(t, role)}
                              </Button>
                            ))}
                          </div>
                          <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.approval.rolesHint')}</p>
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.approval.notifyGroupsLabel')}</Label>
                          <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="6, 9" value={cfg.notifyGroupIds || ''} onChange={(e) => setCfg('notifyGroupIds', e.target.value)} />
                          <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.approval.notifyGroupsHint')}</p>
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.approval.notifyModeLabel')}</Label>
                          <Select value={cfg.notifyMode === 'poke' ? 'poke' : 'message'} onValueChange={(v) => setCfg('notifyMode', v)}>
                            <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="message">{t('pages.botEditor.config.approval.notifyMessage')}</SelectItem>
                              <SelectItem value="poke">{t('pages.botEditor.config.approval.notifyPoke')}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.approval.hint')}</p>
                      </div>
                    );
                  })()}

                  {selectedNodeData.type === 'debounce' && (() => {
                    const setCfg = (key: string, value: unknown) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, [key]: value } } : n));
                    const cfg = selectedNodeData.config;
                    return (
                      <div className="space-y-2">
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.debounce.keyLabel')}</Label>
                          <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="{{event.clid}}" value={cfg.key || ''} onChange={(e) => setCfg('key', e.target.value)} />
                          <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.debounce.keyHint')}</p>
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.debounce.waitLabel')}</Label>
                          <Input type="number" min={1} max={DEBOUNCE_MAX_SECONDS} className="h-7 text-xs mt-1 font-mono-data" placeholder="10" value={cfg.waitSeconds ?? ''} onChange={(e) => setCfg('waitSeconds', e.target.value)} />
                        </div>
                        <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.debounce.hint')}</p>
                      </div>
                    );
                  })()}

                  {selectedNodeData.type === 'loop' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.loop.arrayVariableLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="clients"
                          value={selectedNodeData.config.arrayVariable || ''}
                          onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, arrayVariable: e.target.value } } : n))}
                        />
                        <p className="text-[9px] text-muted-foreground mt-0.5">
                          {t('pages.botEditor.config.loop.arrayVariableHint')}
                        </p>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.loop.itemVariableLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="client"
                          value={selectedNodeData.config.itemVariable || ''}
                          onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, itemVariable: e.target.value } } : n))}
                        />
                        <p className="text-[9px] text-muted-foreground mt-0.5">
                          {t('pages.botEditor.config.loop.inLoopBodyPrefix')} {'{{temp.'}{(selectedNodeData.config.itemVariable || 'client')}{'}}'}, {t('pages.botEditor.config.loop.indexLabel')} {'{{temp.'}{(selectedNodeData.config.itemVariable || 'client')}_index{'}}'}
                        </p>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.loop.maxIterationsLabel')}</Label>
                        <Input
                          type="number"
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="50"
                          value={selectedNodeData.config.maxIterations ?? ''}
                          onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, maxIterations: e.target.value } } : n))}
                        />
                        <p className="text-[9px] text-muted-foreground mt-0.5">{t('pages.botEditor.config.loop.maxIterationsHint')}</p>
                      </div>
                      <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.loop.bodyAfterHint')}</p>
                    </div>
                  )}

                  {selectedNodeData.type === 'delay' && (
                    <div>
                      <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.delay.delayLabel')}</Label>
                      <Input type="number" className="h-7 text-xs mt-1 font-mono-data" placeholder="5000" value={selectedNodeData.config.delayMs || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, delayMs: Number.parseInt(e.target.value) || 0 } } : n))} />
                    </div>
                  )}

                  {selectedNodeData.type === 'variable' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.operationLabel')}</Label>
                        <Select value={selectedNodeData.config.operation || 'set'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, operation: v } } : n))}>
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="set">{t('pages.botEditor.config.variable.setOption')}</SelectItem>
                            <SelectItem value="increment">{t('pages.botEditor.config.variable.incrementOption')}</SelectItem>
                            <SelectItem value="append">{t('pages.botEditor.config.variable.appendOption')}</SelectItem>
                            <SelectItem value="get">{t('pages.botEditor.config.variable.getOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <VariableScopeField config={selectedNodeData.config} onChange={(scope) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, scope } } : n))} />
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.variable.variableNameLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="myVar" value={selectedNodeData.config.name || selectedNodeData.config.varName || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, name: e.target.value } } : n))} />
                        {selectedNodeData.config.scope === 'global' && (
                          <p className="text-[9px] text-muted-foreground mt-0.5">
                            {t('pages.botEditor.config.variable.scopeGlobalHint', { example: `{{global.${selectedNodeData.config.name || 'myVar'}}}`, interpolation: { escapeValue: false } })}
                          </p>
                        )}
                      </div>
                      {selectedNodeData.config.operation === 'get' ? (
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.storeAsLabel')}</Label>
                          <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="variableValue" value={selectedNodeData.config.storeAs || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, storeAs: e.target.value } } : n))} />
                        </div>
                      ) : (
                        <>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('components.variableTypes.label')}</Label>
                          <Select value={VARIABLE_TYPES.includes(selectedNodeData.config.varType) ? selectedNodeData.config.varType : 'text'} onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, varType: v } } : n))}>
                            <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              {VARIABLE_TYPES.map((vt) => <SelectItem key={vt} value={vt}>{t(`components.variableTypes.${vt}`)}</SelectItem>)}
                            </SelectContent>
                          </Select>
                          <p className="text-[9px] text-muted-foreground mt-0.5">
                            {t(selectedNodeData.config.scope === 'global' ? 'pages.botEditor.config.variable.typeHintGlobal' : 'pages.botEditor.config.variable.typeHint')}
                          </p>
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.variable.valueExpressionLabel')}</Label>
                          <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="event.clid" value={selectedNodeData.config.value || selectedNodeData.config.varValue || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, value: e.target.value } } : n))} />
                        </div>
                        </>
                      )}
                    </div>
                  )}

                  {selectedNodeData.type === 'action_generateCode' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionGenerateCode.lengthLabel')}</Label>
                        <Input
                          type="number"
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="5"
                          value={selectedNodeData.config.length ?? '5'}
                          onChange={(e) =>
                            setNodes((prev) =>
                              prev.map((n) =>
                                n.id === selectedNode
                                  ? { ...n, config: { ...n.config, length: e.target.value } }
                                  : n
                              )
                            )
                          }
                        />
                      </div>

                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.storeAsLabel')}</Label>
                        <Input
                          className="h-7 text-xs mt-1 font-mono-data"
                          placeholder="code"
                          value={selectedNodeData.config.storeAs ?? 'code'}
                          onChange={(e) =>
                            setNodes((prev) =>
                              prev.map((n) =>
                                n.id === selectedNode
                                  ? { ...n, config: { ...n.config, storeAs: e.target.value } }
                                  : n
                              )
                            )
                          }
                        />
                        <p className="text-[9px] text-muted-foreground mt-0.5">
                          {t('pages.botEditor.config.shared.useAsHintPrefix')} {'{{temp.'}{(selectedNodeData.config.storeAs ?? 'code')}{'}}'}
                        </p>
                      </div>

                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionGenerateCode.charactersLabel')}</Label>
                        <Select
                          value={(selectedNodeData.config.numericOnly ?? true) ? 'digits' : 'alnum'}
                          onValueChange={(v) =>
                            setNodes((prev) =>
                              prev.map((n) =>
                                n.id === selectedNode
                                  ? { ...n, config: { ...n.config, numericOnly: v === 'digits' } }
                                  : n
                              )
                            )
                          }
                        >
                          <SelectTrigger className="h-7 text-xs mt-1">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="digits">{t('pages.botEditor.config.actionGenerateCode.digitsOnlyOption')}</SelectItem>
                            <SelectItem value="alnum">{t('pages.botEditor.config.actionGenerateCode.alphanumericOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_countOnlineInGroups' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionCountOnlineInGroups.groupIdsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="6,7" value={selectedNodeData.config.groupIds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, groupIds: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionCountOnlineInGroups.excludeGroupIdsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="10,11" value={selectedNodeData.config.excludeGroupIds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, excludeGroupIds: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionCountOnlineInGroups.excludeChannelIdsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="12" value={selectedNodeData.config.excludeChannelIds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, excludeChannelIds: e.target.value } } : n))} />
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.storeAsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="teamOnline" value={selectedNodeData.config.storeAs || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, storeAs: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-0.5">
                          {t('pages.botEditor.config.shared.useAsHintPrefix')} {'{{temp.'}{(selectedNodeData.config.storeAs || 'teamOnline')}{'}}'}
                        </p>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionCountOnlineInGroups.storeNamesAsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="teamNames" value={selectedNodeData.config.storeNamesAs || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, storeNamesAs: e.target.value } } : n))} />
                        {selectedNodeData.config.storeNamesAs && (
                          <p className="text-[9px] text-muted-foreground mt-0.5 break-words">
                            {t('pages.botEditor.config.actionCountOnlineInGroups.storeNamesAsHint')} {'{{temp.'}{selectedNodeData.config.storeNamesAs}{'}}'}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionCountOnlineInGroups.skipAwayLabel')}</Label>
                        <Switch checked={selectedNodeData.config.skipAway === true} onCheckedChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, skipAway: v } } : n))} />
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionCountOnlineInGroups.excludeOwnMusicBotsLabel')}</Label>
                        <Switch checked={selectedNodeData.config.excludeOwnMusicBots === true} onCheckedChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, excludeOwnMusicBots: v } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_exclusiveGroups' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionExclusiveGroups.groupIdsLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="9,10,11" value={selectedNodeData.config.groupIds || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, groupIds: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionExclusiveGroups.groupIdsHint')}</p>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionExclusiveGroups.onlyTriggeringClientLabel')}</Label>
                        <Switch checked={selectedNodeData.config.onlyTriggeringClient === true} onCheckedChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, onlyTriggeringClient: v } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_serverName' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionServerName.nameLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder="My Server | {{temp.onlineCount}} online" value={selectedNodeData.config.name || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, name: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionServerName.nameHint')}</p>
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_rankBonus' && (() => {
                    const setCfg = (key: string, value: unknown) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, [key]: value } } : n));
                    return (
                      <div className="space-y-2">
                        <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.actionRankBonus.intro')}</p>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionRankBonus.clientLabel')}</Label>
                          <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="{{event.client_database_id}}" value={selectedNodeData.config.clientDbId ?? ''} onChange={(e) => setCfg('clientDbId', e.target.value)} />
                          <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionRankBonus.clientHint', { placeholder: '{{event.client_database_id}}', interpolation: { escapeValue: false } })}</p>
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionRankBonus.hoursLabel')}</Label>
                          <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="0.5" value={selectedNodeData.config.hours ?? ''} onChange={(e) => setCfg('hours', e.target.value)} />
                          <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionRankBonus.hoursHint')}</p>
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionRankBonus.reasonLabel')}</Label>
                          <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.actionRankBonus.reasonPlaceholder')} value={selectedNodeData.config.reason ?? ''} onChange={(e) => setCfg('reason', e.target.value)} />
                        </div>
                      </div>
                    );
                  })()}

                  {(selectedNodeData.type === 'action_inactiveChannels' || selectedNodeData.type === 'action_inactiveClients') && (() => {
                    const setCfg = (key: string, value: unknown) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, [key]: value } } : n));
                    const channels = selectedNodeData.type === 'action_inactiveChannels';
                    const k = channels ? 'actionInactiveChannels' : 'actionInactiveClients';
                    const dryRun = selectedNodeData.config.dryRun !== false;
                    return (
                      <div className="space-y-2">
                        {channels && (
                          <div>
                            <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionInactiveChannels.parentChannelIdsLabel')}</Label>
                            <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="19,20" value={selectedNodeData.config.parentChannelIds || ''} onChange={(e) => setCfg('parentChannelIds', e.target.value)} />
                            <p className="text-[9px] text-muted-foreground mt-1">{t('pages.botEditor.config.actionInactiveChannels.parentChannelIdsHint')}</p>
                          </div>
                        )}
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t(`pages.botEditor.config.${k}.inactiveDaysLabel`)}</Label>
                          <Input type="number" min={1} className="h-7 text-xs mt-1 font-mono-data" placeholder={channels ? '30' : '180'} value={selectedNodeData.config.inactiveDays ?? ''} onChange={(e) => setCfg('inactiveDays', e.target.value)} />
                        </div>
                        {channels ? (
                          <>
                            <div>
                              <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionInactiveChannels.protectedChannelIdsLabel')}</Label>
                              <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="21,22" value={selectedNodeData.config.protectedChannelIds || ''} onChange={(e) => setCfg('protectedChannelIds', e.target.value)} />
                            </div>
                            <div className="flex items-center justify-between gap-2">
                              <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionInactiveChannels.includePermanentLabel')}</Label>
                              <Switch checked={selectedNodeData.config.includePermanent === true} onCheckedChange={(v) => setCfg('includePermanent', v)} />
                            </div>
                            <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.actionInactiveChannels.hint')}</p>
                          </>
                        ) : (
                          <>
                            <div>
                              <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionInactiveClients.exemptGroupIdsLabel')}</Label>
                              <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="6,7" value={selectedNodeData.config.exemptGroupIds || ''} onChange={(e) => setCfg('exemptGroupIds', e.target.value)} />
                            </div>
                            <p className="text-[9px] text-muted-foreground">{t('pages.botEditor.config.actionInactiveClients.hint')}</p>
                          </>
                        )}
                        <div className="flex items-center justify-between gap-2">
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.inactiveCleanup.dryRunLabel')}</Label>
                          <Switch checked={dryRun} onCheckedChange={(v) => setCfg('dryRun', v)} />
                        </div>
                        <p className={`text-[9px] mt-1 ${dryRun ? 'text-muted-foreground' : 'text-destructive'}`}>{t(dryRun ? 'pages.botEditor.config.inactiveCleanup.dryRunOnHint' : 'pages.botEditor.config.inactiveCleanup.dryRunOffHint')}</p>
                      </div>
                    );
                  })()}

                  {selectedNodeData.type === 'action_channelPool' && (() => {
                    const setCfg = (key: string, value: unknown) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, [key]: value } } : n));
                    const cfg = selectedNodeData.config;
                    const k = (s: string) => t(`pages.botEditor.config.actionChannelPool.${s}`);
                    return (
                      <div className="space-y-2">
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.parentChannelIdLabel')}</Label>
                          <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="19" value={cfg.parentChannelId || ''} onChange={(e) => setCfg('parentChannelId', e.target.value)} />
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{k('nameTemplateLabel')}</Label>
                          <Input className="h-7 text-xs mt-1" placeholder="Talk {n}" value={cfg.nameTemplate || ''} onChange={(e) => setCfg('nameTemplate', e.target.value)} />
                          <p className="text-[9px] text-muted-foreground mt-1">{k('nameTemplateHint')}</p>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <Label className="text-[10px] text-muted-foreground">{k('minFreeLabel')}</Label>
                            <Input type="number" min={1} max={10} className="h-7 text-xs mt-1 font-mono-data" placeholder="1" value={cfg.minFree ?? ''} onChange={(e) => setCfg('minFree', e.target.value)} />
                          </div>
                          <div>
                            <Label className="text-[10px] text-muted-foreground">{k('maxChannelsLabel')}</Label>
                            <Input type="number" min={1} max={50} className="h-7 text-xs mt-1 font-mono-data" placeholder="10" value={cfg.maxChannels ?? ''} onChange={(e) => setCfg('maxChannels', e.target.value)} />
                          </div>
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{k('channelKindLabel')}</Label>
                          <Select value={cfg.channelKind === 'permanent' ? 'permanent' : 'semi'} onValueChange={(v) => setCfg('channelKind', v)}>
                            <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="semi">{k('kindSemi')}</SelectItem>
                              <SelectItem value="permanent">{k('kindPermanent')}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <Label className="text-[10px] text-muted-foreground">{k('maxClientsLabel')}</Label>
                          <Input type="number" min={0} className="h-7 text-xs mt-1 font-mono-data" placeholder="0" value={cfg.maxClients ?? ''} onChange={(e) => setCfg('maxClients', e.target.value)} />
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <Label className="text-[10px] text-muted-foreground">{k('removeExtraLabel')}</Label>
                          <Switch checked={cfg.removeExtra !== false} onCheckedChange={(v) => setCfg('removeExtra', v)} />
                        </div>
                        <p className="text-[9px] text-muted-foreground">{k('hint')}</p>
                      </div>
                    );
                  })()}

                  {selectedNodeData.type === 'action_supportEnqueue' && (
                    <div className="space-y-2">
                      <SupportQueuePicker id="cfg-support-enqueue-queue" configId={bot?.serverConfigId} sid={bot?.virtualServerId}
                        value={String(selectedNodeData.config.queueId ?? '')}
                        onChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, queueId: v } } : n))} />
                      <p className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.support.enqueueHint')}</p>
                    </div>
                  )}

                  {selectedNodeData.type === 'action_listMembership' && (
                    <div className="space-y-2">
                      <VariableScopeField config={selectedNodeData.config} onChange={(scope) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, scope } } : n))} />
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.actionListMembership.listNameLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="ignoredClients" value={selectedNodeData.config.listName || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, listName: e.target.value } } : n))} />
                        <p className="text-[9px] text-muted-foreground mt-0.5">
                          {selectedNodeData.config.scope === 'global'
                            ? t('pages.botEditor.config.actionListMembership.listNameHintGlobal', { name: selectedNodeData.config.listName || 'ignoredClients', interpolation: { escapeValue: false } })
                            : <>{t('pages.botEditor.config.actionListMembership.listNameHintPrefix')}{(selectedNodeData.config.listName || 'ignoredClients')}{t('pages.botEditor.config.actionListMembership.listNameHintSuffix')}</>}
                        </p>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.operationLabel')}</Label>
                        <Select
                          value={selectedNodeData.config.operation || 'add'}
                          onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, operation: v } } : n))}
                        >
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="add">{t('pages.botEditor.config.actionListMembership.addOption')}</SelectItem>
                            <SelectItem value="remove">{t('pages.botEditor.config.actionListMembership.removeOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.valueLabel')}</Label>
                        <Input className="h-7 text-xs mt-1 font-mono-data" placeholder="{{event.client_unique_identifier}}" value={selectedNodeData.config.value || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, value: e.target.value } } : n))} />
                      </div>
                    </div>
                  )}

                  {selectedNodeData.type === 'log' && (
                    <div className="space-y-2">
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.log.logLevelLabel')}</Label>
                        <Select
                          value={selectedNodeData.config.level || 'info'}
                          onValueChange={(v) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, level: v } } : n))}
                        >
                          <SelectTrigger className="h-7 text-xs mt-1"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="debug">{t('pages.botEditor.config.log.debugOption')}</SelectItem>
                            <SelectItem value="info">{t('pages.botEditor.config.log.infoOption')}</SelectItem>
                            <SelectItem value="warn">{t('pages.botEditor.config.log.warnOption')}</SelectItem>
                            <SelectItem value="error">{t('pages.botEditor.config.log.errorOption')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div>
                        <Label className="text-[10px] text-muted-foreground">{t('pages.botEditor.config.shared.messageLabel')}</Label>
                        <Input className="h-7 text-xs mt-1" placeholder={t('pages.botEditor.config.log.messagePlaceholder')} value={selectedNodeData.config.message || ''} onChange={(e) => setNodes((prev) => prev.map((n) => n.id === selectedNode ? { ...n, config: { ...n.config, message: e.target.value } } : n))} />
                      </div>
                    </div>
                  )}
                </div>

                <Separator />

                {/* Connections overview */}
                <div>
                  <p className="text-[10px] font-semibold text-muted-foreground mb-1">{t('pages.botEditor.connections')}</p>
                  <div className="space-y-1">
                    {edges.filter((e) => e.source === selectedNodeData.id).map((edge) => {
                      const target = nodes.find((n) => n.id === edge.target);
                      return (
                        <div key={edge.id} className="flex items-center justify-between text-[10px] bg-muted/20 rounded-sm px-2 py-1">
                          <span className="flex items-center gap-1">
                            <span className="text-muted-foreground">{edge.sourcePort}</span>
                            <span>→</span>
                            <span>{target?.label || '?'}</span>
                          </span>
                          <button onClick={() => deleteEdge(edge.id)} className="text-destructive hover:text-destructive"><Trash2 className="h-3 w-3" /></button>
                        </div>
                      );
                    })}
                    {edges.filter((e) => e.target === selectedNodeData.id).map((edge) => {
                      const source = nodes.find((n) => n.id === edge.source);
                      return (
                        <div key={edge.id} className="flex items-center justify-between text-[10px] bg-muted/20 rounded-sm px-2 py-1">
                          <span className="flex items-center gap-1">
                            <span>{source?.label || '?'}</span>
                            <span>→</span>
                            <span className="text-muted-foreground">{edge.targetPort}</span>
                          </span>
                          <button onClick={() => deleteEdge(edge.id)} className="text-destructive hover:text-destructive"><Trash2 className="h-3 w-3" /></button>
                        </div>
                      );
                    })}
                    {edges.filter((e) => e.source === selectedNodeData.id || e.target === selectedNodeData.id).length === 0 && (
                      <p className="text-[10px] text-muted-foreground">{t('pages.botEditor.noConnections')}</p>
                    )}
                  </div>
                </div>
              </div>
            </ScrollArea>
          </div>
        )}

        {showExecutions && botId && (
          <ExecutionsPanel key={botId} botId={Number.parseInt(botId)} onClose={() => setShowExecutions(false)} />
        )}
        {showVersions && botId && (
          <VersionsPanel key={botId} botId={Number.parseInt(botId)} onClose={() => setShowVersions(false)} />
        )}
        {showTest && botId && (
          <TestPanel
            key={botId}
            botId={Number.parseInt(botId)}
            nodes={nodes}
            edges={edges}
            template={template}
            strictVariables={strictVariables}
            onClose={() => setShowTest(false)}
            onPick={pickTestNode}
            onResult={showTestResult}
          />
        )}
      </div>

      <PlaceholderReference open={showHelp} onOpenChange={setShowHelp} />
      <Dialog open={showSettings} onOpenChange={setShowSettings}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('pages.botEditor.settings.title')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-4">
              <Label htmlFor="strict-variables">{t('pages.botEditor.settings.strictLabel')}</Label>
              <Switch id="strict-variables" checked={strictVariables} onCheckedChange={setStrictVariables} />
            </div>
            <p className="text-xs text-muted-foreground">{t('pages.botEditor.settings.strictHint')}</p>
            <p className="text-xs text-muted-foreground">{t('pages.botEditor.settings.saveHint')}</p>
          </div>
        </DialogContent>
      </Dialog>
      {template && (
        <TemplateGallery
          open={showTemplateConfig}
          onOpenChange={setShowTemplateConfig}
          reconfigure={template}
          onSelect={(_name, _description, flowData) => {
            setNodes(flowData.nodes);
            setEdges(flowData.edges);
            setTemplate(flowData.template);
            setSelectedNode(null);
          }}
        />
      )}
      <EditorHelpDialog
        open={showEditorHelp}
        onOpenChange={setShowEditorHelp}
        showDismiss={!helpWasRequested}
      />
      <ConfirmDialog
        open={confirmDeletesOpen}
        onOpenChange={setConfirmDeletesOpen}
        title={t('pages.botList.confirmDeletesTitle')}
        description={t('pages.botList.confirmDeletesDescription')}
        confirmLabel={t('pages.botEditor.confirmDeletesSave')}
        loading={updateBot.isPending}
        onConfirm={() => handleSave(true)}
        destructive
      />
    </div>
  );
}
