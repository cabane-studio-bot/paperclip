import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { initializeDefaultAgentPin, sidebarPreferenceService } from "../services/sidebar-preferences.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user-1";

function agentId(n: number) {
  return `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
}

function makeFakeDb(options: {
  storedPins: string[] | null;
  activeAgentIds: string[];
  defaultAgentPinInitialized?: boolean;
  primaryAgentId?: string | null;
}) {
  let savedPins: string[] | null = options.storedPins;
  let initialized = options.defaultAgentPinInitialized ?? false;
  let hasRow = options.storedPins !== null || options.defaultAgentPinInitialized !== undefined;
  const updatedAt = new Date("2026-12-31T20:00:00.000Z");

  const db = {
    query: {
      companyUserSidebarPreferences: {
        findFirst: vi.fn(async () =>
          !hasRow
            ? undefined
            : { pinnedNavigation: savedPins, defaultAgentPinInitialized: initialized, updatedAt },
        ),
      },
      userCompanyPreferences: {
        findFirst: vi.fn(async () =>
          options.primaryAgentId
            ? { companyId: COMPANY_ID, userId: USER_ID, primaryAgentId: options.primaryAgentId }
            : undefined,
        ),
      },
    },
    select: vi.fn(() => {
      const resultRows = options.activeAgentIds.map((id) => ({ id }));
      const chain = {
        where: vi.fn(() => {
          const whereResult = Promise.resolve(resultRows) as Promise<Array<{ id: string }>> & {
            orderBy: () => { limit: () => Promise<Array<{ id: string }>> };
            limit: () => Promise<Array<{ id: string }>>;
          };
          whereResult.orderBy = vi.fn(() => ({
            limit: vi.fn(async () => resultRows.slice(0, 1)),
          }));
          whereResult.limit = vi.fn(async () =>
            options.primaryAgentId && options.activeAgentIds.includes(options.primaryAgentId)
              ? [{ id: options.primaryAgentId }]
              : [],
          );
          return whereResult;
        }),
      };
      return {
        from: vi.fn(() => chain),
      };
    }),
    update: vi.fn(() => ({
      set: vi.fn((vals: { defaultAgentPinInitialized?: boolean }) => ({
        where: vi.fn(() => {
          const commit = async () => {
            if (initialized) return [];
            if (vals.defaultAgentPinInitialized !== undefined) {
              initialized = vals.defaultAgentPinInitialized;
            }
            return [{ userId: USER_ID }];
          };
          const result = commit() as Promise<Array<{ userId: string }>> & {
            returning: () => Promise<Array<{ userId: string }>>;
          };
          result.returning = vi.fn(commit);
          return result;
        }),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((vals: { pinnedNavigation?: string[]; defaultAgentPinInitialized?: boolean }) => ({
        onConflictDoUpdate: vi.fn((conflict?: { setWhere?: unknown }) => {
          const commit = async () => {
            if (conflict?.setWhere && initialized) return [];
            hasRow = true;
            savedPins = vals.pinnedNavigation ?? [];
            if (vals.defaultAgentPinInitialized !== undefined) {
              initialized = vals.defaultAgentPinInitialized;
            }
            return [{ pinnedNavigation: savedPins, defaultAgentPinInitialized: initialized, updatedAt }];
          };
          const result = commit() as Promise<Array<{ pinnedNavigation: string[]; defaultAgentPinInitialized: boolean; updatedAt: Date }>> & {
            returning: () => Promise<Array<{ pinnedNavigation: string[]; defaultAgentPinInitialized: boolean; updatedAt: Date }>>;
          };
          result.returning = vi.fn(commit);
          return result;
        }),
      })),
    })),
  };

  return {
    db: db as unknown as Db,
    getSavedPins: () => savedPins,
    isInitialized: () => initialized,
    selectSpy: db.select,
    insertSpy: db.insert,
  };
}

describe("sidebarPreferenceService pinned navigation", () => {
  it("caps legacy stored pins at 9 agent chats interleaved with non-agent pins and persists the capped list on save", async () => {
    const activeIds = Array.from({ length: 12 }, (_, i) => agentId(i + 1));
    const storedPins = [
      "/apps",
      ...activeIds.slice(0, 5).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
      `task:${COMPANY_ID}:task-1`,
      ...activeIds.slice(5, 12).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
      `project:${COMPANY_ID}:project-1`,
    ];

    const { db, getSavedPins, isInitialized } = makeFakeDb({ storedPins, activeAgentIds: activeIds });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toEqual([
      "/apps",
      ...activeIds.slice(0, 5).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
      `task:${COMPANY_ID}:task-1`,
      ...activeIds.slice(5, 9).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
      `project:${COMPANY_ID}:project-1`,
    ]);
    expect(isInitialized()).toBe(true);

    const saved = await svc.upsertPinnedNavigation(COMPANY_ID, USER_ID, read.pins!);
    expect(saved.pins).toEqual(read.pins);
    expect(getSavedPins()).toEqual(read.pins);
  });

  it("prunes deleted or terminated agent pins before applying the 9-agent cap", async () => {
    const deletedId = agentId(1);
    const terminatedId = agentId(2);
    const activeIds = Array.from({ length: 10 }, (_, i) => agentId(i + 3));
    const storedPins = [
      "/apps",
      `agent-chat:${COMPANY_ID}:${deletedId}`,
      `agent-chat:${COMPANY_ID}:${terminatedId}`,
      ...activeIds.map((id) => `agent-chat:${COMPANY_ID}:${id}`),
    ];

    const { db } = makeFakeDb({ storedPins, activeAgentIds: activeIds });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toEqual([
      "/apps",
      ...activeIds.slice(0, 9).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
    ]);
  });

  it("skips querying agents when default pin is initialized and there are no agent-chat pins", async () => {
    const { db, selectSpy } = makeFakeDb({
      storedPins: ["/apps", `task:${COMPANY_ID}:task-1`],
      activeAgentIds: [],
      defaultAgentPinInitialized: true,
    });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toEqual(["/apps", `task:${COMPANY_ID}:task-1`]);
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it("auto-pins the user's primary agent for new users when no pins are saved", async () => {
    const first = agentId(1);
    const primary = agentId(2);
    const { db, getSavedPins, isInitialized } = makeFakeDb({
      storedPins: null,
      activeAgentIds: [first, primary],
      primaryAgentId: primary,
    });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toEqual(["/apps", `agent-chat:${COMPANY_ID}:${primary}`]);
    expect(getSavedPins()).toEqual(["/apps", `agent-chat:${COMPANY_ID}:${primary}`]);
    expect(isInitialized()).toBe(true);
  });

  it("falls back to the first available active agent when no primary agent is set", async () => {
    const first = agentId(1);
    const second = agentId(2);
    const { db, getSavedPins, isInitialized } = makeFakeDb({
      storedPins: null,
      activeAgentIds: [first, second],
      primaryAgentId: null,
    });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toEqual(["/apps", `agent-chat:${COMPANY_ID}:${first}`]);
    expect(getSavedPins()).toEqual(["/apps", `agent-chat:${COMPANY_ID}:${first}`]);
    expect(isInitialized()).toBe(true);
  });

  it("auto-pins for existing users who saved non-agent pins without clobbering them", async () => {
    const first = agentId(1);
    const { db, getSavedPins, isInitialized } = makeFakeDb({
      storedPins: ["/apps", "/skills", `task:${COMPANY_ID}:task-1`],
      activeAgentIds: [first],
      defaultAgentPinInitialized: false,
    });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toEqual(["/apps", "/skills", `task:${COMPANY_ID}:task-1`, `agent-chat:${COMPANY_ID}:${first}`]);
    expect(getSavedPins()).toEqual(read.pins);
    expect(isInitialized()).toBe(true);
  });

  it("respects explicit unpinning of all agents after initialization", async () => {
    const first = agentId(1);
    const { db, isInitialized } = makeFakeDb({
      storedPins: null,
      activeAgentIds: [first],
    });
    const svc = sidebarPreferenceService(db);

    const initial = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(initial.pins).toEqual(["/apps", `agent-chat:${COMPANY_ID}:${first}`]);
    expect(isInitialized()).toBe(true);

    await svc.upsertPinnedNavigation(COMPANY_ID, USER_ID, ["/apps"]);
    const afterUnpin = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(afterUnpin.pins).toEqual(["/apps"]);
  });

  it("leaves initialization pending when a company has no active agents", async () => {
    const { db, getSavedPins, isInitialized, insertSpy } = makeFakeDb({
      storedPins: null,
      activeAgentIds: [],
    });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toBeNull();
    expect(getSavedPins()).toBeNull();
    expect(isInitialized()).toBe(false);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it("returns effective default pin without writing when persistDefaultAgentPin is false", async () => {
    const first = agentId(1);
    const { db, getSavedPins, isInitialized, insertSpy } = makeFakeDb({
      storedPins: null,
      activeAgentIds: [first],
    });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID, { persistDefaultAgentPin: false });
    expect(read.pins).toEqual(["/apps", `agent-chat:${COMPANY_ID}:${first}`]);
    expect(getSavedPins()).toBeNull();
    expect(isInitialized()).toBe(false);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it("initializeDefaultAgentPin pins the primary agent when one already exists instead of a newly created agent", async () => {
    const existingPrimary = agentId(1);
    const newlyHired = agentId(2);
    const { db, getSavedPins, isInitialized } = makeFakeDb({
      storedPins: ["/apps", "/skills"],
      activeAgentIds: [newlyHired, existingPrimary],
      primaryAgentId: existingPrimary,
      defaultAgentPinInitialized: false,
    });

    await initializeDefaultAgentPin(db, COMPANY_ID, USER_ID);
    expect(getSavedPins()).toEqual(["/apps", "/skills", `agent-chat:${COMPANY_ID}:${existingPrimary}`]);
    expect(isInitialized()).toBe(true);
  });

  it("initializeDefaultAgentPin pins the first agent and does not overwrite an explicit unpin", async () => {
    const first = agentId(1);
    const second = agentId(2);
    const { db, getSavedPins, isInitialized } = makeFakeDb({
      storedPins: null,
      activeAgentIds: [first, second],
    });

    await initializeDefaultAgentPin(db, COMPANY_ID, USER_ID);
    expect(getSavedPins()).toEqual(["/apps", `agent-chat:${COMPANY_ID}:${first}`]);
    expect(isInitialized()).toBe(true);

    const svc = sidebarPreferenceService(db);
    await svc.upsertPinnedNavigation(COMPANY_ID, USER_ID, ["/apps"]);
    await initializeDefaultAgentPin(db, COMPANY_ID, USER_ID);
    expect(getSavedPins()).toEqual(["/apps"]);
  });

  it("defers auto-pinning when deferWhenUnset is true and no pins are saved yet, allowing legacy migration", async () => {
    const first = agentId(1);
    const { db, getSavedPins, isInitialized, insertSpy } = makeFakeDb({
      storedPins: null,
      activeAgentIds: [first],
    });
    const svc = sidebarPreferenceService(db);

    const deferred = await svc.getPinnedNavigationWithMeta(COMPANY_ID, USER_ID, { deferWhenUnset: true });
    expect(deferred.preference.pins).toBeNull();
    expect(deferred.mutated).toBe(false);
    expect(getSavedPins()).toBeNull();
    expect(isInitialized()).toBe(false);
    expect(insertSpy).not.toHaveBeenCalled();

    const migrated = await svc.upsertPinnedNavigation(
      COMPANY_ID,
      USER_ID,
      ["/inbox", `project:${COMPANY_ID}:proj-1`],
      { source: "legacy_migration" },
    );
    expect(migrated.pins).toEqual([
      "/inbox",
      `project:${COMPANY_ID}:proj-1`,
      `agent-chat:${COMPANY_ID}:${first}`,
    ]);
    expect(isInitialized()).toBe(true);
  });

  it("keeps defaultAgentPinInitialized false when legacy migration runs before any active agent exists", async () => {
    const first = agentId(1);
    const activeIds: string[] = [];
    const { db, getSavedPins, isInitialized } = makeFakeDb({
      storedPins: null,
      activeAgentIds: activeIds,
    });
    const svc = sidebarPreferenceService(db);

    const migrated = await svc.upsertPinnedNavigation(COMPANY_ID, USER_ID, ["/inbox"], {
      source: "legacy_migration",
    });
    expect(migrated.pins).toEqual(["/inbox"]);
    expect(isInitialized()).toBe(false);

    // When the first agent is later created, default auto-pinning still runs.
    activeIds.push(first);
    await initializeDefaultAgentPin(db, COMPANY_ID, USER_ID);
    expect(getSavedPins()).toEqual(["/inbox", `agent-chat:${COMPANY_ID}:${first}`]);
    expect(isInitialized()).toBe(true);
  });
});
