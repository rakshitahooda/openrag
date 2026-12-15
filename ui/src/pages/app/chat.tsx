import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Database,
  FileText,
  FolderOpen,
  Globe,
  Lock,
  PanelLeft,
  Pencil,
  RotateCcw,
  Search,
  Cpu,
  SlidersHorizontal,
  SquarePen,
  Square,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Markdown } from "@/components/chat/markdown";
import { ErrorNote, SourcePanel, errorMessage } from "@/components/chat/source-panel";
import { ApiError } from "@/lib/api/client";
import {
  ALL_PARTITIONS_MODEL,
  DEFAULT_CHAT_SETTINGS,
  PARTITION_PREFIX,
  normalizeChatSettings,
  listChatModels,
  partitionOfModel,
  sourceLabel,
  streamChatCompletion,
  type ChatSettings,
  type ChatSource,
  type ChatTurn,
} from "@/lib/api/chat";
import { listModelEndpoints } from "@/lib/api/models";
import { getPartitionConfig } from "@/lib/api/partitions";
import { listWorkspaces } from "@/lib/api/workspaces";
import { useAuth } from "@/lib/auth";
import {
  MAX_CONVERSATIONS,
  NO_WORKSPACE,
  chatHistoryEpoch,
  groupByDate,
  historyKey,
  historyOf,
  loadConversations,
  mergeConversations,
  newId,
  sameSyncBase,
  saveConversations,
  syncBaseOf,
  titleFrom,
  type ChatMessage,
  type Conversation,
  type SyncBase,
} from "@/lib/chat-history";
import { cn } from "@/lib/utils";

const SETTINGS_KEY = "openrag_chat_v2.settings";
const SOURCE_WIDTH_KEY = "openrag_chat_v2.source_width";
const AVATAR_SRC = `${import.meta.env.BASE_URL}logo-openrag-crimson.svg`;
const SOURCES_SHOWN = 6;

interface WorkspaceOption {
  value: string;
  label: string;
  partition: string;
  workspaceId: string;
}

function workspaceValue(partition: string, workspaceId: string): string {
  return JSON.stringify([partition, workspaceId]);
}

