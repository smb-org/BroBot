import { useEffect, useMemo, useState, type ReactElement } from "react";

import { refetchModuleQueryData, runModuleQueryWrite, useDashboardQueryClient, useModuleQuery } from "../../../dashboard/data";
import { dashboardTexts } from "../../../dashboard/locale";
import {
  Button,
  ConfirmDialog,
  Icon,
  SaveStatus,
  Section,
  Select,
  StatusLed,
  SwitchRow,
  TemplateTextField,
  notify,
  panelTemplateOptions,
  registerDashboardNavigationGuard,
  useDraft,
  useDraftGuard,
} from "../../../dashboard/ui";
import type { ModulePanelProperties } from "../../contract";
import {
  DISCORD_ANNOUNCEMENT_TEMPLATE_FIELDS,
  discordSettingsForLanguage,
  discordSettingsSchema,
  type DiscordRoleMappings,
  type DiscordSettings,
} from "../contracts";
import { discordCatalog } from "../locale";
import {
  previewDiscordMappings,
  readDiscordChatHint,
  request,
  readDiscordServer,
  saveDiscordSettings,
  saveDiscordMappings,
  type DiscordMappingPreview,
  type DiscordServerRead,
} from "./service";
import { DiscordServerStatus } from "./status";
import "./panel.css";

type DiscordPanelText = (typeof discordCatalog)[keyof typeof discordCatalog];
type NavigationLabels = ReturnType<typeof dashboardTexts>["module"];
type ConflictKind = "changed" | "disconnected";

type PanelFeedback = {
  source: "callback" | "local" | "reload-failed";
  message: string;
};

type ConflictReloadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "failed"; kind: ConflictKind };

interface DiscordCallbackResult {
  key: string;
  state: string;
}

interface DiscordCallbackDestination extends DiscordCallbackResult {
  channelId: string;
}

type MappingSaveResult = { mappings: DiscordRoleMappings } | { error: string; fixedMessage?: boolean };

const settingsForDraft = (settings: Partial<DiscordSettings> | undefined, language: "de" | "en"): DiscordSettings => {
  const parsed = discordSettingsSchema.safeParse({ ...discordSettingsForLanguage(language), ...(settings ?? {}) });
  return parsed.success ? parsed.data : discordSettingsForLanguage(language);
};

let navigationCallbackDestination: DiscordCallbackDestination | null | undefined;
let consumedCallbackKey: string | null = null;

/**
 * The OAuth callback redirects here with `?discord=<state>`, but the dashboard router
 * canonicalizes the address bar before this lazy panel mounts. The navigation entry still
 * carries the URL the page was loaded with; only the matching channel panel consumes it.
 */
const readNavigationCallbackDestination = (): DiscordCallbackDestination | null => {
  if (navigationCallbackDestination !== undefined) return navigationCallbackDestination;
  const [navigation] = performance.getEntriesByType("navigation");
  const destination = navigation === undefined ? new URL(window.location.href) : new URL(navigation.name);
  let destinationChannelId: string | null = null;
  const match = /^\/channels\/([^/]+)\/modules\/discord$/u.exec(destination.pathname);
  if (match?.[1] !== undefined) {
    try { destinationChannelId = decodeURIComponent(match[1]); } catch { destinationChannelId = null; }
  }
  const state = destination.searchParams.get("discord");
  navigationCallbackDestination = destinationChannelId === null || state === null
    ? null
    : { channelId: destinationChannelId, state, key: `${destination.pathname}?discord=${state}` };
  return navigationCallbackDestination;
};

const readCallbackResult = (channelId: string): DiscordCallbackResult | null => {
  const destination = readNavigationCallbackDestination();
  if (destination === null || destination.channelId !== channelId || destination.key === consumedCallbackKey) return null;
  return { key: destination.key, state: destination.state };
};

const consumeCallbackResult = (result: DiscordCallbackResult | null): void => {
  if (result !== null && readNavigationCallbackDestination()?.key === result.key) consumedCallbackKey = result.key;
};

