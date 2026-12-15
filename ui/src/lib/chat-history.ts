import type { ChatSource, ChatTurn } from "@/lib/api/chat";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  sources?: ChatSource[];
  status?: "streaming" | "done" | "stopped" | "error";
  error?: string;
  /** The server cut the answer off before the model finished it. */
  truncated?: boolean;
  /** Assistant turns: the chat model that answered (`openrag-<partition>`) and its LLM endpoint. */
  model?: string;
  llm?: string;
  /** The model behind that endpoint, when the user may read it (admins). */
  llmModel?: string;
}

export interface Conversation {
  id: string;
  title: string;
  /** Chat model (`openrag-<partition>` or `openrag-all`), fixed once the conversation starts. */
  model: string;
  /** Serialized `[partition, workspaceId]`, or NO_WORKSPACE. */
  workspace: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export const NO_WORKSPACE = "__none__";
const HISTORY_PREFIX = "openrag_chat_v2.history:";
/** Oldest conversations are dropped past this many. */
export const MAX_CONVERSATIONS = 50;
const TITLE_LENGTH = 60;

/** Written by clearChatHistory, so every open tab can tell a sign-out happened. */
export const CHAT_HISTORY_CLEARED_KEY = "openrag_chat_v2.cleared";

let historyEpoch = 0;

/**
 * Changes on every clearChatHistory, in this tab or another one: a chat page
 * opened before it must not save its chats back.
 */
export function chatHistoryEpoch(storage: Pick<Storage, "getItem"> = localStorage): string {
  let shared: string | null = null;
  try {
    shared = storage.getItem(CHAT_HISTORY_CLEARED_KEY);
  } catch {
    // Unreadable storage: the same-tab counter still guards this tab.
  }
  return `${historyEpoch}:${shared ?? ""}`;
}

/**
 * Forget every saved chat on this browser, for every user: called on sign-out,
 * so the next person on a shared machine can't read them.
 */
export function clearChatHistory(
  storage: Pick<Storage, "length" | "key" | "removeItem" | "setItem"> = localStorage,
): void {
  historyEpoch++;
  try {
    storage.setItem(CHAT_HISTORY_CLEARED_KEY, newId());
  } catch {
    // Storage full or blocked: the keys below are still removed.
  }
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(HISTORY_PREFIX)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}

export function historyKey(userId: number | string | undefined | null): string {
  return `${HISTORY_PREFIX}${userId ?? "anon"}`;
}

export function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function titleFrom(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "New chat";
  return flat.length > TITLE_LENGTH ? `${flat.slice(0, TITLE_LENGTH - 1).trimEnd()}…` : flat;
}

function isMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  return typeof m.id === "string" && (m.role === "user" || m.role === "assistant") && typeof m.content === "string";
}

function isConversation(value: unknown): value is Conversation {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.id === "string" &&
    typeof c.model === "string" &&
    typeof c.workspace === "string" &&
    Array.isArray(c.messages) &&
    typeof c.updatedAt === "number"
  );
}