function scopeName(model: string): string {
  return model === ALL_PARTITIONS_MODEL ? "All partitions" : partitionOfModel(model);
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function useWorkspaceOptions(model: string, models: string[]) {
  const partitions = useMemo(() => {
    if (!model) return [];
    if (model === ALL_PARTITIONS_MODEL) {
      return models.filter((m) => m !== ALL_PARTITIONS_MODEL).map(partitionOfModel);
    }
    return [partitionOfModel(model)];
  }, [model, models]);

  return useQuery({
    queryKey: ["chat-v2", "workspaces", partitions],
    enabled: partitions.length > 0,
    staleTime: 60_000,
    queryFn: async () => {
      const results = await Promise.allSettled(partitions.map((p) => listWorkspaces(p)));
      const options: WorkspaceOption[] = [];
      const failed: string[] = [];
      results.forEach((result, index) => {
        const partition = partitions[index];
        if (result.status === "rejected") {
          // A partition named before names were restricted can't hold workspaces: its routes answer 400.
          if (!(result.reason instanceof ApiError && result.reason.status === 400)) failed.push(partition);
          return;
        }
        for (const ws of result.value.workspaces ?? []) {
          if (!ws?.workspace_id) continue;
          const name = (ws.display_name ?? "").replace(/\s+/g, " ").trim() || ws.workspace_id;
          options.push({
            value: workspaceValue(partition, ws.workspace_id),
            label: model === ALL_PARTITIONS_MODEL ? `${name} — ${partition}` : name,
            partition,
            workspaceId: ws.workspace_id,
          });
        }
      });
      options.sort((a, b) => a.label.localeCompare(b.label));
      return { options, failed };
    },
  });
}

function loadSettings(): ChatSettings {
  try {
    return normalizeChatSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null"));
  } catch {
    return DEFAULT_CHAT_SETTINGS;
  }
}

function loadSourceWidth(): number | null {
  try {
    const n = Number(localStorage.getItem(SOURCE_WIDTH_KEY));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Remember a preference; when storage is full or blocked it only lasts this visit. */
function persist(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Kept in memory only.
  }
}

interface AnsweringLlm {
  /** Endpoint (preset) name. */
  name: string;
  /** Model served behind it; null when unknown (endpoints are admin-only). */
  model: string | null;
  detail: string;
  /** Not resolved: nothing to record on the answer. */
  unknown?: boolean;
}

/**
 * The LLM endpoint the server will answer with, resolved as ChatService does:
 * the partition's own `chat_llm` when the request names one partition that
 * sets it, else the default endpoint. Endpoint names are admin-only: others
 * see "Default LLM" for the default.
 */
function useAnsweringLlm(model: string, workspacePartition: string | null, isAdmin: boolean): AnsweringLlm | null {
  const partition = workspacePartition ?? (model && model !== ALL_PARTITIONS_MODEL ? partitionOfModel(model) : null);
  const configQuery = useQuery({
    queryKey: ["chat-v2", "partition-config", partition],
    enabled: !!partition,
    staleTime: 60_000,
    retry: false,
    queryFn: () => getPartitionConfig(partition!),
  });
  const endpointsQuery = useQuery({
    queryKey: ["chat-v2", "llm-endpoints"],
    enabled: isAdmin,
    staleTime: 60_000,
    retry: false,
    queryFn: () => listModelEndpoints("llm"),
  });
  if (!model || (partition && configQuery.isLoading)) return null;
  // Unreadable partition config: its chat_llm may name another endpoint, so don't claim the default.
  if (partition && configQuery.isError)
    return { name: "Unknown LLM", model: null, detail: `Could not read the LLM endpoint of partition ${partition}`, unknown: true };
  // The cache outlives a sign-out: an admin's endpoints must not reach the next, non-admin user.
  const endpoints = isAdmin ? (endpointsQuery.data ?? []) : [];
  const named = configQuery.data?.chat_llm ?? null;
  const endpoint = named ? endpoints.find((e) => e.name === named) : endpoints.find((e) => e.is_default);
  const served = endpoint?.model_name || null;
  if (named) return { name: named, model: served, detail: `LLM endpoint set on partition ${partition}` };
  if (endpoint) return { name: endpoint.name, model: served, detail: "Default LLM endpoint" };
  return { name: "Default LLM", model: null, detail: "The default LLM endpoint answers" };
}

export default function ChatPage() {
  const { user, isAdmin } = useAuth();
  const storageKey = historyKey(user?.id);
  // Keyed by user: a different user never sees, or overwrites, another's history.
  return <ChatView key={storageKey} storageKey={storageKey} userName={user?.display_name ?? null} isAdmin={isAdmin} />;
}

function ChatView({ storageKey, userName, isAdmin }: { storageKey: string; userName: string | null; isAdmin: boolean }) {
  const [initialConversations] = useState<Conversation[]>(() => loadConversations(localStorage, storageKey));
  const [conversations, setConversations] = useState<Conversation[]>(initialConversations);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draftModel, setDraftModel] = useState("");
  const [draftWorkspace, setDraftWorkspace] = useState(NO_WORKSPACE);
  const [input, setInput] = useState("");
  const [openSource, setOpenSource] = useState<{ messageId: string; index: number } | null>(null);
  const [editing, setEditing] = useState<{ messageId: string; text: string } | null>(null);
  const [search, setSearch] = useState("");
  const isWide = useMediaQuery("(min-width: 1024px)");
  // Room for the chat list, the conversation and an open source side by side.
  const roomy = useMediaQuery("(min-width: 1800px)");
  // Open on every visit where it fits beside the conversation; on a narrow screen it would cover it.
  const [historyOpen, setHistoryOpen] = useState(() => window.matchMedia("(min-width: 1024px)").matches);
  const [atBottom, setAtBottom] = useState(true);
  const [settings, setSettings] = useState<ChatSettings>(loadSettings);
  const [sourceWidth, setSourceWidth] = useState<number | null>(loadSourceWidth);

  const controllers = useRef(new Map<string, AbortController>());
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(conversations);
  latest.current = conversations;
  // Signing out clears the history while this page is still mounted: never write it back.
  const epoch = useRef(chatHistoryEpoch());
  const canSave = () => chatHistoryEpoch() === epoch.current;
  // What this tab last read from or wrote to storage; built on first use.
  const synced = useRef<SyncBase | null>(null);

  /**
   * Merge this tab's chats with the ones other tabs saved meanwhile, show the
   * result and, with `write`, save it. A tab with nothing new writes nothing.
   */
  const sync = useEffectEvent((write: boolean) => {
    if (!canSave()) return;
    const base = (synced.current ??= syncBaseOf(initialConversations));
    const stored = loadConversations(localStorage, storageKey);
    const merged = mergeConversations(stored, latest.current, base, new Set(controllers.current.keys()));
    const mergedBase = syncBaseOf(merged);
    if (write && !sameSyncBase(mergedBase, syncBaseOf(stored))) saveConversations(localStorage, storageKey, merged);
    synced.current = mergedBase;
    if (!sameSyncBase(mergedBase, syncBaseOf(latest.current))) {
      latest.current = merged;
      setConversations(merged);
    }
  });

  const active = conversations.find((c) => c.id === activeId) ?? null;
  const messages = useMemo(() => active?.messages ?? [], [active]);
  const model = active?.model ?? draftModel;
  const workspace = active?.workspace ?? draftWorkspace;
  // As in Chainlit, the scope is fixed once the conversation starts.
  const locked = !!active;

  const modelsQuery = useQuery({ queryKey: ["chat-v2", "models"], queryFn: listChatModels, staleTime: 60_000 });
  const models = useMemo(() => modelsQuery.data ?? [], [modelsQuery.data]);
  const workspacesQuery = useWorkspaceOptions(model, models);
  const workspaceOptions = workspacesQuery.data?.options ?? [];
  const selectedWorkspace = workspaceOptions.find((o) => o.value === workspace) ?? null;
  const streaming = messages.some((m) => m.status === "streaming");
  const answeringLlm = useAnsweringLlm(model, selectedWorkspace?.partition ?? null, isAdmin);

  // Default a new chat to all partitions, as Chainlit's default profile does.
  useEffect(() => {
    if (!models.length) return;
    if (!draftModel || !models.includes(draftModel)) {
      setDraftModel(models.includes(ALL_PARTITIONS_MODEL) ? ALL_PARTITIONS_MODEL : models[0]);
    }
  }, [models, draftModel]);

  // Save shortly after the last change: streaming changes the history on every token.
  useEffect(() => {
    const timer = window.setTimeout(() => sync(true), 400);
    return () => window.clearTimeout(timer);
  }, [storageKey, conversations]);

  useEffect(() => {
    const running = controllers.current;
    return () => {
      for (const controller of running.values()) controller.abort();
      sync(true);
    };
  }, [storageKey]);

  // Another tab saved chats: show them. Signed out in another tab: drop the chats this tab holds.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (canSave()) {
        if (event.key === storageKey) sync(false);
        return;
      }
      for (const controller of controllers.current.values()) controller.abort();
      setConversations([]);
      setActiveId(null);
      setOpenSource(null);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storageKey]);

  useEffect(() => persist(SETTINGS_KEY, JSON.stringify(settings)), [settings]);

  useEffect(() => persist(SOURCE_WIDTH_KEY, sourceWidth === null ? null : String(sourceWidth)), [sourceWidth]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  useEffect(() => {
    stickToBottom.current = true;
    setAtBottom(true);
    setOpenSource(null);
    setEditing(null);
  }, [activeId]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stickToBottom.current = bottom;
    setAtBottom(bottom);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const patchMessage = useCallback(
    (conversationId: string, messageId: string, patch: (m: ChatMessage) => Partial<ChatMessage>) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id !== conversationId
            ? c
            : { ...c, messages: c.messages.map((m) => (m.id === messageId ? { ...m, ...patch(m) } : m)) },
        ),
      );
    },
    [],
  );

  const newChat = useCallback(() => {
    setActiveId(null);
    setInput("");
    // A new chat starts on the default scope, not the last chat's.
    setDraftModel(models.includes(ALL_PARTITIONS_MODEL) ? ALL_PARTITIONS_MODEL : (models[0] ?? ""));
    setDraftWorkspace(NO_WORKSPACE);
    if (!isWide) setHistoryOpen(false);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }, [isWide, models]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        newChat();
      } else if (event.key === "Escape" && openSource) {
        setOpenSource(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newChat, openSource]);

  /** Ask `raw`; with `fromIndex`, replace the conversation from that message on (edit, regenerate). */
  const submit = async (raw: string, fromIndex?: number) => {
    const text = raw.trim();
    if (!text || streaming || !model) return;
    if (workspace !== NO_WORKSPACE && !selectedWorkspace) {
      toast.error("The selected workspace is no longer available. Start a new chat.");
      return;
    }

    const prior = fromIndex === undefined ? messages : messages.slice(0, fromIndex);
    const history: ChatTurn[] = historyOf(prior);
    const userMessage: ChatMessage = { id: newId(), role: "user", content: text };
    // A workspace id is unique only within its partition: query that partition.
    const effectiveModel = selectedWorkspace ? `${PARTITION_PREFIX}${selectedWorkspace.partition}` : model;
    const answer: ChatMessage = {
      id: newId(),
      role: "assistant",
      content: "",
      status: "streaming",
      model: effectiveModel,
      llm: answeringLlm?.unknown ? undefined : answeringLlm?.name,
      llmModel: answeringLlm?.model ?? undefined,
    };
    const now = Date.now();
    let conversationId = active?.id;
    if (!conversationId) {
      conversationId = newId();
      const conversation: Conversation = {
        id: conversationId,
        title: titleFrom(text),
        model,
        workspace,
        messages: [userMessage, answer],
        createdAt: now,
        updatedAt: now,
      };
      setConversations((prev) => [conversation, ...prev]);
      setActiveId(conversationId);
    } else {
      const id = conversationId;
      setConversations((prev) =>
        prev.map((c) =>
          c.id === id
            ? {
                ...c,
                title: fromIndex === 0 ? titleFrom(text) : c.title,
                messages: [...prior, userMessage, answer],
                updatedAt: now,
              }
            : c,
        ),
      );
    }
    if (fromIndex === undefined) setInput("");
    setEditing(null);
    stickToBottom.current = true;

    const controller = new AbortController();
    controllers.current.set(conversationId, controller);
    const id = conversationId;
    try {
      const result = await streamChatCompletion(
        {
          model: effectiveModel,
          messages: [...history, { role: "user", content: text }],
          workspace: selectedWorkspace?.workspaceId,
          settings,
        },
        (token) => patchMessage(id, answer.id, (m) => ({ content: m.content + token })),
        controller.signal,
      );
      patchMessage(id, answer.id, () => ({
        content: result.content,
        sources: result.sources,
        status: "done",
        truncated: result.truncated || undefined,
      }));
    } catch (error) {
      if (controller.signal.aborted) patchMessage(id, answer.id, () => ({ status: "stopped" }));
      else patchMessage(id, answer.id, () => ({ status: "error", error: errorMessage(error) }));
    } finally {
      if (controllers.current.get(id) === controller) controllers.current.delete(id);
      inputRef.current?.focus();
    }
  };

  const stop = () => {
    if (active) controllers.current.get(active.id)?.abort();
  };

  const regenerate = (answerIndex: number) => {
    const question = messages[answerIndex - 1];
    if (question?.role === "user") void submit(question.content, answerIndex - 1);
  };

  const deleteConversation = (conversation: Conversation) => {
    controllers.current.get(conversation.id)?.abort();
    setConversations((prev) => prev.filter((c) => c.id !== conversation.id));
    if (conversation.id === activeId) setActiveId(null);
    const restored: Conversation = {
      ...conversation,
      messages: conversation.messages.map((m) => (m.status === "streaming" ? { ...m, status: "stopped" } : m)),
    };
    toast("Chat deleted", {
      action: { label: "Undo", onClick: () => setConversations((prev) => [restored, ...prev.filter((c) => c.id !== restored.id)]) },
    });
  };

  const selectConversation = (id: string) => {
    setActiveId(id);
    if (!isWide) setHistoryOpen(false);
  };

  const activeSource = useMemo(() => {
    if (!openSource) return null;
    const message = messages.find((m) => m.id === openSource.messageId);
    const source = message?.sources?.[openSource.index];
    return source ? { source, index: openSource.index } : null;
  }, [openSource, messages]);

  const scopeDescription = selectedWorkspace
    ? `Answers come only from the workspace "${selectedWorkspace.label}" in ${selectedWorkspace.partition}.`
    : model === ALL_PARTITIONS_MODEL
      ? "Answers come from all the partitions you can access."
      : model
        ? `Answers come only from the partition ${partitionOfModel(model)}.`
        : "";

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter(
      (c) => c.title.toLowerCase().includes(q) || c.messages.some((m) => m.content.toLowerCase().includes(q)),
    );
  }, [conversations, search]);
  const groups = useMemo(() => groupByDate(filtered), [filtered]);
  const busyIds = useMemo(
    () => new Set(conversations.filter((c) => c.messages.some((m) => m.status === "streaming")).map((c) => c.id)),
    [conversations],
  );

  const firstName = (userName ?? "").trim().split(/\s+/)[0];
  const lastAnswerIndex = messages.length - 1;

  const composer = (
    <Composer
      inputRef={inputRef}
      value={input}
      onChange={setInput}
      onSubmit={() => void submit(input)}
      onStop={stop}
      streaming={streaming}
      disabled={!model}
      settings={settings}
      onSettingsChange={setSettings}
      llm={answeringLlm}
    />
  );

  const showHistory = historyOpen && (roomy || !activeSource);

  return (
    <TooltipProvider delayDuration={300}>
      <div className="relative -m-6 flex h-[calc(100svh-3.5rem)] min-h-[480px] overflow-hidden bg-background">
        {/* Conversation history */}
        {showHistory && (
          <>
            {!isWide && (
              <button
                type="button"
                aria-label="Close chat list"
                className="absolute inset-0 z-30 bg-black/20"
                onClick={() => setHistoryOpen(false)}
              />
            )}
            <aside
              className={cn(
                "flex w-[264px] shrink-0 flex-col border-r bg-muted/40",
                !isWide && "absolute inset-y-0 left-0 z-40 bg-card shadow-xl",
              )}
            >
              <div className="flex h-12 shrink-0 items-center gap-1 px-2">
                <IconButton label="Close chat list" onClick={() => setHistoryOpen(false)}>
                  <PanelLeft className="h-[18px] w-[18px]" />
                </IconButton>
                <div className="flex-1" />
                <IconButton label="New chat (Ctrl+Shift+O)" onClick={newChat}>
                  <SquarePen className="h-[18px] w-[18px]" />
                </IconButton>
              </div>
              <div className="px-3 pb-2">
                <button
                  type="button"
                  onClick={newChat}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm font-medium transition-colors hover:bg-muted"
                >
                  <img src={AVATAR_SRC} alt="" className="h-6 w-6 rounded-full" />
                  New chat
                </button>
                <div className="relative mt-1.5">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search chats"
                    aria-label="Search chats"
                    className="h-8 w-full rounded-lg bg-transparent pl-8 pr-2 text-sm outline-none transition-colors placeholder:text-muted-foreground/80 hover:bg-muted/70 focus:bg-card focus:ring-1 focus:ring-border"
                  />
                </div>
              </div>
              <nav className="min-h-0 flex-1 overflow-y-auto px-3 pb-3" aria-label="Chats">
                {groups.length === 0 && (
                  <p className="px-2.5 py-6 text-center text-xs text-muted-foreground">
                    {search ? "No chat matches your search." : "Your chats will appear here."}
                  </p>
                )}
                {groups.map((group) => (
                  <div key={group.label} className="mt-3 first:mt-1">
                    <div className="px-2.5 pb-1 text-[11px] font-medium text-muted-foreground">{group.label}</div>
                    {group.items.map((c) => (
                      <div key={c.id} className="group/item relative">
                        <button
                          type="button"
                          onClick={() => selectConversation(c.id)}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 pr-8 text-left text-sm transition-colors",
                            c.id === activeId ? "bg-muted font-medium text-foreground" : "text-foreground/80 hover:bg-muted/70",
                          )}
                          title={c.title}
                        >
                          <span className="truncate">{c.title}</span>
                          {busyIds.has(c.id) && (
                            <span className="ml-auto h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary" aria-label="Answering" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteConversation(c)}
                          aria-label={`Delete chat ${c.title}`}
                          className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 transition hover:bg-background hover:text-destructive focus:opacity-100 group-hover/item:opacity-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                ))}
              </nav>
              <div className="shrink-0 p-3">
                <div
                  role="note"
                  className="flex gap-2.5 rounded-xl border border-amber-300/70 bg-amber-50 px-3 py-2.5 text-xs leading-5 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
                >
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <p>
                    <span className="font-semibold">Chats are not kept forever.</span> They are stored only in this
                    browser: the {MAX_CONVERSATIONS} most recent, deleted when you sign out.
                  </p>
                </div>
              </div>
            </aside>
          </>
        )}

        {/* Main column */}
        <div className="relative flex min-w-0 flex-1 flex-col">
          <div className="flex h-12 shrink-0 items-center gap-1 px-2">
            {!showHistory && (
              <>
                <IconButton
                  label="Open chat list"
                  onClick={() => {
                    setHistoryOpen(true);
                    if (!roomy) setOpenSource(null);
                  }}
                >
                  <PanelLeft className="h-[18px] w-[18px]" />
                </IconButton>
                <IconButton label="New chat (Ctrl+Shift+O)" onClick={newChat}>
                  <SquarePen className="h-[18px] w-[18px]" />
                </IconButton>
              </>
            )}
            <ScopePicker
              locked={locked}
              model={model}
              models={models}
              loading={modelsQuery.isLoading}
              onModelChange={(m) => {
                setDraftModel(m);
                setDraftWorkspace(NO_WORKSPACE);
              }}
              workspace={workspace}
              workspaceOptions={workspaceOptions}
              selectedWorkspace={selectedWorkspace}
              onWorkspaceChange={setDraftWorkspace}
            />
            {workspacesQuery.data?.failed.length ? (
              <span className="truncate text-xs text-amber-600">
                Workspaces unavailable for {workspacesQuery.data.failed.join(", ")}
              </span>
            ) : null}
          </div>

          {messages.length === 0 ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 pb-[10vh]">
              <div className="w-full max-w-3xl">
                {modelsQuery.isError && (
                  <div className="mb-6">
                    <ErrorNote>Could not load your partitions: {errorMessage(modelsQuery.error)}</ErrorNote>
                  </div>
                )}
                <div className="mb-8 flex flex-col items-center text-center">
                  <img src={AVATAR_SRC} alt="" className="mb-4 h-14 w-14 rounded-full shadow-sm" />
                  <h1 className="text-3xl font-semibold tracking-tight">
                    {firstName ? (
                      <>
                        Hello,{" "}
                        <span className="bg-gradient-to-r from-brand-600 to-brand-400 bg-clip-text text-transparent">{firstName}</span>
                      </>
                    ) : (
                      "Hello"
                    )}
                  </h1>
                  <p className="mt-1.5 text-lg text-muted-foreground">How can I help you today?</p>
                </div>
                {composer}
                <p className="mt-2.5 text-center text-xs text-muted-foreground">{scopeDescription}</p>
              </div>
            </div>
          ) : (
            <>
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 top-12 z-10 h-6 bg-gradient-to-b from-background to-transparent"
              />
              <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto flex max-w-3xl flex-col gap-8 px-4 pb-10 pt-4">
                  {messages.map((message, index) =>
                    message.role === "user" ? (
                      <UserMessage
                        key={message.id}
                        message={message}
                        editing={editing?.messageId === message.id ? editing.text : null}
                        canEdit={!streaming}
                        onEdit={() => setEditing({ messageId: message.id, text: message.content })}
                        onEditChange={(text) => setEditing({ messageId: message.id, text })}
                        onEditCancel={() => setEditing(null)}
                        onEditSubmit={() => editing && void submit(editing.text, index)}
                      />
                    ) : (
                      <AssistantMessage
                        key={message.id}
                        message={message}
                        fallbackModel={model}
                        isAdmin={isAdmin}
                        isLast={index === lastAnswerIndex}
                        canRegenerate={!streaming && index === lastAnswerIndex}
                        onRegenerate={() => regenerate(index)}
                        activeIndex={openSource?.messageId === message.id ? openSource.index : null}
                        onOpenSource={(i) => setOpenSource({ messageId: message.id, index: i })}
                      />
                    ),
                  )}
                </div>
              </div>
              {!atBottom && (
                <button
                  type="button"
                  onClick={scrollToBottom}
                  aria-label="Scroll to the latest message"
                  className="absolute bottom-36 left-1/2 z-10 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-md transition hover:text-foreground"
                >
                  <ArrowDown className="h-4 w-4" />
                </button>
              )}
              <div className="shrink-0 px-4 pb-3">
                <div className="mx-auto max-w-3xl">
                  {composer}
                  <p className="mt-2 text-center text-[11px] text-muted-foreground">
                    Answers come from your documents and can contain mistakes. Check the cited sources.
                  </p>
                </div>
              </div>
            </>
          )}
        </div>

        {activeSource && (
          <SourcePanel
            source={activeSource.source}
            index={activeSource.index}
            onClose={() => setOpenSource(null)}
            resizable={isWide}
            width={sourceWidth}
            onResize={setSourceWidth}
          />
        )}
      </div>
    </TooltipProvider>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          aria-label={label}
          className="flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

const ghostTrigger =
  "h-9 gap-2 rounded-lg border-0 bg-transparent px-2.5 shadow-none hover:bg-muted focus-visible:ring-0 data-[state=open]:bg-muted dark:bg-transparent";

function ScopePicker({
  locked,
  model,
  models,
  loading,
  onModelChange,
  workspace,
  workspaceOptions,
  selectedWorkspace,
  onWorkspaceChange,
}: {
  locked: boolean;
  model: string;
  models: string[];
  loading: boolean;
  onModelChange: (model: string) => void;
  workspace: string;
  workspaceOptions: WorkspaceOption[];
  selectedWorkspace: WorkspaceOption | null;
  onWorkspaceChange: (workspace: string) => void;
}) {
  if (locked) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="flex min-w-0 items-center gap-2 px-2.5 text-[15px] font-medium text-muted-foreground" tabIndex={0}>
            <Database className="h-4 w-4 shrink-0" />
            <span className="truncate">{scopeName(model)}</span>
            {workspace !== NO_WORKSPACE && (
              <>
                <span className="text-muted-foreground/60">/</span>
                <FolderOpen className="h-4 w-4 shrink-0" />
                <span className="truncate">{selectedWorkspace?.label ?? "Unavailable workspace"}</span>
              </>
            )}
            <Lock className="h-3.5 w-3.5 shrink-0" />
          </div>
        </TooltipTrigger>
        <TooltipContent>The scope is fixed for this conversation. Start a new chat to change it.</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <div className="flex min-w-0 items-center">
      <Select value={model} onValueChange={onModelChange} disabled={!models.length}>
        <SelectTrigger
          className={cn(ghostTrigger, "text-[15px] font-medium text-muted-foreground hover:text-foreground")}
          aria-label="Partition"
        >
          <Database className="h-4 w-4" />
          <SelectValue placeholder={loading ? "Loading partitions…" : "No partition"} />
        </SelectTrigger>
        <SelectContent>
          {models.map((m) => (
            <SelectItem key={m} value={m}>
              {scopeName(m)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {(workspaceOptions.length > 0 || workspace !== NO_WORKSPACE) && (
        <>
          <span className="text-muted-foreground/50">/</span>
          <Select value={workspace} onValueChange={onWorkspaceChange}>
            <SelectTrigger className={cn(ghostTrigger, "text-sm text-muted-foreground hover:text-foreground")} aria-label="Workspace">
              <FolderOpen className="h-4 w-4" />
              <SelectValue placeholder="All documents" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_WORKSPACE}>All documents</SelectItem>
              {workspaceOptions.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
              {workspace !== NO_WORKSPACE && !selectedWorkspace && (
                <SelectItem value={workspace} disabled>
                  Unavailable workspace
                </SelectItem>
              )}
            </SelectContent>
          </Select>
        </>
      )}
    </div>
  );
}

function Composer({
  inputRef,
  value,
  onChange,
  onSubmit,
  onStop,
  streaming,
  disabled,
  settings,
  onSettingsChange,
  llm,
}: {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  streaming: boolean;
  disabled: boolean;
  settings: ChatSettings;
  onSettingsChange: (settings: ChatSettings) => void;
  llm: AnsweringLlm | null;
}) {
  // Grow with the text up to a cap; `field-sizing` isn't supported everywhere (Firefox).
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [value, inputRef]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!streaming) onSubmit();
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (streaming) onStop();
    else onSubmit();
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-3xl border bg-card shadow-[0_2px_16px_-6px_rgba(15,23,42,0.12)] transition-[border-color,box-shadow] focus-within:border-foreground/20 focus-within:shadow-[0_4px_20px_-6px_rgba(15,23,42,0.18)]"
    >
      <textarea
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        rows={1}
        placeholder="Send a message"
        aria-label="Message"
        autoFocus
        className="block max-h-[240px] w-full resize-none bg-transparent px-5 pb-1 pt-4 text-[15px] leading-6 outline-none placeholder:text-muted-foreground/70"
      />
      <div className="flex items-center gap-1 px-3 pb-3 pt-1">
        <SettingsButton settings={settings} onChange={onSettingsChange} />
        {llm && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                tabIndex={0}
                className="flex min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-muted-foreground outline-none hover:bg-muted focus-visible:bg-muted"
              >
                <Cpu className="h-3.5 w-3.5 shrink-0" />
                <span className="shrink-0">{llm.name}</span>
                {llm.model && (
                  <>
                    <span className="text-muted-foreground/50">·</span>
                    <span className="truncate font-mono text-[11px] text-foreground/70">{llm.model}</span>
                  </>
                )}
              </span>
            </TooltipTrigger>
            <TooltipContent>{llm.detail}</TooltipContent>
          </Tooltip>
        )}
        <div className="flex-1" />
        {streaming ? (
          <button
            type="submit"
            aria-label="Stop"
            className="flex h-9 w-9 items-center justify-center rounded-full bg-foreground text-background transition hover:opacity-85"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>
        ) : (
          <button
            type="submit"
            aria-label="Send"
            disabled={!value.trim() || disabled}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-primary text-primary-foreground transition hover:bg-brand-600 disabled:bg-muted disabled:text-muted-foreground"
          >
            <ArrowUp className="h-[18px] w-[18px]" />
          </button>
        )}
      </div>
    </form>
  );
}

const SLIDERS: { key: "temperature" | "topP" | "frequencyPenalty"; label: string; hint: string; min: number; max: number; step: number }[] = [
  { key: "temperature", label: "Temperature", hint: "Lower is more focused, higher more varied.", min: 0, max: 2, step: 0.05 },
  { key: "topP", label: "Top P", hint: "Samples only from the most likely words that add up to P.", min: 0, max: 1, step: 0.05 },
  {
    key: "frequencyPenalty",
    label: "Frequency penalty",
    hint: "Discourages repeating the same words.",
    min: -2,
    max: 2,
    step: 0.1,
  },
];

function SettingsButton({ settings, onChange }: { settings: ChatSettings; onChange: (settings: ChatSettings) => void }) {
  const tuned = JSON.stringify(settings) !== JSON.stringify(DEFAULT_CHAT_SETTINGS);
  const set = (patch: Partial<ChatSettings>) => onChange(normalizeChatSettings({ ...settings, ...patch }));
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label="Answer settings"
              className="relative flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground"
            >
              <SlidersHorizontal className="h-4 w-4" />
              {tuned && <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-primary" aria-hidden />}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>Answer settings</TooltipContent>
      </Tooltip>
      <PopoverContent side="top" align="start" className="w-80 rounded-2xl p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="text-sm font-semibold">Answer settings</div>
          <button
            type="button"
            onClick={() => onChange(DEFAULT_CHAT_SETTINGS)}
            disabled={!tuned}
            className="rounded-md px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            Reset
          </button>
        </div>
        <div className="space-y-4">
          {SLIDERS.map((s) => (
            <label key={s.key} className="block">
              <div className="flex items-baseline justify-between text-xs">
                <span className="font-medium">{s.label}</span>
                <span className="font-mono text-muted-foreground">{settings[s.key].toFixed(2)}</span>
              </div>
              <input
                type="range"
                min={s.min}
                max={s.max}
                step={s.step}
                value={settings[s.key]}
                onChange={(e) => set({ [s.key]: Number(e.target.value) })}
                className="mt-1.5 w-full accent-primary"
              />
              <div className="text-[11px] text-muted-foreground">{s.hint}</div>
            </label>
          ))}
          <label className="block">
            <div className="text-xs font-medium">Max output tokens</div>
            <input
              type="number"
              min={1}
              step={1}
              inputMode="numeric"
              placeholder="Endpoint default"
              value={settings.maxTokens ?? ""}
              onChange={(e) => set({ maxTokens: e.target.value === "" ? null : Number(e.target.value) })}
              className="mt-1.5 h-8 w-full rounded-lg border bg-transparent px-2.5 text-sm outline-none focus:ring-1 focus:ring-ring"
            />
            <div className="mt-0.5 text-[11px] text-muted-foreground">Empty uses the answering endpoint's default.</div>
          </label>
        </div>
        <p className="mt-4 border-t pt-3 text-[11px] text-muted-foreground">Applies to your next messages, in every chat.</p>
      </PopoverContent>
    </Popover>
  );
}

function useCopy() {
  const [copied, setCopied] = useState(false);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Could not copy to the clipboard.");
    }
  };
  return { copied, copy };
}

function ActionButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          aria-label={label}
          className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function UserMessage({
  message,
  editing,
  canEdit,
  onEdit,
  onEditChange,
  onEditCancel,
  onEditSubmit,
}: {
  message: ChatMessage;
  editing: string | null;
  canEdit: boolean;
  onEdit: () => void;
  onEditChange: (text: string) => void;
  onEditCancel: () => void;
  onEditSubmit: () => void;
}) {
  const { copied, copy } = useCopy();

  if (editing !== null) {
    return (
      <div className="flex justify-end">
        <div className="w-full max-w-[85%] rounded-3xl bg-muted p-3">
          <textarea
            value={editing}
            onChange={(e) => onEditChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onEditSubmit();
              } else if (e.key === "Escape") {
                onEditCancel();
              }
            }}
            autoFocus
            rows={3}
            aria-label="Edit message"
            className="block w-full resize-none bg-transparent px-2 py-1 text-sm leading-6 outline-none"
          />
          <div className="mt-2 flex justify-end gap-2">
            <Button variant="ghost" size="sm" className="rounded-full" onClick={onEditCancel}>
              Cancel
            </Button>
            <Button size="sm" className="rounded-full" onClick={onEditSubmit} disabled={!editing.trim()}>
              Send
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="group flex flex-col items-end gap-1">
      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-3xl rounded-br-lg bg-muted px-4 py-2.5 text-sm leading-6">
        {message.content}
      </div>
      <div className="flex opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
        {canEdit && (
          <ActionButton label="Edit" onClick={onEdit}>
            <Pencil className="h-3.5 w-3.5" />
          </ActionButton>
        )}
        <ActionButton label={copied ? "Copied" : "Copy"} onClick={() => void copy(message.content)}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </ActionButton>
      </div>
    </div>
  );
}

