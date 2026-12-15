import { describe, expect, it } from "vitest";

import {
  MAX_CONVERSATIONS,
  chatHistoryEpoch,
  clearChatHistory,
  groupByDate,
  historyKey,
  historyOf,
  loadConversations,
  mergeConversations,
  saveConversations,
  syncBaseOf,
  titleFrom,
  type ChatMessage,
  type Conversation,
} from "./chat-history";

function memoryStorage(initial: Record<string, string> = {}, quota = Infinity) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > quota) throw new DOMException("full", "QuotaExceededError");
      data.set(key, value);
    },
  };
}

function conversation(id: string, updatedAt: number, messages: ChatMessage[] = []): Conversation {
  return { id, title: id, model: "openrag-all", workspace: "__none__", messages, createdAt: updatedAt, updatedAt };
}

describe("titleFrom", () => {
  it("flattens whitespace and caps the length", () => {
    expect(titleFrom("  What is\n\nthe  plan? ")).toBe("What is the plan?");
    const long = titleFrom("a".repeat(100));
    expect(long).toHaveLength(60);
    expect(long.endsWith("…")).toBe(true);
    expect(titleFrom("   ")).toBe("New chat");
  });
});

describe("loadConversations", () => {
  it("returns [] for missing or malformed data", () => {
    expect(loadConversations(memoryStorage(), "k")).toEqual([]);
    expect(loadConversations(memoryStorage({ k: "{not json" }), "k")).toEqual([]);
    expect(loadConversations(memoryStorage({ k: '{"a":1}' }), "k")).toEqual([]);
  });

  it("drops invalid entries, sorts newest first and settles interrupted turns", () => {
    const saved = [
      conversation("old", 1, [{ id: "m1", role: "assistant", content: "partial", status: "streaming" }]),
      { id: "broken" },
      conversation("new", 2, [{ id: "m2", role: "assistant", content: "", status: "streaming" }]),
    ];
    const loaded = loadConversations(memoryStorage({ k: JSON.stringify(saved) }), "k");
    expect(loaded.map((c) => c.id)).toEqual(["new", "old"]);
    expect(loaded[0].messages[0]).toMatchObject({ status: "error", error: "Interrupted." });
    expect(loaded[1].messages[0]).toMatchObject({ status: "stopped", content: "partial" });
  });
});

describe("saveConversations", () => {
  it("keeps the newest MAX_CONVERSATIONS", () => {
    const storage = memoryStorage();
    const all = Array.from({ length: MAX_CONVERSATIONS + 5 }, (_, i) => conversation(`c${i}`, i));
    expect(saveConversations(storage, "k", all)).toBe(MAX_CONVERSATIONS);
    const loaded = loadConversations(storage, "k");
    expect(loaded).toHaveLength(MAX_CONVERSATIONS);
    expect(loaded[0].id).toBe(`c${MAX_CONVERSATIONS + 4}`);
  });

  it("drops the oldest until the history fits a full storage", () => {
    const all = Array.from({ length: 8 }, (_, i) => conversation(`c${i}`, i));
    const oneSize = JSON.stringify([all[0]]).length;
    const storage = memoryStorage({}, oneSize * 3);
    const kept = saveConversations(storage, "k", all);
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(8);
    expect(loadConversations(storage, "k")[0].id).toBe("c7");
  });
});

describe("clearChatHistory", () => {
  it("removes every user's history, keeps other keys and bumps the epoch", () => {
    localStorage.setItem(historyKey(1), "[]");
    localStorage.setItem(historyKey(2), "[]");
    localStorage.setItem("openrag_chat_v2.panel", "open");
    localStorage.setItem("openrag_token", "or-abc");
    const before = chatHistoryEpoch();

    clearChatHistory();

    expect(localStorage.getItem(historyKey(1))).toBeNull();
    expect(localStorage.getItem(historyKey(2))).toBeNull();
    expect(localStorage.getItem("openrag_chat_v2.panel")).toBe("open");
    expect(localStorage.getItem("openrag_token")).toBe("or-abc");
    expect(chatHistoryEpoch()).not.toBe(before);
    localStorage.clear();
  });

  it("changes the epoch another tab reads, through the shared marker", () => {
    const shared = new Map<string, string>();
    const otherTab = { getItem: (key: string) => shared.get(key) ?? null };
    const storage = {
      get length() {
        return shared.size;
      },
      key: (i: number) => [...shared.keys()][i] ?? null,
      removeItem: (key: string) => void shared.delete(key),
      setItem: (key: string, value: string) => void shared.set(key, value),
    };
    shared.set(historyKey(1), "[]");
    const before = chatHistoryEpoch(otherTab);

    clearChatHistory(storage);

    expect(shared.has(historyKey(1))).toBe(false);
    expect(chatHistoryEpoch(otherTab)).not.toBe(before);
  });
});