interface DiscordMappingsEditorProperties {
  guildId: string;
  server: DiscordServerRead;
  canManage: boolean;
  pending: boolean;
  blocked: boolean;
  text: DiscordPanelText;
  navigationLabels: NavigationLabels;
  onUserAction: () => void;
  onPreview: (guildId: string, mappings: DiscordRoleMappings) => Promise<DiscordMappingPreview>;
  onSave: (guildId: string, mappings: DiscordRoleMappings) => Promise<MappingSaveResult>;
}

const previewLine = (
  text: DiscordPanelText,
  template: "mappingPreviewGain" | "mappingPreviewLose",
  entry: { count: number; roleName: string },
): string => text[template].replace("{count}", String(entry.count)).replace("{role}", entry.roleName);

function DiscordMappingsEditor({ guildId, server, canManage, pending, blocked, text, navigationLabels, onUserAction, onPreview, onSave }: DiscordMappingsEditorProperties): ReactElement {
  const [draftOriginGuildId] = useState(guildId);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>();
  const [preview, setPreview] = useState<DiscordMappingPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const draft = useDraft<DiscordRoleMappings>(server.mappings);
  const draftDirty = draft.dirty;
  const roles = server.roles;
  const rolePosition = new Map<string, number>(roles.map((role) => [role.id, role.position] as const));
  const canSaveForShownGuild = draftOriginGuildId === guildId;

  useEffect(() => {
    if (!draftDirty) draft.accept(server.mappings);
  }, [draft.accept, draftDirty, server.mappings]);

  const save = async (confirmed = false): Promise<string | null> => {
    onUserAction();
    if (!draft.dirty) return null;
    if (!canManage || pending || blocked) return text.saveError;
    if (!canSaveForShownGuild) return text.mappingServerChanged;
    setSaveError(undefined);
    setSaved(false);
    if (!confirmed) {
      setPreviewing(true);
      try {
        const nextPreview = await onPreview(draftOriginGuildId, draft.value);
        if (nextPreview.gain.count === 0 && nextPreview.lose.every(({ count }) => count === 0)) {
          return await save(true);
        }
        setPreview(nextPreview);
        return null;
      } catch {
        setSaveError(text.saveError);
        return text.saveError;
      } finally {
        setPreviewing(false);
      }
    }
    const result = await onSave(draftOriginGuildId, draft.value);
    if ("mappings" in result) {
      draft.accept(result.mappings);
      setSaved(true);
      return null;
    }
    if (result.fixedMessage !== true) setSaveError(result.error);
    return result.error;
  };

  const guard = useDraftGuard(draft.dirty, save, draft.reset);
  useEffect(() => registerDashboardNavigationGuard(guard.guardSwitch), [guard.guardSwitch]);

  const roleOptions = (rankType: keyof DiscordRoleMappings): Array<{ value: string; label: string; selectedLabel?: string }> => {
    const current = draft.value[rankType];
    const options: Array<{ value: string; label: string; selectedLabel?: string }> = [{ value: "", label: text.noRole }];
    for (const role of roles) {
      const tooHigh = server.botHighestRolePosition !== null && role.position >= server.botHighestRolePosition;
      options.push({
        value: role.id,
        label: `${tooHigh ? "⚠ " : ""}${role.name}`,
        ...(tooHigh ? { selectedLabel: `${role.name} ⚠` } : {}),
      });
    }
    if (current !== null && !rolePosition.has(current)) {
      const missingLabel = server.rolesAvailable ? text.deletedRole : text.roleUnavailable;
      options.push({ value: current, label: `${missingLabel} (${current})`, selectedLabel: `${missingLabel} (${current})` });
    }
    return options;
  };
  const roleIsTooHigh = (rankType: keyof DiscordRoleMappings): boolean => {
    const selected = draft.value[rankType];
    const position = selected === null ? undefined : rolePosition.get(selected);
    return position !== undefined && server.botHighestRolePosition !== null && position >= server.botHighestRolePosition;
  };

  return <Section title={text.mappingSection}>
    <div className="discord-server-panel__mapping-fields">
      {(["vip", "moderator"] as const).map((rankType) => {
        const roleTooHigh = roleIsTooHigh(rankType);
        return <div className="discord-server-panel__mapping-field" key={rankType}>
          <Select
            label={rankType === "vip" ? text.vipRole : text.moderatorRole}
            value={draft.value[rankType] ?? ""}
            onChange={(roleId) => {
              onUserAction();
              setSaved(false);
              setSaveError(undefined);
              draft.setValue((current) => ({ ...current, [rankType]: roleId === null || roleId.length === 0 ? null : roleId }));
            }}
            options={roleOptions(rankType)}
            placeholder={text.selectRole}
            disabled={!canManage || pending || blocked || previewing || !canSaveForShownGuild}
            compact
          />
          <div className="discord-server-panel__warning" role="status">{roleTooHigh ? text.roleTooHigh : " "}</div>
        </div>;
      })}
    </div>
    <p className="discord-server-panel__hint">{text.subscriberHint}</p>
    <SaveStatus
      persistent
      dirty={draft.dirty}
      pending={pending || previewing}
      saved={saved}
      {...(saveError === undefined ? {} : { error: saveError })}
      saveDisabled={!canManage || blocked || !canSaveForShownGuild}
      saveLabel={text.save}
      discardLabel={text.discard}
      savedLabel={text.saved}
      pendingLabel={text.save}
      onSave={() => { void save(); }}
      onDiscard={() => { onUserAction(); draft.reset(); setSaved(false); setSaveError(undefined); }}
    />
    <ConfirmDialog
      opened={guard.confirmOpen}
      title={navigationLabels.unsavedChangesTitle}
      description={navigationLabels.unsavedChangesDescription}
      confirmLabel={navigationLabels.discardAndSwitch}
      cancelLabel={navigationLabels.continueEditing}
      alternative={{ label: navigationLabels.saveAndSwitch, onClick: () => { void guard.saveAndSwitch(); } }}
      onConfirm={guard.discardAndSwitch}
      onCancel={guard.continueEditing}
      pending={guard.saving || pending}
      {...(guard.saveError === undefined ? {} : { error: guard.saveError })}
      danger
    />
    <ConfirmDialog
      opened={preview !== null}
      title={text.mappingPreviewTitle}
      description={preview === null ? text.mappingPreviewDescription : [
        text.mappingPreviewDescription,
        ...(preview.gain.count > 0 ? [previewLine(text, "mappingPreviewGain", preview.gain)] : []),
        ...preview.lose.filter(({ count }) => count > 0).map((entry) => previewLine(text, "mappingPreviewLose", entry)),
      ].join("\n")}
      confirmLabel={text.mappingPreviewConfirm}
      cancelLabel={text.cancel}
      pending={pending}
      onConfirm={() => { setPreview(null); void save(true); }}
      onCancel={() => { setPreview(null); }}
    />
  </Section>;
}