/** Read the saved conversations, newest first. A turn still streaming when the page was left can't resume. */
export function loadConversations(storage: Pick<Storage, "getItem">, key: string): Conversation[] {
  let parsed: unknown;
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(isConversation)
    .map((c) => ({
      ...c,
      title: typeof c.title === "string" && c.title ? c.title : "New chat",
      createdAt: typeof c.createdAt === "number" ? c.createdAt : c.updatedAt,
      messages: c.messages.filter(isMessage).map((m) =>
        m.status === "streaming"
          ? { ...m, status: m.content ? ("stopped" as const) : ("error" as const), error: m.content ? undefined : "Interrupted." }
          : m,
      ),
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** What a tab last read from or wrote to storage, per conversation id: the base of a three-way merge. */
export type SyncBase = Map<string, string>;

export function syncBaseOf(conversations: Conversation[]): SyncBase {
  return new Map(conversations.map((c) => [c.id, JSON.stringify(c)]));
}

export function sameSyncBase(a: SyncBase, b: SyncBase): boolean {
  if (a.size !== b.size) return false;
  for (const [id, json] of a) if (b.get(id) !== json) return false;
  return true;
}

/**
 * Merge this tab's conversations into the ones saved by every tab, so a tab
 * never overwrites what another saved since it last synced. Against `base`:
 * a conversation changed on one side only takes that side; changed on both,
 * the most recently updated (this tab on a tie); `pinned` ones (answering in
 * this tab) keep this tab's copy. A deletion on either side wins over an
 * unchanged copy on the other; this tab's deletions always win.
 */
export function mergeConversations(
  stored: Conversation[],
  local: Conversation[],
  base: SyncBase,
  pinned: ReadonlySet<string> = new Set(),
): Conversation[] {
  const storedById = new Map(stored.map((c) => [c.id, c]));
  const merged: Conversation[] = [];
  for (const mine of local) {
    const theirs = storedById.get(mine.id);
    const known = base.get(mine.id);
    const mineChanged = JSON.stringify(mine) !== known;
    if (pinned.has(mine.id)) merged.push(mine);
    else if (!theirs) {
      // Unchanged here and gone from storage: deleted in another tab.
      if (mineChanged) merged.push(mine);
    } else if (!mineChanged) merged.push(theirs);
    else merged.push(JSON.stringify(theirs) !== known && theirs.updatedAt > mine.updatedAt ? theirs : mine);
  }
  const localIds = new Set(local.map((c) => c.id));
  // Not here but known: deleted in this tab. Unknown: started in another tab.
  for (const theirs of stored) if (!localIds.has(theirs.id) && !base.has(theirs.id)) merged.push(theirs);
  return merged.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Save the conversations, newest first, capped at MAX_CONVERSATIONS. When the
 * storage is full the oldest are dropped until they fit; returns how many were kept.
 */
export function saveConversations(storage: Pick<Storage, "setItem">, key: string, conversations: Conversation[]): number {
  let kept = [...conversations].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CONVERSATIONS);
  while (true) {
    try {
      storage.setItem(key, JSON.stringify(kept));
      return kept.length;
    } catch {
      if (kept.length <= 1) return 0;
      kept = kept.slice(0, Math.max(1, Math.floor(kept.length / 2)));
    }
  }
}

/** The turns the model sees: only exchanges that produced an answer. */
export function historyOf(messages: ChatMessage[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (let i = 0; i < messages.length; i++) {
    const user = messages[i];
    const answer = messages[i + 1];
    if (user.role !== "user") continue;
    if (answer?.role === "assistant" && answer.content && answer.status !== "error") {
      turns.push({ role: "user", content: user.content }, { role: "assistant", content: answer.content });
      i++;
    }
  }
  return turns;
}

export interface ConversationGroup {
  label: string;
  items: Conversation[];
}

/** Group conversations (newest first) the way chat apps list them: Today, Yesterday, Previous 7 days... */
export function groupByDate(conversations: Conversation[], now: Date = new Date()): ConversationGroup[] {
  // Local midnights by calendar date: a day is not always 24 hours (daylight saving).
  const midnight = (daysAgo: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
  const [today, yesterday, week, month] = [midnight(0), midnight(1), midnight(7), midnight(30)];
  const bucket = (t: number): string => {
    if (t >= today) return "Today";
    if (t >= yesterday) return "Yesterday";
    if (t >= week) return "Previous 7 days";
    if (t >= month) return "Previous 30 days";
    const d = new Date(t);
    return d.getFullYear() === now.getFullYear()
      ? d.toLocaleString("en", { month: "long" })
      : d.toLocaleString("en", { month: "long", year: "numeric" });
  };
  const groups: ConversationGroup[] = [];
  for (const c of [...conversations].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const label = bucket(c.updatedAt);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.items.push(c);
    else groups.push({ label, items: [c] });
  }
  return groups;
}