describe("historyOf", () => {
  it("keeps only exchanges that produced an answer", () => {
    const messages: ChatMessage[] = [
      { id: "1", role: "user", content: "q1" },
      { id: "2", role: "assistant", content: "a1", status: "done" },
      { id: "3", role: "user", content: "q2" },
      { id: "4", role: "assistant", content: "", status: "error" },
      { id: "5", role: "user", content: "q3" },
      { id: "6", role: "assistant", content: "a3", status: "stopped" },
    ];
    expect(historyOf(messages)).toEqual([
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q3" },
      { role: "assistant", content: "a3" },
    ]);
  });
});

describe("groupByDate", () => {
  it("buckets by recency", () => {
    const now = new Date(2026, 11, 15, 12);
    const day = 24 * 60 * 60 * 1000;
    const groups = groupByDate(
      [
        conversation("today", now.getTime() - 60_000),
        conversation("yesterday", now.getTime() - day),
        conversation("week", now.getTime() - 4 * day),
        conversation("month", now.getTime() - 20 * day),
        conversation("older", new Date(2026, 5, 3).getTime()),
        conversation("last-year", new Date(2025, 2, 3).getTime()),
      ],
      now,
    );
    expect(groups.map((g) => [g.label, g.items.map((c) => c.id)])).toEqual([
      ["Today", ["today"]],
      ["Yesterday", ["yesterday"]],
      ["Previous 7 days", ["week"]],
      ["Previous 30 days", ["month"]],
      ["June", ["older"]],
      ["March 2025", ["last-year"]],
    ]);
  });
});

describe("groupByDate by calendar day", () => {
  it("puts any time after yesterday's local midnight in Yesterday", () => {
    const now = new Date(2026, 10, 2, 12, 0);
    const justAfterMidnight = new Date(2026, 10, 1, 0, 30).getTime();
    expect(groupByDate([conversation("a", justAfterMidnight)], now)[0].label).toBe("Yesterday");
    const eightDaysAgo = new Date(2026, 9, 25, 23, 0).getTime();
    expect(groupByDate([conversation("b", eightDaysAgo)], now)[0].label).toBe("Previous 30 days");
  });
});

describe("mergeConversations", () => {
  const ask = (id: string, content: string): ChatMessage => ({ id, role: "user", content });

  it("keeps chats another tab saved when this tab has nothing new", () => {
    const a = conversation("a", 1);
    const base = syncBaseOf([a]);
    const theirs = conversation("a", 5, [ask("m", "later")]);
    const fresh = conversation("b", 6);
    expect(mergeConversations([theirs, fresh], [a], base)).toEqual([fresh, theirs]);
  });

  it("keeps this tab's changes and deletions", () => {
    const a = conversation("a", 1);
    const b = conversation("b", 2);
    const base = syncBaseOf([a, b]);
    const mine = conversation("a", 3, [ask("m", "mine")]);
    // b deleted here, a changed here; storage still has both as they were.
    expect(mergeConversations([a, b], [mine], base)).toEqual([mine]);
  });

  it("drops a chat another tab deleted unless this tab changed it", () => {
    const a = conversation("a", 1);
    const b = conversation("b", 2);
    const base = syncBaseOf([a, b]);
    const mineB = conversation("b", 4, [ask("m", "still here")]);
    expect(mergeConversations([], [a, mineB], base)).toEqual([mineB]);
  });

  it("takes the most recent copy when both tabs changed a chat, and this tab's while it answers", () => {
    const a = conversation("a", 1);
    const base = syncBaseOf([a]);
    const mine = conversation("a", 3, [ask("m", "mine")]);
    const theirs = conversation("a", 4, [ask("t", "theirs")]);
    expect(mergeConversations([theirs], [mine], base)).toEqual([theirs]);
    expect(mergeConversations([theirs], [mine], base, new Set(["a"]))).toEqual([mine]);
  });
});