function DiscordChatHintSettings({
  channelId, server, canManage, pending, text,
}: {
  channelId: string;
  server: DiscordServerRead;
  canManage: boolean;
  pending: boolean;
  text: DiscordPanelText;
}): ReactElement {
  const hintQuery = useModuleQuery(channelId, "discord", "settings", (signal) => readDiscordChatHint(channelId, signal));
  const activeLanguage = text === discordCatalog.en ? "en" : "de";
  const currentSettings = useMemo(() => settingsForDraft(hintQuery.data?.settings, activeLanguage), [activeLanguage, hintQuery.data?.settings]);
  const settingsRevision = hintQuery.data?.revision ?? server.hintSettingsRevision;
  const queryClient = useDashboardQueryClient();
  const draft = useDraft<DiscordSettings>(currentSettings);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>();
  const disabled = !canManage || pending || server.teardown || server.disconnecting || hintQuery.data === undefined;

  useEffect(() => {
    if (!draft.dirty) draft.accept(currentSettings);
  }, [draft.accept, draft.dirty, currentSettings]);

  const save = async (): Promise<void> => {
    if (!draft.dirty || disabled) return;
    setSaved(false);
    setSaveError(undefined);
    const submitted = { ...currentSettings, chatHintEnabled: draft.value.chatHintEnabled };
    try {
      const result = await runModuleQueryWrite(
        queryClient,
        channelId,
        "discord",
        "settings",
        (revision) => saveDiscordSettings(channelId, submitted, revision ?? settingsRevision),
        {
          baselineRevision: settingsRevision,
          updateCache: (_current, savedSettings) => savedSettings,
        },
      );
      draft.accept(result.settings);
      setSaved(true);
      notify({ tone: "success", message: text.chatHintSaved });
    } catch {
      setSaveError(text.chatHintSaveError);
    }
  };

  return <Section title={text.chatHintSection}>
    <SwitchRow
      label={text.chatHintLabel}
      description={text.chatHintDescription}
      checked={draft.value.chatHintEnabled}
      disabled={disabled}
      pending={pending}
      onChange={(chatHintEnabled) => { setSaved(false); setSaveError(undefined); draft.setValue((current) => ({ ...current, chatHintEnabled })); }}
    />
    <SaveStatus
      persistent
      dirty={draft.dirty}
      pending={pending}
      saved={saved}
      {...(saveError === undefined ? {} : { error: saveError })}
      saveDisabled={disabled}
      saveLabel={text.save}
      discardLabel={text.discard}
      savedLabel={text.chatHintSaved}
      pendingLabel={text.save}
      onSave={() => { void save(); }}
      onDiscard={() => { draft.reset(); setSaved(false); setSaveError(undefined); }}
    />
  </Section>;
}