function Thinking() {
  return (
    <div className="flex items-center gap-2 py-1 text-sm text-muted-foreground">
      <span className="flex gap-1" aria-hidden>
        {[0, 150, 300].map((delay) => (
          <span
            key={delay}
            className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground/60"
            style={{ animationDelay: `${delay}ms` }}
          />
        ))}
      </span>
      <span className="animate-pulse">Searching your documents</span>
    </div>
  );
}

function AssistantMessage({
  message,
  fallbackModel,
  isAdmin,
  isLast,
  canRegenerate,
  onRegenerate,
  activeIndex,
  onOpenSource,
}: {
  message: ChatMessage;
  fallbackModel: string;
  isAdmin: boolean;
  isLast: boolean;
  canRegenerate: boolean;
  onRegenerate: () => void;
  activeIndex: number | null;
  onOpenSource: (index: number) => void;
}) {
  const { copied, copy } = useCopy();
  const waiting = message.status === "streaming" && !message.content;
  const settled = message.status !== "streaming";

  return (
    <div className="group flex gap-3">
      <img src={AVATAR_SRC} alt="" className="mt-0.5 h-7 w-7 shrink-0 rounded-full" />
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex min-w-0 items-baseline gap-2">
          <span className="truncate text-sm font-semibold">{message.model ?? fallbackModel}</span>
          {message.llm && (
            <span className="truncate text-xs text-muted-foreground">
              {message.llm}
              {isAdmin && message.llmModel && <span className="font-mono text-[11px]"> · {message.llmModel}</span>}
            </span>
          )}
        </div>
        {waiting && <Thinking />}
        {message.content && <Markdown>{message.content}</Markdown>}
        {message.status === "streaming" && message.content && (
          <span className="mt-1 inline-block h-3 w-3 animate-pulse rounded-full bg-foreground/70 align-middle" aria-hidden />
        )}
        {message.status === "stopped" && <p className="mt-1 text-xs italic text-muted-foreground">Stopped.</p>}
        {message.truncated && (
          <p className="mt-1 flex items-center gap-1.5 text-xs text-amber-700">
            <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
            This answer is incomplete: the model stopped before finishing it.
          </p>
        )}
        {message.status === "error" && (
          <div className="mt-1">
            <ErrorNote>{message.error || "Something went wrong."}</ErrorNote>
          </div>
        )}

        {message.sources && message.sources.length > 0 && (
          <Sources sources={message.sources} activeIndex={activeIndex} onOpen={onOpenSource} />
        )}

        {settled && (
          <div
            className={cn(
              "mt-2 flex gap-0.5 transition-opacity",
              !isLast && "opacity-0 focus-within:opacity-100 group-hover:opacity-100",
            )}
          >
            {message.content && (
              <ActionButton label={copied ? "Copied" : "Copy"} onClick={() => void copy(message.content)}>
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </ActionButton>
            )}
            {canRegenerate && (
              <ActionButton label="Regenerate" onClick={onRegenerate}>
                <RotateCcw className="h-3.5 w-3.5" />
              </ActionButton>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Sources({
  sources,
  activeIndex,
  onOpen,
}: {
  sources: ChatSource[];
  activeIndex: number | null;
  onOpen: (index: number) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? sources : sources.slice(0, SOURCES_SHOWN);
  return (
    <div className="mt-3">
      <div className="mb-1.5 text-xs font-medium text-muted-foreground">
        {sources.length === 1 ? "1 source" : `${sources.length} sources`}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {shown.map((source, index) => {
          const Icon = source.kind === "web" ? Globe : FileText;
          return (
            <button
              key={index}
              type="button"
              onClick={() => onOpen(index)}
              title={sourceLabel(source)}
              className={cn(
                "flex max-w-[280px] items-center gap-1.5 rounded-full border bg-card py-1 pl-1 pr-2.5 text-xs transition-colors hover:bg-muted",
                activeIndex === index && "border-primary/50 bg-primary/5 text-primary hover:bg-primary/10",
              )}
            >
              <span
                className={cn(
                  "flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-semibold text-muted-foreground",
                  activeIndex === index && "bg-primary/15 text-primary",
                )}
              >
                {index + 1}
              </span>
              <Icon className="h-3.5 w-3.5 shrink-0 opacity-70" />
              <span className="truncate">{sourceLabel(source)}</span>
            </button>
          );
        })}
        {sources.length > SOURCES_SHOWN && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="rounded-full px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {expanded ? "Show less" : `+${sources.length - SOURCES_SHOWN} more`}
          </button>
        )}
      </div>
    </div>
  );
}