function DiscordAnnouncementSettings({
  channelId, server, canManage, pending, text, navigationLabels, onUserAction,
}: {
  channelId: string;
  server: DiscordServerRead;
  canManage: boolean;
  pending: boolean;
  text: DiscordPanelText;
  navigationLabels: NavigationLabels;
  onUserAction: () => void;
}): ReactElement {
  const activeLanguage = text === discordCatalog.en ? "en" : "de";
  const settingsQuery = useModuleQuery(channelId, "discord", "settings", (signal) => readDiscordChatHint(channelId, signal));
  const currentSettings = useMemo(() => settingsForDraft(settingsQuery.data?.settings, activeLanguage), [activeLanguage, settingsQuery.data?.settings]);
  const settingsRevision = settingsQuery.data?.revision ?? server.hintSettingsRevision;
  const queryClient = useDashboardQueryClient();
  const draft = useDraft<DiscordSettings>(currentSettings);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const connected = server.connection !== null && server.state !== "bot_removed";
  const savingBlocked = !canManage || pending || saving || server.teardown || server.disconnecting || settingsQuery.data === undefined;
  const controlsDisabled = savingBlocked || !connected;
  const toggleDisabled = savingBlocked || (!connected && !draft.value.announcementEnabled);
  const saveDisabled = savingBlocked || (!connected && draft.value.announcementEnabled);
  const variables = panelTemplateOptions("event", DISCORD_ANNOUNCEMENT_TEMPLATE_FIELDS.announcementText, [], activeLanguage);
  const previewValues: Readonly<Record<string, string>> = {
    title: text.announcementPreviewTitle,
    game: "Stardew Valley",
    "discord.channel_name": text.announcementPreviewChannel,
    "discord.stream_url": "https://twitch.tv/lanternharbor",
  };

  useEffect(() => {
    if (!draft.dirty) draft.accept(currentSettings);
  }, [currentSettings, draft.accept, draft.dirty]);

  const save = async (): Promise<string | null> => {
    onUserAction();
    if (!draft.dirty) return null;
    const parsed = discordSettingsSchema.safeParse(draft.value);
    if (!parsed.success) {
      setSaveError(text.announcementSaveError);
      return text.announcementSaveError;
    }
    if (parsed.data.announcementEnabled && parsed.data.announcementChannelId === null) {
      setSaveError(text.announcementChannelRequired);
      return text.announcementChannelRequired;
    }
    if (savingBlocked || (!connected && parsed.data.announcementEnabled)) return text.announcementSaveError;
    const submitted = {
      ...currentSettings,
      announcementEnabled: parsed.data.announcementEnabled,
      announcementChannelId: parsed.data.announcementChannelId,
      announcementPingRoleId: parsed.data.announcementPingRoleId,
      announcementText: parsed.data.announcementText,
    };
    setSaved(false);
    setSaveError(undefined);
    setSaving(true);
    try {
      const result = await runModuleQueryWrite(
        queryClient,
        channelId,
        "discord",
        "settings",
        (revision) => saveDiscordSettings(channelId, submitted, revision ?? settingsRevision),
        { baselineRevision: settingsRevision, updateCache: (_current, savedSettings) => savedSettings },
      );
      draft.accept(result.settings);
      setSaved(true);
      notify({ tone: "success", message: text.announcementSaved });
      return null;
    } catch (error: unknown) {
      const code = error instanceof Error ? error.message : "";
      setSaveError(code === "discord_announcement_channel_required" ? text.announcementChannelRequired : text.announcementSaveError);
      return code === "discord_announcement_channel_required" ? text.announcementChannelRequired : text.announcementSaveError;
    } finally {
      setSaving(false);
    }
  };

  const discard = (): void => {
    onUserAction();
    draft.reset();
    setSaved(false);
    setSaveError(undefined);
  };
  const guard = useDraftGuard(draft.dirty, save, discard);
  useEffect(() => registerDashboardNavigationGuard(guard.guardSwitch), [guard.guardSwitch]);
  const channels = server.channels;
  const channelOptions = [
    { value: "", label: text.selectAnnouncementChannel },
    ...channels.map((entry) => ({ value: entry.id, label: `${entry.name}${entry.type === 5 ? " · Announcement" : ""}` })),
  ];
  if (draft.value.announcementChannelId !== null && !channels.some(({ id }) => id === draft.value.announcementChannelId)) {
    channelOptions.push({ value: draft.value.announcementChannelId, label: `${text.deletedAnnouncementChannel} (${draft.value.announcementChannelId})` });
  }
  const roleOptions = [
    { value: "", label: text.noRole },
    ...server.roles.map((role) => ({ value: role.id, label: role.name })),
  ];
  if (draft.value.announcementPingRoleId !== null && !server.roles.some(({ id }) => id === draft.value.announcementPingRoleId)) {
    roleOptions.push({ value: draft.value.announcementPingRoleId, label: `${text.deletedRole} (${draft.value.announcementPingRoleId})` });
  }
  const selectedPingRoleName = server.roles.find(({ id }) => id === draft.value.announcementPingRoleId)?.name;
  const statusQuery = useModuleQuery(channelId, "discord", "announcement-status", (signal) => request<{
    status: DiscordServerRead["announcementStatus"];
  }>(channelId, "server/announcement-status", "GET", undefined, signal), {
    refetchInterval: currentSettings.announcementEnabled ? 15_000 : false,
  });
  const announcementStatus = statusQuery.data === undefined ? server.announcementStatus : statusQuery.data.status;
  const latest = announcementStatus?.latest;
  const statusText = latest?.status === "uncertain" ? text.announcementStatusUncertain
    : latest?.status === "failed"
      ? latest.reason === "permissions_missing" ? text.announcementStatusPermissions
        : latest.reason === "channel_missing" ? text.announcementStatusChannel
          : latest.reason === "role_missing" ? text.announcementStatusRole : text.announcementStatusFailed
      : latest?.status === "retrying" ? text.announcementStatusRetrying
        : latest?.status === "sending" ? text.announcementStatusSending
          : latest?.status === "sent" ? text.announcementStatusSent
            : latest?.reason === "cooldown" ? text.announcementStatusCooldown
              : latest?.reason === "settings_changed" ? text.announcementStatusSettingsChanged : text.announcementStatusIdle;
  const statusState: "error" | "warn" | "ok" | "off" = latest?.status === "failed" || latest?.status === "uncertain" ? "error" : latest?.status === "retrying" ? "warn"
    : latest?.status === "sent" ? "ok" : "off";
  const preview = (template: string): string => {
    const rendered = template.replace(/\{([^{}]+)\}/gu, (_match, name: string) => previewValues[name] ?? "");
    return selectedPingRoleName === undefined ? rendered : `@${selectedPingRoleName} ${rendered}`;
  };

  return <Section title={text.announcementSection} className="discord-announcement">
    <SwitchRow
      label={text.announcementEnabled}
      description={text.announcementDescription}
      checked={draft.value.announcementEnabled}
      disabled={toggleDisabled}
      pending={pending || saving}
      onChange={(announcementEnabled) => {
        onUserAction();
        setSaved(false);
        setSaveError(undefined);
        draft.setValue((current) => ({ ...current, announcementEnabled }));
      }}
    />
    <div className="discord-announcement__fields">
      <Select
        label={text.announcementChannel}
        value={draft.value.announcementChannelId ?? ""}
        onChange={(value) => {
          onUserAction();
          setSaved(false);
          setSaveError(undefined);
          draft.setValue((current) => ({ ...current, announcementChannelId: value }));
        }}
        options={channelOptions}
        placeholder={text.selectAnnouncementChannel}
        disabled={controlsDisabled || !server.channelsAvailable}
        compact
        searchable
      />
      <Select
        label={text.announcementPingRole}
        value={draft.value.announcementPingRoleId ?? ""}
        onChange={(value) => {
          onUserAction();
          setSaved(false);
          setSaveError(undefined);
          draft.setValue((current) => ({ ...current, announcementPingRoleId: value }));
        }}
        options={roleOptions}
        placeholder={text.selectRole}
        disabled={controlsDisabled || !server.rolesAvailable}
        compact
        searchable
      />
    </div>
    {!server.channelsAvailable && connected
      ? <p className="discord-server-panel__warning discord-announcement__warning" role="status">{text.announcementChannelsUnavailable}</p>
      : <p className="discord-server-panel__warning discord-announcement__warning" aria-hidden="true">{" "}</p>}
    <TemplateTextField
      label={text.announcementText}
      hint={text.announcementTextHint}
      value={draft.value.announcementText}
      onChange={(announcementText) => {
        onUserAction();
        setSaved(false);
        setSaveError(undefined);
        draft.setValue((current) => ({ ...current, announcementText }));
      }}
      maxLength={2000}
      variables={variables}
      preview={preview}
      previewLabel={text.announcementPreview}
      previewSpeaker={text.announcementPreviewSpeaker}
      previewEmptyText={text.announcementPreviewEmpty}
      messages={text.announcementTemplateMessages}
      minRows={3}
      disabled={controlsDisabled}
      required={draft.value.announcementEnabled}
    />
    <div className="discord-announcement__status" role="status" aria-live="polite">
      <StatusLed state={statusState} label={text.announcementSection} dotOnly />
      <span>{statusText}</span>
    </div>
    <SaveStatus
      persistent
      dirty={draft.dirty}
      pending={pending || saving}
      saved={saved}
      {...(saveError === undefined ? {} : { error: saveError })}
      saveDisabled={saveDisabled}
      saveLabel={text.save}
      discardLabel={text.discard}
      savedLabel={text.announcementSaved}
      pendingLabel={text.save}
      onSave={() => { void save(); }}
      onDiscard={discard}
    />
    <ConfirmDialog
      opened={guard.confirmOpen}
      title={navigationLabels.unsavedChangesTitle}
      description={navigationLabels.unsavedChangesDescription}
      confirmLabel={navigationLabels.discardAndSwitch}
      cancelLabel={navigationLabels.continueEditing}
      alternative={{ label: navigationLabels.saveAndSwitch, onClick: () => { void guard.saveAndSwitch(); } }}
      onConfirm={guard.discardAndSwitch}
      onCancel={guard.continueEditing}
      pending={guard.saving || pending}
      {...(guard.saveError === undefined ? {} : { error: guard.saveError })}
      danger
    />
  </Section>;
}

function DiscordInfoChannelLink({ text }: { text: DiscordPanelText }): ReactElement {
  const [copied, setCopied] = useState(false);
  const link = new URL("/discord/link", window.location.origin).toString();
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return <Section title={text.linkForInfoChannel}>
    <p className="discord-server-panel__hint">{text.linkForInfoChannelDescription}</p>
    <div className="discord-server-panel__info-link">
      <code>{link}</code>
      <Button variant="secondary" icon="copy" onClick={() => { void copy(); }}>{copied ? text.copiedLink : text.copyLink}</Button>
    </div>
  </Section>;
}

function DiscordServerPanel({ channelId, language = "de", canManage = false }: ModulePanelProperties): ReactElement {
  const activeLanguage = language === "en" ? "en" : "de";
  const text = discordCatalog[activeLanguage];
  const queryClient = useDashboardQueryClient();
  const query = useModuleQuery<DiscordServerRead>(channelId, "discord", "server", (signal) => readDiscordServer(channelId, signal), {
    refetchInterval: (current) => current.state.data?.disconnecting === true || current.state.data?.teardown === true ? 1_000 : false,
  });
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [disconnectTarget, setDisconnectTarget] = useState<{ guildId: string; connectedAt: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [conflictReload, setConflictReload] = useState<ConflictReloadState>({ status: "idle" });
  const [callbackResult] = useState(() => readCallbackResult(channelId));
  const navigationLabels = dashboardTexts(activeLanguage).module;
  const callbackMessages: Record<string, string> = {
    "already-connected": text.alreadyConnected,
    connected: text.serverConnected,
    error: text.callbackError,
    unavailable: text.serverNotAvailable,
    disconnected: text.disconnectSuccess,
    "server-changed": text.mappingServerChanged,
  };
  const callbackMessage = callbackResult === null ? null : callbackMessages[callbackResult.state] ?? null;
  const [feedback, setFeedback] = useState<PanelFeedback | null>(() => callbackMessage === null
    ? null
    : { source: "callback", message: callbackMessage });

  useEffect(() => consumeCallbackResult(callbackResult), [callbackResult]);

  const dismissCallbackFeedback = (): void => {
    setFeedback((current) => current?.source === "callback" ? null : current);
  };

  const reloadConflictStatus = async (kind: ConflictKind): Promise<void> => {
    setConflictReload({ status: "loading" });
    setFeedback({ source: "local", message: text.mappingStatusReloading });
    setPending(true);
    try {
      await refetchModuleQueryData<DiscordServerRead>(queryClient, channelId, "discord", "server");
      setConflictReload({ status: "idle" });
      setFeedback({
        source: "local",
        message: kind === "disconnected" ? text.mappingServerDisconnected : text.mappingServerChanged,
      });
    } catch {
      setConflictReload({ status: "failed", kind });
      setFeedback({ source: "reload-failed", message: text.mappingStatusReloadFailed });
    } finally {
      setPending(false);
    }
  };

  const refresh = async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: ["channel", channelId, "module", "discord"] });
  };

  async function saveMappings(originGuildId: string, mappings: DiscordRoleMappings): Promise<MappingSaveResult> {
    const shownGuildId = query.data?.connection?.guildId;
    if (!canManage || pending) return { error: text.saveError };
    if (originGuildId !== shownGuildId) {
      const message = shownGuildId === undefined ? text.mappingServerDisconnected : text.mappingServerChanged;
      setFeedback({ source: "local", message });
      return { error: message, fixedMessage: true };
    }
    setPending(true);
    setFeedback(null);
    try {
      const saved = await saveDiscordMappings(channelId, originGuildId, mappings);
      await refresh();
      notify({ tone: "success", message: text.saved });
      return { mappings: saved.mappings };
    } catch (error: unknown) {
      if (error instanceof Error && (error.message === "discord_server_changed" || error.message === "discord_server_not_connected")) {
        const kind: ConflictKind = error.message === "discord_server_not_connected" ? "disconnected" : "changed";
        await reloadConflictStatus(kind);
        const message = kind === "disconnected" ? text.mappingServerDisconnected : text.mappingServerChanged;
        return { error: message, fixedMessage: true };
      }
      return { error: text.saveError };
    } finally {
      setPending(false);
    }
  }

  const previewMappings = async (originGuildId: string, mappings: DiscordRoleMappings): Promise<DiscordMappingPreview> =>
    await previewDiscordMappings(channelId, originGuildId, mappings);

  const connect = async (): Promise<void> => {
    dismissCallbackFeedback();
    setPending(true);
    try {
      const result = await request<{ authorizationUrl: string }>(channelId, "server/oauth/start", "POST");
      window.location.assign(result.authorizationUrl);
    } catch {
      notify({ tone: "error", message: text.connectError });
      setPending(false);
    }
  };

  const disconnect = async (): Promise<void> => {
    if (pending) return;
    if (disconnectTarget === null) return;
    dismissCallbackFeedback();
    setPending(true);
    try {
      const result = await request<{ disconnecting?: boolean; remaining?: number } | undefined>(
        channelId,
        "server/disconnect",
        "POST",
        disconnectTarget,
      );
      setDisconnectOpen(false);
      setDisconnectTarget(null);
      setFeedback(result?.disconnecting === true ? null : { source: "local", message: text.disconnectSuccess });
      await refresh();
    } catch (error: unknown) {
      if (error instanceof Error && (error.message === "discord_server_changed" || error.message === "discord_server_not_connected")) {
        setDisconnectOpen(false);
        setDisconnectTarget(null);
        await reloadConflictStatus(error.message === "discord_server_not_connected" ? "disconnected" : "changed");
      } else notify({ tone: "error", message: text.disconnectError });
    } finally {
      setPending(false);
    }
  };

  const server = query.data;
  const state = server?.state ?? (query.isError ? "could_not_check" : "not_available");
  const serverActionsDisabled = !canManage || pending || conflictReload.status !== "idle" ||
    server?.teardown === true || server?.disconnecting === true;
  const lifecycleMessage = server === undefined ? null
    : server.teardown ? text.teardownStatus.replace("{count}", String(server.teardownRemaining))
      : server.disconnecting ? text.disconnectingStatus.replace("{count}", String(server.teardownRemaining))
        : server.locked || server.globalTokenLocked ? text.lockedStatus : null;

  if (query.data === undefined && query.isLoading) {
    return <div className="module-stack discord-server-panel"><Section title={text.serverSection}><div className="discord-server-panel__reserved"><span aria-hidden="true">{" "}</span></div></Section></div>;
  }

  return <div className="module-stack discord-server-panel">
    <Section title={text.serverSection}>
      <DiscordServerStatus state={state} language={activeLanguage} />
      <div className="discord-server-panel__message" role="status" aria-live="polite">
        {lifecycleMessage ?? feedback?.message ?? " "}
        {feedback?.source === "reload-failed" && conflictReload.status === "failed"
          ? <button
            type="button"
            className="discord-server-panel__retry"
            disabled={pending}
            onClick={() => { void reloadConflictStatus(conflictReload.kind); }}
          >{text.retry}</button>
          : null}
      </div>
      {server === undefined || !server.configured ? null : server.connection === null
        ? <div className="discord-server-panel__actions">
          <Button variant="primary" icon="link" disabled={serverActionsDisabled} onClick={() => { void connect(); }}>{text.connectServer}</Button>
        </div>
        : <>
          <div className="discord-server-panel__guild">
            <Icon name="shield-check" size={20} />
            <span>{server.guildName ?? server.connection.guildId}</span>
          </div>
          <div className="discord-server-panel__actions">
            <Button variant="secondary" disabled={serverActionsDisabled} onClick={() => {
              const connection = server.connection;
              if (connection === null) return;
              dismissCallbackFeedback();
              setDisconnectTarget({ guildId: connection.guildId, connectedAt: connection.connectedAt });
              setDisconnectOpen(true);
            }}>{text.disconnectServer}</Button>
          </div>
        </>}
    </Section>

    {conflictReload.status === "idle" && server !== undefined && server.configured && server.connection !== null
      ? <DiscordMappingsEditor
        key={server.connection.guildId}
        guildId={server.connection.guildId}
        server={server}
        canManage={canManage}
        pending={pending}
        blocked={server.teardown || server.disconnecting}
        text={text}
        navigationLabels={navigationLabels}
        onUserAction={dismissCallbackFeedback}
        onPreview={previewMappings}
        onSave={saveMappings}
      />
      : null}

    {server !== undefined
      ? <DiscordAnnouncementSettings
        channelId={channelId}
        server={server}
        canManage={canManage}
        pending={pending}
        text={text}
        navigationLabels={navigationLabels}
        onUserAction={dismissCallbackFeedback}
      />
      : null}

    {server !== undefined && server.configured
      ? <DiscordChatHintSettings channelId={channelId} server={server} canManage={canManage} pending={pending} text={text} />
      : null}
    <DiscordInfoChannelLink text={text} />

    <ConfirmDialog
      opened={disconnectOpen}
      title={text.disconnectConfirmTitle}
      description={text.disconnectConfirmDescription}
      confirmLabel={text.disconnectConfirm}
      cancelLabel={text.cancel}
      danger
      pending={pending || conflictReload.status !== "idle"}
      onConfirm={() => { void disconnect(); }}
      onCancel={() => { setDisconnectOpen(false); setDisconnectTarget(null); }}
    />
  </div>;
}

export default DiscordServerPanel;
